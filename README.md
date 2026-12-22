<p align="center">
  <img src="docs/images/banner.png" alt="Meet Recorder: record Google Meet calls straight to your own computer. Everyone else and your microphone go into one file on your disk" width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-116_or_newer-E0364F?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Chrome 116 or newer">
  <img src="https://img.shields.io/badge/Manifest-V3-23262C?style=for-the-badge" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Uploads-None-6FAE7B?style=for-the-badge" alt="No uploads">
  <img src="https://img.shields.io/badge/Account-Not_needed-23262C?style=for-the-badge" alt="No account needed">
</p>

<p align="center">
  A Chrome extension that records a Google Meet call, with everyone's audio and your own microphone, into a single file on your own disk.
</p>

<p align="center">
  <a href="#-install"><b>Install</b></a> &nbsp;•&nbsp;
  <a href="#-how-it-works"><b>How it works</b></a> &nbsp;•&nbsp;
  <a href="#-features"><b>Features</b></a> &nbsp;•&nbsp;
  <a href="#-privacy"><b>Privacy</b></a>
</p>

## 👀 Preview

<p align="center">
  <img src="docs/images/recording.png" alt="A sample meeting being recorded, with a pill at the top showing the elapsed time and Pause, Mute mic and Stop buttons, and a reminder to tell the other participants" width="100%">
  <br>
  <sub>The extension's controls on a sample meeting page with made-up people.</sub>
</p>

## 🚀 Install

| Step | What to do |
| :---: | --- |
| 1️⃣ | On this page, click **Code**, then **Download ZIP**, and unzip it somewhere permanent. Chrome runs the extension from that folder, so don't use a temp folder |
| 2️⃣ | Open `chrome://extensions` in Chrome |
| 3️⃣ | Turn on **Developer mode** (top right) |
| 4️⃣ | Click **Load unpacked** and select the unzipped folder that contains `manifest.json` |

The settings page then opens by itself. Do these two things on it:

<table>
  <tr>
    <td width="50%" valign="top"><h3>🎙️ Allow the microphone</h3>Without this you get everyone except yourself. Your own voice never comes back through the meeting tab, so it has to be recorded separately.</td>
    <td width="50%" valign="top"><h3>📁 Choose a folder</h3>Pick your Desktop, for example, and files land there directly. If you skip this, they go to <code>Downloads/Google Meet Recordings/</code>.</td>
  </tr>
</table>

## 🎬 How it works

```mermaid
flowchart LR
    A[Join a Meet call] --> B[Click Record]
    B --> C{Choose what<br>to share}
    C --> D[Chrome tab]
    C --> E[Window]
    C --> F[Entire screen]
    D & E & F --> G[Recording<br>pause or mute any time]
    G --> H[Stop, or leave the call]
    H --> I[(File saved to<br>your folder)]
```

<p align="center">
  <img src="docs/images/confirm.png" alt="A card in the sample meeting asking: Record this meeting? with Not now and Record buttons" width="80%">
  <br>
  <sub>This card appears when you join. Nothing is recorded until you click <b>Record</b>.</sub>
</p>

### 🔊 Which option records sound?

| You pick | Other participants | Your mic |
| --- | --- | :---: |
| **Chrome tab** (the Meet tab) | ✅ Keep **Also share tab audio** ticked | ✅ |
| **Entire screen** | ⚠️ Only with system audio, on Windows and ChromeOS | ✅ |
| **Window** | ❌ Never | ✅ |

> [!TIP]
> For most calls, pick the Meet tab under **Chrome tab**. To skip the choice every time, go to **Settings → What to record → Always the Google Meet tab**.

> [!NOTE]
> A small Meet Recorder window opens and minimises itself while recording. Keep it open. If it closes, the recording stops there, and you can rebuild the part already captured from the popup.

## ✨ Features

