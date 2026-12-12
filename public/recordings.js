/**
 * The lecture, on the device rather than in the tab.
 *
 * A recording used to live in memory, so a reload — or the phone closing the app
 * — lost the one thing the transcript points into. The audio now lives in
 * IndexedDB, keyed by course, and the analysis bundle reads it back after a
 * restart. A segment is a few hundred kilobytes, so the store is capped by total
 * bytes and evicts the oldest first: a term of lectures cannot fill the origin.
 *
 * Every entry point degrades to a no-op when IndexedDB is unavailable (private
 * browsing, a refused quota): the course still has its transcript.
 */

const DB_NAME = 'sage-recordings';
const STORE = 'segments';
const VERSION = 1;

/* A term of lectures, not one afternoon: at 64 kbps an hour is about 30 MB, so
   this holds roughly seventeen hours for a course. The oldest take leaves first. */
export const MAX_TOTAL_BYTES = 512 * 1024 * 1024;

const pad = (value) => String(value).padStart(2, '0');

/** The day and clock a Listen run started, as a file-safe stamp: 2026-12-11-0915. */
export function takeStamp(take) {
  const when = new Date(Number(take) || 0);
  if (Number.isNaN(when.getTime()) || !Number(take)) return 'take';
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}-${pad(when.getHours())}${pad(when.getMinutes())}`;
}

/** The name of one segment: its take, then where inside that take it starts. */
export function audioFileName(take, start, type = 'audio/webm') {
  const kind = String(type || '');
  const ext = /mp4|m4a|aac/.test(kind) ? 'm4a' : /wav/.test(kind) ? 'wav' : /ogg/.test(kind) ? 'ogg' : 'webm';
  const seconds = Math.max(0, Math.round(Number(start) || 0));
  return `audio/lecture-${takeStamp(take)}-${pad(Math.floor(seconds / 60))}m${pad(seconds % 60)}s.${ext}`;
}

/**
 * The store and the run still in memory as one list, a take at a time. A segment
 * that is already stored is not added twice when the run is still going.
 */
export function mergeTakes(stored = [], live = []) {
  const seen = new Set();
  const out = [];
  for (const rows of [stored, live]) {
    for (const row of rows || []) {
      if (!row?.blob?.size) continue;
      const take = Number(row.take) || 0;
      const start = Math.max(0, Math.round(Number(row.start) || 0));
      const key = `${take}:${start}:${row.blob.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        take,
        start,
        bytes: row.blob.size,
        type: String(row.type || row.blob.type || 'audio/webm'),
        blob: row.blob,
      });
    }
  }
  return out.sort((a, b) => a.take - b.take || a.start - b.start);
}

/**
 * Which stored segments have to go for the course to fit, oldest first. Pure, so
 * the budget can be tested without a browser.
 */
export function planTrim(entries, maxBytes = MAX_TOTAL_BYTES) {
  const kept = [...(entries || [])]
    .map((entry) => ({
      id: String(entry.id),
      bytes: Math.max(0, Number(entry.bytes) || 0),
      at: Number(entry.at) || 0,
    }))
    .sort((a, b) => b.at - a.at);
  let total = kept.reduce((sum, entry) => sum + entry.bytes, 0);
  const dropped = [];
  // Newest first, so the oldest end is what leaves the store.
  while (kept.length && total > maxBytes) {
    const oldest = kept.pop();
    total -= oldest.bytes;
    dropped.push(oldest.id);
  }
  return { dropped, bytes: total };
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('course', 'course', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function once(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, run) {
  const db = await openDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, mode);
    const result = await run(tx.objectStore(STORE));
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
    return result;
  } catch {
    return null;
  } finally {
    db.close?.();
  }
}

/** Keep one segment of a lecture, without letting the course outgrow its budget. */
export async function saveRecording({ courseId, take, start, at, type, blob }) {
  if (!courseId || !blob?.size) return 0;
  const row = {
    id: `${courseId}:${Number(take) || 0}:${Math.round(Number(start) || 0)}`,
    course: String(courseId),
    take: Number(take) || 0,
    start: Math.max(0, Math.round(Number(start) || 0)),
    at: Number(at) || Date.now(),
    type: String(type || 'audio/webm'),
    bytes: blob.size,
    blob,
  };
  const kept = await withStore('readwrite', async (store) => {
    await once(store.put(row));
    const all = await once(store.index('course').getAll(String(courseId)));
    const plan = planTrim((all || []).map(({ id, bytes, at: when }) => ({ id, bytes, at: when })));
    for (const id of plan.dropped) await once(store.delete(id));
    return plan.bytes;
  });
  return kept ?? 0;
}

/** Every segment held for a course, in the order it was recorded. */
export async function loadRecordings(courseId) {
  const rows = await withStore('readonly', (store) => once(store.index('course').getAll(String(courseId))));
  return (rows || [])
    .filter((row) => row?.blob?.size)
    .sort((a, b) => Number(a.at) - Number(b.at) || Number(a.start) - Number(b.start));
}

/** A course is gone, or a new lecture replaces the last one: its audio goes with it. */
export async function forgetRecordings(courseId) {
  if (!courseId) return;
  await withStore('readwrite', async (store) => {
    const keys = await once(store.index('course').getAllKeys(String(courseId)));
    for (const key of keys || []) await once(store.delete(key));
  });
}
