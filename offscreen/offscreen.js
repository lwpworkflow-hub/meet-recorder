/**
 * Offscreen document — the only context in MV3 with both a DOM (needed for
 * MediaRecorder and Web Audio) and a lifetime tied to active media. The service
 * worker is killed after ~30s of idle, so it cannot hold the recorder itself.
 */

import { qualityProfile } from '../lib/settings.js';
import { putChunk, getChunkBlobs, clearChunks, patchSession, putLibraryBlob, requestPersistence, estimateStorage } from '../lib/db.js';
import { fixWebmDuration } from '../lib/webm-duration.js';
import { buildFilename, loadDirectoryHandle, folderReady, writeToFolder, extensionFor } from '../lib/files.js';

const state = {
  sessionId: null,
  source: 'tab',       // 'tab' (tabCapture, Meet tab only) | 'desktop' (picker: tab / window / screen)
  recorder: null,
  tabStream: null,
  micStream: null,
  audioCtx: null,
  micGain: null,
  tabGain: null,
  mixed: null,
  seq: 0,
  bytes: 0,
  startedAt: 0,
  pausedAt: 0,
  pausedTotal: 0,
  micMuted: false,
  tick: null,
  stopping: false,
  meta: null,
  settings: null
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  handle(msg)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => {
      console.error('[meet-recorder/offscreen]', msg.type, err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    });
  return true; // async
});

async function handle(msg) {
  switch (msg.type) {
    case 'start':   return start(msg);
    // announce=false: the worker asked, so it already has the result. Firing a
    // 'saved' message here would make it close this document before we reply.
    case 'stop':    return stop(msg.reason || 'user', false);
    case 'pause':   return pause();
    case 'resume':  return resume();
    case 'setMicMuted': return setMicMuted(msg.muted);
    case 'status':  return { status: snapshot() };
    case 'recover': return recover(msg.sessionId, msg.meta);
    default: throw new Error(`Unknown message: ${msg.type}`);
  }
}

/* -------------------------------- start -------------------------------- */

export async function start({ streamId, source = 'tab', canRequestAudio = false, sessionId, settings, meta }) {
  if (state.recorder) throw new Error('A recording is already running');

  state.source = source;
  state.settings = settings;
  state.sessionId = sessionId;
  state.meta = meta;
  state.seq = 0;
  state.bytes = 0;
  state.pausedTotal = 0;
  state.pausedAt = 0;
  state.micMuted = false;
  state.stopping = false;

  await requestPersistence();

  const { free } = await estimateStorage();
  if (free !== Infinity && free < 500 * 1024 * 1024) {
    throw new Error('Less than 500 MB of browser storage available. Free some space or delete old recordings.');
  }

  const quality = qualityProfile(settings.videoQuality);

  state.tabStream = source === 'desktop'
    ? await openDesktopStream(streamId, canRequestAudio, settings, quality)
    : await openTabStream(streamId, settings, quality);

  // Your microphone, if wanted. Echo cancellation matters here: without it the
  // mic re-records the remote audio coming out of your speakers and everyone
  // sounds doubled.
  if (settings.recordMic) {
    try {
      state.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: settings.micDeviceId && settings.micDeviceId !== 'default'
            ? { exact: settings.micDeviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } catch (err) {
      console.warn('[meet-recorder] mic unavailable, continuing without it:', err);
      chrome.runtime.sendMessage({
        target: 'background', type: 'warn',
        text: 'Microphone unavailable — recording remote audio only.'
      }).catch(() => {});
    }
  }

  const audioTracks = buildMixedAudio();
  // Picker capture always has to request video (Chrome refuses desktop audio on
  // its own), so audio-only mode simply leaves the video track out of the file.
  const videoTracks = settings.audioOnly ? [] : state.tabStream.getVideoTracks();
  state.mixed = new MediaStream([...videoTracks, ...audioTracks]);
  if (!state.mixed.getTracks().length) {
    teardownMedia();
    throw new Error('Nothing to record: no video, no shared audio and no microphone.');
  }

  const mimeType = pickMimeType(settings);
  state.recorder = new MediaRecorder(state.mixed, {
    mimeType,
    videoBitsPerSecond: settings.audioOnly ? undefined : quality.bitrate,
    audioBitsPerSecond: settings.audioBitrate
  });

  state.recorder.ondataavailable = onData;
  state.recorder.onerror = (e) => {
    console.error('[meet-recorder] recorder error', e.error);
    stop('recorder-error').catch(() => {});
  };

  // If the user closes the tab, presses Chrome's "Stop sharing" bar, or Chrome
  // ends the capture, a track ends and we must flush what we have rather than
  // lose the file. The source tracks are watched too, because in audio-only
  // picker mode the video track is not part of the mixed stream.
  const watched = new Set([...state.mixed.getTracks(), ...state.tabStream.getTracks()]);
  for (const track of watched) {
    track.addEventListener('ended', () => {
      if (!state.stopping) stop('stream-ended').catch(() => {});
    });
  }

  state.startedAt = Date.now();
  state.recorder.start(settings.chunkMs);
  startTicker();

  await patchSession(sessionId, { status: 'recording', mimeType, startedAt: state.startedAt });
  return { status: snapshot() };
}


/** Meet tab only, via chrome.tabCapture (no picker). */
function openTabStream(streamId, settings, quality) {
  // The video track is the meeting itself; the audio track is everyone except
  // you (your own voice never comes back down the wire).
  const constraints = {
    audio: settings.recordTabAudio
      ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
      : false,
    video: settings.audioOnly
      ? false
      : {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
            maxWidth: quality.width,
            maxHeight: quality.height,
            maxFrameRate: settings.frameRate
          }
        }
  };
  if (!constraints.audio && !constraints.video) throw new Error('Nothing selected to record');
  return navigator.mediaDevices.getUserMedia(constraints);
}

