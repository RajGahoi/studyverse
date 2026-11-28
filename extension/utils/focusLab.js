// utils/focusLab.js
// Focus Lab — pure, read-side logic (no chrome.*, no DOM). Everything here is a
// function of ({lab, sessions}) so it can be unit-tested in Node and reused by
// the dashboard, background worker and backup tooling.
//
// Data model
//   lab:      { v, projects[], todos[], prefs{}, active|null, lastProjectId, rollup{day:{pid:ms}} }
//   sessions: [{ id, projectId, startedAt, endedAt, workMs, mode:'strict'|'flexible',
//               outcome:'completed'|'stopped'|'forfeited', note, intervals:[[start,end]] }]
// Rank points, ranks, stats, achievements are all DERIVED from sessions, so
// re-assigning a session or resetting stats can never leave them out of sync.

export const MIN = 60000;
export const DAY = 86400000;
export const PROMPT_TTL_MS = 3 * MIN;
export const MAX_SESSIONS = 4000;
export const FORFEIT_PENALTY_RP = 15;
export const GOAL_BONUS_RP = 10;

export const CATEGORIES = [
  { id: 'university', emoji: '🎓', label: 'University' },
  { id: 'coding', emoji: '💻', label: 'Coding' },
  { id: 'school', emoji: '🏫', label: 'School' },
  { id: 'language', emoji: '🗣️', label: 'Languages' },
  { id: 'exam', emoji: '📝', label: 'Exam prep' },
  { id: 'other', emoji: '📚', label: 'Other' }
];
export const RANKS = [
  { id: 'seed', emoji: '🌱', label: 'Seedling', min: 0 },
  { id: 'bronze', emoji: '🥉', label: 'Bronze', min: 100 },
  { id: 'silver', emoji: '🥈', label: 'Silver', min: 300 },
  { id: 'gold', emoji: '🥇', label: 'Gold', min: 650 },
  { id: 'platinum', emoji: '💠', label: 'Platinum', min: 1100 },
  { id: 'diamond', emoji: '💎', label: 'Diamond', min: 1800 },
  { id: 'master', emoji: '🏆', label: 'Master', min: 2800 },
  { id: 'legend', emoji: '👑', label: 'Legend', min: 4200 }
];
export const TICK_STYLES = [
  { id: 'off', label: 'Off' }, { id: 'soft', label: 'Soft tick' },
  { id: 'clock', label: 'Clock' }, { id: 'wood', label: 'Wood block' }
];
export const PERIOD_KINDS = ['day', 'week', 'month', 'year', 'custom'];
export const PALETTE = ['#4F7CFF', '#14A97B', '#E8933F', '#E24E86', '#8B5CF6', '#06B6D4', '#EAB308', '#F97316', '#64748B', '#10B981'];

// --------------------------------------------------------------- defaults ---
export function defaultPrefs() {
  return {
    workMin: 25, breakMin: 5, longBreakMin: 15, longBreakEvery: 4,
    overtimeEnabled: true, overtimeIncrementMin: 5, dailyTargetMin: 120, weekStart: 1,
    tick: 'off', tickVolume: 0.4, dDayDate: '', dDayLabel: '',
    strict: true, continuous: false, blockDistractions: false, keepAwake: true, dimScreen: false,
    stayAway: false, sharePresence: false, shareProjectNames: false, restDays: []
  };
}
export function defaultLab() {
  return { v: 1, projects: [], todos: [], prefs: defaultPrefs(), active: null, lastProjectId: null, rollup: {} };
}
export function normalizeLab(raw) {
  const base = defaultLab();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base, ...raw,
    projects: Array.isArray(raw.projects) ? raw.projects : [],
    todos: Array.isArray(raw.todos) ? raw.todos : [],
    prefs: { ...base.prefs, ...(raw.prefs || {}), restDays: Array.isArray(raw.prefs?.restDays) ? raw.prefs.restDays : [] },
    rollup: raw.rollup && typeof raw.rollup === 'object' ? raw.rollup : {}
  };
}

