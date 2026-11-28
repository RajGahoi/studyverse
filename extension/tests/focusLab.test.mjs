// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../utils/focusLab.js';
import { applyAction as act } from '../utils/focusLabActions.js';

const fresh = () => ({ lab: L.defaultLab(), sessions: [] });
const T0 = new Date(2026, 2, 9, 9, 0, 0).getTime(); // Mon 9 Mar 2026 09:00
const M = 60000;
function proj(st, name = 'Calculus', parentId = null, category = 'university') { return act(st, 'addProject', { name, parentId, category }, T0).result; }

test('projects: tree, category inheritance, status inheritance, name clash, delete rules', () => {
  const st = fresh(); const a = proj(st); const b = proj(st, 'Limits', a.id, 'coding');
  assert.equal(b.category, 'university', 'children inherit root category');
  assert.throws(() => proj(st, 'calculus'), /already exists/);
  act(st, 'setProjectStatus', { id: a.id, status: 'completed' }, T0);
  const rows = L.buildProjectList(st.lab);
  assert.equal(rows[1].effectiveStatus, 'completed'); assert.equal(rows[1].inheritedFrom.id, a.id);
  assert.equal(L.buildProjectList(st.lab, { hideCompleted: true }).length, 0);
  assert.equal(L.startableProjects(st.lab).length, 0);
  assert.throws(() => act(st, 'deleteProject', { id: a.id }, T0), /sub-projects/);
  assert.throws(() => act(st, 'updateProject', { id: a.id, patch: { parentId: b.id } }, T0), /inside itself/);
  assert.equal(L.pathLabel(st.lab, b.id), 'Calculus › Limits');
});

test('strict timer: bounds, no pause, completes into prompt, extend, caps at planned time', () => {
  const st = fresh(); const p = proj(st);
  assert.throws(() => act(st, 'start', { projectId: p.id, minutes: 5, strict: true }, T0), /between 10 and 180/);
  act(st, 'start', { projectId: p.id, minutes: 25, strict: true }, T0);
  assert.throws(() => act(st, 'pause', {}, T0 + M), /can’t be paused/);
  assert.throws(() => act(st, 'finishEarly', {}, T0 + M), /forfeit/);
  assert.equal(L.describeActive(st.lab, T0 + 5 * M).remainingMs, 20 * M);
  // service worker slept for an hour: session still credited exactly 25 min
  act(st, 'advance', {}, T0 + 27 * M);
  assert.equal(st.sessions.length, 1); assert.equal(st.sessions[0].workMs, 25 * M);
  assert.equal(st.lab.active.phase, 'prompt');
  act(st, 'extend', {}, T0 + 28 * M);
  assert.equal(L.describeActive(st.lab, T0 + 28 * M).extension, true);
  act(st, 'advance', {}, T0 + 34 * M);
  assert.equal(st.sessions.length, 2); assert.equal(st.sessions[1].workMs, 5 * M);
  act(st, 'dismiss', {}, T0 + 35 * M); assert.equal(st.lab.active, null);
});

test('prompt closes itself after the TTL', () => {
  const st = fresh(); const p = proj(st);
  act(st, 'start', { projectId: p.id, minutes: 10, strict: true }, T0);
  act(st, 'advance', {}, T0 + 10 * M);
  assert.equal(st.lab.active.phase, 'prompt');
  act(st, 'advance', {}, T0 + 10 * M + L.PROMPT_TTL_MS + 1);
  assert.equal(st.lab.active, null);
});

test('flexible: pause/resume excludes paused time; finishEarly saves; <1 min is dropped', () => {
  const st = fresh(); const p = proj(st);
  act(st, 'start', { projectId: p.id, minutes: 30, strict: false }, T0);
  act(st, 'pause', {}, T0 + 10 * M); act(st, 'resume', {}, T0 + 40 * M);
  act(st, 'finishEarly', {}, T0 + 45 * M);
  assert.equal(st.sessions[0].workMs, 15 * M); assert.equal(st.sessions[0].outcome, 'stopped');
  assert.equal(st.sessions[0].intervals.length, 2);
  act(st, 'start', { projectId: p.id, minutes: 30, strict: false }, T0 + 50 * M);
  assert.equal(act(st, 'finishEarly', {}, T0 + 50 * M + 20000).result.saved, false);
  assert.equal(st.sessions.length, 1);
});

test('forfeit logs a forfeited session with no time and costs RP', () => {
  const st = fresh(); const p = proj(st); st.lab.prefs.dailyTargetMin = 0;
  act(st, 'start', { projectId: p.id, minutes: 60, strict: true }, T0);
  act(st, 'forfeit', {}, T0 + 3 * M);
  assert.equal(st.sessions[0].outcome, 'forfeited'); assert.equal(st.sessions[0].workMs, 0);
  assert.equal(L.todayMs(st.lab, st.sessions, T0 + 4 * M), 0);
  assert.equal(L.computeRank(st.lab, st.sessions, T0 + 4 * M).rp, 0, 'rp never goes below zero');
});

