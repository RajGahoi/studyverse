// content/floatingTimer.js
// A small, draggable "Focus Session" widget that stays visible while
// browsing during a mission — so people don't have to keep reopening the
// popup just to check the clock. Deliberately self-contained (no ES module
// imports — content scripts can't statically import extension modules
// without extra web_accessible_resources exposure) and rendered inside a
// shadow root so host-page CSS can never leak in or clash with it.
//
// All the real state lives in chrome.storage.local (currentMission,
// settings) — this script only reads it and sends lightweight action
// messages to background.js, which owns every actual mutation.

(function () {
  const MISSION_STATUS = { ACTIVE: 'active', PAUSED: 'paused' };

  let host = null;
  let shadow = null;
  let els = {};
  let tickHandle = null;
  let dragState = null;
  let resizeState = null;
  let idleTimer = null;
  let currentMission = null;
  let floatingEnabled = true;
  let widgetOpacity = 1;
  let widgetDark = false;
  let widgetCompact = false;
  let widgetScale = 1;
  let widgetAutoHideSeconds = 0;
  let widgetStyle = 'card'; // 'card' (default, draggable corner widget) | 'pill' (mobile-style top-center pill)

  // ---------------------------------------------------------------------
  // Small local copies of the pause-aware elapsed-time math from
  // utils/analytics.js, since this script can't import it directly.
  // ---------------------------------------------------------------------
  function totalPausedMs(mission, now) {
    const banked = mission.pausedMs || 0;
    const ongoing = mission.status === MISSION_STATUS.PAUSED && mission.pausedAt ? Math.max(0, now - mission.pausedAt) : 0;
    return banked + ongoing;
  }
  function elapsedMs(mission, now) {
    return Math.max(0, (now - mission.startTime) - totalPausedMs(mission, now));
  }
  function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function buildWidget() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'studyverse-floating-timer-host';
    Object.assign(host.style, { all: 'initial', position: 'fixed', zIndex: '2147483647', top: '0', left: '0' });
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Arial, sans-serif; }
      .widget {
        position: fixed;
        bottom: 24px; right: 24px;
        width: 172px;
        background: rgba(255, 255, 255, 0.86);
        backdrop-filter: blur(16px) saturate(1.4);
        -webkit-backdrop-filter: blur(16px) saturate(1.4);
        border: 1px solid rgba(255, 255, 255, 0.7);
        border-radius: 16px;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.22);
        padding: 10px 12px 11px;
        color: #1F2430;
        user-select: none;
        transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s ease, background 0.2s ease, color 0.2s ease;
        opacity: 0;
        transform: translateY(8px) scale(0.96);
        cursor: grab;
      }
      .widget.is-visible { opacity: var(--widget-opacity, 1); }
      .widget.is-visible.is-compact { transform: translateY(0) scale(calc(var(--widget-scale, 1) * 0.94)); }
      .widget.is-visible:not(.is-compact) { transform: translateY(0) scale(var(--widget-scale, 1)); }
      .widget.is-dragging { transition: none; cursor: grabbing; }
      .widget.is-retracted-right { transform: translateX(calc(100% - 14px)) scale(var(--widget-scale, 1)); }
      .widget.is-retracted-left { transform: translateX(calc(-100% + 14px)) scale(var(--widget-scale, 1)); }
      .widget.is-retracted-right:hover, .widget.is-retracted-left:hover { transform: translateX(0) scale(var(--widget-scale, 1)); }
      .widget.is-dark { background: rgba(24, 27, 36, 0.86); border-color: rgba(255,255,255,0.08); color: #F1F3F7; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
      .widget.is-dark button { background: rgba(255,255,255,0.08); color: #F1F3F7; }
      .widget.is-dark button:hover { background: rgba(255,255,255,0.14); }
      .widget.is-dark .label { color: #9AA5B8; }
      .widget.is-dark .expand-btn { color: #7C879A; }
      .widget.is-dark .expand-btn:hover { background: rgba(255,255,255,0.1); color: #F1F3F7; }
      .widget.is-compact { width: 104px; padding: 7px 9px 8px; }
      .widget.is-compact .row { margin-bottom: 3px; }
      .widget.is-compact .label { font-size: 8.5px; }
      .widget.is-compact .clock { font-size: 16px; margin-bottom: 5px; }
      .widget.is-compact .btn-row { gap: 4px; }
      .widget.is-compact button { font-size: 9.5px; padding: 4px 0; border-radius: 7px; }
      .widget.is-compact .expand-btn { width: 15px; height: 15px; font-size: 10px; top: 4px; right: 5px; }
      .row { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #14A97B; flex: 0 0 auto; box-shadow: 0 0 0 3px rgba(20,169,123,0.18); }
      .dot.is-paused { background: #E8933F; box-shadow: 0 0 0 3px rgba(232,147,63,0.18); animation: none; }
      .dot.is-active { animation: pulse 1.6s ease-in-out infinite; }
      @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.45; } }
      .label { font-size: 10.5px; font-weight: 700; letter-spacing: 0.02em; color: #5B6474; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .clock { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 22px; font-weight: 700; line-height: 1.1; margin-bottom: 8px; letter-spacing: 0.01em; }
      .clock.is-paused { color: #E8933F; }
      .btn-row { display: flex; gap: 6px; }
      button {
        flex: 1; border: none; border-radius: 9px; padding: 6px 0; font-size: 11px; font-weight: 700;
        cursor: pointer; background: rgba(15,23,42,0.06); color: #1F2430; transition: background 0.15s ease;
      }
      button:hover { background: rgba(15,23,42,0.12); }
      button.primary { background: #4F7CFF; color: #fff; }
      button.primary:hover { background: #3D68EE; }
      .expand-btn {
        position: absolute; top: 6px; right: 8px; width: 18px; height: 18px; padding: 0; flex: none;
        background: transparent; font-size: 12px; color: #9AA3B2; border-radius: 5px;
      }
      .expand-btn:hover { background: rgba(15,23,42,0.08); color: #1F2430; }

      /* Resize handle — small grip in the top-left corner, drag to scale the whole widget */
      .resize-handle {
        position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
        cursor: nwse-resize; display: flex; align-items: center; justify-content: center;
        color: rgba(31, 36, 48, 0.28); font-size: 10px; border-radius: 4px; z-index: 1;
      }
      .widget.is-dark .resize-handle { color: rgba(241, 243, 247, 0.28); }
      .resize-handle:hover { background: rgba(15,23,42,0.08); }

      /* Idle / time-based auto-hide — fades to a small peek nub after inactivity, full opacity on hover */
      .widget.is-idle { opacity: calc(var(--widget-opacity, 1) * 0.3); transform: translateY(0) scale(calc(var(--widget-scale, 1) * 0.88)); }
      .widget.is-idle:hover { opacity: var(--widget-opacity, 1); transform: translateY(0) scale(var(--widget-scale, 1)); }

      /* Mobile-style "pill" layout — a slim Dynamic-Island-style bar, fixed top-center, not draggable */
      .widget.is-pill {
        position: fixed; top: 14px; left: 50%; right: auto; bottom: auto;
        transform: translate(-50%, 0) scale(var(--widget-scale, 1));
        width: auto; max-width: 320px;
        display: flex; flex-direction: row; align-items: center; gap: 10px;
        padding: 7px 14px 7px 12px; border-radius: 999px; cursor: default;
      }
      .widget.is-pill.is-visible { transform: translate(-50%, 0) scale(var(--widget-scale, 1)); }
      .widget.is-pill .row { margin-bottom: 0; }
      .widget.is-pill .label { display: none; }
      .widget.is-pill .clock { margin-bottom: 0; font-size: 15px; }
      .widget.is-pill .btn-row { gap: 4px; }
      .widget.is-pill button { flex: none; width: 26px; height: 26px; padding: 0; border-radius: 50%; font-size: 11px; }
      .widget.is-pill .expand-btn { position: static; width: 20px; height: 20px; }
      .widget.is-pill .resize-handle { display: none; }
    `;

    const widget = document.createElement('div');
    widget.className = 'widget';
    widget.innerHTML = `
      <div class="resize-handle" title="Drag to resize">\u22F0</div>
      <button class="expand-btn" title="Open full view">\u2922</button>
      <div class="row"><span class="dot is-active"></span><span class="label">Focus Session</span></div>
      <div class="clock">00:00</div>
      <div class="btn-row">
        <button class="pause-btn">\u23F8 Pause</button>
        <button class="stop-btn">\u25A0 Stop</button>
      </div>
    `;

    shadow.appendChild(style);
    shadow.appendChild(widget);
    document.documentElement.appendChild(host);

    els = {
      widget,
      dot: widget.querySelector('.dot'),
      label: widget.querySelector('.label'),
      clock: widget.querySelector('.clock'),
      pauseBtn: widget.querySelector('.pause-btn'),
      stopBtn: widget.querySelector('.stop-btn'),
      expandBtn: widget.querySelector('.expand-btn'),
      resizeHandle: widget.querySelector('.resize-handle')
    };

    els.pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!currentMission) return;
      const type = currentMission.status === MISSION_STATUS.PAUSED ? 'MINI_TIMER_RESUME' : 'MINI_TIMER_PAUSE';
      chrome.runtime.sendMessage({ type });
    });
    els.stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'MINI_TIMER_END' });
    });
    els.expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: 'MINI_TIMER_EXPAND' });
    });

    setupDrag(widget);
    setupResize(widget);
    setupIdleAutoHide(widget);
    restorePosition(widget);
    restoreScale(widget);
    applyWidgetPrefs();
    requestAnimationFrame(() => widget.classList.add('is-visible'));
  }

  /** Applies opacity/dark-mode/compact-mode/style preferences to the live widget (called on build + whenever settings change). */
  function applyWidgetPrefs() {
    if (!els.widget) return;
    els.widget.style.setProperty('--widget-opacity', String(widgetOpacity));
    els.widget.classList.toggle('is-dark', widgetDark);
    els.widget.classList.toggle('is-compact', widgetCompact);
    els.widget.classList.toggle('is-pill', widgetStyle === 'pill');
    resetIdleTimer();
  }

  function destroyWidget() {
    if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (host) { host.remove(); host = null; shadow = null; els = {}; }
  }

  // -------------------------- Resizing (scale via corner grip) --------------------------

  function setupResize(widget) {
    els.resizeHandle.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      resizeState = { startX: e.clientX, startY: e.clientY, startScale: widgetScale };
      widget.classList.add('is-dragging');
    });
    document.addEventListener('mousemove', (e) => {
      if (!resizeState) return;
      // Dragging the top-left grip up/left grows the widget, down/right shrinks it.
      const delta = (resizeState.startX - e.clientX) + (resizeState.startY - e.clientY);
      const next = Math.min(1.4, Math.max(0.7, resizeState.startScale + delta / 220));
      widgetScale = Math.round(next * 100) / 100;
      widget.style.setProperty('--widget-scale', String(widgetScale));
    });
    document.addEventListener('mouseup', () => {
      if (!resizeState) return;
      resizeState = null;
      widget.classList.remove('is-dragging');
      try { chrome.storage.local.set({ floatingTimerScale: widgetScale }); } catch (err) { /* context gone */ }
    });
  }

  function restoreScale(widget) {
    chrome.storage.local.get('floatingTimerScale', (result) => {
      if (typeof result.floatingTimerScale === 'number') {
        widgetScale = result.floatingTimerScale;
        widget.style.setProperty('--widget-scale', String(widgetScale));
      }
    });
  }

  // -------------------------- Idle / time-based auto-hide --------------------------

  function resetIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (!els.widget) return;
    els.widget.classList.remove('is-idle');
    if (!widgetAutoHideSeconds || widgetAutoHideSeconds <= 0) return;
    idleTimer = setTimeout(() => {
      if (els.widget) els.widget.classList.add('is-idle');
    }, widgetAutoHideSeconds * 1000);
  }

  function setupIdleAutoHide(widget) {
    widget.addEventListener('mouseenter', resetIdleTimer);
    widget.addEventListener('mouseleave', resetIdleTimer);
  }

  // -------------------------- Dragging + edge auto-hide --------------------------

  function setupDrag(widget) {
    let moved = false;
    widget.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON' || widget.classList.contains('is-pill')) return;
      const rect = widget.getBoundingClientRect();
      dragState = { startX: e.clientX, startY: e.clientY, startRight: window.innerWidth - rect.right, startBottom: window.innerHeight - rect.bottom };
      moved = false;
      widget.classList.add('is-dragging');
      widget.classList.remove('is-retracted-left', 'is-retracted-right');
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragState) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      const newRight = Math.max(4, dragState.startRight - dx);
      const newBottom = Math.max(4, dragState.startBottom - dy);
      widget.style.right = `${newRight}px`;
      widget.style.bottom = `${newBottom}px`;
    });
    document.addEventListener('mouseup', () => {
      if (!dragState) return;
      widget.classList.remove('is-dragging');
      dragState = null;
      if (moved) {
        applyEdgeRetraction(widget);
        savePosition(widget);
      }
    });
  }

  function applyEdgeRetraction(widget) {
    const rect = widget.getBoundingClientRect();
    const nearRight = window.innerWidth - rect.right < 30;
    const nearLeft = rect.left < 30;
    widget.classList.toggle('is-retracted-right', nearRight);
    widget.classList.toggle('is-retracted-left', nearLeft && !nearRight);
  }

  function savePosition(widget) {
    const right = parseFloat(widget.style.right) || 24;
    const bottom = parseFloat(widget.style.bottom) || 24;
    try {
      chrome.storage.local.set({ floatingTimerPos: { right, bottom } });
    } catch (err) { /* extension context may be gone mid-navigation */ }
  }

  function restorePosition(widget) {
    chrome.storage.local.get('floatingTimerPos', (result) => {
      const pos = result && result.floatingTimerPos;
      if (pos) {
        widget.style.right = `${pos.right}px`;
        widget.style.bottom = `${pos.bottom}px`;
        applyEdgeRetraction(widget);
      }
    });
  }

  // -------------------------- Live tick / render --------------------------

  function render() {
    if (!currentMission || !els.clock) return;
    const isPaused = currentMission.status === MISSION_STATUS.PAUSED;
    els.dot.classList.toggle('is-paused', isPaused);
    els.dot.classList.toggle('is-active', !isPaused);
    els.label.textContent = isPaused ? 'Paused' : 'Focus Session';
    els.clock.classList.toggle('is-paused', isPaused);
    els.clock.textContent = formatClock(elapsedMs(currentMission, Date.now()));
    els.pauseBtn.textContent = isPaused ? '\u25B6 Resume' : '\u23F8 Pause';
  }

  function startTicking() {
    if (tickHandle) return;
    tickHandle = setInterval(render, 1000);
  }

  // -------------------------- Sync with storage --------------------------

  function refreshVisibility() {
    const shouldShow = floatingEnabled && currentMission
      && (currentMission.status === MISSION_STATUS.ACTIVE || currentMission.status === MISSION_STATUS.PAUSED);
    if (shouldShow) {
      buildWidget();
      render();
      startTicking();
    } else {
      destroyWidget();
    }
  }

  function loadInitialState() {
    chrome.storage.local.get(['currentMission', 'settings'], (result) => {
      currentMission = result.currentMission || null;
      const settings = result.settings || {};
      floatingEnabled = settings.floatingTimerEnabled !== false;
      widgetOpacity = typeof settings.floatingTimerOpacity === 'number' ? settings.floatingTimerOpacity : 1;
      widgetDark = !!settings.floatingTimerDarkMode;
      widgetCompact = !!settings.floatingTimerCompact;
      widgetAutoHideSeconds = typeof settings.floatingTimerAutoHideSeconds === 'number' ? settings.floatingTimerAutoHideSeconds : 0;
      widgetStyle = settings.floatingTimerStyle === 'pill' ? 'pill' : 'card';
      refreshVisibility();
    });
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.currentMission) {
        currentMission = changes.currentMission.newValue || null;
        refreshVisibility();
      }
      if (changes.settings) {
        const settings = changes.settings.newValue || {};
        floatingEnabled = settings.floatingTimerEnabled !== false;
        widgetOpacity = typeof settings.floatingTimerOpacity === 'number' ? settings.floatingTimerOpacity : 1;
        widgetDark = !!settings.floatingTimerDarkMode;
        widgetCompact = !!settings.floatingTimerCompact;
        widgetAutoHideSeconds = typeof settings.floatingTimerAutoHideSeconds === 'number' ? settings.floatingTimerAutoHideSeconds : 0;
        widgetStyle = settings.floatingTimerStyle === 'pill' ? 'pill' : 'card';
        applyWidgetPrefs();
        refreshVisibility();
      }
    });
    loadInitialState();
  } catch (err) {
    // chrome.storage unavailable (e.g. extension reloaded mid-page-life) — fail silently.
  }
})();
