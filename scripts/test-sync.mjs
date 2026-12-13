/**
 * The workspace on the server, keyed by the app's own sync key.
 *
 * There is no access code and no instance-wide secret: the server issues a key on
 * first run and every device that holds the same key sees the same workspace.
 * The handler is exercised directly with a temporary data directory.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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

const dir = await mkdtemp(path.join(tmpdir(), 'sage-sync-'));
const { handleWorkspace } = await import('../src/workspace.mjs');
const { handleRequest } = await import('../src/app.mjs');

const SYNC = 'test-sync-key-0123456789abcdefghijklmnopqrstuvwxyz';
const OTHER = 'another-device-key-0123456789abcdefghijklmnopqrstuvwxyz';
const env = { SAGE_DATA_DIR: dir };
const base = 'http://localhost:8787/api/workspace';
const url = new URL(base);

const call = (method, body, headers = {}) =>
  handleWorkspace(
    new Request(base, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    url,
    env
  );

const workspace = (name = 'BIO 201') => ({
  activeId: 'c1',
  courses: [{ id: 'c1', persona: { course: name }, history: {}, memory: [], session: { notes: [], transcript: [] } }],
  timetable: [],
  savedAt: new Date().toISOString(),
});

/* ── identity ─────────────────────────────────────────────────── */
let res = await call('GET');
same(res.status, 401, 'no key means no workspace');
same((await res.json()).error, 'no_sync_key', 'and it names the missing app key');

res = await call('GET', undefined, { 'x-sage-sync': '   ' });
same(res.status, 401, 'a blank key is not an identity');

res = await call('GET', undefined, { 'x-access-code': SYNC });
same(res.status, 401, 'the old access-code header does not work');

/* ── a device that has never saved ────────────────────────────── */
res = await call('GET', undefined, { 'x-sage-sync': SYNC });
same(res.status, 200, 'a new key is answered');
let body = await res.json();
same(body.workspace, null, 'with nothing stored yet');
same(body.rev, '', 'and no revision');

/* ── saving and reading back ──────────────────────────────────── */
res = await call('PUT', { baseRev: '', workspace: workspace() }, { 'x-sage-sync': SYNC });
same(res.status, 200, 'a save from the app is accepted');
body = await res.json();
ok(body.rev, 'and comes back with a revision');

res = await call('GET', undefined, { 'x-sage-sync': SYNC });
body = await res.json();
same(res.status, 200, 'the same key reads it back');
same(body.workspace.courses[0].persona.course, 'BIO 201', 'with the course intact');
same(body.storedBy, 'this app', 'and the identity named');

/* ── a save through the proxy ─────────────────────────────────── */
// The live site reaches the container as http://localhost, so the browser's
// Origin says https://sage.innotel.tech while `url.origin` says that internal
// address. Every save from the deployed page had exactly this shape, and each
// was answered 403 — the app could read a workspace it could never write.
const proxied = (key, origin, extra = {}) =>
  handleWorkspace(
    new Request(base, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-sage-sync': key,
        origin,
        ...extra,
      },
      body: JSON.stringify({ baseRev: '', workspace: workspace('BIO 301') }),
    }),
    url,
    env
  );

res = await proxied('proxy-save-key-0123456789abcdefghijk', 'https://sage.innotel.tech', {
  'x-forwarded-host': 'sage.innotel.tech',
});
same(res.status, 200, 'a save whose Origin matches the proxy host is accepted');

res = await proxied('proxy-host-key-0123456789abcdefghijk', 'https://sage.innotel.tech', {
  'x-forwarded-host': 'sage.innotel.tech',
  host: 'evil.example',
});
same(res.status, 200, 'the forwarded host is what the Origin is compared with');

res = await proxied('proxy-evil-key-0123456789abcdefghijk', 'https://evil.example', {
  'x-forwarded-host': 'sage.innotel.tech',
});
same(res.status, 403, 'a write from another origin is still refused');

res = await handleWorkspace(
  new Request(base, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-sage-sync': 'origin-configured-key-0123456789abcdefgh', origin: 'https://sage.example.com' },
    body: JSON.stringify({ baseRev: '', workspace: workspace('BIO 302') }),
  }),
  url,
  { ...env, APP_ORIGIN: 'https://sage.example.com' }
);
same(res.status, 200, 'APP_ORIGIN names the site when the proxy rewrites the host');

