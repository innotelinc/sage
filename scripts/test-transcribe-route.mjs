/**
 * Transcription picks a model that answers.
 *
 * A gateway key lists every audio id it may call, and the one id an install
 * configures can stop answering: codex answers "All accounts rate limited" while
 * another audio id on the same key is fine, and a key's connection allowlist
 * refuses a whole provider with 403. Nobody should have to work out which id is
 * live, so the server ranks the audio ids, tries them in order, and remembers the
 * one that spoke.
 *
 * The gateway is stubbed here: what matters is the order of the attempts and what
 * a caller is told when none of them answers.
 */
import assert from 'node:assert/strict';

let checks = 0;
const ok = (value, message) => {
  assert.ok(value, message);
  checks += 1;
};
const same = (actual, expected, message) => {
  assert.equal(actual, expected, message);
  checks += 1;
};

// The estate key lists twelve audio ids, six of them openrouter; that provider is
// refused by the key's allowlist, so the list has to be as long as the real one
// for this test to hold the attempt budget.
const LIST = [
  { id: 'stub/chat' },
  { id: 'openrouter/openai/whisper-large-v3-turbo' },
  { id: 'openrouter/openai/whisper-1' },
  { id: 'openrouter/openai/gpt-4o-mini-transcribe' },
  { id: 'openrouter/openai/gpt-4o-transcribe' },
  { id: 'nvidia/openai/whisper-large-v3' },
  { id: 'codex/transcribe' },
  { id: 'gemini/gemini-3.5-transcribe-live' },
];

/* The gateway, as this test needs it: a list, and a status per model id. The body
   carries the `code` and `type` the real gateway sends, because that is what the
   server reads to tell a refused id from a bad key. */
