// blocked/blocked.js
// Rendered whenever background.js redirects a blocked navigation here.
// Reads ?url=&domain=&reason= from the query string, asks background.js
// for the live blocking config (so edits made in the dashboard take effect
// without reloading this page's bundle), then runs whichever unlock

import { applyAccentTheme } from '../shared/accentTheme.js';
import { getCompanionEmoji } from '../shared/companion.js';
applyAccentTheme();
// challenge is configured before allowing a "Return to site" navigation.

const params = new URLSearchParams(location.search);
const originalUrl = params.get('url') || '';
const domain = params.get('domain') || '';
const reason = params.get('reason') || '';

const REASON_LABELS = {
  'blocked-site': 'This site is on your block list.',
  'blocked-category': 'This site falls under a blocked category.',
  'not-on-allowlist': 'Only allow-listed sites are reachable right now.',
  'study-mode': 'Study Mode is on \u2014 this site is blocked while you focus.',
  'mission-focus': 'A mission is in progress \u2014 this site is auto-blocked until it ends.'
};

const card = document.getElementById('blocked-card');

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'on') for (const [evt, fn] of Object.entries(v)) node.addEventListener(evt, fn);
    else node.setAttribute(k, v);
  }
  for (const c of Array.isArray(children) ? children : [children]) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function getConfig() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'BLOCKING_GET_CONFIG' }, (resp) => resolve(resp?.blocking || null));
  });
}

function requestUnlock() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'BLOCKING_REQUEST_UNLOCK', domain }, (resp) => resolve(resp || { ok: false }));
  });
}

function returnToSafety() {
  location.href = 'https://www.google.com';
}

async function onUnlocked(minutes) {
  const note = el('div', { class: 'challenge-error', style: 'color: var(--cat-productive)' }, [`Unlocked for ${minutes} min. Redirecting…`]);
  card.appendChild(note);
  setTimeout(() => { location.href = originalUrl; }, 700);
}

// ---------------------------------------------------------------------------
// Challenge builders — each returns a DOM node + wires up its own submit flow
// ---------------------------------------------------------------------------

function buildPasswordChallenge(challenge) {
  const input = el('input', { class: 'challenge-input', type: 'password', placeholder: 'Enter your unlock password' });
  const error = el('div', { class: 'challenge-error' }, ['']);
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'button' }, ['Unlock']);

  submitBtn.addEventListener('click', async () => {
    if (!challenge.password) {
      error.textContent = 'No password is set — ask whoever configured this to add one in Settings.';
      return;
    }
    if (input.value !== challenge.password) {
      error.textContent = 'Wrong password.';
      input.value = '';
      return;
    }
    submitBtn.disabled = true;
    const resp = await requestUnlock();
    if (resp.ok) onUnlocked(resp.unlockedForMinutes);
    else error.textContent = resp.error || 'Could not unlock.';
  });

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitBtn.click(); });

  return el('div', {}, [
    el('div', { class: 'challenge-label' }, ['🔒 Password required']),
    input, error, submitBtn
  ]);
}

function buildTypingChallenge(challenge) {
  const phrase = challenge.typingPhrase || 'I choose productivity.';
  const target = Math.max(1, challenge.typingCount || 20);
  let completed = 0;

  const prompt = el('div', { class: 'challenge-prompt' }, [`"${phrase}"`]);
  const progress = el('div', { class: 'challenge-progress' }, [`0 / ${target} typed`]);
  const input = el('input', { class: 'challenge-input', type: 'text', placeholder: 'Type the phrase above, then press Enter' });
  const error = el('div', { class: 'challenge-error' }, ['']);
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'button', disabled: 'disabled' }, [`Unlock (0/${target})`]);

  function checkLine() {
    if (input.value.trim() === phrase.trim()) {
      completed += 1;
      progress.textContent = `${completed} / ${target} typed`;
      submitBtn.textContent = `Unlock (${completed}/${target})`;
      input.value = '';
      error.textContent = '';
      if (completed >= target) submitBtn.removeAttribute('disabled');
    } else if (input.value.length >= phrase.length + 5) {
      error.textContent = "Doesn't match — check for typos.";
    }
  }

  input.addEventListener('input', checkLine);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); checkLine(); } });

  submitBtn.addEventListener('click', async () => {
    if (completed < target) return;
    submitBtn.disabled = true;
    const resp = await requestUnlock();
    if (resp.ok) onUnlocked(resp.unlockedForMinutes);
    else error.textContent = resp.error || 'Could not unlock.';
  });

  return el('div', {}, [
    el('div', { class: 'challenge-label' }, [`⌨️ Type the phrase ${target} times to unlock`]),
    prompt, progress, input, error, submitBtn
  ]);
}

