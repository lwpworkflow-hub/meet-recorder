/**
 * Service worker. Owns coordination only — it never touches media, because MV3
 * workers are evicted on idle and have no DOM.
 *
 * Live state lives in chrome.storage.session (cleared on browser exit, never
 * written to disk) so a worker restart mid-recording picks up where it left off.
 */

import { getSettings, setSettings, DEFAULTS } from '../lib/settings.js';
import { listSessions, putSession, patchSession, getSession, deleteSession, chunkBytes, purgeOld } from '../lib/db.js';
import { formatDuration, downloadFromUrl } from '../lib/files.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const CAPTURE_PATH = 'capture/capture.html';
const EXT_ORIGIN = chrome.runtime.getURL('');

/** Content scripts run inside a tab; our own capture window is a tab too. */
function isExtensionPage(sender) {
  return String(sender?.url || '').startsWith(EXT_ORIGIN);
}
function isContentScript(sender) {
  return !!sender?.tab && !isExtensionPage(sender);
}
const STATE_KEY = 'live';

/* ------------------------------ live state ------------------------------ */

async function getLive() {
  const { [STATE_KEY]: live } = await chrome.storage.session.get(STATE_KEY);
  return live || { status: 'idle' };
}

async function setLive(patch) {
  const live = { ...(await getLive()), ...patch };
  await chrome.storage.session.set({ [STATE_KEY]: live });
  broadcast({ type: 'state', live });
  return live;
}

async function clearLive() {
  await chrome.storage.session.remove(STATE_KEY);
  broadcast({ type: 'state', live: { status: 'idle' } });
}

function broadcast(msg) {
  chrome.runtime.sendMessage({ target: 'ui', ...msg }).catch(() => {});
}

/* --------------------------- offscreen document ------------------------- */

let creatingOffscreen = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  if (existing.length) return;

  // Concurrent calls to createDocument throw; serialise them.
  if (creatingOffscreen) { await creatingOffscreen; return; }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA', 'BLOBS'],
    justification: 'Capture meeting audio and video, and assemble the recording file.'
  });
  try { await creatingOffscreen; } finally { creatingOffscreen = null; }
}

async function closeOffscreen() {
  try { await chrome.offscreen.closeDocument(); } catch { /* not open */ }
}

/** Close whichever capture host `live` points at. Pass live read BEFORE clearing it. */
async function closeHost(live) {
  if (live?.host === 'window' && live.captureWindowId != null) {
    await chrome.windows.remove(live.captureWindowId).catch(() => {});
  }
  await closeOffscreen();
}

/**
 * The recorder lives either in the offscreen document (Meet-tab mode) or in the
 * capture window (picker mode). Both answer target:'offscreen' messages; only
 * one of them ever exists at a time.
 */
async function toOffscreen(message) {
  const live = await getLive();
  if (live.host !== 'window') await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
  if (!res?.ok) throw new Error(res?.error || 'Capture host did not respond');
  return res;
}

/* -------------------------------- start -------------------------------- */

/**
 * Chrome requires the extension to have been "invoked" on a tab before
 * tabCapture will hand over a stream. That gesture requirement is deliberate —
 * it is what stops an extension from silently recording you. So auto-record
 * arms the extension and the content script shows a one-click confirm; the
 * click is the gesture. We still try a direct start first, because with an
 * enterprise TabCaptureAllowedByOrigins policy it succeeds without one.
 */
