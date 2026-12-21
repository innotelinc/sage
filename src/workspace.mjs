/**
 * Course memory on the server.
 *
 * Until 2.5 a workspace lived only in the device's localStorage, so carrying a
 * course between the phone and the browser meant exporting a study pack. This
 * keeps one copy per identity instead: sign in to the panel and the Cerulean
 * session decides whose workspace it is, or — with no panel session — the sync
 * key the app made does. Every install makes one, and two devices that hold the
 * same key share one workspace. No instance-wide code is involved: the app is
 * used without one.
 *
 * Files, not a database: one JSON document per identity, written whole and
 * renamed into place so a half-written save can never be read back. The
 * Cloudflare Worker entry has no filesystem, so it answers 501 and the client
 * stays local, which is what it does today.
 */
import { SESSION_COOKIE, readSession, parseCookies } from './session.mjs';
import { writeIsSameOrigin } from './origin.mjs';

const MAX_BYTES = 2 * 1024 * 1024;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Who is asking. A panel session wins because it names a person; otherwise the
 * sync key the app made is the identity. The key is the app's own, never the
 * instance's: one operator can run several phones and browsers and give each a
 * key of its own, or hand the same key to two devices to share one workspace.
 */
async function identityFor(request, env = {}) {
  const secret = String(env.SAGE_ADMIN_SECRET || '').trim();
  if (secret) {
    const jar = parseCookies(request.headers.get('cookie') || '');
    const session = readSession(jar[SESSION_COOKIE], secret);
    if (session && session.sub) {
      return { key: await digest(`sub:${session.sub}`), label: session.email || 'signed-in operator' };
    }
  }
  const sync = String(request.headers.get('x-sage-sync') || '').trim();
  if (sync && sync.length <= 200) {
    return { key: await digest(`sync:${sync}`), label: 'this app' };
  }
  return null;
}

/**
 * A thin filesystem layer that only exists where there is a filesystem. The
 * import is dynamic so a Worker bundle never reaches for node:fs.
 */
async function openStore(env = {}) {
  let fs;
  let path;
  try {
    [fs, path] = await Promise.all([import('node:fs/promises'), import('node:path')]);
  } catch {
    return null;
  }
  const base = String(env.SAGE_DATA_DIR || '').trim() || (typeof process !== 'undefined' ? path.join(process.cwd(), 'data') : '');
  if (!base) return null;
  const dir = path.join(base, 'workspaces');
  return {
    async load(key) {
      try {
        const raw = await fs.readFile(path.join(dir, `${key}.json`), 'utf8');
        const doc = JSON.parse(raw);
        if (!doc?.rev || !sanitise(doc.workspace)) throw new Error('Invalid workspace');
        return doc;
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async save(key, doc) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const target = path.join(dir, `${key}.json`);
      const temporary = `${target}.${doc.rev}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(doc), { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, target);
      } finally {
        await fs.unlink(temporary).catch(() => {});
      }
    },
    async drop(key) {
      try {
        await fs.unlink(path.join(dir, `${key}.json`));
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    },
  };
}

// A rename makes a file atomic, not the read/check/write that precedes it.
// Serialise changes per workspace in this server, never across all users.
// This lock is in-process: run one server process per SAGE_DATA_DIR.
const writers = new Map();
async function changeWorkspace(key, change) {
  const previous = writers.get(key) || Promise.resolve();
  const next = previous.then(change).catch(() => json({
    error: 'write_failed', message: 'Could not update the workspace. Check server storage and retry.',
  }, 500));
  writers.set(key, next);
  try {
    return await next;
  } finally {
    if (writers.get(key) === next) writers.delete(key);
  }
}

function newRev() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Only the parts of a workspace the server has any business storing. */
function sanitise(workspace) {
  if (!workspace || typeof workspace !== 'object') return null;
  if (!Array.isArray(workspace.courses) || !workspace.courses.length) return null;
  if (workspace.courses.some((course) => !course || typeof course !== 'object' || Array.isArray(course))) return null;
  if (!Array.isArray(workspace.timetable)) return null;
  return {
    activeId: String(workspace.activeId || ''),
    courses: workspace.courses,
    timetable: workspace.timetable,
    savedAt: String(workspace.savedAt || ''),
  };
}

export async function handleWorkspace(request, url, env = {}) {
  const identity = await identityFor(request, env);
  if (!identity) {
    return json(
      { error: 'no_sync_key', message: 'Open Sage in the app, which makes a sync key on first run, or open the link from another device.' },
      401,
    );
  }

  const store = await openStore(env);
  if (!store) {
    return json({ error: 'no_storage', message: 'This build has no filesystem, so the workspace stays on the device.' }, 501);
  }

  if (request.method === 'GET') {
    let doc;
    try {
      doc = await store.load(identity.key);
    } catch {
      return json({ error: 'read_failed', message: 'Could not read the saved workspace. No changes made.' }, 500);
    }
    if (!doc) return json({ rev: '', savedAt: '', storedBy: identity.label, workspace: null });
    return json({ rev: doc.rev, savedAt: doc.savedAt, storedBy: doc.by || identity.label, workspace: doc.workspace });
  }

  if (!['PUT', 'DELETE'].includes(request.method)) return json({ error: 'method_not_allowed' }, 405);

  // A write must come from this page, however the proxy reports the address.
  if (!writeIsSameOrigin(request, url, env)) {
    return json({ error: 'bad_origin', message: 'That write came from another origin.' }, 403);
  }

  if (request.method === 'DELETE') {
    return changeWorkspace(identity.key, async () => {
      await store.drop(identity.key);
      return json({ deleted: true });
    });
  }

  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BYTES) {
    return json({ error: 'too_large', message: 'That workspace is over the 2 MB the server keeps.' }, 413);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json({ error: 'bad_json', message: 'Body must be JSON.' }, 400);
  }
  const workspace = sanitise(body && body.workspace);
  if (!workspace) {
    return json({ error: 'bad_workspace', message: 'A workspace needs at least one course.' }, 400);
  }

  if (workspace.courses.length > 40 || workspace.timetable.length > 80) {
    return json({ error: 'too_many_items', message: 'Sync supports up to 40 courses and 80 timetable entries. Nothing was trimmed.' }, 413);
  }

  return changeWorkspace(identity.key, async () => {
    const current = await store.load(identity.key);
    if (String(body.baseRev || '') !== (current?.rev || '')) {
      return json({
        error: 'conflict', rev: current?.rev || '', savedAt: current?.savedAt || '', workspace: current?.workspace || null,
      }, 409);
    }
    const doc = { rev: newRev(), savedAt: new Date().toISOString(), by: identity.label, workspace };
    await store.save(identity.key, doc);
    return json({ rev: doc.rev, savedAt: doc.savedAt, storedBy: doc.by });
  });
}
