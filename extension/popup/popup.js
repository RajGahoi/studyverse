// popup/popup.js
// States, one #view-root:
//   1. No active mission             -> Start Mission form
//   2. Active mission                -> live ticking stats + Pause/End/Cancel
//   3. Paused mission                -> frozen stats + Resume/End
//   4. Just ended (this popup only)  -> celebration (if completed) + Mission Summary
//
// State 4 is intentionally ephemeral (plain JS variable, not storage) — if
// the popup is closed and reopened, it falls back to state 1 or 2. That's
// fine: the *real* report lives in the dashboard/replay pages, this is
// just a "nice catch" right after the moment of finishing.

import * as missionService from '../utils/missionService.js';
import * as storage from '../utils/storage.js';
import { applyAccentTheme } from '../shared/accentTheme.js';
import { getCompanionMood, buildCompanionWidget, triggerMomentaryMood } from '../shared/companion.js';
import { celebrateWithStickers } from '../shared/stickers.js';

applyAccentTheme();
import { computeLiveSnapshot, computeMissionReport, formatDuration } from '../utils/analytics.js';
import { DASHBOARD_PATH, REPLAY_PATH, MISSION_STATUS, CATEGORY } from '../utils/constants.js';
import { el, setChildren } from '../shared/dom.js';
import { createRing } from '../shared/ring.js';
import { createMissionForm } from '../shared/missionForm.js';
import { openOrFocusExtensionPage } from '../shared/extensionNav.js';
import { showModal } from '../shared/modal.js';

const viewRoot = document.getElementById('view-root');
const dashboardBtn = document.getElementById('open-dashboard-btn');

let tickHandle = null;
let lastCompletedMission = null;

function stopTicking() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

dashboardBtn.addEventListener('click', () => openOrFocusExtensionPage(DASHBOARD_PATH));

// ---------------------------------------------------------------------------
// Shared: cancellation confirmation (never lose progress by accident)
// ---------------------------------------------------------------------------

/** Returns 'save' | 'discard' | 'continue' (dismiss via backdrop/Escape also resolves to 'continue'). */
async function confirmCancellation() {
  return showModal({
    icon: '\uD83D\uDE80',
    title: 'Mission in Progress',
    message: 'Do you want to save your current progress?',
    dismissValue: 'continue',
    actions: [
      { label: '\uD83D\uDCBE Save & Exit', value: 'save', variant: 'primary' },
      { label: '\uD83D\uDDD1\uFE0F Discard', value: 'discard', variant: 'danger' },
      { label: 'Continue Mission', value: 'continue', variant: 'ghost' }
    ]
  });
}

async function handleCancelMission() {
  const choice = await confirmCancellation();
  if (choice === 'save') {
    await runMissionAction(async () => {
      lastCompletedMission = await missionService.abandonMission();
    });
  } else if (choice === 'discard') {
    await runMissionAction(async () => {
      await missionService.discardMission();
      lastCompletedMission = null;
    });
  }
  // 'continue' (or dismissed): nothing to do, mission keeps running.
}

// ---------------------------------------------------------------------------
// 1. Start Mission form
// ---------------------------------------------------------------------------

function renderStartForm() {
  stopTicking();
  const form = createMissionForm({ onStarted: () => queueRefresh() });
  setChildren(viewRoot, [el('div', { class: 'eyebrow' }, ['New Mission']), form]);
}

// ---------------------------------------------------------------------------
// Inline banner for a pending break suggestion (surfaced by background.js
// once a mission has run past the configured focus-minutes threshold).
// ---------------------------------------------------------------------------

function buildBreakBanner(mission, onHandled) {
  const minutes = Math.round((Date.now() - mission.startTime) / 60000);
  const startBreakBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Start Break']);
  const skipBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Skip']);
  startBreakBtn.addEventListener('click', async () => {
    await missionService.pauseMission();
    await missionService.clearBreakSuggestion();
    onHandled();
  });
  skipBtn.addEventListener('click', async () => {
    await missionService.clearBreakSuggestion();
    onHandled();
  });
  return el('div', { class: 'inline-banner' }, [
    el('div', { class: 'inline-banner-icon' }, ['\uD83C\uDF31']),
    el('div', { class: 'inline-banner-body' }, [
      el('div', { class: 'inline-banner-title' }, ['Great work!']),
      el('div', { class: 'inline-banner-desc' }, [`You've focused for ${minutes} min. Consider a 5-minute break.`])
    ]),
    el('div', { class: 'inline-banner-actions' }, [startBreakBtn, skipBtn])
  ]);
}

