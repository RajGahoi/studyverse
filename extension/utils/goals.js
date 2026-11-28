// utils/goals.js
// Pure functions for the monthly Goals planner. A goal is written against a
// specific calendar day; it can be struck through when done, or pinned to
// the Backlog when it didn't get finished so it stays visible (independent
// of the day grid) until it's completed or reassigned to a new day.
//
// Nothing here touches chrome.* — plain data in, plain data out — matching
// the convention set by habits.js / analytics.js.

import { GOAL_STATUS } from './constants.js';

/** YYYY-MM-DD in local time — matches habits.js/analytics.js's dayKey. */
export function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** YYYY-MM in local time. */
export function monthKey(ts) {
  return dayKey(ts).slice(0, 7);
}

/** Creates a new goal record for the given YYYY-MM-DD day string. */
export function createGoal(text, date) {
  return {
    id: crypto.randomUUID(),
    text,
    date,               // the day it was originally written for, 'YYYY-MM-DD'
    status: GOAL_STATUS.OPEN, // 'open' | 'done' | 'backlog'
    createdAt: Date.now(),
    completedAt: null
  };
}

/** Returns a new goals array with one goal's status flipped/set. Backlogging clears any completedAt. */
export function setGoalStatus(goals, goalId, status) {
  return goals.map((g) => {
    if (g.id !== goalId) return g;
    return {
      ...g,
      status,
      completedAt: status === GOAL_STATUS.DONE ? Date.now() : null
    };
  });
}

/** Moves a backlog (or any) goal onto a new day, e.g. "carry forward to today", clearing done/backlog state. */
export function rescheduleGoal(goals, goalId, newDate) {
  return goals.map((g) => (g.id === goalId ? { ...g, date: newDate, status: GOAL_STATUS.OPEN, completedAt: null } : g));
}

export function deleteGoal(goals, goalId) {
  return goals.filter((g) => g.id !== goalId);
}

/** All goals written for one specific day, oldest first. */
export function goalsForDay(goals, date) {
  return goals.filter((g) => g.date === date).sort((a, b) => a.createdAt - b.createdAt);
}

/** Every goal currently marked as Backlog, across all months, most recently backlogged first. */
export function backlogGoals(goals) {
  return goals
    .filter((g) => g.status === GOAL_STATUS.BACKLOG)
    .sort((a, b) => (b.completedAt || b.createdAt) - (a.createdAt || 0));
}

/**
 * Builds a Sun-Sat calendar grid for the given year/monthIndex (0 = Jan),
 * padded with the trailing days of the previous month and leading days of
 * the next so every week row has exactly 7 cells — the same shape a paper
 * wall calendar uses. Returns a flat array of week rows.
 */
export function buildMonthGrid(year, monthIndex) {
  const firstOfMonth = new Date(year, monthIndex, 1);
  const startDow = firstOfMonth.getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();

  const cells = [];
  // Leading padding from the previous month.
  for (let i = 0; i < startDow; i++) {
    const d = new Date(year, monthIndex, 1 - (startDow - i));
    cells.push({ date: dayKey(d.getTime()), dayNum: d.getDate(), inMonth: false });
  }
  // The month itself.
  for (let day = 1; day <= daysInMonth; day++) {
    const d = new Date(year, monthIndex, day);
    cells.push({ date: dayKey(d.getTime()), dayNum: day, inMonth: true });
  }
  // Trailing padding so the grid is a whole number of weeks.
  while (cells.length % 7 !== 0) {
    const last = new Date(cells[cells.length - 1].date);
    last.setDate(last.getDate() + 1);
    cells.push({ date: dayKey(last.getTime()), dayNum: last.getDate(), inMonth: false });
  }

  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

export const MONTH_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---------------------------------------------------------------------------
// Analytics — goals are never deleted from storage automatically (there's no
// history cap here, unlike missionHistory), so this reads the full lifetime
// record every time. That's the "forever" track record: every goal ever
// written stays in chrome.storage.local until the person deletes it themselves.
// ---------------------------------------------------------------------------

/** Lifetime totals across every goal ever written, regardless of month. */
export function computeLifetimeGoalStats(goals) {
  const total = goals.length;
  const done = goals.filter((g) => g.status === GOAL_STATUS.DONE).length;
  const backlog = goals.filter((g) => g.status === GOAL_STATUS.BACKLOG).length;
  const open = total - done - backlog;
  const completionRate = total > 0 ? Math.round((done / total) * 100) : null;

  // Longest run of consecutive calendar days (up to today) with at least one
  // goal completed — a simple "goal streak", mirroring the habit streak idea.
  const doneDates = new Set(goals.filter((g) => g.status === GOAL_STATUS.DONE).map((g) => g.date));
  let currentStreak = 0;
  let cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  for (let i = 0; i < 3650; i++) {
    const key = dayKey(cursor.getTime());
    if (doneDates.has(key)) {
      currentStreak += 1;
    } else if (key !== dayKey(Date.now())) {
      // Allow "today" to be empty without breaking the streak (it isn't over yet).
      break;
    }
    cursor.setDate(cursor.getDate() - 1);
  }

  return { total, done, backlog, open, completionRate, currentStreak };
}

/**
 * Every month that has at least one goal, newest first — the full track
 * record for the "Monthly Analytics" table/chart. Each entry: { month
 * ('YYYY-MM'), label, total, done, backlog, open, completionRate }.
 */
export function computeMonthlyGoalBreakdown(goals) {
  const byMonth = new Map();
  for (const g of goals) {
    const key = g.date.slice(0, 7);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(g);
  }
  const rows = [...byMonth.entries()].map(([month, monthGoals]) => {
    const total = monthGoals.length;
    const done = monthGoals.filter((g) => g.status === GOAL_STATUS.DONE).length;
    const backlog = monthGoals.filter((g) => g.status === GOAL_STATUS.BACKLOG).length;
    const open = total - done - backlog;
    const completionRate = total > 0 ? Math.round((done / total) * 100) : null;
    const [y, m] = month.split('-').map(Number);
    return { month, label: `${MONTH_LABELS[m - 1]} ${y}`, total, done, backlog, open, completionRate };
  });
  rows.sort((a, b) => (a.month < b.month ? 1 : -1));
  return rows;
}