async function startRecording(tabId, { viaGesture = false } = {}) {
  const live = await getLive();
  if (live.status === 'recording' || live.status === 'starting') {
    throw new Error('Already recording');
  }

  const tab = await chrome.tabs.get(tabId);
  if (!/^https:\/\/meet\.google\.com\//.test(tab.url || '')) {
    throw new Error('That tab is not a Google Meet call');
  }

  const settings = await getSettings();
  if (settings.captureSource === 'picker') return openPicker(tab);

  await setLive({ status: 'starting', host: 'offscreen', tabId });

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    await clearLive();
    const needsGesture = /invoke|gesture|activeTab/i.test(String(err?.message));
    if (needsGesture && !viaGesture) {
      notifyTab(tabId, { type: 'needsGesture' });
      throw new Error('Chrome needs one click before it will share the tab. Use the button in the meeting or the extension icon.');
    }
    throw new Error(`Could not access the tab: ${err.message}`);
  }

  const meta = await readMeetingMeta(tabId);
  const sessionId = crypto.randomUUID();
  const session = {
    id: sessionId,
    tabId,
    title: meta.title,
    meetingCode: meta.meetingCode,
    startedAt: Date.now(),
    status: 'starting',
    settings: { ...settings }
  };
  await putSession(session);

  try {
    await toOffscreen({ type: 'start', streamId, sessionId, settings, meta: session });
  } catch (err) {
    await patchSession(sessionId, { status: 'failed', error: err.message });
    await clearLive();
    await closeOffscreen();
    throw err;
  }

  await setLive({ status: 'recording', tabId, sessionId, startedAt: session.startedAt });
  notifyTab(tabId, {
    type: 'recordingStarted',
    showIndicator: settings.showIndicator,
    showConsent: settings.showConsentBanner
  });
  setBadge('REC', '#d7263d');
  return { sessionId };
}

/* ---------------------------- picker mode ------------------------------ */

/**
 * Opens the capture window, which shows Chrome's own
 * "Chrome tab / Window / Entire screen" picker. The window drives the rest:
 * captureReady → (user picks) → captureStarted | captureFailed.
 */
async function openPicker(meetTab) {
  await closeOffscreen();
  await setLive({ status: 'starting', host: 'window', tabId: meetTab.id });

  const width = 820;
  const height = 640;
  let left; let top;
  try {
    const w = await chrome.windows.get(meetTab.windowId);
    left = Math.max(0, Math.round(w.left + (w.width - width) / 2));
    top = Math.max(0, Math.round(w.top + (w.height - height) / 2));
  } catch { /* let Chrome place it */ }

  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(CAPTURE_PATH),
      type: 'popup', width, height, left, top, focused: true
    });
    await setLive({ captureWindowId: win.id });
  } catch (err) {
    await clearLive();
    throw new Error(`Could not open the screen picker: ${err.message}`);
  }
  return { pending: true };
}

async function onCaptureReady(sender) {
  const live = await getLive();
  if (live.status !== 'starting' || live.host !== 'window') throw new Error('No recording is waiting to start');
  if (live.captureWindowId != null && live.captureWindowId !== sender.tab.windowId) {
    throw new Error('This capture window is out of date');
  }

  if (live.sessionId) {
    const existing = await getSession(live.sessionId);
    if (existing) return { sessionId: existing.id, settings: existing.settings, meta: existing };
  }

  const settings = await getSettings();
  const meta = await readMeetingMeta(live.tabId);
  const session = {
    id: crypto.randomUUID(),
    tabId: live.tabId,
    title: meta.title,
    meetingCode: meta.meetingCode,
    startedAt: Date.now(),
    status: 'starting',
    settings: { ...settings }
  };
  await putSession(session);
  await setLive({ sessionId: session.id, captureWindowId: sender.tab.windowId });
  return { sessionId: session.id, settings, meta: session };
}

async function onCaptureStarted() {
  const live = await getLive();
  if (live.status !== 'starting' || live.host !== 'window') return {};
  const settings = await getSettings();
  await setLive({ status: 'recording', startedAt: Date.now() });
  notifyTab(live.tabId, {
    type: 'recordingStarted',
    showIndicator: settings.showIndicator,
    showConsent: settings.showConsentBanner
  });
  setBadge('REC', '#d7263d');

  // Get the capture window out of the way and put the user back in the call.
  chrome.windows.update(live.captureWindowId, { state: 'minimized' }).catch(() => {});
  chrome.tabs.get(live.tabId).then((t) => {
    chrome.tabs.update(t.id, { active: true }).catch(() => {});
    chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
  }).catch(() => {});
  return {};
}

async function onCaptureFailed(msg) {
  const live = await getLive();
  if (live.host !== 'window' || live.status !== 'starting') return {};
  if (live.sessionId) await deleteSession(live.sessionId).catch(() => {});
  await clearLive();
  await closeHost(live);
  if (!msg.cancelled && msg.error) toast('Meet Recorder', `Recording did not start: ${msg.error}`);
  return {};
}

