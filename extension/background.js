// background.js (MV3 service worker, type: "module")
//
// Responsibility: the ONLY place that writes mission.events / mission.activeSegment.
// Popup/dashboard/replay only ever read mission data or flip mission.status
// (start/end/abandon) via missionService — they never touch events or
// activeSegment directly. That single-writer rule is what keeps tab
// tracking correct even when three different pages might be open at once.
//
// Design note: MV3 service workers can be killed and restarted between any
// two events. So every handler below re-reads currentMission from
// chrome.storage.local at the top (never trusts in-memory state across
// events) and writes the full updated mission back at the end. That makes
// every handler idempotent and safe to "wake up cold" for.

import * as storage from './utils/storage.js';
import * as missionService from './utils/missionService.js';
import { classify, getDomain, findMatchingRule } from './utils/classifier.js';
import { computeLiveSnapshot, computeMissionReport, formatDuration, computeTodayFocus } from './utils/analytics.js';
import { shouldBlockUrlFull } from './utils/blockEngine.js';
import { applyMissionCompletion } from './utils/gamification.js';
import * as cloudSync from './shared/cloudSync.js';
import { initFocusLab, isFocusLabBlocking, isStayAwayActive } from './utils/focusLabRuntime.js';
import { dayKey as habitDayKey, computeStreak, isScheduledDay } from './utils/habits.js';
import {
  MISSION_STATUS, CATEGORY, ALARM_NAME, HEARTBEAT_PERIOD_MINUTES, BLOCKED_PATH,
  BLOCKING_ALARM_NAME, BLOCKING_SWEEP_PERIOD_MINUTES, BADGES,
  HABIT_REMINDER_ALARM_NAME, HABIT_REMINDER_HOUR
} from './utils/constants.js';

const ICON = 'icons/icon128.png';
const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');
const BLOCKED_URL = chrome.runtime.getURL(BLOCKED_PATH);

// ---------------------------------------------------------------------------
// Blocking engine hookup
// ---------------------------------------------------------------------------

/** Redirects `tabId` to the blocked page, carrying enough info to render it and to bounce back after unlock. */
function redirectToBlockedPage(tabId, originalUrl, domain, reason) {
  const params = new URLSearchParams({ url: originalUrl, domain, reason });
  chrome.tabs.update(tabId, { url: `${BLOCKED_URL}?${params.toString()}` }).catch(() => {});
}

/** True if a mission is currently running AND the person has opted into auto-blocking during missions. */
async function isMissionFocusActive() {
  const [settings, currentMission, focusLabBlocking] = await Promise.all([storage.getSettings(), storage.getCurrentMission(), isFocusLabBlocking()]);
  // Focus Lab study timers can opt into the same enforcement (Timer settings → "Block distracting sites").
  return !!(focusLabBlocking || (settings.autoBlockDuringMissions && currentMission && currentMission.status === MISSION_STATUS.ACTIVE));
}

/** Checks one navigation event against the current blocking config and redirects if it should be blocked. */
async function evaluateNavigation(tabId, url) {
  if (!url || url.startsWith(BLOCKED_URL) || url.startsWith(chrome.runtime.getURL(''))) return;
  const [blocking, student, missionFocusActive] = await Promise.all([
    storage.getBlocking(), storage.getStudent(), isMissionFocusActive()
  ]);
  if (!blocking.enabled && !student.studyModeEnabled && !missionFocusActive) return;
  const { blocked, domain, reason } = shouldBlockUrlFull(url, { blocking, student, missionFocusActive }, new Date());
  if (blocked) redirectToBlockedPage(tabId, url, domain, reason);
}

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return; // main frame only
  evaluateNavigation(details.tabId, details.url).catch(() => {});
});

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) return; // SPA route changes (YouTube, Reddit, etc.)
  evaluateNavigation(details.tabId, details.url).catch(() => {});
});

/**
 * Sweeps every open tab and blocks any that just entered a scheduled block
 * window (or a newly-enabled block list) without needing a fresh navigation.
 * Called from the heartbeat alarm, so it self-corrects at most a minute late.
 */
async function sweepOpenTabsForBlocking() {
  const [blocking, student, missionFocusActive] = await Promise.all([
    storage.getBlocking(), storage.getStudent(), isMissionFocusActive()
  ]);
  if (!blocking.enabled && !student.studyModeEnabled && !missionFocusActive) return;
  const now = new Date();
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.url || !tab.id) continue;
    const { blocked, domain, reason } = shouldBlockUrlFull(tab.url, { blocking, student, missionFocusActive }, now);
    if (blocked) redirectToBlockedPage(tab.id, tab.url, domain, reason);
  }
}

