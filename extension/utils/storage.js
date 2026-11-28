// utils/storage.js
// Thin, promise-based wrapper around chrome.storage.local.
// Nothing in this file knows about missions, tabs, or analytics — it only
// knows how to read and write the four keys defined in constants.js.
// Every other part of the extension (background, popup, dashboard, replay)
// goes through here, so storage.local is never touched directly elsewhere.

import {
  STORAGE_KEYS,
  DEFAULT_CLASSIFICATION,
  DEFAULT_SETTINGS,
  DEFAULT_BLOCKING,
  DEFAULT_GAMIFICATION,
  DEFAULT_STUDENT,
  DEFAULT_HABITS,
  DEFAULT_TIMETABLE,
  DEFAULT_POMODORO,
  DEFAULT_GOALS,
  DEFAULT_ROOM
} from './constants.js';

/** Promisified chrome.storage.local.get for one or more keys. */
function rawGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(result);
    });
  });
}

/** Promisified chrome.storage.local.set. */
function rawSet(items) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(items, () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
}

/** Promisified chrome.storage.local.remove. */
function rawRemove(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.remove(keys, () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
}

// ---------------------------------------------------------------------------
// Current mission
// ---------------------------------------------------------------------------

export async function getCurrentMission() {
  const result = await rawGet(STORAGE_KEYS.CURRENT_MISSION);
  return result[STORAGE_KEYS.CURRENT_MISSION] || null;
}

export async function setCurrentMission(mission) {
  await rawSet({ [STORAGE_KEYS.CURRENT_MISSION]: mission });
  return mission;
}

export async function clearCurrentMission() {
  await rawRemove(STORAGE_KEYS.CURRENT_MISSION);
}

// ---------------------------------------------------------------------------
// History (completed / abandoned missions)
// ---------------------------------------------------------------------------

export async function getHistory() {
  const result = await rawGet(STORAGE_KEYS.HISTORY);
  return result[STORAGE_KEYS.HISTORY] || [];
}

export async function addToHistory(mission, maxEntries = DEFAULT_SETTINGS.maxHistoryEntries) {
  const history = await getHistory();
  history.push(mission);
  // Keep the most recent N missions, oldest first.
  const trimmed = history.length > maxEntries ? history.slice(history.length - maxEntries) : history;
  await rawSet({ [STORAGE_KEYS.HISTORY]: trimmed });
  return trimmed;
}

export async function clearHistory() {
  await rawSet({ [STORAGE_KEYS.HISTORY]: [] });
}

/** Removes one mission from history by id — used by the Mission History "Delete" control. */
export async function deleteFromHistory(missionId) {
  const history = await getHistory();
  const filtered = history.filter((m) => m.id !== missionId);
  await rawSet({ [STORAGE_KEYS.HISTORY]: filtered });
  return filtered;
}

// ---------------------------------------------------------------------------
// Crash-recovery flag — set by background.js's onStartup handler the moment
// it notices a mission was still active/paused when the browser last closed.
// The popup checks this once, shows the "Welcome Back" prompt, then clears
// it, so it never fires again for the same still-running mission.
// ---------------------------------------------------------------------------

const CRASH_RECOVERY_KEY = 'crashRecoveryFlag';

export async function getCrashRecoveryFlag() {
  const result = await rawGet(CRASH_RECOVERY_KEY);
  return result[CRASH_RECOVERY_KEY] || null;
}

export async function setCrashRecoveryFlag(missionId) {
  await rawSet({ [CRASH_RECOVERY_KEY]: { missionId, setAt: Date.now() } });
}

export async function clearCrashRecoveryFlag() {
  await rawRemove(CRASH_RECOVERY_KEY);
}

// ---------------------------------------------------------------------------
// Data Backup — Export / Import / local snapshot backups
//
// Export/Import round-trip EVERY storage key (a plain JSON file the person
// keeps wherever they like). Local Backups are timestamped snapshots of the
// same bundle kept *inside* extension storage (rotating, newest-first, capped
// at 10) for a quick "undo" without needing a file at all — e.g. right before
// importing someone else's export, or as a periodic safety net.
// ---------------------------------------------------------------------------

const BACKUP_KEY = 'localBackups';
const MAX_LOCAL_BACKUPS = 10;
export const BACKUP_FORMAT_VERSION = 1;

const ALL_DATA_KEYS = [
  STORAGE_KEYS.CURRENT_MISSION, STORAGE_KEYS.HISTORY, STORAGE_KEYS.CLASSIFICATION,
  STORAGE_KEYS.SETTINGS, STORAGE_KEYS.BLOCKING, STORAGE_KEYS.GAMIFICATION,
  STORAGE_KEYS.STUDENT, STORAGE_KEYS.HABITS, STORAGE_KEYS.TIMETABLE,
  STORAGE_KEYS.POMODORO, STORAGE_KEYS.GOALS,
  STORAGE_KEYS.FOCUS_LAB, STORAGE_KEYS.FOCUS_SESSIONS
];

/** Bundles every piece of StudyVerse data into one plain JSON-serializable object. */
export async function exportAllData() {
  const result = await rawGet(ALL_DATA_KEYS);
  const data = {};
  for (const key of ALL_DATA_KEYS) data[key] = result[key] ?? null;
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt: Date.now(),
    app: 'StudyVerse',
    data
  };
}

