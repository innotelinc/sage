/**
 * The sync keys this server issued.
 *
 * The app used to make its own key on the device, and the gate only checked the
 * shape of it — 43 url-safe characters — so anyone who typed a key of that length
 * could spend this instance's gateway credits. A key is issued here now, and one
 * this file has never held is refused.
 *
 * The list lives beside the workspaces (`sync-keys.json` under `SAGE_DATA_DIR`),
 * so a redeploy with the volume keeps it. A runtime without a filesystem — the
 * Worker — keeps the list in memory for the life of the isolate, which is exactly
 * as long as the keys it issued there can be used.
 *
 * There is no expiry and no revocation yet: billing is not switched on, so a key
 * is only a name for a workspace and a way to count who spends the credits.
 */

const FILE_NAME = 'sync-keys.json';
const SHAPE = /^[A-Za-z0-9_-]{43}$/;

let keys = new Map();
let file = '';
let loading = null;

/** Where the list is kept, when there is a filesystem to keep it on. */
async function ready(env = {}) {
  if (loading) return loading;
  loading = (async () => {
    let fs;
    let path;
    try {
      [fs, path] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    } catch {
      return;
    }
    const base =
      String(env.SAGE_DATA_DIR || '').trim() ||
      (typeof process !== 'undefined' ? path.join(process.cwd(), 'data') : '');
    if (!base) return;
    file = path.join(base, FILE_NAME);
    try {
      const doc = JSON.parse(await fs.readFile(file, 'utf8'));
      for (const [key, at] of Object.entries(doc.keys || {})) keys.set(key, String(at));
    } catch {
      // No list yet, or one that cannot be read: an empty list refuses every key,
      // which is the safe answer. A missing file is the first run, not a fault.
    }
  })();
  return loading;
}

/** 32 random bytes, base64url: what the app's own key check already expects. */
function mint() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function flush() {
  if (!file) return;
  const [fs, path] = await Promise.all([import('node:fs/promises'), import('node:path')]);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ keys: Object.fromEntries(keys) }), { mode: 0o600 });
  await fs.rename(temporary, file);
}

/** Mint a key, remember it, and answer it to the app that asked. */
export async function issueSyncKey(env = {}) {
  await ready(env);
  const key = mint();
  keys.set(key, new Date().toISOString());
  await flush();
  return key;
}

/** True only for a key this server minted. Shape alone is not enough. */
export async function isIssuedSyncKey(key, env = {}) {
  const value = String(key || '').trim();
  if (!SHAPE.test(value)) return false;
  await ready(env);
  return keys.has(value);
}

/** How many keys this server has issued. */
export async function issuedCount(env = {}) {
  await ready(env);
  return keys.size;
}

/** Drop the in-memory list, so a test can prove it is read back from the file. */
export function forgetIssuedKeys() {
  keys = new Map();
  file = '';
  loading = null;
}
