// dashboard/focusViews.js
// Focus Lab views: Timer, Projects, Stats, Daily planner (10-minute grid) and Rank.
// Read-only against storage; every change goes through focusLabClient.act() so
// background.js stays the single writer. DOM is built with el() (never innerHTML).

import { el, clear } from '../shared/dom.js';
import { showModal } from '../shared/modal.js';
import * as api from '../shared/api.js';
import * as storage from '../utils/storage.js';
import { act, store } from '../shared/focusLabClient.js';
import * as L from '../utils/focusLab.js';

const MIN = 60000;
export function fmtMs(ms) {
  const m = Math.round((ms || 0) / MIN);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
const clock = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};
const btn = (label, cls, onClick, extra = {}) => el('button', { type: 'button', class: `btn ${cls} btn-sm`, on: { click: onClick }, ...extra }, [label]);
const header = (title, subtitle, actions = []) => el('div', { class: 'view-header' }, [
  el('div', {}, [el('div', { class: 'view-title' }, [title]), el('div', { class: 'view-subtitle' }, [subtitle])]),
  actions.length ? el('div', { class: 'view-header-actions' }, actions) : null
]);
const panel = (cls, children) => el('div', { class: `panel view-section ${cls || ''}` }, children);
const select = (options, value, onChange, cls = 'fl-input') => {
  const node = el('select', { class: cls }, options.map(([v, label]) => el('option', { value: v, selected: String(v) === String(value) }, [label])));
  if (onChange) node.addEventListener('change', () => onChange(node.value));
  return node;
};
const hex2rgba = (hex, a) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(79,124,255,${a})`;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};

/** Runs an action, toasts any error, returns the response. */
async function run(ctx, name, payload) {
  const res = await act(name, payload);
  if (!res.ok) ctx.toast(res.error || 'That did not work.');
  return res;
}
async function confirm(title, message, danger = 'Yes') {
  return (await showModal({ icon: '⚠️', title, message, actions: [{ label: danger, value: 'yes', variant: 'danger' }, { label: 'Cancel', value: 'no', variant: 'ghost' }], dismissValue: 'no' })) === 'yes';
}
function projectOptions(lab, { includeAll = null, onlyStartable = false } = {}) {
  const rows = onlyStartable
    ? L.startableProjects(lab).map((p) => [p.id, L.pathLabel(lab, p.id)])
    : L.buildProjectList(lab).map((r) => [r.project.id, `${'— '.repeat(r.depth)}${r.project.name}`]);
  return includeAll ? [['', includeAll], ...rows] : rows;
}
/** Re-runs paint() whenever Focus Lab data changes (view-scoped, cleaned up by the router). */
function repaintOnChange(ctx, paint) {
  let pending = false;
  ctx.trackUnsub(store.subscribe(() => {
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; paint(); }, 60);
  }));
}
function startInterval(ctx, fn, ms = 500) {
  const id = setInterval(fn, ms);
  ctx.trackUnsub(() => clearInterval(id));
}

// ============================================================== TIMER ======
let wakeLock = null;
async function setWakeLock(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not allowed / unsupported */ }
}

export async function renderTimerView(ctx) {
  const root = ctx.root;
  root.appendChild(header('Study Timer', 'One timer per project. Strict sessions can’t be paused or ended early — that’s the point.'));
  const topMount = el('div', {});
  const stageMount = el('div', {});
  const bodyMount = el('div', {});
  root.append(topMount, stageMount, bodyMount);

  let clockEl = null; let barEl = null; let settledFor = null;

  async function paint() {
    const { lab, sessions } = await store.readAll();
    const now = Date.now();
    const rank = L.computeRank(lab, sessions, now);
    const today = L.todayMs(lab, sessions, now);
    const target = lab.prefs.dailyTargetMin * MIN;
    const dd = L.dDayInfo(lab.prefs, now);

    // ---- top stat tiles
    clear(topMount);
    topMount.appendChild(el('div', { class: 'fl-tiles view-section' }, [
      el('div', { class: 'stat-tile' }, [el('div', { class: 'eyebrow' }, ['Today']), el('div', { class: 'fl-tile-val mono' }, [fmtMs(today)]),
        el('div', { class: 'fl-bar' }, [el('div', { class: 'fl-bar-fill', style: `width:${target ? Math.min(100, Math.round((today / target) * 100)) : 0}%` })]),
        el('div', { class: 'config-hint' }, [target ? `Goal ${fmtMs(target)}` : 'No daily goal set'])]),
      el('div', { class: 'stat-tile' }, [el('div', { class: 'eyebrow' }, ['Rank']), el('div', { class: 'fl-tile-val' }, [`${rank.rank.emoji} ${rank.rank.label}`]),
        el('div', { class: 'config-hint' }, [rank.next ? `${rank.toNext} RP to ${rank.next.label}` : 'Top rank'])]),
      dd ? el('div', { class: 'stat-tile' }, [el('div', { class: 'eyebrow' }, [dd.name || 'D-Day']), el('div', { class: 'fl-tile-val mono' }, [dd.label])]) : null
    ]));
    if (rank.dropRisk) {
      topMount.appendChild(el('div', { class: 'panel panel-peach view-section fl-warn' }, [`⚠️ Study ${rank.minutesToSafe} more minute${rank.minutesToSafe === 1 ? '' : 's'} today or you’ll drop below ${rank.rank.label}.`]));
    }

    // ---- stage: idle / work / break / prompt
    clear(stageMount);
    clockEl = null; barEl = null;
    const d = L.describeActive(lab, now);
    document.body.classList.toggle('fl-dim', !!(d && d.phase === 'work' && !d.paused && lab.prefs.dimScreen));
    setWakeLock(!!(d && d.phase === 'work' && !d.paused && lab.prefs.keepAwake));

    if (!d) stageMount.appendChild(buildStartPanel(lab));
    else stageMount.appendChild(buildActivePanel(lab, d));
    stageMount.appendChild(buildTodosPanel(lab, now));

    // ---- settings (rebuilt on change; small)
    clear(bodyMount);
    bodyMount.appendChild(buildSettingsPanel(lab));
  }

  function buildStartPanel(lab) {
    const projects = L.startableProjects(lab);
    if (!projects.length) {
      return panel('panel-sky', [el('div', { class: 'panel-title' }, ['Create your first project']),
        el('div', { class: 'config-hint' }, ['Projects are your subjects (e.g. “Calculus”, “DSA”). Add one, then start a timer on it.']),
        btn('Go to Projects', 'btn-primary', () => ctx.navigate('projects'))]);
    }
    const st = { projectId: (lab.lastProjectId && projects.some((p) => p.id === lab.lastProjectId)) ? lab.lastProjectId : projects[0].id, strict: lab.prefs.strict, minutes: lab.prefs.workMin, continuous: lab.prefs.continuous };
    const minutes = el('input', { type: 'number', class: 'fl-input fl-num', min: 1, max: 180, value: st.minutes });
    minutes.addEventListener('input', () => { st.minutes = minutes.value; });
    const hint = el('div', { class: 'config-hint' });
    const setHint = () => { hint.textContent = st.strict ? 'Strict: 10–180 min. No pause, no early finish. Quitting forfeits the session and costs rank.' : 'Flexible: 1–180 min. You can pause and stop early; minutes earn half rank points.'; };
    setHint();
    const modeBtns = el('div', { class: 'cv-tabs' });
    const paintMode = () => {
      clear(modeBtns);
      for (const [v, label] of [[true, '🔒 Strict'], [false, '🕊️ Flexible']]) {
        modeBtns.appendChild(el('button', { type: 'button', class: `btn btn-sm ${st.strict === v ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { st.strict = v; paintMode(); setHint(); } } }, [label]));
      }
    };
    paintMode();
    const presets = el('div', { class: 'cv-tabs' }, [15, 25, 45, 60, 90].map((m) => btn(`${m}m`, 'btn-ghost', () => { st.minutes = m; minutes.value = m; })));
    const cont = el('input', { type: 'checkbox' });
    cont.checked = !!st.continuous;
    cont.addEventListener('change', () => { st.continuous = cont.checked; });
    return panel('panel-mint', [
      el('div', { class: 'panel-title' }, ['Start studying']),
      el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, ['Project']), select(projectOptions(lab, { onlyStartable: true }), st.projectId, (v) => { st.projectId = v; })]),
      modeBtns, el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, ['Minutes']), minutes, presets]),
      el('label', { class: 'fl-check' }, [cont, ` Continuous: work → break → work (long break every ${lab.prefs.longBreakEvery}th)`]),
      hint,
      btn('▶ Start', 'btn-primary', async () => { await run(ctx, 'start', { projectId: st.projectId, minutes: Number(st.minutes), strict: st.strict, continuous: st.continuous }); })
    ]);
  }

  function buildActivePanel(lab, d) {
    const proj = L.getProject(lab, d.projectId);
    const title = d.phase === 'work' ? `${d.strict ? '🔒' : '🕊️'} ${d.extension ? 'Overtime · ' : ''}${proj ? L.pathLabel(lab, proj.id) : 'Studying'}`
      : d.phase === 'break' ? `☕ ${d.kind === 'long' ? 'Long break' : 'Short break'}` : '✅ Session complete';
    clockEl = el('div', { class: 'fl-clock mono' }, [clock(d.remainingMs)]);
    barEl = el('div', { class: 'fl-bar-fill', style: `width:${d.plannedMs ? Math.min(100, Math.round(((d.elapsedMs || 0) / d.plannedMs) * 100)) : 0}%` });
    const actions = el('div', { class: 'fl-actions' });
    if (d.phase === 'work') {
      if (d.strict) actions.appendChild(btn('Forfeit session', 'btn-danger', async () => {
        if (await confirm('Forfeit this session?', 'No study time is credited and your rank takes a penalty.', 'Forfeit')) await run(ctx, 'forfeit');
      }));
      else {
        actions.appendChild(d.paused ? btn('▶ Resume', 'btn-primary', () => run(ctx, 'resume')) : btn('⏸ Pause', 'btn-ghost', () => run(ctx, 'pause')));
        actions.appendChild(btn('■ Finish & save', 'btn-primary', () => run(ctx, 'finishEarly')));
      }
      if (d.continuous) actions.appendChild(btn(d.stopAfterPhase ? '✓ Stopping after this phase' : 'Stop after this phase', 'btn-ghost', () => run(ctx, 'stopCycle')));
    } else if (d.phase === 'break') {
      actions.appendChild(btn(d.continuous ? '⏭ Skip break' : 'End break', 'btn-primary', () => run(ctx, 'skipBreak')));
      if (d.continuous) actions.appendChild(btn(d.stopAfterPhase ? '✓ Stopping after break' : 'Stop after break', 'btn-ghost', () => run(ctx, 'stopCycle')));
    } else {
      if (lab.prefs.overtimeEnabled) actions.appendChild(btn(`➕ Extend +${lab.prefs.overtimeIncrementMin} min`, 'btn-primary', () => run(ctx, 'extend')));
      actions.appendChild(btn('☕ Take a break', 'btn-ghost', () => run(ctx, 'startBreak')));
      actions.appendChild(btn('Finish', 'btn-ghost', () => run(ctx, 'dismiss')));
    }
    return panel(d.phase === 'break' ? 'panel-sky' : d.phase === 'prompt' ? 'panel-mint' : 'panel-cyan fl-stage', [
      el('div', { class: 'panel-title' }, [title + (d.paused ? ' (paused)' : '')]),
      d.phase === 'prompt' ? el('div', { class: 'config-hint' }, ['Waiting for your choice — this closes itself in a few minutes.']) : null,
      clockEl, d.phase === 'prompt' ? null : el('div', { class: 'fl-bar fl-bar-lg' }, [barEl]),
      d.phase === 'work' && d.continuous ? el('div', { class: 'config-hint' }, [`Cycle ${d.cycle}`]) : null,
      actions
    ]);
  }

  function buildTodosPanel(lab, now) {
    const todayKey = L.dayKeyOf(now);
    const plan = L.planForDay(lab, todayKey, todayKey);
    const list = [...plan.carried, ...plan.due, ...plan.anytime].filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i);
    return todoPanel(ctx, lab, list, plan.doneOther.concat(list.filter((t) => t.done)), todayKey, 'Today’s to-do');
  }

  function buildSettingsPanel(lab) {
    const p = lab.prefs;
    const num = (key, min, max, label) => {
      const i = el('input', { type: 'number', class: 'fl-input fl-num', min, max, value: p[key] });
      i.addEventListener('change', () => run(ctx, 'setPrefs', { [key]: Number(i.value) }));
      return el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, [label]), i]);
    };
    const chk = (key, label, desc) => {
      const i = el('input', { type: 'checkbox' });
      i.checked = !!p[key];
      i.addEventListener('change', () => run(ctx, 'setPrefs', { [key]: i.checked }));
      return el('label', { class: 'fl-check' }, [i, el('span', {}, [el('b', {}, [label]), desc ? el('span', { class: 'config-hint' }, [` — ${desc}`]) : null])]);
    };
    const vol = el('input', { type: 'range', min: 0, max: 1, step: 0.05, value: p.tickVolume, class: 'fl-range' });
    vol.addEventListener('change', () => run(ctx, 'setPrefs', { tickVolume: Number(vol.value) }));
    const ddDate = el('input', { type: 'date', class: 'fl-input', value: p.dDayDate });
    const ddName = el('input', { type: 'text', class: 'fl-input', placeholder: 'e.g. Final exam', value: p.dDayLabel, maxlength: 40 });
    const saveDD = () => run(ctx, 'setPrefs', { dDayDate: ddDate.value, dDayLabel: ddName.value });
    ddDate.addEventListener('change', saveDD); ddName.addEventListener('change', saveDD);
    const todayKey = L.dayKeyOf(Date.now());
    const details = el('details', { class: 'panel view-section' }, [
      el('summary', { class: 'panel-title' }, ['⚙️ Timer settings']),
      el('div', { class: 'fl-grid' }, [
        num('workMin', 1, 180, 'Default work (min)'), num('breakMin', 1, 60, 'Short break (min)'),
        num('longBreakMin', 1, 90, 'Long break (min)'), num('longBreakEvery', 2, 12, 'Long break every N'),
        num('overtimeIncrementMin', 1, 60, 'Overtime step (min)'), num('dailyTargetMin', 0, 720, 'Daily goal (min)')
      ]),
      el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, ['Week starts']), select([[1, 'Monday'], [0, 'Sunday'], [6, 'Saturday']], p.weekStart, (v) => run(ctx, 'setPrefs', { weekStart: Number(v) }))]),
      el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, ['Ticking sound']), select(L.TICK_STYLES.map((t) => [t.id, t.label]), p.tick, (v) => run(ctx, 'setPrefs', { tick: v })), vol]),
      el('div', { class: 'fl-row' }, [el('label', { class: 'eyebrow' }, ['D-Day']), ddDate, ddName]),
      chk('strict', 'New sessions start strict'), chk('continuous', 'Continuous cycles by default'),
      chk('overtimeEnabled', 'Offer overtime', 'extend when a session ends'),
      chk('blockDistractions', 'Block distracting sites while studying', 'uses your Blocking rules'),
      chk('keepAwake', 'Keep screen awake', 'while this tab shows a running session'), chk('dimScreen', 'Dim the dashboard while studying'),
      chk('stayAway', 'Stay Away mode', 'silences reminders and badges during a work phase'),
      chk('sharePresence', 'Show my study status to friends & groups'), chk('shareProjectNames', 'Share project names', 'otherwise only the category is shown'),
      el('div', { class: 'fl-actions' }, [btn(p.restDays.includes(todayKey) ? 'Today is a rest day ✓ (undo)' : 'Mark today as a rest day', 'btn-ghost', () => run(ctx, 'toggleRestDay', { day: todayKey }))]),
      el('div', { class: 'config-hint' }, ['Rest days never cost rank points. One missed day per week is already free.'])
    ]);
    return details;
  }

  // Live clock: update text in place, settle the timer when a phase ends.
  startInterval(ctx, async () => {
    if (!clockEl) return;
    const { lab } = await store.readAll();
    const d = L.describeActive(lab, Date.now());
    if (!d) return;
    clockEl.textContent = clock(d.remainingMs);
    if (barEl && d.plannedMs && d.phase !== 'prompt') barEl.style.width = `${Math.min(100, Math.round((d.elapsedMs / d.plannedMs) * 100))}%`;
    const key = `${lab.active.id}:${d.phase}`;
    if (d.remainingMs <= 0 && !d.paused && settledFor !== key) { settledFor = key; await act('advance'); }
  }, 500);
  ctx.trackUnsub(() => { document.body.classList.remove('fl-dim'); setWakeLock(false); });
  repaintOnChange(ctx, paint);
  await paint();
}