// ---------------------------------------------------------------------------
// 2. Active mission — live ticking view
// ---------------------------------------------------------------------------

function renderLiveView(mission) {
  stopTicking();

  const companionSlot = el('div', { class: 'live-header-companion' }, []);
  let companionCharacter = 'cat';
  let companionEnabled = true;
  let companionSize = 'md';
  storage.getSettings().then((s) => {
    companionCharacter = s.companionCharacter || 'cat';
    companionEnabled = s.companionEnabled !== false;
    companionSize = s.companionSize || 'md';
    companionSlot.style.display = companionEnabled ? '' : 'none';
    companionSlot.classList.add(`companion-size-${companionSize}`);
  });

  const ring = createRing({ size: 92, strokeWidth: 9 });
  const ringPct = el('div', { class: 'ring-pct mono' }, ['\u2014']);
  const ringWrap = el('div', { class: 'ring-wrap' }, [
    ring.svg,
    el('div', { class: 'ring-center' }, [ringPct, el('div', { class: 'ring-pct-label' }, ['Focus'])])
  ]);

  const elapsedVal = el('span', { class: 'mono' }, ['0m']);
  const expectedVal = el('span', { class: 'elapsed-of' }, ['']);
  const expectedFill = el('div', { class: 'expected-bar-fill' });
  const focusedTile = el('div', { class: 'mono' }, ['0m']);
  const distractedTile = el('div', { class: 'mono' }, ['0m']);

  const siteAvatar = el('div', { class: 'current-site-avatar' }, ['\u2014']);
  const siteName = el('div', { class: 'current-site-name' }, ['Not currently tracked']);
  const siteSince = el('div', { class: 'current-site-since' }, ['']);

  const pauseBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, ['\u23F8\uFE0F Pause']);
  const endBtn = el('button', { type: 'button', class: 'btn btn-primary' }, ['\uD83C\uDFC1 End']);
  const dashBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, ['\uD83D\uDCCA Dashboard']);
  const cancelLink = el('button', { type: 'button', class: 'abandon-link' }, ['Cancel mission']);
  const miniTimerBtn = el('button', {
    type: 'button', class: 'btn btn-ghost mini-timer-toggle',
    title: 'Show a small draggable timer on any webpage while this mission runs'
  }, ['\uD83D\uDCCC Mini Timer']);

  pauseBtn.addEventListener('click', async () => {
    pauseBtn.disabled = true;
    await runMissionAction(() => missionService.pauseMission());
  });
  endBtn.addEventListener('click', async () => {
    endBtn.disabled = true;
    await runMissionAction(async () => {
      chrome.runtime.sendMessage({ type: 'MISSION_ENDING_SOON' });
      lastCompletedMission = await missionService.endMission();
    });
  });
  dashBtn.addEventListener('click', () => openOrFocusExtensionPage(DASHBOARD_PATH, '?view=live'));
  cancelLink.addEventListener('click', handleCancelMission);

  function setMiniTimerLabel(enabled) {
    miniTimerBtn.classList.toggle('is-active', enabled);
    miniTimerBtn.textContent = enabled ? '\uD83D\uDCCC Mini Timer: On' : '\uD83D\uDCCC Mini Timer: Off';
  }
  storage.getSettings().then((s) => setMiniTimerLabel(s.floatingTimerEnabled !== false));
  miniTimerBtn.addEventListener('click', async () => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerEnabled = fresh.floatingTimerEnabled === false; // flip
    await storage.setSettings(fresh);
    setMiniTimerLabel(fresh.floatingTimerEnabled);
  });

  const bannerSlot = el('div', {});

  setChildren(viewRoot, [
    bannerSlot,
    el('div', { class: 'live-header' }, [
      el('div', {}, [
        el('div', { class: 'live-mission-name' }, [mission.name]),
        mission.goal ? el('div', { class: 'live-mission-goal' }, [mission.goal]) : null
      ]),
      companionSlot
    ]),
    el('div', { class: 'live-top' }, [
      ringWrap,
      el('div', { class: 'live-top-stats' }, [
        el('div', { class: 'elapsed-row' }, [elapsedVal, expectedVal]),
        el('div', { class: 'expected-bar-track' }, [expectedFill]),
        el('div', { class: 'stat-grid' }, [
          el('div', { class: 'stat-tile is-productive' }, [el('div', { class: 'eyebrow' }, ['Focused']), focusedTile]),
          el('div', { class: 'stat-tile is-distracting' }, [el('div', { class: 'eyebrow' }, ['Distracted']), distractedTile])
        ])
      ])
    ]),
    el('div', { class: 'panel current-site' }, [siteAvatar, el('div', { class: 'current-site-info' }, [siteName, siteSince])]),
    el('div', { class: 'live-actions' }, [pauseBtn, endBtn]),
    dashBtn,
    miniTimerBtn,
    cancelLink,
    el('div', { class: 'shortcut-hint' }, ['P pause \u00B7 E end'])
  ]);

  if (mission.breakSuggestionPending) {
    setChildren(bannerSlot, [buildBreakBanner(mission, () => queueRefresh())]);
  }

  let lastCompanionMood = null;
  let lastCompanionCharacter = null;
  let distractedSinceTs = null;
  let reminderFired = false;
  function tick(liveMission) {
    const snap = computeLiveSnapshot(liveMission, Date.now());

    const mood = getCompanionMood(
      { status: liveMission.status, activeSegment: snap.currentSegment ? { category: snap.currentSegment.category } : null }
    );

    if (companionEnabled) {
      if (mood !== lastCompanionMood || companionCharacter !== lastCompanionCharacter) {
        setChildren(companionSlot, [buildCompanionWidget(companionCharacter, mood, { showLabel: false })]);
        lastCompanionMood = mood;
        lastCompanionCharacter = companionCharacter;
      }
      // Smart focus reminder: if the companion has been "distracted" for over
      // a minute straight, give it a one-time wave + nudge until the person
      // moves back to a productive/neutral tab (or the mission ends).
      if (mood === 'distracted') {
        if (distractedSinceTs === null) distractedSinceTs = Date.now();
        if (!reminderFired && Date.now() - distractedSinceTs > 60000) {
          reminderFired = true;
          const widget = companionSlot.firstElementChild;
          triggerMomentaryMood(widget, companionCharacter, 'reminder', () => {
            setChildren(companionSlot, [buildCompanionWidget(companionCharacter, mood, { showLabel: false })]);
          }, 2200);
        }
      } else {
        distractedSinceTs = null;
        reminderFired = false;
      }
    }

    ringPct.textContent = snap.focusPct === null ? '\u2014' : `${Math.round(snap.focusPct)}%`;
    ring.setProgress(snap.focusPct, snap.rank.colorVar);

    elapsedVal.textContent = formatDuration(snap.elapsedMs, { short: true });
    expectedVal.textContent = `of ${formatDuration(snap.expectedMs, { short: true })} expected`;
    const expectedPct = snap.expectedMs > 0 ? (snap.elapsedMs / snap.expectedMs) * 100 : 0;
    expectedFill.style.width = `${Math.min(100, expectedPct)}%`;
    expectedFill.classList.toggle('is-overtime', snap.elapsedMs >= snap.expectedMs);

    focusedTile.textContent = formatDuration(snap.focusedMs, { short: true });
    distractedTile.textContent = formatDuration(snap.distractedMs, { short: true });

    if (snap.currentSegment) {
      siteAvatar.className = `current-site-avatar cat-${snap.currentSegment.category}`;
      siteAvatar.textContent = snap.currentSegment.label.charAt(0).toUpperCase();
      siteName.textContent = snap.currentSegment.label;
      siteSince.textContent = `${formatDuration(snap.currentSegment.sinceMs, { short: true })} on this site`;
    } else {
      siteAvatar.className = 'current-site-avatar';
      siteAvatar.textContent = '\u2014';
      siteName.textContent = 'Not currently tracked';
      siteSince.textContent = 'Switch to a tab to resume tracking';
    }
  }

  tick(mission);
  tickHandle = setInterval(async () => {
    const fresh = await storage.getCurrentMission();
    if (!fresh || fresh.status !== MISSION_STATUS.ACTIVE) {
      await autoQueueRefresh();
      return;
    }
    tick(fresh);
  }, 1000);
}

