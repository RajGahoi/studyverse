// utils/focusLabActions.js
// Focus Lab — every mutation, as pure functions over { lab, sessions }.
// background.js (via focusLabRuntime.js) is the ONLY caller that persists the
// result, so there is exactly one writer. Validation errors are thrown as
// Error(message) and surfaced to the UI as toasts.

import * as L from './focusLab.js';
const { MIN } = L;

const uid = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
const fail = (msg) => { throw new Error(msg); };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const int = (v, lo, hi, what) => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < lo || n > hi) fail(`${what} must be between ${lo} and ${hi}.`); return n; };

// ---- helpers ---------------------------------------------------------------
function totalMsOf(a, now) { return (a.accMs || 0) + (a.segStart ? Math.max(0, now - a.segStart) : 0); }

/** Closes the open work segment (capped at the planned end for natural completion). */
function closeWork(active, endAt) {
  const segments = [...(active.segments || [])];
  let acc = active.accMs || 0;
  if (active.segStart) {
    const end = Math.max(active.segStart, endAt);
    segments.push([active.segStart, end]); acc += end - active.segStart;
  }
  return { segments, workMs: acc };
}

function recordSession(state, active, endAt, outcome) {
  const { segments, workMs } = closeWork(active, endAt);
  if (outcome !== 'forfeited' && workMs < MIN) return null; // sub-minute noise is never logged
  const s = {
    id: uid(), projectId: active.projectId, startedAt: active.phaseStartedAt, endedAt: endAt,
    workMs: outcome === 'forfeited' ? 0 : workMs, mode: active.strict ? 'strict' : 'flexible', outcome, note: '',
    intervals: outcome === 'forfeited' ? [] : segments
  };
  state.sessions.push(s); state.dirtySessions = true; state.sessionAdded = true;
  prune(state);
  return s;
}

/** Keep storage bounded: oldest sessions are folded into per-day/per-project rollup totals. */
function prune(state) {
  const { sessions, lab } = state;
  if (sessions.length <= L.MAX_SESSIONS) return;
  sessions.sort((a, b) => a.endedAt - b.endedAt);
  const old = sessions.splice(0, sessions.length - L.MAX_SESSIONS + 200);
  for (const sl of L.allSlices(old)) { lab.rollup[sl.day] = lab.rollup[sl.day] || {}; lab.rollup[sl.day][sl.pid] = (lab.rollup[sl.day][sl.pid] || 0) + sl.ms; }
}

function startWork(lab, { projectId, plannedMs, strict, continuous, cycle = 1, extension = false, at, workPlannedMs }) {
  lab.active = {
    id: uid(), phase: 'work', projectId, strict, continuous, cycle, extension, kind: null,
    phaseStartedAt: at, plannedMs, workPlannedMs: workPlannedMs || plannedMs,
    segments: [], segStart: at, accMs: 0, stopAfterPhase: false
  };
}
function startBreak(lab, kind, at, prev) {
  const mins = kind === 'long' ? lab.prefs.longBreakMin : lab.prefs.breakMin;
  lab.active = { ...prev, phase: 'break', kind, phaseStartedAt: at, plannedMs: mins * MIN, segments: [], segStart: at, accMs: 0, extension: false, stopAfterPhase: prev.stopAfterPhase };
}

function nameClash(lab, parentId, name, exceptId) {
  const n = name.trim().toLowerCase();
  return lab.projects.some((p) => (p.parentId || null) === (parentId || null) && p.id !== exceptId && p.name.toLowerCase() === n);
}
function recomputeCategories(lab) {
  for (const p of lab.projects) {
    if (!p.parentId) { if (!L.CATEGORIES.some((c) => c.id === p.category)) p.category = 'other'; continue; }
    p.category = L.rootOf(lab, p.id)?.category || 'other';
  }
}
function validName(name) { const n = String(name ?? '').trim(); if (!n) fail('Give it a name.'); if (n.length > 60) fail('Names are limited to 60 characters.'); return n; }
function requireProject(lab, id) { return L.getProject(lab, id) || fail('That project no longer exists.'); }

