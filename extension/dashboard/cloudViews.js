// dashboard/cloudViews.js
// The four views that talk to the StudyVerse backend (v1.1):
//   Flashcards (spaced repetition + AI generation), Leaderboard (friends),
//   Planner (tasks + AI study plan), Cloud (backup/restore + AI coach).
// Each takes a context { root, trackUnsub, toast } from dashboard.js, builds its
// DOM with el() (never innerHTML — card text is user/AI supplied), and
// degrades to a sign-in gate when there's no backend session.

import { el, clear } from '../shared/dom.js';
import * as api from '../shared/api.js';
import * as storage from '../utils/storage.js';
import * as cloudSync from '../shared/cloudSync.js';
import { showModal } from '../shared/modal.js';
import { computeTodayFocus, computeLifetimeStats } from '../utils/analytics.js';

const errMsg = (e) => (e instanceof api.ApiError || e?.message ? e.message : String(e));

function header(title, subtitle, actions = []) {
  return el('div', { class: 'view-header' }, [
    el('div', {}, [el('div', { class: 'view-title' }, [title]), el('div', { class: 'view-subtitle' }, [subtitle])]),
    actions.length ? el('div', { class: 'view-header-actions' }, actions) : null
  ]);
}
const btn = (label, cls, onClick) => el('button', { type: 'button', class: `btn ${cls} btn-sm`, on: { click: onClick } }, [label]);
const errorBox = (msg) => el('div', { class: 'panel view-section cv-error' }, [msg]);

/** Shared sign-in / register gate. Calls onAuthed() once a session exists. */
async function authGate(ctx, onAuthed, why) {
  const settings = await storage.getSettings();
  const email = el('input', { type: 'email', class: 'companion-chat-input', placeholder: 'Email', autocomplete: 'email' });
  const pass = el('input', { type: 'password', class: 'companion-chat-input', placeholder: 'Password (8+ characters)', autocomplete: 'current-password' });
  const name = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Display name (for new accounts)' });
  const url = el('input', { type: 'text', class: 'companion-chat-input', value: settings.backendApiUrl || 'https://studyverse-backend-d0f4.onrender.com' });
  const status = el('div', { class: 'config-hint' }, ['']);

  async function go(mode) {
    status.textContent = 'Working…';
    try {
      const fresh = await storage.getSettings();
      fresh.backendApiUrl = url.value.trim().replace(/\/$/, '') || 'https://studyverse-backend-d0f4.onrender.com';
      await storage.setSettings(fresh);
      if (mode === 'register') await api.register(email.value.trim(), pass.value, name.value.trim() || email.value.split('@')[0]);
      else await api.login(email.value.trim(), pass.value);
      onAuthed();
    } catch (e) { status.textContent = errMsg(e); }
  }
  return el('div', { class: 'panel panel-sky view-section cv-narrow' }, [
    el('div', { class: 'panel-title' }, ['Sign in to StudyVerse Cloud']),
    el('div', { class: 'config-hint' }, [why]),
    email, pass, name,
    el('div', { class: 'eyebrow', style: 'margin-top:8px;' }, ['Server URL']), url,
    el('div', { class: 'companion-chat-row', style: 'margin-top:10px;' }, [btn('Sign in', 'btn-primary', () => go('login')), btn('Create account', 'btn-ghost', () => go('register'))]),
    status
  ]);
}

/** Wraps a view: shows the gate when signed out, otherwise runs build(). */
async function gated(ctx, title, subtitle, why, build) {
  const mount = el('div', {});
  ctx.root.appendChild(mount);
  async function paint() {
    clear(mount);
    mount.appendChild(header(title, subtitle));
    if (!(await api.isSignedIn())) { mount.appendChild(await authGate(ctx, paint, why)); return; }
    const body = el('div', {});
    mount.appendChild(body);
    try { await build(body, paint); }
    catch (e) {
      if (e.status === 401) { await api.clearSession(); return paint(); }
      body.appendChild(errorBox(errMsg(e)));
    }
  }
  await paint();
}