/* ── another key is another workspace ─────────────────────────── */
res = await call('GET', undefined, { 'x-sage-sync': OTHER });
body = await res.json();
same(res.status, 200, 'another key is answered too');
same(body.workspace, null, 'and sees nothing of the first workspace');

res = await call('PUT', { baseRev: '', workspace: workspace('CHEM 101') }, { 'x-sage-sync': OTHER });
same(res.status, 200, 'the other key can save its own');
body = await call('GET', undefined, { 'x-sage-sync': SYNC }).then((r) => r.json());
same(body.workspace.courses[0].persona.course, 'BIO 201', 'the first workspace did not change');

/* ── two devices, one key: newer wins ─────────────────────────── */
const first = await call('GET', undefined, { 'x-sage-sync': SYNC }).then((r) => r.json());
res = await call('PUT', { baseRev: first.rev, workspace: workspace('BIO 202') }, { 'x-sage-sync': SYNC });
same(res.status, 200, 'a second device with the current revision can save');
res = await call('PUT', { baseRev: first.rev, workspace: workspace('BIO 203') }, { 'x-sage-sync': SYNC });
same(res.status, 409, 'a save on a stale revision is a conflict');
body = await res.json();
same(body.workspace.courses[0].persona.course, 'BIO 202', 'and the newer copy is handed back');

/* ── what is refused ──────────────────────────────────────────── */
res = await call('PUT', { baseRev: '', workspace: { activeId: 'c1', courses: [], timetable: [] } }, { 'x-sage-sync': SYNC });
same(res.status, 400, 'a workspace with no course is refused');
res = await call('PUT', { baseRev: '', workspace: workspace() }, { 'x-sage-sync': SYNC, origin: 'https://evil.example' });
same(res.status, 403, 'a write from another origin is refused');

/* ── clearing one workspace leaves the other ──────────────────── */
res = await call('DELETE', undefined, { 'x-sage-sync': SYNC });
same(res.status, 200, 'a key can clear its workspace');
body = await call('GET', undefined, { 'x-sage-sync': SYNC }).then((r) => r.json());
same(body.workspace, null, 'and it reads as empty afterwards');
body = await call('GET', undefined, { 'x-sage-sync': OTHER }).then((r) => r.json());
same(body.workspace.courses[0].persona.course, 'CHEM 101', 'while the other key keeps its own');

res = await call('DELETE', undefined, { 'x-sage-sync': OTHER });
same(res.status, 200, 'the other key can clear its own');
// The proxy-origin cases above saved under keys of their own; clear those too,
// so the count below still means this test left nothing behind.
for (const key of [
  'proxy-save-key-0123456789abcdefghijk',
  'proxy-host-key-0123456789abcdefghijk',
  'origin-configured-key-0123456789abcdefgh',
]) {
  await call('DELETE', undefined, { 'x-sage-sync': key });
}
const files = await readdir(path.join(dir, 'workspaces')).catch(() => []);
same(files.filter((name) => name.endsWith('.json')).length, 0, 'nothing is left on disk');

/* ── the routes that spend credits need the same key ──────────── */
const chat = (headers = {}) =>
  handleRequest(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ mode: 'note', text: 'hi' }),
    }),
    {},
    {}
  );

res = await chat();
same(res.status, 401, 'a chat turn without the app key is refused');
same((await res.json()).error, 'no_sync_key', 'and it names the missing key');

res = await chat({ 'x-access-code': SYNC });
same(res.status, 401, 'the old access-code header does not reach chat');

res = await chat({ 'x-sage-sync': 'short' });
same(res.status, 401, 'a key that is not the app\u2019s shape is refused');

// The key has to be one this server issued: a well-formed key typed by hand is
// exactly what the gate exists to refuse. The issuing route has its own test
// (scripts/test-sync-keys.mjs), so this one only holds the refusal.
res = await chat({ 'x-sage-sync': SYNC });
same(res.status, 401, 'a key this server did not issue is refused');
same((await res.json()).error, 'unknown_key', 'and is named as not issued here');



res = await handleRequest(new Request('http://localhost/api/health'), {}, {});
same(res.status, 200, 'health stays open to anyone');
res = await handleRequest(new Request('http://localhost/api/plans'), {}, {});
same(res.status, 200, 'the price list stays open');
res = await handleRequest(new Request('http://localhost/api/store'), {}, {});
ok(res.status !== 401, 'the catalog stays open');

await rm(dir, { recursive: true, force: true });
console.log(`  ${checks} checks passed`);