/**
 * Whatever the user chose in Chrome's picker: a Chrome tab, a window or the
 * entire screen. Audio is only available when the user ticked "Also share tab
 * audio" / "Also share system audio" — windows never carry audio.
 */
async function openDesktopStream(streamId, canRequestAudio, settings, quality) {
  if (!streamId) throw new Error('No screen was chosen');
  const wantAudio = settings.recordTabAudio && canRequestAudio;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: wantAudio
      ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: streamId } }
      : false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: streamId,
        maxWidth: quality.width,
        maxHeight: quality.height,
        maxFrameRate: settings.frameRate
      }
    }
  });
  if (settings.recordTabAudio && !stream.getAudioTracks().length) {
    chrome.runtime.sendMessage({
      target: 'background', type: 'warn',
      text: 'No tab or system audio was shared, so other participants will not be heard in this recording. Pick "Chrome tab" and keep "Also share tab audio" ticked to include them.'
    }).catch(() => {});
  }
  return stream;
}

/** Mix remote audio + mic into one track, and keep the tab audible locally. */
function buildMixedAudio() {
  const tabAudio = state.tabStream.getAudioTracks();
  if (!tabAudio.length && !state.micStream) return [];

  state.audioCtx = new AudioContext({ sampleRate: 48000 });
  const dest = state.audioCtx.createMediaStreamDestination();

  if (tabAudio.length) {
    const src = state.audioCtx.createMediaStreamSource(new MediaStream(tabAudio));
    state.tabGain = state.audioCtx.createGain();
    src.connect(state.tabGain).connect(dest);
    // Critical: tabCapture swallows the tab's audio. Route it back to the
    // speakers or the user goes deaf for the whole meeting. Picker capture does
    // NOT swallow it, and system audio already includes the speakers — routing
    // it back there would double the sound or cause a feedback loop.
    if (state.source === 'tab') src.connect(state.audioCtx.destination);
  }

  if (state.micStream) {
    const src = state.audioCtx.createMediaStreamSource(state.micStream);
    state.micGain = state.audioCtx.createGain();
    src.connect(state.micGain).connect(dest);
    // Deliberately NOT connected to audioCtx.destination — that would play your
    // own voice back at you.
  }

  return dest.stream.getAudioTracks();
}