// =========================================================== Flashcards ====
export async function renderFlashcardsView(ctx) {
  await gated(ctx, 'Flashcards', 'Spaced repetition — cards come back right before you would forget them.',
    'Your decks live in your account so they follow you across devices.', async (body, repaint) => {
      const decks = await api.listDecks();
      const totalDue = decks.reduce((s, d) => s + (d.due || 0), 0);

      // ---- review session
      async function startReview(deckId) {
        const queue = await api.dueCards(deckId);
        clear(body);
        if (!queue.length) { ctx.toast('Nothing due — nice work! 🎉'); return repaint(); }
        let i = 0; let revealed = false; const counts = { again: 0, hard: 0, good: 0, easy: 0 };
        const card = el('div', { class: 'cv-card' });
        const controls = el('div', { class: 'companion-chat-row cv-center' });
        const progress = el('div', { class: 'eyebrow cv-center' });
        function paintCard() {
          if (i >= queue.length) {
            clear(body);
            body.appendChild(el('div', { class: 'panel panel-mint view-section cv-narrow cv-center' }, [
              el('div', { class: 'panel-title' }, ['Session complete 🎉']),
              el('div', { class: 'config-hint' }, [`${queue.length} cards · ${counts.good + counts.easy} remembered · ${counts.again} to relearn`]),
              btn('Back to decks', 'btn-primary', repaint)
            ]));
            return;
          }
          const c = queue[i];
          progress.textContent = `Card ${i + 1} of ${queue.length}`;
          clear(card);
          card.appendChild(el('div', { class: 'cv-card-side' }, [revealed ? 'ANSWER' : 'QUESTION']));
          card.appendChild(el('div', { class: 'cv-card-text' }, [revealed ? c.back : c.front]));
          clear(controls);
          if (!revealed) controls.appendChild(btn('Show answer', 'btn-primary', () => { revealed = true; paintCard(); }));
          else for (const [g, label, cls] of [['again', 'Again', 'btn-ghost'], ['hard', 'Hard', 'btn-ghost'], ['good', 'Good', 'btn-primary'], ['easy', 'Easy', 'btn-ghost']]) {
            controls.appendChild(btn(label, cls, async () => {
              try { await api.reviewCard(c.id, g); counts[g]++; i++; revealed = false; paintCard(); }
              catch (e) { ctx.toast(errMsg(e)); }
            }));
          }
        }
        body.appendChild(el('div', { class: 'panel view-section cv-narrow' }, [progress, card, controls, btn('End session', 'btn-ghost', repaint)]));
        paintCard();
      }

      // ---- new deck from notes (AI)
      const deckName = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Deck name, e.g. "Operating Systems"' });
      const notes = el('textarea', { class: 'companion-chat-input', rows: '5', style: 'width:100%;resize:vertical;', placeholder: 'Paste notes here — I\'ll turn them into flashcards. (Or leave empty and add cards by hand later.)' });
      const status = el('div', { class: 'config-hint' }, ['']);
      const createBtn = btn('Create deck', 'btn-primary', async () => {
        if (!deckName.value.trim()) return;
        createBtn.disabled = true; status.textContent = 'Creating…';
        try {
          const deck = await api.createDeck(deckName.value.trim());
          if (notes.value.trim().length >= 20) {
            status.textContent = 'Generating cards…';
            const r = await api.generateCards(deck.id, notes.value.trim());
            ctx.toast(`Added ${r.added} cards`);
          }
          repaint();
        } catch (e) { status.textContent = errMsg(e); createBtn.disabled = false; }
      });

      body.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', {}, [el('div', { class: 'panel-title' }, [totalDue ? `${totalDue} card${totalDue === 1 ? '' : 's'} due today` : 'All caught up']), el('div', { class: 'eyebrow' }, ['spaced repetition (SM-2)'])])]),
        totalDue ? btn('Review all due cards', 'btn-primary', () => startReview(null)) : el('div', { class: 'config-hint' }, ['Come back tomorrow, or add more cards below.'])
      ]));

      body.appendChild(el('div', { class: 'panel view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Your decks'])]),
        ...(decks.length ? decks.map((d) => el('div', { class: 'settings-row' }, [
          el('div', {}, [el('div', { class: 'settings-row-label' }, [d.name]), el('div', { class: 'settings-row-desc' }, [`${d.total} cards · ${d.due} due`])]),
          el('div', { class: 'settings-row-control cv-actions' }, [
            d.due ? btn('Review', 'btn-primary', () => startReview(d.id)) : null,
            btn('Browse', 'btn-ghost', () => browseDeck(d)),
            btn('Delete', 'btn-ghost', async () => {
              const ok = await showModal({ icon: '🗑️', title: `Delete "${d.name}"?`, message: 'All its cards and progress will be removed.', actions: [{ label: 'Delete', value: 'yes', variant: 'danger' }, { label: 'Cancel', value: 'no', variant: 'ghost' }] });
              if (ok === 'yes') { await api.deleteDeck(d.id).catch((e) => ctx.toast(errMsg(e))); repaint(); }
            })
          ].filter(Boolean))
        ])) : [el('div', { class: 'config-hint' }, ['No decks yet — create one below.'])])
      ]));

      body.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['New deck'])]),
        deckName, el('div', { style: 'height:8px;' }), notes,
        el('div', { class: 'companion-chat-row', style: 'margin-top:8px;' }, [createBtn]), status
      ]));

      async function browseDeck(deck) {
        const cards = await api.listCards(deck.id);
        clear(body);
        const front = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Front (question)' });
        const back = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Back (answer)' });
        body.appendChild(btn('← All decks', 'btn-ghost', repaint));
        body.appendChild(el('div', { class: 'panel view-section', style: 'margin-top:10px;' }, [
          el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, [deck.name])]),
          ...(cards.length ? cards.map((c) => el('div', { class: 'settings-row' }, [
            el('div', {}, [el('div', { class: 'settings-row-label' }, [c.front]), el('div', { class: 'settings-row-desc' }, [c.back])]),
            el('div', { class: 'settings-row-control' }, [btn('✕', 'btn-ghost', async () => { await api.deleteCard(c.id).catch(() => {}); browseDeck(deck); })])
          ])) : [el('div', { class: 'config-hint' }, ['Empty deck.'])]),
          el('div', { class: 'companion-chat-row', style: 'margin-top:10px;' }, [front, back, btn('Add', 'btn-primary', async () => {
            if (!front.value.trim() || !back.value.trim()) return;
            try { await api.addCard(deck.id, front.value.trim(), back.value.trim()); browseDeck(deck); } catch (e) { ctx.toast(errMsg(e)); }
          })])
        ]));
      }
    });
}