// ---------------------------------------------------------------------------
// 3. Paused mission view
// ---------------------------------------------------------------------------

function renderPausedView(mission) {
  stopTicking();

  const snap = computeLiveSnapshot(mission, Date.now());
  const pausedForLabel = el('div', { class: 'mono' }, ['0m']);

  const resumeBtn = el('button', { type: 'button', class: 'btn btn-primary' }, ['\u25B6 Resume']);
  const endBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, ['\u25A0 End Mission']);
  const cancelLink = el('button', { type: 'button', class: 'abandon-link' }, ['Cancel mission']);

  resumeBtn.addEventListener('click', async () => {
    resumeBtn.disabled = true;
    await runMissionAction(() => missionService.resumeMission());
  });
  endBtn.addEventListener('click', async () => {
    endBtn.disabled = true;
    await runMissionAction(async () => {
      chrome.runtime.sendMessage({ type: 'MISSION_ENDING_SOON' });
      lastCompletedMission = await missionService.endMission();
    });
  });
  cancelLink.addEventListener('click', handleCancelMission);

  const bannerSlot = el('div', {});

  setChildren(viewRoot, [
    bannerSlot,
    el('div', { class: 'paused-callout' }, [
      el('div', { class: 'paused-badge' }, ['\u23F8\uFE0F']),
      el('div', { class: 'paused-title' }, ['Mission Paused']),
      el('div', { class: 'live-mission-name' }, [mission.name]),
      el('div', { class: 'paused-stats-row' }, [
        el('div', { class: 'paused-stat' }, [el('div', { class: 'eyebrow' }, ['Focused so far']), el('div', { class: 'mono' }, [formatDuration(snap.elapsedMs, { short: true })])]),
        el('div', { class: 'paused-stat' }, [el('div', { class: 'eyebrow' }, ['Paused for']), pausedForLabel])
      ])
    ]),
    el('div', { class: 'live-actions' }, [resumeBtn, endBtn]),
    cancelLink,
    el('div', { class: 'shortcut-hint' }, ['P resume \u00B7 E end'])
  ]);

  function tickPaused() {
    const pausedMs = mission.pausedAt ? Date.now() - mission.pausedAt : 0;
    pausedForLabel.textContent = formatDuration(pausedMs, { short: true });
  }
  tickPaused();
  tickHandle = setInterval(async () => {
    const fresh = await storage.getCurrentMission();
    if (!fresh || fresh.status !== MISSION_STATUS.PAUSED) {
      await autoQueueRefresh();
      return;
    }
    tickPaused();
  }, 1000);

  const longPaused = mission.pausedAt && (Date.now() - mission.pausedAt) >= 15 * 60000;
  if (longPaused) {
    const resumeNowBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Resume']);
    resumeNowBtn.addEventListener('click', async () => { await runMissionAction(() => missionService.resumeMission()); });
    setChildren(bannerSlot, [
      el('div', { class: 'inline-banner' }, [
        el('div', { class: 'inline-banner-icon' }, ['\u23F0']),
        el('div', { class: 'inline-banner-body' }, [
          el('div', { class: 'inline-banner-title' }, ['Still paused']),
          el('div', { class: 'inline-banner-desc' }, ['This mission has been paused a while. Resume when ready.'])
        ]),
        el('div', { class: 'inline-banner-actions' }, [resumeNowBtn])
      ])
    ]);
  }
}

