/**
 * A retired model must not fail the turn.
 *
 * The gateway keeps listing model ids after the route behind them is gone, so a
 * turn that trusts the catalogue — or the id it liked on the last turn — answers
 * "Model provider returned 404" until a person picks a new model by hand. These
 * cases hold the server to picking one by itself, in the same turn, and never
 * asking the retired id again.
 *
 * Run with: node scripts/test-model-fallback.mjs
 */
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.mjs';
import { answerWithFallback } from '../src/model-choice.mjs';

const BASE = 'https://gw.test/v1';

const realFetch = globalThis.fetch;
const calls = [];
let catalogue = () => [];
let answers = () => new Response('{}', { status: 404 });
let modelsCalls = 0;
let lastHeaders = {};
let lastBody = {};

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.endsWith('/models')) {
    const served = modelsCalls;
    modelsCalls += 1;
    const ids = catalogue(served);
    return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  const body = JSON.parse(init.body || '{}');
  calls.push(body.model);
  lastHeaders = init.headers || {};
  lastBody = body;
  return answers(body.model);
};

const ok = () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: '{"answer":"Osmosis.","working":"Water moves to the solute.","confidence":0.9,"why":"standard","sayThis":"Osmosis."}' } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

const gone = (model) =>
  new Response(JSON.stringify({ error: { message: `no model provider for ${model}` } }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });

const runtime = { authorise: () => true };

let turn = 0;
function ask({ model, key, mode = 'answer', images, maxTokens } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers['x-ai-key'] = key;
  if (model) headers['x-ai-model'] = model;
  return handleRequest(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mode,
        text: 'What is osmosis?',
        temperature: 0.2,
        ...(images ? { images } : {}),
        ...(maxTokens ? { maxTokens } : {}),
      }),
    }),
    { AI_BASE_URL: BASE, AI_API_KEY: key || `sk-test-key-${++turn}` },
    runtime
  );
}

function reset({ models, reply }) {
  calls.length = 0;
  modelsCalls = 0;
  catalogue = models;
  answers = reply;
}

/* ── one retired id does not end the turn ── */
reset({
  models: () => ['agy/opus-retired', 'agy/sonnet-live'],
  reply: (model) => (model === 'agy/opus-retired' ? gone(model) : ok()),
});
const first = await ask({ key: 'sk-case-one-000001' });
const firstBody = await first.json();
assert.equal(first.status, 200, 'a 404 on the best id must not fail the turn');
assert.equal(firstBody.model, 'agy/sonnet-live', 'the model that answered is the one reported');
assert.deepEqual(calls, ['agy/opus-retired', 'agy/sonnet-live'], 'the retired id is tried once, then the next');

/* ── the next turn does not ask the retired id again ── */
calls.length = 0;
const readsBefore = modelsCalls;
const second = await ask({ key: 'sk-case-one-000001' });
const secondBody = await second.json();
assert.equal(second.status, 200);
assert.equal(secondBody.model, 'agy/sonnet-live');
assert.deepEqual(calls, ['agy/sonnet-live'], 'the retired id is not in line any more');
assert.ok(modelsCalls - readsBefore <= 1, 'the stale catalogue is re-read at most once');

/* ── every listed id is retired, so the catalogue is read again ── */
reset({
  models: (served) => (served === 0 ? ['agy/opus-retired', 'agy/sonnet-retired'] : ['nvidia/fresh-model']),
  reply: (model) => (model === 'nvidia/fresh-model' ? ok() : gone(model)),
});
const stale = await ask({ key: 'sk-case-two-000002' });
const staleBody = await stale.json();
assert.equal(stale.status, 200, 'a stale catalogue must be re-read, not reported as an outage');
assert.equal(staleBody.model, 'nvidia/fresh-model');
assert.equal(modelsCalls, 2, 'the catalogue is read again past the cache');
assert.deepEqual(
  calls.filter((model) => model === 'agy/opus-retired' || model === 'agy/sonnet-retired').sort(),
  ['agy/opus-retired', 'agy/sonnet-retired'],
  'each retired id is tried once, not twice'
);

