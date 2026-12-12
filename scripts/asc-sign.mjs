#!/usr/bin/env node
/**
 * asc-sign.mjs — one distribution certificate, made for one build and thrown away.
 *
 * The release job used to import a certificate kept in the IOS_DIST_P12 secret, and
 * the nightly cleanup keeps only the newest certificate of each type: it revoked that
 * one on 11 December, and the next archive was answered with "Signing certificate is
 * invalid". A certificate that lives in a secret can be revoked underneath it, so the
 * build now brings its own key and certificate, and revokes the certificate when it is
 * done. Apple caps distribution certificates at three per team; keeping one alive for
 * the length of a build and no longer never reaches that cap.
 *
 * The private key never leaves the runner: it is made with openssl there, only the
 * public request goes to Apple, and the key is deleted once the .p12 is imported.
 *
 *   node scripts/asc-sign.mjs create --csr dist.csr --out dist.pem
 *   node scripts/asc-sign.mjs revoke <certificate-id>
 *
 * `create` writes ASC_CERTIFICATE_ID into $GITHUB_ENV, which the profile step and the
 * revoke step both read.
 */
import { createPrivateKey, sign } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';

const API = 'https://api.appstoreconnect.apple.com';
const issuer = (process.env.ASC_ISSUER_ID || '').trim();
const keyId = (process.env.ASC_KEY_ID || '').trim();
const pem = (process.env.ASC_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
if (!issuer || !keyId || !pem) {
  console.error('ASC_ISSUER_ID / ASC_KEY_ID / ASC_PRIVATE_KEY are not all set.');
  process.exit(1);
}

const key = createPrivateKey({ key: pem, format: 'pem' });
let token = '';
let minted = 0;

function bearer() {
  const now = Math.floor(Date.now() / 1000);
  if (token && now - minted < 600) return token;
  const head = Buffer.from(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: issuer, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' })).toString('base64url');
  // JOSE wants the raw r||s pair; node's default DER encoding is refused by Apple.
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  token = `${head}.${body}.${sig}`;
  minted = now;
  return token;
}

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: `Bearer ${bearer()}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = (data?.errors || [])
      .map((item) => `${item.status} ${item.code}: ${item.title}${item.detail ? ` — ${item.detail}` : ''}`)
      .join('; ');
    const error = new Error(`${method} ${path} → HTTP ${res.status}${detail ? ` · ${detail}` : ` · ${text.slice(0, 300)}`}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

/** PEM from the base64 DER Apple returns, wrapped at 64 characters. */
function asPem(base64) {
  const body = String(base64 || '').replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function flag(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || '') : '';
}

async function create() {
  const csrPath = flag('--csr');
  const outPath = flag('--out');
  if (!csrPath || !outPath) throw new Error('usage: asc-sign.mjs create --csr <file> --out <file>');
  const csr = await readFile(csrPath, 'utf8');
  if (!csr.includes('BEGIN CERTIFICATE REQUEST')) throw new Error(`${csrPath} is not a PEM certificate signing request`);

  /* `IOS_DISTRIBUTION` is the iOS App Store type this team's other certificates are;
     older accounts only take the legacy `DISTRIBUTION` name, so the order is the one
     the issue workflow already proved and the other type is the fallback. */
  let made = null;
  let last = '';
  for (const certificateType of ['IOS_DISTRIBUTION', 'DISTRIBUTION']) {
    try {
      const created = await call('POST', '/v1/certificates', {
        data: { type: 'certificates', attributes: { csrContent: csr, certificateType } },
      });
      made = created.data;
      console.log(`  certificate · requested ${certificateType} · ${made.id}`);
      break;
    } catch (error) {
      last = error.message;
      console.log(`  certificate · ${certificateType} refused · ${error.message}`);
    }
  }
  if (!made) throw new Error(`Apple refused every distribution certificate type: ${last}`);

  // A request is answered before the certificate exists: the content arrives a few
  // seconds later, and signing with an empty one fails deep inside codesign instead.
  let content = made.attributes?.certificateContent || '';
  let state = made.attributes?.certificateState || '';
  const deadline = Date.now() + 3 * 60 * 1000;
  while (!content && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const read = await call('GET', `/v1/certificates/${made.id}?fields[certificates]=certificateContent,certificateState,name,expirationDate`);
    content = read?.data?.attributes?.certificateContent || '';
    state = read?.data?.attributes?.certificateState || state;
    if (!content) console.log(`  certificate · ${state || 'pending'} · waiting 4s`);
  }
  if (!content) throw new Error('Apple did not return the certificate content in 3 minutes');

  await writeFile(outPath, asPem(content));
  console.log(
    `  certificate · ${made.attributes?.name || made.id} · ${state || 'issued'} · ` +
      `expires ${String(made.attributes?.expirationDate || '').slice(0, 10)} · ${outPath}`
  );
  if (process.env.GITHUB_ENV) {
    await appendFile(process.env.GITHUB_ENV, `\nASC_CERTIFICATE_ID=${made.id}\n`);
    console.log(`  certificate · ASC_CERTIFICATE_ID=${made.id}`);
  }
  return made.id;
}

async function revoke(id) {
  const certId = String(id || '').trim();
  if (!certId) {
    console.log('  certificate · nothing to revoke: no id was made in this run');
    return;
  }
  try {
    await call('DELETE', `/v1/certificates/${certId}`);
    console.log(`  certificate · revoked ${certId}`);
  } catch (error) {
    if (error.status === 404) {
      console.log(`  certificate · ${certId} is already gone`);
      return;
    }
    throw error;
  }
}

const mode = String(process.argv[2] || '').trim();
try {
  if (mode === 'create') {
    await create();
  } else if (mode === 'revoke') {
    await revoke(process.argv[3]);
  } else {
    console.error('usage: asc-sign.mjs create --csr <file> --out <file> | revoke <certificate-id>');
    process.exit(1);
  }
} catch (error) {
  console.error(`  certificate · FAILED · ${error.message}`);
  process.exit(1);
}