/**
 * Restores a previously-exported bundle. REPLACES every key the bundle
 * actually contains (a true restore). Silently ignores unknown/missing
 * keys, so older or partial exports still import what they can.
 */
export async function importAllData(bundle) {
  if (!bundle || typeof bundle !== 'object' || !bundle.data) {
    throw new Error("That file doesn't look like a StudyVerse backup.");
  }
  const updates = {};
  for (const key of ALL_DATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(bundle.data, key) && bundle.data[key] !== null) {
      updates[key] = bundle.data[key];
    }
  }
  await rawSet(updates);
  return Object.keys(updates);
}

/** Saves the current full data bundle as a rotating local snapshot (newest first, capped at 10). */
export async function createLocalBackup(label = null) {
  const bundle = await exportAllData();
  const entry = { id: `bk_${Date.now()}`, createdAt: Date.now(), label, bundle };
  const result = await rawGet(BACKUP_KEY);
  const existing = Array.isArray(result[BACKUP_KEY]) ? result[BACKUP_KEY] : [];
  const updated = [entry, ...existing].slice(0, MAX_LOCAL_BACKUPS);
  await rawSet({ [BACKUP_KEY]: updated });
  return entry;
}

export async function listLocalBackups() {
  const result = await rawGet(BACKUP_KEY);
  return Array.isArray(result[BACKUP_KEY]) ? result[BACKUP_KEY] : [];
}

export async function restoreLocalBackup(id) {
  const backups = await listLocalBackups();
  const entry = backups.find((b) => b.id === id);
  if (!entry) throw new Error('Backup not found.');
  await importAllData(entry.bundle);
  return entry;
}

export async function deleteLocalBackup(id) {
  const backups = await listLocalBackups();
  const filtered = backups.filter((b) => b.id !== id);
  await rawSet({ [BACKUP_KEY]: filtered });
  return filtered;
}

// ---------------------------------------------------------------------------
// Lightweight cross-device Sync (settings + classification + blocking only)
//
// chrome.storage.sync has a strict ~100KB total / ~8KB-per-item quota, so it
// can never hold mission history or anything unbounded — only small config.
// This mirrors just the config keys there so a person's categorization
// rules, blocklist, and preferences follow them to another signed-in Chrome
// profile. Mission history stays local-only, exactly as Export/Import and
// local Backups intend.
// ---------------------------------------------------------------------------

const SYNC_KEYS = [STORAGE_KEYS.SETTINGS, STORAGE_KEYS.CLASSIFICATION, STORAGE_KEYS.BLOCKING];
const SYNC_STORAGE_KEY = 'studyverseSync';

export async function pushConfigToSync() {
  const result = await rawGet(SYNC_KEYS);
  const payload = {};
  for (const key of SYNC_KEYS) payload[key] = result[key] ?? null;
  await new Promise((resolve, reject) => {
    chrome.storage.sync.set({ [SYNC_STORAGE_KEY]: { updatedAt: Date.now(), payload } }, () => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve();
    });
  });
  return Date.now();
}

export async function pullConfigFromSync() {
  const record = await new Promise((resolve, reject) => {
    chrome.storage.sync.get(SYNC_STORAGE_KEY, (result) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(result[SYNC_STORAGE_KEY] || null);
    });
  });
  if (!record || !record.payload) return null;
  const updates = {};
  for (const key of SYNC_KEYS) {
    if (record.payload[key] !== null && record.payload[key] !== undefined) updates[key] = record.payload[key];
  }
  await rawSet(updates);
  return record;
}

// ---------------------------------------------------------------------------
// Classification rules
// ---------------------------------------------------------------------------

export async function getClassification() {
  const result = await rawGet(STORAGE_KEYS.CLASSIFICATION);
  return result[STORAGE_KEYS.CLASSIFICATION] || { ...DEFAULT_CLASSIFICATION };
}

export async function setClassification(classification) {
  await rawSet({ [STORAGE_KEYS.CLASSIFICATION]: classification });
  return classification;
}