function todoPanel(ctx, lab, open, done, dayKey, title) {
  const input = el('input', { type: 'text', class: 'fl-input fl-grow', placeholder: 'Add a task…', maxlength: 160 });
  const proj = select(projectOptions(lab, { includeAll: 'No project' }), '', null);
  const add = async () => {
    if (!input.value.trim()) return;
    await run(ctx, 'addTodo', { title: input.value, projectId: proj.value || null, dueDay: dayKey });
    input.value = '';
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  const row = (t) => el('div', { class: `fl-todo${t.done ? ' is-done' : ''}` }, [
    el('input', { type: 'checkbox', checked: t.done ? 'checked' : null, on: { change: () => run(ctx, 'toggleTodo', { id: t.id }) } }),
    el('span', { class: 'fl-grow' }, [t.title]),
    t.projectId ? el('span', { class: 'chip' }, [L.getProject(lab, t.projectId)?.name || '—']) : null,
    t.dueDay && t.dueDay < dayKey && !t.done ? el('span', { class: 'chip is-distracting' }, ['carried over']) : null,
    el('button', { type: 'button', class: 'chip-remove', title: 'Delete', on: { click: () => run(ctx, 'deleteTodo', { id: t.id }) } }, ['×'])
  ]);
  const uniqueDone = done.filter((t, i, a) => t.done && a.findIndex((x) => x.id === t.id) === i);
  return panel('panel-lavender', [
    el('div', { class: 'panel-title' }, [title]),
    el('div', { class: 'fl-row' }, [input, proj, btn('Add', 'btn-primary', add)]),
    ...open.filter((t) => !t.done).map(row),
    !open.filter((t) => !t.done).length ? el('div', { class: 'config-hint' }, ['Nothing left — add a task or start a session.']) : null,
    ...(uniqueDone.length ? [el('div', { class: 'eyebrow' }, ['Done']), ...uniqueDone.map(row)] : [])
  ]);
}

// ============================================================ PROJECTS =====
export async function renderProjectsView(ctx) {
  ctx.root.appendChild(header('Projects', 'Subjects and sub-projects. Time rolls up the tree; categories decide who you’re ranked against.'));
  const mount = el('div', {});
  ctx.root.appendChild(mount);
  const ui = { query: '', hideCompleted: true, hideSuspended: false, openId: null };

  async function paint() {
    const { lab, sessions } = await store.readAll();
    clear(mount);
    const index = L.buildDayIndex(sessions, lab.rollup);
    const totals = new Map();
    for (const bucket of index.values()) for (const [pid, ms] of bucket) totals.set(pid, (totals.get(pid) || 0) + ms);
    const treeMs = (id) => [id, ...L.descendantIds(lab, id)].reduce((s, x) => s + (totals.get(x) || 0), 0);

    // ---- add form
    const name = el('input', { type: 'text', class: 'fl-input fl-grow', placeholder: 'New project name', maxlength: 60 });
    const parent = select(projectOptions(lab, { includeAll: 'Top level' }), '', null);
    const category = select(L.CATEGORIES.map((c) => [c.id, `${c.emoji} ${c.label}`]), 'university', null);
    const add = async () => {
      const res = await run(ctx, 'addProject', { name: name.value, parentId: parent.value || null, category: category.value });
      if (res.ok) { name.value = ''; ctx.toast('Project added'); }
    };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    mount.appendChild(panel('panel-mint', [
      el('div', { class: 'panel-title' }, ['Add a project']),
      el('div', { class: 'fl-row' }, [name, parent, category, btn('Add', 'btn-primary', add)]),
      el('div', { class: 'config-hint' }, ['Sub-projects inherit the top-level category. Pick “Top level” to choose a category.'])
    ]));

    // ---- filters + tree
    const q = el('input', { type: 'search', class: 'fl-input fl-grow', placeholder: 'Search projects & notes', value: ui.query });
    q.addEventListener('input', () => { ui.query = q.value; paintList(); });
    const mkChk = (key, label) => { const i = el('input', { type: 'checkbox' }); i.checked = ui[key]; i.addEventListener('change', () => { ui[key] = i.checked; paintList(); }); return el('label', { class: 'fl-check' }, [i, label]); };
    const listMount = el('div', {});
    mount.appendChild(panel('', [el('div', { class: 'fl-row' }, [q, mkChk('hideCompleted', 'Hide completed'), mkChk('hideSuspended', 'Hide suspended')]), listMount]));

    function paintList() {
      clear(listMount);
      const rows = L.buildProjectList(lab, { query: ui.query, hideCompleted: ui.hideCompleted, hideSuspended: ui.hideSuspended });
      if (!rows.length) listMount.appendChild(el('div', { class: 'config-hint' }, [lab.projects.length ? 'No projects match.' : 'No projects yet.']));
      for (const r of rows) {
        const p = r.project;
        const badge = r.effectiveStatus !== 'active' ? el('span', { class: `chip ${r.effectiveStatus === 'completed' ? 'is-productive' : ''}` }, [r.effectiveStatus + (r.inheritedFrom ? ` (via ${r.inheritedFrom.name})` : '')]) : null;
        const weekMs = L.computePeriodStats(lab, sessions, { kind: 'week', anchor: Date.now(), weekStart: lab.prefs.weekStart, projectId: p.id }).totalMs;
        const cat = L.CATEGORIES.find((c) => c.id === p.category) || L.CATEGORIES[5];
        const head = el('div', { class: 'fl-proj', style: `margin-left:${r.depth * 22}px;border-left:4px solid ${p.color}` }, [
          el('button', { type: 'button', class: 'fl-proj-name', on: { click: () => { ui.openId = ui.openId === p.id ? null : p.id; paintList(); } } }, [p.name]),
          !p.parentId ? el('span', { class: 'chip' }, [`${cat.emoji} ${cat.label}`]) : null,
          badge,
          el('span', { class: 'fl-grow' }),
          p.targetHoursPerWeek ? el('span', { class: 'config-hint' }, [`${(weekMs / 3600000).toFixed(1)} / ${p.targetHoursPerWeek}h this week`]) : null,
          el('span', { class: 'mono' }, [fmtMs(treeMs(p.id))])
        ]);
        listMount.appendChild(head);
        if (ui.openId === p.id) listMount.appendChild(detail(p, r));
      }
    }

    function detail(p, r) {
      const notes = el('textarea', { class: 'fl-input fl-notes', rows: 4, maxlength: 4000, placeholder: 'Notes — syllabus, links, what to review…' });
      notes.value = p.notes || '';
      notes.addEventListener('change', () => run(ctx, 'updateProject', { id: p.id, patch: { notes: notes.value } }));
      const rename = el('input', { type: 'text', class: 'fl-input', value: p.name, maxlength: 60 });
      rename.addEventListener('change', async () => { const res = await run(ctx, 'updateProject', { id: p.id, patch: { name: rename.value } }); if (!res.ok) rename.value = p.name; });
      const target = el('input', { type: 'number', class: 'fl-input fl-num', min: 0, max: 168, value: p.targetHoursPerWeek || 0 });
      target.addEventListener('change', () => run(ctx, 'updateProject', { id: p.id, patch: { targetHoursPerWeek: Number(target.value) } }));
      const color = el('input', { type: 'color', value: p.color, class: 'fl-color' });
      color.addEventListener('change', () => run(ctx, 'updateProject', { id: p.id, patch: { color: color.value } }));
      const others = projectOptions(lab).filter(([id]) => id !== p.id && !L.descendantIds(lab, p.id).includes(id));
      const moveTo = select([['', 'Move to…'], ['__top', 'Top level'], ...others], '', async (v) => {
        if (!v) return;
        const res = await run(ctx, 'updateProject', { id: p.id, patch: { parentId: v === '__top' ? null : v, category: p.category || 'other' } });
        if (res.ok) ctx.toast('Moved');
      });
      const mergeTo = select([['', 'Merge into…'], ...others], '', async (v) => {
        if (!v) return;
        const dst = L.getProject(lab, v);
        if (await confirm('Merge projects?', `All time, tasks and sub-projects of “${p.name}” move into “${dst.name}”. This can’t be undone.`, 'Merge')) {
          const res = await run(ctx, 'mergeProjects', { srcId: p.id, dstId: v });
          if (res.ok) { ui.openId = null; ctx.toast(`Merged (${res.result.moved} sessions now in ${dst.name})`); }
        }
      });
      const statusBtns = ['active', 'suspended', 'completed'].map((s) => btn(s[0].toUpperCase() + s.slice(1), p.status === s ? 'btn-primary' : 'btn-ghost', async () => {
        const live = lab.active && [p.id, ...L.descendantIds(lab, p.id)].includes(lab.active.projectId) && lab.active.phase === 'work';
        if (s !== 'active' && live && !(await confirm('Stop the running timer?', 'A timer is running on this project. Parking it ends that session (strict sessions are forfeited).', 'Park it'))) return;
        await run(ctx, 'setProjectStatus', { id: p.id, status: s });
      }));
      return el('div', { class: 'fl-detail', style: `margin-left:${r.depth * 22}px` }, [
        el('div', { class: 'fl-row' }, [rename, el('label', { class: 'eyebrow' }, ['Weekly target (h)']), target, color]),
        el('div', { class: 'fl-row' }, [el('span', { class: 'eyebrow' }, ['Status']), ...statusBtns]),
        notes,
        el('div', { class: 'fl-row' }, [moveTo, mergeTo, btn('Delete', 'btn-danger', async () => {
          if (await confirm('Delete project?', 'Only projects without logged time can be deleted — otherwise merge it so your history is kept.', 'Delete')) {
            const res = await run(ctx, 'deleteProject', { id: p.id });
            if (res.ok) ui.openId = null;
          }
        })])
      ]);
    }
    paintList();

    // ---- recent sessions: corrections
    const recent = [...sessions].sort((a, b) => b.endedAt - a.endedAt).slice(0, 25);
    mount.appendChild(panel('panel-cyan', [
      el('div', { class: 'panel-title' }, ['Recent sessions']),
      el('div', { class: 'config-hint' }, ['Logged the wrong subject? Point a session at the right project — stats and ranks recalculate.']),
      ...recent.map((s) => {
        const pick = select(projectOptions(lab, { includeAll: 'Unassigned' }), s.projectId || '', async (v) => { const res = await run(ctx, 'reassignSession', { sessionId: s.id, projectId: v || null }); if (res.ok) ctx.toast('Session updated'); });
        const note = el('input', { type: 'text', class: 'fl-input fl-grow', placeholder: 'Note', maxlength: 300, value: s.note || '' });
        note.addEventListener('change', () => run(ctx, 'setSessionNote', { sessionId: s.id, note: note.value }));
        return el('div', { class: 'fl-sess' }, [
          el('span', { class: 'mono fl-sess-when' }, [new Date(s.startedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })]),
          el('span', { class: `chip ${s.outcome === 'forfeited' ? 'is-distracting' : 'is-productive'}` }, [s.outcome === 'forfeited' ? 'forfeited' : `${s.mode} · ${fmtMs(s.workMs)}`]),
          pick, note
        ]);
      }),
      !recent.length ? el('div', { class: 'config-hint' }, ['No sessions yet.']) : null
    ]));
  }
  repaintOnChange(ctx, paint);
  await paint();
}

