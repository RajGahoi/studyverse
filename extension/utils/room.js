// utils/room.js
// Pure logic for the Virtual Study Room — no chrome.* calls, so it's testable
// the same way analytics.js/gamification.js are. Everything here answers two
// questions: "is this item unlocked yet?" (derived from real gamification +
// history, never randomized or purchasable) and "what's currently placed?"

import { ROOM_ITEMS } from './constants.js';
import { CATEGORY } from './constants.js';

/** Sums lifetime focused hours across history the same way analytics.js's totalFocusedMs does, kept local to avoid a circular import. */
function computeTotalFocusedHours(history) {
  let ms = 0;
  for (const mission of history || []) {
    for (const seg of mission.events || []) {
      if (seg.category === CATEGORY.PRODUCTIVE) ms += seg.duration || 0;
    }
  }
  return ms / 3_600_000;
}

/** Bundles every stat an unlock condition might reference, computed once per render. */
export function computeUnlockStats(gamification, history) {
  return {
    level: gamification.level || 1,
    streak: gamification.focusStreakDays || 0,
    bestStreak: gamification.bestFocusStreakDays || 0,
    totalFocusedHours: computeTotalFocusedHours(history),
    totalMissions: (history || []).filter((m) => m.status !== 'abandoned').length,
    badgeIds: new Set((gamification.badges || []).map((b) => b.id))
  };
}

export function isItemUnlocked(item, stats) {
  const u = item.unlock;
  if (!u) return true;
  switch (u.type) {
    case 'level': return stats.level >= u.value;
    case 'hours': return stats.totalFocusedHours >= u.value;
    case 'streak': return stats.streak >= u.value;
    case 'bestStreak': return stats.bestStreak >= u.value;
    case 'missions': return stats.totalMissions >= u.value;
    case 'badge': return stats.badgeIds.has(u.value);
    default: return true;
  }
}

/** Plain-language description of what's needed to unlock an item, shown on locked cards. */
export function describeUnlock(item) {
  const u = item.unlock;
  if (!u) return 'Unlocked from the start';
  switch (u.type) {
    case 'level': return `Reach Level ${u.value}`;
    case 'hours': return `Log ${u.value}+ lifetime focused hours`;
    case 'streak': return `Reach a ${u.value}-day current streak`;
    case 'bestStreak': return `Reach a ${u.value}-day best streak (ever)`;
    case 'missions': return `Complete ${u.value}+ missions`;
    case 'badge': return `Unlock the matching badge first`;
    default: return 'Unlocked from the start';
  }
}

/** Every item, annotated with its unlocked state — the single source the UI renders from. */
export function getAnnotatedCatalog(stats) {
  return ROOM_ITEMS.map((item) => ({ ...item, unlocked: isItemUnlocked(item, stats) }));
}

/** How many items are unlocked vs total — a small "furnishing progress" stat. */
export function computeUnlockProgress(stats) {
  const unlocked = ROOM_ITEMS.filter((item) => isItemUnlocked(item, stats)).length;
  return { unlocked, total: ROOM_ITEMS.length };
}

/**
 * Toggles placement: if this item is already in its slot, clears the slot
 * (empty); otherwise places it there, swapping out whatever was there
 * before. Returns a NEW room object (doesn't mutate).
 */
export function togglePlacement(room, item) {
  const placed = { ...(room.placed || {}) };
  if (placed[item.slot] === item.id) {
    delete placed[item.slot];
  } else {
    placed[item.slot] = item.id;
  }
  return { ...room, placed };
}