export async function resetClassification() {
  const fresh = {
    productive: [...DEFAULT_CLASSIFICATION.productive],
    distracting: [...DEFAULT_CLASSIFICATION.distracting]
  };
  await setClassification(fresh);
  return fresh;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSettings() {
  const result = await rawGet(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] || {}) };
}

export async function setSettings(settings) {
  await rawSet({ [STORAGE_KEYS.SETTINGS]: settings });
  return settings;
}

// ---------------------------------------------------------------------------
// Blocking (website/app blocking, schedules, challenges)
// ---------------------------------------------------------------------------

export async function getBlocking() {
  const result = await rawGet(STORAGE_KEYS.BLOCKING);
  const stored = result[STORAGE_KEYS.BLOCKING];
  if (!stored) return structuredClone(DEFAULT_BLOCKING);
  // Deep-merge one level so older stored objects gain new nested defaults (schedule/challenge) safely.
  return {
    ...structuredClone(DEFAULT_BLOCKING),
    ...stored,
    schedule: { ...DEFAULT_BLOCKING.schedule, ...(stored.schedule || {}) },
    challenge: { ...DEFAULT_BLOCKING.challenge, ...(stored.challenge || {}) },
    overrides: { ...(stored.overrides || {}) }
  };
}

export async function setBlocking(blocking) {
  await rawSet({ [STORAGE_KEYS.BLOCKING]: blocking });
  return blocking;
}

// ---------------------------------------------------------------------------
// Gamification (XP, levels, coins, badges, streaks)
// ---------------------------------------------------------------------------

export async function getGamification() {
  const result = await rawGet(STORAGE_KEYS.GAMIFICATION);
  const stored = result[STORAGE_KEYS.GAMIFICATION];
  return stored ? { ...structuredClone(DEFAULT_GAMIFICATION), ...stored } : structuredClone(DEFAULT_GAMIFICATION);
}

export async function setGamification(gamification) {
  await rawSet({ [STORAGE_KEYS.GAMIFICATION]: gamification });
  return gamification;
}

// ---------------------------------------------------------------------------
// Student features (subjects, CGPA, assignments, exam mode)
// ---------------------------------------------------------------------------

export async function getStudent() {
  const result = await rawGet(STORAGE_KEYS.STUDENT);
  const stored = result[STORAGE_KEYS.STUDENT];
  return stored ? { ...structuredClone(DEFAULT_STUDENT), ...stored } : structuredClone(DEFAULT_STUDENT);
}

export async function setStudent(student) {
  await rawSet({ [STORAGE_KEYS.STUDENT]: student });
  return student;
}

// ---------------------------------------------------------------------------
// Habit tracking
// ---------------------------------------------------------------------------

export async function getHabits() {
  const result = await rawGet(STORAGE_KEYS.HABITS);
  const stored = result[STORAGE_KEYS.HABITS];
  return Array.isArray(stored) ? stored : structuredClone(DEFAULT_HABITS);
}

export async function setHabits(habits) {
  await rawSet({ [STORAGE_KEYS.HABITS]: habits });
  return habits;
}

// ---------------------------------------------------------------------------
// Weekly Timetable + Pomodoro
// ---------------------------------------------------------------------------

export async function getTimetable() {
  const result = await rawGet(STORAGE_KEYS.TIMETABLE);
  const stored = result[STORAGE_KEYS.TIMETABLE];
  if (!stored) return structuredClone(DEFAULT_TIMETABLE);
  return {
    ...structuredClone(DEFAULT_TIMETABLE),
    ...stored,
    subjects: { ...(stored.subjects || {}) },
    schedule: { ...structuredClone(DEFAULT_TIMETABLE.schedule), ...(stored.schedule || {}) },
    checklistDone: { ...(stored.checklistDone || {}) }
  };
}

export async function setTimetable(timetable) {
  await rawSet({ [STORAGE_KEYS.TIMETABLE]: timetable });
  return timetable;
}

export async function getPomodoro() {
  const result = await rawGet(STORAGE_KEYS.POMODORO);
  const stored = result[STORAGE_KEYS.POMODORO];
  return stored ? { ...structuredClone(DEFAULT_POMODORO), ...stored } : structuredClone(DEFAULT_POMODORO);
}

export async function setPomodoro(pomodoro) {
  await rawSet({ [STORAGE_KEYS.POMODORO]: pomodoro });
  return pomodoro;
}

// ---------------------------------------------------------------------------
// Monthly Goals planner
// ---------------------------------------------------------------------------

export async function getGoals() {
  const result = await rawGet(STORAGE_KEYS.GOALS);
  const stored = result[STORAGE_KEYS.GOALS];
  return Array.isArray(stored) ? stored : structuredClone(DEFAULT_GOALS);
}