/* ── a model pinned on the request falls back the same way ── */
reset({
  models: () => ['agy/sonnet-live'],
  reply: (model) => (model === 'agy/pinned-retired' ? gone(model) : ok()),
});
const pinned = await ask({ key: 'sk-case-three-0003', model: 'agy/pinned-retired' });
const pinnedBody = await pinned.json();
assert.equal(pinned.status, 200, 'a pinned model that is gone must not end the turn');
assert.equal(pinnedBody.model, 'agy/sonnet-live', 'the answer names the model that really replied');

/* ── a rejected key is not retried down the list ── */
reset({
  models: () => ['agy/opus', 'agy/sonnet'],
  reply: () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 }),
});
const rejected = await ask({ key: 'sk-case-four-00004' });
const rejectedBody = await rejected.json();
assert.equal(rejected.status, 401);
assert.equal(rejectedBody.error, 'bad_key');
assert.equal(calls.length, 1, 'one rejected key is the same answer from every id');

/* ── an id the gateway refuses by name is also dropped ── */
reset({
  models: () => ['agy/opus-refused', 'agy/sonnet-live'],
  reply: (model) =>
    model === 'agy/opus-refused'
      ? new Response(JSON.stringify({ error: { message: 'model not available in the active live catalog', code: 'model_not_available' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      : ok(),
});
const refused = await ask({ key: 'sk-case-five-00005' });
const refusedBody = await refused.json();
assert.equal(refused.status, 200, 'a 400 that names the model is a model problem, not a turn problem');
assert.equal(refusedBody.model, 'agy/sonnet-live');

/* ── a provider with no credentials is a model problem, not a key problem ── */
reset({
  models: () => ['agy/sonnet-live'],
  reply: (model) =>
    model === 'probe/retired-model'
      ? new Response(JSON.stringify({ error: { message: 'No active credentials for provider: probe.', code: 'provider_not_configured' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      : ok(),
});
const noProvider = await ask({ key: 'sk-case-six-000006', model: 'probe/retired-model' });
const noProviderBody = await noProvider.json();
assert.equal(noProvider.status, 200, 'a provider with no credentials must not be reported as a bad key');
assert.equal(noProviderBody.model, 'agy/sonnet-live');

/* ── a real bad key is still a bad key ── */
reset({
  models: () => ['agy/sonnet-live'],
  reply: () => new Response(JSON.stringify({ error: { message: 'invalid api key', code: 'auth_001' } }), { status: 401 }),
});
const badKey = await ask({ key: 'sk-case-seven-00007', model: 'agy/sonnet-live' });
assert.equal(badKey.status, 401, 'an auth failure is still reported as a bad key');
assert.equal((await badKey.json()).error, 'bad_key');
assert.equal(calls.length, 1);

/* ── the picker does not offer an id the gateway just refused ── */
function listModels(key) {
  return handleRequest(new Request('http://localhost/api/models'), { AI_BASE_URL: BASE, AI_API_KEY: key }, runtime);
}

reset({
  models: () => ['agy/opus-refused', 'agy/sonnet-live'],
  reply: (model) => (model === 'agy/opus-refused' ? gone(model) : ok()),
});
const pickTurn = await ask({ key: 'sk-case-eight-0008' });
assert.equal(pickTurn.status, 200);
await pickTurn.json();

const picker = await (await listModels('sk-case-eight-0008')).json();
assert.deepEqual(picker.models, ['agy/sonnet-live'], 'a refused id is not offered in the picker');
assert.equal(picker.best, 'agy/sonnet-live', 'the best pick is the model that answered');
assert.equal(picker.fast, 'agy/sonnet-live', 'the fast pick is also one the gateway served');

/* ── an id the key's allowlist excludes is a model problem too ── */
reset({
  models: () => ['local3b', 'agy/sonnet-live'],
  reply: (model) =>
    model === 'local3b'
      ? new Response(
          JSON.stringify({
            error: {
              message:
                "llama-cpp/qwen3b-abliterated: auth — [llama-cpp] 1 connection(s) exist but are excluded by the API key's connection allowlist — review the connection routing constraints in the dashboard (HTTP 403)",
              type: 'permission_error',
              code: 'permission_denied',
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      : ok(),
});
const allowlisted = await ask({ key: 'sk-case-nine-00009', model: 'local3b' });
const allowlistedBody = await allowlisted.json();
assert.equal(allowlisted.status, 200, 'a 403 about the connection allowlist must not be reported as a bad key');
assert.equal(allowlistedBody.model, 'agy/sonnet-live', 'the next model answers');

/* ── a 403 about the key itself still stops the turn ── */
reset({
  models: () => ['local3b', 'agy/sonnet-live'],
  reply: () => new Response(JSON.stringify({ error: { message: 'this API key is disabled', type: 'auth_error', code: 'auth_003' } }), { status: 403 }),
});
const disabled = await ask({ key: 'sk-case-ten-000010', model: 'local3b' });
assert.equal(disabled.status, 401, 'a key that is switched off is still a bad key');
assert.equal((await disabled.json()).error, 'bad_key');
assert.equal(calls.length, 1, 'a disabled key is not retried against every id');

/* ── the wording does not decide; the code does ── */
reset({
  models: () => ['agy/sonnet-live'],
  reply: () =>
    new Response(
      JSON.stringify({ error: { message: 'model not found, unknown model, retired, no such model', code: 'invalid_api_key', type: 'authentication_error' } }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    ),
});
const wording = await ask({ key: 'sk-case-eleven-00011', model: 'agy/sonnet-live' });
assert.equal(wording.status, 401, 'a message that mentions a model does not turn a bad key into a model problem');
assert.equal((await wording.json()).error, 'bad_key');
assert.equal(calls.length, 1, 'and it stops at the first id');

/* ── a body with no code is read from its type ── */
reset({
  models: () => ['agy/sonnet-live', 'nvidia/typed-live'],
  reply: (model) =>
    model === 'agy/pinned-shut'
      ? new Response(JSON.stringify({ error: { message: 'refused', type: 'permission_error' } }), { status: 403 })
      : ok(),
});
const typed = await ask({ key: 'sk-case-twelve-00012', model: 'agy/pinned-shut' });
assert.equal(typed.status, 200, 'a type-only permission error falls back like the rest');
assert.equal((await typed.json()).model, 'nvidia/typed-live', 'and another provider answers, not a second agy id');

/* ── a model that times out, or answers nothing, is the same as one that is gone ── */
reset({
  models: () => ['agy/opus-quiet', 'agy/opus-slow', 'agy/sonnet-live'],
  reply: (model) => {
    if (model === 'agy/opus-slow') throw new Error('The operation was aborted due to timeout');
    if (model === 'agy/opus-quiet') return new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 });
    return ok();
  },
});
const flaky = await ask({ key: 'sk-case-thirteen-0013' });
const flakyBody = await flaky.json();
assert.equal(flaky.status, 200, 'a timed-out or empty model must not fail the turn');
assert.equal(flakyBody.model, 'agy/sonnet-live', 'the next model answers the turn');
assert.equal(calls.length, 3, 'each bad id is tried once, then the one that answers');

/* ── a provider-wide refusal skips the rest of that provider in the turn ── */
reset({
  models: () => ['agy/opus', 'agy/sonnet', 'nvidia/llama'],
  reply: (model) =>
    model.startsWith('agy/')
      ? new Response(JSON.stringify({ error: { message: 'excluded by allowlist', code: 'permission_denied', type: 'permission_error' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      : ok(),
});
const skipped = await ask({ key: 'sk-case-fourteen-014' });
const skippedBody = await skipped.json();
assert.equal(skipped.status, 200, 'a provider refused by the allowlist still lets another provider answer');
assert.equal(skippedBody.model, 'nvidia/llama');
assert.deepEqual(
  calls,
  ['agy/opus', 'nvidia/llama'],
  'after agy is refused, its second id is not called; a 404 on one id still tries the same provider (case one)'
);

/* ── a provider with no credentials is skipped for all its ids too ── */
reset({
  models: () => ['codex/opus', 'codex/gpt-6-sol', 'gemini/gemini-2.5-flash'],
  reply: (model) =>
    model.startsWith('codex/')
      ? new Response(JSON.stringify({ error: { message: 'No active credentials for provider: codex.', code: 'provider_not_configured' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      : ok(),
});
const providerOut = await ask({ key: 'sk-case-fifteen-0015' });
const providerOutBody = await providerOut.json();
assert.equal(providerOut.status, 200);
assert.equal(providerOutBody.model, 'gemini/gemini-2.5-flash');
assert.deepEqual(calls, ['codex/opus', 'gemini/gemini-2.5-flash'], 'a provider with no credentials is not asked for a second id');

/* ── a provider that is rate limited is skipped for the rest of the turn ── */
reset({
  models: () => ['agy/opus', 'agy/sonnet', 'nvidia/llama'],
  reply: (model) =>
    model.startsWith('agy/')
      ? new Response(JSON.stringify({ error: { message: 'All accounts rate limited' } }), { status: 429 })
      : ok(),
});
const busy = await ask({ key: 'sk-case-sixteen-0016' });
const busyBody = await busy.json();
assert.equal(busy.status, 200);
assert.equal(busyBody.model, 'nvidia/llama');
assert.deepEqual(calls, ['agy/opus', 'nvidia/llama'], 'one 429 ends the turn for that provider');

/* ── an image turn never asks a text-only model ── */
const IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
reset({
  models: () => ['agy/opus', 'gemini/gemini-2.5-flash'],
  reply: (model) =>
    model === 'agy/opus'
      ? new Response(JSON.stringify({ error: { message: 'a text-only model must not get a picture' } }), { status: 500 })
      : ok(),
});
const picture = await ask({ key: 'sk-case-seventeen-0017', images: [IMG] });
const pictureBody = await picture.json();
assert.equal(picture.status, 200, 'the image turn is answered by a model that reads images');
assert.equal(pictureBody.model, 'gemini/gemini-2.5-flash');
assert.deepEqual(calls, ['gemini/gemini-2.5-flash'], 'a text-only top pick is not tried on an image turn');

/* ── a refused vision id falls to the next vision id, not to a text model ── */
reset({
  models: () => ['agy/opus', 'gemini/gemini-2.5-flash', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
  reply: (model) => (model === 'gemini/gemini-2.5-flash' ? gone(model) : ok()),
});
const secondVision = await ask({ key: 'sk-case-eighteen-0018', images: [IMG] });
const secondVisionBody = await secondVision.json();
assert.equal(secondVision.status, 200);
assert.equal(secondVisionBody.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
assert.deepEqual(calls, ['gemini/gemini-2.5-flash', 'nvidia/nemotron-3.5-super-vl-120b-a12b'], 'only image-capable ids are tried');

/* ── the picker names the vision model that answered, and proves it answered ── */
const visionPicker = await (await listModels('sk-case-eighteen-0018')).json();
assert.equal(visionPicker.visionModel, 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'the picker names the model that read the picture');
assert.equal(visionPicker.visionVerified, true, 'and says it has already answered a picture');

/* ── a key with no image-capable model is told so, not given a blind answer ── */
reset({
  models: () => ['agy/opus', 'agy/sonnet'],
  reply: () => ok(),
});
const blind = await ask({ key: 'sk-case-nineteen-0019', images: [IMG] });
const blindBody = await blind.json();
assert.equal(blind.status, 502, 'no image-capable model is a clear failure, not a text model answer');
assert.equal(blindBody.error, 'no_vision_model');
assert.equal(calls.length, 0, 'no text-only model is asked to read a picture');

/* ── a provider refused by the allowlist is skipped on the next turn too ── */
reset({
  models: () => ['agy/opus', 'nvidia/llama'],
  reply: (model) =>
    model.startsWith('agy/')
      ? new Response(JSON.stringify({ error: { message: 'excluded by allowlist', code: 'permission_denied', type: 'permission_error' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      : ok(),
});
const refusedThen = await ask({ key: 'sk-remember-403-0001' });
assert.equal(refusedThen.status, 200);
assert.deepEqual(calls, ['agy/opus', 'nvidia/llama'], 'the first turn falls to the next provider');
calls.length = 0;
// The fast tier has no remembered model yet, and its ranking would try agy first.
const afterRefusal = await ask({ key: 'sk-remember-403-0001', mode: 'note' });
assert.equal(afterRefusal.status, 200);
assert.deepEqual(calls, ['nvidia/llama'], 'the next turn does not try the refused provider again');

/* ── a rate-limited provider is remembered the same way ── */
reset({
  models: () => ['agy/opus', 'nvidia/llama'],
  reply: (model) =>
    model.startsWith('agy/')
      ? new Response(JSON.stringify({ error: { message: 'All accounts rate limited' } }), { status: 429 })
      : ok(),
});
const limitedFirst = await ask({ key: 'sk-remember-429-0002' });
assert.equal(limitedFirst.status, 200);
calls.length = 0;
const limitedNext = await ask({ key: 'sk-remember-429-0002', mode: 'note' });
assert.equal(limitedNext.status, 200);
assert.deepEqual(calls, ['nvidia/llama'], 'a provider that answered 429 is skipped on the next turn too');

/* ── when every provider is in cooldown, they are tried anyway ── */
reset({
  models: () => ['agy/opus'],
  reply: () => new Response(JSON.stringify({ error: { message: 'All accounts rate limited' } }), { status: 429 }),
});
const allBusyFirst = await ask({ key: 'sk-remember-all-0003' });
assert.equal(allBusyFirst.status, 502, 'a turn with every provider rate limited is still an upstream error');
calls.length = 0;
const allBusyNext = await ask({ key: 'sk-remember-all-0003' });
assert.equal(allBusyNext.status, 502);
assert.ok(calls.length > 0, 'the cooldown does not leave the next turn with nothing to try');

/* ── a reasoning preview does not outrank the stable vision model ── */
reset({
  models: () => ['gemini/gemini-3-flash-preview', 'gemini/gemini-2.5-flash'],
  reply: () => ok(),
});
const rankedVision = await ask({ key: 'sk-vision-rank-0020', images: [IMG] });
const rankedVisionBody = await rankedVision.json();
assert.equal(rankedVision.status, 200);
assert.equal(rankedVisionBody.model, 'gemini/gemini-2.5-flash', 'the stable vision model is chosen before a reasoning preview');
assert.deepEqual(calls, ['gemini/gemini-2.5-flash']);

/* ── a structured reply cut off at the token limit falls to the next model ── */
const cutOff = () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: '{"answer":"Osmosis' }, finish_reason: 'length' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
reset({
  models: () => ['gemini/gemini-2.5-flash', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
  reply: (model) => (model === 'gemini/gemini-2.5-flash' ? cutOff() : ok()),
});
const cutTurn = await ask({ key: 'sk-vision-cut-0021', images: [IMG], mode: 'brief' });
const cutTurnBody = await cutTurn.json();
assert.equal(cutTurn.status, 200, 'the next model completes the turn');
assert.equal(cutTurnBody.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'a cut-off JSON reply is not accepted');
assert.ok(cutTurnBody.structured, 'the complete reply is parsed into the form');
assert.deepEqual(calls, ['gemini/gemini-2.5-flash', 'nvidia/nemotron-3.5-super-vl-120b-a12b']);
calls.length = 0;
const cutNext = await ask({ key: 'sk-vision-cut-0021', images: [IMG], mode: 'brief' });
assert.equal(cutNext.status, 200);
assert.deepEqual(calls, ['nvidia/nemotron-3.5-super-vl-120b-a12b'], 'the cut-off model is not remembered as the preferred pick');

/* ── a gateway provider with no transport is never chosen ── */
reset({
  models: () => ['cxa/gpt-6.2-sol', 'cfp/meta-llama/llama-3.3-70b-instruct-fp8-fast', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
  reply: () => ok(),
});
const liveVision = await ask({ key: 'sk-unconfigured-0022', images: [IMG] });
assert.equal(liveVision.status, 200);
assert.equal((await liveVision.json()).model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
assert.deepEqual(calls, ['nvidia/nemotron-3.5-super-vl-120b-a12b'], 'codex app-server and Playground are skipped');

reset({
  models: () => ['cxa/gpt-6.2-sol', 'cfp/meta-llama/llama-3.3-70b-instruct-fp8-fast', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
  reply: () => ok(),
});
const liveText = await ask({ key: 'sk-unconfigured-0023' });
assert.equal(liveText.status, 200);
assert.equal((await liveText.json()).model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
assert.deepEqual(calls, ['nvidia/nemotron-3.5-super-vl-120b-a12b']);

/* ── the gateway's shared memory and memory tools are left out ── */
reset({ models: () => ['gemini/gemini-2.5-flash'], reply: () => ok() });
const noMemory = await ask({ key: 'sk-no-memory-0024' });
assert.equal(noMemory.status, 200);
assert.equal(lastHeaders['x-omniroute-no-memory'], 'true', 'Sage opts out of gateway memory and skills');

/* ── an older app asking for 1600 tokens still gets the full brief budget ── */
reset({ models: () => ['gemini/gemini-2.5-flash'], reply: () => ok() });
const oldBrief = await ask({ key: 'sk-brief-budget-0025', mode: 'brief', images: [IMG], maxTokens: 1600 });
assert.equal(oldBrief.status, 200);
assert.equal(lastBody.max_tokens, 4000, 'a brief keeps 4000 tokens even when the old app asks for 1600');

/* ── the fast tier asks the gateway route before slow raw ids ── */
reset({
  models: () => ['auto/best-fast', 'cf/@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'gemini/gemini-2.5-flash'],
  reply: () => ok(),
});
const fastReady = await ask({ key: 'sk-fast-route-0026', mode: 'note' });
assert.equal(fastReady.status, 200);
assert.deepEqual(calls, ['auto/best-fast'], 'note and readiness turns go to auto/best-fast first');

/* ── the best tier asks the gateway route before raw ids and the stale default ── */
reset({
  models: () => ['auto/best-chat', 'codex/gpt-5.6-luna', 'gemini/gemini-2.5-flash'],
  reply: () => ok(),
});
const bestReady = await ask({ key: 'sk-best-route-0027' });
assert.equal(bestReady.status, 200);
assert.deepEqual(calls, ['auto/best-chat'], 'an uncached best turn goes to auto/best-chat first');

/* ── Read & extract runs on the fast route so a PDF note does not stall ── */
reset({
  models: () => ['auto/best-fast', 'auto/best-chat', 'gemini/gemini-2.5-flash'],
  reply: () => ok(),
});
const readTurn = await ask({ key: 'sk-read-fast-0028', mode: 'read' });
assert.equal(readTurn.status, 200);
assert.deepEqual(calls, ['auto/best-fast'], 'Read & extract runs on the fast route');

/* ── a stalled model stops at the turn budget, not after every id ── */
reset({ models: () => ['auto/best-fast', 'gemini/gemini-2.5-flash'], reply: () => ok() });
const stalledStart = Date.now();
const stalled = await answerWithFallback(
  { baseUrl: BASE, key: 'sk-deadline-0029', chatModel: 'gpt-4o-mini', visionModel: 'gpt-4o-mini', autoModel: true },
  { tier: 'fast', totalMs: 80, ask: () => new Promise(() => {}) }
);
assert.equal(stalled.ok, false, 'a stalled gateway does not hang the turn');
assert.ok(Date.now() - stalledStart < 1000, 'the turn returns at its budget');

globalThis.fetch = realFetch;
console.log('  model fallback: a retired model is skipped, the picker stops offering it, and the next turn skips it too');
