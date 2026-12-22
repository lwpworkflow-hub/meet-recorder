/**
 * Naming and saving.
 *
 * Two ways out of the extension:
 *   1. A folder handle the user picks once (File System Access API). This is the
 *      only way to land a file on the Desktop — chrome.downloads can't leave the
 *      downloads directory by design.
 *   2. chrome.downloads, into a subfolder of the normal downloads directory.
 */

import { sanitizeFolder } from './settings.js';

const HANDLE_KEY = 'save-directory-handle';

/* ------------------------------- naming -------------------------------- */

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Strip anything that could traverse directories, break a shell, or upset
 * Windows. chrome.downloads rejects absolute paths and "..", but a name like
 * "..%2Fevil" round-tripping through a template is worth killing at the source.
 */
export function sanitizeFilename(name, fallback = 'recording') {
  let out = String(name || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')   // control chars
    .replace(/[<>:"/\\|?*]/g, '-')            // path + Windows-illegal
    .replace(/[\u200b-\u200f\u202a-\u202e]/g, '') // zero-width / bidi overrides
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')          // leading/trailing dots and spaces
    .trim();
  if (RESERVED.test(out)) out = `_${out}`;
  if (!out) out = fallback;
  return out.slice(0, 120);
}

function pad(n) { return String(n).padStart(2, '0'); }

export function buildFilename(template, meta) {
  const d = new Date(meta.startedAt || Date.now());
  const tokens = {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`,
    title: meta.title || 'Google Meet',
    code: meta.meetingCode || '',
    duration: meta.durationMs ? `${Math.round(meta.durationMs / 60000)}min` : ''
  };
  const body = String(template || '{date}_{time}_{title}')
    .replace(/\{(\w+)\}/g, (m, key) => (key in tokens ? tokens[key] : m));
  return `${sanitizeFilename(body)}.${meta.extension || 'webm'}`;
}

/* --------------------------- folder handle ----------------------------- */
/* Handles are structured-cloneable, so they survive in IndexedDB and the
   granted permission persists across restarts. Stored in its own tiny DB to
   keep it independent of the recordings database version. */

function handleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('meet-recorder-handles', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('handles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveDirectoryHandle(handle) {
  const db = await handleDB();
  await new Promise((resolve, reject) => {
    const t = db.transaction('handles', 'readwrite');
    t.objectStore('handles').put(handle, HANDLE_KEY);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

export async function loadDirectoryHandle() {
  try {
    const db = await handleDB();
    return await new Promise((resolve, reject) => {
      const t = db.transaction('handles', 'readonly');
      const r = t.objectStore('handles').get(HANDLE_KEY);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
  } catch {
    return null;
  }
}

export async function clearDirectoryHandle() {
  const db = await handleDB();
  await new Promise((resolve) => {
    const t = db.transaction('handles', 'readwrite');
    t.objectStore('handles').delete(HANDLE_KEY);
    t.oncomplete = resolve;
  });
}

/** True only if we can write without prompting. Never requests here — a
 *  request needs a user gesture and we may be mid-save with none available. */
export async function folderReady(handle) {
  if (!handle?.queryPermission) return false;
  try {
    return (await handle.queryPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/** Write to the chosen folder, appending " (2)", " (3)"… rather than clobbering. */
export async function writeToFolder(handle, filename, blob) {
  const dir = handle;
  let name = filename;
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot) : '';

  for (let i = 2; i < 100; i++) {
    try {
      await dir.getFileHandle(name, { create: false });
      name = `${stem} (${i})${ext}`;
    } catch {
      break; // doesn't exist → good
    }
  }

  const fileHandle = await dir.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    try { await writable.abort(); } catch { /* already closed */ }
    throw err;
  }
  return name;
}

/**
 * Download fallback, run from the service worker.
 *
 * An offscreen document cannot call chrome.downloads — it only gets
 * chrome.runtime. But a blob: URL minted in the offscreen document is
 * same-origin with the worker, so the offscreen side creates the URL and hands
 * the string over. The offscreen document must stay open until this resolves,
 * or the URL dies and the download is cut off mid-write.
 */
export async function downloadFromUrl(url, filename, subfolder) {
  const folder = sanitizeFolder(subfolder);
  // Sanitised again here rather than trusting the caller: this is the last
  // point before a path reaches the filesystem.
  const dot = String(filename).lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = (dot > 0 ? filename.slice(dot + 1) : 'webm').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'webm';
  const safe = `${sanitizeFilename(stem)}.${ext}`;

  const id = await chrome.downloads.download({
    url,
    filename: `${folder}/${safe}`,
    conflictAction: 'uniquify',
    saveAs: false
  });
  const outcome = await waitForDownload(id);
  if (outcome === 'interrupted') {
    const [item] = await chrome.downloads.search({ id });
    throw new Error(item?.error || 'The download was interrupted');
  }
  return id;
}

function waitForDownload(id) {
  return new Promise((resolve) => {
    const done = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(done);
        resolve(delta.state.current);
      }
    };
    chrome.downloads.onChanged.addListener(done);
    // Never hang forever if the event is missed.
    setTimeout(() => { chrome.downloads.onChanged.removeListener(done); resolve('unknown'); }, 180_000);
  });
}

/** Container extension that matches what MediaRecorder actually produced. */
export function extensionFor(mimeType) {
  const t = String(mimeType || '').toLowerCase();
  if (t.includes('matroska')) return t.startsWith('audio/') ? 'mka' : 'mkv';
  if (t.includes('mp4')) return t.startsWith('audio/') ? 'm4a' : 'mp4';
  if (t.startsWith('audio/')) return 'weba';
  return 'webm';
}

export function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s).padStart(2, '0')}`;
}
