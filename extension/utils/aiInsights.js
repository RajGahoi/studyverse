// utils/aiInsights.js
// A local, rule-based stand-in for the "AI Features" from the product wishlist.
// Every function here is pure and template-driven over real mission data —
// no network calls, no API key. Framed as "AI" in the UI because that's the
// product surface, but it's really just well-chosen conditionals over stats
// you already have. Keeping it here (rather than scattering it through the
// dashboard) means swapping in a real LLM call later is a one-file change.

import { CATEGORY, CATEGORY_SITES, CATEGORY_LABELS, STUDY_MODE_BLOCK_CATEGORIES } from './constants.js';
import { dayKey, getSegmentDurationMs, formatDuration, aggregateByCategory, computeHistoryAnalytics } from './analytics.js';

// ---------------------------------------------------------------------------
// AI Productivity Coach — "every evening" summary + one concrete suggestion
// ---------------------------------------------------------------------------

/** Sums today's time per domain across all of today's missions (finished or in-progress). */
function todaysDomainTotals(history, currentMission, now = Date.now()) {
  const today = dayKey(now);
  const totals = new Map();
  const missions = currentMission ? [...history, currentMission] : history;
  for (const mission of missions) {
    if (dayKey(mission.startTime) !== today) continue;
    for (const seg of mission.events || []) {
      totals.set(seg.domain, (totals.get(seg.domain) || 0) + getSegmentDurationMs(seg, now));
    }
    if (mission.activeSegment) {
      const seg = mission.activeSegment;
      totals.set(seg.domain, (totals.get(seg.domain) || 0) + getSegmentDurationMs(seg, now));
    }
  }
  return Array.from(totals.entries())
    .map(([domain, ms]) => ({ domain, ms }))
    .sort((a, b) => b.ms - a.ms);
}

/**
 * Builds today's "AI Coach" card: what you spent time on today, plus one
 * concrete, numeric suggestion ("cut YouTube by 30 min tomorrow -> ~15 hrs/month").
 */
export function generateDailyCoachInsight(history, currentMission, now = Date.now()) {
  const domains = todaysDomainTotals(history, currentMission, now);
  if (!domains.length) {
    return { hasData: false, lines: [], suggestion: 'Start a mission to get your first AI coaching insight tonight.' };
  }
  const top = domains.slice(0, 3);
  const lines = top.map((d) => `${d.domain} — ${formatDuration(d.ms, { short: true })}`);

  // Suggestion: pick the single biggest chunk of time that looks like a distraction domain.
  const biggest = domains[0];
  const cutMinutes = 30;
  const monthlyHoursSaved = (cutMinutes * 30) / 60;
  const suggestion = biggest
    ? `Trim ${biggest.domain} by ${cutMinutes} min tomorrow and you'll get back roughly ${monthlyHoursSaved.toFixed(0)} hours a month.`
    : 'Solid, distraction-free day — keep this pattern going.';

  return { hasData: true, lines, suggestion, topDomain: biggest };
}

// ---------------------------------------------------------------------------
// AI Weekly Review — narrative instead of raw numbers
// ---------------------------------------------------------------------------