// ---------------------------------------------------------------------------
// Celebration overlay — brief, rewarding, ~2s, shown only for genuine
// completions (not abandons/discards). Resolves once it's done animating.
// ---------------------------------------------------------------------------

function runCelebration(report) {
  return new Promise((resolve) => {
    const CONFETTI_COLORS = ['#4F7CFF', '#E8933F', '#14A97B', '#E24E86', '#8B5CF6'];
    const confetti = Array.from({ length: 22 }, (_, i) => {
      const piece = el('div', {
        class: 'celebration-confetti',
        style: `left:${Math.random() * 100}%; background:${CONFETTI_COLORS[i % CONFETTI_COLORS.length]}; animation-duration:${1.1 + Math.random() * 0.8}s; animation-delay:${Math.random() * 0.3}s;`
      });
      return piece;
    });

    const overlay = el('div', { class: 'celebration-overlay' }, [
      ...confetti,
      el('div', {}, [
        el('div', { class: 'celebration-emoji' }, ['\uD83C\uDF89']),
        el('div', { class: 'celebration-text' }, ['Mission Complete!']),
        el('div', { class: 'celebration-sub' }, [`You focused for ${formatDuration(report.focusedMs, { short: true })}. Great job!`])
      ])
    ]);
    document.body.appendChild(overlay);
    celebrateWithStickers(overlay, { count: 16, durationMs: 1700 });
    // Sound is triggered once, from background.js, the moment the mission
    // lands in history — not from here, to avoid a double-chime if both fired.
    setTimeout(() => { overlay.remove(); resolve(); }, 1900);
  });
}

