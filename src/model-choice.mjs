/**
 * Automatic model choice and fallback, shared by chat turns and document OCR.
 *
 * The gateway lists what a key *can* call, not which is best, and the list
 * contains non-chat ids. Rank by capability keywords, prefer a concrete model
 * over a meta-router, cache per credential, and fall back to the next candidate
 * when an id is refused or silent. Image turns only try ids that accept images.
 */

/* ── automatic model choice ───────────────────────────────── */
const NON_CHAT = /embed|whisper|tts|speech|audio|transcribe|rerank|moderation|guard|dall|sdxl|stable-diffusion|flux|image-gen/i;

/* Providers whose transport is not configured on the gateway (Codex app-server,
   Cloudflare Playground's browser). They stay in /v1/models and rank high on
   their names, then answer 503 every time, so auto choice leaves them out. */
const UNCONFIGURED_PROVIDER = /^(cxa|codex-app-server|cfp|cloudflare-playground)\//i;

/** A model that answered nothing, or did not answer in time, is not first in
 * line next turn either. A slow one that answers on the second attempt still
 * gets picked first on the first attempt, so the same stall happens again.
 */
const MODEL_SILENT_MS = 5 * 60_000;

function rankModel(id) {
  const name = String(id || '').toLowerCase();
  let score = 50;
  if (/opus/.test(name)) score = 100;
  else if (/gpt-6|gpt-5/.test(name)) score = 98;
  else if (/sonnet/.test(name)) score = 95;
  else if (/(^|[-_/])o[34](\b|-)/.test(name)) score = 93;
  else if (/gemini.*pro/.test(name)) score = 92;
  else if (/reasoning/.test(name)) score = 82;
  else if (/gemini.*flash/.test(name)) score = 80;
  else if (/coding/.test(name)) score = 68;
  else if (/fast|mini|flash|small/.test(name)) score = 60;
  // The billable edge of the catalogue: cheap and free tiers are fallbacks, not
  // what a paid session should be spending its cap on.
  if (/cheap|thrifty|free|chaos/.test(name)) score -= 25;
  if (/no-think|nothink/.test(name)) score -= 10;
  if (/^auto\//.test(name)) score -= 12;
  return score;
}

function pickBestModel(models) {
  const usable = models.filter((id) => id && !NON_CHAT.test(id) && !UNCONFIGURED_PROVIDER.test(id));
  if (!usable.length) return '';
  return usable
    .map((id) => ({ id, score: rankModel(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0].id;
}

/**
 * The cheap end of the same list.
 *
 * Running notes are digested every twenty seconds for the length of a lecture,
 * so the model behind them should be the fastest thing the key can call rather
 * than the strongest. An essay is the opposite trade.
 */
function rankFastModel(id) {
  const name = String(id || '').toLowerCase();
  let score = 50;
  if (/flash|fast|mini|lite|small|haiku/.test(name)) score = 85;
  else if (/gemini.*pro|sonnet|gpt-5|gpt-6|opus|reasoning/.test(name)) score = 40;
  if (/cheap|thrifty/.test(name)) score += 10;
  if (/^auto\//.test(name)) score -= 10;
  return score;
}

function pickFastModel(models) {
  const usable = models.filter((id) => id && !NON_CHAT.test(id) && !UNCONFIGURED_PROVIDER.test(id));
  if (!usable.length) return '';
  return usable
    .map((id) => ({ id, score: rankFastModel(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0].id;
}

/* ── image turns ───────────────────────────────────────────── */
/* A picture must never go to a model that only reads text: that model answers
   with no error, about nothing it saw. Only ids that accept images are tried on
   a turn with pictures, and the gateway's own vision routes are the last resort. */
const VISION_ID = /(^|[-_\/])(vision|multimodal|omni|vl)([-_\/.:]|$)|llava|pixtral|internvl|moondream|minicpm-v|maverick|scout|gemma-?[34]|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|gpt-6|claude-(3|4|sonnet|opus|haiku)|(^|[-_\/])gemini([-_\/.:]|$)/i;
const VISION_GEN = /image|lyria|embedding|aihorde|banana|inpaint|deep-research|robotics/i;

function visionIds(models) {
  return (models || []).filter(
    (id) => id && !NON_CHAT.test(id) && !VISION_GEN.test(id) && !UNCONFIGURED_PROVIDER.test(id) && VISION_ID.test(id)
  );
}

/** Picture-first families and the proven image readers score above a bare name. */
function rankVisionModel(id) {
  const name = String(id || '').toLowerCase();
  let score = 50;
  if (/gemini.*(flash|pro)/.test(name) && !/lite/.test(name)) score = 96;
  else if (/gpt-6|gpt-5|opus/.test(name)) score = 92;
  else if (/gemini-4|gemini-3|sonnet/.test(name)) score = 90;
  else if (/gemma-?4|gemma-?3|nemotron.*(vl|omni)|llama-4/.test(name)) score = 84;
  else if (/vl|omni|vision|maverick|scout/.test(name)) score = 80;
  else if (/flash|mini|fast|lite/.test(name)) score = 78;
  // A preview or reasoning id spends the output budget thinking before it
  // writes. For reading a page, keep it just below the stable model of the
  // same family so a cut-off JSON reply does not become the usual pick.
  if (/preview|thinking|reasoning/.test(name)) score -= 3;
  if (/cheap|thrifty|free|chaos/.test(name)) score -= 25;
  if (/^auto\//.test(name)) score -= 12;
  return score;
}

function pickVisionModel(models) {
  const usable = visionIds(models);
  if (!usable.length) return '';
  return usable
    .map((id) => ({ id, score: rankVisionModel(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0].id;
}

/* ── transcription model choice ────────────────────────────── */
/* A gateway key lists every audio id it may call, and that list is longer than
   the single id an install configures. One provider runs out of accounts — codex
   answers "All accounts rate limited" — or the key's allowlist refuses a provider,
   while another audio id on the same key is answering. So the pick is made here. */
const AUDIO_ID = /(^|[-_/])(transcribe|whisper|stt|voxtral|mai-transcribe|speech-to-text)/i;

/** Accuracy first, then speed: a lecture chunk wants both, in that order. */
function rankAudioModel(id) {
  const name = String(id || '').toLowerCase();
  let score = 50;
  if (/whisper-large-v3-turbo/.test(name)) score = 92;
  else if (/whisper-large-v3|whisper-1/.test(name)) score = 90;
  else if (/gpt-4o-mini-transcribe|gpt-4o-transcribe/.test(name)) score = 88;
  else if (/mai-transcribe|voxtral/.test(name)) score = 80;
  else if (/gemini.*transcribe/.test(name)) score = 78;
  else if (/codex.*transcribe/.test(name)) score = 72;
  // A live model streams; one chunk of a file pays for the socket it keeps.
  if (/live/.test(name)) score -= 6;
  return score;
}

function audioModelsFor(models) {
  return (models || [])
    .filter((id) => id && AUDIO_ID.test(id))
    .map((id) => ({ id, score: rankAudioModel(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry) => entry.id);
}

/** The provider a model id belongs to: `openrouter/x/y` and `nvidia/y` differ. */
function providerOf(id) {
  const parts = String(id || '').split('/');
  return parts.length > 1 ? parts[0] : 'default';
}

/**
 * One id per provider. A key that lists eight openrouter ids lists one provider:
 * the first 403 refuses all of them, and trying the other seven spends a lecture
 * chunk's time to learn nothing.
 */
function onePerProvider(models) {
  const seen = new Set();
  const out = [];
  for (const id of models) {
    const provider = providerOf(id);
    if (seen.has(provider)) continue;
    seen.add(provider);
    out.push(id);
  }
  return out;
}

const modelCache = new Map();
const MODEL_TTL_MS = 10 * 60_000;
const FAST_TIMEOUT_MS = 30_000;
const BEST_TIMEOUT_MS = 120_000;
// One turn is bounded across every id it tries: a slow or silent model can
// otherwise keep the app waiting for minutes while the list falls through.
const FAST_TOTAL_MS = 45_000;
const BEST_TOTAL_MS = 90_000;

/** The model ids a credential may call, remembered for ten minutes. */
async function modelsForKey(cfg, refresh = false) {
  if (!cfg.key) return [];
  const cacheKey = `${cfg.baseUrl}|${cfg.key.slice(-12)}`;
  const hit = modelCache.get(cacheKey);
  if (!refresh && hit && Date.now() - hit.at < MODEL_TTL_MS) return hit.models;
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, {
      headers: { authorization: `Bearer ${cfg.key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return hit ? hit.models : [];
    const body = await res.json().catch(() => ({}));
    const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
    const models = list.map((entry) => String((entry && (entry.id || entry.name)) || entry)).filter(Boolean);
    // Keep the model that last answered across a refresh: the list changes far
    // less often than the ranking's first guess turns out to be wrong.
    modelCache.set(cacheKey, { ...hit, models, at: Date.now() });
    return models;
  } catch {
    return hit ? hit.models : [];
  }
}

function credentialKey(cfg) {
  return `${cfg.baseUrl}|${cfg.key.slice(-12)}`;
}

/**
 * Models the gateway said it does not serve, and when. A retired id stays in the
 * catalogue long after the route behind it is gone, so it must not be first in
 * line for the next ten minutes of turns either.
 */
const MODEL_GONE_MS = 10 * 60_000;

function goneModels(cfg) {
  const entry = modelCache.get(credentialKey(cfg)) || {};
  const gone = entry.gone || {};
  const silent = entry.silent || {};
  const at = Date.now();
  return new Set([
    ...Object.keys(gone).filter((id) => at - gone[id] < MODEL_GONE_MS),
    ...Object.keys(silent).filter((id) => at - silent[id] < MODEL_SILENT_MS),
  ]);
}

/** Forget a model the gateway does not serve, and the catalogue that listed it. */
function forgetModel(cfg, id) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key) || { models: [], at: 0 };
  const next = { ...entry, gone: { ...(entry.gone || {}), [id]: Date.now() }, at: 0 };
  if (entry.preferred === id) next.preferred = '';
  if (entry.preferredFast === id) next.preferredFast = '';
  if (entry.preferredVision === id) next.preferredVision = '';
  if (entry.preferredVisionFast === id) next.preferredVisionFast = '';
  if (entry.preferredStt === id) next.preferredStt = '';
  modelCache.set(key, next);
}

/** Mark an id that answered nothing or did not answer in time. It keeps being
 * tried on the current turn — the list was already short enough — but not on
 * the next one.
 */
function rememberSilent(cfg, id) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key) || { models: [], at: Date.now() };
  const silent = { ...(entry.silent || {}), [id]: Date.now() };
  modelCache.set(key, { ...entry, silent });
}

/* ── refused, or bad key? ───────────────────────────────────── */
/* The gateway names the reason in the body it sends back: `code` says what
   failed, and `type` covers an answer that carries no code. Matching that is
   exact, so a reply whose wording changes still reads right. A code the gateway
   starts using later is the only thing that needs a new line here, and both the
   chat loop and the transcribe loop use this one table. */
const REFUSED_CODES = new Set([
  'provider_not_configured', // no credential behind this provider
  'permission_denied', // the key's connection allowlist excludes it
  'model_not_found',
  'model_not_available',
  'model_retired',
  'model_disabled',
  'no_such_model',
  'invalid_model',
  'unsupported_model',
]);

/* A body with no code at all still carries a type. `authentication_error` is the
   key; these three are about the id or the provider the call named. */
const REFUSED_TYPES = new Set(['permission_error', 'model_error', 'not_found_error']);

/** The `code` and `type` the gateway put in its error body, lowercased. */
function gatewayError(detail) {
  let body;
  try {
    body = typeof detail === 'string' ? JSON.parse(detail) : detail;
  } catch {
    return { code: '', type: '' };
  }
  const error = body && typeof body === 'object' ? (body.error && typeof body.error === 'object' ? body.error : body) : {};
  return {
    code: String((error && error.code) || '').trim().toLowerCase(),
    type: String((error && error.type) || '').trim().toLowerCase(),
  };
}

/**
 * True when the failure is this id or its provider, not the key and not the turn.
 *
 * The gateway does not reserve a status for a refusal: a retired id answers 404,
 * a provider with no credentials answers 401 `provider_not_configured`, and an id
 * the key's connection allowlist excludes answers 403 `permission_denied`. So the
 * id is dropped and the next one tried, while a bad key stops the turn at once.
 */
function modelRefused(status, detail) {
  if (status === 404) return true;
  const { code, type } = gatewayError(detail);
  if (code) return REFUSED_CODES.has(code);
  return REFUSED_TYPES.has(type);
}

/** Whether a response or thrown error looks like a rejected key rather than a
 * model or provider problem. A rejected key should stop the turn, not fall back
 * to the next id.
 */
function isKeyRejected(status, detail) {
  if (status === 401 || status === 403) {
    const { code, type } = gatewayError(detail);
    // A 401/403 that names the model or its provider is a model problem, not a
    // key problem.
    if (code && REFUSED_CODES.has(code)) return false;
    if (type && REFUSED_TYPES.has(type)) return false;
    return true;
  }
  return false;
}

/* Codes about the provider behind the id, not the id itself: no credentials,
   the key's connection allowlist, or every account on it rate limited (429).
   One such answer means the other ids on that provider will answer the same
   way, so the turn moves to another provider instead of spending a call each. */
const PROVIDER_REFUSED_CODES = new Set([
  'provider_not_configured',
  'permission_denied',
  'codex_app_server_unconfigured',
]);

function providerRefused(status, detail) {
  if (status === 429) return true;
  const { code, type } = gatewayError(detail);
  if (code) return PROVIDER_REFUSED_CODES.has(code);
  return type === 'permission_error';
}

/** Remember the model that actually answered, per tier, so later turns skip the
    failures. A cheap model that works is worth remembering separately: paying
    the essay model for the running notes is the whole thing this avoids. */
function rememberModel(cfg, id, tier) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key) || { models: [], at: Date.now() };
  const field =
    tier === 'fast'
      ? 'preferredFast'
      : tier === 'visionFast'
        ? 'preferredVisionFast'
        : tier === 'vision'
          ? 'preferredVision'
          : tier === 'stt'
            ? 'preferredStt'
            : 'preferred';
  modelCache.set(key, { ...entry, [field]: id });
}

/**
 * Candidates in the order they should be tried: the model that last answered,
 * then the ranked list, then the configured default.
 *
 * A gateway's model list is what a key is *allowed* to call, not what the
 * gateway can currently serve — a fresh key lists `agy/claude-opus-4-6-thinking`
 * and then refuses it. So the ranking is a first guess, and the turn keeps the
 * first candidate that answers.
 */
async function modelCandidates(cfg, tier = 'best', refresh = false) {
  const models = await modelsForKey(cfg, refresh);
  const gone = goneModels(cfg);
  const score = tier === 'fast' ? rankFastModel : rankModel;
  const ranked = models
    .filter((id) => id && !NON_CHAT.test(id) && !UNCONFIGURED_PROVIDER.test(id) && !gone.has(id))
    .map((id) => ({ id, score: score(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry) => entry.id);

  const cached = modelCache.get(credentialKey(cfg)) || {};
  const remembered = tier === 'fast' ? cached.preferredFast : cached.preferred;
  const preferred = gone.has(remembered) ? '' : remembered;
  // A provider that refused this key a moment ago is not first in line again.
  const pool = withoutRefusedProviders(cfg, ranked);
  // The gateway's own route is the quickest way to a served model on a fresh
  // credential: the raw ranking starts with ids whose provider is cooling down,
  // and cfg.chatModel can name a default the gateway no longer serves (a 404
  // that can take half a minute). A model that already answered stays first;
  // the route is next when the key lists it, or when the catalogue could not be
  // read at all. A configured default is kept only when the key lists it, so an
  // unsupported default costs no call.
  const route = tier === 'fast' ? 'auto/best-fast' : 'auto/best-chat';
  const routeReady = models.includes(route) || !models.length;
  const defaultModel = !models.length || models.includes(cfg.chatModel) ? cfg.chatModel : '';
  const ordered = [preferred, routeReady ? route : '', ...pool.slice(0, 5), defaultModel].filter(
    (id) => id && !gone.has(id)
  );
  return [...new Set(withoutRefusedProviders(cfg, ordered))].slice(0, 7);
}

/**
 * Candidates for a turn that carries pictures: only ids that accept images.
 *
 * The gateway names its vision routes in the catalogue, so they are used when
 * listed and never invented. A configured vision model takes a place only when
 * the key lists it, so a default no provider serves costs no call.
 */
async function visionCandidates(cfg, tier = 'best', refresh = false) {
  const models = await modelsForKey(cfg, refresh);
  const gone = goneModels(cfg);
  const score = tier === 'fast' ? rankFastModel : rankVisionModel;
  const ranked = visionIds(models)
    .filter((id) => !gone.has(id))
    .map((id) => ({ id, score: score(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry) => entry.id);

  const cached = modelCache.get(credentialKey(cfg)) || {};
  const remembered = tier === 'fast' ? cached.preferredVisionFast : cached.preferredVision;
  const preferred = gone.has(remembered) ? '' : remembered;
  const configured = models.includes(cfg.visionModel) && !gone.has(cfg.visionModel) ? cfg.visionModel : '';
  const routes = ['auto/best-vision', 'auto/vision'].filter((id) => models.includes(id));
  const pool = withoutRefusedProviders(cfg, ranked);
  const ordered = [preferred, ...pool.slice(0, 4), configured, ...routes].filter((id) => id && !gone.has(id));
  return [...new Set(withoutRefusedProviders(cfg, ordered))].slice(0, 7);
}

/**
 * The speech models to try, best first: the one that last answered, then the
 * pinned id, then the best audio ids this key lists, then the configured default.
 * A chunk of a lecture waits for this, so the list is short and the winner is
 * remembered for ten minutes.
 */
async function transcribeCandidates(cfg) {
  const cached = modelCache.get(credentialKey(cfg)) || {};
  const dead = new Set(refusedProviders(cfg));
  const listed = onePerProvider(audioModelsFor(await modelsForKey(cfg)));
  // A provider that refused a moment ago is not asked again: the id after it is
  // the one worth the wait. When every provider is in that window, they are all
  // tried anyway — the window can end at any moment.
  const live = listed.filter((id) => !dead.has(providerOf(id)));
  const order = [
    cached.preferredStt,
    cfg.transcribePinned ? cfg.transcribeModel : '',
    ...(live.length ? live : listed),
    cfg.transcribeModel,
    'whisper-1',
  ];
  const picks = [...new Set(order.filter(Boolean))];
  return (live.length ? picks.filter((id) => !dead.has(providerOf(id))) : picks).slice(0, 6);
}

/** How long a provider that refused this key is left alone. */
const PROVIDER_REFUSED_MS = 10 * 60_000;

/** Providers refused this credential a moment ago, and when. */
function refusedProviders(cfg) {
  const entry = modelCache.get(credentialKey(cfg)) || {};
  const dead = entry.refusedProviders || {};
  const now = Date.now();
  return Object.keys(dead).filter((provider) => now - dead[provider] < PROVIDER_REFUSED_MS);
}

/**
 * Ids whose provider has not refused this credential in the last few minutes.
 * When every id is from such a provider, all are kept: the window can end at
 * any moment, and a turn must still try.
 */
function withoutRefusedProviders(cfg, ids) {
  const dead = new Set(refusedProviders(cfg));
  if (!dead.size) return ids;
  const live = ids.filter((id) => !dead.has(providerOf(id)));
  return live.length ? live : ids;
}

/** Remember that a provider refused this credential, for chat, OCR and speech. */
function rememberRefusal(cfg, model) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key) || { models: [], at: Date.now() };
  const refused = { ...(entry.refusedProviders || {}), [providerOf(model)]: Date.now() };
  modelCache.set(key, { ...entry, refusedProviders: refused });
}

/** The provider answered, so later turns may pick it again. */
function forgetRefusal(cfg, model) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key);
  if (!entry || !entry.refusedProviders) return;
  const provider = providerOf(model);
  if (!(provider in entry.refusedProviders)) return;
  const refused = { ...entry.refusedProviders };
  delete refused[provider];
  modelCache.set(key, { ...entry, refusedProviders: refused });
}
/**
 * Run one turn with the model fallback: try the pinned id, then the ranked
 * candidates — only image-capable ones when the turn carries a picture — and
 * skip a provider that refused the whole provider on this turn or a moment
 * ago. If every listed id was refused, read the list again past the cache and
 * try what appeared.
 *
 * `ask(model)` makes the upstream call and returns its Response. The first id
 * that answers with text is remembered for its tier so the next turn starts
 * with it.
 *
 * The call itself uses a shorter timeout on the fast tier so the running notes
 * and the spoken phrasing do not wait two minutes on a stalled model.
 *
 * Returns `{ ok: true, model, response, content, payload }`, or
 * `{ ok: false, keyRejected: { status } | null, tried, upstreamStatus, detail }`.
 */
export async function answerWithFallback(cfg, { tier = 'best', wantsVision = false, pinned = '', requireJson = false, ask, totalMs }) {
  const budget = Number(totalMs) > 0 ? Number(totalMs) : tier === 'fast' ? FAST_TOTAL_MS : BEST_TOTAL_MS;
  const deadline = Date.now() + budget;
  const remaining = () => Math.max(0, deadline - Date.now());
  // One id never gets the whole turn: the ask is given the time left, and the
  // race is the guard for an ask that ignores the timeout. Without this, a
  // stalled model keeps Read & extract waiting for minutes while every
  // candidate ahead of a working one is tried in turn.
  const wrappedAsk = (candidate) => {
    const left = remaining();
    if (left <= 0) return Promise.resolve([null, new Error('The turn ran out of time before the model answered.')]);
    const call = Promise.resolve().then(() => ask(candidate, left));
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish([null, new Error('The model did not answer in time.')]), Math.max(1, left));
      call.then(
        (response) => finish([response]),
        (error) => finish([null, error])
      );
    });
  };
  let upstream = null;
  let fatal = null;
  let detail = '';
  const tried = new Set();
  // Providers refused on this turn: their other ids answer the same way, so
  // each is skipped without a call. Earlier turns' refusals are already kept
  // out of the candidate list, which still offers them when nothing else is left.
  const deadProviders = new Set();
  const picked = wantsVision ? (tier === 'fast' ? 'visionFast' : 'vision') : tier;

  /** Try each id not tried yet; the first usable answer ends the search. */
  const attempt = async (list) => {
    for (const candidate of list) {
      if (!candidate || tried.has(candidate)) continue;
      if (deadProviders.has(providerOf(candidate))) continue;
      if (remaining() <= 0) {
        detail = detail || 'The turn ran out of time while models were tried.';
        break;
      }
      tried.add(candidate);
      let response;
      let error;
      try {
        [response, error] = await wrappedAsk(candidate);
      } catch (err) {
        // A timeout or a dropped socket is this id's problem, not the turn's:
        // the next candidate is worth the call.
        upstream = null;
        detail = String((err && err.message) || err);
        rememberSilent(cfg, candidate);
        continue;
      }
      if (error) {
        // A timeout or a dropped socket is this id's problem, not the turn's:
        // the next candidate is worth the call.
        upstream = null;
        detail = String((error && error.message) || error);
        if (error instanceof Response) {
          if (error.status === 401 || error.status === 403) {
            fatal = error;
            return null;
          }
          rememberSilent(cfg, candidate);
          continue;
        }
        rememberSilent(cfg, candidate);
        continue;
      }
      if (response.ok) {
        const payload = await response.json().catch(() => null);
        const raw = payload?.choices?.[0]?.message?.content;
        const content = Array.isArray(raw) ? raw.map((p) => p?.text || '').join('') : String(raw || '');
        const finish = payload?.choices?.[0]?.finish_reason;
        // A structured reply cut off at the token limit is incomplete JSON, so
        // the app would see an empty form. Try the next model instead, and do
        // not remember this one as the preferred pick for the next turn.
        if (requireJson && content.trim() && (finish === 'length' || finish === 'max_tokens')) {
          upstream = response;
          detail = 'The model ran out of tokens before the JSON reply was complete.';
          rememberSilent(cfg, candidate);
          continue;
        }
        // An id that answers with no text has not answered: the next one is.
        if (content.trim()) {
          rememberModel(cfg, candidate, picked);
          forgetRefusal(cfg, candidate);
          return { ok: true, model: candidate, response, content, payload };
        }
        upstream = response;
        detail = 'The model returned nothing.';
        rememberSilent(cfg, candidate);
        continue;
      }
      upstream = response;
      detail = await response.text().catch(() => '');
      // A model the gateway does not serve is dropped from the cache, which also
      // makes the next turn read the catalogue again instead of trusting it.
      if (modelRefused(response.status, detail)) {
        forgetModel(cfg, candidate);
        if (providerRefused(response.status, detail)) {
          deadProviders.add(providerOf(candidate));
          rememberRefusal(cfg, candidate);
        }
        continue;
      }
      // A provider-wide refusal (rate limited, or refused by type without a
      // model code) skips the rest of that provider this turn and is remembered
      // for the next one. A 429 is the provider's accounts, so the other ids on
      // it would answer the same way.
      if (providerRefused(response.status, detail)) {
        deadProviders.add(providerOf(candidate));
        rememberRefusal(cfg, candidate);
        continue;
      }
      // A rejected key answers the same way from every id, so stop here.
      if (isKeyRejected(response.status, detail)) {
        fatal = response;
        return null;
      }
      // No text came back, or the call timed out: that is this id, not the
      // turn, and the next one is worth the call. A slow model that answers on
      // the second attempt only repeats the stall if it is first next turn.
      rememberSilent(cfg, candidate);
      continue;
    }
    return null;
  };

  const candidates = (refresh) =>
    wantsVision ? visionCandidates(cfg, tier, refresh) : modelCandidates(cfg, tier, refresh);

  let answer = null;
  if (remaining() > 0) answer = await attempt([pinned, ...(await candidates(false))].filter(Boolean));
  // Every listed id was refused, so the list itself is the stale part: read it
  // again, past the ten-minute cache, and try what has appeared since. A turn
  // that has spent its budget stops here rather than starting a second search.
  if (!answer && !fatal && remaining() > 0) answer = await attempt(await candidates(true));

  if (!answer && fatal) {
    if (fatal instanceof Response) {
      return { ok: false, keyRejected: { status: fatal.status }, tried: tried.size, upstreamStatus: fatal.status, detail: '' };
    }
    return { ok: false, keyRejected: { status: 502 }, tried: tried.size, upstreamStatus: 502, detail: String((fatal && fatal.message) || fatal) };
  }

  if (answer) return answer;
  return {
    ok: false,
    keyRejected: fatal ? { status: fatal.status } : null,
    tried: tried.size,
    upstreamStatus: upstream ? upstream.status : 0,
    detail: detail || 'The turn ran out of time before any model answered.',
  };
}

export {
  modelCache,
  credentialKey,
  modelsForKey,
  goneModels,
  modelRefused,
  isKeyRejected,
  rememberModel,
  rememberRefusal,
  forgetRefusal,
  rememberSilent,
  transcribeCandidates,
  pickBestModel,
  pickFastModel,
  pickVisionModel,
  FAST_TIMEOUT_MS,
  BEST_TIMEOUT_MS,
  FAST_TOTAL_MS,
  BEST_TOTAL_MS,
};