/** The user closed the capture window themselves. */
chrome.windows.onRemoved.addListener(async (windowId) => {
  const live = await getLive();
  if (live.host !== 'window' || live.captureWindowId !== windowId) return;

  if (live.status === 'starting') {
    if (live.sessionId) await deleteSession(live.sessionId).catch(() => {});
  } else if (live.sessionId) {
    const bytes = await chunkBytes(live.sessionId).catch(() => 0);
    await patchSession(live.sessionId, { status: bytes > 0 ? 'interrupted' : 'empty', endedAt: Date.now() }).catch(() => {});
    if (bytes > 0) toast('Recording window closed', 'What was captured is kept. Open Meet Recorder and press Rebuild to save it.');
  }
  if (live.tabId) notifyTab(live.tabId, { type: 'recordingStopped' });
  await clearLive();
  setBadge('', '#000');
});

async function stopRecording(reason = 'user') {
  const live = await getLive();
  if (live.status !== 'recording' && live.status !== 'starting') return { stopped: false };
  await setLive({ status: 'stopping' });
  if (live.tabId) notifyTab(live.tabId, { type: 'recordingStopped' });

  try {
    const res = await toOffscreen({ type: 'stop', reason });
    // onSaved handles clearing state and closing the offscreen document, so
    // the same path runs whether the stop came from here or from the recorder.
    if (res.result) await onSaved(res.result);
    return res.result || { stopped: true };
  } catch (err) {
    // The capture host is gone or wedged; don't strand the UI in "stopping".
    await clearLive();
    await closeHost(live);
    setBadge('', '#000');
    throw err;
  }
}

/* ----------------------------- meeting meta ----------------------------- */

async function readMeetingMeta(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'getMeta' });
    if (res?.title) return res;
  } catch { /* content script not ready */ }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const code = (tab?.url || '').match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i)?.[1] || '';
  return { title: (tab?.title || 'Google Meet').replace(/^Meet\s*[–-]\s*/, ''), meetingCode: code };
}

function notifyTab(tabId, message) {
  chrome.tabs.sendMessage(tabId, { target: 'content', ...message }).catch(() => {});
}