// =========================================================== Leaderboard ===
export async function renderLeaderboardView(ctx) {
  await gated(ctx, 'Leaderboard', 'Friendly competition: focused minutes, you vs. your friends.',
    'Sign in, add friends by email, and finished missions sync automatically.', async (body, repaint) => {
      let range = 'week';
      const user = await api.getCurrentUser();
      const [friends, pending] = await Promise.all([api.listFriends(), api.listPendingFriends()]);
      await cloudSync.pushFinishedMissions().catch(() => {}); // make sure the latest missions are counted

      const boardMount = el('div', {});
      async function paintBoard() {
        clear(boardMount);
        const rows = await api.getLeaderboard(range);
        const max = Math.max(1, ...rows.map((r) => r.focusMinutes));
        boardMount.appendChild(el('div', { class: 'cv-tabs' }, [['week', 'This week'], ['month', '30 days'], ['all', 'All time']].map(([v, label]) =>
          el('button', { type: 'button', class: `btn btn-sm ${range === v ? 'btn-primary' : 'btn-ghost'}`, on: { click: () => { range = v; paintBoard(); } } }, [label]))));
        rows.forEach((r) => boardMount.appendChild(el('div', { class: `cv-lb-row${r.isMe ? ' is-me' : ''}` }, [
          el('div', { class: 'cv-lb-rank' }, [r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `#${r.rank}`]),
          el('div', { class: 'cv-lb-main' }, [
            el('div', { class: 'settings-row-label' }, [r.displayName + (r.isMe ? ' (you)' : '')]),
            el('div', { class: 'cv-lb-bar' }, [el('div', { class: 'cv-lb-fill', style: `width:${Math.round((r.focusMinutes / max) * 100)}%` })])
          ]),
          el('div', { class: 'cv-lb-val mono' }, [r.focusMinutes >= 60 ? `${Math.floor(r.focusMinutes / 60)}h ${r.focusMinutes % 60}m` : `${r.focusMinutes}m`])
        ])));
        if (rows.length === 1) boardMount.appendChild(el('div', { class: 'config-hint' }, ['Add a friend below to start competing.']));
      }

      const email = el('input', { type: 'email', class: 'companion-chat-input', placeholder: "Friend's email" });
      const addBtn = btn('Send request', 'btn-primary', async () => {
        if (!email.value.trim()) return;
        try { await api.sendFriendRequest(email.value.trim()); ctx.toast('Request sent'); repaint(); } catch (e) { ctx.toast(errMsg(e)); }
      });

      body.appendChild(el('div', { class: 'settings-row view-section' }, [
        el('div', {}, [el('div', { class: 'settings-row-label' }, [`Signed in as ${user.displayName}`]), el('div', { class: 'settings-row-desc' }, [user.email])]),
        el('div', { class: 'settings-row-control' }, [btn('Sign out', 'btn-ghost', async () => { await api.logout(); repaint(); })])
      ]));
      body.appendChild(el('div', { class: 'panel panel-mint view-section' }, [boardMount]));
      await paintBoard();

      if (pending.incoming.length) body.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-title' }, ['Friend requests']),
        ...pending.incoming.map((p) => el('div', { class: 'settings-row' }, [
          el('div', { class: 'settings-row-label' }, [`${p.user.displayName} (${p.user.email})`]),
          el('div', { class: 'settings-row-control cv-actions' }, [
            btn('Accept', 'btn-primary', async () => { await api.acceptFriendRequest(p.id).catch((e) => ctx.toast(errMsg(e))); repaint(); }),
            btn('Decline', 'btn-ghost', async () => { await api.rejectFriendRequest(p.id).catch((e) => ctx.toast(errMsg(e))); repaint(); })
          ])
        ]))
      ]));

      body.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-title' }, [`Friends (${friends.length})`]),
        ...friends.map((f) => el('div', { class: 'settings-row' }, [
          el('div', {}, [el('div', { class: 'settings-row-label' }, [f.displayName]), el('div', { class: 'settings-row-desc' }, [f.email])]),
          el('div', { class: 'settings-row-control' }, [btn('Remove', 'btn-ghost', async () => { await api.removeFriend(f.friendshipId).catch((e) => ctx.toast(errMsg(e))); repaint(); })])
        ])),
        pending.outgoing.length ? el('div', { class: 'config-hint' }, [`Waiting on: ${pending.outgoing.map((p) => p.user.displayName).join(', ')}`]) : null,
        el('div', { class: 'companion-chat-row', style: 'margin-top:10px;' }, [email, addBtn])
      ].filter(Boolean)));
    });
}