/** Keeps the always-on blocking alarm running iff blocking, Study Mode, or active mission-focus enforcement is in play. */
async function syncBlockingAlarm() {
  const [blocking, student, missionFocusActive] = await Promise.all([
    storage.getBlocking(), storage.getStudent(), isMissionFocusActive()
  ]);
  if (blocking.enabled || student.studyModeEnabled || missionFocusActive) {
    await chrome.alarms.create(BLOCKING_ALARM_NAME, { periodInMinutes: BLOCKING_SWEEP_PERIOD_MINUTES });
    sweepOpenTabsForBlocking().catch(() => {});
  } else {
    await chrome.alarms.clear(BLOCKING_ALARM_NAME);
  }
}

storage.onStorageChange('blocking', () => {
  syncBlockingAlarm().catch(() => {});
});
storage.onStorageChange('student', () => {
  syncBlockingAlarm().catch(() => {});
});
storage.onStorageChange('settings', () => {
  syncBlockingAlarm().catch(() => {});
});
storage.onStorageChange('focusLab', () => {
  syncBlockingAlarm().catch(() => {});
});
initFocusLab();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === BLOCKING_ALARM_NAME) sweepOpenTabsForBlocking().catch(() => {});
});

// Messages from blocked/blocked.js: challenge verification + temporary unlock grants.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'BLOCKING_REQUEST_UNLOCK') {
    (async () => {
      const blocking = await storage.getBlocking();
      const domain = message.domain;
      const minutes = blocking.challenge.overrideMinutes || 5;
      if (blocking.strictMode) {
        sendResponse({ ok: false, error: 'Strict mode is on — this site stays locked until the schedule ends.' });
        return;
      }
      blocking.overrides = blocking.overrides || {};
      blocking.overrides[domain] = Date.now() + minutes * 60 * 1000;
      await storage.setBlocking(blocking);
      sendResponse({ ok: true, unlockedForMinutes: minutes });
    })();
    return true; // keep sendResponse alive for the async work above
  }
  if (message?.type === 'BLOCKING_GET_CONFIG') {
    (async () => {
      const blocking = await storage.getBlocking();
      sendResponse({ blocking });
    })();
    return true;
  }

  if (message?.type === 'PLAY_COMPLETION_SOUND' && sender.url && sender.url.startsWith('chrome-extension://')) {
    // Only trusted extension pages (dashboard Settings preview) reach this branch —
    // content scripts' sender.url is always the host page's http(s) URL, never this.
    (async () => {
      try {
        const sound = message.sound || 'chime';
        if (sound === 'none') { sendResponse({ ok: true }); return; }
        await ensureOffscreenDocument();
        chrome.runtime.sendMessage({ type: 'PLAY_COMPLETION_SOUND', sound, customSoundDataUrl: message.customSoundDataUrl || null });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message?.type === 'AMBIENT_SET' && sender.url && sender.url.startsWith('chrome-extension://')) {
    (async () => {
      try {
        await ensureOffscreenDocument();
        chrome.runtime.sendMessage({ type: 'AMBIENT_SET', sound: message.sound, volume: message.volume });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message?.type === 'AMBIENT_STOP_ALL' && sender.url && sender.url.startsWith('chrome-extension://')) {
    chrome.runtime.sendMessage({ type: 'AMBIENT_STOP_ALL' });
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'MISSION_ENDING_SOON' && sender.url && sender.url.startsWith('chrome-extension://')) {
    // Fired by popup.js/dashboard.js the instant someone taps End — plays
    // the completion sound right away instead of waiting on the
    // write-to-storage -> onChanged -> compute-report round trip that
    // normally triggers it. That round trip is what made the sound feel
    // laggy/disconnected from the tap. The later missionHistory listener
    // still fires (for the notification + gamification), it just skips
    // re-playing the sound via the same dedup set the Time's Up prompt uses.
    (async () => {
      const mission = await storage.getCurrentMission();
      if (mission) {
        playCompletionSound().catch(() => {});
        timesUpSoundPlayedFor.add(mission.id);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  // --- Floating mini-timer (content script) actions --------------------------
  // The content script can't import ES modules or call missionService
  // directly, so it messages here instead — background.js does the real work.
  if (message?.type === 'MINI_TIMER_PAUSE') {
    missionService.pauseMission().then(() => sendResponse({ ok: true })).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (message?.type === 'MINI_TIMER_RESUME') {
    missionService.resumeMission().then(() => sendResponse({ ok: true })).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (message?.type === 'MINI_TIMER_END') {
    (async () => {
      const mission = await storage.getCurrentMission();
      if (mission) {
        playCompletionSound().catch(() => {});
        timesUpSoundPlayedFor.add(mission.id);
      }
      try {
        await missionService.endMission();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
  if (message?.type === 'MINI_TIMER_EXPAND') {
    // Opens the full popup UI in a small standalone window — more reliable
    // than chrome.action.openPopup(), which requires a same-stack user
    // gesture that's lost once it crosses the content-script -> background
    // message boundary.
    chrome.windows.create({
      url: chrome.runtime.getURL('popup/popup.html'),
      type: 'popup',
      width: 380,
      height: 560
    }).then(() => sendResponse({ ok: true })).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return undefined;
});

// ---------------------------------------------------------------------------
// Instant distraction alert helpers (notification + badge + sound)
// ---------------------------------------------------------------------------

/**
 * Fires the moment the active segment switches TO a distracting site.
 * Only triggers when the *previous* segment was NOT distracting (or there
 * was no segment), so switching between two distracting tabs doesn't spam.
 * A 90-second cooldown per domain stops repeated alerts if you switch away
 * and back quickly.
 */
async function handleDistractingAlert(mission, prevCategory) {
  if (await isStayAwayActive()) return; // Focus Lab "Stay Away": no badges or alerts during a work phase
  const seg = mission.activeSegment;

  if (!seg || seg.category !== CATEGORY.DISTRACTING) {
    // Cleared to non-distracting — reset badge
    chrome.action.setBadgeText({ text: '' });
    return;
  }

  // Always keep the badge lit while on a distracting site
  chrome.action.setBadgeText({ text: '!' });
  chrome.action.setBadgeBackgroundColor({ color: '#FF3D8F' });

  // Only show the alert when *entering* a distracting site (not while staying on one)
  if (prevCategory === CATEGORY.DISTRACTING) return;

  const settings = await storage.getSettings();
  if (!settings.notificationsEnabled) return;

  // Per-domain cooldown: don't re-alert the same domain within 90 seconds
  const cooldownKey = `distract_last_${seg.domain}`;
  const stored = await storage.getRaw(cooldownKey);
  const lastAlert = stored ? Number(stored) : 0;
  if (Date.now() - lastAlert < 90_000) return;
  await storage.setRaw(cooldownKey, String(Date.now()));

  const siteLabel = seg.classKey || seg.domain;
  notify(
    `distract_enter_${Date.now()}`,
    '\u26A0\uFE0F Distraction Detected',
    `You opened "${siteLabel}" during your mission. Stay on course!`
  );

  // Play the two-tone alert via the offscreen document
  await playAlertSound();
}

async function playAlertSound() {
  try {
    await ensureOffscreenDocument();
    chrome.runtime.sendMessage({ type: 'PLAY_ALERT_SOUND' });
  } catch (err) {
    // Offscreen API or audio failed — non-fatal
    console.warn('StudyVerse: alert sound error', err);
  }
}

/** Plays the user's configured completion sound (None / Soft Chime / Bell / Custom). */
// Mission IDs that already got their completion sound played early, via the
// "Time's Up!" prompt below — so the later missionHistory listener (which
// fires whenever a mission is actually closed out) doesn't ring it twice.
const timesUpSoundPlayedFor = new Set();

/** Starts/updates every ambient sound the person has a volume set for. Called when a mission starts or resumes. */
async function applyAmbientMix() {
  try {
    const settings = await storage.getSettings();
    const mix = settings.ambientMix || {};
    const anyOn = Object.values(mix).some((v) => v > 0);
    if (!anyOn) return;
    await ensureOffscreenDocument();
    for (const [sound, volume] of Object.entries(mix)) {
      if (volume > 0) chrome.runtime.sendMessage({ type: 'AMBIENT_SET', sound, volume });
    }
  } catch (err) {
    console.warn('StudyVerse: ambient mix apply error', err);
  }
}

/** Stops every ambient sound. Called when a mission pauses or ends. */
function stopAmbientMix() {
  chrome.runtime.sendMessage({ type: 'AMBIENT_STOP_ALL' });
}

async function playCompletionSound() {
  try {
    const settings = await storage.getSettings();
    const sound = settings.notificationSound || 'chime';
    if (sound === 'none') return;
    await ensureOffscreenDocument();
    chrome.runtime.sendMessage({
      type: 'PLAY_COMPLETION_SOUND',
      sound,
      customSoundDataUrl: sound === 'custom' ? settings.customSoundDataUrl : null
    });
  } catch (err) {
    console.warn('StudyVerse: completion sound error', err);
  }
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!contexts.length) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play mission alert / completion sounds'
    });
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

async function getActiveMissionIfRunning() {
  const mission = await storage.getCurrentMission();
  return mission && mission.status === MISSION_STATUS.ACTIVE ? mission : null;
}

/** Same as above but also returns a PAUSED mission — used by pause/resume bookkeeping and crash recovery. */
async function getActiveOrPausedMission() {
  const mission = await storage.getCurrentMission();
  return mission && (mission.status === MISSION_STATUS.ACTIVE || mission.status === MISSION_STATUS.PAUSED) ? mission : null;
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: ICON,
    title,
    message,
    priority: 2,
    // The OS plays its own default "ding" for every notification unless told
    // not to — that was the "buzzer" firing on top of our configured
    // completion sound. We already play our own sound deliberately, so mute
    // the built-in one everywhere.
    silent: true
  });
}

/** Closes mission.activeSegment (if any) into mission.events at time `endTime`. Mutates and returns mission. */
function closeActiveSegment(mission, endTime) {
  if (mission.activeSegment) {
    mission.events.push({
      ...mission.activeSegment,
      endTime,
      duration: Math.max(0, endTime - mission.activeSegment.startTime)
    });
    mission.activeSegment = null;
  }
  return mission;
}

/** Opens a new mission.activeSegment for the given tab. Mutates and returns mission. */
async function openSegmentForTab(mission, tab) {
  if (!tab || !tab.url) return mission;
  const classification = await storage.getClassification();
  const domain = getDomain(tab.url);
  const category = classify(tab.url, classification);

  // classKey is the most specific rule that produced this category — e.g.
  // "youtube.com/shorts" rather than just "youtube.com" — so the Boss
  // System and timeline can tell Shorts apart from regular YouTube even
  // though both share the same bare domain (and same favicon).
  let classKey = domain;
  if (category === CATEGORY.DISTRACTING) {
    classKey = findMatchingRule(tab.url, classification.distracting);
  } else if (category === CATEGORY.PRODUCTIVE) {
    classKey = findMatchingRule(tab.url, classification.productive);
  }

  mission.activeSegment = {
    tabId: tab.id,
    url: tab.url,
    domain,
    classKey,
    title: tab.title || domain,
    category,
    startTime: Date.now()
  };
  return mission;
}

/**
 * The core re-entrant routine: close whatever segment was open, then open a
 * fresh one for `tab` (or leave things paused if there's no valid tab —
 * e.g. the browser lost focus entirely). Always reads + writes storage
 * fresh so it's safe no matter how the service worker's lifecycle behaves.
 */
async function switchSegment(tab) {
  const mission = await getActiveMissionIfRunning();
  if (!mission) return;

  // Capture the previous category BEFORE closing (used to decide whether to alert)
  const prevCategory = mission.activeSegment?.category ?? null;

  const now = Date.now();
  closeActiveSegment(mission, now);
  if (tab && tab.url) {
    await openSegmentForTab(mission, tab);
  }
  await storage.setCurrentMission(mission);

  // Fire instant distraction alert AFTER storage is written (non-blocking)
  handleDistractingAlert(mission, prevCategory).catch(() => {});
}

/** Pauses tracking (closes the active segment, opens nothing) — used when the browser loses focus. */
async function pauseTracking() {
  const mission = await getActiveMissionIfRunning();
  if (!mission) return;
  closeActiveSegment(mission, Date.now());
  await storage.setCurrentMission(mission);
  chrome.action.setBadgeText({ text: '' });
}

// ---------------------------------------------------------------------------
// Tab + window event listeners (registered at top level, required for MV3)
// ---------------------------------------------------------------------------

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    await switchSegment(tab);
  } catch (err) {
    // Tab may have closed already; nothing to track.
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!tab.active) return;

  if (changeInfo.url) {
    // Same-tab navigation (typed URL, clicked link, SPA route change with a real URL change).
    await switchSegment(tab);
    return;
  }

  if (changeInfo.title) {
    // Title finished loading for the page we're already tracking — patch it in place,
    // no new segment, no notification side effects.
    const mission = await getActiveMissionIfRunning();
    if (mission?.activeSegment && mission.activeSegment.tabId === tabId) {
      mission.activeSegment.title = changeInfo.title;
      await storage.setCurrentMission(mission);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const mission = await getActiveMissionIfRunning();
  if (mission?.activeSegment && mission.activeSegment.tabId === tabId) {
    // The tab we were tracking just disappeared (closed window, etc). Pause
    // rather than guess — onActivated/onFocusChanged will resume tracking
    // as soon as a real tab gains focus.
    await pauseTracking();
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    // Chrome itself lost OS focus — user is away from the browser entirely.
    await pauseTracking();
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    await switchSegment(tab);
  } catch (err) {
    // No active tab in this window (e.g. devtools-only window) — ignore.
  }
});

// ---------------------------------------------------------------------------
// Mission lifecycle reactions (driven entirely by storage changes — nobody
// has to message background.js to tell it a mission started or ended)
// ---------------------------------------------------------------------------

storage.onStorageChange('currentMission', async (changes) => {
  const { oldValue, newValue } = changes.currentMission;

  const startedNow = newValue?.status === MISSION_STATUS.ACTIVE && (!oldValue || oldValue.id !== newValue.id);
  const pausedNow = newValue?.status === MISSION_STATUS.PAUSED && oldValue?.status === MISSION_STATUS.ACTIVE && oldValue.id === newValue.id;
  const resumedNow = newValue?.status === MISSION_STATUS.ACTIVE && oldValue?.status === MISSION_STATUS.PAUSED && oldValue.id === newValue.id;
  const endedNow = (!newValue || (newValue.status !== MISSION_STATUS.ACTIVE && newValue.status !== MISSION_STATUS.PAUSED))
    && (oldValue?.status === MISSION_STATUS.ACTIVE || oldValue?.status === MISSION_STATUS.PAUSED);

  if (startedNow) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: HEARTBEAT_PERIOD_MINUTES });
    const settings = await storage.getSettings();
    if (settings.notificationsEnabled) {
      notify(`launch_${newValue.id}`, '\uD83D\uDE80 Mission Started', `"${newValue.name}" is underway. Stay on course.`);
    }
    if (settings.autoBlockDuringMissions) {
      syncBlockingAlarm().catch(() => {});
    }
    // Pre-warm the offscreen audio document now rather than waiting until the
    // mission actually completes. chrome.offscreen.createDocument() can take
    // a noticeable beat (especially right after the MV3 service worker was
    // woken from idle), and that beat was landing squarely between tapping
    // "End" and hearing the completion sound, making it feel disconnected
    // from the tap ("it rang on its own"). Creating it here means it's
    // already alive by the time completion actually fires.
    ensureOffscreenDocument().catch(() => {});
    applyAmbientMix().catch(() => {});
    // Seed the very first segment from whatever tab is currently focused.
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab) await switchSegment(tab);
    } catch (err) {
      /* no active tab available yet */
    }
  }

  if (pausedNow) {
    // Close out whatever segment was open — no tracking while paused. This is
    // the one place outside switchSegment/pauseTracking that touches
    // activeSegment, so it re-reads+writes fresh rather than trusting newValue.
    const mission = await getActiveOrPausedMission();
    if (mission && mission.status === MISSION_STATUS.PAUSED && mission.activeSegment) {
      closeActiveSegment(mission, Date.now());
      await storage.setCurrentMission(mission);
    }
    chrome.action.setBadgeText({ text: '' });
    stopAmbientMix();
    const settings = await storage.getSettings();
    if (settings.notificationsEnabled) {
      notify(`paused_${newValue.id}_${newValue.pausedAt}`, '\u23F8\uFE0F Mission Paused', `"${newValue.name}" is paused. Resume whenever you're ready.`);
    }
  }

  if (resumedNow) {
    const settings = await storage.getSettings();
    if (settings.notificationsEnabled) {
      notify(`resumed_${newValue.id}_${Date.now()}`, '\u25B6\uFE0F Mission Resumed', `"${newValue.name}" is back underway.`);
    }
    applyAmbientMix().catch(() => {});
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab) await switchSegment(tab);
    } catch (err) {
      /* no active tab available yet */
    }
  }

  if (endedNow) {
    await chrome.alarms.clear(ALARM_NAME);
    chrome.action.setBadgeText({ text: '' });
    stopAmbientMix();
    syncBlockingAlarm().catch(() => {}); // mission-focus enforcement may need to switch off now

    // The only ended-without-a-history-entry path is an explicit Discard —
    // missionService.discardMission() leaves this breadcrumb right before
    // clearing currentMission (see utils/missionService.js).
    const discardedId = await storage.getRaw('lastDiscardedMissionId');
    if (discardedId && oldValue && discardedId === oldValue.id) {
      await storage.setRaw('lastDiscardedMissionId', '');
      const settings = await storage.getSettings();
      if (settings.notificationsEnabled) {
        notify(`discarded_${oldValue.id}`, '\uD83D\uDDD1\uFE0F Mission Discarded', `"${oldValue.name}" was discarded without saving.`);
      }
    }
  }
});

storage.onStorageChange('missionHistory', async (changes) => {
  const { oldValue, newValue } = changes.missionHistory;
  const oldLen = oldValue?.length || 0;
  const newLen = newValue?.length || 0;
  if (newLen <= oldLen) return; // not a new completion (e.g. trimmed/cleared)

  const finished = newValue[newLen - 1];
  const settings = await storage.getSettings();

  if (finished.status === MISSION_STATUS.ABANDONED) {
    if (settings.notificationsEnabled) {
      notify(`done_${finished.id}`, '\uD83D\uDCBE Mission Saved', `"${finished.name}" was saved and ended early. Progress is safe in your history.`);
    }
    return;
  }

  const report = computeMissionReport(finished, finished.endTime);

  if (settings.notificationsEnabled) {
    const pctLabel = report.focusPct === null ? 'N/A' : `${Math.round(report.focusPct)}%`;
    notify(
      `done_${finished.id}`,
      'Deep Work Complete!',
      `You focused for ${formatDuration(report.focusedMs, { short: true })}. Focus Score: ${pctLabel}.`
    );
  }
  if (timesUpSoundPlayedFor.has(finished.id)) {
    // Already played when the mission's timer naturally hit its target
    // (the "Time's Up!" prompt) — don't ring it again just because the
    // mission is now formally being closed out via Complete/manual End.
    timesUpSoundPlayedFor.delete(finished.id);
  } else {
    playCompletionSound().catch(() => {});
  }

  // Gamification always applies, regardless of notification settings.
  try {
    const gamification = await storage.getGamification();
    const result = applyMissionCompletion({ gamification, finishedMission: finished, report, fullHistory: newValue });
    await storage.setGamification(result.gamification);

    if (settings.notificationsEnabled) {
      if (result.leveledUp) {
        notify(`levelup_${finished.id}`, `\u2B06\uFE0F Level Up! Level ${result.newLevel}`, `You earned ${result.xpGained} XP and ${result.coinsGained} coins from that mission.`);
      }
      for (const badgeId of result.newBadges) {
        const badge = BADGES.find((b) => b.id === badgeId);
        if (badge) notify(`badge_${badgeId}_${finished.id}`, `${badge.emoji} Badge Unlocked: ${badge.label}`, badge.desc);
      }
    }
  } catch (err) {
    console.warn('StudyVerse: gamification update failed', err);
  }
});

// ---------------------------------------------------------------------------
// Heartbeat alarm: overtime + boss-alert notifications. Also the safety net
// that keeps the service worker waking up roughly once a minute while a
// mission is active, even if the user never switches tabs.
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;

  sweepOpenTabsForBlocking().catch(() => {});
  checkPomodoroCompletion().catch(() => {});

  const mission = await getActiveOrPausedMission();
  if (!mission) {
    await chrome.alarms.clear(ALARM_NAME);
    return;
  }

  const settings = await storage.getSettings();
  const now = Date.now();
  let mutated = false;
  mission.lastNotified = mission.lastNotified || { overtimeSent: false, bossAlertSegmentKey: null, pausedReminderSent: false, breakSuggested: false };

  // --- Paused-too-long reminder (only relevant while actually paused) --------
  if (mission.status === MISSION_STATUS.PAUSED) {
    const pausedMinutes = mission.pausedAt ? (now - mission.pausedAt) / 60000 : 0;
    const threshold = settings.pausedReminderMinutes || 15;
    if (settings.notificationsEnabled && !mission.lastNotified.pausedReminderSent && pausedMinutes >= threshold) {
      notify(
        `paused_reminder_${mission.id}_${mission.pausedAt}`,
        '\u23F8\uFE0F Still Paused',
        `"${mission.name}" has been paused for ${Math.round(pausedMinutes)} minutes. Resume when you're ready.`
      );
      mission.lastNotified.pausedReminderSent = true;
      mutated = true;
    }
    if (mutated) await storage.setCurrentMission(mission);
    return; // nothing else (overtime/boss/break) is meaningful while paused
  }

  const snapshot = computeLiveSnapshot(mission, now);

  if (settings.overtimeAlertsEnabled && !mission.lastNotified.overtimeSent && snapshot.elapsedMs >= snapshot.expectedMs) {
    // The mission's set duration just elapsed on its own (the person never
    // touched anything) — this is the "system-detected" completion moment,
    // as opposed to someone manually tapping End early. Treat it like a
    // real completion: play the sound right now, and offer real actions
    // (not just a passive FYI) via notification buttons, since Chrome
    // notifications support up to two.
    playCompletionSound().catch(() => {});
    timesUpSoundPlayedFor.add(mission.id);
    chrome.notifications.create(`timesup_${mission.id}`, {
      type: 'basic',
      iconUrl: ICON,
      title: '\u23F0 Time\u2019s Up!',
      message: `"${mission.name}" reached its ${mission.expectedDurationMinutes} min target. Complete it, or keep going?`,
      priority: 2,
      requireInteraction: true,
      silent: true, // we already played our own completion sound above
      buttons: [{ title: '\u2705 Complete Mission' }, { title: '\u2795 Extend 15 min' }]
    });
    mission.lastNotified.overtimeSent = true;
    mutated = true;
  }

  if (settings.notificationsEnabled && mission.activeSegment?.category === CATEGORY.DISTRACTING) {
    const segKey = String(mission.activeSegment.startTime);
    const segMinutes = (now - mission.activeSegment.startTime) / 60000;
    if (segMinutes >= settings.bossAlertThresholdMinutes && mission.lastNotified.bossAlertSegmentKey !== segKey) {
      notify(
        `boss_${segKey}`,
        '\uD83D\uDC09 Boss Alert',
        `${mission.activeSegment.domain} has stolen ${Math.round(segMinutes)} minutes. Return to base!`
      );
      mission.lastNotified.bossAlertSegmentKey = segKey;
      mutated = true;
    }
  }

  // --- Break suggestion after a long unbroken focus stretch -------------------
  if (settings.breakSuggestionEnabled && settings.breakSuggestionMinutes > 0 && !mission.lastNotified.breakSuggested
    && snapshot.elapsedMs >= settings.breakSuggestionMinutes * 60000) {
    if (settings.notificationsEnabled) {
      notify(
        `break_${mission.id}`,
        '\uD83C\uDF31 Great work!',
        `You've focused for ${settings.breakSuggestionMinutes} minutes. Consider taking a 5-minute break.`
      );
    }
    mission.lastNotified.breakSuggested = true;
    mission.breakSuggestionPending = true;
    mutated = true;
  }

  if (mutated) await storage.setCurrentMission(mission);
});

// ---------------------------------------------------------------------------
// Habit reminders — once a day, after HABIT_REMINDER_HOUR local time, nudge
// about any daily/weekday habit that's scheduled for today but not yet
// checked in. Checked every 15 min so it fires within that window without
// needing an exact-minute alarm (which MV3 alarms don't guarantee anyway).
// ---------------------------------------------------------------------------

async function checkHabitReminder() {
  if (await isStayAwayActive()) return;
  const settings = await storage.getSettings();
  if (!settings.notificationsEnabled || !settings.habitRemindersEnabled) return;

  const now = new Date();
  if (now.getHours() < HABIT_REMINDER_HOUR) return;

  const todayKey = habitDayKey(now.getTime());
  if (settings.lastHabitReminderDate === todayKey) return; // already reminded today

  const habits = await storage.getHabits();
  const pending = habits.filter((h) => isScheduledDay(h, now.getDay()) && !h.checkIns[todayKey]);

  // Always stamp today as "handled" once we've checked, even with zero
  // pending habits, so this doesn't re-run every 15 minutes for the rest of the day.
  settings.lastHabitReminderDate = todayKey;
  await storage.setSettings(settings);

  if (!pending.length) return;
  const names = pending.slice(0, 3).map((h) => h.name).join(', ');
  const more = pending.length > 3 ? ` +${pending.length - 3} more` : '';
  notify('habit-reminder', '🔁 Habits waiting on you', `Not yet checked in today: ${names}${more}`);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HABIT_REMINDER_ALARM_NAME) {
    checkHabitReminder().catch(() => {});
    checkGoalReminder().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Daily focus-goal reminder — same one-nudge-per-day pattern as habits,
// piggybacking on the same 15-min alarm rather than creating a new one.
// ---------------------------------------------------------------------------

async function checkGoalReminder() {
  if (await isStayAwayActive()) return;
  const settings = await storage.getSettings();
  if (!settings.notificationsEnabled || !settings.goalReminderEnabled || !settings.dailyFocusGoalMinutes) return;

  const now = new Date();
  if (now.getHours() < settings.goalReminderHour) return;

  const todayKey = habitDayKey(now.getTime());
  if (settings.lastGoalReminderDate === todayKey) return;

  const [history, currentMission] = await Promise.all([storage.getHistory(), storage.getCurrentMission()]);
  const liveMission = currentMission && currentMission.status === MISSION_STATUS.ACTIVE ? currentMission : null;
  const status = computeTodayFocus(history, liveMission, settings.dailyFocusGoalMinutes, now.getTime());

  settings.lastGoalReminderDate = todayKey;
  await storage.setSettings(settings);

  if (status.goalMet) return;
  const remaining = Math.max(0, settings.dailyFocusGoalMinutes - Math.round(status.focusedMs / 60000));
  notify('goal-reminder', '\uD83C\uDFAF Today\u2019s focus goal', `${remaining} min left to hit your ${settings.dailyFocusGoalMinutes}-min daily goal.`);
}

// ---------------------------------------------------------------------------
// Pomodoro completion backstop — the dashboard's own live tick handles this
// while it's open, but if it's closed when the timer ends, this catches it
// on the next heartbeat (mission is active whenever a pomodoro is relevant).
// ---------------------------------------------------------------------------

async function checkPomodoroCompletion() {
  const pomodoro = await storage.getPomodoro();
  if (!pomodoro.running || !pomodoro.endsAt) return;
  if (pomodoro.endsAt > Date.now()) return;

  await storage.setPomodoro({ ...pomodoro, running: false, endsAt: null });
  const settings = await storage.getSettings();
  if (settings.notificationsEnabled) {
    notify(`pomodoro-done-${pomodoro.endsAt}`, '\u23F0 Pomodoro complete', 'Take a short break, then start the next one.');
  }
}

// ---------------------------------------------------------------------------
// Startup / install bootstrapping
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  await storage.ensureDefaults();
  await syncBlockingAlarm();
  await chrome.alarms.create(HABIT_REMINDER_ALARM_NAME, { periodInMinutes: 15 });
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-pause-mission') return;
  const mission = await getActiveOrPausedMission();
  if (!mission) return;
  if (mission.status === MISSION_STATUS.PAUSED) {
    await missionService.resumeMission();
  } else {
    await missionService.pauseMission();
  }
});