/**
 * Pick a container Chrome will actually accept. H.264 is not legal in WebM, so
 * selecting it has to move the whole file to MP4 or Matroska — asking for
 * "video/webm;codecs=h264" just fails isTypeSupported and silently falls back
 * to VP8, which is how you end up with a file that isn't what the user chose.
 */
function pickMimeType(settings) {
  let candidates;
  if (settings.audioOnly) {
    candidates = ['audio/webm;codecs=opus', 'audio/webm'];
  } else if (settings.videoCodec === 'h264') {
    candidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/x-matroska;codecs=avc1,opus',
      'video/webm;codecs=vp8,opus'
    ];
  } else {
    candidates = [
      `video/webm;codecs=${settings.videoCodec},opus`,
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
  }
  const found = candidates.find((t) => MediaRecorder.isTypeSupported(t));
  if (!found) throw new Error('This Chrome build cannot record any supported format');
  return found;
}

/* -------------------------------- chunks ------------------------------- */

async function onData(event) {
  if (!event.data || event.data.size === 0) return;
  const seq = state.seq++;
  state.bytes += event.data.size;
  try {
    await putChunk(state.sessionId, seq, event.data);
  } catch (err) {
    console.error('[meet-recorder] chunk write failed', err);
    chrome.runtime.sendMessage({
      target: 'background', type: 'warn',
      text: 'Ran out of storage. Stopping and saving what we have.'
    }).catch(() => {});
    stop('storage-full').catch(() => {});
  }
}

/* ------------------------- pause / resume / mic ------------------------ */

function pause() {
  if (state.recorder?.state !== 'recording') throw new Error('Not recording');
  state.recorder.pause();
  state.pausedAt = Date.now();
  return { status: snapshot() };
}

function resume() {
  if (state.recorder?.state !== 'paused') throw new Error('Not paused');
  state.pausedTotal += Date.now() - state.pausedAt;
  state.pausedAt = 0;
  state.recorder.resume();
  return { status: snapshot() };
}

function setMicMuted(muted) {
  state.micMuted = !!muted;
  if (state.micGain && state.audioCtx) {
    // Ramp instead of a hard set — an instant gain jump produces a click.
    const now = state.audioCtx.currentTime;
    state.micGain.gain.cancelScheduledValues(now);
    state.micGain.gain.setTargetAtTime(muted ? 0 : 1, now, 0.015);
  }
  return { status: snapshot() };
}

/* --------------------------------- stop -------------------------------- */

async function stop(reason, announce = true) {
  if (!state.recorder) throw new Error('Not recording');
  if (state.stopping) return { status: snapshot() };
  state.stopping = true;
  stopTicker();

  const recorder = state.recorder;
  const sessionId = state.sessionId;
  const durationMs = elapsed();

  // Wait for the final ondataavailable before assembling.
  await new Promise((resolve) => {
    const finish = () => resolve();
    recorder.addEventListener('stop', finish, { once: true });
    try {
      if (recorder.state !== 'inactive') recorder.stop();
      else finish();
    } catch { finish(); }
    setTimeout(finish, 8000); // never hang on a wedged recorder
  });
  await new Promise((r) => setTimeout(r, 150)); // let the last chunk write land

  teardownMedia();

  const result = await assembleAndSave(sessionId, durationMs, reason);
  state.recorder = null;
  state.sessionId = null;
  state.stopping = false;

  if (announce) {
    chrome.runtime.sendMessage({ target: 'background', type: 'saved', result }).catch(() => {});
  }
  return { status: snapshot(), result };
}

function teardownMedia() {
  for (const s of [state.tabStream, state.micStream, state.mixed]) {
    s?.getTracks().forEach((t) => { try { t.stop(); } catch {} });
  }
  try { state.audioCtx?.close(); } catch {}
  state.tabStream = state.micStream = state.mixed = state.audioCtx = null;
  state.micGain = state.tabGain = null;
}