<table>
  <tr>
    <td width="33%" valign="top"><h3>🎧 One mixed track</h3>Other people and your mic together, with echo cancellation</td>
    <td width="33%" valign="top"><h3>⏸️ Pause and mute</h3>Mute your mic in the recording without muting the call</td>
    <td width="33%" valign="top"><h3>🛟 Crash recovery</h3>Writes to disk as it goes, and rebuilds interrupted recordings</td>
  </tr>
  <tr>
    <td valign="top"><h3>🎞️ Your quality</h3>480p, 720p, 1080p or source, in VP9, VP8 or H.264</td>
    <td valign="top"><h3>🪶 Audio only</h3>Files roughly twenty times smaller</td>
    <td valign="top"><h3>🚪 Stops by itself</h3>Saves when you leave the call, close the tab or reach the time limit</td>
  </tr>
</table>

### 🎛️ Popup and settings

<table>
  <tr>
    <td width="42%" valign="top"><img src="docs/images/popup.png" alt="Popup showing a recording in progress at 0:24:18, with stop, pause and mute buttons and a list of recent recordings" width="100%"></td>
    <td width="58%" valign="top"><img src="docs/images/settings.png" alt="Audio and video settings, including what to record, microphone, video size, frames per second, codec and audio bitrate" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><sub>Controls and recent recordings (sample data)</sub></td>
    <td align="center"><sub>Audio and video settings</sub></td>
  </tr>
</table>

File names follow a template you can edit, using `{date}` `{time}` `{title}` `{code}` `{duration}`.

### ⌨️ Keyboard shortcuts

| Shortcut | Action |
| :---: | --- |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>R</kbd> | Start or stop |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd> | Pause or resume |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Mute your mic in the recording |

You can change these at `chrome://extensions/shortcuts`.

## ⚖️ Before you record anyone

> [!IMPORTANT]
> Recording people without telling them is a criminal offence in many places. Several US states, and most of Europe under GDPR, require **every participant** to agree. Workplace rules may add more.
>
> Say at the start of the call that you are recording. If someone objects, stop. The recording pill and the reminder are there for this, so leave them on.

## 🔒 Privacy

Recordings and settings stay on your computer. There is no server and no account, and nothing is synced to your Google account.

| Permission | Why it is needed |
| --- | --- |
| `tabCapture`, `desktopCapture` | Records the tab, window or screen you choose |
| `offscreen` | Keeps the recording running in the background |
| `storage` | Saves your settings and the recording state |
| `downloads` | Saves files when no folder is chosen |
| `notifications` | Tells you when a file is saved |
| `tabs` | Finds the Meet tab and notices when it closes |
| `meet.google.com` | Detects calls and shows the controls |

[SECURITY.md](SECURITY.md) has the full threat model and the list of bugs fixed during the build.

## 🧰 For developers

<details>
<summary><b>🖱️ Why recording needs a click</b></summary>
<br>

Chrome doesn't give an extension a tab's audio and video until the user has invoked the extension on that tab. The rule is there to stop silent recording, and extension code can't bypass it. So the extension detects the call and offers to record.

With **Always the Google Meet tab** selected, it tries to start without a click first. That works on managed computers with this enterprise policy:

```json
{ "TabCaptureAllowedByOrigins": ["chrome-extension://<your-extension-id>/"] }
```

</details>

<details>
<summary><b>🧪 Tests</b></summary>
<br>

```
node test/duration.test.mjs
```

Covers the code that writes the real duration into each file, so players can seek. It checks unknown and known segment sizes, existing duration elements, non-default timecode scales, multi-megabyte payloads and malformed input.

</details>

<details>
<summary><b>📁 Project files</b></summary>

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension configuration (Manifest V3) |
| `background/service-worker.js` | Coordinates recording, tabs and crash recovery |
| `capture/` | Window where you choose what to record |
| `offscreen/offscreen.js` | Capture, mixing, writing and assembling the file |
| `content/detector.js` | Detects calls and draws the controls in the meeting |
| `popup/` | Recording controls and recent recordings |
| `options/` | Setup and settings |
| `lib/settings.js` | Default settings and validation |
| `lib/db.js` | Stores recording chunks and session records |
| `lib/files.js` | File names, save folder and downloads |
| `lib/webm-duration.js` | Writes the duration into the file |
| `test/duration.test.mjs` | Tests |
| `docs/images/` | Pictures used in this README |

</details>

<p align="center">
  <br>
  Made by <a href="https://github.com/lwpworkflow-hub"><b>Learn With Prasad Academy</b></a>
  <br>
  <sub>Not affiliated with or endorsed by Google.</sub>
</p>
