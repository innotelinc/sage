/**
 * Framework-agnostic request handler shared by the Node dev server and the
 * Cloudflare Worker entry. No dependencies, standard Request/Response only.
 */
import { buildSystemPrompt, parseMemory, parseStructured, MODES } from './persona.mjs';
import { handleRelay } from './relay.mjs';
import { handleWorkspace } from './workspace.mjs';
import { handleLiveSession } from './livesession.mjs';
import { handleShare } from './share.mjs';
import { openSession, closeSession, accepts, isAudioOnly, recordFrame, readNotes } from './broadcast.mjs';
import { handleBroadcastAudio } from './broadcast-audio.mjs';
import { handleStore } from './store.mjs';
import { handleIap } from './iap.mjs';
import { handleSources } from './sources.mjs';
import { buildReader, findSections } from './reader.mjs';
import { publicPlans } from './plans.mjs';
import { synthesize, ttsConfig } from './tts.mjs';
import { issueSyncKey, isIssuedSyncKey } from './sync-keys.mjs';

const MAX_IMAGES = 6;
const MAX_TEXT = 24000;
const UPSTREAM_TIMEOUT_MS = 120000;

// The estate's OmniRoute gateway. Keys entered in the app are issued here, so it
// is also the default endpoint — one place to look when something is wrong.
const DEFAULT_BASE_URL = 'https://gateway.innotel.us/v1';
const MAX_KEY_LENGTH = 200;

