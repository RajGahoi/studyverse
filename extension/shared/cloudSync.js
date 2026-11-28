// shared/cloudSync.js
// Glue between the extension's local storage and the StudyVerse backend.
//  - pushFinishedMissions(): uploads each finished mission's focus/distraction
//    totals once (idempotent server-side), powering leaderboards + streaks.
//  - backupToCloud() / restoreFromCloud(): whole-extension backup built on the
//    existing storage.exportAllData()/importAllData() round-trip.
// Everything here is safe to call from the service worker (no DOM).

import * as storage from '../utils/storage.js';
import * as api from './api.js';
import { aggregateByCategory } from '../utils/analytics.js';
import { MISSION_STATUS } from '../utils/constants.js';

const SYNCED_KEY = 'syncedMissionIds';
const CLOUD_META_KEY = 'cloudSyncMeta'; // { lastUpdatedAt, lastSyncedAt, autoBackup }
const MAX_TRACKED = 1000;

export async function getCloudSyncMeta() {
  const r = await chrome.storage.local.get(CLOUD_META_KEY);
  return r[CLOUD_META_KEY] || { lastUpdatedAt: null, lastSyncedAt: null, autoBackup: false };
}
export async function setCloudSyncMeta(patch) {
  const next = { ...(await getCloudSyncMeta()), ...patch };
  await chrome.storage.local.set({ [CLOUD_META_KEY]: next });
  return next;
}

/** Uploads completed missions the server hasn't seen yet. Returns how many were sent. */
export async function pushFinishedMissions() {
  if (!(await api.isSignedIn())) return 0;
  const [history, stored] = await Promise.all([storage.getHistory(), chrome.storage.local.get(SYNCED_KEY)]);
  const synced = new Set(stored[SYNCED_KEY] || []);
  const fresh = history.filter((m) => m.status === MISSION_STATUS.COMPLETED && m.endTime && !synced.has(m.id));
  if (!fresh.length) return 0;

  const missions = fresh.slice(-500).map((m) => {
    const t = aggregateByCategory(m, m.endTime);
    return { id: m.id, name: m.name || null, endedAt: m.endTime, focusedMs: t.productiveMs, distractedMs: t.distractingMs };
  });
  await api.pushFocusLogs(missions);
  const ids = [...synced, ...missions.map((m) => m.id)].slice(-MAX_TRACKED);
  await chrome.storage.local.set({ [SYNCED_KEY]: ids });
  return missions.length;
}

/** Uploads a full backup. On a conflict (another device wrote newer data) throws ApiError(409). */
export async function backupToCloud({ force = false } = {}) {
  const [bundle, meta] = await Promise.all([storage.exportAllData(), getCloudSyncMeta()]);
  // The in-progress mission is device-specific live state — never part of a backup.
  bundle.data.currentMission = null;
  const res = await api.putCloudBackup(bundle, {
    baseUpdatedAt: force ? undefined : meta.lastUpdatedAt,
    device: navigator.userAgent.includes('Mac') ? 'Mac' : navigator.userAgent.includes('Windows') ? 'Windows' : 'Browser',
    force
  });
  await setCloudSyncMeta({ lastUpdatedAt: res.updatedAt, lastSyncedAt: Date.now() });
  return res.updatedAt;
}

/** Downloads the cloud backup and applies it (after taking a local safety snapshot). */
export async function restoreFromCloud() {
  const remote = await api.getCloudBackup();
  if (!remote.bundle) throw new Error('There is no cloud backup yet — back up from your main device first.');
  await storage.createLocalBackup('Before cloud restore'); // easy undo
  const current = await storage.getSettings();
  const bundle = remote.bundle;
  // Don't let another machine's server URL or in-progress mission clobber this one.
  if (bundle.data?.settings) bundle.data.settings = { ...bundle.data.settings, backendApiUrl: current.backendApiUrl };
  if (bundle.data) bundle.data.currentMission = null;
  const keys = await storage.importAllData(bundle);
  await setCloudSyncMeta({ lastUpdatedAt: remote.updatedAt, lastSyncedAt: Date.now() });
  return keys;
}