async function assembleAndSave(sessionId, durationMs, reason) {
  const session = state.meta || {};
  const mimeType = state.recorder?.mimeType || session.mimeType || 'video/webm';
  const extension = extensionFor(mimeType);

  const chunks = await getChunkBlobs(sessionId);
  if (!chunks.length) {
    await patchSession(sessionId, { status: 'empty', endedAt: Date.now(), reason });
    return { sessionId, saved: false, error: 'Nothing was captured' };
  }

  let blob = new Blob(chunks, { type: mimeType });
  blob = await fixWebmDuration(blob, durationMs);

  const filename = buildFilename(state.settings.filenameTemplate, {
    ...session, startedAt: state.startedAt, durationMs, extension
  });

  let saved = false;
  let savedTo = '';
  let error = '';

  if (state.settings.saveMode === 'folder') {
    const handle = await loadDirectoryHandle();
    if (handle && (await folderReady(handle))) {
      try {
        const name = await writeToFolder(handle, filename, blob);
        saved = true;
        savedTo = `${handle.name}/${name}`;
      } catch (err) {
        error = `Could not write to the chosen folder: ${err.message}.`;
      }
    } else {
      error = 'The chosen folder is no longer authorised.';
    }
  }

  if (!saved) {
    // chrome.downloads is unreachable from here, so mint the URL and let the
    // service worker do the download. This document stays alive throughout,
    // which is what keeps the blob URL valid.
    const url = URL.createObjectURL(blob);
    try {
      const res = await chrome.runtime.sendMessage({
        target: 'background', type: 'download', url, filename,
        subfolder: state.settings.downloadSubfolder
      });
      if (!res?.ok) throw new Error(res?.error || 'The download manager refused the file');
      saved = true;
      savedTo = `${state.settings.downloadSubfolder}/${filename}`;
      if (error) error += ' Saved to your Downloads folder instead.';
    } catch (err) {
      error = `${error} Download failed: ${err.message}`.trim();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  if (saved && state.settings.keepLibraryCopy) {
    try { await putLibraryBlob(sessionId, blob); } catch { /* best effort */ }
  }

  await patchSession(sessionId, {
    status: saved ? 'saved' : 'failed',
    endedAt: Date.now(),
    durationMs,
    bytes: blob.size,
    filename,
    savedTo,
    keptCopy: saved && state.settings.keepLibraryCopy,
    reason,
    error
  });

  if (saved && !state.settings.keepLibraryCopy) await clearChunks(sessionId);

  return { sessionId, saved, savedTo, filename, bytes: blob.size, durationMs, error };
}

/** Rebuild a file from chunks left behind by a crash. */
async function recover(sessionId, meta) {
  state.settings = meta.settings;
  state.meta = meta;
  state.startedAt = meta.startedAt || Date.now();
  const durationMs = meta.durationMs || 0;
  const result = await assembleAndSave(sessionId, durationMs, 'recovered');
  return { result };
}

/* -------------------------------- ticker ------------------------------- */

function elapsed() {
  if (!state.startedAt) return 0;
  const pausedNow = state.pausedAt ? Date.now() - state.pausedAt : 0;
  return Date.now() - state.startedAt - state.pausedTotal - pausedNow;
}

function snapshot() {
  return {
    active: !!state.recorder,
    sessionId: state.sessionId,
    paused: state.recorder?.state === 'paused',
    micMuted: state.micMuted,
    hasMic: !!state.micStream,
    elapsedMs: elapsed(),
    bytes: state.bytes
  };
}

/**
 * A heartbeat every second. It drives the badge and the in-page pill, and as a
 * side effect keeps the service worker from being torn down mid-recording.
 */
function startTicker() {
  stopTicker();
  state.tick = setInterval(() => {
    chrome.runtime.sendMessage({ target: 'background', type: 'tick', status: snapshot() })
      .catch(() => {});
    const limit = state.settings.maxDurationMin * 60_000;
    if (limit && elapsed() > limit) stop('max-duration').catch(() => {});
  }, 1000);
}

function stopTicker() {
  if (state.tick) clearInterval(state.tick);
  state.tick = null;
}