// ================================================================ Planner ===
export async function renderPlannerView(ctx) {
  await gated(ctx, 'Study Planner', 'Add what you need to study; get a realistic day-by-day plan around your deadlines.',
    'Tasks are saved to your account so the plan is the same on every device.', async (body, repaint) => {
      const tasks = await api.listTasks();
      const open = tasks.filter((t) => !t.done);
      const today = new Date().toISOString().slice(0, 10);

      const title = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'e.g. "Revise Graph Algorithms"' });
      const subject = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Subject (optional)', style: 'max-width:160px;' });
      const due = el('input', { type: 'date', class: 'companion-chat-input', min: today, style: 'max-width:160px;' });
      const est = el('input', { type: 'number', class: 'companion-chat-input', placeholder: 'Minutes', min: '5', style: 'max-width:100px;' });
      const pri = el('select', { class: 'companion-chat-input', style: 'max-width:120px;' }, [['3', 'High'], ['2', 'Medium'], ['1', 'Low']].map(([v, l]) => el('option', { value: v, ...(v === '2' ? { selected: 'selected' } : {}) }, [l])));
      const addBtn = btn('Add task', 'btn-primary', async () => {
        if (!title.value.trim()) return;
        try {
          await api.addTask({ title: title.value.trim(), subject: subject.value.trim() || null, dueDate: due.value || null, estimateMin: Number(est.value) || null, priority: Number(pri.value) });
          repaint();
        } catch (e) { ctx.toast(errMsg(e)); }
      });

      body.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Add a task'])]),
        el('div', { class: 'companion-chat-row cv-wrap' }, [title, subject, due, est, pri, addBtn])
      ]));

      body.appendChild(el('div', { class: 'panel view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, [`Tasks (${open.length} open)`])]),
        ...(tasks.length ? tasks.map((t) => {
          const overdue = !t.done && t.dueDate && t.dueDate < today;
          const check = el('input', { type: 'checkbox', ...(t.done ? { checked: 'checked' } : {}) });
          check.addEventListener('change', async () => { await api.updateTask(t.id, { done: check.checked }).catch((e) => ctx.toast(errMsg(e))); repaint(); });
          return el('div', { class: `settings-row${t.done ? ' cv-done' : ''}` }, [
            el('div', { class: 'cv-task' }, [check, el('div', {}, [
              el('div', { class: 'settings-row-label' }, [t.title]),
              el('div', { class: `settings-row-desc${overdue ? ' cv-overdue' : ''}` }, [[t.subject, t.dueDate && `due ${t.dueDate}${overdue ? ' (overdue)' : ''}`, t.estimateMin && `${t.estimateMin} min`, ['', 'low', 'medium', 'high'][t.priority] + ' priority'].filter(Boolean).join(' · ')])
            ])]),
            el('div', { class: 'settings-row-control' }, [btn('✕', 'btn-ghost', async () => { await api.deleteTask(t.id).catch(() => {}); repaint(); })])
          ]);
        }) : [el('div', { class: 'config-hint' }, ['No tasks yet.'])])
      ]));

      // ---- plan generator
      const days = el('input', { type: 'number', class: 'companion-chat-input', value: '7', min: '1', max: '30', style: 'max-width:80px;' });
      const hrs = el('input', { type: 'number', class: 'companion-chat-input', value: '3', min: '0.5', max: '12', step: '0.5', style: 'max-width:80px;' });
      const out = el('div', {});
      const planBtn = btn('✨ Build my plan', 'btn-primary', async () => {
        planBtn.disabled = true; clear(out); out.appendChild(el('div', { class: 'config-hint' }, ['Planning…']));
        try {
          const r = await api.aiPlan({ days: Number(days.value) || 7, minutesPerDay: Math.round((Number(hrs.value) || 3) * 60), startDate: today });
          clear(out);
          const active = r.plan.filter((d) => d.blocks.length);
          if (!active.length) out.appendChild(el('div', { class: 'config-hint' }, ['Nothing could be scheduled in that window — try more days or more hours per day.']));
          active.forEach((d) => out.appendChild(el('div', { class: 'cv-plan-day' }, [
            el('div', { class: 'settings-row-label' }, [new Date(d.date + 'T00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) + (d.date === today ? '  · today' : '')]),
            ...d.blocks.map((b) => el('div', { class: 'cv-plan-block' }, [el('span', { class: 'mono' }, [`${b.minutes} min`]), ` — ${b.title}`, b.subject ? ` (${b.subject})` : '']))
          ])));
          if (r.unscheduled?.length) out.appendChild(el('div', { class: 'panel cv-error' }, [`Doesn't fit before the deadline: ${r.unscheduled.map((u) => `${u.title} (${u.minutes} min short)`).join(', ')}. Add study time or move a deadline.`]));
          if (r.tip) out.appendChild(el('div', { class: 'config-hint' }, ['💡 ' + r.tip]));
        } catch (e) { clear(out); out.appendChild(errorBox(errMsg(e))); }
        planBtn.disabled = false;
      });
      body.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Plan my week'])]),
        el('div', { class: 'companion-chat-row cv-wrap' }, ['Next', days, 'days, up to', hrs, 'hours/day', planBtn]),
        out
      ]));
    });
}