/* ------------------------------- messages ------------------------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only trust messages from our own extension. External pages cannot reach
  // this listener (no externally_connectable), but a compromised content script
  // on meet.google.com could — so restrict what content scripts may ask for.
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.target !== 'background') return false;

  const fromContentScript = isContentScript(sender);
  const allowedFromContent = new Set([
    'meetingJoined', 'meetingLeft', 'armConfirmed',
    'stop', 'pause', 'resume', 'setMicMuted', 'getState'
  ]);
  if (fromContentScript && !allowedFromContent.has(msg.type)) {
    sendResponse({ ok: false, error: 'Not permitted from this context' });
    return true;
  }

  route(msg, sender)
    .then((data) => sendResponse({ ok: true, ...data }))
    .catch((err) => {
      console.error('[meet-recorder/bg]', msg.type, err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    });
  return true;
});

async function route(msg, sender) {
  switch (msg.type) {
    case 'getState': {
      const live = await getLive();
      const settings = await getSettings();
      return { live, settings };
    }

    case 'start': {
      const tabId = msg.tabId ?? sender.tab?.id ?? (await activeMeetTab())?.id;
      if (!tabId) throw new Error('No Google Meet tab found');
      return startRecording(tabId, { viaGesture: true });
    }

    case 'captureReady':
    case 'captureStarted':
    case 'captureFailed': {
      if (!sender.tab || !isExtensionPage(sender)) throw new Error('Not permitted from this context');
      if (msg.type === 'captureReady') return onCaptureReady(sender);
      if (msg.type === 'captureStarted') return onCaptureStarted();
      return onCaptureFailed(msg);
    }

    case 'armConfirmed':
      return startRecording(sender.tab.id, { viaGesture: true });

    case 'stop':   return stopRecording(msg.reason || 'user');
    case 'pause':  return toOffscreen({ type: 'pause' });
    case 'resume': return toOffscreen({ type: 'resume' });
    case 'setMicMuted': return toOffscreen({ type: 'setMicMuted', muted: msg.muted });

    case 'meetingJoined': return onMeetingJoined(sender.tab.id, msg);
    case 'meetingLeft':   return onMeetingLeft(sender.tab.id);

    case 'tick': {
      const live = await getLive();
      if (live.status === 'recording') {
        setBadge(shortClock(msg.status.elapsedMs), msg.status.paused ? '#b0803a' : '#d7263d');
        broadcast({ type: 'tick', status: msg.status });
        if (live.tabId) notifyTab(live.tabId, { type: 'tick', status: msg.status });
      }
      return {};
    }

    case 'download': {
      // Only ever accept blob URLs minted by our own offscreen document.
      if (isContentScript(sender) || !/^blob:chrome-extension:\/\//.test(String(msg.url || ''))) {
        throw new Error('Refused: not an internal blob URL');
      }
      await downloadFromUrl(msg.url, msg.filename, msg.subfolder);
      return {};
    }

    case 'saved': return onSaved(msg.result);

    case 'warn':
      toast('Meet Recorder', msg.text);
      return {};

    case 'listSessions': return { sessions: await listSessions() };
    case 'deleteSession': await deleteSession(msg.id); return {};
    case 'recoverSession': return recoverSession(msg.id);
    case 'sessionBytes': return { bytes: await chunkBytes(msg.id) };
    case 'saveSettings': return { settings: await setSettings(msg.patch) };
    case 'resetSettings': return { settings: await setSettings(DEFAULTS) };

    default: throw new Error(`Unknown message: ${msg.type}`);
  }
}

/* ------------------------- auto-detect behaviour ------------------------ */

async function onMeetingJoined(tabId, msg) {
  const settings = await getSettings();
  if (!settings.autoRecord) return { armed: false };

  const live = await getLive();
  if (live.status !== 'idle' && live.status !== undefined) {
    return { armed: false, reason: 'busy' };
  }

  // Picker mode: never pop a window on its own. Offer the button; the click opens it.
  if (settings.captureSource === 'picker') {
    notifyTab(tabId, { type: 'arm', countdownSec: settings.countdownSec, title: msg.title });
    return { armed: true, started: false };
  }

  try {
    await startRecording(tabId, { viaGesture: false });
    return { armed: true, started: true };
  } catch {
    // Expected on stock Chrome: ask the content script to show a confirm chip.
    notifyTab(tabId, { type: 'arm', countdownSec: settings.countdownSec, title: msg.title });
    return { armed: true, started: false };
  }
}

async function onMeetingLeft(tabId) {
  const settings = await getSettings();
  const live = await getLive();
  if (live.status === 'recording' && live.tabId === tabId && settings.autoStopOnLeave) {
    await stopRecording('left-meeting');
  }
  return {};
}

/* -------------------------------- saving -------------------------------- */

const notified = new Set();

/**
 * Called for every finished recording, whether the user pressed stop or the
 * offscreen document stopped itself (tab closed, storage full, time limit).
 * It is the single place that tears the live state down, so a self-stop can't
 * leave the badge stuck on REC.
 */
async function onSaved(result) {
  if (result?.sessionId) {
    if (notified.has(result.sessionId)) return {};
    notified.add(result.sessionId);
    if (notified.size > 50) notified.clear();
  }

  const live = await getLive();
  await clearLive();
  await closeHost(live);
  setBadge('', '#000');

  const settings = await getSettings();
  if (settings.notifyOnSave) {
    if (result?.saved) {
      toast('Recording saved', `${result.filename}\n${formatDuration(result.durationMs)} · ${Math.round(result.bytes / 1048576)} MB`);
    } else {
      toast('Recording not saved', result?.error || 'The file could not be written. Open the extension to retry.');
    }
  }
  broadcast({ type: 'saved', result });
  purgeOld(settings.retentionDays).catch(() => {});
  return {};
}

