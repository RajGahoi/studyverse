// utils/gamification.js
// Pure functions only (like analytics.js) — no chrome.* calls, so background.js
// can call these right after a mission lands in history, and the dashboard can
// reuse the same math to render progress bars without duplicating logic.

import { XP_RULES, BADGES, xpForLevel, CATEGORY_SITES } from './constants.js';
import { CATEGORY, MISSION_STATUS } from './constants.js';
import { dayKey, getSegmentDurationMs } from './analytics.js';

/** Given total lifetime XP, returns { level, xpIntoLevel, xpForNextLevel }. */
export function levelFromXp(totalXp) {
  let level = 1;
  let remaining = Math.max(0, totalXp);
  let required = xpForLevel(level);
  while (remaining >= required) {
    remaining -= required;
    level += 1;
    required = xpForLevel(level);
  }
  return { level, xpIntoLevel: remaining, xpForNextLevel: required };
}

/** XP awarded for one completed (non-abandoned) mission, based on its rank. */
export function computeMissionXp(report) {
  if (!report) return 0;
  let xp = XP_RULES.MISSION_COMPLETED;
  if (report.rank?.letter === 'S') xp += XP_RULES.RANK_S_BONUS;
  else if (report.rank?.letter === 'A') xp += XP_RULES.RANK_A_BONUS;
  else if (report.rank?.letter === 'B') xp += XP_RULES.RANK_B_BONUS;
  return xp;
}

/** Sums focused minutes across an array of finished missions (history), using each mission's own events/activeSegment. */
function totalFocusedMs(history) {
  let total = 0;
  for (const mission of history) {
    for (const seg of mission.events || []) {
      if (seg.category === CATEGORY.PRODUCTIVE) total += getSegmentDurationMs(seg);
    }
  }
  return total;
}

/** Sums ms spent on domains whose classKey/domain looks like a coding-practice site (leetcode/codeforces/geeksforgeeks/github). */
function totalCodingPracticeMs(history) {
  const codingHosts = ['leetcode.com', 'codeforces.com', 'geeksforgeeks.org'];
  let total = 0;
  for (const mission of history) {
    for (const seg of mission.events || []) {
      const domain = seg.domain || '';
      if (codingHosts.some((h) => domain === h || domain.endsWith(`.${h}`))) total += getSegmentDurationMs(seg);
    }
  }
  return total;
}

/** Longest single-mission focused-minutes value across history (for the "Deep Work Legend" badge). */
function longestFocusedMissionMs(history) {
  let max = 0;
  for (const mission of history) {
    let ms = 0;
    for (const seg of mission.events || []) {
      if (seg.category === CATEGORY.PRODUCTIVE) ms += getSegmentDurationMs(seg);
    }
    if (ms > max) max = ms;
  }
  return max;
}

/**
 * Updates the daily focus streak given a mission just finished with `focusPct`.
 * A "clean" day is any day with at least one completed mission at >= 60% focus.
 */
function updateStreak(gamification, finishedAt, focusPct) {
  if (focusPct === null || focusPct === undefined || focusPct < 60) return gamification.focusStreakDays;
  const today = dayKey(finishedAt);
  if (gamification.lastFocusDate === today) return gamification.focusStreakDays; // already counted today
  const yesterday = dayKey(finishedAt - 24 * 60 * 60 * 1000);
  const continued = gamification.lastFocusDate === yesterday;
  gamification.lastFocusDate = today;
  return continued ? gamification.focusStreakDays + 1 : 1;
}

/**
 * Applies everything that happens when a mission completes: XP, coins, level-ups,
 * streaks, and badge unlocks. Mutates and returns a fresh gamification object
 * (caller is responsible for persisting it) plus a summary of what changed.
 */