// ---------------------------------------------------------------------------
// 4. Mission Summary — full post-mission report
// ---------------------------------------------------------------------------

async function renderSummaryView(mission) {
  stopTicking();

  const report = computeMissionReport(mission, mission.endTime);
  const isAbandoned = mission.status === MISSION_STATUS.ABANDONED;
  const pctLabel = report.focusPct === null ? 'N/A' : `${Math.round(report.focusPct)}%`;

  if (!isAbandoned) {
    await runCelebration(report);
  }

  const doneBtn = el('button', { type: 'button', class: 'btn btn-primary btn-block' }, ['Done']);
  const analyticsBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-block' }, ['View Analytics']);
  const replayLink = el('button', { type: 'button', class: 'abandon-link' }, ['\u25B6 Replay this mission']);

  doneBtn.addEventListener('click', () => { lastCompletedMission = null; renderStartForm(); });
  analyticsBtn.addEventListener('click', () => openOrFocusExtensionPage(DASHBOARD_PATH, '?view=analytics'));
  replayLink.addEventListener('click', () => openOrFocusExtensionPage(REPLAY_PATH, `?missionId=${encodeURIComponent(mission.id)}`));

  const topSitesList = report.topSites.length
    ? el('ul', { class: 'summary-list' }, report.topSites.slice(0, 3).map((s) => el('li', {}, [`${s.category === CATEGORY.PRODUCTIVE ? '\u2705' : s.category === CATEGORY.DISTRACTING ? '\u26A0\uFE0F' : '\u25CF'} ${s.label}`])))
    : el('div', { class: 'summary-empty' }, ['No sites tracked']);

  const distractionsList = report.bosses.length
    ? el('ul', { class: 'summary-list' }, report.bosses.slice(0, 3).map((b) => el('li', {}, [
        el('span', {}, [`${b.emoji} ${b.label}`]),
        el('span', { class: 'summary-list-time mono' }, [formatDuration(b.ms, { short: true })])
      ])))
    : el('div', { class: 'summary-empty' }, ['None \u2014 nice and focused!']);

  const summaryCompanionSettings = await storage.getSettings();
  const summaryCompanion = buildCompanionWidget(
    summaryCompanionSettings.companionCharacter || 'cat',
    isAbandoned ? 'paused' : 'celebrating',
    { showLabel: false }
  );

  setChildren(viewRoot, [
    el('div', { class: 'summary-header' }, [
      el('div', {}, [
        el('div', { class: 'summary-title' }, [isAbandoned ? '\uD83D\uDCBE Mission Saved' : '\uD83C\uDF89 Mission Complete']),
        el('div', { class: 'summary-mission-name' }, [mission.name])
      ]),
      summaryCompanion
    ]),
    el('div', { class: 'summary-stat-grid' }, [
      el('div', { class: 'summary-stat-tile' }, [el('div', { class: 'eyebrow' }, ['\u23F1 Focus Time']), el('div', { class: 'mono summary-stat-value' }, [formatDuration(report.focusedMs, { short: true })])]),
      el('div', { class: 'summary-stat-tile' }, [el('div', { class: 'eyebrow' }, ['\uD83C\uDFAF Focus Score']), el('div', { class: 'mono summary-stat-value' }, [pctLabel])])
    ]),
    el('div', { class: 'summary-section' }, [
      el('div', { class: 'summary-section-title' }, ['\uD83D\uDCD6 Most Used Apps / Websites']),
      topSitesList
    ]),
    el('div', { class: 'summary-section' }, [
      el('div', { class: 'summary-section-title' }, ['\u26A0\uFE0F Distractions']),
      distractionsList
    ]),
    el('div', { class: 'summary-section' }, [
      el('div', { class: 'summary-section-title' }, ['\uD83D\uDCC8 Productivity Level']),
      el('div', { class: 'summary-productivity-value' }, [report.productivityLevel])
    ]),
    el('div', { class: 'summary-actions' }, [doneBtn, analyticsBtn]),
    replayLink
  ]);
}

// ---------------------------------------------------------------------------
// Crash recovery — "Welcome Back" prompt, shown at most once per restart
// ---------------------------------------------------------------------------