function errorFor(code, model) {
  if (code === 401) return { message: `[${model}] rejected`, code: 'invalid_api_key', type: 'authentication_error' };
  if (code === 403) return { message: `[${model}] refused`, code: 'permission_denied', type: 'permission_error' };
  return { message: `[${model}] refused` };
}
let calls = [];
let status = {};
let answer = '';
const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.endsWith('/models')) {
    return new Response(JSON.stringify({ data: LIST }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const model = init.body && typeof init.body.get === 'function' ? String(init.body.get('model') || '') : '';
  calls.push(model);
  const code = status[model] || 200;
  if (code !== 200) {
    return new Response(JSON.stringify({ error: errorFor(code, model) }), { status: code });
  }
  return new Response(JSON.stringify({ text: answer }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { handleRequest } = await import('../src/app.mjs');

const GEMINI = 'gemini/gemini-3.5-transcribe-live';

const transcribe = (env) => {
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' }), 'chunk.wav');
  return handleRequest(
    new Request('http://localhost/api/transcribe', {
      method: 'POST',
      // A caller bringing its own gateway key pays for its own turn, so the sync
      // gate is not what this test is about.
      headers: {},
      body: form,
    }),
    env,
    // The sync gate has its own test; this one is about which speech model is used.
    { authorise: () => true }
  );
};

/* ── one provider is out, the next answers ────────────────────── */
status = {
  'whisper-1': 429,
  'openrouter/openai/whisper-large-v3-turbo': 403,
  'openrouter/openai/whisper-1': 403,
  'openrouter/openai/gpt-4o-mini-transcribe': 403,
  'openrouter/openai/gpt-4o-transcribe': 403,
  'nvidia/openai/whisper-large-v3': 403,
  'codex/transcribe': 429,
};
answer = 'water moves down the potential gradient';
const env = { AI_API_KEY: 'route-key-0123456789' };

let res = await transcribe(env);
let body = await res.json();
same(res.status, 200, 'a rate-limited codex and a refused allowlist still transcribe');
ok(calls.length <= 4, `one id per provider, so a refused provider costs one request (took ${calls.length})`);
same(body.text, answer, 'the text comes from the model that answered');
same(body.model, GEMINI, 'and the answer names it');
ok(calls.includes('codex/transcribe'), 'the rate-limited model was tried');
ok(calls.includes(GEMINI), 'and the model that answered was tried after it');
same(calls[calls.length - 1], GEMINI, 'the last attempt is the one that spoke');

/* ── the winner is remembered ─────────────────────────────────── */
calls = [];
status = { 'whisper-1': 429, 'openrouter/openai/whisper-large-v3-turbo': 403, 'codex/transcribe': 429 };
res = await transcribe(env);
body = await res.json();
same(res.status, 200, 'the next chunk is transcribed');
same(calls.length, 1, 'with one request, not four');
same(calls[0], GEMINI, 'straight to the model that answered last time');

/* ── a pin is the first attempt, not a fence ──────────────────── */
calls = [];
status = {
  'codex/transcribe': 429,
  'openrouter/openai/whisper-large-v3-turbo': 403,
  'nvidia/openai/whisper-large-v3': 403,
};
const pinned = { AI_API_KEY: 'pin-key-9876543210', AI_TRANSCRIBE_MODEL: 'codex/transcribe' };
res = await transcribe(pinned);
body = await res.json();
same(res.status, 200, 'a pinned model that is rate limited falls over to one that answers');
same(calls[0], 'codex/transcribe', 'the pinned model is tried first');
same(body.model, GEMINI, 'and the answer comes from the model that answered');

/* ── health says what will be used, and whether it was chosen ──── */
let health = await (await handleRequest(new Request('http://localhost/api/health'), pinned, {})).json();
same(health.transcribeModel, GEMINI, 'health names the model that answered');
same(health.transcribeAuto, false, 'health says the operator pinned a model');
health = await (await handleRequest(new Request('http://localhost/api/health'), env, {})).json();
same(health.transcribeModel, GEMINI, 'health names the remembered model');
same(health.transcribeAuto, true, 'and says the model was chosen here');

/* ── a provider the gateway has no credential for falls over ────── */
calls = [];
const unserved =
  '{"error":{"message":"No credentials for provider: openai. The catalog also lists this model as openrouter/openai/whisper-1","code":"provider_not_configured","type":"authentication_error"}}';
const realStatus = status;
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.endsWith('/models')) {
    return new Response(JSON.stringify({ data: LIST }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const model = String(init.body.get('model') || '');
  calls.push(model);
  if (model === GEMINI) return new Response(JSON.stringify({ text: 'from gemini' }), { status: 200 });
  return new Response(unserved, { status: 400 });
};
res = await transcribe({ AI_API_KEY: 'unserved-key-333333' });
body = await res.json();
same(res.status, 200, 'a provider the gateway has no credential for falls over to one it has');
same(body.model, GEMINI, 'and the answer names the model that served it');
ok(calls.length > 1, 'a 400 that names a missing provider did not end the attempt');
ok(calls[calls.length - 1] === GEMINI, 'the last id tried is the one that answered');
status = realStatus;

/* ── a provider with no credentials answers 401, and that is not the key ── */
calls = [];
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.endsWith('/models')) {
    return new Response(JSON.stringify({ data: LIST }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const model = String(init.body.get('model') || '');
  calls.push(model);
  if (model === GEMINI) return new Response(JSON.stringify({ text: 'from gemini' }), { status: 200 });
  return new Response(
    JSON.stringify({ error: { message: `No active credentials for provider: ${model}`, code: 'provider_not_configured', type: 'authentication_error' } }),
    { status: 401 }
  );
};
res = await transcribe({ AI_API_KEY: 'no-provider-key-444444' });
body = await res.json();
same(res.status, 200, 'a 401 for a provider with no credentials falls over to one that has them');
same(body.model, GEMINI, 'and the answer names the model that served it');
ok(calls.length > 1, 'and the first refusal did not end the attempt');


/* ── audio that no model can read is reported once ─────────────── */
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.endsWith('/models')) {
    return new Response(JSON.stringify({ data: LIST }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const model = String(init.body.get('model') || '');
  calls.push(model);
  const code = status[model] || 200;
  if (code !== 200) {
    // A 403 here is the allowlist refusing that provider; a 400 is the audio.
    const error = code === 403 ? errorFor(code, model) : { message: 'cannot read this audio', code: 'invalid_request_error', type: 'invalid_request_error' };
    return new Response(JSON.stringify({ error }), { status: code });
  }
  return new Response(JSON.stringify({ text: answer }), { status: 200 });
};
calls = [];
status = {};
for (const entry of LIST) status[entry.id] = 400;
status['whisper-1'] = 400;
const bad = { AI_API_KEY: 'bad-audio-key-111111' };
res = await transcribe(bad);
body = await res.json();
same(res.status, 502, 'audio every model refuses is reported as an upstream error');
same(calls.length, 1, 'a 400 does not fan out to four models');
same(body.error, 'upstream_error', 'and it says where it failed');

/* ── the reported reason is the first real one ────────────────── */
// The list ends with the bare `whisper-1` default, which can only say "no
// credentials for provider: openai". That answer hides why the audio was not
// read, so the first failure that is not a refusal is the one a caller sees.
calls = [];
status = {};
for (const entry of LIST) status[entry.id] = 403;
status[GEMINI] = 500;
status['whisper-1'] = 400;
res = await transcribe({ AI_API_KEY: 'dark-audio-key-555555' });
body = await res.json();
same(res.status, 502, 'audio no model could read is an upstream error');
same(body.model, GEMINI, 'the model named is the first that could not read it, not the default');

/* ── a bad key is reported as a bad key ───────────────────────── */
calls = [];
status = {};
for (const entry of LIST) status[entry.id] = 401;
status['whisper-1'] = 401;
res = await transcribe({ AI_API_KEY: 'dead-key-222222' });
body = await res.json();
same(res.status, 401, 'a rejected key is answered as a rejected key');
same(body.error, 'bad_key', 'named for what it is');
same(calls.length, 1, 'and tried once, not four times');

globalThis.fetch = realFetch;
console.log(`check-transcribe-route: ${checks} checks passed`);