export async function setGoals(goals) {
  await rawSet({ [STORAGE_KEYS.GOALS]: goals });
  return goals;
}

// ---------------------------------------------------------------------------
// Virtual Study Room (furniture unlocked by real progress, placed per-slot)
// ---------------------------------------------------------------------------

export async function getRoom() {
  const result = await rawGet(STORAGE_KEYS.ROOM);
  const stored = result[STORAGE_KEYS.ROOM];
  if (!stored) return structuredClone(DEFAULT_ROOM);
  return { ...structuredClone(DEFAULT_ROOM), ...stored, placed: { ...DEFAULT_ROOM.placed, ...(stored.placed || {}) } };
}

export async function setRoom(room) {
  await rawSet({ [STORAGE_KEYS.ROOM]: room });
  return room;
}

// ---------------------------------------------------------------------------
// Bootstrapping + change subscriptions
// ---------------------------------------------------------------------------

/** Ensures every store exists on first run. Safe to call repeatedly. */
export async function ensureDefaults() {
  const keys = [
    STORAGE_KEYS.CLASSIFICATION, STORAGE_KEYS.SETTINGS, STORAGE_KEYS.HISTORY,
    STORAGE_KEYS.BLOCKING, STORAGE_KEYS.GAMIFICATION, STORAGE_KEYS.STUDENT, STORAGE_KEYS.HABITS,
    STORAGE_KEYS.TIMETABLE, STORAGE_KEYS.POMODORO, STORAGE_KEYS.GOALS, STORAGE_KEYS.ROOM
  ];
  const result = await rawGet(keys);
  const updates = {};
  if (!result[STORAGE_KEYS.CLASSIFICATION]) updates[STORAGE_KEYS.CLASSIFICATION] = { ...DEFAULT_CLASSIFICATION };
  if (!result[STORAGE_KEYS.SETTINGS]) updates[STORAGE_KEYS.SETTINGS] = { ...DEFAULT_SETTINGS };
  if (!result[STORAGE_KEYS.HISTORY]) updates[STORAGE_KEYS.HISTORY] = [];
  if (!result[STORAGE_KEYS.BLOCKING]) updates[STORAGE_KEYS.BLOCKING] = structuredClone(DEFAULT_BLOCKING);
  if (!result[STORAGE_KEYS.GAMIFICATION]) updates[STORAGE_KEYS.GAMIFICATION] = structuredClone(DEFAULT_GAMIFICATION);
  if (!result[STORAGE_KEYS.STUDENT]) updates[STORAGE_KEYS.STUDENT] = structuredClone(DEFAULT_STUDENT);
  if (!result[STORAGE_KEYS.HABITS]) updates[STORAGE_KEYS.HABITS] = structuredClone(DEFAULT_HABITS);
  if (!result[STORAGE_KEYS.TIMETABLE]) updates[STORAGE_KEYS.TIMETABLE] = structuredClone(DEFAULT_TIMETABLE);
  if (!result[STORAGE_KEYS.POMODORO]) updates[STORAGE_KEYS.POMODORO] = structuredClone(DEFAULT_POMODORO);
  if (!result[STORAGE_KEYS.GOALS]) updates[STORAGE_KEYS.GOALS] = structuredClone(DEFAULT_GOALS);
  if (!result[STORAGE_KEYS.ROOM]) updates[STORAGE_KEYS.ROOM] = structuredClone(DEFAULT_ROOM);
  if (Object.keys(updates).length) await rawSet(updates);
}

/**
 * Subscribes to chrome.storage.onChanged for a specific set of keys.
 * Returns an unsubscribe function. Callback receives (changes) where
 * changes[key] = { oldValue, newValue } for every key that actually changed.
 */
export function onStorageChange(keys, callback) {
  const keySet = new Set(Array.isArray(keys) ? keys : [keys]);
  const listener = (changes, areaName) => {
    if (areaName !== 'local') return;
    const relevant = {};
    let hasRelevant = false;
    for (const key of Object.keys(changes)) {
      if (keySet.has(key)) {
        relevant[key] = changes[key];
        hasRelevant = true;
      }
    }
    if (hasRelevant) callback(relevant);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

// ---------------------------------------------------------------------------
// Raw key access (used by background.js for ephemeral cooldown timestamps)
// ---------------------------------------------------------------------------

/** Read any arbitrary storage key (returns null if absent). */
export async function getRaw(key) {
  const result = await rawGet(key);
  return result[key] ?? null;
}

/** Write any arbitrary storage key. */
export async function setRaw(key, value) {
  await rawSet({ [key]: value });
}