async function checkCrashRecovery() {
  const flag = await storage.getCrashRecoveryFlag();
  if (!flag) return;
  await storage.clearCrashRecoveryFlag();

  const mission = await storage.getCurrentMission();
  if (!mission || mission.id !== flag.missionId) return; // already resolved some other way

  const choice = await showModal({
    icon: '\uD83D\uDC4B',
    title: 'Welcome Back',
    message: `You had an unfinished mission ("${mission.name}"). Would you like to continue?`,
    dismissValue: 'resume',
    actions: [
      { label: '\u25B6 Resume', value: 'resume', variant: 'primary' },
      { label: 'Discard', value: 'discard', variant: 'danger' }
    ]
  });
  if (choice === 'discard') {
    await missionService.discardMission();
    lastCompletedMission = null;
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function refresh() {
  const mission = await storage.getCurrentMission();
  if (mission && mission.status === MISSION_STATUS.ACTIVE) {
    lastCompletedMission = null;
    renderLiveView(mission);
    return;
  }
  if (mission && mission.status === MISSION_STATUS.PAUSED) {
    lastCompletedMission = null;
    renderPausedView(mission);
    return;
  }
  if (lastCompletedMission) {
    const toShow = lastCompletedMission;
    lastCompletedMission = null; // consume it — summary re-renders won't re-trigger the celebration
    await renderSummaryView(toShow);
    return;
  }
  renderStartForm();
}

// queueRefresh() is triggered from several places that can fire within
// milliseconds of each other for the *same* event — a button handler that
// just awaited missionService.endMission()/pauseMission()/etc, the
// chrome.storage change listener reacting to the write that action just
// made, AND the 1s status-polling intervals below. Queuing calls so they
// run strictly one-after-another (instead of concurrently corrupting each
// other's render) fixes simple double-renders, but it does NOT fix
// ordering: chrome.storage.onChanged fires asynchronously and is not
// guaranteed to happen after the awaited action's promise resolves back to
// the button handler. That meant the storage listener could enqueue its
// refresh() *before* the button handler got a chance to set
// lastCompletedMission — refresh() would run, see no current mission and no
// lastCompletedMission yet, and briefly render the Start form, THEN the
// button handler's own refresh would run and correct it to the Mission
// Summary. That flash was the real "blinking" on End Mission.
//
// Fix: suppressAutoRefresh mutes every *automatic* trigger (storage
// listener + polling intervals) for the duration of a user-initiated
// action. runMissionAction() wraps every button handler so the mutation AND
// any related state (like lastCompletedMission) happen with automatic
// refreshes muted, then explicitly queues exactly one refresh once
// everything is set.
let refreshQueue = Promise.resolve();
let suppressAutoRefresh = false;

function queueRefresh() {
  refreshQueue = refreshQueue.then(refresh).catch((err) => console.warn('StudyVerse popup refresh error', err));
  return refreshQueue;
}

/** Same as queueRefresh(), but a no-op while a user-initiated action is in flight — for automatic triggers only. */
function autoQueueRefresh() {
  if (suppressAutoRefresh) return refreshQueue;
  return queueRefresh();
}

/**
 * Wraps a user-initiated mission mutation (End, Pause, Resume, Cancel...).
 * Mutes automatic refreshes for the duration of `action`, so nothing can
 * render mid-mutation before the handler has set whatever local state
 * (like lastCompletedMission) the correct render depends on. Always ends
 * with exactly one authoritative refresh.
 */
async function runMissionAction(action) {
  suppressAutoRefresh = true;
  try {
    await action();
  } finally {
    suppressAutoRefresh = false;
  }
  return queueRefresh();
}

missionService.subscribeCurrentMission(() => { autoQueueRefresh(); });

// Keyboard shortcuts: P = pause/resume, E = end mission. Ignored while
// typing in a field, or while a modal (shared/modal.js) is open on top —
// its own keydown handler owns Enter/Escape in that case.
document.addEventListener('keydown', async (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || document.querySelector('.modal-backdrop')) return;

  const mission = await storage.getCurrentMission();
  if (!mission) return;

  if (e.key.toLowerCase() === 'p' && (mission.status === MISSION_STATUS.ACTIVE || mission.status === MISSION_STATUS.PAUSED)) {
    if (mission.status === MISSION_STATUS.PAUSED) await runMissionAction(() => missionService.resumeMission());
    else await runMissionAction(() => missionService.pauseMission());
  } else if (e.key.toLowerCase() === 'e' && (mission.status === MISSION_STATUS.ACTIVE || mission.status === MISSION_STATUS.PAUSED)) {
    await runMissionAction(async () => {
      chrome.runtime.sendMessage({ type: 'MISSION_ENDING_SOON' });
      lastCompletedMission = await missionService.endMission();
    });
  }
});

(async () => {
  await checkCrashRecovery();
  await queueRefresh();
})();