// "Time's Up!" notification actions — Complete Mission / Extend 15 min.
chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  if (!notificationId.startsWith('timesup_')) return;
  chrome.notifications.clear(notificationId);
  const missionId = notificationId.slice('timesup_'.length);
  const mission = await storage.getCurrentMission();
  if (!mission || mission.id !== missionId) return; // already ended/changed since the prompt fired

  if (buttonIndex === 0) {
    // Complete Mission
    await missionService.endMission();
  } else if (buttonIndex === 1) {
    // Extend 15 min — push the target out and let the heartbeat re-alert once that elapses too.
    mission.expectedDurationMinutes = (mission.expectedDurationMinutes || 0) + 15;
    mission.lastNotified = mission.lastNotified || {};
    mission.lastNotified.overtimeSent = false;
    await storage.setCurrentMission(mission);
  }
});

// Clicking the notification body (not a button) opens the popup so Abort/Cancel is reachable too.
chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId.startsWith('timesup_')) return;
  chrome.notifications.clear(notificationId);
  chrome.windows.create({
    url: chrome.runtime.getURL('popup/popup.html'),
    type: 'popup',
    width: 380,
    height: 560
  }).catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  await storage.ensureDefaults();
  await syncBlockingAlarm();
  await chrome.alarms.create(HABIT_REMINDER_ALARM_NAME, { periodInMinutes: 15 });
  // If the browser restarted mid-mission, the old activeSegment's clock is
  // meaningless (every tab just reopened). Close it out at "now" and pick
  // up tracking on whatever tab is currently focused. Also flag this for the
  // popup's "Welcome Back" crash-recovery prompt, shown exactly once.
  const mission = await getActiveOrPausedMission();
  if (mission) {
    await storage.setCrashRecoveryFlag(mission.id);
    if (mission.status === MISSION_STATUS.ACTIVE) {
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: HEARTBEAT_PERIOD_MINUTES });
      closeActiveSegment(mission, Date.now());
      await storage.setCurrentMission(mission);
      try {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (tab) await switchSegment(tab);
      } catch (err) {
        /* no active tab yet */
      }
    } else {
      // Paused missions don't track anything, but the paused-reminder check
      // still needs the heartbeat alarm alive.
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: HEARTBEAT_PERIOD_MINUTES });
    }
  }
});


// ---------------------------------------------------------------------------
// Backend sync (v1.1). Entirely best-effort and silent: if the user isn't
// signed in, or the server is unreachable, nothing happens and local
// behaviour is unchanged. Finished missions are uploaded once so leaderboards
// and streaks work; an optional auto-backup keeps the cloud copy fresh.
// ---------------------------------------------------------------------------
let backendSyncRunning = false;
async function runBackendSync() {
  if (backendSyncRunning) return;
  backendSyncRunning = true;
  try {
    await cloudSync.pushFinishedMissions();
    const meta = await cloudSync.getCloudSyncMeta();
    if (meta.autoBackup) await cloudSync.backupToCloud();
  } catch (err) {
    // 409 conflict or offline: leave it for the user to resolve in the Cloud tab.
    console.debug('StudyVerse backend sync skipped:', err?.message || err);
  } finally {
    backendSyncRunning = false;
  }
}
storage.onStorageChange('missionHistory', () => { runBackendSync(); });
chrome.runtime.onStartup.addListener(() => { runBackendSync(); });
