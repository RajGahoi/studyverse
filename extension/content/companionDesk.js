// content/companionDesk.js
// A 2D illustrated "desk companion" — alternative to the 3D rig in
// content/companionPet.js, selected via settings.companionStyle ('desk',
// the default, vs '3d' for the classic renderer). Built to match a
// reference clip: a character sitting at a small desk, eyes that track the
// cursor, paws that react to typing, and a speech bubble that names the
// modifier key you just pressed (Ctrl/Alt/Shift/Cmd).
//
// Privacy note (read before touching the keydown handler below): this file
// listens for `keydown` bubbling up from the page so the paws can react to
// typing anywhere, the same way a real desk pet would notice you're
// working. That listener only ever branches on whether a key IS a named
// modifier (Control/Alt/Shift/Meta) to decide which one-word label to show
// — every other key just triggers a generic paw-tap animation. No key
// value is ever logged to the console, written to chrome.storage, or sent
// anywhere. If you're auditing this file for that reason, `onKeyDown`
// below is the entire keyboard-handling surface.
//
// Same shadow-DOM-isolation and chrome.storage-only-state conventions as
// companionPet.js — see that file's header for why.

(function () {
  const MISSION_STATUS = { ACTIVE: 'active', PAUSED: 'paused' };
  const CATEGORY = { DISTRACTING: 'distracting' };
  const STAGE_W = 132;
  const STAGE_H = 116;

  // Simplified 2D palette per character — same character ids as
  // shared/companion.js (the source of truth for which characters exist),
  // just mapped to flat fill colors instead of a 3D material.
  const CHARACTER_SKINS = {
    cat: { body: '#F5A94E', accent: '#FFF3E0', ear: 'triangle', belly: '#FFF3E0' },
    dog: { body: '#C9925B', accent: '#FFF6EC', ear: 'floppy', belly: '#FFF6EC' },
    panda: { body: '#F5F5F5', accent: '#232323', ear: 'round', belly: '#FFFFFF' },
    fox: { body: '#E8703A', accent: '#FFFFFF', ear: 'triangle', belly: '#FFFFFF' },
    owl: { body: '#8D6E52', accent: '#F3E3C9', ear: 'tuft', belly: '#F3E3C9' },
    rabbit: { body: '#F3E4EA', accent: '#F7A8C4', ear: 'long', belly: '#FFFFFF' },
    penguin: { body: '#2B2F3A', accent: '#FFFFFF', ear: 'none', belly: '#FFFFFF' },
    robot: { body: '#8FA6B8', accent: '#4F7CFF', ear: 'antenna', belly: '#DCE6EE' },
    dragon: { body: '#4FAE7A', accent: '#DFF5E8', ear: 'spike', belly: '#DFF5E8' },
    boy: { body: '#F2C29B', accent: '#4A3728', ear: 'hair', belly: '#FFFFFF' },
    girl: { body: '#F2C29B', accent: '#7A3D5C', ear: 'hair', belly: '#FFFFFF' }
  };

  const MODIFIER_LABELS = { Control: 'CTRL', Alt: 'ALT', Shift: 'SHIFT', Meta: 'CMD' };
  const REMINDER_MESSAGES = [
    "📢 pdaiiiiiiii krloo bhaiiiiiii!",
    "⚠️ pdaiiiiiiii krloo bhaiiiiiii! Shorts band kro!",
    "Padhai kr lo bhai! 🎯",
    "Focus kro bro, time waste mat kro! ⏰",
    "Let's focus together 🌸"
  ];
  const CELEBRATE_MESSAGES = ['Mission complete! \uD83C\uDF89', 'Great focus today! \u2B50', 'Nailed it! \uD83C\uDF8A'];

  let host = null;
  let shadow = null;
  let els = {};
  let companionEnabled = true;
  let companionVoiceEnabled = false;
  let characterId = 'cat';
  let sizeScale = 1;
  let currentMission = null;
  let missionHistoryLen = null;
  let distractedSinceTs = null;
  let reminderShownFor = null;
  let dragState = null;
  let lastMood = null;
  let pupilRaf = null;

  function skinFor(id) {
    return CHARACTER_SKINS[id] || CHARACTER_SKINS.cat;
  }

  function getMood() {
    if (!currentMission) return 'sleeping';
    if (currentMission.status === MISSION_STATUS.PAUSED) return 'paused';
    if (currentMission.activeSegment && currentMission.activeSegment.category === CATEGORY.DISTRACTING) return 'distracted';
    return 'studying';
  }

  // Duplicated (not imported) from shared/companionVoice.js — content
  // scripts here aren't loaded as ES modules, so a static `import` isn't
  // available; see companionPet.js's header comment for the same tradeoff.
  function speakAloud(text) {
    if (!companionVoiceEnabled || !text || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }

  function speak(text, ms = 2400) {
    if (!els.bubble) return;
    els.bubble.textContent = text;
    els.bubble.classList.add('is-visible');
    clearTimeout(speak._t);
    speak._t = setTimeout(() => { if (els.bubble) els.bubble.classList.remove('is-visible'); }, ms);
    speakAloud(text);
  }

  function showKeyBubble(label) {
    if (!els.bubble) return;
    els.bubble.textContent = label;
    els.bubble.classList.add('is-visible', 'is-key');
    clearTimeout(showKeyBubble._t);
    showKeyBubble._t = setTimeout(() => {
      if (els.bubble) els.bubble.classList.remove('is-visible', 'is-key');
    }, 900);
  }

  function pawPulse() {
    if (!els.paws) return;
    els.paws.classList.remove('is-typing');
    void els.paws.offsetWidth; // restart animation even if already mid-pulse
    els.paws.classList.add('is-typing');
  }

  function svgForCharacter(id) {
    const skin = skinFor(id);
    const earPath = {
      triangle: `<path d="M18 26 L30 4 L38 30 Z" fill="${skin.body}" stroke="#00000022"/><path d="M96 26 L84 4 L76 30 Z" fill="${skin.body}" stroke="#00000022"/>`,
      floppy: `<ellipse cx="22" cy="30" rx="10" ry="16" fill="${skin.body}"/><ellipse cx="92" cy="30" rx="10" ry="16" fill="${skin.body}"/>`,
      round: `<circle cx="22" cy="20" r="12" fill="${skin.accent}"/><circle cx="92" cy="20" r="12" fill="${skin.accent}"/>`,
      tuft: `<path d="M20 22 Q26 2 34 20 Z" fill="${skin.accent}"/><path d="M96 22 Q90 2 82 20 Z" fill="${skin.accent}"/>`,
      long: `<ellipse cx="26" cy="6" rx="7" ry="22" fill="${skin.accent}"/><ellipse cx="88" cy="6" rx="7" ry="22" fill="${skin.accent}"/>`,
      antenna: `<line x1="57" y1="8" x2="57" y2="-6" stroke="${skin.accent}" stroke-width="3"/><circle cx="57" cy="-9" r="4" fill="${skin.accent}"/>`,
      spike: `<path d="M22 24 L30 2 L38 24 Z" fill="${skin.accent}"/><path d="M92 24 L84 2 L76 24 Z" fill="${skin.accent}"/>`,
      hair: `<path d="M14 24 Q57 -10 100 24 L100 34 Q57 12 14 34 Z" fill="${skin.accent}"/>`,
      none: ''
    }[skin.ear] || '';

    return `
      <svg class="pet-svg" viewBox="0 -14 114 100" xmlns="http://www.w3.org/2000/svg">
        <g class="ears">${earPath}</g>
        <g class="tail"></g>
        <!-- head -->
        <circle cx="57" cy="34" r="30" fill="${skin.body}"/>
        <path d="M40 46 Q57 58 74 46 L74 54 Q57 66 40 54 Z" fill="${skin.belly}"/>
        <!-- eyes -->
        <g class="eye eye-l">
          <circle cx="45" cy="30" r="8.5" fill="#FFFFFF"/>
          <circle class="pupil" cx="45" cy="30" r="4.5" fill="#2B2320"/>
          <circle class="glint" cx="47" cy="27.5" r="1.3" fill="#FFFFFF"/>
        </g>
        <g class="eye eye-r">
          <circle cx="69" cy="30" r="8.5" fill="#FFFFFF"/>
          <circle class="pupil" cx="69" cy="30" r="4.5" fill="#2B2320"/>
          <circle class="glint" cx="71" cy="27.5" r="1.3" fill="#FFFFFF"/>
        </g>
        <!-- nose + mouth -->
        <path d="M54 41 L60 41 L57 45 Z" fill="#E88" opacity="0.85"/>
        <path class="mouth" d="M57 45 Q57 49 52 49 M57 45 Q57 49 62 49" stroke="#5a4232" stroke-width="1.6" fill="none" stroke-linecap="round"/>
        <!-- desk tray -->
        <rect x="4" y="70" width="106" height="8" rx="3" fill="#E7B98A"/>
        <rect x="4" y="76" width="106" height="5" rx="2" fill="#C99465"/>
        <!-- keyboard -->
        <g class="keyboard">
          <rect x="46" y="60" width="52" height="16" rx="4" fill="#EDEDED" stroke="#0000001a"/>
          ${[0, 1, 2, 3, 4].map((i) => `<rect x="${50 + i * 9}" y="63.5" width="7" height="4.5" rx="1.4" class="key key-${i}" fill="#B9D8F2"/>`).join('')}
          ${[0, 1, 2, 3, 4].map((i) => `<rect x="${50 + i * 9}" y="69.5" width="7" height="4.5" rx="1.4" class="key key-${i + 5}" fill="#F2C6D3"/>`).join('')}
        </g>
        <!-- mouse -->
        <rect x="16" y="63" width="16" height="12" rx="6" fill="#F6D9D9"/>
        <!-- paws -->
        <g class="paws">
          <ellipse cx="40" cy="64" rx="9" ry="7" fill="${skin.body}"/>
          <ellipse cx="76" cy="64" rx="9" ry="7" fill="${skin.body}"/>
        </g>
      </svg>
    `;
  }

  function buildDesk() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'studyverse-companion-desk-host';
    Object.assign(host.style, {
      all: 'initial',
      position: 'fixed',
      zIndex: '2147483647',
      bottom: '18px',
      right: '18px',
      width: 'auto',
      height: 'auto',
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto'
    });
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .stage {
        position: relative; width: ${STAGE_W}px; height: ${STAGE_H}px; cursor: grab;
        transform: scale(var(--pet-scale, 1)); transform-origin: bottom right;
        filter: drop-shadow(0 6px 10px rgba(0,0,0,0.18));
      }
      .stage.is-dragging { cursor: grabbing; }
      .pet-svg { width: 100%; height: 100%; display: block; transition: transform 0.2s ease; }
      .pupil { transition: transform 0.06s linear; }
      .paws { transform-origin: center; transition: transform 0.15s ease; }
      .paws.is-typing { animation: desk-pet-tap 0.28s ease 2; }
      @keyframes desk-pet-tap {
        0%, 100% { transform: translateY(0); }
        50% { transform: translateY(1.6px); }
      }
      .key { opacity: 0.85; }
      .stage.mood-sleeping .pet-svg { filter: grayscale(0.55) brightness(0.85); }
      .stage.mood-sleeping .eye .pupil, .stage.mood-sleeping .eye circle:first-child { display: none; }
      .stage.mood-distracted .pet-svg { animation: desk-pet-shake 0.5s ease; }
      .stage.mood-celebrating .pet-svg { animation: desk-pet-bounce 0.6s ease 2; }
      .stage.mood-studying .paws { animation: desk-pet-sway 2.6s ease-in-out infinite; }
      @keyframes desk-pet-shake { 0%,100%{transform:rotate(0)} 25%{transform:rotate(-4deg)} 75%{transform:rotate(4deg)} }
      @keyframes desk-pet-bounce { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-8px)} }
      @keyframes desk-pet-sway { 0%,100%{transform:translateY(0)} 50%{transform:translateY(1px)} }
      .bubble {
        position: absolute; top: -6px; left: 50%; transform: translateX(-50%) translateY(6px);
        background: #FFFFFF; color: #1A1A1A; font: 700 11px/1.3 -apple-system, system-ui, sans-serif;
        padding: 7px 10px; border-radius: 12px; max-width: 160px; white-space: normal; text-align: center;
        box-shadow: 0 6px 16px rgba(0,0,0,0.18); opacity: 0; pointer-events: none;
        transition: opacity 0.2s ease, transform 0.2s ease;
      }
      .bubble::after { content: ''; position: absolute; bottom: -5px; left: 50%; margin-left: -5px; border: 5px solid transparent; border-top-color: #FFFFFF; }
      .bubble.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }
      .bubble.is-key { background: #E8F5E9; color: #2E7D32; border: 1.5px solid #A5D6A7; }
      .close-btn {
        position: absolute; top: -18px; left: -4px; width: 18px; height: 18px; border-radius: 50%;
        background: rgba(0,0,0,0.5); color: #fff; border: none; font-size: 11px; line-height: 18px;
        cursor: pointer; opacity: 0.45; transition: opacity 0.15s ease, background 0.15s ease; padding: 0; z-index: 2;
      }
      .close-btn:hover { opacity: 1; background: rgba(0,0,0,0.75); }
      .stage:hover .close-btn { opacity: 0.9; }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'stage';
    wrap.style.setProperty('--pet-scale', String(sizeScale));
    wrap.innerHTML = `
      <div class="bubble"></div>
      <button class="close-btn" title="Disable companion (turn it back on anytime in Settings)">\u2715</button>
      ${svgForCharacter(characterId)}
    `;

    shadow.appendChild(style);
    shadow.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);

    els = {
      stage: wrap,
      bubble: wrap.querySelector('.bubble'),
      closeBtn: wrap.querySelector('.close-btn'),
      paws: wrap.querySelector('.paws'),
      eyeL: wrap.querySelector('.eye-l .pupil'),
      eyeR: wrap.querySelector('.eye-r .pupil')
    };

    els.closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      host.style.display = 'none';
      chrome.storage.local.get('settings', (result) => {
        const settings = result.settings || {};
        chrome.storage.local.set({ settings: { ...settings, companionEnabled: false } });
      });
    });

    setupEyeTracking();
    setupDrag(wrap);
    applyMoodClass(getMood());
  }

  function removeDesk() {
    if (pupilRaf) cancelAnimationFrame(pupilRaf);
    if (host) host.remove();
    host = null; shadow = null; els = {}; lastMood = null;
  }

  function applyMoodClass(mood) {
    if (!els.stage) return;
    if (lastMood) els.stage.classList.remove(`mood-${lastMood}`);
    els.stage.classList.add(`mood-${mood}`);
    lastMood = mood;
  }

  // -------------------------------------------------------------------
  // Eyes follow the cursor (same normalized-offset approach as
  // companionPet.js's setupEyeTracking, adapted to move an SVG pupil
  // instead of a 3D bone).
  // -------------------------------------------------------------------
  function setupEyeTracking() {
    document.addEventListener('mousemove', (e) => {
      if (pupilRaf) return;
      pupilRaf = requestAnimationFrame(() => {
        pupilRaf = null;
        if (!host || !els.eyeL || !els.eyeR) return;
        const rect = host.getBoundingClientRect();
        const cx = rect.left + rect.width * 0.5;
        const cy = rect.top + rect.height * 0.35;
        const nx = Math.max(-1, Math.min(1, (e.clientX - cx) / 260));
        const ny = Math.max(-1, Math.min(1, (e.clientY - cy) / 260));
        const dx = nx * 2.4;
        const dy = ny * 2.4;
        els.eyeL.setAttribute('transform', `translate(${dx} ${dy})`);
        els.eyeR.setAttribute('transform', `translate(${dx} ${dy})`);
      });
    }, { passive: true });
  }

  function setupDrag(wrap) {
    wrap.addEventListener('mousedown', (e) => {
      if (e.target.closest('.close-btn')) return;
      const rect = host.getBoundingClientRect();
      dragState = { startX: e.clientX, startY: e.clientY, origLeft: rect.left, origTop: rect.top, moved: false };
      host.style.transition = '';
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      wrap.classList.add('is-dragging');
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragState) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragState.moved = true;
      const newLeft = Math.max(0, Math.min(window.innerWidth - STAGE_W, dragState.origLeft + dx));
      const newTop = Math.max(0, Math.min(window.innerHeight - STAGE_H, dragState.origTop + dy));
      host.style.left = `${newLeft}px`;
      host.style.top = `${newTop}px`;
    });
    document.addEventListener('mouseup', () => {
      if (!dragState) return;
      wrap.classList.remove('is-dragging');
      const rect = host.getBoundingClientRect();
      const snapRight = window.innerWidth - rect.right < rect.left;
      host.style.transition = 'left 0.3s ease, right 0.3s ease';
      if (snapRight) {
        host.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
        host.style.left = 'auto';
      } else {
        host.style.left = `${Math.max(8, rect.left)}px`;
        host.style.right = 'auto';
      }
      setTimeout(() => { if (host) host.style.top = host.style.top; }, 320);
      dragState = null;
    });
  }

  // -------------------------------------------------------------------
  // Keyboard reaction — see the privacy note at the top of this file.
  // This function is the entire keyboard-handling surface.
  // -------------------------------------------------------------------
  function onKeyDown(e) {
    if (!host || host.style.display === 'none') return;
    const label = MODIFIER_LABELS[e.key];
    if (label) {
      showKeyBubble(label);
    }
    pawPulse();
  }

  // -------------------------------------------------------------------
  // Mission-state reactions (same thresholds/behavior as companionPet.js
  // so the two renderers feel like the same companion, just drawn differently)
  // -------------------------------------------------------------------
  function reactToMission() {
    const mood = getMood();
    applyMoodClass(mood);

    if (mood === 'distracted') {
      if (distractedSinceTs === null) {
        distractedSinceTs = Date.now();
        // Immediately show the reminder board when landing on a distracting site / shorts!
        speak("📢 pdaiiiiiiii krloo bhaiiiiiii!", 5000);
      }
      if (reminderShownFor !== distractedSinceTs && Date.now() - distractedSinceTs > 15000) {
        reminderShownFor = distractedSinceTs;
        speak(REMINDER_MESSAGES[Math.floor(Math.random() * REMINDER_MESSAGES.length)], 4500);
      }
    } else {
      distractedSinceTs = null;
    }
  }

  function reactToHistory(history) {
    const len = Array.isArray(history) ? history.length : 0;
    if (missionHistoryLen === null) { missionHistoryLen = len; return; }
    if (len > missionHistoryLen) {
      const last = history[len - 1];
      missionHistoryLen = len;
      if (last && last.status !== 'abandoned') {
        applyMoodClass('celebrating');
        speak(CELEBRATE_MESSAGES[Math.floor(Math.random() * CELEBRATE_MESSAGES.length)], 2400);
        setTimeout(() => applyMoodClass(getMood()), 2200);
      }
    } else {
      missionHistoryLen = len;
    }
  }

  // -------------------------------------------------------------------
  // Visibility + settings
  // -------------------------------------------------------------------
  function refresh() {
    if (companionEnabled) {
      buildDesk();
      if (host) host.style.display = '';
      reactToMission();
    } else {
      removeDesk();
    }
  }

  function applySettings(settings) {
    // This renderer only runs when companionStyle is NOT explicitly '3d' —
    // companionPet.js is the mirror image of this check.
    const activeRenderer = settings.companionStyle !== '3d';
    companionEnabled = settings.companionEnabled !== false && activeRenderer;
    companionVoiceEnabled = settings.companionVoiceEnabled === true;
    const nextCharacter = settings.companionCharacter || 'cat';
    const sizeMap = { sm: 0.72, md: 1, lg: 1.35 };
    const nextSize = sizeMap[settings.companionSize] || 1;
    const needsRebuild = host && (nextCharacter !== characterId || nextSize !== sizeScale);
    characterId = nextCharacter;
    sizeScale = nextSize;
    if (needsRebuild) removeDesk();
    refresh();
    if (els.stage) els.stage.style.setProperty('--pet-scale', String(sizeScale));
  }

  function loadInitialState() {
    chrome.storage.local.get(['currentMission', 'settings', 'missionHistory'], (result) => {
      currentMission = result.currentMission || null;
      missionHistoryLen = Array.isArray(result.missionHistory) ? result.missionHistory.length : 0;
      applySettings(result.settings || {});
    });
  }

  try {
    document.addEventListener('keydown', onKeyDown, { passive: true });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.currentMission) {
        currentMission = changes.currentMission.newValue || null;
        reactToMission();
      }
      if (changes.missionHistory) {
        reactToHistory(changes.missionHistory.newValue || []);
      }
      if (changes.settings) {
        applySettings(changes.settings.newValue || {});
      }
    });
    loadInitialState();
  } catch (err) {
    // chrome.storage unavailable (e.g. extension reloaded mid-page-life) — fail silently.
  }
})();
