/**
 * The gate on the instance's gateway credits.
 *
 * A sync key used to be anything the device invented: 43 url-safe characters
 * passed, so a stranger could spend this instance's credits with a key they made
 * up. The key is issued here now, and one this server never issued is refused.
 * These cases hold that rule, and the two exceptions: a caller that brings its own
 * gateway key, and a build old enough to mint a key on the device while the
 * operator leaves `SAGE_SYNC_LEGACY=1` set.
 *
 * The route is exercised through the real handler with no audio in the request,
 * so the last thing that can answer is the form check: a 400 means the gate let
 * the call through, a 401 means it did not.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

let checks = 0;
const ok = (value, message) => {
  assert.ok(value, message);
  checks += 1;
};
const same = (actual, expected, message) => {
  assert.equal(actual, expected, message);
  checks += 1;
};

const dir = await mkdtemp(path.join(tmpdir(), 'sage-keys-'));
const { issueSyncKey, isIssuedSyncKey, issuedCount, forgetIssuedKeys } = await import('../src/sync-keys.mjs');
const { handleRequest } = await import('../src/app.mjs');

const env = { SAGE_DATA_DIR: dir };
const MADE_UP = 'A'.repeat(43);
const transcribe = (headers, environment = env) =>
  handleRequest(new Request('http://localhost/api/transcribe', { method: 'POST', headers }), environment, {});

/* ── what is issued ───────────────────────────────────────────── */
const key = await issueSyncKey(env);
ok(/^[A-Za-z0-9_-]{43}$/.test(key), 'a key is the 43 url-safe characters the app already checks for');
same(await isIssuedSyncKey(key, env), true, 'the key this server issued is accepted');
same(await isIssuedSyncKey(MADE_UP, env), false, 'a made-up key of the same length is refused');
same(await isIssuedSyncKey('short', env), false, 'a key of the wrong shape is refused');
same(await isIssuedSyncKey('', env), false, 'an empty key is refused');
const second = await issueSyncKey(env);
ok(second !== key, 'two issues are two keys');
same(await issuedCount(env), 2, 'and the server counts both');

/* ── the gate ─────────────────────────────────────────────────── */
let res = await transcribe({});
same(res.status, 401, 'a call with no key is refused');
same((await res.json()).error, 'no_sync_key', 'and says the key is missing');

res = await transcribe({ 'x-sage-sync': MADE_UP });
same(res.status, 401, 'a made-up key spends nothing');
same((await res.json()).error, 'unknown_key', 'and is named as not issued here');

res = await transcribe({ 'x-sage-sync': key });
same(res.status, 400, 'an issued key passes the gate and reaches the form');
same((await res.json()).error, 'bad_form', 'with the form check the only thing left to fail');

res = await transcribe({ 'x-sage-sync': MADE_UP, 'x-ai-key': 'a-callers-own-gateway-key' });
same(res.status, 400, 'a caller spending its own credits needs no issued key');

res = await transcribe({ 'x-sage-sync': MADE_UP }, { ...env, SAGE_SYNC_LEGACY: '1' });
same(res.status, 400, 'SAGE_SYNC_LEGACY=1 keeps a device-made key working during a rollout');

res = await transcribe({ 'x-sage-sync': MADE_UP }, { ...env, SAGE_SYNC_LEGACY: '0' });
same(res.status, 401, 'and any other value of it is strict');

/* ── the switch is readable from outside ──────────────────────── */
const health = async (environment) =>
  (await handleRequest(new Request('http://localhost/api/health'), environment, {})).json();
same((await health(env)).syncLegacy, false, 'health says the gate is closed when the switch is unset');
same((await health({ ...env, SAGE_SYNC_LEGACY: '1' })).syncLegacy, true, 'and open while it is 1');
same((await health({ ...env, SAGE_SYNC_LEGACY: '0' })).syncLegacy, false, 'a 0 reads as closed, not open');

/* ── the list outlives the process ────────────────────────────── */
const stored = JSON.parse(await readFile(path.join(dir, 'sync-keys.json'), 'utf8'));
ok(stored.keys[key], 'the issued key is written to sync-keys.json beside the workspaces');
forgetIssuedKeys();
same(await isIssuedSyncKey(key, env), true, 'and it is read back after the list is forgotten');

await rm(dir, { recursive: true, force: true });
console.log(`check-sync-keys: ${checks} checks passed`);