test('continuous: work → short break → work, long break every Nth, stop after phase', () => {
  const st = fresh(); const p = proj(st); st.lab.prefs.longBreakEvery = 2;
  act(st, 'start', { projectId: p.id, minutes: 10, strict: true, continuous: true }, T0);
  act(st, 'advance', {}, T0 + 10 * M);
  assert.equal(st.lab.active.phase, 'break'); assert.equal(st.lab.active.kind, 'short');
  act(st, 'advance', {}, T0 + 15 * M);
  assert.equal(st.lab.active.phase, 'work'); assert.equal(st.lab.active.cycle, 2);
  act(st, 'advance', {}, T0 + 25 * M);
  assert.equal(st.lab.active.kind, 'long');
  act(st, 'stopCycle', {}, T0 + 26 * M);
  act(st, 'advance', {}, T0 + 25 * M + st.lab.prefs.longBreakMin * M);
  assert.equal(st.lab.active, null); assert.equal(st.sessions.length, 2);
});

test('rank: strict 1 RP/min, flexible 0.5, goal bonus, free miss per week then penalty, rest days exempt', () => {
  const st = fresh(); const p = proj(st); st.lab.prefs.dailyTargetMin = 60;
  const day = (d, mins, strict = true) => { const s = T0 + d * 86400000; act(st, 'start', { projectId: p.id, minutes: mins, strict }, s); act(st, 'advance', {}, s + mins * M); act(st, 'dismiss', {}, s + mins * M + 1); };
  day(0, 60); // Mon: 60 + 10 bonus = 70
  assert.equal(L.computeRank(st.lab, st.sessions, T0 + 5000 + 60 * M).rp, 70);
  day(1, 60, false); // Tue flexible: +30 +10 = 110 => bronze
  const r = L.computeRank(st.lab, st.sessions, T0 + 86400000 + 61 * M);
  assert.equal(r.rp, 110); assert.equal(r.rank.id, 'bronze'); assert.equal(r.history[0].direction, 'up');
  // Wed missed: first miss of the week is free. Thu missed: penalty (4 + 1*3 = 7)
  const thu = T0 + 3 * 86400000 + 12 * 3600000;
  const rt = L.computeRank(st.lab, st.sessions, thu);
  assert.equal(rt.rp, 110, 'Wed is the free miss; Thu is today so its penalty is only pending');
  assert.equal(rt.pendingPenalty, 7);
  assert.equal(L.computeRank(st.lab, st.sessions, thu + 86400000).rp, 103, 'Thu closed: penalty applied');
});

test('rank: pending penalty / dropRisk, rest day', () => {
  const st = fresh(); const p = proj(st); st.lab.prefs.dailyTargetMin = 60;
  const s0 = T0; act(st, 'start', { projectId: p.id, minutes: 95, strict: true }, s0); act(st, 'advance', {}, s0 + 95 * M); act(st, 'dismiss', {}, s0 + 96 * M);
  // Mon: 95 + 10 = 105 (bronze, min 100). Tue missed (free). Wed today with free used? Tue used the free miss of the week.
  const wed = T0 + 2 * 86400000 + 8 * 3600000;
  const r = L.computeRank(st.lab, st.sessions, wed);
  assert.equal(r.pendingPenalty, 7); assert.equal(r.dropRisk, true); assert.equal(r.minutesToSafe, 60);
  st.lab.prefs.restDays.push(L.dayKeyOf(wed));
  assert.equal(L.computeRank(st.lab, st.sessions, wed).pendingPenalty, 0);
});

test('stats: week totals, delta, by project, rollup, heatmap, patterns, streaks, grid', () => {
  const st = fresh(); const p = proj(st); const q = proj(st, 'DSA', null, 'coding');
  const run = (pid, at, mins) => { act(st, 'start', { projectId: pid, minutes: mins, strict: true }, at); act(st, 'advance', {}, at + mins * M); act(st, 'dismiss', {}, at + mins * M + 1); };
  run(p.id, T0, 60); run(q.id, T0 + 86400000, 30); run(p.id, T0 - 7 * 86400000, 30);
  const s = L.computePeriodStats(st.lab, st.sessions, { kind: 'week', anchor: T0, weekStart: 1 });
  assert.equal(s.totalMs, 90 * M); assert.equal(s.activeDays, 2); assert.equal(s.sessionCount, 2);
  assert.equal(s.prev.totalMs, 30 * M); assert.equal(s.prev.deltaPct, 200);
  assert.equal(s.byProject[0].name, 'Calculus'); assert.equal(s.byProject[0].pct, 67);
  assert.equal(s.series.length, 7); assert.equal(s.rolling.length, 7);
  const filtered = L.computePeriodStats(st.lab, st.sessions, { kind: 'week', anchor: T0, weekStart: 1, projectId: q.id });
  assert.equal(filtered.totalMs, 30 * M);
  const day = L.computePeriodStats(st.lab, st.sessions, { kind: 'day', anchor: T0 });
  assert.equal(day.series[9].ms, 60 * M);
  assert.equal(L.computePeriodStats(st.lab, st.sessions, { kind: 'year', anchor: T0 }).series.length, 12);
  assert.throws(() => L.computePeriodStats(st.lab, st.sessions, { kind: 'custom', custom: { from: '2020-01-01', to: '2026-01-01' } }), /400/);
  const hm = L.computeStudyHeatmap(st.lab, st.sessions, { weeks: 4, weekStart: 1, now: T0 });
  assert.equal(hm.columns.length, 4); assert.equal(hm.columns[3][0].ms, 60 * M);
  assert.equal(L.computePatterns(st.lab, st.sessions).bestHour, 9);
  const idx = L.buildDayIndex(st.sessions, st.lab.rollup);
  assert.deepEqual(L.computeStreaks(idx, M, T0 + 86400000 + 5 * 3600000), { current: 2, best: 2 });
  const grid = L.buildTenMinuteGrid(st.sessions, L.dayKeyOf(T0));
  assert.equal(grid[54].cover, 1); assert.equal(grid[59].cover, 1); assert.equal(grid[60].ms, 0);
  assert.equal(grid.reduce((a, c) => a + c.ms, 0), 60 * M);
  const cat = L.buildCategoryDaily(st.lab, st.sessions, 35, T0 + 86400000);
  assert.equal(cat.find((r) => r.category === 'university' && r.day === L.dayKeyOf(T0)).minutes, 60);
});

