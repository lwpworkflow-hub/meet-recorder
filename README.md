# Meet Recorder

Records a Google Meet call — the meeting tab's video, everyone else's audio, and
your own microphone — into a single file on your own disk. No account, no
server, no network permission of any kind.

## Install

1. Download and unzip the folder somewhere permanent. Chrome loads unpacked
   extensions from where they sit, so don't unzip into a temp folder.
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `meet-recorder` folder.
5. The settings page opens automatically. Do the two setup steps on it.

Chrome 116 or newer is required.

## The two setup steps

**Allow the microphone.** Without this you get everyone except yourself — your
own voice never travels back through the meeting tab, so it has to come from the
mic separately. The prompt only appears on the settings page; once granted, the
recorder inherits it silently.

**Choose a folder.** Pick your Desktop here and files land there directly. This
uses the File System Access API, and it is the only route available: Chrome's
download API cannot write outside the Downloads folder, by design. If you skip
this, recordings go to `Downloads/Google Meet Recordings/`.

## Using it

Join a call. A confirm card appears: **Record this meeting?** Click it and
recording starts. A pill at the top of the meeting shows the elapsed time with
pause, mic-mute and stop controls. Leaving the call saves the file.

Keyboard shortcuts (rebindable at `chrome://extensions/shortcuts`):

| | |
|---|---|
| `Alt+Shift+R` | start / stop |
| `Alt+Shift+P` | pause / resume |
| `Alt+Shift+M` | mute your mic in the recording |

## Why there's a click

Chrome will not hand a tab's audio and video to an extension unless the user has
invoked that extension on that tab. The rule exists specifically to stop
extensions from recording people silently, and it cannot be bypassed from
extension code — so "automatic" here means the extension detects the call and
offers, rather than starting behind your back.

The extension does try a silent start first. Under an enterprise
`TabCaptureAllowedByOrigins` policy that succeeds, and no click is needed. For
a managed fleet, set:

```json
{ "TabCaptureAllowedByOrigins": ["chrome-extension://<your-extension-id>/"] }
```

## Features

- Detects joining and leaving a call, and stops on tab close or navigation away
- Mixes remote audio and your mic into one track, with echo cancellation
- Keeps the tab audible while capturing it
- Pause and resume; mute your mic without muting the call
- Audio-only mode, roughly twenty times smaller
- 480p / 720p / 1080p / source, adjustable frame rate, VP9 / VP8 / H.264
- Writes to disk continuously, so a crash costs one chunk rather than the meeting
- Rebuilds interrupted recordings from the popup
- Real duration written into the file, so players can seek
- Filename templates: `{date} {time} {title} {code} {duration}`
- Hard duration limit, low-storage detection, retention-based cleanup
- Visible recording pill and a consent reminder

## Before you record anyone

Recording a conversation without telling the other people in it is a criminal
offence in many places. Several US states and most of Europe under GDPR require
every participant to agree, not just the person recording. Workplace policies
often add more on top.

Say at the start of the call that you are recording. If someone objects, stop.
The visible pill and the reminder banner exist for this reason — leave them on.

## Tests

```
node test/duration.test.mjs
```

Covers the EBML duration patcher against synthetic MediaRecorder-shaped files:
unknown and known Segment sizes, pre-existing Duration elements, non-default
timecode scales, multi-megabyte cluster payloads, and malformed input.

## Layout

```
manifest.json
background/service-worker.js   orchestration, tab lifecycle, crash recovery
offscreen/offscreen.js         capture, mixing, chunked writes, assembly
content/detector.js            call detection and in-page UI
popup/                         transport controls, recent recordings
options/                       setup and preferences
lib/settings.js                defaults, coercion, validation
lib/db.js                      IndexedDB chunk store and session records
lib/files.js                   naming, folder handle, download relay
lib/webm-duration.js           EBML header patcher
test/duration.test.mjs
```

See `SECURITY.md` for the threat model and the full list of bugs found and
fixed during the build.

## Choosing what to record (v1.1)

When a recording starts, Chrome's own picker opens with three tabs:
**Chrome tab**, **Window** and **Entire screen**. Pick one and recording begins;
cancel and nothing is recorded.

- To hear the other participants, pick the Meet tab under *Chrome tab* and keep
  "Also share tab audio" ticked. *Entire screen* can include system audio on
  Windows and ChromeOS. *Window* never carries audio — only your mic is recorded.
- A small "Meet Recorder" window hosts the recording and minimises itself.
  Keep it open; closing it cuts the recording off (the part already captured can
  be rebuilt from the popup).
- Stop with Chrome's "Stop sharing" bar, the pill in Meet, the popup or Alt+Shift+R.
- Prefer the old behaviour? Settings → *What to record* → "Always the Google Meet tab".

The update adds the `desktopCapture` permission, so Chrome will ask you to
re-enable the extension once after reloading it.
