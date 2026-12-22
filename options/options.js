import { getSettings, setSettings, DEFAULTS } from '../lib/settings.js';
import { saveDirectoryHandle, loadDirectoryHandle, folderReady, buildFilename } from '../lib/files.js';

const form = document.getElementById('form');
const saveState = document.getElementById('saveState');
const micSelect = document.getElementById('micSelect');
const namePreview = document.getElementById('namePreview');

let settings = await getSettings();

/* ------------------------------ form binding ----------------------------- */

function fill(s) {
  for (const el of form.elements) {
    if (!el.name || !(el.name in s)) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = String(s[el.name]);
  }
  updatePreview();
}

function read() {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'number') out[el.name] = Number(el.value);
    else out[el.name] = el.value;
  }
  return out;
}

let saveTimer = null;
form.addEventListener('input', () => {
  updatePreview();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    settings = await setSettings(read());
    fill(settings); // reflect any clamping the settings module applied
    flash('Saved');
  }, 350);
});

function flash(text) {
  saveState.textContent = text;
  setTimeout(() => { if (saveState.textContent === text) saveState.textContent = ''; }, 2200);
}

function updatePreview() {
  const values = read();
  namePreview.textContent = buildFilename(values.filenameTemplate, {
    startedAt: Date.now(),
    title: 'Weekly design review',
    meetingCode: 'abc-defg-hij',
    durationMs: 45 * 60 * 1000,
    extension: values.audioOnly ? 'weba' : 'webm'
  });
}

document.getElementById('btnReset').addEventListener('click', async () => {
  settings = await setSettings(DEFAULTS);
  fill(settings);
  flash('Reset to defaults');
});

/* ------------------------------ microphone ------------------------------- */

const stepMic = document.getElementById('stepMic');
const micState = document.getElementById('micState');

async function refreshMic() {
  let granted = false;
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    granted = status.state === 'granted';
  } catch { /* older Chrome: fall through to the device labels check */ }

  const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => []))
    .filter((d) => d.kind === 'audioinput');
  if (!granted) granted = devices.some((d) => d.label);

  stepMic.dataset.ok = granted ? 'yes' : 'no';
  micState.textContent = granted
    ? `Allowed — ${devices.length} input${devices.length === 1 ? '' : 's'} available`
    : 'Not allowed yet. Your voice will be missing from recordings.';

  micSelect.replaceChildren();
  const def = document.createElement('option');
  def.value = 'default';
  def.textContent = 'System default';
  micSelect.append(def);
  for (const d of devices) {
    if (!d.deviceId || d.deviceId === 'default') continue;
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || 'Microphone';
    micSelect.append(opt);
  }
  micSelect.value = settings.micDeviceId || 'default';
}

document.getElementById('btnMic').addEventListener('click', async () => {
  try {
    // The prompt has to happen on a real extension page. Once granted, the
    // offscreen document inherits it silently, because it shares this origin.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    flash('Microphone allowed');
  } catch (err) {
    micState.textContent = err.name === 'NotAllowedError'
      ? 'Chrome blocked the request. Open the padlock in the address bar and allow the microphone.'
      : `Could not open the microphone: ${err.message}`;
  }
  refreshMic();
});

/* -------------------------------- folder --------------------------------- */

const stepFolder = document.getElementById('stepFolder');
const folderState = document.getElementById('folderState');

async function refreshFolder() {
  if (!window.showDirectoryPicker) {
    stepFolder.dataset.ok = 'no';
    folderState.textContent = 'This Chrome build has no folder access. Recordings will go to Downloads.';
    document.getElementById('btnFolder').disabled = true;
    return;
  }
  const handle = await loadDirectoryHandle();
  if (!handle) {
    stepFolder.dataset.ok = 'no';
    folderState.textContent = 'No folder chosen. Recordings go to your Downloads folder.';
    return;
  }
  const ok = await folderReady(handle);
  stepFolder.dataset.ok = ok ? 'yes' : 'no';
  folderState.textContent = ok
    ? `Writing to “${handle.name}”.`
    : `“${handle.name}” needs approval again — choose it once more.`;
}

document.getElementById('btnFolder').addEventListener('click', async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: 'meet-recordings', mode: 'readwrite', startIn: 'desktop' });
    const perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') { folderState.textContent = 'Write access was declined.'; return; }
    await saveDirectoryHandle(handle);
    settings = await setSettings({ saveMode: 'folder' });
    fill(settings);
    flash('Folder saved');
  } catch (err) {
    if (err.name !== 'AbortError') folderState.textContent = `Could not use that folder: ${err.message}`;
  }
  refreshFolder();
});

/* --------------------------------- init ---------------------------------- */

fill(settings);
refreshMic();
refreshFolder();
navigator.mediaDevices?.addEventListener?.('devicechange', refreshMic);