/** Turns the last 7 vs previous 7 days of history into a short narrative paragraph, like a human coach would write. */
export function generateWeeklyReview(history) {
  const stats = computeHistoryAnalytics(history);
  if (!stats.totalMissions) {
    return { hasData: false, narrative: 'No missions yet this week — start one and check back for your first AI weekly review.' };
  }

  const now = Date.now();
  const weekAgo = now - 7 * 86400000;
  const twoWeeksAgo = now - 14 * 86400000;

  let thisWeekDistractedMs = 0;
  let lastWeekDistractedMs = 0;
  let thisWeekFocusedMs = 0;
  let lastWeekFocusedMs = 0;
  const distractionTotals = new Map();
  const eveningDistractedMs = { after9pm: 0, total: 0 };

  for (const mission of history) {
    const inThisWeek = mission.startTime >= weekAgo;
    const inLastWeek = mission.startTime >= twoWeeksAgo && mission.startTime < weekAgo;
    if (!inThisWeek && !inLastWeek) continue;
    const { productiveMs, distractingMs } = aggregateByCategory(mission, mission.endTime || mission.startTime);
    if (inThisWeek) { thisWeekDistractedMs += distractingMs; thisWeekFocusedMs += productiveMs; }
    if (inLastWeek) { lastWeekDistractedMs += distractingMs; lastWeekFocusedMs += productiveMs; }

    if (inThisWeek) {
      for (const seg of mission.events || []) {
        if (seg.category !== CATEGORY.DISTRACTING) continue;
        const ms = getSegmentDurationMs(seg);
        distractionTotals.set(seg.domain, (distractionTotals.get(seg.domain) || 0) + ms);
        eveningDistractedMs.total += ms;
        const hour = new Date(seg.startTime).getHours();
        if (hour >= 21) eveningDistractedMs.after9pm += ms;
      }
    }
  }

  const topDistraction = Array.from(distractionTotals.entries()).sort((a, b) => b[1] - a[1])[0];
  const productivityDeltaPct = lastWeekFocusedMs > 0
    ? Math.round(((thisWeekFocusedMs - lastWeekFocusedMs) / lastWeekFocusedMs) * 100)
    : null;
  const eveningPct = eveningDistractedMs.total > 0 ? Math.round((eveningDistractedMs.after9pm / eveningDistractedMs.total) * 100) : 0;

  const sentences = [];
  sentences.push(`You logged ${formatDuration(thisWeekDistractedMs, { short: true })} of distracted time this week.`);
  if (productivityDeltaPct !== null) {
    sentences.push(productivityDeltaPct >= 0
      ? `Focused time is up ${productivityDeltaPct}% versus last week — nice trend.`
      : `Focused time is down ${Math.abs(productivityDeltaPct)}% versus last week.`);
  }
  if (topDistraction) {
    sentences.push(`Your biggest distraction was ${topDistraction[0]}, at ${formatDuration(topDistraction[1], { short: true })}.`);
  }
  if (eveningPct >= 40) {
    sentences.push(`${eveningPct}% of that happened after 9 PM — a scheduled block for that window would catch most of it.`);
  }

  return { hasData: true, narrative: sentences.join(' '), productivityDeltaPct, topDistraction };
}

// ---------------------------------------------------------------------------
// AI Goal Planner — "I want to crack GSoC" -> schedule + allow/block lists
// ---------------------------------------------------------------------------

const GOAL_PRESETS = [
  {
    match: /gsoc|open\s*source|contribut/i,
    label: 'Open Source / GSoC Prep',
    dailyGoalMinutes: 150,
    allowedSites: ['github.com', 'stackoverflow.com', 'developer.mozilla.org', 'docs.github.com'],
    blockCategories: ['social', 'games', 'video', 'shopping'],
    scheduleNote: 'Best worked in two blocks: mornings for reading project code, evenings for PRs.'
  },
  {
    match: /interview|placement|dsa|leetcode|codeforces|competitive/i,
    label: 'Interview / DSA Prep',
    dailyGoalMinutes: 120,
    allowedSites: ['leetcode.com', 'codeforces.com', 'geeksforgeeks.org', 'github.com'],
    blockCategories: ['social', 'games', 'video', 'shopping', 'messaging'],
    scheduleNote: 'Aim for 3-5 problems/day at a fixed time — consistency beats marathon sessions.'
  },
  {
    match: /exam|akt u|semester|study|cgpa/i,
    label: 'Exam / Semester Prep',
    dailyGoalMinutes: 180,
    allowedSites: ['wikipedia.org', 'chat.openai.com', 'claude.ai'],
    blockCategories: STUDY_MODE_BLOCK_CATEGORIES,
    scheduleNote: 'Use Study Mode in the Student tab — it already enforces this list automatically.'
  },
  {
    match: /.*/,
    label: 'General Focus',
    dailyGoalMinutes: 90,
    allowedSites: [],
    blockCategories: ['social', 'games'],
    scheduleNote: 'Start with one 90-minute focus block a day and build from there.'
  }
];