// ================================================================== Cloud ===
export async function renderCloudView(ctx) {
  await gated(ctx, 'Cloud', 'Back up everything, restore on another browser, and get coaching from your real stats.',
    'Your account stores a backup of your missions, settings, habits and goals.', async (body, repaint) => {
      const [user, meta, local, health] = await Promise.all([api.getCurrentUser(), api.getCloudMeta().catch(() => ({ updatedAt: null })), cloudSync.getCloudSyncMeta(), api.pingBackend()]);
      const when = (t) => (t ? new Date(t).toLocaleString() : 'never');
      const status = el('div', { class: 'config-hint' }, ['']);

      async function doBackup(force = false) {
        status.textContent = 'Backing up…';
        try { await cloudSync.backupToCloud({ force }); ctx.toast('Backed up to cloud ☁️'); repaint(); }
        catch (e) {
          if (e.status === 409 && !force) {
            const c = await showModal({ icon: '⚠️', title: 'Cloud backup is newer', message: `Another device backed up at ${when(e.data?.serverUpdatedAt)}. Overwrite it with this device's data, or restore that backup here instead?`,
              actions: [{ label: 'Overwrite cloud', value: 'force', variant: 'danger' }, { label: 'Restore cloud here', value: 'restore', variant: 'primary' }, { label: 'Cancel', value: 'x', variant: 'ghost' }] });
            if (c === 'force') return doBackup(true);
            if (c === 'restore') return doRestore(true);
            status.textContent = '';
          } else status.textContent = errMsg(e);
        }
      }
      async function doRestore(skipConfirm = false) {
        if (!skipConfirm) {
          const ok = await showModal({ icon: '⬇️', title: 'Restore from cloud?', message: 'This replaces your local missions, settings, habits and goals with the cloud copy. A local snapshot is saved first so you can undo it.',
            actions: [{ label: 'Restore', value: 'yes', variant: 'primary' }, { label: 'Cancel', value: 'no', variant: 'ghost' }] });
          if (ok !== 'yes') return;
        }
        status.textContent = 'Restoring…';
        try { const keys = await cloudSync.restoreFromCloud(); ctx.toast(`Restored ${keys.length} data sets`); setTimeout(() => location.reload(), 700); }
        catch (e) { status.textContent = errMsg(e); }
      }

      const auto = el('input', { type: 'checkbox', ...(local.autoBackup ? { checked: 'checked' } : {}) });
      auto.addEventListener('change', async () => { await cloudSync.setCloudSyncMeta({ autoBackup: auto.checked }); ctx.toast(auto.checked ? 'Auto-backup on' : 'Auto-backup off'); });

      body.appendChild(el('div', { class: 'settings-row view-section' }, [
        el('div', {}, [el('div', { class: 'settings-row-label' }, [`Signed in as ${user.displayName}`]), el('div', { class: 'settings-row-desc' }, [`${user.email} · server ${health ? 'online' : 'unreachable'}${health ? ` · AI: ${health.ai}` : ''}`])]),
        el('div', { class: 'settings-row-control' }, [btn('Sign out', 'btn-ghost', async () => { await api.logout(); repaint(); })])
      ]));

      body.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', {}, [el('div', { class: 'panel-title' }, ['☁️ Cloud backup']), el('div', { class: 'eyebrow' }, [`last cloud copy: ${when(meta.updatedAt)}${meta.device ? ` (${meta.device})` : ''}`])])]),
        el('div', { class: 'companion-chat-row' }, [btn('Back up now', 'btn-primary', () => doBackup(false)), btn('Restore from cloud', 'btn-ghost', () => doRestore(false))]),
        el('label', { class: 'cv-check' }, [auto, ' Back up automatically after each finished mission']),
        status
      ]));

      // ---- AI coach from real local stats
      const coachOut = el('div', { class: 'config-hint cv-pre' }, ['']);
      const coachBtn = btn('Get coaching', 'btn-primary', async () => {
        coachBtn.disabled = true; coachOut.textContent = 'Thinking…';
        try {
          const [history, current, settings, stats] = await Promise.all([storage.getHistory(), storage.getCurrentMission(), storage.getSettings(), api.getMyStats(14).catch(() => null)]);
          const today = computeTodayFocus(history, current, settings.dailyFocusGoalMinutes || 0, Date.now());
          const life = computeLifetimeStats(history);
          const r = await api.aiCoach({ focusMinutesToday: Math.round(today.focusedMs / 60000), goalMinutes: settings.dailyFocusGoalMinutes || 0, streak: stats?.streak || 0, avgFocusPct: (life.totalFocusedMs + life.totalDistractedMs) ? Math.round((life.totalFocusedMs / (life.totalFocusedMs + life.totalDistractedMs)) * 100) : null });
          coachOut.textContent = r.text;
        } catch (e) { coachOut.textContent = errMsg(e); }
        coachBtn.disabled = false;
      });
      body.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', {}, [el('div', { class: 'panel-title' }, ['🧠 Study coach']), el('div', { class: 'eyebrow' }, ['tips based on your actual numbers'])])]),
        coachBtn, coachOut
      ]));
    });
}
