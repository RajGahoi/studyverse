// utils/analytics.js
// The "focus engine". Pure functions only — nothing here touches
// chrome.storage or chrome.tabs, so it can be unit-tested or reused
// from background.js, popup.js, dashboard.js, and replay.js alike.

import { CATEGORY, RANK_THRESHOLDS, BOSS_TIERS, PRODUCTIVITY_LEVELS, MISSION_STATUS } from './constants.js';
import { getDisplayName, getBossEmoji } from './classifier.js';

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** "1h 23m", "23m 12s", "45s", "0s" */
export function formatDuration(ms, { short = false } = {}) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;

  if (h > 0) return short ? `${h}h ${m}m` : `${h}h ${m}m ${s}s`;
  if (m > 0) return short ? `${m}m` : `${m}m ${s}s`;
  return `${s}s`;
}

/** "10:02 AM" in the user's local time. */
export function formatClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** "Mon, Jun 15" */
export function formatDateLabel(ts) {
  return new Date(ts).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

/** "2026-06-15", used as a stable grouping key (local calendar day). */
export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Time aggregation
// ---------------------------------------------------------------------------

/** Duration of a single segment in ms. Open segments are measured against `now`. */
export function getSegmentDurationMs(segment, now = Date.now()) {
  if (!segment) return 0;
  if (typeof segment.duration === 'number') return segment.duration;
  if (typeof segment.endTime === 'number') return Math.max(0, segment.endTime - segment.startTime);
  return Math.max(0, now - segment.startTime);
}

/**
 * Sums time per category across a mission's closed events plus its
 * currently open segment (if any). This is the one function every
 * stat on every screen ultimately derives from.
 */
export function aggregateByCategory(mission, now = Date.now()) {
  const totals = { productive: 0, distracting: 0, neutral: 0 };
  if (!mission) return { productiveMs: 0, distractingMs: 0, neutralMs: 0, totalMs: 0 };

  for (const event of mission.events || []) {
    const ms = getSegmentDurationMs(event, now);
    if (totals[event.category] !== undefined) totals[event.category] += ms;
  }
  if (mission.activeSegment) {
    const ms = getSegmentDurationMs(mission.activeSegment, now);
    if (totals[mission.activeSegment.category] !== undefined) totals[mission.activeSegment.category] += ms;
  }

  return {
    productiveMs: totals.productive,
    distractingMs: totals.distracting,
    neutralMs: totals.neutral,
    totalMs: totals.productive + totals.distracting + totals.neutral
  };
}

/**
 * focusPercentage = focusedTime / (focusedTime + distractedTime)
 * Neutral time is intentionally excluded from the denominator, per spec —
 * browsing neutral sites neither helps nor hurts your score. Returns
 * null when there's no productive or distracting time yet (nothing to
 * judge), rather than guessing.
 */
export function computeFocusPercentage(productiveMs, distractingMs) {
  const denom = productiveMs + distractingMs;
  if (denom <= 0) return null;
  return (productiveMs / denom) * 100;
}

/** Maps a focus percentage (or null) to a rank descriptor. */
export function getRank(focusPct) {
  if (focusPct === null || focusPct === undefined || Number.isNaN(focusPct)) {
    return { letter: '—', label: 'No Data Yet', colorVar: '--text-dim' };
  }
  for (const tier of RANK_THRESHOLDS) {
    if (focusPct >= tier.min) return { letter: tier.letter, label: tier.label, colorVar: tier.colorVar };
  }
  return RANK_THRESHOLDS[RANK_THRESHOLDS.length - 1];
}

/** Plain-language productivity label ("Excellent", "Fair", ...) for a focus percentage. */
export function getProductivityLevel(focusPct) {
  if (focusPct === null || focusPct === undefined || Number.isNaN(focusPct)) return 'No Data Yet';
  for (const tier of PRODUCTIVITY_LEVELS) {
    if (focusPct >= tier.min) return tier.label;
  }
  return PRODUCTIVITY_LEVELS[PRODUCTIVITY_LEVELS.length - 1].label;
}

/**
 * Total time a mission has spent paused so far: every completed pause
 * (mission.pausedMs, accumulated by resumeMission) plus whatever the
 * *current* pause has racked up if it's paused right now. Elapsed time
 * displays are supposed to freeze while paused, which falls out for free
 * once callers subtract this from (now - startTime): both grow at the same
 * rate while paused, so the difference stays constant.
 */
export function totalPausedMs(mission, now = Date.now()) {
  if (!mission) return 0;
  const banked = mission.pausedMs || 0;
  const ongoing = mission.status === MISSION_STATUS.PAUSED && mission.pausedAt ? Math.max(0, now - mission.pausedAt) : 0;
  return banked + ongoing;
}

function getBossTier(minutes) {
  for (const tier of BOSS_TIERS) {
    if (minutes >= tier.min) return tier.tier;
  }
  return BOSS_TIERS[BOSS_TIERS.length - 1].tier;
}

/**
 * Aggregates distracting time by domain into a ranked "boss" leaderboard.
 * Each boss carries a display name, emoji, total ms, and a flavor tier.
 */
export function aggregateBosses(mission, { limit = 10, now = Date.now() } = {}) {
  const byDomain = new Map();

  const allSegments = [...(mission?.events || [])];
  if (mission?.activeSegment) allSegments.push(mission.activeSegment);

  for (const seg of allSegments) {
    if (seg.category !== CATEGORY.DISTRACTING) continue;
    const key = seg.classKey || seg.domain || 'unknown';
    const ms = getSegmentDurationMs(seg, now);
    byDomain.set(key, (byDomain.get(key) || 0) + ms);
  }

  const bosses = Array.from(byDomain.entries())
    .map(([key, ms]) => ({
      domain: key,
      label: getDisplayName(key),
      emoji: getBossEmoji(key),
      ms,
      tier: getBossTier(ms / 60000)
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);

  return bosses;
}

/**
 * Builds the chronological "Distraction Replay" timeline:
 * Mission Started -> every visited site, in order -> Mission Completed
 * (the last entry only appears once the mission has actually ended).
 */
export function buildTimeline(mission, now = Date.now()) {
  if (!mission) return [];
  const timeline = [{ type: 'start', time: mission.startTime, label: 'Mission Started' }];

  for (const event of mission.events || []) {
    timeline.push({
      type: 'visit',
      time: event.startTime,
      url: event.url,
      domain: event.domain,
      classKey: event.classKey || event.domain,
      label: getDisplayName(event.classKey || event.domain),
      title: event.title,
      category: event.category,
      durationMs: getSegmentDurationMs(event, now)
    });
  }

  if (mission.activeSegment) {
    timeline.push({
      type: 'visit',
      time: mission.activeSegment.startTime,
      url: mission.activeSegment.url,
      domain: mission.activeSegment.domain,
      classKey: mission.activeSegment.classKey || mission.activeSegment.domain,
      label: getDisplayName(mission.activeSegment.classKey || mission.activeSegment.domain),
      title: mission.activeSegment.title,
      category: mission.activeSegment.category,
      durationMs: getSegmentDurationMs(mission.activeSegment, now),
      ongoing: true
    });
  }

  if (mission.status !== 'active' && mission.endTime) {
    timeline.push({ type: 'end', time: mission.endTime, label: mission.status === 'abandoned' ? 'Mission Abandoned' : 'Mission Completed' });
  }

  return timeline;
}

// ---------------------------------------------------------------------------
// Bundled snapshots for the UI
// ---------------------------------------------------------------------------

/** Everything the live dashboard / popup needs while a mission is active. */
/**
 * Today's total focused time across finished missions plus (if provided) an
 * in-progress live mission, against a daily goal in minutes. Used by the
 * Home view's goal ring/bar card.
 */
export function computeTodayFocus(history, liveMission, goalMinutes, now = Date.now()) {
  const today = dayKey(now);
  let focusedMs = 0;
  for (const mission of history || []) {
    if (dayKey(mission.startTime) !== today) continue;
    const { productiveMs } = aggregateByCategory(mission, mission.endTime || mission.startTime);
    focusedMs += productiveMs;
  }
  if (liveMission && dayKey(liveMission.startTime) === today) {
    const { productiveMs } = aggregateByCategory(liveMission, now);
    focusedMs += productiveMs;
  }
  const goalMs = Math.max(0, goalMinutes) * 60000;
  const progressPct = goalMs > 0 ? Math.min(100, (focusedMs / goalMs) * 100) : 0;
  return { focusedMs, goalMs, progressPct, goalMet: goalMs > 0 && focusedMs >= goalMs };
}

export function computeLiveSnapshot(mission, now = Date.now()) {
  const elapsedMs = Math.max(0, (now - mission.startTime) - totalPausedMs(mission, now));
  const { productiveMs, distractingMs, neutralMs } = aggregateByCategory(mission, now);
  const focusPct = computeFocusPercentage(productiveMs, distractingMs);
  const rank = getRank(focusPct);

  let currentSegment = null;
  if (mission.activeSegment) {
    currentSegment = {
      domain: mission.activeSegment.domain,
      label: getDisplayName(mission.activeSegment.classKey || mission.activeSegment.domain),
      category: mission.activeSegment.category,
      sinceMs: getSegmentDurationMs(mission.activeSegment, now)
    };
  }

  return {
    elapsedMs,
    expectedMs: mission.expectedDurationMinutes * 60000,
    focusedMs: productiveMs,
    distractedMs: distractingMs,
    neutralMs,
    focusPct,
    rank,
    currentSegment,
    isPaused: mission.status === MISSION_STATUS.PAUSED,
    pausedForMs: mission.status === MISSION_STATUS.PAUSED && mission.pausedAt ? Math.max(0, now - mission.pausedAt) : 0
  };
}

/**
 * Ranks every site visited during a mission (any category, not just
 * distracting) by total time — the "Most Used Apps / Websites" list on the
 * Mission Summary screen.
 */
export function aggregateTopSites(mission, { limit = 5, now = Date.now() } = {}) {
  const byDomain = new Map();
  const allSegments = [...(mission?.events || [])];
  if (mission?.activeSegment) allSegments.push(mission.activeSegment);

  for (const seg of allSegments) {
    const key = seg.classKey || seg.domain || 'unknown';
    const ms = getSegmentDurationMs(seg, now);
    const prev = byDomain.get(key);
    byDomain.set(key, { ms: (prev?.ms || 0) + ms, category: seg.category });
  }

  return Array.from(byDomain.entries())
    .map(([key, { ms, category }]) => ({
      domain: key,
      label: getDisplayName(key),
      category,
      ms
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Extended analytics: heatmap, period comparisons, lifetime stats, forecast
// ---------------------------------------------------------------------------

/** Groups every completed/abandoned mission's productive+distracting time by calendar day across all of history. */
function computeDailyTotals(history) {
  const byDay = new Map();
  for (const mission of history || []) {
    const { productiveMs, distractingMs } = aggregateByCategory(mission, mission.endTime || mission.startTime);
    const key = dayKey(mission.startTime);
    if (!byDay.has(key)) byDay.set(key, { date: key, focusedMs: 0, distractedMs: 0, missionCount: 0 });
    const bucket = byDay.get(key);
    bucket.focusedMs += productiveMs;
    bucket.distractedMs += distractingMs;
    bucket.missionCount += 1;
  }
  return byDay;
}

/**
 * GitHub-style contribution heatmap: one entry per day for the last `days`
 * days (including empty ones), with a 0-4 intensity level based on focused
 * minutes that day relative to the busiest day in the window.
 */
export function computeHeatmap(history, days = 182) {
  const byDay = computeDailyTotals(history);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const cells = [];
  let maxFocusedMs = 0;
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const key = dayKey(d.getTime());
    const bucket = byDay.get(key);
    const focusedMs = bucket?.focusedMs || 0;
    if (focusedMs > maxFocusedMs) maxFocusedMs = focusedMs;
    cells.push({ date: key, focusedMs, missionCount: bucket?.missionCount || 0 });
  }
  for (const cell of cells) {
    cell.level = maxFocusedMs === 0 ? 0 : Math.min(4, Math.ceil((cell.focusedMs / maxFocusedMs) * 4));
  }
  return { cells, maxFocusedMs };
}

/** Sums focused/distracted ms across the `days` days ending `endDate` (exclusive of `endDate` itself when offsetDays > 0). */
function sumWindow(byDay, endDate, days, offsetDays = 0) {
  let focusedMs = 0;
  let distractedMs = 0;
  let missionCount = 0;
  for (let i = 0; i < days; i++) {
    const d = new Date(endDate.getTime() - (i + offsetDays) * 86400000);
    const bucket = byDay.get(dayKey(d.getTime()));
    if (bucket) {
      focusedMs += bucket.focusedMs;
      distractedMs += bucket.distractedMs;
      missionCount += bucket.missionCount;
    }
  }
  return { focusedMs, distractedMs, missionCount };
}

/** This-week vs last-week (rolling 7-day windows) focused/distracted time. */
export function computeWeekComparison(history) {
  const byDay = computeDailyTotals(history);
  const today = new Date();
  const thisWeek = sumWindow(byDay, today, 7, 0);
  const lastWeek = sumWindow(byDay, today, 7, 7);
  const deltaPct = lastWeek.focusedMs > 0 ? ((thisWeek.focusedMs - lastWeek.focusedMs) / lastWeek.focusedMs) * 100 : null;
  return { thisWeek, lastWeek, deltaPct };
}

/** This-month vs last-month (rolling 30-day windows) focused/distracted time. */
export function computeMonthComparison(history) {
  const byDay = computeDailyTotals(history);
  const today = new Date();
  const thisMonth = sumWindow(byDay, today, 30, 0);
  const lastMonth = sumWindow(byDay, today, 30, 30);
  const deltaPct = lastMonth.focusedMs > 0 ? ((thisMonth.focusedMs - lastMonth.focusedMs) / lastMonth.focusedMs) * 100 : null;
  return { thisMonth, lastMonth, deltaPct };
}

/** All-time totals + simple derived stats, independent of the 14-day chart window used elsewhere. */
export function computeLifetimeStats(history) {
  const byDay = computeDailyTotals(history);
  let totalFocusedMs = 0;
  let totalDistractedMs = 0;
  for (const bucket of byDay.values()) {
    totalFocusedMs += bucket.focusedMs;
    totalDistractedMs += bucket.distractedMs;
  }
  const daysActive = byDay.size;
  return {
    totalFocusedMs,
    totalDistractedMs,
    totalMissions: (history || []).length,
    daysActive,
    avgDailyFocusedMs: daysActive ? totalFocusedMs / daysActive : 0,
    avgDailyDistractedMs: daysActive ? totalDistractedMs / daysActive : 0
  };
}

/**
 * Projects annualized hours for the single biggest distraction, based on the
 * average daily time spent on it over the last `sampleDays` active days.
 * Deliberately simple (linear extrapolation) — framed as "at this pace", not a prediction.
 */
export function computeDistractionForecast(history, { sampleDays = 14 } = {}) {
  const cutoff = Date.now() - sampleDays * 86400000;
  const byDomain = new Map();
  let daysWithData = new Set();
  for (const mission of history || []) {
    if ((mission.startTime || 0) < cutoff) continue;
    for (const seg of mission.events || []) {
      if (seg.category !== CATEGORY.DISTRACTING) continue;
      const key = seg.classKey || seg.domain || 'unknown';
      byDomain.set(key, (byDomain.get(key) || 0) + getSegmentDurationMs(seg));
      daysWithData.add(dayKey(seg.startTime));
    }
  }
  if (!byDomain.size) return null;
  const [topKey, topMs] = Array.from(byDomain.entries()).sort((a, b) => b[1] - a[1])[0];
  const activeDays = Math.max(1, daysWithData.size);
  const avgMsPerActiveDay = topMs / activeDays;
  const projectedYearlyHours = (avgMsPerActiveDay * 365) / 3600000;
  return {
    domain: topKey,
    label: getDisplayName(topKey),
    emoji: getBossEmoji(topKey),
    projectedYearlyHours,
    sampleDays,
    activeDays
  };
}

/**
 * Average focused minutes per hour-of-day (0-23), across all of history —
 * "when am I actually productive" rather than just "how much total".
 */
export function computePeakHours(history) {
  const totalsByHour = new Array(24).fill(0);
  const daysSeenByHour = new Array(24).fill(0).map(() => new Set());

  for (const mission of history || []) {
    for (const seg of mission.events || []) {
      if (seg.category !== CATEGORY.PRODUCTIVE) continue;
      const start = seg.startTime;
      const end = seg.endTime || start;
      // Split the segment across hour buckets if it crosses an hour boundary.
      let cursor = start;
      while (cursor < end) {
        const d = new Date(cursor);
        const hour = d.getHours();
        const hourEnd = new Date(d);
        hourEnd.setMinutes(59, 59, 999);
        const sliceEnd = Math.min(end, hourEnd.getTime() + 1);
        totalsByHour[hour] += sliceEnd - cursor;
        daysSeenByHour[hour].add(dayKey(cursor));
        cursor = sliceEnd;
      }
    }
  }

  const maxMs = Math.max(...totalsByHour, 1);
  return totalsByHour.map((ms, hour) => ({
    hour,
    ms,
    daysActive: daysSeenByHour[hour].size,
    pctOfPeak: Math.round((ms / maxMs) * 100)
  }));
}

/** Total time split across productive / distracting / neutral, for a donut chart. */
export function computeCategoryDistribution(history) {
  let productiveMs = 0;
  let distractingMs = 0;
  let neutralMs = 0;
  for (const mission of history || []) {
    for (const seg of mission.events || []) {
      const ms = getSegmentDurationMs(seg);
      if (seg.category === CATEGORY.PRODUCTIVE) productiveMs += ms;
      else if (seg.category === CATEGORY.DISTRACTING) distractingMs += ms;
      else neutralMs += ms;
    }
  }
  const totalMs = productiveMs + distractingMs + neutralMs;
  return {
    productiveMs, distractingMs, neutralMs, totalMs,
    productivePct: totalMs ? (productiveMs / totalMs) * 100 : 0,
    distractingPct: totalMs ? (distractingMs / totalMs) * 100 : 0,
    neutralPct: totalMs ? (neutralMs / totalMs) * 100 : 0
  };
}

/** Everything the Mission Report / Distraction Replay needs once a mission ends (or to preview mid-flight). */
export function computeMissionReport(mission, now = Date.now()) {
  const durationMs = Math.max(0, ((mission.endTime || now) - mission.startTime) - totalPausedMs(mission, mission.endTime || now));
  const { productiveMs, distractingMs, neutralMs } = aggregateByCategory(mission, now);
  const focusPct = computeFocusPercentage(productiveMs, distractingMs);
  const rank = getRank(focusPct);
  const bosses = aggregateBosses(mission, { now });
  const topSites = aggregateTopSites(mission, { now });
  const timeline = buildTimeline(mission, now);

  return {
    mission,
    durationMs,
    focusedMs: productiveMs,
    distractedMs: distractingMs,
    neutralMs,
    focusPct,
    rank,
    productivityLevel: getProductivityLevel(focusPct),
    bosses,
    topSites,
    timeline
  };
}

// ---------------------------------------------------------------------------
// History / weekly analytics
// ---------------------------------------------------------------------------

/**
 * Aggregates a full mission history into the stats shown on the
 * Weekly Analytics screen: totals, averages, the all-time "final boss",
 * and best/worst calendar days.
 */
export function computeHistoryAnalytics(history) {
  const completed = history || [];

  if (!completed.length) {
    return {
      totalMissions: 0,
      averageFocusPct: null,
      mostCommonDistraction: null,
      bestDay: null,
      worstDay: null,
      chartData: [],
      allTimeBosses: []
    };
  }

  const reports = completed.map((m) => computeMissionReport(m, m.endTime || m.startTime));

  // Average focus % across missions that actually produced a score.
  const scored = reports.filter((r) => r.focusPct !== null);
  const averageFocusPct = scored.length
    ? scored.reduce((sum, r) => sum + r.focusPct, 0) / scored.length
    : null;

  // All-time boss leaderboard (sum distracting ms per domain across every mission).
  const allTimeByDomain = new Map();
  for (const report of reports) {
    for (const boss of report.bosses) {
      allTimeByDomain.set(boss.domain, (allTimeByDomain.get(boss.domain) || 0) + boss.ms);
    }
  }
  const allTimeBosses = Array.from(allTimeByDomain.entries())
    .map(([domain, ms]) => ({ domain, label: getDisplayName(domain), emoji: getBossEmoji(domain), ms, tier: getBossTier(ms / 60000) }))
    .sort((a, b) => b.ms - a.ms);

  const mostCommonDistraction = allTimeBosses[0] || null;

  // Group by calendar day for best/worst day + chart.
  const byDay = new Map();
  for (let i = 0; i < reports.length; i++) {
    const report = reports[i];
    const key = dayKey(report.mission.startTime);
    if (!byDay.has(key)) byDay.set(key, { date: key, time: report.mission.startTime, scores: [], count: 0 });
    const bucket = byDay.get(key);
    bucket.count += 1;
    if (report.focusPct !== null) bucket.scores.push(report.focusPct);
  }

  const dayStats = Array.from(byDay.values())
    .map((bucket) => ({
      date: bucket.date,
      time: bucket.time,
      count: bucket.count,
      avgFocusPct: bucket.scores.length ? bucket.scores.reduce((a, b) => a + b, 0) / bucket.scores.length : null
    }))
    .sort((a, b) => a.time - b.time);

  const scoredDays = dayStats.filter((d) => d.avgFocusPct !== null);
  let bestDay = null;
  let worstDay = null;
  if (scoredDays.length) {
    bestDay = scoredDays.reduce((best, d) => (d.avgFocusPct > best.avgFocusPct ? d : best));
    worstDay = scoredDays.reduce((worst, d) => (d.avgFocusPct < worst.avgFocusPct ? d : worst));
  }

  return {
    totalMissions: reports.length,
    averageFocusPct,
    mostCommonDistraction,
    bestDay,
    worstDay,
    chartData: dayStats.slice(-14), // last 14 active days, chronological
    allTimeBosses: allTimeBosses.slice(0, 5)
  };
}