/** Ends whatever timer is running on `id` (or its sub-projects) without crediting forfeits unfairly. */
function stopTimerOn(state, ids, now) {
  const a = state.lab.active;
  if (!a || !ids.includes(a.projectId)) return;
  if (a.phase === 'work') {
    if (a.strict) recordSession(state, a, now, 'forfeited');
    else recordSession(state, a, now, 'stopped');
  }
  state.lab.active = null;
}

// ---- timer progression -----------------------------------------------------
function advance(state, now) {
  const { lab } = state; const events = []; let guard = 0;
  while (lab.active && guard++ < 12) {
    const a = lab.active;
    if (a.phase === 'prompt') { if (now - a.promptAt >= L.PROMPT_TTL_MS) { lab.active = null; events.push('prompt_expired'); } break; }
    const elapsed = totalMsOf(a, now);
    if (!a.segStart || elapsed < a.plannedMs) break; // paused or not due yet
    const endAt = a.segStart + (a.plannedMs - (a.accMs || 0)); // natural end, even if we were asleep
    if (a.phase === 'work') {
      recordSession(state, a, endAt, 'completed'); events.push('work_done');
      if (a.continuous && !a.stopAfterPhase) {
        const kind = a.cycle % lab.prefs.longBreakEvery === 0 ? 'long' : 'short';
        startBreak(lab, kind, endAt, a);
      } else if (a.stopAfterPhase) lab.active = null;
      else lab.active = { id: a.id, phase: 'prompt', projectId: a.projectId, strict: a.strict, continuous: false, cycle: a.cycle, promptAt: endAt, extension: a.extension, workPlannedMs: a.workPlannedMs };
    } else { // break finished
      events.push('break_done');
      if (a.continuous && !a.stopAfterPhase) {
        const project = L.getProject(lab, a.projectId);
        if (!project || L.effectiveStatus(lab, project.id).status !== 'active') { lab.active = null; break; }
        startWork(lab, { projectId: a.projectId, plannedMs: a.workPlannedMs, workPlannedMs: a.workPlannedMs, strict: a.strict, continuous: true, cycle: a.cycle + 1, at: endAt });
      } else lab.active = null;
    }
  }
  return { advanced: events.length > 0, events };
}

// ---- prefs -------------------------------------------------------------------
const NUM_PREFS = { workMin: [1, 180], breakMin: [1, 60], longBreakMin: [1, 90], longBreakEvery: [2, 12], overtimeIncrementMin: [1, 60], dailyTargetMin: [0, 720] };
const BOOL_PREFS = ['overtimeEnabled', 'strict', 'continuous', 'blockDistractions', 'keepAwake', 'dimScreen', 'stayAway', 'sharePresence', 'shareProjectNames'];
function setPrefs(lab, patch) {
  const p = lab.prefs;
  for (const [k, v] of Object.entries(patch || {})) {
    if (NUM_PREFS[k]) { const n = Number(v); if (!Number.isFinite(n)) fail('Enter a number.'); p[k] = clamp(Math.round(n), ...NUM_PREFS[k]); }
    else if (BOOL_PREFS.includes(k)) p[k] = !!v;
    else if (k === 'weekStart') { const n = Number(v); if (![0, 1, 6].includes(n)) fail('Week can start on Monday, Sunday or Saturday.'); p.weekStart = n; }
    else if (k === 'tick') { if (!L.TICK_STYLES.some((t) => t.id === v)) fail('Unknown tick sound.'); p.tick = v; }
    else if (k === 'tickVolume') p.tickVolume = clamp(Number(v) || 0, 0, 1);
    else if (k === 'dDayDate') { if (v !== '' && !L.isDayKey(v)) fail('Pick a valid date.'); p.dDayDate = v; }
    else if (k === 'dDayLabel') p.dDayLabel = String(v || '').slice(0, 40);
  }
}