/** Given free-text like "I want to crack GSoC", returns a structured plan (schedule note, allow/block lists, daily goal). */
export function generateGoalPlan(goalText) {
  const preset = GOAL_PRESETS.find((p) => p.match.test(goalText)) || GOAL_PRESETS[GOAL_PRESETS.length - 1];
  return {
    goalText,
    label: preset.label,
    dailyGoalMinutes: preset.dailyGoalMinutes,
    allowedSites: preset.allowedSites,
    blockCategories: preset.blockCategories,
    blockCategoryLabels: preset.blockCategories.map((c) => CATEGORY_LABELS[c] || c),
    scheduleNote: preset.scheduleNote
  };
}

// ---------------------------------------------------------------------------
// AI Block Suggestions — "you visit reddit 25x/day, want a limit?"
// ---------------------------------------------------------------------------

/**
 * Scans the last `days` days of history for distracting domains that show up
 * often (many separate visits) but aren't already on the block list, and
 * suggests adding them.
 */
export function generateBlockSuggestions(history, blocking, { days = 7, minVisits = 5 } = {}) {
  const cutoff = Date.now() - days * 86400000;
  const alreadyBlocked = new Set(blocking?.sites || []);
  const visitCounts = new Map(); // domain -> { count, ms }
  for (const mission of history) {
    if ((mission.startTime || 0) < cutoff) continue;
    for (const seg of mission.events || []) {
      if (seg.category !== CATEGORY.DISTRACTING) continue;
      const entry = visitCounts.get(seg.domain) || { count: 0, ms: 0 };
      entry.count += 1;
      entry.ms += getSegmentDurationMs(seg);
      visitCounts.set(seg.domain, entry);
    }
  }
  return Array.from(visitCounts.entries())
    .filter(([domain, v]) => v.count >= minVisits && !alreadyBlocked.has(domain))
    .map(([domain, v]) => ({ domain, visits: v.count, ms: v.ms }))
    .sort((a, b) => b.visits - a.visits)
    .slice(0, 5);
}

// ---------------------------------------------------------------------------
// AI Focus Quotes — contextual nudge instead of a generic quote
// ---------------------------------------------------------------------------

/** Builds a contextual nudge like "You've spent 90 min on Instagram — finish your React project first." */
export function generateFocusQuote({ domain, minutesOnDomain, missionName }) {
  if (!domain || !minutesOnDomain) return null;
  const target = missionName ? `Get back to "${missionName}".` : 'Get back to what you were focused on.';
  if (minutesOnDomain >= 60) return `You've already spent over ${Math.round(minutesOnDomain)} minutes on ${domain} today. ${target}`;
  if (minutesOnDomain >= 20) return `${Math.round(minutesOnDomain)} minutes on ${domain} so far. ${target}`;
  return `Quick detour to ${domain}? ${target}`;
}

// ---------------------------------------------------------------------------
// AI Smart Categorization — guess a bucket for an unclassified domain
// ---------------------------------------------------------------------------

const KEYWORD_CATEGORY_HINTS = [
  { keywords: ['shop', 'store', 'cart', 'buy'], bucket: 'Shopping' },
  { keywords: ['news', 'times', 'post', 'herald', 'tribune'], bucket: 'News' },
  { keywords: ['edu', 'course', 'learn', 'academy', 'university', 'tutorial'], bucket: 'Learning' },
  { keywords: ['game', 'play', 'arcade'], bucket: 'Entertainment' },
  { keywords: ['video', 'stream', 'tv', 'movie', 'watch'], bucket: 'Entertainment' },
  { keywords: ['social', 'chat', 'friend'], bucket: 'Social' }
];

/**
 * Guesses a friendly bucket for a domain that's neither in CATEGORY_SITES nor
 * the user's own rules — used to pre-fill a suggestion when a brand-new site
 * shows up in the timeline. Falls back to null (no guess) rather than
 * pretending confidence it doesn't have.
 */
export function suggestCategoryForDomain(domain) {
  if (!domain) return null;
  for (const [catKey, sites] of Object.entries(CATEGORY_SITES)) {
    if (sites.some((s) => domain === s || domain.endsWith(`.${s}`))) {
      return { bucket: CATEGORY_LABELS[catKey] || catKey, confidence: 'known' };
    }
  }
  const lower = domain.toLowerCase();
  for (const hint of KEYWORD_CATEGORY_HINTS) {
    if (hint.keywords.some((k) => lower.includes(k))) {
      return { bucket: hint.bucket, confidence: 'guess' };
    }
  }
  return null;
}
