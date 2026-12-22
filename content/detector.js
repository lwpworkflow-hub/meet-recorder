/**
 * Content script for meet.google.com.
 *
 * Two jobs: work out whether the user is actually *in* a call (not on the
 * lobby or landing page), and render the recording UI.
 *
 * All UI is built inside a closed shadow root with DOM APIs only — no innerHTML
 * anywhere, so nothing on the page can be injected through a meeting title, and
 * Meet's own stylesheet can't reshape our controls.
 */

(() => {
  'use strict';
  if (window.__meetRecorderLoaded) return;
  window.__meetRecorderLoaded = true;

  const MEETING_CODE = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?])/i;

  let inMeeting = false;
  let host = null;
  let root = null;
  let ui = {};
  let recording = false;
  let armTimer = null;
  let orphaned = false;

  /* ---------------------------- detection ------------------------------ */

  function meetingCode() {
    return (location.pathname.match(MEETING_CODE) || [])[1] || '';
  }

  /**
   * Meet's DOM is obfuscated and changes often, so no single selector is
   * trustworthy. Require the URL to look like a call *and* at least two
   * independent in-call signals.
   */
  function detectInCall() {
    if (!meetingCode()) return false;

    let signals = 0;
    const leave = document.querySelector(
      '[aria-label*="Leave call" i],[aria-label*="End call" i],[data-tooltip*="Leave call" i],[jsname="CQylAd"]'
    );
    if (leave) signals++;
    if (document.querySelector('[data-meeting-title],[data-unresolved-meeting-id]')) signals++;
    if (document.querySelectorAll('video').length > 0) signals++;
    if (document.querySelector('[aria-label*="microphone" i][role="button"],[data-is-muted]')) signals++;

    // The pre-join screen also has video and a mic button, so exclude it.
    const preJoin = document.querySelector(
      '[jsname="Qx7uuf"],[aria-label*="Ask to join" i],[aria-label*="Join now" i]'
    );
    if (preJoin) return false;

    return signals >= 2;
  }

  function meetingTitle() {
    const el = document.querySelector('[data-meeting-title]');
    const fromAttr = el?.getAttribute('data-meeting-title')?.trim();
    if (fromAttr) return fromAttr;
    const t = document.title.replace(/^Meet\s*[–—-]\s*/, '').trim();
    return t && !/^meet$/i.test(t) ? t : `Meet ${meetingCode() || ''}`.trim();
  }

  function evaluate() {
    if (orphaned) return;
    const now = detectInCall();
    if (now === inMeeting) return;
    inMeeting = now;
    send(now ? 'meetingJoined' : 'meetingLeft', { title: meetingTitle(), meetingCode: meetingCode() });
    if (!now) teardown();
  }

  // MutationObserver alone misses SPA route changes that don't touch the
  // subtree we watch; the interval is the cheap safety net.
  const observer = new MutationObserver(debounce(evaluate, 400));
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(evaluate, 2500);
  window.addEventListener('pagehide', () => { if (inMeeting) send('meetingLeft', {}); });
  evaluate();

  function debounce(fn, ms) {
    let t;
    return () => { clearTimeout(t); t = setTimeout(fn, ms); };
  }

  /**
   * After the extension is reloaded or updated, this script keeps running on
   * the page but chrome.runtime is dead. sendMessage then throws synchronously
   * ("Extension context invalidated"), which .catch() cannot catch — so the
   * observer would throw on every DOM change for the rest of the call.
   */
  function alive() {
    if (orphaned) return false;
    try {
      if (chrome.runtime?.id) return true;
    } catch { /* falls through */ }
    orphaned = true;
    observer.disconnect();
    teardown();
    return false;
  }

  function send(type, payload) {
    if (!alive()) return;
    try {
      chrome.runtime.sendMessage({ target: 'background', type, ...payload }).catch(() => {});
    } catch {
      orphaned = true;
      observer.disconnect();
      teardown();
    }
  }

  /* ------------------------------- shell -------------------------------- */

  function ensureHost() {
    if (host?.isConnected) return root;
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;';
    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.append(style);
    document.documentElement.append(host);
    return root;
  }

  function teardown() {
    clearInterval(armTimer);
    host?.remove();
    host = null; root = null; ui = {}; recording = false;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /* ------------------------------ arm chip ------------------------------ */

  function showArm(countdownSec, title) {
    const r = ensureHost();
    r.querySelector('.arm')?.remove();

    const card = el('div', 'arm');
    card.append(el('div', 'dot'));
    const body = el('div', 'body');
    body.append(el('div', 'head', 'Record this meeting?'));
    const sub = el('div', 'sub');
    sub.textContent = title ? `“${title}” · saved to your computer only` : 'Saved to your computer only';
    body.append(sub);
    card.append(body);

    const actions = el('div', 'actions');
    const yes = el('button', 'primary', countdownSec ? `Record (${countdownSec})` : 'Record');
    const no = el('button', 'ghost', 'Not now');
    actions.append(no, yes);
    card.append(actions);
    r.append(card);

    let left = countdownSec;
    clearInterval(armTimer);
    if (left > 0) {
      armTimer = setInterval(() => {
        left -= 1;
        yes.textContent = left > 0 ? `Record (${left})` : 'Record';
        if (left <= 0) { clearInterval(armTimer); yes.focus(); }
      }, 1000);
    }

    // The click is the user gesture Chrome requires before tabCapture will
    // release a stream. Nothing starts without it.
    yes.addEventListener('click', () => {
      clearInterval(armTimer);
      card.remove();
      send('armConfirmed', {});
    });
    no.addEventListener('click', () => { clearInterval(armTimer); card.remove(); });
    setTimeout(() => { if (card.isConnected) card.remove(); }, 60_000);
  }

  /* ------------------------------ REC pill ------------------------------ */

  function showPill() {
    const r = ensureHost();
    r.querySelector('.pill')?.remove();
    recording = true;

    const pill = el('div', 'pill');
    const light = el('span', 'light');
    const clock = el('span', 'clock', '0:00');
    const pause = el('button', 'icon', 'Pause');
    const mic = el('button', 'icon', 'Mute mic');
    const stop = el('button', 'icon stop', 'Stop');

    pill.append(light, clock, pause, mic, stop);
    r.append(pill);
    ui = { pill, light, clock, pause, mic };

    let paused = false;
    let micMuted = false;
    pause.addEventListener('click', async () => {
      const res = await chrome.runtime.sendMessage({ target: 'background', type: paused ? 'resume' : 'pause' }).catch(() => null);
      if (res?.ok) { paused = !paused; pause.textContent = paused ? 'Resume' : 'Pause'; pill.classList.toggle('paused', paused); }
    });
    mic.addEventListener('click', async () => {
      const res = await chrome.runtime.sendMessage({ target: 'background', type: 'setMicMuted', muted: !micMuted }).catch(() => null);
      if (res?.ok) { micMuted = !micMuted; mic.textContent = micMuted ? 'Unmute mic' : 'Mute mic'; }
    });
    stop.addEventListener('click', () => {
      chrome.runtime.sendMessage({ target: 'background', type: 'stop', reason: 'user' }).catch(() => {});
    });
  }

  function showConsent() {
    const r = ensureHost();
    const bar = el('div', 'consent');
    bar.append(el('span', null, 'Recording has started. Tell the other participants — in many places their consent is required by law.'));
    const ok = el('button', 'ghost small', 'Got it');
    ok.addEventListener('click', () => bar.remove());
    bar.append(ok);
    r.append(bar);
    setTimeout(() => bar.remove(), 15_000);
  }

  /* ----------------------------- messaging ------------------------------ */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || msg?.target !== 'content') return false;
    switch (msg.type) {
      case 'getMeta':
        sendResponse({ title: meetingTitle(), meetingCode: meetingCode() });
        return true;
      case 'arm':
        showArm(Number(msg.countdownSec) || 0, meetingTitle());
        break;
      case 'needsGesture':
        showArm(0, meetingTitle());
        break;
      case 'recordingStarted':
        recording = true;
        if (msg.showIndicator !== false) showPill();
        if (msg.showConsent !== false) showConsent();
        break;
      case 'tick':
        if (ui.clock && msg.status) {
          ui.clock.textContent = clockText(msg.status.elapsedMs);
          ui.pill?.classList.toggle('paused', !!msg.status.paused);
        }
        break;
      case 'recordingStopped':
        recording = false;
        ui.pill?.remove();
        ui = {};
        break;
    }
    sendResponse({ ok: true });
    return true;
  });

  function clockText(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
             : `${m}:${String(s).padStart(2, '0')}`;
  }

  /* -------------------------------- css --------------------------------- */

  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: "Google Sans", Roboto, system-ui, sans-serif; }

  .pill, .arm, .consent {
    position: fixed; color: #f2f0ec;
    background: #17181b; border: 1px solid #2f3237;
    box-shadow: 0 8px 28px rgba(0,0,0,.45);
  }

  .pill {
    top: 16px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 10px;
    padding: 7px 10px 7px 13px; border-radius: 999px;
    font-size: 13px; line-height: 1;
  }
  .light {
    width: 9px; height: 9px; border-radius: 50%;
    background: #e0364f; box-shadow: 0 0 0 0 rgba(224,54,79,.7);
    animation: beat 1.6s ease-out infinite;
  }
  .pill.paused .light { background: #c79a3f; animation: none; }
  @keyframes beat {
    0%   { box-shadow: 0 0 0 0 rgba(224,54,79,.55); }
    70%  { box-shadow: 0 0 0 8px rgba(224,54,79,0); }
    100% { box-shadow: 0 0 0 0 rgba(224,54,79,0); }
  }
  @media (prefers-reduced-motion: reduce) { .light { animation: none; } }

  .clock {
    font-family: "Roboto Mono", ui-monospace, SFMono-Regular, monospace;
    font-variant-numeric: tabular-nums; font-size: 14px;
    letter-spacing: .02em; min-width: 46px;
  }

  button {
    font: inherit; font-size: 12px; cursor: pointer;
    border-radius: 999px; padding: 6px 11px;
    border: 1px solid #3a3e45; background: #22242a; color: #e7e4df;
  }
  button:hover { background: #2b2e35; }
  button:focus-visible { outline: 2px solid #7fb3ff; outline-offset: 2px; }
  .icon.stop { background: #e0364f; border-color: #e0364f; color: #fff; }
  .icon.stop:hover { background: #c72d44; }

  .arm {
    top: 84px; left: 50%; transform: translateX(-50%);
    display: grid; grid-template-columns: auto 1fr; gap: 12px 12px;
    align-items: start; padding: 16px 18px; border-radius: 14px;
    width: min(420px, calc(100vw - 32px));
  }
  .arm .dot {
    width: 10px; height: 10px; border-radius: 50%;
    background: #e0364f; margin-top: 5px;
  }
  .arm .head { font-size: 15px; font-weight: 500; }
  .arm .sub { font-size: 12.5px; color: #a5a29c; margin-top: 3px; line-height: 1.45; }
  .arm .actions { grid-column: 2; display: flex; gap: 8px; justify-content: flex-end; }
  .primary { background: #e0364f; border-color: #e0364f; color: #fff; padding: 7px 16px; }
  .primary:hover { background: #c72d44; }
  .ghost { background: transparent; }

  .consent {
    bottom: 96px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 14px;
    padding: 11px 12px 11px 16px; border-radius: 12px;
    font-size: 12.5px; max-width: min(560px, calc(100vw - 32px)); line-height: 1.5;
  }
  .small { padding: 5px 10px; flex: none; }
  `;
})();