// ------------------------------------------------------------------ dates ---
const pad = (n) => String(n).padStart(2, '0');
export const isDayKey = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(dayStart(s));
export function dayKeyOf(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
export function dayStart(key) { const [y, m, d] = String(key).split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
export function addDaysKey(key, n) { const [y, m, d] = key.split('-').map(Number); return dayKeyOf(new Date(y, m - 1, d + n).getTime()); }
export const dayDiff = (a, b) => Math.round((dayStart(b) - dayStart(a)) / DAY);
function weekStartKey(key, weekStart) {
  const dow = new Date(dayStart(key)).getDay();
  return addDaysKey(key, -((dow - weekStart + 7) % 7));
}
function keysBetween(from, to) { const out = []; for (let k = from; k <= to; k = addDaysKey(k, 1)) out.push(k); return out; }
const fmtDay = (key, opts) => new Date(dayStart(key)).toLocaleDateString(undefined, opts);

// --------------------------------------------------------------- projects ---
export const getProject = (lab, id) => (id ? lab.projects.find((p) => p.id === id) || null : null);
export function childrenOf(lab, id) { return lab.projects.filter((p) => (p.parentId || null) === (id || null)); }
export function descendantIds(lab, id) {
  const out = []; const stack = [id];
  while (stack.length) { const cur = stack.pop(); for (const c of lab.projects) if (c.parentId === cur) { out.push(c.id); stack.push(c.id); } }
  return out;
}
export function ancestorsOf(lab, id) {
  const out = []; let p = getProject(lab, id); const seen = new Set();
  while (p && p.parentId && !seen.has(p.id)) { seen.add(p.id); p = getProject(lab, p.parentId); if (p) out.push(p); }
  return out;
}
export const rootOf = (lab, id) => { const a = ancestorsOf(lab, id); return a.length ? a[a.length - 1] : getProject(lab, id); };
export function pathLabel(lab, id) {
  const p = getProject(lab, id);
  if (!p) return 'Unassigned';
  return [...ancestorsOf(lab, id).reverse(), p].map((x) => x.name).join(' › ');
}
export function depthOf(lab, id) { return ancestorsOf(lab, id).length; }
export function effectiveStatus(lab, id) {
  const p = getProject(lab, id);
  if (!p) return { status: 'active', inheritedFrom: null };
  for (const a of ancestorsOf(lab, id).reverse()) { // top-most non-active ancestor wins
    if (a.status && a.status !== 'active') return { status: a.status, inheritedFrom: a };
  }
  return { status: p.status || 'active', inheritedFrom: null };
}
export function buildProjectList(lab, { query = '', hideCompleted = false, hideSuspended = false } = {}) {
  const q = query.trim().toLowerCase();
  const matches = new Set();
  if (q) {
    for (const p of lab.projects) {
      if (p.name.toLowerCase().includes(q) || (p.notes || '').toLowerCase().includes(q)) {
        matches.add(p.id); for (const a of ancestorsOf(lab, p.id)) matches.add(a.id);
      }
    }
  }
  const rows = [];
  const walk = (parentId, depth) => {
    const kids = childrenOf(lab, parentId).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.name.localeCompare(b.name));
    for (const p of kids) {
      const es = effectiveStatus(lab, p.id);
      const hidden = (q && !matches.has(p.id)) || (hideCompleted && es.status === 'completed') || (hideSuspended && es.status === 'suspended');
      if (!hidden) rows.push({ project: p, depth, effectiveStatus: es.status, inheritedFrom: es.inheritedFrom });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}
export const startableProjects = (lab) => buildProjectList(lab).filter((r) => r.effectiveStatus === 'active').map((r) => r.project);

// ------------------------------------------------------------ slices/index ---
function* sliceSession(s) {
  if (s.outcome === 'forfeited') return;
  const iv = s.intervals?.length ? s.intervals : (s.workMs > 0 ? [[s.endedAt - s.workMs, s.endedAt]] : []);
  for (const [a, b] of iv) {
    let cur = a;
    while (cur < b) {
      const key = dayKeyOf(cur);
      const next = Math.min(b, dayStart(addDaysKey(key, 1)));
      if (next <= cur) break;
      yield { day: key, pid: s.projectId || '', start: cur, end: next, ms: next - cur, mode: s.mode };
      cur = next;
    }
  }
}
export function* allSlices(sessions) { for (const s of sessions) yield* sliceSession(s); }

/** Map<day, Map<projectId, ms>> from sessions plus the archived rollup. */
export function buildDayIndex(sessions, rollup = {}) {
  const idx = new Map();
  const add = (day, pid, ms) => { if (!idx.has(day)) idx.set(day, new Map()); const m = idx.get(day); m.set(pid, (m.get(pid) || 0) + ms); };
  for (const sl of allSlices(sessions)) add(sl.day, sl.pid, sl.ms);
  for (const [day, m] of Object.entries(rollup || {})) for (const [pid, ms] of Object.entries(m)) add(day, pid, ms);
  return idx;
}
const sumMap = (m, ids) => { let t = 0; if (m) for (const [pid, ms] of m) if (!ids || ids.has(pid)) t += ms; return t; };
const idSet = (lab, projectId) => (projectId ? new Set([projectId, ...descendantIds(lab, projectId)]) : null);
export const todayMs = (lab, sessions, now = Date.now()) => sumMap(buildDayIndex(sessions, lab.rollup).get(dayKeyOf(now)));

// ------------------------------------------------------------ active timer ---
export function describeActive(lab, now = Date.now()) {
  const a = lab.active;
  if (!a) return null;
  const elapsed = (a.accMs || 0) + (a.segStart ? Math.max(0, now - a.segStart) : 0);
  const base = { id: a.id, phase: a.phase, projectId: a.projectId, strict: !!a.strict, continuous: !!a.continuous, stopAfterPhase: !!a.stopAfterPhase, cycle: a.cycle || 1, kind: a.kind || null, extension: !!a.extension };
  if (a.phase === 'prompt') {
    return { ...base, paused: false, plannedMs: 0, elapsedMs: 0, remainingMs: Math.max(0, (a.promptAt || now) + PROMPT_TTL_MS - now) };
  }
  return { ...base, paused: a.phase === 'work' && !a.segStart, plannedMs: a.plannedMs, elapsedMs: elapsed, remainingMs: Math.max(0, a.plannedMs - elapsed) };
}
export function dDayInfo(prefs, now = Date.now()) {
  if (!isDayKey(prefs.dDayDate)) return null;
  const diff = dayDiff(dayKeyOf(now), prefs.dDayDate);
  return { name: prefs.dDayLabel || 'D-Day', days: diff, label: diff === 0 ? 'D-Day!' : diff > 0 ? `D-${diff}` : `D+${-diff}` };
}

// ------------------------------------------------------------------- todos ---
export function planForDay(lab, dayKey, todayKey) {
  const todos = lab.todos;
  const due = todos.filter((t) => t.dueDay === dayKey);
  const isToday = dayKey === todayKey;
  return {
    due,
    carried: isToday ? todos.filter((t) => !t.done && t.dueDay && t.dueDay < todayKey) : [],
    anytime: isToday ? todos.filter((t) => !t.done && !t.dueDay) : [],
    doneOther: todos.filter((t) => t.done && t.doneDay === dayKey && t.dueDay !== dayKey)
  };
}

// -------------------------------------------------------------------- rank ---
const rankIndex = (rp) => { let i = 0; RANKS.forEach((r, n) => { if (rp >= r.min) i = n; }); return i; };
const missPenalty = (rp) => 4 + rankIndex(rp) * 3;

export function computeRank(lab, sessions, now = Date.now()) {
  const prefs = lab.prefs;
  const target = (prefs.dailyTargetMin || 0) * MIN;
  const idx = buildDayIndex(sessions, lab.rollup);
  const gain = new Map(); const forfeits = new Map();
  for (const sl of allSlices(sessions)) gain.set(sl.day, (gain.get(sl.day) || 0) + (sl.ms / MIN) * (sl.mode === 'strict' ? 1 : 0.5));
  for (const [day, m] of Object.entries(lab.rollup || {})) gain.set(day, (gain.get(day) || 0) + (Object.values(m).reduce((s, x) => s + x, 0) / MIN) * 0.5);
  for (const s of sessions) if (s.outcome === 'forfeited') { const k = dayKeyOf(s.endedAt); forfeits.set(k, (forfeits.get(k) || 0) + 1); }
  const activeDays = [...new Set([...idx.keys(), ...forfeits.keys()])].sort();
  const today = dayKeyOf(now);
  const rest = new Set(prefs.restDays || []);
  let rp = 0; let prev = rankIndex(0); const history = []; const freeUsed = new Set();
  if (activeDays.length) {
    for (const key of keysBetween(activeDays[0], today)) {
      const isToday = key === today;
      const total = sumMap(idx.get(key));
      rp += gain.get(key) || 0;
      if (target > 0 && total >= target) rp += GOAL_BONUS_RP;
      rp -= (forfeits.get(key) || 0) * FORFEIT_PENALTY_RP;
      if (!isToday && target > 0 && total < target && !rest.has(key)) {
        const wk = weekStartKey(key, prefs.weekStart);
        if (!freeUsed.has(wk)) freeUsed.add(wk); else rp -= missPenalty(rp);
      }
      rp = Math.max(0, rp);
      const ri = rankIndex(rp);
      if (ri !== prev) { history.push({ day: key, direction: ri > prev ? 'up' : 'down', from: RANKS[prev].id, to: RANKS[ri].id }); prev = ri; }
    }
  }
  const ri = rankIndex(rp); const rank = RANKS[ri]; const next = RANKS[ri + 1] || null;
  const todayTotal = sumMap(idx.get(today));
  let pendingPenalty = 0;
  if (activeDays.length && target > 0 && todayTotal < target && !rest.has(today) && freeUsed.has(weekStartKey(today, prefs.weekStart))) pendingPenalty = missPenalty(rp);
  const minutesToSafe = target > todayTotal ? Math.ceil((target - todayTotal) / MIN) : 0;
  return {
    rp: Math.round(rp), rank, next, toNext: next ? Math.ceil(next.min - rp) : 0,
    progressPct: next ? Math.max(0, Math.min(100, ((rp - rank.min) / (next.min - rank.min)) * 100)) : 100,
    pendingPenalty, minutesToSafe,
    dropRisk: pendingPenalty > 0 && rank.min > 0 && rp - pendingPenalty < rank.min,
    history: history.reverse()
  };
}

// ------------------------------------------------------------ period stats ---
function rangeFromKeys(fromKey, toKey, label) {
  if (fromKey > toKey) [fromKey, toKey] = [toKey, fromKey];
  const days = keysBetween(fromKey, toKey);
  if (days.length > 400) throw new Error('Custom range is limited to 400 days.');
  return { fromKey, toKey, days, label: label || (fromKey === toKey ? fmtDay(fromKey, { dateStyle: 'medium' }) : `${fmtDay(fromKey, { month: 'short', day: 'numeric' })} – ${fmtDay(toKey, { month: 'short', day: 'numeric', year: 'numeric' })}`) };
}
export function periodRange(kind, anchor, weekStart = 1, custom = null) {
  const key = dayKeyOf(anchor); const d = new Date(anchor);
  if (kind === 'day') return rangeFromKeys(key, key, fmtDay(key, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }));
  if (kind === 'week') { const s = weekStartKey(key, weekStart); return rangeFromKeys(s, addDaysKey(s, 6)); }
  if (kind === 'month') {
    const s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
    return rangeFromKeys(s, dayKeyOf(new Date(d.getFullYear(), d.getMonth() + 1, 0).getTime()), d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
  }
  if (kind === 'year') return rangeFromKeys(`${d.getFullYear()}-01-01`, `${d.getFullYear()}-12-31`, String(d.getFullYear()));
  if (kind === 'custom') {
    if (!custom?.from || !custom?.to) throw new Error('Pick a start and end date.');
    const len = Math.abs(dayDiff(custom.from, custom.to)) + 1;
    return rangeFromKeys(key, addDaysKey(key, len - 1));
  }
  throw new Error(`Unknown period "${kind}"`);
}
export function shiftPeriod(kind, anchor, dir, weekStart = 1, custom = null) {
  const d = new Date(anchor);
  if (kind === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dir).getTime();
  if (kind === 'week') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * dir).getTime();
  if (kind === 'month') return new Date(d.getFullYear(), d.getMonth() + dir, 1).getTime();
  if (kind === 'year') return new Date(d.getFullYear() + dir, 0, 1).getTime();
  if (kind === 'custom' && custom) { const len = Math.abs(dayDiff(custom.from, custom.to)) + 1; return dayStart(addDaysKey(custom.from < custom.to ? custom.from : custom.to, dir * len)); }
  return anchor;
}

export function computePeriodStats(lab, sessions, { kind = 'week', anchor = Date.now(), weekStart = 1, custom = null, projectId = null } = {}) {
  const ids = idSet(lab, projectId);
  const idx = buildDayIndex(sessions, lab.rollup);
  const range = kind === 'custom' ? rangeFromKeys(custom?.from, custom?.to) : periodRange(kind, anchor, weekStart);
  const dayTotal = (k) => sumMap(idx.get(k), ids);
  const totals = range.days.map((k) => ({ day: k, ms: dayTotal(k) }));
  const totalMs = totals.reduce((s, x) => s + x.ms, 0);
  const active = totals.filter((x) => x.ms > 0);
  const best = active.reduce((b, x) => (!b || x.ms > b.ms ? x : b), null);

  // previous period for the delta
  let prevRange;
  if (kind === 'custom') { const len = range.days.length; prevRange = rangeFromKeys(addDaysKey(range.fromKey, -len), addDaysKey(range.fromKey, -1)); }
  else prevRange = periodRange(kind, shiftPeriod(kind, anchor, -1, weekStart), weekStart);
  const prevTotal = prevRange.days.reduce((s, k) => s + dayTotal(k), 0);

  let series;
  if (kind === 'day') {
    const hours = new Array(24).fill(0);
    for (const sl of allSlices(sessions)) {
      if (sl.day !== range.fromKey || (ids && !ids.has(sl.pid))) continue;
      let cur = sl.start;
      while (cur < sl.end) { const h = new Date(cur).getHours(); const nextHour = new Date(cur).setMinutes(60, 0, 0); const e = Math.min(sl.end, nextHour); hours[h] += e - cur; cur = e; }
    }
    series = hours.map((ms, h) => ({ key: String(h), label: String(h), ms }));
  } else if (kind === 'year') {
    const y = range.fromKey.slice(0, 4);
    series = Array.from({ length: 12 }, (_, m) => {
      const key = `${y}-${pad(m + 1)}`;
      const ms = totals.filter((t) => t.day.startsWith(key)).reduce((s, t) => s + t.ms, 0);
      return { key, label: new Date(Number(y), m, 1).toLocaleDateString(undefined, { month: 'short' }), ms };
    });
  } else {
    series = totals.map((t) => ({ key: t.day, label: kind === 'week' ? fmtDay(t.day, { weekday: 'short' }) : String(Number(t.day.slice(8))), ms: t.ms }));
  }
  const rolling = (kind === 'day' || kind === 'year') ? [] : range.days.map((k) => {
    let s = 0; for (let i = 0; i < 7; i++) s += dayTotal(addDaysKey(k, -i));
    return { day: k, avgMs: Math.round(s / 7) };
  });

  const byPid = new Map();
  for (const k of range.days) for (const [pid, ms] of idx.get(k) || []) if (!ids || ids.has(pid)) byPid.set(pid, (byPid.get(pid) || 0) + ms);
  const byProject = [...byPid.entries()].sort((a, b) => b[1] - a[1]).map(([pid, ms]) => {
    const p = getProject(lab, pid);
    return { projectId: pid || null, name: p ? p.name : 'Unassigned', color: p?.color || '#94A3B8', ms, pct: totalMs ? Math.round((ms / totalMs) * 100) : 0 };
  });

  const inRange = (s) => { const k = dayKeyOf(s.endedAt); return k >= range.fromKey && k <= range.toKey && (!ids || ids.has(s.projectId || '')); };
  const inSessions = sessions.filter(inRange);
  return {
    range, totalMs, activeDays: active.length, avgPerActiveDayMs: active.length ? Math.round(totalMs / active.length) : 0,
    sessionCount: inSessions.filter((s) => s.outcome !== 'forfeited').length,
    forfeitCount: inSessions.filter((s) => s.outcome === 'forfeited').length,
    bestDay: best, series, rolling, byProject,
    prev: { totalMs: prevTotal, deltaPct: prevTotal > 0 ? Math.round(((totalMs - prevTotal) / prevTotal) * 100) : null }
  };
}

export function computeStudyHeatmap(lab, sessions, { weeks = 26, weekStart = 1, projectId = null, now = Date.now() } = {}) {
  const ids = idSet(lab, projectId); const idx = buildDayIndex(sessions, lab.rollup);
  const today = dayKeyOf(now); const goal = (lab.prefs.dailyTargetMin || 120) * MIN;
  const firstCol = addDaysKey(weekStartKey(today, weekStart), -(weeks - 1) * 7);
  const level = (ms) => (ms <= 0 ? 0 : ms < goal * 0.25 ? 1 : ms < goal * 0.6 ? 2 : ms < goal ? 3 : 4);
  const columns = [];
  for (let w = 0; w < weeks; w++) {
    const col = [];
    for (let d = 0; d < 7; d++) {
      const date = addDaysKey(firstCol, w * 7 + d); const ms = date > today ? 0 : sumMap(idx.get(date), ids);
      col.push({ date, ms, level: level(ms), future: date > today });
    }
    columns.push(col);
  }
  return { columns };
}

export function computePatterns(lab, sessions, { projectId = null } = {}) {
  const ids = idSet(lab, projectId);
  const byHour = new Array(24).fill(0); const byWeekday = new Array(7).fill(0);
  for (const sl of allSlices(sessions)) {
    if (ids && !ids.has(sl.pid)) continue;
    let cur = sl.start;
    while (cur < sl.end) { const h = new Date(cur).getHours(); const e = Math.min(sl.end, new Date(cur).setMinutes(60, 0, 0)); byHour[h] += e - cur; cur = e; }
    byWeekday[new Date(sl.start).getDay()] += sl.ms;
  }
  const argmax = (a) => { const m = Math.max(...a); return m > 0 ? a.indexOf(m) : null; };
  return { byHour, byWeekday, bestHour: argmax(byHour), bestWeekday: argmax(byWeekday) };
}

export function computeStreaks(idx, thresholdMs = MIN, now = Date.now()) {
  const days = [...idx.keys()].filter((k) => sumMap(idx.get(k)) >= thresholdMs).sort();
  const set = new Set(days); let best = 0; let run = 0; let prev = null;
  for (const k of days) { run = prev && addDaysKey(prev, 1) === k ? run + 1 : 1; best = Math.max(best, run); prev = k; }
  let cur = 0; let k = dayKeyOf(now);
  if (!set.has(k)) k = addDaysKey(k, -1);
  while (set.has(k)) { cur++; k = addDaysKey(k, -1); }
  return { current: cur, best };
}

export function buildTenMinuteGrid(sessions, key) {
  const BIN = 10 * MIN; const ds = dayStart(key);
  const cells = Array.from({ length: 144 }, (_, index) => ({ index, ms: 0, cover: 0, projectId: null, _by: new Map() }));
  for (const sl of allSlices(sessions)) {
    if (sl.day !== key) continue;
    let cur = sl.start;
    while (cur < sl.end) {
      const bi = Math.min(143, Math.max(0, Math.floor((cur - ds) / BIN)));
      const e = Math.min(sl.end, ds + (bi + 1) * BIN); const c = cells[bi];
      c.ms += e - cur; c._by.set(sl.pid, (c._by.get(sl.pid) || 0) + (e - cur));
      cur = e > cur ? e : sl.end;
    }
  }
  return cells.map((c) => {
    let top = null; let topMs = 0; for (const [pid, ms] of c._by) if (ms > topMs) { top = pid; topMs = ms; }
    return { index: c.index, ms: c.ms, cover: Math.min(1, c.ms / BIN), projectId: top || null };
  });
}

// ------------------------------------------------------------ achievements ---
export function evaluateAchievements(lab, sessions, now = Date.now()) {
  const idx = buildDayIndex(sessions, lab.rollup);
  const done = sessions.filter((s) => s.outcome !== 'forfeited');
  const totalMs = [...idx.values()].reduce((s, m) => s + sumMap(m), 0);
  const streaks = computeStreaks(idx, MIN, now);
  const target = (lab.prefs.dailyTargetMin || 0) * MIN;
  const goalDays = target > 0 ? [...idx.keys()].filter((k) => sumMap(idx.get(k)) >= target).length : 0;
  const bestDayMs = Math.max(0, ...[...idx.values()].map((m) => sumMap(m)));
  const longest = Math.max(0, ...done.map((s) => s.workMs));
  const hourOf = (s) => new Date(s.startedAt).getHours();
  const defs = [
    ['first', '🚀', 'First step', 'Complete your first session', done.length, 1],
    ['h10', '⏱️', 'Ten hours', 'Study 10 hours in total', Math.floor(totalMs / 3600000), 10],
    ['h50', '📚', 'Fifty hours', 'Study 50 hours in total', Math.floor(totalMs / 3600000), 50],
    ['h100', '🏛️', 'Centurion', 'Study 100 hours in total', Math.floor(totalMs / 3600000), 100],
    ['streak7', '🔥', 'On fire', 'Study 7 days in a row', streaks.best, 7],
    ['streak30', '🌋', 'Unstoppable', 'Study 30 days in a row', streaks.best, 30],
    ['strict5', '🔒', 'No escape', 'Finish 5 strict sessions', done.filter((s) => s.mode === 'strict').length, 5],
    ['day3h', '💪', 'Deep day', 'Study 3 hours in a single day', Math.floor(bestDayMs / MIN), 180],
    ['marathon', '🏃', 'Marathon', 'One session of 2 hours or more', Math.floor(longest / MIN), 120],
    ['goal7', '🎯', 'Goal getter', 'Hit your daily goal 7 times', goalDays, 7],
    ['projects5', '🗂️', 'Polymath', 'Create 5 projects', lab.projects.length, 5],
    ['early', '🌅', 'Early bird', 'Start a session before 7 AM', done.filter((s) => hourOf(s) < 7).length, 1],
    ['night', '🦉', 'Night owl', 'Start a session after 11 PM', done.filter((s) => hourOf(s) >= 23).length, 1]
  ];
  return { items: defs.map(([id, emoji, label, desc, cur, tgt]) => ({ id, emoji, label, desc, earned: cur >= tgt, progress: { cur: Math.min(cur, tgt), target: tgt } })) };
}

// ---------------------------------------------------- sharing / server sync ---
/** Rows for the category leaderboard: minutes per (day, top-level category). */
export function buildCategoryDaily(lab, sessions, days = 35, now = Date.now()) {
  const from = addDaysKey(dayKeyOf(now), -(days - 1)); const acc = new Map();
  const add = (day, pid, ms) => {
    if (day < from) return;
    const cat = (rootOf(lab, pid)?.category) || 'other'; const k = `${day}|${cat}`;
    acc.set(k, (acc.get(k) || 0) + ms);
  };
  for (const sl of allSlices(sessions)) add(sl.day, sl.pid, sl.ms);
  return [...acc.entries()].map(([k, ms]) => { const [day, category] = k.split('|'); return { day, category, minutes: Math.round(ms / MIN) }; }).filter((r) => r.minutes > 0);
}

const REDACT_KEYS = new Set(['productive', 'distracting', 'sites', 'domains', 'blocklist', 'allowlist', 'allowed', 'blocked', 'name', 'goal', 'url', 'title', 'note', 'notes', 'domain', 'classKey', 'label', 'dDayLabel', 'email', 'displayName', 'front', 'back', 'text', 'subject']);
/** Deep copy with every free-text/identifying string replaced by a stable placeholder. */
export function redactBundle(bundle) {
  const seen = new Map(); let n = 0;
  const token = (key, v) => { const k = `${key}:${v}`; if (!seen.has(k)) seen.set(k, `${key}-${++n}`); return seen.get(k); };
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    if (typeof v === 'string' && v && REDACT_KEYS.has(key)) return token(key, v);
    return v;
  };
  const out = walk(bundle, '');
  if (out && typeof out === 'object') out.redacted = true;
  return out;
}
