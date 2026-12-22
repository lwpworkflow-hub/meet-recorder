# Security notes, threat model, and the bug log

## What the extension can reach

| Permission | Why | What it does not allow |
|---|---|---|
| `tabCapture` | audio and video of one tab | requires a user gesture per tab; no other tab is reachable |
| `offscreen` | a DOM context that outlives the service worker | not a visible page, no page access |
| `storage` | settings and live recording state | local only, never synced |
| `downloads` | fallback save path | `conflictAction: uniquify`, path sanitised, no `saveAs` prompt bypass |
| `notifications` | tells you a file was written | — |
| `tabs` | find the Meet tab, react to close and navigation | not `<all_urls>` |
| `host_permissions: meet.google.com` | the content script | nothing else on the web |

There is **no network permission**. The manifest CSP sets `connect-src 'self'`,
and no host permission for any remote origin exists, so captured media cannot
leave the machine even if the extension were compromised. Nothing is synced to
your Google account.

## Threats considered

**A hostile or compromised page script on meet.google.com.** A content script
shares the page's process, so a compromise there is the realistic attack. The
background listener checks `sender.id` and then restricts content-script senders
to an allowlist — `meetingJoined`, `meetingLeft`, `armConfirmed`, `stop`,
`pause`, `resume`, `setMicMuted`, `getState`. A page cannot reach `download`,
`start` against an arbitrary tab, `saveSettings`, or any of the session APIs.

**Injection through meeting metadata.** Meeting titles come from the page and
end up in the UI and in filenames. All in-page UI is built with `createElement`
and `textContent` inside a **closed** shadow root — there is no `innerHTML`
anywhere in the extension. The closed root also means page scripts cannot reach
into the controls to fake a stop or hide the recording indicator.

**Path traversal through filenames.** `sanitizeFilename` strips control
characters, path separators, Windows-illegal characters, zero-width and bidi
override characters (which can visually disguise an extension), leading and
trailing dots, and Windows reserved device names, then caps the length.
Sanitising runs twice: once when the name is built, and again inside
`downloadFromUrl` — the last point before a path reaches the filesystem — so a
bug or a compromise upstream still cannot escape the target folder. The
extension part is separately whitelisted to alphanumerics.

**Blob URL smuggling.** The offscreen document hands the worker a `blob:` URL to
download. The worker refuses anything that is not `blob:chrome-extension://`,
and refuses it outright if the sender has a `tab` (i.e. is a content script).

**Extension-page CSP.** `script-src 'self'`, `object-src 'none'`,
`base-uri 'none'`, `form-action 'none'`. No remote code, no CDN, no eval, no
bundler. Every dependency is first-party.

**Covert recording.** Treated as a threat to third parties rather than to the
user. Chrome's gesture requirement is respected rather than worked around; the
recording pill and consent reminder are on by default; turning the pill off is
labelled as hiding the recording from yourself, not from anyone else.

## Bugs found and fixed during the build

1. **`chrome.downloads` is unreachable from an offscreen document.** Offscreen
   documents get `chrome.runtime` and little else. The original save path called
   the downloads API directly and would have failed on every recording.
   Restructured: offscreen mints the blob URL, the worker performs the download,
   and the offscreen document stays open until it completes — closing it earlier
   revokes the URL and truncates the file mid-write.

2. **Message race on every stop.** The offscreen document announced `saved`; the
   worker responded by closing the document, which killed the reply port for the
   `stop` call still in flight, so every user-initiated stop threw. Self-initiated
   stops (tab closed, stream ended, storage full, time limit) announce; worker-
   initiated ones return the result directly. `onSaved` is now the single teardown
   point, with session-ID dedupe.

3. **`blob.arrayBuffer()` on a multi-gigabyte file.** The duration patcher loaded
   the entire recording into memory. Now reads only the first 256 KB; the tail is
   a `Blob` slice passed by reference and never enters the heap.

4. **Segment size off by the width of the Info size field.** Inserting a Duration
   grows Info's size field from one byte to eight, and those bytes sit inside
   Segment too. The first version counted only the 11-byte Duration element, so
   files with a declared Segment size ended with a truncated final cluster. Caught
   by `test/duration.test.mjs`.

5. **`±Infinity` as an IndexedDB key bound.** Worked on some builds, throws on
   others. Replaced with the prefix range `[id] … [id, []]`.

6. **Orphaned content script after an extension reload.** `chrome.runtime`
   becomes invalid but the script keeps running; `sendMessage` then throws
   *synchronously*, which `.catch()` cannot catch, so the MutationObserver threw
   on every DOM change for the rest of the call. Now guarded, and the script
   disconnects and tears down its UI when it detects it is orphaned.

7. **Temporal dead zone on first evaluation.** The orphan flag was declared below
   the initial `evaluate()` call. Hoisted.

8. **H.264 requested inside a WebM container.** `video/webm;codecs=h264` always
   fails `isTypeSupported`, so the codec setting silently fell through to VP8 and
   produced a file that was not what the user chose. H.264 now selects MP4 or
   Matroska, and the file extension follows the container that was actually used.

9. **Tab audio disappearing for the user.** `tabCapture` takes the tab's audio
   away from the speakers. Without routing the source back to
   `audioContext.destination`, you cannot hear the meeting you are recording.

10. **Mic echo.** The mic picks up remote audio from the speakers, doubling every
    voice. `echoCancellation`, `noiseSuppression` and `autoGainControl` are on,
    and the mic is deliberately *not* routed to the local output.

11. **Click on mic mute.** Setting gain to 0 instantly produces an audible click.
    Replaced with `setTargetAtTime`.

12. **Unbounded memory from accumulated chunks.** Chunks stream to IndexedDB as
    they arrive rather than accumulating in an array, which also means a crash
    costs one chunk instead of the whole meeting.

13. **Stuck `REC` badge.** A self-initiated stop left the live state untouched.
    All stop paths now converge on `onSaved`.

14. **Interrupted sessions left as `recording` forever.** On worker startup, any
    session still marked recording is probed against the offscreen document, then
    marked `interrupted` and offered for rebuild in the popup.

15. **Concurrent `createDocument` calls.** Two near-simultaneous starts both
    called `chrome.offscreen.createDocument`, and the second throws. Serialised
    behind a single promise.

16. **Settings accepted without bounds.** Every numeric setting is clamped in
    `coerce()`, and it is impossible to end up with both tab audio and mic
    disabled, which would have recorded silence.

## Known limitations

- **Silent auto-start is not possible** on stock Chrome. See the README. This is
  a platform rule, not a defect in this code.
- **Writing to the Desktop requires the folder picker.** `chrome.downloads`
  cannot leave the Downloads directory.
- **Meet's DOM is obfuscated and changes.** Detection requires the URL to look
  like a call plus at least two independent in-call signals, and excludes the
  pre-join screen, but selectors will eventually need maintenance. Failure mode
  is a missed prompt, not a wrong recording.
- **Speaker-separated tracks are not produced.** Meet mixes remote participants
  before the audio reaches the tab, so one remote track is all that exists.
- **VP9 encoding is CPU-heavy** on long 1080p calls. Drop to 720p or 15 fps, or
  use audio-only, on a laptop.