test('merge + reassign recalculates; pruning folds old sessions into rollup without changing totals', () => {
  const st = fresh(); const a = proj(st); const b = proj(st, 'B');
  act(st, 'start', { projectId: a.id, minutes: 20, strict: true }, T0); act(st, 'advance', {}, T0 + 20 * M); act(st, 'dismiss', {}, T0 + 21 * M);
  const sid = st.sessions[0].id; act(st, 'reassignSession', { sessionId: sid, projectId: b.id }, T0);
  assert.equal(act(st, 'mergeProjects', { srcId: b.id, dstId: a.id }, T0).result.moved, 1);
  assert.equal(st.sessions[0].projectId, a.id); assert.ok(!L.getProject(st.lab, b.id));
  const before = L.todayMs(st.lab, st.sessions, T0 + 30 * M);
  for (let i = 0; i < L.MAX_SESSIONS + 5; i++) st.sessions.push({ id: `x${i}`, projectId: a.id, startedAt: T0 - 400 * 86400000 + i * 1000, endedAt: T0 - 400 * 86400000 + i * 1000 + 60000, workMs: 60000, mode: 'flexible', outcome: 'stopped', intervals: [[T0 - 400 * 86400000 + i * 1000, T0 - 400 * 86400000 + i * 1000 + 60000]] });
  const totalBefore = [...L.buildDayIndex(st.sessions, st.lab.rollup).values()].reduce((s, m) => s + [...m.values()].reduce((x, y) => x + y, 0), 0);
  act(st, 'start', { projectId: a.id, minutes: 10, strict: true }, T0 + 40 * M); act(st, 'advance', {}, T0 + 50 * M);
  assert.ok(st.sessions.length <= L.MAX_SESSIONS);
  const totalAfter = [...L.buildDayIndex(st.sessions, st.lab.rollup).values()].reduce((s, m) => s + [...m.values()].reduce((x, y) => x + y, 0), 0);
  assert.equal(totalAfter, totalBefore + 10 * M);
  assert.equal(L.todayMs(st.lab, st.sessions, T0 + 30 * M) >= before, true);
});

test('todos: carry over, done tracking; prefs validation; redaction; achievements', () => {
  const st = fresh(); const p = proj(st);
  const yesterday = L.dayKeyOf(T0 - 86400000); const today = L.dayKeyOf(T0);
  const t = act(st, 'addTodo', { title: '  Read ch.3 ', projectId: p.id, dueDay: yesterday }, T0).result;
  assert.equal(t.title, 'Read ch.3');
  assert.equal(L.planForDay(st.lab, today, today).carried.length, 1);
  assert.equal(act(st, 'carryOverTodos', { toDay: today }, T0).result.moved, 1);
  act(st, 'toggleTodo', { id: t.id }, T0);
  assert.equal(L.planForDay(st.lab, today, today).due[0].done, true);
  assert.throws(() => act(st, 'setPrefs', { weekStart: 3 }, T0), /Monday/);
  act(st, 'setPrefs', { workMin: 9999, tick: 'clock', dDayDate: '2026-12-01', dDayLabel: 'Finals' }, T0);
  assert.equal(st.lab.prefs.workMin, 180); assert.equal(L.dDayInfo(st.lab.prefs, T0).label, 'D-267');
  assert.throws(() => act(st, 'nope', {}, T0), /Unknown action/);
  const red = L.redactBundle({ data: { missionHistory: [{ name: 'Secret thing', goal: 'x', events: [{ url: 'https://a.com/b', domain: 'a.com', duration: 5 }] }], focusLab: st.lab } });
  assert.ok(!JSON.stringify(red).includes('Secret') && !JSON.stringify(red).includes('a.com')); assert.equal(red.data.missionHistory[0].events[0].duration, 5);
  const ach = L.evaluateAchievements(st.lab, st.sessions, T0);
  assert.equal(ach.items.find((i) => i.id === 'first').earned, false);
});