// =============================================================== STATS =====
export async function renderStatsView(ctx) {
  ctx.root.appendChild(header('Study Stats', 'Day, week, month, year or any custom range — deeper colour means more study.'));
  const mount = el('div', {});
  ctx.root.appendChild(mount);
  const ui = { kind: 'week', anchor: Date.now(), projectId: '', from: L.dayKeyOf(Date.now() - 13 * 86400000), to: L.dayKeyOf(Date.now()) };

  async function paint() {
    const { lab, sessions } = await store.readAll();
    clear(mount);
    const weekStart = lab.prefs.weekStart;
    const custom = ui.kind === 'custom' ? { from: ui.from, to: ui.to } : null;
    let stats;
    try { stats = L.computePeriodStats(lab, sessions, { kind: ui.kind, anchor: ui.anchor, weekStart, custom, projectId: ui.projectId || null }); }
    catch (e) { ctx.toast(e.message); ui.kind = 'week'; return paint(); }

    mount.appendChild(el('div', { class: 'fl-row view-section' }, [
      el('div', { class: 'cv-tabs' }, L.PERIOD_KINDS.map((k) => el('button', { type: 'button', class: `btn btn-sm ${ui.kind === k ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { ui.kind = k; ui.anchor = Date.now(); paint(); } } }, [k[0].toUpperCase() + k.slice(1)]))),
      select(projectOptions(lab, { includeAll: 'All projects' }), ui.projectId, (v) => { ui.projectId = v; paint(); }),
    ]));
    const shift = (dir) => () => {
      ui.anchor = L.shiftPeriod(ui.kind, ui.anchor, dir, weekStart, custom);
      if (custom) { const r = L.periodRange('custom', ui.anchor, weekStart, custom); ui.from = r.fromKey; ui.to = r.toKey; }
      paint();
    };
    mount.appendChild(el('div', { class: 'fl-row view-section' }, [
      btn('‹', 'btn-ghost', shift(-1)),
      el('div', { class: 'view-section-title fl-grow fl-center' }, [stats.range.label]),
      btn('›', 'btn-ghost', shift(1)),
      btn('Today', 'btn-ghost', () => { ui.anchor = Date.now(); paint(); })
    ]));
    if (ui.kind === 'custom') {
      const f = el('input', { type: 'date', class: 'fl-input', value: ui.from }); const t = el('input', { type: 'date', class: 'fl-input', value: ui.to });
      const apply = () => { if (f.value && t.value) { ui.from = f.value; ui.to = t.value; ui.anchor = L.dayStart(f.value); paint(); } };
      f.addEventListener('change', apply); t.addEventListener('change', apply);
      mount.appendChild(el('div', { class: 'fl-row view-section' }, [el('span', { class: 'eyebrow' }, ['From']), f, el('span', { class: 'eyebrow' }, ['To']), t]));
    }

    const delta = stats.prev.deltaPct;
    mount.appendChild(el('div', { class: 'fl-tiles view-section' }, [
      tile('Total', fmtMs(stats.totalMs), delta === null ? 'no previous data' : `${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta)}% vs previous`),
      tile('Active days', `${stats.activeDays}/${stats.range.days.length}`, `${fmtMs(stats.avgPerActiveDayMs)} per active day`),
      tile('Sessions', String(stats.sessionCount), stats.forfeitCount ? `${stats.forfeitCount} forfeited` : 'none forfeited'),
      tile('Best day', stats.bestDay ? fmtMs(stats.bestDay.ms) : '—', stats.bestDay ? stats.bestDay.day : '')
    ]));

    // ---- bar chart (CSS bars; rolling average as a marker)
    const max = Math.max(1, ...stats.series.map((s) => s.ms));
    const rollingByKey = new Map(stats.rolling.map((r) => [r.day, r.avgMs]));
    mount.appendChild(panel('panel-cyan', [
      el('div', { class: 'panel-title' }, [ui.kind === 'day' ? 'Study by hour' : ui.kind === 'year' ? 'Study by month' : 'Study by day']),
      el('div', { class: 'fl-chart' }, stats.series.map((s) => {
        const avg = rollingByKey.get(s.key);
        return el('div', { class: 'fl-col', title: `${s.label}: ${fmtMs(s.ms)}${avg != null ? ` · 7-day avg ${fmtMs(avg)}` : ''}` }, [
          el('div', { class: 'fl-col-bar-wrap' }, [
            el('div', { class: 'fl-col-bar', style: `height:${Math.round((s.ms / max) * 100)}%` }),
            avg != null && avg > 0 ? el('div', { class: 'fl-col-avg', style: `bottom:${Math.min(100, Math.round((avg / max) * 100))}%` }) : null
          ]),
          el('div', { class: 'fl-col-label' }, [s.label])
        ]);
      })),
      ui.kind !== 'day' && ui.kind !== 'year' ? el('div', { class: 'config-hint' }, ['Dots show the rolling 7-day average.']) : null
    ]));

    // ---- by project
    if (stats.byProject.length) {
      mount.appendChild(panel('panel-mint', [el('div', { class: 'panel-title' }, ['By project']),
        ...stats.byProject.map((b) => el('div', { class: 'fl-split' }, [
          el('span', { class: 'fl-dot', style: `background:${b.color}` }), el('span', { class: 'fl-grow' }, [b.name]),
          el('div', { class: 'fl-bar fl-split-bar' }, [el('div', { class: 'fl-bar-fill', style: `width:${b.pct}%;background:${b.color}` })]),
          el('span', { class: 'mono' }, [`${fmtMs(b.ms)} · ${b.pct}%`])]))]));
    }

    // ---- heatmap
    const hm = L.computeStudyHeatmap(lab, sessions, { weeks: 26, weekStart, projectId: ui.projectId || null });
    mount.appendChild(panel('panel-sky', [
      el('div', { class: 'panel-title' }, ['Last 26 weeks']),
      el('div', { class: 'heatmap-grid', style: `grid-template-columns:repeat(${hm.columns.length}, 14px)` }, hm.columns.map((col) =>
        el('div', { class: 'heatmap-col' }, col.map((c) => el('div', { class: `heatmap-cell ${c.future ? 'is-empty' : `level-${c.level}`}`, title: c.future ? '' : `${c.date}: ${fmtMs(c.ms)}` }))))),
      el('div', { class: 'heatmap-legend' }, ['Less', ...[0, 1, 2, 3, 4].map((l) => el('div', { class: `heatmap-cell level-${l}` })), 'More'])
    ]));

    // ---- patterns & streaks
    const pat = L.computePatterns(lab, sessions, { projectId: ui.projectId || null });
    const idx = L.buildDayIndex(sessions, lab.rollup);
    const streaks = L.computeStreaks(idx, 60000);
    const wdNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const maxHour = Math.max(1, ...pat.byHour);
    mount.appendChild(panel('panel-lavender', [
      el('div', { class: 'panel-title' }, ['Patterns']),
      el('div', { class: 'config-hint' }, [`🔥 Current streak ${streaks.current} day${streaks.current === 1 ? '' : 's'} · best ${streaks.best}` + (pat.bestHour !== null ? ` · most productive around ${String(pat.bestHour).padStart(2, '0')}:00` : '') + (pat.bestWeekday !== null ? ` · best weekday ${wdNames[pat.bestWeekday]}` : '')]),
      el('div', { class: 'fl-chart fl-chart-sm' }, pat.byHour.map((ms, h) => el('div', { class: 'fl-col', title: `${h}:00 — ${fmtMs(ms)}` }, [el('div', { class: 'fl-col-bar-wrap' }, [el('div', { class: 'fl-col-bar', style: `height:${Math.round((ms / maxHour) * 100)}%` })]), el('div', { class: 'fl-col-label' }, [h % 3 === 0 ? String(h) : ''])])))
    ]));

    // ---- data tools
    mount.appendChild(panel('panel-peach', [
      el('div', { class: 'panel-title' }, ['Data']),
      el('div', { class: 'fl-actions' }, [
        btn('Download full backup', 'btn-ghost', async () => download(await storage.exportAllData(), 'studyverse-backup')),
        btn('Download shareable (redacted) copy', 'btn-ghost', async () => download(L.redactBundle(await storage.exportAllData()), 'studyverse-redacted')),
        btn('Reset study statistics', 'btn-danger', async () => {
          if (await confirm('Reset all study statistics?', 'Logged sessions, ranks and achievements are cleared. Projects, tasks and settings stay. A local backup is saved first.', 'Reset')) {
            const res = await run(ctx, 'resetStats');
            if (res.ok) ctx.toast('Statistics reset (local backup saved)');
          }
        })]),
      el('div', { class: 'config-hint' }, ['The redacted copy replaces names, notes and URLs with placeholders — safe to share for support, but it can’t be restored.'])
    ]));
  }
  function tile(label, value, sub) {
    return el('div', { class: 'stat-tile' }, [el('div', { class: 'eyebrow' }, [label]), el('div', { class: 'fl-tile-val mono' }, [value]), el('div', { class: 'config-hint' }, [sub || ''])]);
  }
  function download(obj, name) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `${name}-${L.dayKeyOf(Date.now())}.json` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  repaintOnChange(ctx, paint);
  await paint();
}

// ================================================== DAILY (10-min planner) ==
export async function renderDailyView(ctx) {
  ctx.root.appendChild(header('Daily Planner', 'Every 10 minutes of your day at a glance, plus the day’s to-do list.'));
  const mount = el('div', {});
  ctx.root.appendChild(mount);
  const ui = { day: L.dayKeyOf(Date.now()) };

  async function paint() {
    const { lab, sessions } = await store.readAll();
    clear(mount);
    const todayKey = L.dayKeyOf(Date.now());
    const grid = L.buildTenMinuteGrid(sessions, ui.day);
    const total = grid.reduce((s, c) => s + c.ms, 0);
    const picker = el('input', { type: 'date', class: 'fl-input', value: ui.day });
    picker.addEventListener('change', () => { if (picker.value) { ui.day = picker.value; paint(); } });
    mount.appendChild(el('div', { class: 'fl-row view-section' }, [
      btn('‹', 'btn-ghost', () => { ui.day = L.addDaysKey(ui.day, -1); paint(); }), picker,
      btn('›', 'btn-ghost', () => { ui.day = L.addDaysKey(ui.day, 1); paint(); }),
      btn('Today', 'btn-ghost', () => { ui.day = todayKey; paint(); }),
      el('span', { class: 'fl-grow' }), el('span', { class: 'mono' }, [`Studied ${fmtMs(total)}`])
    ]));

    const hdr = el('div', { class: 'fl-grid-row fl-grid-head' }, [el('span', { class: 'fl-grid-hour' }), ...['00', '10', '20', '30', '40', '50'].map((m) => el('span', { class: 'fl-grid-min' }, [`:${m}`]))]);
    const rows = [];
    for (let h = 0; h < 24; h++) {
      rows.push(el('div', { class: 'fl-grid-row' }, [
        el('span', { class: 'fl-grid-hour mono' }, [`${String(h).padStart(2, '0')}:00`]),
        ...grid.slice(h * 6, h * 6 + 6).map((c) => {
          const color = L.getProject(lab, c.projectId)?.color || '#4F7CFF';
          const t = `${String(h).padStart(2, '0')}:${String((c.index % 6) * 10).padStart(2, '0')}${c.ms ? ` — ${L.pathLabel(lab, c.projectId)} (${Math.round(c.ms / MIN)} min)` : ''}`;
          return el('span', { class: 'fl-cell', title: t, style: c.cover ? `background:${hex2rgba(color, 0.25 + 0.75 * c.cover)}` : '' });
        })]));
    }
    const used = [...new Set(grid.filter((c) => c.projectId).map((c) => c.projectId))];
    mount.appendChild(panel('panel-cyan', [
      el('div', { class: 'panel-title' }, [`Study log · ${ui.day}`]),
      hdr, ...rows,
      used.length ? el('div', { class: 'fl-row' }, used.map((id) => el('span', { class: 'chip' }, [el('span', { class: 'fl-dot', style: `background:${L.getProject(lab, id)?.color || '#999'}` }), ' ', L.pathLabel(lab, id)]))) : el('div', { class: 'config-hint' }, ['No study logged on this day.'])
    ]));

    // ---- that day's to-do list
    const plan = L.planForDay(lab, ui.day, todayKey);
    const open = [...plan.carried, ...plan.due, ...plan.anytime].filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i);
    mount.appendChild(todoPanel(ctx, lab, open, [...plan.due, ...plan.doneOther, ...plan.carried, ...plan.anytime], ui.day, `To-do · ${ui.day === todayKey ? 'today' : ui.day}`));
    if (ui.day === todayKey && plan.carried.length) {
      mount.appendChild(el('div', { class: 'fl-actions view-section' }, [btn(`Move ${plan.carried.length} unfinished task${plan.carried.length === 1 ? '' : 's'} to today`, 'btn-ghost', async () => { const r = await run(ctx, 'carryOverTodos', { toDay: todayKey }); if (r.ok) ctx.toast('Moved'); })]));
    }

    // ---- sessions of the day
    const day = sessions.filter((s) => L.dayKeyOf(s.startedAt) === ui.day || L.dayKeyOf(s.endedAt) === ui.day).sort((a, b) => a.startedAt - b.startedAt);
    mount.appendChild(panel('', [
      el('div', { class: 'panel-title' }, ['Sessions']),
      ...day.map((s) => el('div', { class: 'fl-sess' }, [
        el('span', { class: 'mono fl-sess-when' }, [`${new Date(s.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} – ${new Date(s.endedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`]),
        el('span', { class: `chip ${s.outcome === 'forfeited' ? 'is-distracting' : 'is-productive'}` }, [s.outcome === 'forfeited' ? 'forfeited' : `${s.mode} · ${fmtMs(s.workMs)}`]),
        el('span', { class: 'fl-grow' }, [L.pathLabel(lab, s.projectId) + (s.note ? ` — ${s.note}` : '')])])),
      !day.length ? el('div', { class: 'config-hint' }, ['Nothing logged.']) : null
    ]));
  }
  repaintOnChange(ctx, paint);
  await paint();
}

// ================================================================= RANK =====
export async function renderRankView(ctx) {
  ctx.root.appendChild(header('Rank & Achievements', 'Climb by studying to your daily goal. Skip days and you slip — gently.'));
  const mount = el('div', {});
  const boardMount = el('div', {});
  ctx.root.append(mount, boardMount);

  async function paint() {
    const { lab, sessions } = await store.readAll();
    clear(mount);
    const rank = L.computeRank(lab, sessions);
    const ev = L.evaluateAchievements(lab, sessions);
    mount.appendChild(panel('panel-lavender', [
      el('div', { class: 'fl-rank-hero' }, [el('div', { class: 'fl-rank-emoji' }, [rank.rank.emoji]), el('div', {}, [
        el('div', { class: 'view-title' }, [rank.rank.label]),
        el('div', { class: 'config-hint' }, [`${rank.rp} rank points${rank.next ? ` · ${rank.toNext} to ${rank.next.label}` : ' · highest rank reached'}`])])]),
      el('div', { class: 'fl-bar fl-bar-lg' }, [el('div', { class: 'fl-bar-fill', style: `width:${Math.round(rank.progressPct)}%` })]),
      rank.dropRisk ? el('div', { class: 'fl-warn' }, [`⚠️ ${rank.minutesToSafe} more minutes today keeps you at ${rank.rank.label}.`])
        : rank.pendingPenalty > 0 ? el('div', { class: 'config-hint' }, [`Finish ${rank.minutesToSafe} more minutes today to avoid losing ${rank.pendingPenalty} RP when the day ends.`])
        : el('div', { class: 'config-hint' }, ['Today’s goal is covered — nothing at risk.']),
      el('div', { class: 'config-hint' }, ['Strict minutes earn 1 RP, flexible 0.5 RP, +10 for hitting the daily goal. Missing the goal costs more at higher ranks; one miss per week is free, rest days are exempt, forfeits cost RP.'])
    ]));
    if (rank.history.length) {
      mount.appendChild(panel('', [el('div', { class: 'panel-title' }, ['Rank history']),
        ...rank.history.slice(0, 12).map((h) => el('div', { class: 'fl-sess' }, [el('span', { class: 'mono fl-sess-when' }, [h.day]),
          el('span', { class: `chip ${h.direction === 'up' ? 'is-productive' : 'is-distracting'}` }, [h.direction === 'up' ? '▲ promoted' : '▼ demoted']),
          el('span', {}, [`${L.RANKS.find((r) => r.id === h.from).label} → ${L.RANKS.find((r) => r.id === h.to).label}`])]))]));
    }
    mount.appendChild(panel('panel-mint', [
      el('div', { class: 'panel-title' }, [`Achievements · ${ev.items.filter((i) => i.earned).length}/${ev.items.length}`]),
      el('div', { class: 'fl-ach-grid' }, ev.items.map((i) => el('div', { class: `fl-ach${i.earned ? ' is-earned' : ''}`, title: i.desc }, [
        el('div', { class: 'fl-ach-emoji' }, [i.earned ? i.emoji : '🔒']), el('div', { class: 'settings-row-label' }, [i.label]),
        el('div', { class: 'config-hint' }, [i.desc]),
        !i.earned ? el('div', { class: 'fl-bar' }, [el('div', { class: 'fl-bar-fill', style: `width:${Math.round((i.progress.cur / i.progress.target) * 100)}%` })]) : null,
        !i.earned ? el('div', { class: 'config-hint mono' }, [`${i.progress.cur}/${i.progress.target}`]) : null])))
    ]));
    if (!boardMount.firstChild) paintBoard(lab);
  }

  // Category ranking (needs the backend; degrades to a sign-in hint).
  async function paintBoard(lab) {
    const st = { category: 'coding', range: 'week', scope: 'friends' };
    const cats = L.CATEGORIES;
    async function draw() {
      clear(boardMount);
      const box = panel('panel-sky', [el('div', { class: 'panel-title' }, ['Rank within your study category'])]);
      boardMount.appendChild(box);
      if (!(await api.isSignedIn())) { box.appendChild(el('div', { class: 'config-hint' }, ['Sign in on the Leaderboard or Cloud tab to compare with friends. Your study time syncs automatically.'])); return; }
      const tabs = el('div', { class: 'cv-tabs' }, [
        ...cats.map((c) => el('button', { type: 'button', class: `btn btn-sm ${st.category === c.id ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { st.category = c.id; draw(); } } }, [`${c.emoji} ${c.label}`]))]);
      const tabs2 = el('div', { class: 'cv-tabs' }, [
        ...[['week', 'Week'], ['month', '30 days'], ['all', 'All time']].map(([v, l]) => el('button', { type: 'button', class: `btn btn-sm ${st.range === v ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { st.range = v; draw(); } } }, [l])),
        ...[['friends', 'Friends'], ['global', 'Everyone (opt-in)']].map(([v, l]) => el('button', { type: 'button', class: `btn btn-sm ${st.scope === v ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { st.scope = v; draw(); } } }, [l]))]);
      box.append(tabs, tabs2);
      try {
        // make sure the board reflects what's on this device before reading it
        if (lab) await api.pushStudyDaily(L.buildCategoryDaily(lab, (await store.readAll()).sessions, 35)).catch(() => {});
        const [data, privacy, live] = await Promise.all([api.getCategoryRank(st.category, st.range, st.scope), api.getRankPrivacy(), api.getFriendsStatus().catch(() => [])]);
        const max = Math.max(1, ...data.leaderboard.map((r) => r.minutes));
        if (data.me) box.appendChild(el('div', { class: 'config-hint' }, [`You are #${data.me.rank} of ${data.total} in ${cats.find((c) => c.id === st.category).label}.`]));
        else box.appendChild(el('div', { class: 'config-hint' }, ['Study in this category to appear on the board.']));
        data.leaderboard.forEach((r) => box.appendChild(el('div', { class: `cv-lb-row${r.isMe ? ' is-me' : ''}` }, [
          el('div', { class: 'cv-lb-rank' }, [r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `#${r.rank}`]),
          el('div', { class: 'cv-lb-main' }, [el('div', { class: 'settings-row-label' }, [r.displayName + (r.isMe ? ' (you)' : '')]), el('div', { class: 'cv-lb-bar' }, [el('div', { class: 'cv-lb-fill', style: `width:${Math.round((r.minutes / max) * 100)}%` })])]),
          el('div', { class: 'cv-lb-val mono' }, [fmtMs(r.minutes * MIN)])])));
        if (live.length) {
          box.appendChild(el('div', { class: 'eyebrow' }, ['Studying right now']));
          live.forEach((s) => box.appendChild(el('div', { class: 'fl-live' }, [el('span', { class: 'fl-dot', style: 'background:var(--cat-productive)' }), el('b', {}, [s.displayName]), el('span', { class: 'config-hint' }, [`${s.label}${s.strict ? ' · 🔒 strict' : ''}`])])));
        }
        const chk = el('input', { type: 'checkbox' });
        chk.checked = privacy.rankPublic;
        chk.addEventListener('change', async () => { try { await api.setRankPrivacy(chk.checked); ctx.toast(chk.checked ? 'You now appear in global rankings' : 'Hidden from global rankings'); } catch (e) { ctx.toast(e.message); chk.checked = !chk.checked; } });
        box.appendChild(el('label', { class: 'fl-check' }, [chk, ' Show my display name and study time in global category rankings']));
      } catch (e) { box.appendChild(el('div', { class: 'cv-error' }, [e.message])); }
    }
    await draw();
  }
  repaintOnChange(ctx, paint);
  await paint();
}
