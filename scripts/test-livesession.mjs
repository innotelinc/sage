/**
 * The live session route: identity, newer-wins, and the four-hour window.
 *
 * The handler is exercised directly, with a temporary data directory, so no
 * server has to be started and nothing is written outside the test's own folder.
 *
 * Identity is the key the app makes for itself (`x-sage-sync`). There is no
 * access code any more, so the old header must not be an identity.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

let checks = 0;
const same = (actual, expected, message) => {
  assert.equal(actual, expected, message);
  checks += 1;
};
const ok = (value, message) => {
  assert.ok(value, message);
  checks += 1;
};

const dir = await mkdtemp(path.join(tmpdir(), 'sage-live-'));
const { handleLiveSession, TTL_MS, MAX_NOTES, sanitiseSession, isFresh } = await import('../src/livesession.mjs');

const SYNC = 'test-sync-key-0123456789abcdefghijklmnopqrstuvwxyz';
const OTHER = 'another-device-key-0123456789abcdefghijklmnopqrstuvwxyz';
const env = { SAGE_DATA_DIR: dir };
const base = 'http://localhost:8787/api/live';
const url = new URL(base);

function call(method, body, headers = {}) {
  const merged = { 'content-type': 'application/json', 'x-sage-sync': SYNC, ...headers };
  return handleLiveSession(
    new Request(base, { method, headers: merged, body: body === undefined ? undefined : JSON.stringify(body) }),
    url,
    env,
  );
}

const iso = (ms) => new Date(ms).toISOString();
const now = Date.now();

const session = (over = {}) => ({
  device: 'phone-1',
  label: 'iPhone',
  courseId: 'c1',
  courseName: 'BIO 201',
  capturing: true,
  notes: [
    { text: 'Osmosis moves water.', at: iso(now - 30000) },
    { text: 'Turgor keeps the cell rigid.', at: iso(now - 10000) },
  ],
  at: iso(now),
  ...over,
});

/* ── identity ─────────────────────────────────────────────────── */
let res = await handleLiveSession(new Request(base, { method: 'GET' }), url, env);
same(res.status, 401, 'no identity means no session');
same((await res.json()).error, 'no_sync_key', 'and it says the app key is missing');

res = await handleLiveSession(new Request(base, { method: 'GET', headers: { 'x-access-code': SYNC } }), url, env);
same(res.status, 401, 'the old access-code header is no longer an identity');

res = await handleLiveSession(new Request(base, { method: 'GET', headers: { 'x-sage-sync': OTHER } }), url, env);
same(res.status, 200, 'another app key is its own identity');
same((await res.json()).session, null, 'and sees nothing from the first key');

/* ── writing and reading ──────────────────────────────────────── */
res = await call('PUT', { session: session() });
same(res.status, 200, 'a heartbeat is accepted');
let body = await res.json();
same(body.saved, true, 'and reported as saved');
ok(body.rev, 'with a revision');

res = await call('GET');
body = await res.json();
same(res.status, 200, 'a reader can fetch it');
same(body.session.device, 'phone-1', 'and sees which device holds it');
same(body.session.notes.length, 2, 'with the notes written so far');
same(body.session.capturing, true, 'and that the microphone is open');
same(body.storedBy, 'this app', 'and which identity stored it');

res = await call('GET', undefined, { 'x-sage-sync': '' });
same(res.status, 401, 'a reader with no identity gets nothing');

res = await handleLiveSession(new Request(base, { method: 'GET', headers: { 'x-sage-sync': OTHER } }), url, env);
same((await res.json()).session, null, 'the session is not shared between two app keys');

/* ── newer wins, and a late heartbeat cannot rewind ───────────── */
res = await call('PUT', { session: session({ at: iso(now - 60000), notes: [{ text: 'older', at: iso(now - 90000) }] }) });
same(res.status, 409, 'an older heartbeat is refused');
body = await res.json();
same(body.error, 'stale', 'and named as stale');
same(body.session.notes.length, 2, 'returning the stored copy so the caller can catch up');

res = await call('PUT', { session: session({ device: 'laptop-9', label: 'laptop', at: iso(now + 1000), capturing: false }) });
same(res.status, 200, 'a newer write from another device is accepted');
body = await call('GET').then((r) => r.json());
same(body.session.device, 'laptop-9', 'and the record now names the laptop');
same(body.session.capturing, false, 'with the microphone closed');

/* ── the window ───────────────────────────────────────────────── */
// Clear first: a stored, fresh record would (rightly) win against this one.
await call('DELETE');
res = await call('PUT', { session: session({ device: 'phone-1', at: iso(Date.now() - TTL_MS - 60000) }) });
same(res.status, 200, 'an old record can still be written');
body = await call('GET').then((r) => r.json());
same(body.session, null, 'but it is not handed back once the window has passed');
same(isFresh({ at: iso(Date.now() - TTL_MS - 1) }), false, 'four hours is the window');

/* ── what is kept ─────────────────────────────────────────────── */
const fat = sanitiseSession({
  device: 'd1',
  notes: Array.from({ length: 90 }, (_, i) => ({ text: `note ${i}`, at: 'x' })),
});
same(fat.notes.length, MAX_NOTES, 'notes are capped');
same(fat.notes[fat.notes.length - 1].text, 'note 89', 'keeping the newest');
same(sanitiseSession({ notes: [] }), null, 'a session without a device is refused');
same(sanitiseSession({ device: 'd1', notes: [{ text: '   ' }] }).notes.length, 0, 'blank notes are dropped');
same(sanitiseSession({ device: 'd1', notes: [{ text: 'x'.repeat(5000) }] }).notes[0].text.length, 1200, 'a note is clipped');

res = await call('PUT', { session: { device: 'd1' } }, { origin: 'https://elsewhere.example' });
same(res.status, 403, 'a write from another origin is refused');
res = await call('PUT', { session: { label: 'no device' } });
same(res.status, 400, 'a session without a device is refused');
res = await handleLiveSession(
  new Request(base, { method: 'PUT', headers: { 'x-sage-sync': SYNC }, body: '{not json' }),
  url,
  env,
);
same(res.status, 400, 'broken JSON is a bad request, not a crash');

/* ── clearing ─────────────────────────────────────────────────── */
res = await call('DELETE');
same(res.status, 200, 'the record can be cleared');
body = await call('GET').then((r) => r.json());
same(body.session, null, 'and reads as empty afterwards');
const files = await readdir(path.join(dir, 'live')).catch(() => []);
same(files.filter((name) => name.endsWith('.json')).length, 0, 'nothing is left on disk');

console.log(`  ${checks} checks passed`);
