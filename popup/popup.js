import { formatBytes, formatDuration, loadDirectoryHandle } from '../lib/files.js';

const $ = (id) => document.getElementById(id);
const els = {
  lamp: $('lamp'), status: $('statusLine'), timecode: $('timecode'), meeting: $('meetingName'),
  main: $('btnMain'), pause: $('btnPause'), mic: $('btnMic'), notice: $('notice'),
  destination: $('destination'), captured: $('captured'),
  list: $('sessionList'), empty: $('reelEmpty'),
  options: $('btnOptions'), refresh: $('btnRefresh'), tpl: $('rowTemplate')
};

let live = { status: 'idle' };
let settings = null;
let paused = false;
let micMuted = false;

function ask(type, extra = {}) {
  return chrome.runtime.sendMessage({ target: 'background', type, ...extra });
}

function notice(text) {
  els.notice.textContent = text || '';
  els.notice.hidden = !text;
}

/* --------------------------------- render -------------------------------- */

/** Fixed-width h:mm:ss so the digits never jump as the timer runs. */
function clock(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function renderIdle(meetTabTitle) {
  els.lamp.dataset.state = 'idle';
  els.status.textContent = meetTabTitle ? 'Ready to record' : 'Waiting for a meeting';
  els.meeting.textContent = meetTabTitle || 'No call open';
  els.timecode.textContent = '0:00:00';
  els.timecode.dataset.live = '0';
  els.main.textContent = 'Start recording';
  els.main.dataset.mode = 'start';
  els.main.disabled = !meetTabTitle;
  els.pause.hidden = els.mic.hidden = true;
  els.captured.textContent = '—';
}

function renderRecording(status) {
  paused = !!status.paused;
  micMuted = !!status.micMuted;
  els.lamp.dataset.state = paused ? 'paused' : 'recording';
  els.status.textContent = paused ? 'Paused' : 'Recording';
  els.timecode.textContent = clock(status.elapsedMs);
  els.timecode.dataset.live = '1';
  els.main.textContent = 'Stop and save';
  els.main.dataset.mode = 'stop';
  els.main.disabled = false;
  els.pause.hidden = false;
  els.pause.textContent = paused ? 'Resume' : 'Pause';
  els.mic.hidden = !status.hasMic;
  els.mic.textContent = micMuted ? 'Unmute mic' : 'Mute mic';
  els.captured.textContent = formatBytes(status.bytes || 0);
}

async function describeDestination() {
  if (settings.saveMode === 'folder') {
    const handle = await loadDirectoryHandle();
    if (handle) {
      const ok = (await handle.queryPermission?.({ mode: 'readwrite' })) === 'granted';
      els.destination.textContent = ok ? handle.name : `${handle.name} — needs re-approval`;
      if (!ok) notice('The folder you picked needs approval again. Open settings and choose it once more.');
      return;
    }
    els.destination.textContent = 'No folder picked';
    notice('No save folder chosen yet — recordings will go to Downloads.');
    return;
  }
  els.destination.textContent = `Downloads / ${settings.downloadSubfolder}`;
}

/* -------------------------------- sessions ------------------------------- */

const STATUS_TEXT = {
  saved: 'Saved',
  failed: 'Could not be saved',
  interrupted: 'Interrupted — can be rebuilt',
  empty: 'Nothing captured',
  recording: 'In progress'
};

async function loadSessions() {
  const { sessions = [] } = await ask('listSessions');
  els.list.replaceChildren();
  const visible = sessions.slice(0, 12);
  els.empty.hidden = visible.length > 0;

  for (const s of visible) {
    const node = els.tpl.content.firstElementChild.cloneNode(true);
    node.dataset.status = s.status;
    node.querySelector('.row__title').textContent = s.filename || s.title || 'Google Meet';

    const bits = [new Date(s.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })];
    if (s.durationMs) bits.push(formatDuration(s.durationMs));
    if (s.bytes) bits.push(formatBytes(s.bytes));
    bits.push(STATUS_TEXT[s.status] || s.status);
    node.querySelector('.row__meta').textContent = bits.join(' · ');

    const recover = node.querySelector('.row__recover');
    recover.hidden = !(s.status === 'interrupted' || s.status === 'failed');
    recover.addEventListener('click', async () => {
      recover.disabled = true;
      recover.textContent = 'Rebuilding…';
      const res = await ask('recoverSession', { id: s.id });
      notice(res?.ok && res.result?.result?.saved
        ? `Rebuilt and saved as ${res.result.result.filename}`
        : `Rebuild failed: ${res?.error || res?.result?.result?.error || 'unknown error'}`);
      loadSessions();
    });

    node.querySelector('.row__delete').addEventListener('click', async () => {
      await ask('deleteSession', { id: s.id });
      loadSessions();
    });

    els.list.append(node);
  }
}

/* --------------------------------- wiring -------------------------------- */

els.main.addEventListener('click', async () => {
  els.main.disabled = true;
  notice('');
  try {
    if (els.main.dataset.mode === 'stop') {
      els.lamp.dataset.state = 'saving';
      els.status.textContent = 'Saving…';
      const res = await ask('stop', { reason: 'user' });
      if (!res?.ok) notice(res?.error || 'Could not stop cleanly.');
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const res = await ask('start', { tabId: tab?.id });
      if (!res?.ok) notice(res.error);
      else if (res.pending) notice('Choose a Chrome tab, window or entire screen in the window that just opened.');
    }
  } finally {
    await refresh();
    loadSessions();
  }
});

els.pause.addEventListener('click', async () => {
  const res = await ask(paused ? 'resume' : 'pause');
  if (!res?.ok) notice(res?.error || 'Could not change pause state.');
});

els.mic.addEventListener('click', async () => {
  const res = await ask('setMicMuted', { muted: !micMuted });
  if (!res?.ok) notice(res?.error || 'Could not change the mic.');
});

els.options.addEventListener('click', () => chrome.runtime.openOptionsPage());
els.refresh.addEventListener('click', () => { refresh(); loadSessions(); });

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'ui') return;
  if (msg.type === 'tick') renderRecording(msg.status);
  if (msg.type === 'state') { live = msg.live; refresh(); }
  if (msg.type === 'saved') {
    notice(msg.result?.saved ? `Saved to ${msg.result.savedTo}` : (msg.result?.error || 'Save failed.'));
    loadSessions();
  }
});

async function refresh() {
  const res = await ask('getState');
  if (!res?.ok) { notice('The extension background is not responding. Reload it from chrome://extensions.'); return; }
  live = res.live;
  settings = res.settings;
  await describeDestination();

  if (live.status === 'recording' || live.status === 'starting') {
    els.meeting.textContent = 'Recording the active call';
    const status = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'status' }).catch(() => null);
    renderRecording(status?.status || { elapsedMs: Date.now() - (live.startedAt || Date.now()), bytes: 0, hasMic: settings.recordMic });
    const meet = await meetTab();
    if (meet) els.meeting.textContent = cleanTitle(meet.title);
  } else {
    const meet = await meetTab();
    renderIdle(meet ? cleanTitle(meet.title) : '');
  }
}

function cleanTitle(t) {
  return String(t || '').replace(/^Meet\s*[–—-]\s*/, '').trim() || 'Google Meet';
}

async function meetTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && /^https:\/\/meet\.google\.com\//.test(active.url || '')) return active;
  const [any] = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  return any || null;
}

refresh();
loadSessions();
