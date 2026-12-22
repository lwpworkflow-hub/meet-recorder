/**
 * IndexedDB store.
 *
 * Chunks are written to disk as MediaRecorder produces them rather than being
 * accumulated in a JS array. A three-hour 1080p call is several gigabytes; held
 * in memory that kills the tab. It also means a browser crash costs you only the
 * last chunk instead of the whole meeting.
 */

const DB_NAME = 'meet-recorder';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('chunks')) {
        const store = db.createObjectStore('chunks', { keyPath: ['sessionId', 'seq'] });
        store.createIndex('bySession', 'sessionId');
      }
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('library')) {
        db.createObjectStore('library', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database upgrade blocked by another tab'));
  });
  return dbPromise;
}

function tx(db, stores, mode) {
  const t = db.transaction(stores, mode);
  const done = new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
  return { t, done };
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/* ------------------------------- chunks -------------------------------- */

/**
 * Key range covering every chunk of one session.
 * An empty array sorts after any number in IndexedDB's key ordering, so
 * [id] … [id, []] is the standard prefix range. Using ±Infinity as a bound
 * happens to work on some builds and throws on others.
 */
function sessionRange(sessionId) {
  return IDBKeyRange.bound([sessionId], [sessionId, []]);
}

export async function putChunk(sessionId, seq, blob) {
  const db = await openDB();
  const { t, done } = tx(db, ['chunks'], 'readwrite');
  t.objectStore('chunks').put({ sessionId, seq, blob, size: blob.size });
  await done;
}

export async function getChunkBlobs(sessionId) {
  const db = await openDB();
  const { t } = tx(db, ['chunks'], 'readonly');
  const rows = await wrap(t.objectStore('chunks').getAll(sessionRange(sessionId)));
  rows.sort((a, b) => a.seq - b.seq);
  return rows.map((r) => r.blob);
}

export async function chunkBytes(sessionId) {
  const db = await openDB();
  const { t } = tx(db, ['chunks'], 'readonly');
  const rows = await wrap(t.objectStore('chunks').getAll(sessionRange(sessionId)));
  return rows.reduce((n, r) => n + (r.size || 0), 0);
}

export async function clearChunks(sessionId) {
  const db = await openDB();
  const { t, done } = tx(db, ['chunks'], 'readwrite');
  t.objectStore('chunks').delete(sessionRange(sessionId));
  await done;
}

/* ------------------------------ sessions ------------------------------- */

export async function putSession(session) {
  const db = await openDB();
  const { t, done } = tx(db, ['sessions'], 'readwrite');
  t.objectStore('sessions').put(session);
  await done;
  return session;
}

export async function getSession(id) {
  const db = await openDB();
  const { t } = tx(db, ['sessions'], 'readonly');
  return wrap(t.objectStore('sessions').get(id));
}

export async function patchSession(id, patch) {
  const existing = await getSession(id);
  if (!existing) return null;
  return putSession({ ...existing, ...patch });
}

export async function listSessions() {
  const db = await openDB();
  const { t } = tx(db, ['sessions'], 'readonly');
  const rows = await wrap(t.objectStore('sessions').getAll());
  return rows.sort((a, b) => b.startedAt - a.startedAt);
}

export async function deleteSession(id) {
  const db = await openDB();
  const { t, done } = tx(db, ['sessions', 'chunks', 'library'], 'readwrite');
  t.objectStore('sessions').delete(id);
  t.objectStore('library').delete(id);
  t.objectStore('chunks').delete(sessionRange(id));
  await done;
}

/* ------------------------------- library ------------------------------- */

export async function putLibraryBlob(id, blob) {
  const db = await openDB();
  const { t, done } = tx(db, ['library'], 'readwrite');
  t.objectStore('library').put({ id, blob, size: blob.size, savedAt: Date.now() });
  await done;
}

export async function getLibraryBlob(id) {
  const db = await openDB();
  const { t } = tx(db, ['library'], 'readonly');
  const row = await wrap(t.objectStore('library').get(id));
  return row ? row.blob : null;
}

/* ------------------------------- upkeep -------------------------------- */

/** Ask Chrome not to evict us under storage pressure mid-recording. */
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist) {
      const already = await navigator.storage.persisted();
      return already || (await navigator.storage.persist());
    }
  } catch { /* not fatal */ }
  return false;
}

export async function estimateStorage() {
  try {
    const { usage = 0, quota = 0 } = (await navigator.storage?.estimate?.()) || {};
    return { usage, quota, free: Math.max(0, quota - usage) };
  } catch {
    return { usage: 0, quota: 0, free: Infinity };
  }
}

/** Drop library copies past the retention window, and orphaned chunks. */
export async function purgeOld(retentionDays) {
  const cutoff = Date.now() - retentionDays * 86_400_000;
  const sessions = await listSessions();
  for (const s of sessions) {
    if (s.status === 'recording') continue;
    if (s.startedAt < cutoff) await deleteSession(s.id);
    else if (s.status === 'saved' && !s.keptCopy) await clearChunks(s.id);
  }
}
