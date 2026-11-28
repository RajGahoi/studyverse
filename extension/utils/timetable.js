// utils/timetable.js
// Pure helpers for the weekly Timetable feature (subjects + schedule blocks
// + exam countdown + a daily checklist derived from today's schedule row).
// No chrome.* calls — same "pure logic, testable, reusable from any page"
// pattern as analytics.js / habits.js / gamification.js.

import { DAY_ORDER } from './constants.js';

/** Turns "Data Structures" into a unique storage key like 'data-structures', 'data-structures-2' on collision. */
export function slugify(name, existingKeys = new Set()) {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'subject';
  let key = base;
  let n = 2;
  while (existingKeys.has(key)) {
    key = `${base}-${n}`;
    n += 1;
  }
  return key;
}

/** Today's key into DAY_ORDER ('mon'..'sun'), local time. JS getDay() is 0=Sun..6=Sat. */
export function getTodayDayName(now = new Date()) {
  const jsDay = now.getDay(); // 0=Sun
  return DAY_ORDER[(jsDay + 6) % 7]; // shift so 0=Mon..6=Sun matches DAY_ORDER
}

function dateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Days/hours/minutes remaining until `examDateIso` (a 'YYYY-MM-DD' string),
 * counting down to the end of that day. Returns null if no date is set.
 */
export function computeCountdown(examDateIso, now = Date.now()) {
  if (!examDateIso) return null;
  const target = new Date(`${examDateIso}T23:59:59`).getTime();
  const diff = target - now;
  if (diff <= 0) return { expired: true, days: 0, hours: 0, minutes: 0 };
  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  return { expired: false, days, hours, minutes };
}

/**
 * Today's schedule rows that map to a real (non-deleted) subject, with
 * their done/not-done state for today read from timetable.checklistDone.
 * Rows referencing a subject that's since been removed are skipped —
 * deleting a subject shouldn't spawn a checklist item nobody can categorize.
 */
export function computeTodayChecklist(timetable, now = Date.now()) {
  const dayName = getTodayDayName(new Date(now));
  const rows = timetable.schedule[dayName] || [];
  const today = dateKey(new Date(now));
  const doneMap = timetable.checklistDone[today] || {};

  const items = [];
  rows.forEach(([time, activity, note, subjectKey], idx) => {
    if (!subjectKey || !timetable.subjects[subjectKey]) return;
    items.push({ idx, time, activity, note, subjectKey, done: !!doneMap[idx] });
  });

  return { items, total: items.length, doneCount: items.filter((i) => i.done).length, dayName };
}

/** Toggles a schedule row's done state for *today* (mutates timetable.checklistDone in place). */
export function toggleChecklistItem(timetable, idx, now = Date.now()) {
  const today = dateKey(new Date(now));
  if (!timetable.checklistDone[today]) timetable.checklistDone[today] = {};
  if (timetable.checklistDone[today][idx]) delete timetable.checklistDone[today][idx];
  else timetable.checklistDone[today][idx] = true;
  return timetable;
}