async function recoverSession(id) {
  const live = await getLive();
  if (live.status && live.status !== 'idle') throw new Error('Finish the current recording before rebuilding another one.');
  const session = await getSession(id);
  if (!session) throw new Error('Recording not found');
  const settings = await getSettings();
  const res = await toOffscreen({ type: 'recover', sessionId: id, meta: { ...session, settings } });
  await closeOffscreen();
  return res;
}

/* -------------------------------- tabs ---------------------------------- */

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const live = await getLive();
  if (live.tabId === tabId && live.status === 'recording') {
    await stopRecording('tab-closed');
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const live = await getLive();
  if (live.tabId === tabId && live.status === 'recording'
      && !/^https:\/\/meet\.google\.com\//.test(changeInfo.url)) {
    await stopRecording('navigated-away');
  }
});

/* ------------------------------ commands -------------------------------- */

chrome.commands.onCommand.addListener(async (command) => {
  try {
    const live = await getLive();
    if (command === 'toggle-recording') {
      if (live.status === 'recording') await stopRecording('user');
      else {
        const tab = await activeMeetTab();
        if (tab) await startRecording(tab.id, { viaGesture: true });
        else toast('Meet Recorder', 'Open a Google Meet call first.');
      }
    } else if (command === 'toggle-pause' && live.status === 'recording') {
      const status = (await toOffscreen({ type: 'status' })).status;
      await toOffscreen({ type: status.paused ? 'resume' : 'pause' });
    } else if (command === 'toggle-mic' && live.status === 'recording') {
      const status = (await toOffscreen({ type: 'status' })).status;
      await toOffscreen({ type: 'setMicMuted', muted: !status.micMuted });
    }
  } catch (err) {
    toast('Meet Recorder', err.message);
  }
});

chrome.action.onClicked.addListener(() => { /* popup handles it */ });

async function activeMeetTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && /^https:\/\/meet\.google\.com\//.test(tab.url || '')) return tab;
  const [any] = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  return any || null;
}

/* -------------------------------- misc ---------------------------------- */

function setBadge(text, color) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (text) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

function shortClock(ms) {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  return m < 100 ? `${m}:${String(total % 60).padStart(2, '0')}`.slice(-5) : `${Math.floor(m / 60)}h`;
}

function toast(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message: String(message).slice(0, 300),
    priority: 1
  }).catch(() => {});
}

/* ------------------------ startup / crash recovery ---------------------- */

async function onStartup() {
  setBadge('', '#000');
  const live = await getLive();

  // storage.session survives a worker restart but not a browser restart, so a
  // 'recording' entry here means the worker died while the offscreen document
  // was still alive — check whether it really is.
  // Picker mode: the worker may have been restarted while the user was still
  // choosing, recording or saving. If the capture window is alive, leave it be.
  if (live.host === 'window' && live.status && live.status !== 'idle') {
    const alive = await chrome.windows.get(live.captureWindowId).then(() => true).catch(() => false);
    if (alive) { if (live.status === 'recording') setBadge('REC', '#d7263d'); return; }
    await clearLive();
  }

  if (live.status === 'recording') {
    try {
      const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'status' });
      if (res?.ok && res.status?.active) { setBadge('REC', '#d7263d'); return; }
    } catch { /* offscreen is gone */ }
    await clearLive();
  }

  // Any session still marked 'recording' in IndexedDB was interrupted.
  const sessions = await listSessions();
  const stuck = sessions.filter((s) => s.status === 'recording' || s.status === 'starting');
  for (const s of stuck) {
    const bytes = await chunkBytes(s.id);
    await patchSession(s.id, { status: bytes > 0 ? 'interrupted' : 'empty', endedAt: Date.now() });
  }
  if (stuck.some((s) => s.status !== 'empty')) {
    toast('Unfinished recording found', 'Open Meet Recorder to rebuild and save it.');
  }

  const settings = await getSettings();
  purgeOld(settings.retentionDays).catch(() => {});
}

chrome.runtime.onStartup.addListener(onStartup);
chrome.runtime.onInstalled.addListener(async (details) => {
  await getSettings(); // materialise defaults
  await onStartup();
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
onStartup().catch(() => {});
