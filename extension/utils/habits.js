// utils/habits.js
// Pure functions for the habit tracker. Deliberately separate from
// gamification.js's Challenges (time-boxed "avoid X for N days") — habits
// here are recurring routines the person is trying to *build*, checked off
// once a day, with their own streak math. Framed around cue -> routine ->
// reward so the UI can ask for those explicitly, which the behavior-change
// literature treats as the actual unit that makes a habit stick.

import { HABIT_FREQUENCY } from './constants.js';

/** YYYY-MM-DD in local time — matches analytics.js's dayKey so the two systems agree on "what day is it". */
export function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Creates a new habit record. */
export function createHabit({ name, cue, reward, frequency = HABIT_FREQUENCY.DAILY, days = [0, 1, 2, 3, 4, 5, 6] }) {
  return {
    id: crypto.randomUUID(),
    name,
    cue: cue || '',
    reward: reward || '',
    frequency,
    days: frequency === HABIT_FREQUENCY.WEEKDAYS ? [1, 2, 3, 4, 5] : days,
    createdAt: Date.now(),
    checkIns: {}, // { 'YYYY-MM-DD': true }
    bestStreak: 0
  };
}

/** True if `habit` is scheduled for the given day-of-week (0=Sun..6=Sat). */
function isScheduledDay(habit, dow) {
  if (habit.frequency === HABIT_FREQUENCY.DAILY) return true;
  if (habit.frequency === HABIT_FREQUENCY.WEEKDAYS) return dow >= 1 && dow <= 5;
  return (habit.days || []).includes(dow);
}

/**
 * Current streak: consecutive scheduled days, walking backward from today,
 * that are either checked in or not-yet-due (so a habit scheduled for
 * weekdays only doesn't get "broken" by a Saturday with no check-in).
 */
export function computeStreak(habit, now = Date.now()) {
  let streak = 0;
  let cursor = new Date(now);
  cursor.setHours(0, 0, 0, 0);

  // If today is scheduled and not yet checked in, don't count it against the
  // streak yet — walk starts from yesterday until today's box is ticked.
  const todayKey = dayKey(cursor.getTime());
  const todayScheduled = isScheduledDay(habit, cursor.getDay());
  if (todayScheduled && !habit.checkIns[todayKey]) {
    cursor.setDate(cursor.getDate() - 1);
  }

  for (let i = 0; i < 3650; i++) { // hard cap so a malformed habit can't loop forever
    const dow = cursor.getDay();
    if (isScheduledDay(habit, dow)) {
      const key = dayKey(cursor.getTime());
      if (habit.checkIns[key]) {
        streak += 1;
      } else {
        break;
      }
    }
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/** Toggles today's check-in for a habit, updates bestStreak, and returns the updated habit + whether it just completed today. */
export function toggleTodayCheckIn(habit, now = Date.now()) {
  const key = dayKey(now);
  const updated = structuredClone(habit);
  const wasChecked = !!updated.checkIns[key];
  if (wasChecked) {
    delete updated.checkIns[key];
  } else {
    updated.checkIns[key] = true;
  }
  const streak = computeStreak(updated, now);
  updated.bestStreak = Math.max(updated.bestStreak || 0, streak);
  return { habit: updated, justCompleted: !wasChecked, streak };
}

/** GitHub-style heatmap cells for one habit over the last `days` days. */
export function computeHabitHeatmap(habit, days = 84, now = Date.now()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const cells = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const key = dayKey(d.getTime());
    const scheduled = isScheduledDay(habit, d.getDay());
    cells.push({ date: key, scheduled, done: !!habit.checkIns[key] });
  }
  return cells;
}

/** Overall completion rate (done / scheduled) over the last `days` days — used for the habit list summary. */
export function computeCompletionRate(habit, days = 28, now = Date.now()) {
  const cells = computeHabitHeatmap(habit, days, now).filter((c) => c.scheduled);
  if (!cells.length) return null;
  const done = cells.filter((c) => c.done).length;
  return Math.round((done / cells.length) * 100);
}

export { isScheduledDay };
