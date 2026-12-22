/**
 * Capture window.
 *
 * Chrome's "Chrome tab / Window / Entire screen" picker (desktopCapture) needs a
 * real page to anchor to — it cannot be opened from the service worker or the
 * offscreen document, and the stream id it returns only works in the page that
 * asked for it. So this small window shows the picker and then hosts the same
 * recorder the offscreen document uses (it answers target:'offscreen' messages).
 */
import { start } from '../offscreen/offscreen.js';

const $ = (id) => document.getElementById(id);
const ui = { lamp: $('lamp'), head: $('head'), sub: $('sub'), clock: $('clock'), retry: $('btnRetry'), stop: $('btnStop'), hint: $('hint') };

let job = null; // { sessionId, settings, meta }

function bg(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra });
}

function show(state, head, sub) {
  ui.lamp.dataset.state = state;
  ui.head.textContent = head;
  if (sub != null) ui.sub.textContent = sub;
}

function pick(settings) {
  const sources = ['tab', 'window', 'screen'];
  if (settings.recordTabAudio) sources.push('audio'); // adds the "share audio" checkbox
  return new Promise((resolve, reject) => {
    chrome.desktopCapture.chooseDesktopMedia(sources, (streamId, options) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!streamId) return reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
      resolve({ streamId, canRequestAudio: !!options?.canRequestAudioTrack });
    });
  });
}

async function run() {
  ui.retry.hidden = true;
  show('picking', 'Choose what to record');

  if (!job) {
    const res = await bg('captureReady').catch((e) => ({ ok: false, error: e.message }));
    if (!res?.ok) { show('error', 'Could not start', res?.error || 'The extension did not respond.'); return; }
    job = { sessionId: res.sessionId, settings: res.settings, meta: res.meta };
  }

  let picked;
  try {
    picked = await pick(job.settings);
  } catch (err) {
    if (err.cancelled) { await bg('captureFailed', { cancelled: true }).catch(() => {}); window.close(); return; }
    show('error', 'The picker failed', err.message);
    await bg('captureFailed', { error: err.message }).catch(() => {});
    return;
  }

  try {
    await start({ ...job, streamId: picked.streamId, source: 'desktop', canRequestAudio: picked.canRequestAudio });
  } catch (err) {
    show('error', 'Recording could not start', err.message);
    ui.retry.hidden = false;
    return; // let the user choose again; closing the window cancels
  }

  show('recording', 'Recording', 'Use the pill inside Google Meet, the extension icon, or the button below to stop.');
  ui.clock.hidden = false;
  ui.stop.hidden = false;
  await bg('captureStarted').catch(() => {});
}

ui.retry.addEventListener('click', run);
ui.stop.addEventListener('click', async () => {
  ui.stop.disabled = true;
  show('picking', 'Saving…', 'This window closes by itself once the file is written.');
  await bg('stop', { reason: 'user' }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'ui') return;
  if (msg.type === 'tick' && msg.status) {
    const t = Math.max(0, Math.round(msg.status.elapsedMs / 1000));
    ui.clock.textContent = `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    ui.lamp.dataset.state = msg.status.paused ? 'picking' : 'recording';
  }
});

// No beforeunload prompt: it would also block the worker closing this window
// after a save. If the user closes it mid-recording, the chunks already on disk
// are kept and the popup offers to rebuild the file.

run();