export function applyMissionCompletion({ gamification, finishedMission, report, fullHistory }) {
  const g = structuredClone(gamification);
  const before = levelFromXp(g.xp);

  if (finishedMission.status === MISSION_STATUS.ABANDONED) {
    return { gamification: g, xpGained: 0, coinsGained: 0, leveledUp: false, newLevel: before.level, newBadges: [] };
  }

  const xpGained = computeMissionXp(report);
  const coinsGained = Math.round(xpGained / 2);
  g.xp += xpGained;
  g.coins += coinsGained;
  g.focusStreakDays = updateStreak(g, finishedMission.endTime || Date.now(), report.focusPct);
  g.bestFocusStreakDays = Math.max(g.bestFocusStreakDays || 0, g.focusStreakDays);

  const after = levelFromXp(g.xp);
  const leveledUp = after.level > before.level;
  g.level = after.level;

  // Badge checks — all derived from real, already-persisted history + this mission.
  const focusedHours = totalFocusedMs(fullHistory) / 3600000;
  const codingHours = totalCodingPracticeMs(fullHistory) / 3600000;
  const longestFocusMinutes = longestFocusedMissionMs(fullHistory) / 60000;
  const unlockedIds = new Set(g.badges.map((b) => b.id));
  const newBadges = [];

  function unlock(id) {
    if (unlockedIds.has(id)) return;
    unlockedIds.add(id);
    const badge = { id, unlockedAt: Date.now() };
    g.badges.push(badge);
    newBadges.push(id);
  }

  if (fullHistory.some((m) => m.status === MISSION_STATUS.COMPLETED)) unlock('first_focus');
  if (focusedHours >= 100) unlock('hundred_hours');
  if (g.focusStreakDays >= 7) unlock('streak_7');
  if (g.focusStreakDays >= 30) unlock('streak_30');
  if (longestFocusMinutes >= 100) unlock('deep_work_100');
  if (report.rank?.letter === 'S') unlock('rank_s');
  if (codingHours >= 10) unlock('leetcode_10');

  return { gamification: g, xpGained, coinsGained, leveledUp, newLevel: after.level, newBadges };
}

export const CHALLENGE_TEMPLATES = [
  { id: 'no_instagram_7', label: 'No Instagram for 7 Days', emoji: '📵', kind: 'avoid_domain', target: 'instagram.com', targetDays: 7 },
  { id: 'no_social_weekend', label: 'No Social Media This Weekend', emoji: '🏝️', kind: 'avoid_category', target: 'social', targetDays: 2 },
  { id: 'no_youtube_3', label: 'No YouTube for 3 Days', emoji: '📴', kind: 'avoid_domain', target: 'youtube.com', targetDays: 3 },
  { id: 'five_missions_week', label: '5 Focus Missions This Week', emoji: '🎯', kind: 'mission_count', target: 5, targetDays: 7 }
];

/** Bare-domain match helper mirroring blockEngine's rule (kept local to avoid circular imports). */
function segMatchesDomain(seg, domain) {
  const d = seg.domain || '';
  return d === domain || d.endsWith(`.${domain}`);
}

/**
 * Evaluates a running challenge instance against real mission history.
 * Returns { status: 'active'|'failed'|'completed', daysElapsed, daysTarget, progressPct }.
 * Pure + read-only — never mutates gamification.challenges itself (caller decides when to prune).
 */
export function evaluateChallenge(instance, history, now = Date.now()) {
  const template = CHALLENGE_TEMPLATES.find((t) => t.id === instance.templateId);
  if (!template) return { status: 'unknown', daysElapsed: 0, daysTarget: 0, progressPct: 0 };

  const daysElapsed = Math.floor((now - instance.startedAt) / 86400000);
  const daysTarget = template.targetDays;
  const segmentsSinceStart = [];
  for (const mission of history) {
    if ((mission.endTime || 0) < instance.startedAt) continue;
    for (const seg of mission.events || []) {
      if ((seg.endTime || seg.startTime) >= instance.startedAt) segmentsSinceStart.push(seg);
    }
  }

  if (template.kind === 'avoid_domain') {
    const failed = segmentsSinceStart.some((seg) => segMatchesDomain(seg, template.target));
    if (failed) return { status: 'failed', daysElapsed, daysTarget, progressPct: 0 };
    const done = daysElapsed >= daysTarget;
    return { status: done ? 'completed' : 'active', daysElapsed, daysTarget, progressPct: Math.min(100, (daysElapsed / daysTarget) * 100) };
  }

  if (template.kind === 'avoid_category') {
    const categorySites = CATEGORY_SITES[template.target] || [];
    const failed = segmentsSinceStart.some((seg) => categorySites.some((rule) => segMatchesDomain(seg, rule)));
    if (failed) return { status: 'failed', daysElapsed, daysTarget, progressPct: 0 };
    const done = daysElapsed >= daysTarget;
    return { status: done ? 'completed' : 'active', daysElapsed, daysTarget, progressPct: Math.min(100, (daysElapsed / daysTarget) * 100) };
  }

  if (template.kind === 'mission_count') {
    const count = history.filter((m) => m.status === MISSION_STATUS.COMPLETED && (m.endTime || 0) >= instance.startedAt).length;
    const done = count >= template.target;
    return { status: done ? 'completed' : (daysElapsed >= daysTarget ? 'failed' : 'active'), daysElapsed, daysTarget, progressPct: Math.min(100, (count / template.target) * 100), count, countTarget: template.target };
  }

  return { status: 'unknown', daysElapsed, daysTarget, progressPct: 0 };
}

export { BADGES }
