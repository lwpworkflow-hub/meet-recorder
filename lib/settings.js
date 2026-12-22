/**
 * Settings: defaults, read, write.
 * Everything lives in chrome.storage.local — never synced, so recordings
 * settings (and folder names) don't travel to other machines.
 */

export const DEFAULTS = Object.freeze({
  // Capture
  captureSource: 'picker',     // 'picker' (Chrome tab / Window / Entire screen) | 'meetTab' (Meet tab only, no picker)
  autoRecord: true,            // arm automatically when a meeting is detected
  recordMic: true,             // mix your microphone into the recording
  micDeviceId: 'default',
  recordTabAudio: true,        // the other participants
  audioOnly: false,            // skip video entirely (much smaller files)
  videoQuality: '720p',        // '480p' | '720p' | '1080p' | 'source'
  frameRate: 30,
  videoCodec: 'vp9',           // 'vp9' | 'vp8' | 'h264'
  audioBitrate: 128000,
  chunkMs: 3000,               // MediaRecorder timeslice → crash-recovery granularity

  // Behaviour
  autoStopOnLeave: true,
  maxDurationMin: 240,         // hard stop, protects against a forgotten tab
  countdownSec: 3,             // grace period before recording actually starts

  // Saving
  saveMode: 'folder',          // 'folder' (File System Access) | 'downloads'
  downloadSubfolder: 'Google Meet Recordings',
  filenameTemplate: '{date}_{time}_{title}',
  keepLibraryCopy: false,      // also keep a copy inside the extension
  retentionDays: 30,           // auto-purge library copies older than this

  // Transparency
  showIndicator: true,         // floating REC pill inside the meeting
  showConsentBanner: true,     // one-time "everyone should be told" banner
  notifyOnSave: true,
  playStartSound: false
});

const QUALITY = {
  '480p':  { width: 854,  height: 480,  bitrate: 1_000_000 },
  '720p':  { width: 1280, height: 720,  bitrate: 2_500_000 },
  '1080p': { width: 1920, height: 1080, bitrate: 5_000_000 },
  'source':{ width: 3840, height: 2160, bitrate: 8_000_000 }
};

export function qualityProfile(name) {
  return QUALITY[name] || QUALITY['720p'];
}

/** Clamp/validate anything that came from storage or a form. */
function coerce(raw) {
  const s = { ...DEFAULTS, ...(raw || {}) };
  s.chunkMs = Math.min(30000, Math.max(1000, Number(s.chunkMs) || DEFAULTS.chunkMs));
  s.maxDurationMin = Math.min(1440, Math.max(5, Number(s.maxDurationMin) || DEFAULTS.maxDurationMin));
  s.countdownSec = Math.min(15, Math.max(0, Number(s.countdownSec) || 0));
  s.retentionDays = Math.min(365, Math.max(1, Number(s.retentionDays) || DEFAULTS.retentionDays));
  s.audioBitrate = Math.min(320000, Math.max(32000, Number(s.audioBitrate) || DEFAULTS.audioBitrate));
  s.frameRate = Math.min(60, Math.max(5, Number(s.frameRate) || 30));
  if (!QUALITY[s.videoQuality]) s.videoQuality = DEFAULTS.videoQuality;
  if (!['vp9', 'vp8', 'h264'].includes(s.videoCodec)) s.videoCodec = 'vp9';
  if (!['picker', 'meetTab'].includes(s.captureSource)) s.captureSource = DEFAULTS.captureSource;
  if (!['folder', 'downloads'].includes(s.saveMode)) s.saveMode = 'downloads';
  s.downloadSubfolder = sanitizeFolder(s.downloadSubfolder);
  if (!s.recordTabAudio && !s.recordMic) s.recordTabAudio = true; // never record silence
  return s;
}

/** Folder names must not escape the downloads directory. */
export function sanitizeFolder(name) {
  return String(name || '')
    .split(/[\\/]+/)
    .map((part) => part.replace(/[<>:"|?*\u0000-\u001f]/g, '').replace(/^\.+$/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join('/') || 'Google Meet Recordings';
}

export async function getSettings() {
  const raw = await chrome.storage.local.get('settings');
  return coerce(raw.settings);
}

export async function setSettings(patch) {
  const current = await getSettings();
  const next = coerce({ ...current, ...patch });
  await chrome.storage.local.set({ settings: next });
  return next;
}

export function onSettingsChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) cb(coerce(changes.settings.newValue));
  });
}
