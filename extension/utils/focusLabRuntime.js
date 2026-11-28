// utils/focusLabRuntime.js
// Focus Lab's background half. Imported by background.js; it is the ONLY place that
// persists Focus Lab state. Responsibilities:
//   • serialise every FOCUS_LAB_ACT message through one queue (no lost updates)
//   • schedule an alarm for the exact end of each phase so timers finish with the
//     dashboard closed, plus a 1-minute safety tick that also refreshes the badge
//   • notifications, toolbar badge, ticking sound (offscreen), distraction blocking
//     hook, presence sharing and category-ranking sync

import * as storage from './storage.js';
import { STORAGE_KEYS } from './constants.js';
import * as L from './focusLab.js';
import { applyAction } from './focusLabActions.js';
import * as api from '../shared/api.js';

const PHASE_ALARM = 'focusLabPhaseEnd';
const TICK_ALARM = 'focusLabTick';
const K_LAB = STORAGE_KEYS.FOCUS_LAB;
const K_SESS = STORAGE_KEYS.FOCUS_SESSIONS;
let queue = Promise.resolve();
let lastPresence = '';

async function load() {
  const r = await chrome.storage.local.get([K_LAB, K_SESS]);
  return { lab: L.normalizeLab(r[K_LAB]), sessions: Array.isArray(r[K_SESS]) ? r[K_SESS] : [] };
}
async function save(state, dirtySessions) {
  const items = { [K_LAB]: state.lab };
  if (dirtySessions) items[K_SESS] = state.sessions;
  await chrome.storage.local.set(items);
}

export function runFocusAction(name, payload) {
  const job = queue.then(async () => {
    try {
      if (name === 'resetStats') await storage.createLocalBackup('Before study-stats reset');
      const state = await load();
      const before = JSON.stringify(state.lab);
      const out = applyAction(state, name, payload || {}, Date.now());
      // Skip no-op writes (the 1-minute safety tick) so open dashboards don't repaint for nothing.
      if (out.dirtySessions || JSON.stringify(state.lab) !== before) await save(state, out.dirtySessions);
      await afterChange(state, out, name);
      return { ok: true, result: out.result };
    } catch (err) {
      return { ok: false, error: err?.message || 'That did not work.' };
    }
  });
  queue = job.catch(() => {});
  return job;
}

// ---------------------------------------------------------------- effects ---
async function afterChange(state, out, name) {
  const { lab } = state;
  const d = L.describeActive(lab, Date.now());
  await scheduleAlarm(d);
  await refreshBadge(lab, d);
  syncTick(lab, d).catch(() => {});
  if (out.events?.includes('work_done')) notify('Session complete 🎉', d?.phase === 'break' ? 'Nice work — break time.' : 'Nice work. Extend, take a break, or finish.');
  else if (out.events?.includes('break_done')) notify('Break over', d?.phase === 'work' ? 'Next study block started.' : 'Ready when you are.');
  if (out.sessionAdded) syncStudyDaily(state).catch(() => {});
  pushPresence(lab, d).catch(() => {});
}

async function scheduleAlarm(d) {
  await chrome.alarms.clear(PHASE_ALARM);
  if (!d) return;
  if (d.phase === 'prompt') await chrome.alarms.create(PHASE_ALARM, { when: Date.now() + d.remainingMs + 500 });
  else if (!d.paused) await chrome.alarms.create(PHASE_ALARM, { when: Date.now() + d.remainingMs + 300 });
}

async function refreshBadge(lab, d) {
  try {
    const flag = (await chrome.storage.session?.get('flBadge'))?.flBadge;
    const show = d && d.phase !== 'prompt' && !lab.prefs.stayAway;
    if (show) {
      await chrome.action.setBadgeText({ text: `${Math.max(1, Math.ceil(d.remainingMs / L.MIN))}${d.phase === 'break' ? '☕' : 'm'}` });
      await chrome.action.setBadgeBackgroundColor({ color: d.phase === 'break' ? '#14A97B' : '#4F7CFF' });
      await chrome.storage.session?.set({ flBadge: true });
    } else if (flag) {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.storage.session?.set({ flBadge: false });
    }
  } catch { /* badge is cosmetic */ }
}

function notify(title, message) {
  chrome.notifications.create(`focuslab-${Date.now()}`, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message, priority: 1, silent: true }).catch?.(() => {});
}

async function ensureOffscreen() {
  try {
    if (await chrome.offscreen.hasDocument?.()) return;
    await chrome.offscreen.createDocument({ url: chrome.runtime.getURL('offscreen/offscreen.html'), reasons: ['AUDIO_PLAYBACK'], justification: 'Play the study timer tick and alerts.' });
  } catch { /* already exists */ }
}
async function syncTick(lab, d) {
  const on = !!(d && d.phase === 'work' && !d.paused && lab.prefs.tick !== 'off' && lab.prefs.tickVolume > 0);
  if (on) await ensureOffscreen();
  else if (!(await chrome.offscreen.hasDocument?.())) return;
  chrome.runtime.sendMessage({ type: 'FOCUS_TICK', on, style: lab.prefs.tick, volume: lab.prefs.tickVolume }).catch(() => {});
}

// ------------------------------------------------------------ blocking/etc ---
/** True while a Focus Lab work phase is running and the person opted into blocking. */
export async function isFocusLabBlocking() {
  const { lab } = await load();
  return !!(lab.active && lab.active.phase === 'work' && lab.prefs.blockDistractions);
}
/** True during a work phase when Stay Away mode is on (silences reminders and badges). */
export async function isStayAwayActive() {
  const { lab } = await load();
  return !!(lab.active && lab.active.phase === 'work' && lab.prefs.stayAway);
}

async function syncStudyDaily(state) {
  if (!(await api.isSignedIn())) return;
  await api.pushStudyDaily(L.buildCategoryDaily(state.lab, state.sessions, 35));
}

async function pushPresence(lab, d) {
  if (!lab.prefs.sharePresence) {
    if (lastPresence) { lastPresence = ''; if (await api.isSignedIn()) await api.setStudyStatus(null); }
    return;
  }
  if (!(await api.isSignedIn())) return;
  const working = d && d.phase === 'work' && !d.paused;
  const project = working ? L.getProject(lab, d.projectId) : null;
  const cat = project ? L.CATEGORIES.find((c) => c.id === L.rootOf(lab, project.id)?.category) : null;
  const status = working ? { label: lab.prefs.shareProjectNames ? L.pathLabel(lab, project.id) : `${cat?.emoji || '📚'} ${cat?.label || 'Studying'}`, endsAt: Date.now() + d.remainingMs, strict: d.strict } : null;
  const sig = JSON.stringify(status && { l: status.label });
  if (sig === lastPresence && working) return; // re-push only on change (server TTL is refreshed by the tick alarm)
  lastPresence = working ? sig : '';
  await api.setStudyStatus(status);
}

// -------------------------------------------------------------------- init ---
export function initFocusLab() {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'FOCUS_LAB_ACT') return false;
    runFocusAction(msg.name, msg.payload).then(sendResponse);
    return true; // async response
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === PHASE_ALARM || alarm.name === TICK_ALARM) {
      runFocusAction('advance').then(async () => {
        if (alarm.name === TICK_ALARM) { const { lab } = await load(); const d = L.describeActive(lab, Date.now()); await refreshBadge(lab, d); if (d?.phase === 'work') lastPresence = ''; pushPresence(lab, d).catch(() => {}); }
      });
    }
  });
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
  // Service worker (re)start: settle anything that finished while we were asleep, restore badge/tick/alarm.
  runFocusAction('advance');
}