export function resolveConfig(env = {}) {
  const baseUrl = String(env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  // AI_API_KEY is the name for an OmniRoute key; OPENAI_API_KEY is read too,
  // because that is the name an older .env and the Coolify app already carry.
  const key = env.AI_API_KEY || env.OPENAI_API_KEY || '';
  const chatModel = env.AI_CHAT_MODEL || 'gpt-4o-mini';
  return {
    baseUrl,
    key,
    chatModel,
    visionModel: env.AI_VISION_MODEL || chatModel,
    transcribeModel: env.AI_TRANSCRIBE_MODEL || 'whisper-1',
    // A pinned id is the first attempt, not a fence: an operator knows which model
    // they want, but not that its provider will run out of accounts at 3 a.m.
    transcribePinned: Boolean(env.AI_TRANSCRIBE_MODEL),
    // Audio does not always travel with chat: a gateway key can be minted with a
    // connection allowlist that reaches no audio model, and then transcription
    // answers 403 whatever the app does. These point transcription at a route
    // that does serve audio, on a key of its own.
    sttBaseUrl: String(env.STT_BASE_URL || env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    sttKey: env.STT_API_KEY || '',
    sttModel: env.STT_MODEL || env.AI_TRANSCRIBE_MODEL || 'whisper-1',
    // Where a bought session key is claimed from. Magnate mints the OmniRoute
    // key and hands back a token; this server trades the token for it.
    magnateUrl: String(env.MAGNATE_URL || 'https://magnate.innotel.us').replace(/\/+$/, ''),
    // No model is configured per device: the best one this key can call is
    // chosen per request unless AI_CHAT_MODEL pins the default explicitly.
    autoModel: true,
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function gatewayHosts(env = {}) {
  return String(env.GATEWAY_HOSTS || 'gateway.innotel.us')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * A key entered in the app's admin panel arrives per request. It is only ever
 * forwarded upstream, and the base URL is pinned to the gateway host, so this
 * cannot be turned into an open proxy or a way to spend someone else's credits.
 */
function withClientCredentials(request, env, cfg) {
  const key = String(request.headers.get('x-ai-key') || '').trim();
  const base = String(request.headers.get('x-ai-base') || '').trim();
  const model = String(request.headers.get('x-ai-model') || '').trim();
  if (!key && !base && !model) return { cfg };

  let next = cfg;

  if (key) {
    if (key.length > MAX_KEY_LENGTH || /\s/.test(key)) {
      return { error: json({ error: 'bad_key', message: 'That does not look like an API key.' }, 400) };
    }
    next = { ...next, key };
  }

  if (base) {
    let parsed;
    try {
      parsed = new URL(base);
    } catch {
      return { error: json({ error: 'bad_base', message: 'Base URL must be a full https URL.' }, 400) };
    }
    const allowed = gatewayHosts(env);
    if (parsed.protocol !== 'https:' || !allowed.includes(parsed.host.toLowerCase())) {
      return { error: json({ error: 'bad_base', message: `Base URL must be https://${allowed.join(' or https://')}.` }, 400) };
    }
    next = { ...next, baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` };
  }

  // The model chosen in the app, from the list that key can actually call. It
  // rides on the request like the key does, so a shared instance keeps serving
  // its own default to everyone else.
  if (model) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:\/-]{1,79}$/.test(model)) {
      return { error: json({ error: 'bad_model', message: 'That does not look like a model id.' }, 400) };
    }
    next = { ...next, chatModel: model, visionModel: model, autoModel: false };
  }

  return { cfg: next };
}

function isDataImage(value) {
  return typeof value === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(value) && value.length < 6_000_000;
}

/*
 * There is no instance-wide gate here any more. A subscription instance decides
 * who may answer before this handler is reached, and a self-hosted instance
 * needs no code: the app carries its own model key, and the workspace, live
 * session and share routes take their identity from the sync key the app made.
 */

/** A sync key of the right shape. Whether this server issued it is decided below. */
function appKeyOf(request) {
  const key = String(request.headers.get('x-sage-sync') || '').trim();
  return /^[A-Za-z0-9_-]{20,200}$/.test(key) ? key : '';
}

/**
 * The rollout switch behind SAGE_SYNC_LEGACY. A build made before this server
 * issued keys mints one on the device and cannot ask for one, so that build keeps
 * working only while this is on. `GET /api/health` reports it, because "is the
 * gate open?" should be answerable from outside rather than from the panel.
 */
function syncLegacyOpen(env) {
  return String(env.SAGE_SYNC_LEGACY ?? '') === '1';
}

/**
 * Everything past the free endpoints can spend gateway credits: a chat turn, a
 * transcription, a bought session, a relay frame. The caller proves it is the app
 * by sending a sync key this server issued, so the address alone — and a key made
 * up on the device — is not enough to run up a bill. A SaaS instance answers for
 * itself instead.
 */
async function allowedToSpend(request, runtime, cfg, env) {
  if (typeof runtime.authorise === 'function' && runtime.authorise(request, cfg) === true) return true;
  const key = appKeyOf(request);
  if (!key) return false;
  if (await isIssuedSyncKey(key, env)) return true;
  // A caller that brings a gateway key of its own pays for that turn, so the sync
  // key is only a name for a workspace there. One this server never issued still
  // cannot spend our credits.
  if (String(request.headers.get('x-ai-key') || '').trim()) return true;
  // Builds made before this server issued keys mint one on the device and cannot
  // ask for one. The operator keeps them working only while this is on, which is
  // the window between a release and the build that registers.
  return syncLegacyOpen(env);
}

/** The address a request came from, as far as the proxy chain in front knows. */
function clientIp(request) {
  const forwarded = String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  return (
    String(request.headers.get('cf-connecting-ip') || '') ||
    String(request.headers.get('x-real-ip') || '') ||
    forwarded ||
    ''
  ).trim();
}

/** A rejected key is a user problem, not a server one: say so plainly. */
function keyRejected(status, detail) {
  return json(
    {
      error: 'bad_key',
      status,
      message: `The gateway rejected this API key (${status}). Check it in Settings → Gateway. ${String(detail).slice(0, 300)}`,
    },
    401
  );
}

const BROADCAST_PROMPT =
  'Frame captured from the screen while the user was in another app. Note only what matters academically; mark exam hints with EXAM:';

/**
 * A frame from the iOS broadcast extension. The session the app opened is the
 * credential; the reply is stored for the app to collect rather than returned,
 * because nobody is looking at this response.
 */
async function handleBroadcastFrame(request, cfg) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'bad_json', message: 'Body must be JSON.' }, 400);
  const device = String(body.device || '').trim().slice(0, 64);
  if (!device) return json({ error: 'no_device', message: 'A device identifier is required.' }, 400);
  if (!accepts(device)) {
    return json({ error: 'no_session', message: 'Open a broadcast session from the app first.' }, 409);
  }
  // An audiobook session is sound only. The extension stops sending pictures once
  // it learns that, but a frame already in flight is dropped here rather than
  // spending a model call on a screenshot nobody asked for.
  if (isAudioOnly(device)) {
    return json({ ok: true, skipped: true, reason: 'audio-only', noted: false });
  }
  if (!isDataImage(body.image)) {
    return json({ error: 'bad_frame', message: 'image must be an image data URL.' }, 400);
  }

  let note = '';
  try {
    const answer = await handleChat({ mode: 'note', text: BROADCAST_PROMPT, images: [body.image] }, cfg);
    const payload = await answer.json().catch(() => null);
    if (answer.ok && payload?.reply && payload.reply.trim().toLowerCase() !== 'nothing new') note = payload.reply;
  } catch {
    // A frame that could not be read is not a reason to end the broadcast.
  }
  const state = recordFrame(device, note);
  return json({ ok: true, noted: Boolean(note), frames: state?.frames || 0, running: true });
}

async function handleChat(body, cfg) {
  if (!cfg.key) {
    return json(
      {
        error: 'no_key',
        message:
          'No model key configured. Enter an OmniRoute key under Settings → Gateway, or set AI_API_KEY in .env and restart. OPENAI_API_KEY is still read when it is the name the file already uses.',
      },
      503
    );
  }

  const mode = MODES[body.mode] ? body.mode : 'note';
  const text = String(body.text || '').slice(0, MAX_TEXT);
  const images = Array.isArray(body.images) ? body.images.filter(isDataImage).slice(0, MAX_IMAGES) : [];
  const memory = Array.isArray(body.memory) ? body.memory.slice(-60).map((m) => String(m).slice(0, 300)) : [];
  const history = Array.isArray(body.history) ? body.history.filter((h) => typeof h === 'string').slice(-6) : [];
  const persona = body.persona && typeof body.persona === 'object' ? body.persona : {};
  // The material the course answers from. It arrives as text — a PDF's layer, a
  // transcript, notes — so this is a plain prompt fact, not a second upload.
  const sources = Array.isArray(body.sources)
    ? body.sources
        .filter((doc) => doc && typeof doc.text === 'string' && doc.text.trim())
        .slice(0, 8)
        .map((doc) => ({
          name: String(doc.name || 'document').slice(0, 120),
          kind: String(doc.kind || 'text').slice(0, 24),
          text: String(doc.text),
          // Where the document says each passage sits, if extraction knew. This is
          // what turns a file name into a page a citation can open.
          segments: Array.isArray(doc.segments) ? doc.segments.slice(0, 120) : [].slice(0, 60000),
        }))
    : [];

  if (!text && !images.length) return json({ error: 'empty', message: 'Nothing to work with.' }, 400);

  const system = buildSystemPrompt({ mode, memory, persona, history, sources, language: body.language || '' });
  const userContent = images.length
    ? [
        { type: 'text', text: text || 'Read this material and respond according to the current task.' },
        ...images.map((url) => ({ type: 'image_url', image_url: { url, detail: 'auto' } })),
      ]
    : text;

  const spec = MODES[mode];
  // Nothing to pick: the best model this credential can call is chosen here, and
  // a model the gateway then refuses falls back to the configured default rather
  // than failing the turn.
  // Notes and spoken phrasing run every few seconds and take the cheapest model
  // that answers; answers, quizzes, essays and the self-review take the best.
  const tier = mode === 'note' || mode === 'phrase' ? 'fast' : 'best';
  const wantsVision = images.length > 0;
  const picked = wantsVision ? (tier === 'fast' ? 'visionFast' : 'vision') : tier;
  // A pinned model — the app's choice, or AI_CHAT_MODEL — is the first attempt,
  // never the only one: the gateway retires ids without notice, and a turn must
  // not fail because the id it prefers stopped being served.
  const pinned = cfg.autoModel ? '' : images.length ? cfg.visionModel : cfg.chatModel;
  let model = pinned || '';

  const ask = (candidate) =>
    fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}),
      },
      body: JSON.stringify({
        model: candidate,
        temperature: typeof body.temperature === 'number' ? body.temperature : spec.temperature,
        max_tokens: Number(body.maxTokens) > 0 ? Math.min(Number(body.maxTokens), 4000) : 1600,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });

  let upstream = null;
  let fatal = null;
  let detail = '';
  const tried = new Set();
  // Providers that refused the whole provider on this turn: their other ids
  // would answer the same way, so each is skipped without a call.
  const deadProviders = new Set();

  /** Try each id not tried yet; the first usable answer ends the search. */
  const attempt = async (list) => {
    for (const candidate of list) {
      if (!candidate || tried.has(candidate)) continue;
      if (deadProviders.has(providerOf(candidate))) continue;
      tried.add(candidate);
      model = candidate;
      let response;
      try {
        response = await ask(candidate);
      } catch (error) {
        // A timeout or a dropped socket is this id's problem, not the turn's:
        // the next candidate is worth the call.
        upstream = null;
        detail = String((error && error.message) || error);
        continue;
      }
      if (response.ok) {
        const payload = await response.json().catch(() => null);
        const raw = payload?.choices?.[0]?.message?.content;
        const content = Array.isArray(raw) ? raw.map((p) => p?.text || '').join('') : String(raw || '');
        // An id that answers with no text has not answered: the next one is.
        if (content.trim()) {
          rememberModel(cfg, candidate, picked);
          return { response, content, payload };
        }
        upstream = response;
        detail = 'The model returned nothing.';
        continue;
      }
      upstream = response;
      detail = await response.text().catch(() => '');
      // A model the gateway does not serve is dropped from the cache, which also
      // makes the next turn read the catalogue again instead of trusting it.
      if (modelRefused(response.status, detail)) {
        forgetModel(cfg, candidate);
        if (providerRefused(response.status, detail)) deadProviders.add(providerOf(candidate));
        continue;
      }
      // A rejected key answers the same way from every id, so stop here.
      if (response.status === 401 || response.status === 403) {
        fatal = response;
        return null;
      }
      // Any other failure can still be this id (rate limited, provider down), so
      // the next candidate is worth the call. A 429 is the provider's accounts,
      // so the rest of that provider waits for another turn.
      if (response.status === 429) deadProviders.add(providerOf(candidate));
    }
    return null;
  };

  const candidates = (refresh) =>
    wantsVision ? visionCandidates(cfg, tier, refresh) : modelCandidates(cfg, tier, refresh);

  let answer = null;
  try {
    answer = await attempt([pinned, ...(await candidates(false))].filter(Boolean));
    // Every listed id was refused, so the list itself is the stale part: read it
    // again, past the ten-minute cache, and try what has appeared since.
    if (!answer && !fatal) answer = await attempt(await candidates(true));
  } catch (error) {
    return json({ error: 'upstream_unreachable', message: `Could not reach ${cfg.baseUrl}: ${error.message}` }, 502);
  }

  if (!answer) {
    if (fatal) return keyRejected(fatal.status, detail);
    if (wantsVision && tried.size === 0) {
      return json(
        {
          error: 'no_vision_model',
          message: 'No model this key can call accepts images, so the picture was not sent to a text-only model.',
        },
        502
      );
    }
    const status = upstream ? upstream.status : 502;
    return json(
      {
        error: 'upstream_error',
        status,
        message: `No model answered the turn (${status}). ${String(detail).slice(0, 500)}`,
      },
      502
    );
  }

  const { content, payload: data } = answer;

  const { text: visible, notes } = parseMemory(content);
  const structured = ['answer', 'quiz', 'evolve', 'paper', 'mark', 'brief'].includes(mode) ? parseStructured(visible) : null;

  return json({
    reply: visible,
    structured,
    notes,
    mode,
    model,
    grounded: sources.map((doc) => doc.name),
    // Every page a reply actually pointed at, matched back to a document it was
    // given. A bracketed page for something that was never supplied is dropped
    // rather than passed to the app as a citation it cannot open.
    citations: (() => {
      const found = [];
      const re = /\[([^[\]\n]{1,120}?)\s+p\.(\d{1,4})\]/g;
      let match;
      while ((match = re.exec(String(visible || '')))) {
        const asked = match[1].trim().toLowerCase();
        const doc = sources.find((entry) => String(entry.name || '').toLowerCase() === asked);
        if (!doc) continue;
        const locator = `p.${Number(match[2])}`;
        if (!found.some((item) => item.name === doc.name && item.locator === locator)) {
          found.push({ name: doc.name, locator });
        }
      }
      return found;
    })(),
    usedVision: images.length > 0,
    usage: data?.usage || null,
  });
}

/**
 * The models the credential in play can actually call.
 *
 * Read back from the gateway with the same key the next chat turn will use, so
 * the picker offers what this key can reach rather than a catalogue listing
 * that may not apply to it — a key's connection allowlist is the real contract.
 */
async function handleModels(cfg) {
  if (!cfg.key) {
    return json({
      models: [],
      model: cfg.chatModel,
      best: '',
      auto: Boolean(cfg.autoModel),
      message: 'No key is configured yet, so there is nothing to list.',
    });
  }

  const listed = await modelsForKey(cfg);
  if (!listed.length) {
    return json({
      models: [],
      model: cfg.chatModel,
      best: '',
      auto: Boolean(cfg.autoModel),
      message: 'The gateway returned no model list for this key.',
    });
  }

  // A catalogue id is not the same as a served model: the gateway keeps listing
  // an id after the route behind it is gone. A turn that meets one records it, so
  // the picker offers only ids the gateway has not just refused. The record lapses
  // after ten minutes, so an id that comes back is listed again without a restart.
  const gone = goneModels(cfg);
  const models = listed.filter((id) => !gone.has(id));
  if (!models.length) {
    return json({
      models: [],
      model: '',
      best: '',
      auto: Boolean(cfg.autoModel),
      message: 'The gateway listed only models it refused for this key. The list is read again in a few minutes.',
    });
  }

  // `verified` is what makes this honest: the ranking is a guess until a turn
  // has actually come back from the model it names.
  const cached = modelCache.get(credentialKey(cfg)) || {};
  const remembered = gone.has(cached.preferred) ? '' : cached.preferred;
  const rememberedFast = gone.has(cached.preferredFast) ? '' : cached.preferredFast;
  const rememberedVision = gone.has(cached.preferredVision) ? '' : cached.preferredVision;
  return json({
    // A key with no connection allowlist lists the whole estate catalogue — over
    // eight hundred ids — and the picker and the fallback ranking must see all of
    // them, not the first two hundred, which are one provider's.
    models: models.slice(0, 1200),
    model: gone.has(cfg.chatModel) ? '' : cfg.chatModel,
    best: remembered || pickBestModel(models),
    fast: rememberedFast || pickFastModel(models),
    verified: Boolean(remembered),
    fastVerified: Boolean(rememberedFast),
    auto: Boolean(cfg.autoModel),
    // Image turns pick a model that accepts images. A verified one has already
    // read a picture for this key, like `verified` does for text.
    visionModel: rememberedVision || pickVisionModel(models),
    visionVerified: Boolean(rememberedVision),
  });
}

/* ── automatic model choice ───────────────────────────────── */
/* The gateway lists what a key *can* call, not which is best, and the list
   contains non-chat ids. Rank by capability keywords, prefer a concrete model
   over a meta-router (a router can point at a target its own filter then skips),
   and cache per credential so an ordinary turn costs no extra round trip. */
const NON_CHAT = /embed|whisper|tts|speech|audio|transcribe|rerank|moderation|guard|dall|sdxl|stable-diffusion|flux|image-gen/i;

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
  const usable = models.filter((id) => id && !NON_CHAT.test(id));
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
  const usable = models.filter((id) => id && !NON_CHAT.test(id));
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
    (id) => id && !NON_CHAT.test(id) && !VISION_GEN.test(id) && VISION_ID.test(id)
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

/** The model ids a credential may call, remembered for ten minutes. */
async function modelsForKey(cfg, refresh = false) {
  if (!cfg.key) return [];
  const cacheKey = `${cfg.baseUrl}|${cfg.key.slice(-12)}`;
  const hit = modelCache.get(cacheKey);
  if (!refresh && hit && Date.now() - hit.at < MODEL_TTL_MS) return hit.models;
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, {
      headers: { authorization: `Bearer ${cfg.key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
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
  const at = Date.now();
  return new Set(Object.keys(gone).filter((id) => at - gone[id] < MODEL_GONE_MS));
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

/* Codes about the provider behind the id, not the id itself: no credentials,
   the key's connection allowlist, or every account on it rate limited (429).
   One such answer means the other ids on that provider will answer the same
   way, so the turn moves to another provider instead of spending a call each. */
const PROVIDER_REFUSED_CODES = new Set(['provider_not_configured', 'permission_denied']);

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
    .filter((id) => id && !NON_CHAT.test(id) && !gone.has(id))
    .map((id) => ({ id, score: score(id) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .map((entry) => entry.id);

  const cached = modelCache.get(credentialKey(cfg)) || {};
  const remembered = tier === 'fast' ? cached.preferredFast : cached.preferred;
  const preferred = gone.has(remembered) ? '' : remembered;
  // The configured default goes in before the long tail: it is the one id known
  // to be served, so a first turn answers even when every ranked candidate turns
  // out to be a listed model the gateway refuses. The gateway's own meta-route is
  // the last resort — `best-fast` for the cheap tier, `best-chat` otherwise.
  const route = tier === 'fast' ? 'auto/best-fast' : 'auto/best-chat';
  const ordered = [preferred, ...ranked.slice(0, 5), cfg.chatModel, route].filter((id) => id && !gone.has(id));
  return [...new Set(ordered)].slice(0, 7);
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
  const ordered = [preferred, ...ranked.slice(0, 4), configured, ...routes].filter((id) => id && !gone.has(id));
  return [...new Set(ordered)].slice(0, 7);
}

/** A dedicated speech route when one is configured, the model gateway otherwise. */
function sttRoute(cfg) {
  return cfg.sttKey
    ? { baseUrl: cfg.sttBaseUrl, key: cfg.sttKey, model: cfg.sttModel }
    : { baseUrl: cfg.baseUrl, key: cfg.key, model: cfg.transcribeModel };
}

/**
 * The speech models to try, best first: the one that last answered, then the
 * pinned id, then the best audio ids this key lists, then the configured default.
 * A chunk of a lecture waits for this, so the list is short and the winner is
 * remembered for ten minutes.
 */
async function transcribeCandidates(cfg) {
  const cached = modelCache.get(credentialKey(cfg)) || {};
  const dead = new Set(sttRefused(cfg));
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
const STT_REFUSED_MS = 10 * 60_000;

/** Providers that answered 403 or 429 for this credential, and when. */
function sttRefused(cfg) {
  const entry = modelCache.get(credentialKey(cfg)) || {};
  const dead = entry.sttRefused || {};
  const now = Date.now();
  return Object.keys(dead).filter((provider) => now - dead[provider] < STT_REFUSED_MS);
}

function rememberRefusal(cfg, model) {
  const key = credentialKey(cfg);
  const entry = modelCache.get(key) || { models: [], at: Date.now() };
  const sttRefused = { ...(entry.sttRefused || {}), [providerOf(model)]: Date.now() };
  modelCache.set(key, { ...entry, sttRefused });
}

/**
 * One upload to one speech model. `retry` says whether another id is worth
 * trying: a provider that is rate limited, refuses this key's allowlist or does
 * not serve the id will not answer for a second one, while the audio itself
 * being unusable (400) and a bad key (401) will fail the same way everywhere.
 */
async function transcribeOnce(route, model, buffer, name, mime, language) {
  const outbound = new FormData();
  outbound.append('file', new Blob([buffer], { type: mime }), name);
  outbound.append('model', model);
  if (language) outbound.append('language', String(language));

  let upstream;
  try {
    upstream = await fetch(`${route.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${route.key}` },
      body: outbound,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, retry: true, status: 502, response: json({ error: 'upstream_unreachable', message: error.message }, 502) };
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    // The same check the chat turn uses: a refusal names this id or its provider,
    // so another audio id on the same key can still answer. It is not the key.
    if (modelRefused(upstream.status, detail)) {
      return {
        ok: false,
        retry: true,
        status: upstream.status,
        response: json(
          {
            error: 'model_refused',
            status: upstream.status,
            model,
            message: `The gateway refused ${model} for this key (${upstream.status}). ${String(detail).slice(0, 300)}`,
          },
          502
        ),
      };
    }
    if (upstream.status === 401 || upstream.status === 403) {
      return { ok: false, retry: false, status: upstream.status, response: keyRejected(upstream.status, detail) };
    }
    // A 400 that is not a refusal is about the audio itself, and no other id will
    // read it. Any other status can still be this id being busy, so the next id
    // is worth the wait.
    return {
      ok: false,
      retry: upstream.status !== 400,
      status: upstream.status,
      response: json({ error: 'upstream_error', model, message: `Transcription returned ${upstream.status}. ${String(detail).slice(0, 400)}` }, 502),
    };
  }

  const data = await upstream.json().catch(() => ({}));
  return { ok: true, text: String(data.text || '').trim(), model };
}

/**
 * One upload to the speech route, shared by the page's chunks and the broadcast
 * extension's. It answers `{ ok: true, text, model }` or `{ ok: false, status,
 * response }` so each caller decides what a failure means: the page shows it,
 * while the extension records a chunk with no text and keeps capturing.
 *
 * The model is chosen here rather than guessed by the operator: the first one
 * that answers is the one used, and it is remembered. A key with a dedicated
 * speech route of its own is left alone, because that route is the choice.
 */
async function transcribeUpstream(buffer, name, mime, cfg, language) {
  const route = sttRoute(cfg);
  if (!route.key) {
    return {
      ok: false,
      status: 503,
      response: json({ error: 'no_key', message: 'Transcription needs an API key — enter a gateway key in Settings.' }, 503),
    };
  }

  const candidates = cfg.sttKey ? [route.model] : await transcribeCandidates(cfg);
  let last = null;
  let first = null;
  for (const model of candidates) {
    const out = await transcribeOnce(route, model, buffer, name, mime, language);
    if (out.ok) {
      if (!cfg.sttKey) rememberModel(cfg, model, 'stt');
      return out;
    }
    // Out of accounts, or refused by the key's allowlist: that provider is done
    // for this lecture, so the next chunk does not spend a request finding out.
    if (!cfg.sttKey && (out.status === 403 || out.status === 429)) rememberRefusal(cfg, model);
    // The first failure that is not a refusal is the one worth reporting: the list
    // ends with the bare `whisper-1` default, whose "no credentials for provider:
    // openai" hides why the audio itself was not read.
    if (!first && out.status !== 403 && out.status !== 429) first = out;
    last = out;
    if (!out.retry) return first || out;
  }
  return (
    first ||
    last || {
      ok: false,
      status: 502,
      response: json({ error: 'no_speech_model', message: 'No speech model answered for this key.' }, 502),
    }
  );
}

async function handleTranscribe(request, cfg) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: 'bad_form', message: 'Expected multipart form data with an "audio" file.' }, 400);
  }
  const audio = form.get('audio');
  if (!audio || typeof audio === 'string') return json({ error: 'no_audio', message: 'Missing audio file.' }, 400);

  const out = await transcribeUpstream(
    await audio.arrayBuffer(),
    audio.name || 'chunk.webm',
    audio.type || 'audio/webm',
    cfg,
    form.get('language')
  );
  if (!out.ok) return out.response;
  return json({ text: out.text, model: out.model });
}

const MAX_CLAIM_LENGTH = 64;

/**
 * A key bought at Magnate arrives as a claim code: the receipt page opens the
 * app at `#claim=…`, and this endpoint trades that code for the key. The trade
 * runs server-side so the browser never needs CORS access to a billing origin,
 * and only the key crosses back — the claim token is not stored anywhere here.
 */
async function handleClaim(request, cfg) {
  const body = await request.json().catch(() => null);
  const token = String((body && body.token) || '').trim();
  if (!token || token.length > MAX_CLAIM_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return json({ error: 'bad_claim', message: 'That is not a claim code.' }, 400);
  }

  let upstream;
  try {
    upstream = await fetch(`${cfg.magnateUrl}/api/sage/claim?token=${encodeURIComponent(token)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    return json({ error: 'claim_unreachable', message: `Cannot reach ${cfg.magnateUrl} (${error.message}).` }, 502);
  }

  const data = await upstream.json().catch(() => ({}));
  if (!upstream.ok) {
    const message = String(data.error || `The claim was refused (${upstream.status}).`);
    return json({ error: 'claim_rejected', message }, upstream.status === 410 ? 410 : 400);
  }

  const key = String(data.key || '').trim();
  if (!key || key.length > MAX_KEY_LENGTH || /\s/.test(key)) {
    return json({ error: 'bad_key', message: 'Magnate issued a key the gateway will not accept.' }, 502);
  }

  return json({
    key,
    code: String(data.code || ''),
    planName: String(data.planName || ''),
    expiresAt: data.expiresAt || null,
    secondsLeft: Number(data.secondsLeft) || 0,
    baseUrl: DEFAULT_BASE_URL,
  });
}

export async function handleRequest(request, env = {}, runtime = {}) {
  const url = new URL(request.url);
  let cfg = resolveConfig(env);

  // A shared course is a page, not an asset: rendered here, read-only, no script.
  if (url.pathname.startsWith('/share/')) return handleShare(request, url, env);

  if (!url.pathname.startsWith('/api/')) {
    return env.ASSETS ? env.ASSETS.fetch(request) : json({ error: 'not_found', message: 'Static assets are not bound.' }, 404);
  }

  if (url.pathname === '/api/health' && request.method === 'GET') {
    let host = cfg.baseUrl;
    try {
      host = new URL(cfg.baseUrl).host;
    } catch {
      /* keep raw */
    }
    return json({
      ok: true,
      configured: Boolean(cfg.key),
      autoModel: Boolean(cfg.autoModel),
      provider: host,
      gateway: gatewayHosts(env),
      acceptsClientKey: true,
      chatModel: cfg.chatModel,
      visionModel: cfg.visionModel,
      transcribeModel: (modelCache.get(credentialKey(cfg)) || {}).preferredStt || cfg.transcribeModel,
      transcribeAuto: !cfg.transcribePinned,
      // One copy per app: the key is made on the device, and the server never
      // holds an instance-wide code for anyone to type in.
      sync: 'app-key',
      // True while a device-made key can spend these credits: the rollout window
      // between a release and the build that registers for a key.
      syncLegacy: syncLegacyOpen(env),
      modes: Object.keys(MODES),
    });
  }

  // The price list is public on every build: the page that sells a subscription
  // has to be readable before anyone has signed in.
  if (url.pathname === '/api/plans' && request.method === 'GET') {
    return json({ plans: publicPlans() });
  }

  // The app asks for its sync key here instead of making one up on the device. A
  // key this server did not issue cannot spend its gateway credits, so finding
  // the address and typing a key of the right length gets a stranger nothing.
  // Opening the app is free and needs no account: this route issues on request.
  if (url.pathname === '/api/sync/register' && request.method === 'POST') {
    return json({ key: await issueSyncKey(env), issuedAt: new Date().toISOString() });
  }

  // A broadcast extension has no page to read and no container the app's own
  // storage reaches, so its frames are accepted on the strength of a session the
  // app opened first.
  if (url.pathname === '/api/broadcast/frame' && request.method === 'POST') {
    return handleBroadcastFrame(request, cfg);
  }

  // What the extension is allowed to send. This is answered on the strength of the
  // open session like its frames are: the app said "sound only" when it opened the
  // session, and this is how the extension hears it.
  if (url.pathname === '/api/broadcast/mode' && request.method === 'GET') {
    const target = String(url.searchParams.get('device') || '').trim().slice(0, 64);
    if (!target) return json({ error: 'no_device', message: 'A device identifier is required.' }, 400);
    return json({ device: target, open: accepts(target), audioOnly: isAudioOnly(target) });
  }

  // The extension's microphone arrives the same way its frames do: the session the
  // app opened is the credential, and the text lands in the notes it already drains.
  // Nothing is stored — a chunk becomes a note or a counted drop.
  if (url.pathname === '/api/broadcast/audio' && request.method === 'POST') {
    return handleBroadcastAudio(request, cfg, {
      transcribe: async (bytes) => {
        const out = await transcribeUpstream(bytes, 'chunk.wav', 'audio/wav', cfg);
        return out.ok ? { text: out.text } : { text: '', reason: `transcription unavailable (${out.status})` };
      },
    });
  }

  // The workspace is decided per identity — the panel session or the app's sync
  // key — so handleWorkspace does its own check.
  if (url.pathname === '/api/workspace') {
    return handleWorkspace(request, url, env);
  }

  // A session in progress is a different record from the workspace: it is written
  // while a lecture runs rather than when something is saved, so another device
  // can pick it up mid-class. handleLiveSession does its own identity check.
  if (url.pathname === '/api/live') {
    return handleLiveSession(request, url, env);
  }

  // A shared course: created by an owner, read by anyone holding the link.
  if (url.pathname === '/api/share' || url.pathname.startsWith('/api/share/')) {
    return handleShare(request, url, env);
  }

  // The catalog is a price list, not a secret: it is answered before the gate so
  // the app can say what a session costs.
  if (url.pathname === '/api/store' && request.method === 'GET') {
    return handleStore(request, url, cfg, json);
  }

  // Past here a request can spend the instance's gateway credits. Health, plans
  // and the catalog above are free to read; everything below needs the key the
  // app made on the device, so a stranger who finds the address gets nothing.
  if (!(await allowedToSpend(request, runtime, cfg, env))) {
    const sent = appKeyOf(request);
    return json(
      {
        error: sent ? 'unknown_key' : 'no_sync_key',
        message: sent
          ? 'This sync key was not issued by this server. Open Sage and it will ask for a new one.'
          : 'Open Sage in the app. The address on its own does not answer questions.',
      },
      401,
    );
  }

  const client = withClientCredentials(request, env, cfg);
  if (client.error) return client.error;
  cfg = client.cfg;

  if (url.pathname === '/api/broadcast/session') {
    const asked = await request.json().catch(() => ({}));
    const target = String(url.searchParams.get('device') || asked?.device || '').trim().slice(0, 64);
    if (!target) return json({ error: 'no_device', message: 'A device identifier is required.' }, 400);
    if (request.method === 'POST') return json(openSession(target, { audioOnly: asked?.audioOnly === true }));
    if (request.method === 'DELETE') return json(closeSession(target));
    return json({ error: 'method_not_allowed' }, 405);
  }

  if (url.pathname === '/api/broadcast/notes' && request.method === 'GET') {
    const target = String(url.searchParams.get('device') || '').trim().slice(0, 64);
    if (!target) return json({ error: 'no_device', message: 'A device identifier is required.' }, 400);
    return json(readNotes(target));
  }

  // App Store purchases: Apple's rules put the payment inside the app, so the
  // verification and the minting live here, behind the same gate as a checkout.
  // The grant route lives beside the purchase route because it mints through the same
  // service; the path has to be listed here or it never reaches the handler.
  if (
    url.pathname === '/api/iap/config' ||
    url.pathname === '/api/iap/purchase' ||
    url.pathname === '/api/iap/grant'
  ) {
    // The address travels with the purchase: a trial is once per person *and* once
    // per connection, and only this side knows what the connection was.
    return handleIap(request, url, env, json, { ip: clientIp(request) });
  }

  // A foundation document is read once, here: the text comes back to the app and
  // travels with the course after that, so grounding a question never means
  // uploading the file again.
  if (url.pathname === '/api/sources') {
    return handleSources(request, url, env, cfg, json);
  }

  // Buying a session happens in the app now; the payment itself stays Magnate's.
  // The course reader: assembled from what was captured, with every block keeping
  // the page or the moment it came from. Pure and read-only, so it writes nothing and
  // needs no origin check; it echoes only the course it was handed.
  if (url.pathname === '/api/reader' && request.method === 'POST') {
    let body = null;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad_json', message: 'Body must be JSON.' }, 400);
    }
    if (!body || typeof body !== 'object' || !body.course) {
      return json({ error: 'bad_course', message: 'A reader needs a course.' }, 400);
    }
    const reader = buildReader({ course: body.course, edits: body.edits });
    // A question is answered against what was captured: which section covers it, and
    // the page or moment inside that section that backs it.
    if (typeof body.question === 'string' && body.question.trim()) {
      reader.question = findSections(reader.sections, body.question);
    }
    return json(reader);
  }

  if (url.pathname === '/api/store/checkout') {
    return handleStore(request, url, cfg, json, { ip: clientIp(request) });
  }

  if (url.pathname.startsWith('/api/relay/')) {
    return handleRelay(request, url, json);
  }

  if (url.pathname === '/api/tts/status' && request.method === 'GET') {
    const voice = ttsConfig(env);
    return json({ available: voice.enabled, voice: voice.voice, speed: voice.speed, fallback: 'browser' });
  }

  if (url.pathname === '/api/tts' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body) return json({ error: 'bad_json', message: 'Body must be JSON.' }, 400);
    try {
      const spoken = await synthesize(body.text, { voice: body.voice, speed: body.speed }, env);
      if (!spoken) {
        return json(
          { error: 'no_voice', message: 'No local voice is configured, so the browser will speak instead.', fallback: 'browser' },
          503
        );
      }
      return new Response(spoken.audio, {
        headers: { 'content-type': spoken.type, 'cache-control': 'private, max-age=86400' },
      });
    } catch (error) {
      return json({ error: 'voice_failed', message: error.message, fallback: 'browser' }, 502);
    }
  }

  if (url.pathname === '/api/models' && request.method === 'GET') {
    return handleModels(cfg);
  }

  if (url.pathname === '/api/claim' && request.method === 'POST') {
    return handleClaim(request, cfg);
  }

  if (url.pathname === '/api/chat' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body) return json({ error: 'bad_json', message: 'Body must be JSON.' }, 400);
    return handleChat(body, cfg);
  }

  if (url.pathname === '/api/transcribe' && request.method === 'POST') {
    return handleTranscribe(request, cfg);
  }

  return json({ error: 'not_found' }, 404);
}