function buildMathChallenge() {
  const a = 10 + Math.floor(Math.random() * 40);
  const b = 10 + Math.floor(Math.random() * 40);
  const op = Math.random() > 0.5 ? '+' : '-';
  const answer = op === '+' ? a + b : a - b;

  const prompt = el('div', { class: 'challenge-prompt' }, [`${a} ${op} ${b} = ?`]);
  const input = el('input', { class: 'challenge-input', type: 'number', placeholder: 'Your answer' });
  const error = el('div', { class: 'challenge-error' }, ['']);
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'button' }, ['Unlock']);

  submitBtn.addEventListener('click', async () => {
    if (Number(input.value) !== answer) {
      error.textContent = 'Not quite — try again.';
      input.value = '';
      input.focus();
      return;
    }
    submitBtn.disabled = true;
    const resp = await requestUnlock();
    if (resp.ok) onUnlocked(resp.unlockedForMinutes);
    else error.textContent = resp.error || 'Could not unlock.';
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitBtn.click(); });

  return el('div', {}, [
    el('div', { class: 'challenge-label' }, ['🧮 Solve to unlock']),
    prompt, input, error, submitBtn
  ]);
}

function randomCaptchaText() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function buildCaptchaChallenge() {
  let code = randomCaptchaText();
  const prompt = el('div', { class: 'challenge-prompt', style: 'letter-spacing:6px; font-size:20px; text-decoration:line-through wavy; transform: skew(-3deg);' }, [code]);
  const refreshBtn = el('button', { class: 'btn btn-ghost', type: 'button', style: 'margin-bottom:10px;' }, ['↻ New code']);
  const input = el('input', { class: 'challenge-input', type: 'text', placeholder: 'Type the code above' });
  const error = el('div', { class: 'challenge-error' }, ['']);
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'button' }, ['Unlock']);

  refreshBtn.addEventListener('click', () => { code = randomCaptchaText(); prompt.textContent = code; input.value = ''; });

  submitBtn.addEventListener('click', async () => {
    if (input.value.trim().toUpperCase() !== code) {
      error.textContent = 'Code did not match.';
      code = randomCaptchaText();
      prompt.textContent = code;
      input.value = '';
      return;
    }
    submitBtn.disabled = true;
    const resp = await requestUnlock();
    if (resp.ok) onUnlocked(resp.unlockedForMinutes);
    else error.textContent = resp.error || 'Could not unlock.';
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitBtn.click(); });

  return el('div', {}, [
    el('div', { class: 'challenge-label' }, ['🔤 Prove you\u2019re here on purpose']),
    prompt, refreshBtn, input, error, submitBtn
  ]);
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

async function render() {
  const blocking = await getConfig();
  const challenge = blocking?.challenge || { type: 'none' };
  const strict = !!blocking?.strictMode;

  const settings = await new Promise((resolve) => {
    chrome.storage.local.get('settings', (res) => resolve(res.settings || {}));
  });
  const companionEmoji = getCompanionEmoji(settings.companionCharacter || 'cat');

  card.appendChild(el('div', { class: 'blocked-companion', style: 'font-size: 52px; margin-bottom: 8px; filter: drop-shadow(0 4px 12px rgba(226, 78, 134, 0.4)); animation: pulse-glow 2.4s ease-in-out infinite;' }, [companionEmoji]));
  card.appendChild(el('div', { class: 'blocked-title' }, ['Site Blocked']));
  card.appendChild(el('div', { class: 'blocked-domain' }, [domain || 'unknown site']));
  card.appendChild(el('div', { class: 'blocked-reason' }, [REASON_LABELS[reason] || 'This site is currently blocked by StudyVerse.']));

  const actions = el('div', { class: 'blocked-actions' }, [
    el('button', { class: 'btn', type: 'button', on: { click: returnToSafety } }, ['← Back to safety'])
  ]);
  card.appendChild(actions);

  if (strict) {
    card.appendChild(el('div', { class: 'strict-note' }, ['🔐 Strict mode is on. This site unlocks only when your schedule window ends — no override available.']));
    return;
  }

  const panel = el('div', { class: 'challenge-panel' });
  if (challenge.type === 'password') panel.appendChild(buildPasswordChallenge(challenge));
  else if (challenge.type === 'typing') panel.appendChild(buildTypingChallenge(challenge));
  else if (challenge.type === 'math') panel.appendChild(buildMathChallenge());
  else if (challenge.type === 'captcha') panel.appendChild(buildCaptchaChallenge());
  else {
    // No challenge configured — one-click temporary unlock.
    const submitBtn = el('button', { class: 'btn btn-primary', type: 'button' }, [`Unlock for ${challenge.overrideMinutes || 5} min`]);
    submitBtn.addEventListener('click', async () => {
      submitBtn.disabled = true;
      const resp = await requestUnlock();
      if (resp.ok) onUnlocked(resp.unlockedForMinutes);
    });
    panel.appendChild(submitBtn);
  }
  card.appendChild(panel);
}

render();