// ---- the action table --------------------------------------------------------
const ACTIONS = {
  start(state, { projectId, minutes, strict, continuous }, now) {
    const { lab } = state;
    if (lab.active) fail('A timer is already running.');
    const project = requireProject(lab, projectId);
    if (L.effectiveStatus(lab, project.id).status !== 'active') fail('That project is suspended or completed.');
    const isStrict = !!strict;
    const mins = isStrict ? int(minutes, 10, 180, 'Strict sessions') : int(minutes, 1, 180, 'Minutes');
    startWork(lab, { projectId, plannedMs: mins * MIN, strict: isStrict, continuous: !!continuous, at: now });
    lab.lastProjectId = projectId;
  },
  advance(state, _p, now) { return advance(state, now); },
  pause(state, _p, now) {
    const a = state.lab.active;
    if (!a || a.phase !== 'work') fail('Nothing to pause.');
    if (a.strict) fail('Strict sessions can’t be paused.');
    if (!a.segStart) return;
    a.segments.push([a.segStart, now]); a.accMs += now - a.segStart; a.segStart = null;
  },
  resume(state, _p, now) {
    const a = state.lab.active;
    if (!a || a.phase !== 'work') fail('Nothing to resume.');
    if (!a.segStart) a.segStart = now;
  },
  finishEarly(state, _p, now) {
    const a = state.lab.active;
    if (!a || a.phase !== 'work') fail('No session to finish.');
    if (a.strict) fail('Strict sessions can’t be ended early — forfeit instead.');
    const s = recordSession(state, a, now, 'stopped');
    state.lab.active = null;
    return { saved: !!s };
  },
  forfeit(state, _p, now) {
    const a = state.lab.active;
    if (!a || a.phase !== 'work') fail('No session to forfeit.');
    recordSession(state, a, now, 'forfeited');
    state.lab.active = null;
  },
  stopCycle(state) {
    const a = state.lab.active;
    if (!a || a.phase === 'prompt') fail('Nothing to stop.');
    a.stopAfterPhase = !a.stopAfterPhase;
  },
  skipBreak(state, _p, now) {
    const { lab } = state; const a = lab.active;
    if (!a || a.phase !== 'break') fail('No break is running.');
    if (a.continuous && !a.stopAfterPhase) startWork(lab, { projectId: a.projectId, plannedMs: a.workPlannedMs, workPlannedMs: a.workPlannedMs, strict: a.strict, continuous: true, cycle: a.cycle + 1, at: now });
    else lab.active = null;
  },
  extend(state, _p, now) {
    const { lab } = state; const a = lab.active;
    if (!a || a.phase !== 'prompt') fail('Nothing to extend.');
    if (!lab.prefs.overtimeEnabled) fail('Overtime is turned off in settings.');
    startWork(lab, { projectId: a.projectId, plannedMs: lab.prefs.overtimeIncrementMin * MIN, strict: a.strict, continuous: false, cycle: a.cycle, extension: true, at: now, workPlannedMs: a.workPlannedMs });
  },
  startBreak(state, _p, now) {
    const { lab } = state; const a = lab.active;
    if (!a || a.phase !== 'prompt') fail('Nothing to break from.');
    const kind = a.cycle % lab.prefs.longBreakEvery === 0 ? 'long' : 'short';
    startBreak(lab, kind, now, { ...a, continuous: false, stopAfterPhase: false });
  },
  dismiss(state) {
    if (state.lab.active?.phase !== 'prompt') fail('Nothing to dismiss.');
    state.lab.active = null;
  },

  setPrefs(state, patch) { setPrefs(state.lab, patch); },
  toggleRestDay(state, { day }) {
    if (!L.isDayKey(day)) fail('Invalid day.');
    const r = state.lab.prefs.restDays; const i = r.indexOf(day);
    if (i >= 0) r.splice(i, 1); else r.push(day);
    r.sort(); if (r.length > 366) r.splice(0, r.length - 366);
  },

  // ---- todos
  addTodo(state, { title, projectId, dueDay }, now) {
    const t = String(title ?? '').trim();
    if (!t) fail('Write the task first.'); if (t.length > 160) fail('Tasks are limited to 160 characters.');
    if (projectId && !L.getProject(state.lab, projectId)) fail('That project no longer exists.');
    if (dueDay && !L.isDayKey(dueDay)) fail('Invalid due date.');
    if (state.lab.todos.filter((x) => !x.done).length >= 500) fail('Too many open tasks — finish or delete some.');
    const todo = { id: uid(), title: t, projectId: projectId || null, dueDay: dueDay || null, done: false, doneDay: null, createdAt: now };
    state.lab.todos.push(todo); return todo;
  },
  toggleTodo(state, { id }, now) {
    const t = state.lab.todos.find((x) => x.id === id) || fail('Task not found.');
    t.done = !t.done; t.doneDay = t.done ? L.dayKeyOf(now) : null;
  },
  deleteTodo(state, { id }) { state.lab.todos = state.lab.todos.filter((x) => x.id !== id); },
  carryOverTodos(state, { toDay }) {
    if (!L.isDayKey(toDay)) fail('Invalid day.');
    let n = 0; for (const t of state.lab.todos) if (!t.done && t.dueDay && t.dueDay < toDay) { t.dueDay = toDay; n++; }
    return { moved: n };
  },

  // ---- projects
  addProject(state, { name, parentId, category }, now) {
    const { lab } = state; const n = validName(name);
    if (lab.projects.length >= 200) fail('Project limit reached (200).');
    if (parentId) { requireProject(lab, parentId); if (L.depthOf(lab, parentId) >= 4) fail('Sub-projects can nest 5 levels deep at most.'); }
    if (nameClash(lab, parentId, n)) fail('A project with that name already exists here.');
    const p = { id: uid(), name: n, parentId: parentId || null, category: 'other', color: L.PALETTE[lab.projects.length % L.PALETTE.length], status: 'active', notes: '', targetHoursPerWeek: 0, createdAt: now };
    p.category = parentId ? (L.rootOf(lab, parentId)?.category || 'other') : (L.CATEGORIES.some((c) => c.id === category) ? category : 'other');
    lab.projects.push(p); return p;
  },
  updateProject(state, { id, patch }) {
    const { lab } = state; const p = requireProject(lab, id); patch = patch || {};
    if ('name' in patch) { const n = validName(patch.name); if (nameClash(lab, p.parentId, n, p.id)) fail('A project with that name already exists here.'); p.name = n; }
    if ('notes' in patch) p.notes = String(patch.notes || '').slice(0, 4000);
    if ('targetHoursPerWeek' in patch) p.targetHoursPerWeek = clamp(Number(patch.targetHoursPerWeek) || 0, 0, 168);
    if ('color' in patch) { if (!/^#[0-9a-f]{6}$/i.test(patch.color)) fail('Invalid colour.'); p.color = patch.color; }
    if ('parentId' in patch) {
      const np = patch.parentId || null;
      if (np) {
        requireProject(lab, np);
        if (np === p.id || L.descendantIds(lab, p.id).includes(np)) fail('A project can’t be moved inside itself.');
        const subtreeDepth = Math.max(0, ...L.descendantIds(lab, p.id).map((d) => L.depthOf(lab, d) - L.depthOf(lab, p.id)));
        if (L.depthOf(lab, np) + 1 + subtreeDepth > 4) fail('That would nest projects too deeply.');
      }
      if (nameClash(lab, np, p.name, p.id)) fail('The destination already has a project with that name.');
      p.parentId = np;
      if (!np && L.CATEGORIES.some((c) => c.id === patch.category)) p.category = patch.category;
    } else if ('category' in patch && !p.parentId && L.CATEGORIES.some((c) => c.id === patch.category)) p.category = patch.category;
    recomputeCategories(lab);
  },
  setProjectStatus(state, { id, status }, now) {
    const { lab } = state; const p = requireProject(lab, id);
    if (!['active', 'suspended', 'completed'].includes(status)) fail('Unknown status.');
    if (status !== 'active') stopTimerOn(state, [p.id, ...L.descendantIds(lab, p.id)], now);
    p.status = status;
  },
  deleteProject(state, { id }) {
    const { lab } = state; const p = requireProject(lab, id);
    if (L.childrenOf(lab, id).length) fail('Move or delete its sub-projects first.');
    if (state.sessions.some((s) => s.projectId === id) || Object.values(lab.rollup).some((m) => m[id])) fail('This project has logged time — merge it into another one to keep your history.');
    if (lab.active?.projectId === id) fail('A timer is running on this project.');
    lab.projects = lab.projects.filter((x) => x.id !== p.id);
    for (const t of lab.todos) if (t.projectId === id) t.projectId = null;
    if (lab.lastProjectId === id) lab.lastProjectId = null;
  },
  mergeProjects(state, { srcId, dstId }) {
    const { lab } = state; const src = requireProject(lab, srcId); const dst = requireProject(lab, dstId);
    if (src.id === dst.id) fail('Pick a different project to merge into.');
    if (L.descendantIds(lab, src.id).includes(dst.id)) fail('Can’t merge a project into its own sub-project.');
    let moved = 0;
    for (const s of state.sessions) if (s.projectId === src.id) { s.projectId = dst.id; moved++; }
    if (moved) state.dirtySessions = true;
    for (const m of Object.values(lab.rollup)) if (m[src.id]) { m[dst.id] = (m[dst.id] || 0) + m[src.id]; delete m[src.id]; }
    for (const t of lab.todos) if (t.projectId === src.id) t.projectId = dst.id;
    for (const c of lab.projects) if (c.parentId === src.id) c.parentId = dst.id;
    if (lab.active?.projectId === src.id) lab.active.projectId = dst.id;
    if (lab.lastProjectId === src.id) lab.lastProjectId = dst.id;
    lab.projects = lab.projects.filter((x) => x.id !== src.id);
    recomputeCategories(lab);
    return { moved };
  },

  // ---- sessions
  reassignSession(state, { sessionId, projectId }) {
    const s = state.sessions.find((x) => x.id === sessionId) || fail('Session not found.');
    if (projectId) requireProject(state.lab, projectId);
    s.projectId = projectId || null; state.dirtySessions = true;
  },
  setSessionNote(state, { sessionId, note }) {
    const s = state.sessions.find((x) => x.id === sessionId) || fail('Session not found.');
    s.note = String(note || '').slice(0, 300); state.dirtySessions = true;
  },
  resetStats(state) { state.sessions.length = 0; state.lab.rollup = {}; state.dirtySessions = true; }
};

export const ACTION_NAMES = Object.keys(ACTIONS);

/**
 * state = { lab, sessions }. Mutates it and returns { result, events, dirtySessions, sessionAdded }.
 * Throws Error(message) for anything the user should be told about.
 */
export function applyAction(state, name, payload = {}, now = Date.now()) {
  const fn = Object.prototype.hasOwnProperty.call(ACTIONS, name) ? ACTIONS[name] : null;
  if (!fn) fail(`Unknown action "${name}".`);
  state.dirtySessions = false; state.sessionAdded = false;
  const res = fn(state, payload || {}, now);
  if (name !== 'advance' && state.lab.active) advance(state, now); // settle anything already due
  return { result: res ?? null, events: res?.events || [], dirtySessions: state.dirtySessions, sessionAdded: state.sessionAdded };
}
