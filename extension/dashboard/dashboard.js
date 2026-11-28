// dashboard/dashboard.js
// A tiny hash-based router over one #content-root: #/live, #/report?missionId=,
// #/analytics, #/config. Each render*View() function is responsible for
// appending everything it needs to contentRoot and registering any interval
// (assigned to routeInterval) or storage subscription (via trackUnsub) it
// needs cleaned up — renderRoute() does that cleanup before every render.

import * as storage from '../utils/storage.js';
import * as missionService from '../utils/missionService.js';
import { applyAccentTheme, ACCENT_PRESETS, THEME_PRESETS, setAccentTheme, setThemeMode, setThemePreset, setCustomTheme, DEFAULT_CUSTOM_THEME } from '../shared/accentTheme.js';
import { COMPANION_CHARACTERS, getCompanionMood, buildCompanionWidget, triggerMomentaryMood } from '../shared/companion.js';
import { generateReply } from '../shared/companionChat.js';
import { speak, stopSpeaking, isSpeechSynthesisSupported, listenOnce, isSpeechRecognitionSupported } from '../shared/companionVoice.js';
import { STICKER_SETS, STICKER_STYLE_IDS, spawnStickerBurst } from '../shared/stickers.js';
import * as api from '../shared/api.js';
import { io } from '../vendor/socket.io.esm.min.js';
import { renderTimerView, renderProjectsView, renderStatsView, renderDailyView, renderRankView } from './focusViews.js';
import { renderFlashcardsView, renderLeaderboardView, renderPlannerView, renderCloudView } from './cloudViews.js';
import { emptyState, applyOperation, applyIfNewer, generateElementId, generateClientOpId } from '../shared/boardReducer.js';

applyAccentTheme();
import {
  computeLiveSnapshot, computeMissionReport, computeHistoryAnalytics, aggregateBosses,
  formatDuration, formatClock, formatDateLabel, computeTodayFocus,
  computeHeatmap, computeWeekComparison, computeMonthComparison, computeLifetimeStats, computeDistractionForecast,
  computePeakHours, computeCategoryDistribution
} from '../utils/analytics.js';
import { el, clear, setChildren, initRipple, animateNumber } from '../shared/dom.js';
import { createRing } from '../shared/ring.js';
import { renderTrajectory } from '../shared/timelineView.js';
import { createMissionForm } from '../shared/missionForm.js';
import { openOrFocusExtensionPage } from '../shared/extensionNav.js';
import { showModal } from '../shared/modal.js';
import { buildFocusOverTimeChart, buildBossLeaderboard, buildGoalCompletionChart } from './charts.js';
import {
  MISSION_STATUS, REPLAY_PATH, CATEGORY_SITES, CATEGORY_LABELS, CHALLENGE_TYPE, BADGES,
  STUDY_MODE_ALLOW_SITES, STUDY_MODE_BLOCK_CATEGORIES, XP_PER_HABIT_CHECKIN, HABIT_FREQUENCY,
  POMODORO_PRESETS, DEFAULT_POMODORO, DAY_ORDER, DAY_SHORT, GOAL_STATUS, ROOM_SLOTS
} from '../utils/constants.js';
import { levelFromXp, CHALLENGE_TEMPLATES, evaluateChallenge } from '../utils/gamification.js';
import { computeUnlockStats, getAnnotatedCatalog, computeUnlockProgress, describeUnlock, togglePlacement } from '../utils/room.js';
import { createHabit, computeStreak, toggleTodayCheckIn, computeHabitHeatmap, computeCompletionRate, dayKey as habitDayKey } from '../utils/habits.js';
import {
  generateDailyCoachInsight, generateWeeklyReview, generateGoalPlan,
  generateBlockSuggestions, suggestCategoryForDomain
} from '../utils/aiInsights.js';
import { slugify, getTodayDayName, computeCountdown, computeTodayChecklist, toggleChecklistItem } from '../utils/timetable.js';
import {
  dayKey as goalDayKey, monthKey as goalMonthKey, createGoal, setGoalStatus, rescheduleGoal, deleteGoal,
  goalsForDay, backlogGoals, buildMonthGrid, computeLifetimeGoalStats, computeMonthlyGoalBreakdown,
  MONTH_LABELS, WEEKDAY_LABELS
} from '../utils/goals.js';

const contentRoot = document.getElementById('content-root');
const navButtons = Array.from(document.querySelectorAll('.nav-item'));
const sidebarStatusEl = document.getElementById('sidebar-status');

let routeInterval = null;
// Context handed to the backend-powered views in cloudViews.js.
const cloudCtx = { root: contentRoot, trackUnsub: (fn) => trackUnsub(fn), toast: (m) => showToast(m) };
// Same shape plus navigate() for the Focus Lab views (focusViews.js).
const focusCtx = { root: contentRoot, trackUnsub: (fn) => trackUnsub(fn), toast: (m) => showToast(m), navigate: (v, p) => navigate(v, p) };
let routeUnsubs = [];

// See popup/popup.js's runMissionAction() for the full story: ending or
// abandoning a mission from here writes to storage, and the
// subscribeCurrentMission listener that auto-calls renderRoute() on any
// such write isn't guaranteed to fire *after* the button handler below has
// finished (e.g. called navigate() to the report view). Left alone, that
// race could flash the "no active mission" Home view for a frame before
// navigate() takes over — the same blink bug fixed in the popup. Muting the
// auto-route during the mutation, then navigating explicitly once it's
// done, avoids that.
let suppressAutoRoute = false;
async function runDashboardMissionAction(action) {
  suppressAutoRoute = true;
  try {
    return await action();
  } finally {
    suppressAutoRoute = false;
  }
}

function stopRouteInterval() {
  if (routeInterval) {
    clearInterval(routeInterval);
    routeInterval = null;
  }
}
function clearRouteSubs() {
  routeUnsubs.forEach((unsub) => unsub());
  routeUnsubs = [];
}
function trackUnsub(unsub) {
  routeUnsubs.push(unsub);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [view, qs] = raw.split('?');
  return { view: view || 'live', params: new URLSearchParams(qs || '') };
}

function navigate(view, params = {}) {
  const qs = new URLSearchParams(params).toString();
  location.hash = `/${view}${qs ? `?${qs}` : ''}`;
}

function setActiveNav(view) {
  navButtons.forEach((btn) => btn.classList.toggle('is-active', btn.dataset.view === view));
}

// renderRoute() is called from 30+ places across this file (nav clicks,
// hashchange, form submissions, the mission-action handlers above,
// periodic polling intervals, storage-change listeners...) with nothing
// stopping two of them from overlapping in time. Each run clears
// contentRoot and rebuilds it asynchronously, so two overlapping runs
// interleave their DOM writes — that's the dashboard-wide "blinking",
// most noticeable around ending a mission because several triggers
// (navigate()'s hashchange + the mission-changed listener + any active
// polling interval) tend to land close together right then. Queuing every
// call through renderRouteImpl so they run strictly one-after-another
// fixes it everywhere at once, the same way popup.js's queueRefresh() does.
let renderRouteQueue = Promise.resolve();
function renderRoute() {
  renderRouteQueue = renderRouteQueue.then(renderRouteImpl).catch((err) => console.error('StudyVerse dashboard renderRoute error:', err));
  return renderRouteQueue;
}

async function renderRouteImpl() {
  stopRouteInterval();
  clearRouteSubs();
  clear(contentRoot);
  contentRoot.classList.remove('view-fade-in');
  // Force a reflow so re-adding the class restarts the animation on every route change.
  void contentRoot.offsetWidth;
  contentRoot.classList.add('view-fade-in');
  const { view, params } = parseHash();
  setActiveNav(view);

  if (view !== 'live' && focusModeActive) {
    focusModeActive = false;
    document.body.classList.remove('focus-mode-active');
  }

  try {
    if (view === 'report') await renderReportView(params.get('missionId'));
    else if (view === 'analytics') await renderAnalyticsView();
    else if (view === 'config') await renderConfigView();
    else if (view === 'blocking') await renderBlockingView();
    else if (view === 'progress') await renderProgressView();
    else if (view === 'room') await renderRoomView();
    else if (view === 'together') await renderTogetherView();
    else if (view === 'board') await renderBoardView();
    else if (view === 'insights') await renderInsightsView();
    else if (view === 'student') await renderStudentView();
    else if (view === 'ai') await renderAiView();
    else if (view === 'habits') await renderHabitsView();
    else if (view === 'goals') await renderGoalsView(params.get('month'));
    else if (view === 'flashcards') await renderFlashcardsView(cloudCtx);
    else if (view === 'leaderboard') await renderLeaderboardView(cloudCtx);
    else if (view === 'planner') await renderPlannerView(cloudCtx);
    else if (view === 'cloud') await renderCloudView(cloudCtx);
    else if (view === 'timer') await renderTimerView(focusCtx);
    else if (view === 'projects') await renderProjectsView(focusCtx);
    else if (view === 'studystats') await renderStatsView(focusCtx);
    else if (view === 'daily') await renderDailyView(focusCtx);
    else if (view === 'rank') await renderRankView(focusCtx);
    else if (view === 'contact') await renderContactView();
    else await renderLiveView();
  } catch (err) {
    console.error('StudyVerse dashboard render error:', err);
    contentRoot.appendChild(el('div', { class: 'panel' }, [`Something went wrong rendering this view: ${err.message}`]));
  }
}

// -----------------------------------------------------------------------
// Study Together — the extension's connection to the StudyVerse backend
// (Phases 1/2: auth, rooms, presence, sessions). Everything here goes
// through shared/api.js; the only other new dependency is the vendored
// socket.io client for live presence. See shared/api.js's header for why
// auth tokens are stored in chrome.storage.local rather than relied on as
// a cookie — a chrome-extension:// origin can't use cookies cross-site.
// -----------------------------------------------------------------------

const PRESENCE_COLOR = { FOCUSED: '#22C55E', BREAK: '#F59E0B', PAUSED: '#3B82F6', IDLE: '#9CA3AF', OFFLINE: '#D1D5DB' };
const PRESENCE_LABEL = { FOCUSED: 'Focused', BREAK: 'Break', PAUSED: 'Paused', IDLE: 'Idle', OFFLINE: 'Offline' };

async function renderTogetherView() {
  const container = el('div', { class: 'view-section' });
  contentRoot.appendChild(container);

  const state = {
    user: await api.getCurrentUser().catch(() => null),
    rooms: [],
    activeRoomId: null,
    activeRoom: null,
    members: [],
    goals: [],
    activeSession: null,
    socket: null,
    error: null,
    loadingRooms: false
  };

  function disconnectSocket() {
    if (state.socket) { state.socket.disconnect(); state.socket = null; }
  }
  trackUnsub(disconnectSocket);

  function setError(err) {
    state.error = err instanceof api.ApiError ? err.message : (err?.message || String(err));
    renderInner();
  }

  async function refreshRooms() {
    state.loadingRooms = true;
    renderInner();
    try {
      state.rooms = await api.listMyRooms();
      state.error = null;
    } catch (err) {
      setError(err);
    }
    state.loadingRooms = false;
    renderInner();
  }

  async function refreshActiveRoom() {
    if (!state.activeRoomId) return;
    try {
      state.activeRoom = await api.getRoom(state.activeRoomId);
      state.members = state.activeRoom.members;
      state.goals = await api.listRoomGoals(state.activeRoomId);
    } catch (err) {
      setError(err);
    }
    renderInner();
  }

  async function connectSocketForRoom(roomId) {
    disconnectSocket();
    const token = await api.getAccessTokenForSocket();
    const settings = await storage.getSettings();
    const socket = io(settings.backendApiUrl || 'https://studyverse-backend-d0f4.onrender.com', { auth: { token } });
    state.socket = socket;

    socket.on('connect', () => socket.emit('room:join', { roomId }));
    socket.on('room:joined', (data) => { state.members = data.members; renderInner(); });
    socket.on('presence:updated', (data) => {
      const m = state.members.find((mm) => mm.user.id === data.userId);
      if (m) { m.presence = data.presence; renderInner(); }
    });
    socket.on('room:member_joined', refreshActiveRoom);
    socket.on('room:member_left', refreshActiveRoom);
    socket.on('room:member_removed', refreshActiveRoom);
    socket.on('room:goal_added', refreshActiveRoom);
    socket.on('room:deleted', () => {
      disconnectSocket();
      state.activeRoomId = null;
      state.activeRoom = null;
      showToast('This room was deleted by its owner');
      refreshRooms();
    });
    socket.on('connect_error', (err) => setError(new Error(`Realtime connection failed: ${err.message}`)));
  }

  async function openRoom(roomId) {
    state.activeRoomId = roomId;
    state.error = null;
    renderInner();
    await refreshActiveRoom();
    await connectSocketForRoom(roomId);
    state.activeSession = await api.getActiveSession().catch(() => null);
    renderInner();
  }

  function backToList() {
    disconnectSocket();
    state.activeRoomId = null;
    state.activeRoom = null;
    state.members = [];
    state.goals = [];
    renderInner();
  }

  // ---- auth panel (shown when not signed in to the backend) ------------
  function buildAuthPanel() {
    const urlInput = el('input', { type: 'text', class: 'companion-chat-input', value: '' });
    storage.getSettings().then((s) => { urlInput.value = s.backendApiUrl || 'https://studyverse-backend-d0f4.onrender.com'; });
    const emailInput = el('input', { type: 'email', class: 'companion-chat-input', placeholder: 'you@example.com' });
    const nameInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Display name' });
    const passInput = el('input', { type: 'password', class: 'companion-chat-input', placeholder: 'Password (min 8 chars)' });
    const statusEl = el('div', { class: 'config-hint' }, []);

    async function saveUrl() {
      const fresh = await storage.getSettings();
      fresh.backendApiUrl = urlInput.value.trim() || 'https://studyverse-backend-d0f4.onrender.com';
      await storage.setSettings(fresh);
    }

    const loginBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Log in']);
    const registerBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Create account']);

    loginBtn.addEventListener('click', async () => {
      statusEl.textContent = 'Signing in\u2026';
      try {
        await saveUrl();
        state.user = await api.login(emailInput.value.trim(), passInput.value);
        state.error = null;
        renderInner();
        refreshRooms();
      } catch (err) {
        statusEl.textContent = err instanceof api.ApiError ? err.message : String(err.message || err);
      }
    });

    registerBtn.addEventListener('click', async () => {
      statusEl.textContent = 'Creating account\u2026';
      try {
        await saveUrl();
        state.user = await api.register(emailInput.value.trim(), passInput.value, nameInput.value.trim() || 'Studier');
        state.error = null;
        renderInner();
        refreshRooms();
      } catch (err) {
        statusEl.textContent = err instanceof api.ApiError ? err.message : String(err.message || err);
      }
    });

    return el('div', { class: 'panel panel-lavender view-section' }, [
      el('div', { class: 'panel-header' }, [
        el('div', {}, [el('div', { class: 'panel-title' }, ['\uD83E\uDD1D Study Together']), el('div', { class: 'eyebrow' }, ['sign in to create or join a room with friends'])])
      ]),
      el('div', { class: 'config-hint' }, ['StudyVerse server']),
      urlInput,
      el('div', { class: 'config-hint', style: 'margin-top:10px;' }, ['Display name (only used when creating a new account)']),
      nameInput,
      el('div', { class: 'config-hint', style: 'margin-top:10px;' }, ['Email']),
      emailInput,
      el('div', { class: 'config-hint', style: 'margin-top:10px;' }, ['Password']),
      passInput,
      el('div', { class: 'companion-chat-row', style: 'margin-top:12px;' }, [loginBtn, registerBtn]),
      statusEl
    ]);
  }

  // ---- account bar (shown when signed in) -------------------------------
  function buildAccountBar() {
    const logoutBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Log out']);
    logoutBtn.addEventListener('click', async () => {
      disconnectSocket();
      await api.logout();
      state.user = null;
      state.rooms = [];
      state.activeRoomId = null;
      renderInner();
    });
    return el('div', { class: 'settings-row', style: 'margin-bottom:12px;' }, [
      el('div', {}, [
        el('div', { class: 'settings-row-label' }, [`Signed in as ${state.user.displayName}`]),
        el('div', { class: 'settings-row-desc' }, [state.user.email])
      ]),
      el('div', { class: 'settings-row-control' }, [logoutBtn])
    ]);
  }

  // ---- rooms list --------------------------------------------------------
  function buildRoomsListPanel() {
    const nameInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Room name, e.g. "DSA Night Owls"' });
    const createBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Create room']);
    createBtn.addEventListener('click', async () => {
      if (!nameInput.value.trim()) return;
      try {
        const room = await api.createRoom(nameInput.value.trim());
        nameInput.value = '';
        await refreshRooms();
        openRoom(room.id);
      } catch (err) { setError(err); }
    });

    const codeInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Room code, e.g. SV-7K9P2' });
    const joinBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Join room']);
    joinBtn.addEventListener('click', async () => {
      if (!codeInput.value.trim()) return;
      try {
        const room = await api.joinRoom(codeInput.value.trim().toUpperCase());
        codeInput.value = '';
        await refreshRooms();
        openRoom(room.id);
      } catch (err) { setError(err); }
    });

    const roomRows = state.rooms.length
      ? state.rooms.map((room) => {
          const row = el('div', { class: 'settings-row', style: 'cursor:pointer;' }, [
            el('div', {}, [
              el('div', { class: 'settings-row-label' }, [room.name]),
              el('div', { class: 'settings-row-desc' }, [`${room.code} \u00B7 ${room.members?.length ?? '?'} member${room.members?.length === 1 ? '' : 's'}`])
            ]),
            el('div', { class: 'settings-row-control' }, ['Open \u2192'])
          ]);
          row.addEventListener('click', () => openRoom(room.id));
          return row;
        })
      : [el('div', { class: 'config-hint' }, [state.loadingRooms ? 'Loading your rooms\u2026' : 'No rooms yet \u2014 create one or join a friend\u2019s with their code.'])];

    return el('div', {}, [
      el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-header' }, [
          el('div', {}, [el('div', { class: 'panel-title' }, ['Create a room']), el('div', { class: 'eyebrow' }, ['you become the owner'])])
        ]),
        el('div', { class: 'companion-chat-row' }, [nameInput, createBtn])
      ]),
      el('div', { class: 'panel panel-mint view-section' }, [
        el('div', { class: 'panel-header' }, [
          el('div', {}, [el('div', { class: 'panel-title' }, ['Join a room']), el('div', { class: 'eyebrow' }, ['ask a friend for their room code'])])
        ]),
        el('div', { class: 'companion-chat-row' }, [codeInput, joinBtn])
      ]),
      el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [
          el('div', {}, [el('div', { class: 'panel-title' }, ['Your rooms'])])
        ]),
        ...roomRows
      ])
    ]);
  }

  // ---- room detail --------------------------------------------------------
  function buildRoomDetailPanel() {
    const room = state.activeRoom;
    if (!room) return el('div', { class: 'config-hint' }, ['Loading room\u2026']);
    const isOwner = room.ownerId === state.user.id;

    const backBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2190 All rooms']);
    backBtn.addEventListener('click', backToList);

    const memberRows = state.members.map((m) => el('div', { class: 'settings-row' }, [
      el('div', {}, [
        el('div', { class: 'settings-row-label' }, [
          el('span', { style: `display:inline-block;width:8px;height:8px;border-radius:50%;background:${PRESENCE_COLOR[m.presence] || '#ccc'};margin-right:8px;` }, []),
          m.user.displayName + (m.role === 'OWNER' ? ' \uD83D\uDC51' : '')
        ]),
        el('div', { class: 'settings-row-desc' }, [PRESENCE_LABEL[m.presence] || m.presence])
      ])
    ]));

    const goalRows = state.goals.length
      ? state.goals.map((g) => el('div', { class: 'settings-row' }, [
          el('div', {}, [el('div', { class: 'settings-row-label' }, [g.title]), el('div', { class: 'settings-row-desc' }, [`${g.targetMinutes} min target`])])
        ]))
      : [el('div', { class: 'config-hint' }, ['No goals yet.'])];
    const goalTitleInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'e.g. "20 hours DSA this week"' });
    const goalMinutesInput = el('input', { type: 'number', class: 'companion-chat-input', placeholder: 'Target minutes', style: 'max-width:120px;' });
    const addGoalBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Add goal']);
    addGoalBtn.addEventListener('click', async () => {
      const minutes = Number(goalMinutesInput.value);
      if (!goalTitleInput.value.trim() || !minutes) return;
      try {
        await api.addRoomGoal(room.id, goalTitleInput.value.trim(), minutes);
        goalTitleInput.value = ''; goalMinutesInput.value = '';
        await refreshActiveRoom();
      } catch (err) { setError(err); }
    });

    const sessionSection = buildSessionControls(room.id);

    const ownerControls = isOwner ? el('div', { class: 'companion-chat-row', style: 'margin-top:10px;' }, [
      (() => {
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Regenerate code']);
        btn.addEventListener('click', async () => {
          try { const updated = await api.regenerateRoomCode(room.id); state.activeRoom.code = updated.code; showToast('New code: ' + updated.code); renderInner(); }
          catch (err) { setError(err); }
        });
        return btn;
      })(),
      (() => {
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Delete room']);
        btn.addEventListener('click', async () => {
          try { await api.deleteRoom(room.id); backToList(); refreshRooms(); }
          catch (err) { setError(err); }
        });
        return btn;
      })()
    ]) : (() => {
      const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Leave room']);
      btn.addEventListener('click', async () => {
        try { await api.leaveRoom(room.id); backToList(); refreshRooms(); }
        catch (err) { setError(err); }
      });
      return btn;
    })();

    return el('div', {}, [
      backBtn,
      el('div', { class: 'panel panel-sky view-section', style: 'margin-top:10px;' }, [
        el('div', { class: 'panel-header' }, [
          el('div', {}, [el('div', { class: 'panel-title' }, [room.name]), el('div', { class: 'eyebrow' }, [`Code: ${room.code}`])])
        ]),
        sessionSection
      ]),
      el('div', { class: 'panel panel-mint view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Members'])]),
        ...memberRows
      ]),
      el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Room goals'])]),
        ...goalRows,
        el('div', { class: 'companion-chat-row', style: 'margin-top:10px;' }, [goalTitleInput, goalMinutesInput, addGoalBtn])
      ]),
      el('div', { class: 'view-section' }, [ownerControls])
    ]);
  }

  function buildSessionControls(roomId) {
    const session = state.activeSession;
    if (!session || session.roomId !== roomId) {
      const titleInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'What are you studying?' });
      const startBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Start session here']);
      startBtn.addEventListener('click', async () => {
        if (!titleInput.value.trim()) return;
        try {
          state.activeSession = await api.startSession(titleInput.value.trim(), roomId);
          renderInner();
        } catch (err) { setError(err); }
      });
      return el('div', { class: 'companion-chat-row' }, [titleInput, startBtn]);
    }

    const label = el('div', { class: 'config-hint' }, [`Session: "${session.title}" \u2014 ${session.status === 'ACTIVE' ? 'in progress' : 'paused'}`]);
    const pauseBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [session.status === 'ACTIVE' ? 'Pause' : 'Resume']);
    pauseBtn.addEventListener('click', async () => {
      try {
        state.activeSession = session.status === 'ACTIVE' ? await api.pauseSession(session.id) : await api.resumeSession(session.id);
        renderInner();
      } catch (err) { setError(err); }
    });
    const completeBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Complete']);
    completeBtn.addEventListener('click', async () => {
      try {
        await api.completeSession(session.id);
        state.activeSession = null;
        showToast('Session complete \uD83C\uDF89');
        renderInner();
      } catch (err) { setError(err); }
    });
    return el('div', {}, [label, el('div', { class: 'companion-chat-row', style: 'margin-top:6px;' }, [pauseBtn, completeBtn])]);
  }

  // ---- top-level render --------------------------------------------------
  function renderInner() {
    clear(container);
    if (!state.user) {
      container.appendChild(buildAuthPanel());
      return;
    }
    container.appendChild(buildAccountBar());
    if (state.error) {
      const errEl = el('div', { class: 'panel view-section', style: 'border-left:4px solid #EF4444;' }, [state.error]);
      container.appendChild(errEl);
    }
    container.appendChild(state.activeRoomId ? buildRoomDetailPanel() : buildRoomsListPanel());
  }

  renderInner();
  if (state.user) await refreshRooms();
}

// -----------------------------------------------------------------------
// Study Board — canvas UI on top of the Phase 4 backend (operations,
// snapshots, realtime sync) verified separately in studyverse-backend.
// State management (materializing operations into strokes/texts/shapes)
// goes through shared/boardReducer.js, a line-for-line mirror of the
// backend's own materialize logic — unit tested on its own since canvas
// rendering itself isn't testable outside a real browser.
// -----------------------------------------------------------------------

async function renderBoardView() {
  const container = el('div', { class: 'view-section' });
  contentRoot.appendChild(container);

  const state = {
    user: await api.getCurrentUser().catch(() => null),
    boards: [],
    activeBoardId: null,
    boardState: emptyState(),
    lastSeq: 0,
    socket: null,
    pendingOps: [],
    isLive: false,
    tool: 'pen',
    color: '#1F2937',
    drawing: null,
    remoteCursors: {},
    error: null,
    aiResult: null
  };

  let canvasEl = null;
  let ctx = null;
  let redrawRaf = null;

  function disconnectSocket() { if (state.socket) { state.socket.disconnect(); state.socket = null; } }
  trackUnsub(disconnectSocket);

  function setError(err) {
    state.error = err instanceof api.ApiError ? err.message : String(err?.message || err);
    renderInner();
  }

  async function refreshBoards() {
    try { state.boards = await api.listMyBoards(); } catch (err) { setError(err); }
    renderInner();
  }

  async function connectSocketForBoard(boardId) {
    disconnectSocket();
    const token = await api.getAccessTokenForSocket();
    const settings = await storage.getSettings();
    const socket = io(settings.backendApiUrl || 'https://studyverse-backend-d0f4.onrender.com', { auth: { token } });
    state.socket = socket;

    socket.on('connect', () => socket.emit('board:join', { boardId }));
    socket.on('board:operation', (op) => {
      if (!state.isLive) { state.pendingOps.push(op); return; }
      const seqRef = { value: state.lastSeq };
      applyIfNewer(state.boardState, op, seqRef);
      state.lastSeq = seqRef.value;
      scheduleRedraw();
    });
    socket.on('board:cursor', (data) => {
      state.remoteCursors[data.userId] = { x: data.x, y: data.y, ts: Date.now() };
      scheduleRedraw();
    });
    socket.on('connect_error', (err) => setError(new Error(`Realtime connection failed: ${err.message}`)));
  }

  // Connect the socket FIRST, buffer anything it sends, THEN load the
  // snapshot+ops state over REST, THEN replay only the buffered ops that
  // are actually newer than what REST returned — otherwise an operation
  // could land in the gap between "REST call started" and "socket
  // connected" and simply be lost from this client's view.
  async function openBoard(boardId) {
    state.activeBoardId = boardId;
    state.boardState = emptyState();
    state.lastSeq = 0;
    state.pendingOps = [];
    state.isLive = false;
    state.error = null;
    renderInner();

    await connectSocketForBoard(boardId);
    try {
      const { state: serverState, lastSeq } = await api.getBoard(boardId);
      state.boardState = serverState;
      const seqRef = { value: lastSeq };
      for (const op of state.pendingOps) applyIfNewer(state.boardState, op, seqRef);
      state.lastSeq = seqRef.value;
      state.pendingOps = [];
      state.isLive = true;
    } catch (err) {
      setError(err);
    }
    renderInner();
  }

  function backToList() {
    disconnectSocket();
    state.activeBoardId = null;
    renderInner();
  }

  function scheduleRedraw() {
    if (redrawRaf) return;
    redrawRaf = requestAnimationFrame(() => { redrawRaf = null; redraw(); });
  }

  function redraw() {
    if (!ctx || !canvasEl) return;
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);

    for (const stroke of Object.values(state.boardState.strokes)) {
      if (!stroke.points || stroke.points.length < 2) continue;
      ctx.beginPath();
      ctx.strokeStyle = stroke.color || '#1F2937';
      ctx.lineWidth = 2.5; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.moveTo(stroke.points[0][0], stroke.points[0][1]);
      for (let i = 1; i < stroke.points.length; i++) ctx.lineTo(stroke.points[i][0], stroke.points[i][1]);
      ctx.stroke();
    }
    for (const shape of Object.values(state.boardState.shapes)) {
      if (shape.kind === 'rect') {
        ctx.strokeStyle = shape.color || '#1F2937';
        ctx.lineWidth = 2;
        ctx.strokeRect(shape.x, shape.y, shape.width, shape.height);
      }
    }
    ctx.font = '14px -apple-system, system-ui, sans-serif';
    for (const text of Object.values(state.boardState.texts)) {
      ctx.fillStyle = text.color || '#1F2937';
      ctx.fillText(text.content || '', text.x, text.y);
    }
    if (state.drawing?.type === 'pen' && state.drawing.points.length > 1) {
      ctx.beginPath();
      ctx.strokeStyle = state.color; ctx.lineWidth = 2.5; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.moveTo(state.drawing.points[0][0], state.drawing.points[0][1]);
      for (let i = 1; i < state.drawing.points.length; i++) ctx.lineTo(state.drawing.points[i][0], state.drawing.points[i][1]);
      ctx.stroke();
    }
    if (state.drawing?.type === 'rect') {
      ctx.strokeStyle = state.color; ctx.lineWidth = 2;
      ctx.strokeRect(state.drawing.x, state.drawing.y, state.drawing.w, state.drawing.h);
    }
    const now = Date.now();
    for (const c of Object.values(state.remoteCursors)) {
      if (now - c.ts > 4000) continue;
      ctx.fillStyle = '#8B5CF6';
      ctx.beginPath(); ctx.arc(c.x, c.y, 4, 0, Math.PI * 2); ctx.fill();
    }
  }

  async function sendOp(type, payload) {
    const clientOpId = generateClientOpId();
    try {
      const op = await api.appendBoardOperation(state.activeBoardId, { clientOpId, type, payload });
      const seqRef = { value: state.lastSeq };
      applyIfNewer(state.boardState, op, seqRef);
      state.lastSeq = seqRef.value;
      scheduleRedraw();
    } catch (err) { setError(err); }
  }

  function canvasPoint(e) {
    const rect = canvasEl.getBoundingClientRect();
    return [Math.round(e.clientX - rect.left), Math.round(e.clientY - rect.top)];
  }

  function distToSegment(p, a, b) {
    const [px, py] = p, [ax, ay] = a, [bx, by] = b;
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function hitTestDelete(x, y) {
    for (const [id, stroke] of Object.entries(state.boardState.strokes)) {
      for (let i = 0; i < stroke.points.length - 1; i++) {
        if (distToSegment([x, y], stroke.points[i], stroke.points[i + 1]) < 8) {
          sendOp('STROKE_DELETE', { elementId: id });
          return;
        }
      }
    }
    for (const [id, shape] of Object.entries(state.boardState.shapes)) {
      if (x >= shape.x && x <= shape.x + shape.width && y >= shape.y && y <= shape.y + shape.height) {
        sendOp('SHAPE_DELETE', { elementId: id });
        return;
      }
    }
    for (const [id, text] of Object.entries(state.boardState.texts)) {
      if (x >= text.x - 4 && x <= text.x + 150 && y >= text.y - 16 && y <= text.y + 6) {
        sendOp('TEXT_DELETE', { elementId: id });
        return;
      }
    }
  }

  function openTextInput(x, y) {
    const input = el('input', {
      type: 'text', class: 'companion-chat-input', placeholder: 'Type text\u2026',
      style: `position:absolute; left:${x}px; top:${Math.max(0, y - 10)}px; width:160px; z-index:5;`
    });
    canvasEl.parentElement.appendChild(input);
    input.focus();
    let committed = false;
    function commit() {
      if (committed) return;
      committed = true;
      if (input.value.trim()) sendOp('TEXT_ADD', { elementId: generateElementId(), content: input.value.trim(), x, y, color: state.color });
      input.remove();
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { committed = true; input.remove(); } });
    input.addEventListener('blur', commit);
  }

  // Registered ONCE for the lifetime of this view, not per-render — the
  // canvas element itself is recreated every time buildBoardEditor() runs
  // (e.g. switching tools), but a window-level listener re-added on every
  // one of those rebuilds would stack up and fire multiple times per
  // actual mouseup, submitting the same stroke several times over.
  function onWindowMouseUp() {
    if (!state.drawing) return;
    if (state.drawing.type === 'pen' && state.drawing.points.length > 1) {
      sendOp('STROKE_ADD', { elementId: generateElementId(), points: state.drawing.points, color: state.color });
    } else if (state.drawing.type === 'rect' && state.drawing.w > 2 && state.drawing.h > 2) {
      sendOp('SHAPE_ADD', { elementId: generateElementId(), kind: 'rect', x: state.drawing.x, y: state.drawing.y, width: state.drawing.w, height: state.drawing.h, color: state.color });
    }
    state.drawing = null;
    scheduleRedraw();
  }
  window.addEventListener('mouseup', onWindowMouseUp);
  trackUnsub(() => window.removeEventListener('mouseup', onWindowMouseUp));

  function setupCanvasEvents() {
    let lastCursorEmit = 0;
    canvasEl.addEventListener('mousedown', (e) => {
      const [x, y] = canvasPoint(e);
      if (state.tool === 'pen') state.drawing = { type: 'pen', points: [[x, y]] };
      else if (state.tool === 'rect') state.drawing = { type: 'rect', x, y, w: 0, h: 0, startX: x, startY: y };
      else if (state.tool === 'eraser') hitTestDelete(x, y);
      else if (state.tool === 'text') openTextInput(x, y);
    });
    canvasEl.addEventListener('mousemove', (e) => {
      const [x, y] = canvasPoint(e);
      const now = Date.now();
      if (state.socket && now - lastCursorEmit > 60) { state.socket.emit('board:cursor', { x, y }); lastCursorEmit = now; }
      if (!state.drawing) return;
      if (state.drawing.type === 'pen') { state.drawing.points.push([x, y]); scheduleRedraw(); }
      else if (state.drawing.type === 'rect') {
        state.drawing.x = Math.min(state.drawing.startX, x);
        state.drawing.y = Math.min(state.drawing.startY, y);
        state.drawing.w = Math.abs(x - state.drawing.startX);
        state.drawing.h = Math.abs(y - state.drawing.startY);
        scheduleRedraw();
      }
    });
  }

  function formatAIResult(result) {
    if (typeof result === 'string') return result;
    if (Array.isArray(result)) {
      return result.map((item, i) => {
        if (item.question) return `${i + 1}. ${item.question}\n   ${(item.options || []).join(' / ')}\n   Answer: ${item.options?.[item.answerIndex]}`;
        if (item.front) return `${i + 1}. ${item.front} \u2192 ${item.back}`;
        return JSON.stringify(item);
      }).join('\n\n');
    }
    return JSON.stringify(result);
  }

  function buildAIPanel() {
    const textarea = el('textarea', { class: 'companion-chat-input', rows: '4', placeholder: 'Paste or type notes to run an AI action on\u2026', style: 'width:100%; resize:vertical;' });
    const resultBox = el('div', { class: 'config-hint', style: 'margin-top:8px; white-space:pre-wrap;' }, [state.aiResult ? formatAIResult(state.aiResult) : '']);

    function makeActionBtn(label, action) {
      const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [label]);
      btn.addEventListener('click', async () => {
        if (!textarea.value.trim()) return;
        btn.disabled = true;
        try {
          const result = await api.runBoardAI(state.activeBoardId, action, textarea.value.trim());
          state.aiResult = result;
          resultBox.textContent = formatAIResult(result);
        } catch (err) { setError(err); }
        btn.disabled = false;
      });
      return btn;
    }

    const addToBoardBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Add result to board']);
    addToBoardBtn.addEventListener('click', () => {
      if (!state.aiResult) return;
      const text = formatAIResult(state.aiResult).slice(0, 500);
      sendOp('TEXT_ADD', { elementId: generateElementId(), content: text, x: 20 + Math.round(Math.random() * 40), y: 40 + Math.round(Math.random() * 40), color: '#4C1D95' });
    });

    return el('div', { class: 'panel panel-lavender view-section' }, [
      el('div', { class: 'panel-header' }, [
        el('div', {}, [el('div', { class: 'panel-title' }, ['\u2728 AI actions']), el('div', { class: 'eyebrow' }, ['local, rule-based \u2014 see backend README'])])
      ]),
      textarea,
      el('div', { class: 'companion-chat-row', style: 'margin-top:8px; flex-wrap:wrap;' }, [
        makeActionBtn('Explain', 'explain'),
        makeActionBtn('Summarize', 'summarize'),
        makeActionBtn('Notes', 'notes'),
        makeActionBtn('Quiz', 'quiz'),
        makeActionBtn('Flashcards', 'flashcards')
      ]),
      resultBox,
      state.aiResult ? addToBoardBtn : null
    ].filter(Boolean));
  }

  function buildBoardsListPanel() {
    const titleInput = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'Board title, e.g. "Binary Trees Notes"' });
    const createBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Create board']);
    createBtn.addEventListener('click', async () => {
      if (!titleInput.value.trim()) return;
      try {
        const b = await api.createBoard(titleInput.value.trim());
        titleInput.value = '';
        await refreshBoards();
        openBoard(b.id);
      } catch (err) { setError(err); }
    });

    const rows = state.boards.length
      ? state.boards.map((b) => {
          const row = el('div', { class: 'settings-row', style: 'cursor:pointer;' }, [
            el('div', {}, [el('div', { class: 'settings-row-label' }, [b.title]), el('div', { class: 'settings-row-desc' }, [b.roomId ? 'Shared in a room' : 'Personal board'])]),
            el('div', { class: 'settings-row-control' }, ['Open \u2192'])
          ]);
          row.addEventListener('click', () => openBoard(b.id));
          return row;
        })
      : [el('div', { class: 'config-hint' }, ['No boards yet \u2014 create one above.'])];

    return el('div', {}, [
      el('div', { class: 'panel panel-sky view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Create a board'])]),
        el('div', { class: 'companion-chat-row' }, [titleInput, createBtn])
      ]),
      el('div', { class: 'panel panel-mint view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Your boards'])]),
        ...rows
      ])
    ]);
  }

  function buildBoardEditor() {
    const backBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2190 All boards']);
    backBtn.addEventListener('click', backToList);

    const TOOLS = [['pen', '\u270F\uFE0F Pen'], ['rect', '\u2B1C Rect'], ['text', 'T Text'], ['eraser', '\u{1F9F9} Eraser']];
    const toolRow = el('div', { class: 'companion-chat-row' }, TOOLS.map(([id, label]) => {
      const btn = el('button', { type: 'button', class: `btn btn-ghost btn-sm${state.tool === id ? ' is-active' : ''}` }, [label]);
      btn.addEventListener('click', () => { state.tool = id; renderInner(); });
      return btn;
    }));
    const COLORS = ['#1F2937', '#EF4444', '#3B82F6', '#22C55E', '#F59E0B'];
    const colorRow = el('div', { class: 'companion-chat-row' }, COLORS.map((c) => {
      const btn = el('button', { type: 'button', style: `width:22px;height:22px;border-radius:50%;background:${c};border:2px solid ${c === state.color ? '#000' : 'transparent'};cursor:pointer;padding:0;` }, []);
      btn.addEventListener('click', () => { state.color = c; renderInner(); });
      return btn;
    }));

    const canvasWrap = el('div', { style: 'position:relative; margin-top:10px;' }, []);
    canvasEl = el('canvas', { width: '760', height: '420', style: 'border:1px solid var(--panel-border); border-radius:var(--radius-md); background:#fff; cursor:crosshair; max-width:100%;' });
    canvasWrap.appendChild(canvasEl);
    ctx = canvasEl.getContext('2d');
    setupCanvasEvents();

    return el('div', {}, [
      backBtn,
      el('div', { class: 'panel panel-sky view-section', style: 'margin-top:10px;' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, [state.boards.find((b) => b.id === state.activeBoardId)?.title || 'Board'])]),
        toolRow,
        colorRow,
        canvasWrap,
        !state.isLive ? el('div', { class: 'config-hint' }, ['Loading board\u2026']) : null
      ].filter(Boolean)),
      buildAIPanel()
    ]);
  }

  function renderInner() {
    clear(container);
    if (!state.user) {
      container.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
        el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDD8D\uFE0F Study Board'])]),
        el('div', { class: 'config-hint' }, ['Sign in from Study Together to use boards.'])
      ]));
      return;
    }
    if (state.error) container.appendChild(el('div', { class: 'panel view-section', style: 'border-left:4px solid #EF4444;' }, [state.error]));
    container.appendChild(state.activeBoardId ? buildBoardEditor() : buildBoardsListPanel());
    if (state.activeBoardId) scheduleRedraw();
  }

  renderInner();
  if (state.user) await refreshBoards();
}

window.addEventListener('hashchange', renderRoute);


navButtons.forEach((btn) => btn.addEventListener('click', () => navigate(btn.dataset.view)));
initRipple(document);
initCursorRing();

// Keyboard shortcuts: 1-9 jump to the first nine sidebar sections (in the
// order they appear in the nav), ignored while typing or a modal is open.
document.addEventListener('keydown', (e) => {
  if (!/^[1-9]$/.test(e.key)) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || document.querySelector('.modal-backdrop')) return;
  const idx = Number(e.key) - 1;
  const target = navButtons[idx];
  if (target) navigate(target.dataset.view);
});

(function bootstrapRoute() {
  if (!location.hash) {
    // Support being opened with a plain query string (from the popup's
    // "View Full Report" / "Dashboard" buttons) by translating it into our
    // hash-based route once, without leaving an extra history entry.
    const qp = new URLSearchParams(location.search);
    const view = qp.get('view') || 'live';
    const missionId = qp.get('missionId');
    const qs = missionId ? `?missionId=${encodeURIComponent(missionId)}` : '';
    history.replaceState(null, '', `${location.pathname}#/${view}${qs}`);
  }
  renderRoute();
})();

// -----------------------------------------------------------------------
// First-run onboarding (spec sections 96-97) — a short wizard shown once.
// Deliberately reuses existing systems rather than inventing parallel
// ones: the real Goals planner (createGoal/storage.getGoals), the real
// companion-character list, and the real mission-launch form already on
// the #/live view — onboarding's job is to point at those, not duplicate
// them.
// -----------------------------------------------------------------------
(async function maybeShowOnboarding() {
  const settings = await storage.getSettings();
  if (settings.hasCompletedOnboarding) return;

  const FOCUS_AREAS = ['DSA', 'Development', 'College', 'Exams', 'Other'];
  let step = 0;
  let chosenFocusArea = null;
  let chosenCharacter = settings.companionCharacter || 'cat';

  const overlay = el('div', {
    style: 'position:fixed; inset:0; z-index:999999; background:rgba(15,15,20,0.72); display:flex; align-items:center; justify-content:center; padding:20px;'
  }, []);
  const card = el('div', { class: 'panel panel-lavender', style: 'max-width:440px; width:100%; max-height:90vh; overflow-y:auto;' }, []);
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  async function finish(skip) {
    const fresh = await storage.getSettings();
    fresh.hasCompletedOnboarding = true;
    if (!skip) {
      fresh.focusArea = chosenFocusArea;
      fresh.companionCharacter = chosenCharacter;
    }
    await storage.setSettings(fresh);
    overlay.remove();
    renderRoute();
  }

  function buildSkipAndNext(nextStep) {
    const row = el('div', { class: 'companion-chat-row', style: 'margin-top:16px; justify-content:space-between;' }, []);
    const skipBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Skip onboarding']);
    skipBtn.addEventListener('click', () => finish(true));
    const nextBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Next \u2192']);
    nextBtn.addEventListener('click', () => { step = nextStep; renderStep(); });
    row.appendChild(skipBtn);
    row.appendChild(nextBtn);
    return row;
  }

  function renderStep() {
    clear(card);
    if (step === 0) {
      card.appendChild(el('div', { class: 'panel-title' }, ['Welcome to StudyVerse \uD83D\uDC4B']));
      card.appendChild(el('div', { class: 'eyebrow', style: 'margin-bottom:14px;' }, ['What do you want to focus on?']));
      card.appendChild(el('div', { class: 'companion-chat-row', style: 'flex-wrap:wrap;' }, FOCUS_AREAS.map((area) => {
        const btn = el('button', { type: 'button', class: `btn btn-ghost btn-sm${chosenFocusArea === area ? ' is-active' : ''}` }, [area]);
        btn.addEventListener('click', () => { chosenFocusArea = area; renderStep(); });
        return btn;
      })));
      card.appendChild(buildSkipAndNext(1));
    } else if (step === 1) {
      card.appendChild(el('div', { class: 'panel-title' }, ['Choose your companion']));
      card.appendChild(el('div', { class: 'eyebrow', style: 'margin-bottom:14px;' }, ['You can change this anytime in Settings']));
      card.appendChild(el('div', { class: 'theme-preset-grid' }, COMPANION_CHARACTERS.map((c) => {
        const cardEl = el('div', { class: `theme-preset-card${c.id === chosenCharacter ? ' is-active' : ''}`, title: c.label }, [
          el('div', { class: 'companion-emoji', style: 'font-size:28px; animation:none; margin-bottom:6px;' }, [c.emoji]),
          el('div', { class: 'theme-preset-label' }, [c.label])
        ]);
        cardEl.addEventListener('click', () => { chosenCharacter = c.id; renderStep(); });
        return cardEl;
      })));
      card.appendChild(buildSkipAndNext(2));
    } else if (step === 2) {
      card.appendChild(el('div', { class: 'panel-title' }, ['Set your first study goal']));
      card.appendChild(el('div', { class: 'eyebrow', style: 'margin-bottom:14px;' }, ['Optional \u2014 you can always add more from the Goals tab']));
      const input = el('input', { type: 'text', class: 'companion-chat-input', placeholder: 'e.g. "Finish 2 DSA problems"' });
      card.appendChild(input);
      const row = el('div', { class: 'companion-chat-row', style: 'margin-top:16px; justify-content:space-between;' }, []);
      const skipBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Skip this step']);
      skipBtn.addEventListener('click', () => { step = 3; renderStep(); });
      const saveBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Save & continue \u2192']);
      saveBtn.addEventListener('click', async () => {
        if (input.value.trim()) {
          const goals = await storage.getGoals();
          goals.push(createGoal(input.value.trim(), goalDayKey(Date.now())));
          await storage.setGoals(goals);
        }
        step = 3;
        renderStep();
      });
      row.appendChild(skipBtn);
      row.appendChild(saveBtn);
      card.appendChild(row);
    } else {
      card.appendChild(el('div', { class: 'panel-title' }, ['You\u2019re all set \uD83C\uDF89']));
      card.appendChild(el('div', { class: 'eyebrow', style: 'margin-bottom:14px;' }, ['Start your first focus session whenever you\u2019re ready.']));
      const startBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Start my first session']);
      startBtn.addEventListener('click', async () => { await finish(false); navigate('live'); });
      const laterBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['I\u2019ll start later']);
      laterBtn.addEventListener('click', () => finish(false));
      card.appendChild(el('div', { class: 'companion-chat-row' }, [startBtn, laterBtn]));
    }
  }

  renderStep();
})();

// ---------------------------------------------------------------------------
// Sidebar status — always live, independent of whichever view is open
// ---------------------------------------------------------------------------

async function refreshSidebarStatus() {
  const mission = await storage.getCurrentMission();
  if (!mission || mission.status !== MISSION_STATUS.ACTIVE) {
    setChildren(sidebarStatusEl, [el('div', { class: 'sidebar-status-empty' }, ['No active mission'])]);
    return;
  }
  const snap = computeLiveSnapshot(mission, Date.now());
  setChildren(sidebarStatusEl, [
    el('div', { class: 'sidebar-status-name' }, [mission.name]),
    el('div', { class: 'sidebar-status-row' }, ['Focus', el('span', { class: 'mono' }, [snap.focusPct === null ? '\u2014' : `${Math.round(snap.focusPct)}%`])]),
    el('div', { class: 'sidebar-status-row' }, ['Elapsed', el('span', { class: 'mono' }, [formatDuration(snap.elapsedMs, { short: true })])])
  ]);
}
missionService.subscribeCurrentMission(refreshSidebarStatus);
refreshSidebarStatus();
setInterval(refreshSidebarStatus, 5000);

// ---------------------------------------------------------------------------
// Sidebar Study Companion — a small emoji character that reacts to real
// mission state (see shared/companion.js). Click it to cycle through
// characters; a proper picker lives in Settings too.
// ---------------------------------------------------------------------------

const sidebarCompanionEl = document.getElementById('sidebar-companion');

async function refreshSidebarCompanion() {
  const [settings, mission] = await Promise.all([storage.getSettings(), storage.getCurrentMission()]);
  if (settings.companionEnabled === false) {
    setChildren(sidebarCompanionEl, []);
    sidebarCompanionEl.style.display = 'none';
    return;
  }
  sidebarCompanionEl.style.display = '';
  const characterId = settings.companionCharacter || 'cat';
  const mood = getCompanionMood(mission);
  const widget = buildCompanionWidget(characterId, mood, { showLabel: true });
  widget.classList.add('sidebar-companion-widget', `companion-size-${settings.companionSize || 'md'}`);
  widget.title = 'Click to change your companion';
  widget.addEventListener('click', async () => {
    const fresh = await storage.getSettings();
    const idx = COMPANION_CHARACTERS.findIndex((c) => c.id === (fresh.companionCharacter || 'cat'));
    const next = COMPANION_CHARACTERS[(idx + 1) % COMPANION_CHARACTERS.length];
    fresh.companionCharacter = next.id;
    await storage.setSettings(fresh);
    showToast(`Companion: ${next.label} ${next.emoji}`);
    refreshSidebarCompanion();
  });
  setChildren(sidebarCompanionEl, [widget]);
}
missionService.subscribeCurrentMission(refreshSidebarCompanion);
refreshSidebarCompanion();
setInterval(refreshSidebarCompanion, 5000);

// ---------------------------------------------------------------------------
// Sidebar Mini Timer toggle — same floating on-page timer as the popup's
// toggle, surfaced here too so it's discoverable no matter which of the two
// UIs someone actually lives in day to day.
// ---------------------------------------------------------------------------

const sidebarMiniTimerEl = document.getElementById('sidebar-mini-timer');

async function renderSidebarMiniTimerToggle() {
  const settings = await storage.getSettings();
  const enabled = settings.floatingTimerEnabled !== false;
  const btn = el('button', {
    type: 'button',
    class: `sidebar-mini-timer-btn${enabled ? ' is-active' : ''}`,
    title: 'Show a small draggable timer on any webpage while a mission runs'
  }, [
    el('span', { class: 'sidebar-mini-timer-icon' }, ['\uD83D\uDCCC']),
    el('span', {}, [enabled ? 'Mini Timer: On' : 'Mini Timer: Off'])
  ]);
  btn.addEventListener('click', async () => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerEnabled = fresh.floatingTimerEnabled === false; // flip (undefined counts as enabled)
    await storage.setSettings(fresh);
    showToast(fresh.floatingTimerEnabled ? 'Mini timer will show on web pages' : 'Mini timer turned off');
    renderSidebarMiniTimerToggle();
  });
  setChildren(sidebarMiniTimerEl, [btn]);
}
renderSidebarMiniTimerToggle();

// ---------------------------------------------------------------------------
// Cursor ring — a small orange ring that trails the real pointer around the
// dashboard with a bit of lag, purely cosmetic. Fixed-position, pointer-events
// disabled so it never intercepts clicks, and it fades out when the pointer
// leaves the window or the tab loses focus.
// ---------------------------------------------------------------------------

function initCursorRing() {
  // Touch/coarse-pointer devices have no hovering mouse cursor to hide or track — skip entirely.
  if (window.matchMedia('(hover: none), (pointer: coarse)').matches) return;

  document.body.classList.add('cursor-ring-active');

  const ring = el('div', { class: 'cursor-ring', id: 'cursor-ring' }, [
    el('div', { class: 'cursor-ring-dot' })
  ]);
  document.body.appendChild(ring);

  // Real pointer position (target) vs. the ring's current (lagging) position.
  let targetX = window.innerWidth / 2;
  let targetY = window.innerHeight / 2;
  let ringX = targetX;
  let ringY = targetY;
  let visible = false;

  // Trail: a small fading dot is dropped every so often while the ring is
  // actually moving, so fast motion leaves a brief comet-like streak behind it.
  let lastTrailX = ringX;
  let lastTrailY = ringY;
  let lastTrailTime = 0;
  const TRAIL_MIN_DISTANCE = 10; // px moved before another dot is allowed
  const TRAIL_MIN_INTERVAL = 45; // ms between dots, so it doesn't flood the DOM

  function spawnTrailDot(x, y) {
    const dot = el('div', { class: 'cursor-trail-dot' });
    dot.style.left = `${x}px`;
    dot.style.top = `${y}px`;
    document.body.appendChild(dot);
    // Double rAF so the browser paints the dot at full opacity/size first, then
    // transitions it out — a single rAF can get coalesced with the initial paint.
    requestAnimationFrame(() => requestAnimationFrame(() => dot.classList.add('is-fading')));
    setTimeout(() => dot.remove(), 500);
  }

  document.addEventListener('mousemove', (e) => {
    targetX = e.clientX;
    targetY = e.clientY;
    if (!visible) {
      // Snap instantly on first movement / re-entry so it doesn't glide in from the last spot.
      ringX = targetX;
      ringY = targetY;
      lastTrailX = ringX;
      lastTrailY = ringY;
      visible = true;
      ring.classList.add('is-visible');
    }
  });
  document.addEventListener('mouseleave', () => {
    visible = false;
    ring.classList.remove('is-visible');
  });
  document.addEventListener('mousedown', () => ring.classList.add('is-pressed'));
  document.addEventListener('mouseup', () => ring.classList.remove('is-pressed'));

  function frame(now) {
    // Simple lerp toward the real cursor for a smooth "trailing" feel.
    ringX += (targetX - ringX) * 0.07;
    ringY += (targetY - ringY) * 0.07;
    ring.style.transform = `translate(${ringX}px, ${ringY}px) translate(-50%, -50%)`;

    if (visible) {
      const moved = Math.hypot(ringX - lastTrailX, ringY - lastTrailY);
      if (moved > TRAIL_MIN_DISTANCE && now - lastTrailTime > TRAIL_MIN_INTERVAL) {
        spawnTrailDot(ringX, ringY);
        lastTrailX = ringX;
        lastTrailY = ringY;
        lastTrailTime = now;
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------
// Toast (for the Classification view's instant-save feedback)
// ---------------------------------------------------------------------------

let toastTimer = null;
function showToast(message) {
  let toastEl = document.getElementById('save-toast');
  if (!toastEl) {
    toastEl = el('div', { class: 'save-toast', id: 'save-toast' }, ['']);
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = message;
  toastEl.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 1600);
}

// ---------------------------------------------------------------------------
// View: Home / Live
// ---------------------------------------------------------------------------

async function renderLiveView() {
  trackUnsub(missionService.subscribeCurrentMission(() => { if (!suppressAutoRoute) renderRoute(); }));

  const mission = await storage.getCurrentMission();
  const history = await storage.getHistory();
  const recent = [...history].reverse().slice(0, 5);

  const isActive = mission && mission.status === MISSION_STATUS.ACTIVE;

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Home']),
      el('div', { class: 'view-subtitle' }, [isActive ? 'Mission in progress \u2014 stay locked in.' : 'No mission running. Launch one below to start tracking.'])
    ])
  ]));

  const settings = await storage.getSettings();
  if (settings.dailyFocusGoalMinutes) {
    contentRoot.appendChild(buildTodayGoalCard(history, isActive ? mission : null, settings.dailyFocusGoalMinutes));
  }

  const timetable = await storage.getTimetable();
  contentRoot.appendChild(buildExamCountdownCard(timetable));

  const checklist = computeTodayChecklist(timetable);
  if (checklist.total > 0) {
    contentRoot.appendChild(buildDailyChecklistCard(timetable, checklist));
  }

  if (isActive) {
    contentRoot.appendChild(await buildPomodoroPanel(mission.id));
    contentRoot.appendChild(buildLiveMissionPanel(mission));
  } else {
    const formPanel = el('div', { class: 'panel panel-sky view-section' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Launch a Mission'])])
    ]);
    formPanel.appendChild(createMissionForm({ onStarted: () => renderRoute() }));
    contentRoot.appendChild(formPanel);
  }

  const recentSection = el('div', { class: 'view-section' }, [el('div', { class: 'view-section-title' }, ['Recent Missions'])]);
  if (!recent.length) {
    recentSection.appendChild(el('div', { class: 'empty-note' }, ['No completed missions yet \u2014 your first one will show up here.']));
  } else {
    recentSection.appendChild(el('div', { class: 'recent-list stagger-in' }, recent.map(buildRecentRow)));
  }
  contentRoot.appendChild(recentSection);
  contentRoot.appendChild(await buildTimetableManagerPanel(timetable));
}

function buildTodayGoalCard(history, liveMission, goalMinutes) {
  const status = computeTodayFocus(history, liveMission, goalMinutes);
  const pct = Math.round(status.progressPct);
  const doneLabel = formatDuration(status.focusedMs, { short: true });
  const pctEl = el('div', { class: 'today-goal-pct mono' }, [status.goalMet ? '\uD83C\uDFAF' : '0%']);
  const barFill = el('div', { class: 'today-goal-bar-fill', style: 'width:0%' });

  const card = el('div', { class: `panel panel-mint view-section today-goal-card${status.goalMet ? ' is-met' : ''}` }, [
    el('div', { class: 'today-goal-top' }, [
      el('div', {}, [
        el('div', { class: 'panel-title' }, ['\uD83C\uDFAF Today\u2019s Focus Goal']),
        el('div', { class: 'today-goal-sub' }, [
          status.goalMet
            ? `Goal met \u2014 ${doneLabel} focused today.`
            : `${doneLabel} of ${goalMinutes}m focused so far today.`
        ])
      ]),
      pctEl
    ]),
    el('div', { class: 'today-goal-bar-track' }, [barFill])
  ]);

  requestAnimationFrame(() => {
    barFill.style.width = `${pct}%`;
    if (status.goalMet) pctEl.textContent = '\u2705';
    else animateNumber(pctEl, pct, { duration: 700, formatter: (v) => `${Math.round(v)}%` });
  });

  return card;
}

/* ---------------------------------------------------------------- */
/* Exam / Goal Countdown                                              */
/* ---------------------------------------------------------------- */

function buildExamCountdownCard(timetable) {
  const countdown = computeCountdown(timetable.examDate);

  async function saveDate(iso) {
    timetable.examDate = iso || null;
    await storage.setTimetable(timetable);
    renderRoute();
  }

  if (!countdown) {
    const input = el('input', { type: 'date' });
    const setBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Set countdown']);
    setBtn.addEventListener('click', () => { if (input.value) saveDate(input.value); });
    return el('div', { class: 'panel panel-lavender view-section' }, [
      el('div', { class: 'panel-title' }, ['\u23F3 Exam / Goal Countdown']),
      el('div', { class: 'today-goal-sub', style: 'margin:8px 0 12px;' }, ['No date set \u2014 add one to see a live countdown here.']),
      el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [input, setBtn])
    ]);
  }

  const box = (n, label) => el('div', { class: 'cd-box' }, [
    el('div', { class: 'cd-n mono' }, [String(n)]),
    el('div', { class: 'cd-l' }, [label])
  ]);

  const changeInput = el('input', { type: 'date', value: timetable.examDate, style: 'display:none;' });
  const changeBtn = el('button', { type: 'button', class: 'btn-ripple-anchor btn btn-ghost btn-sm' }, ['Change date']);
  changeBtn.addEventListener('click', () => {
    changeInput.style.display = changeInput.style.display === 'none' ? 'inline-block' : 'none';
  });
  changeInput.addEventListener('change', () => { if (changeInput.value) saveDate(changeInput.value); });

  return el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', { class: 'panel-title' }, ['\u23F3 Exam / Goal Countdown']),
      el('div', { style: 'display:flex;align-items:center;gap:8px;' }, [changeBtn, changeInput])
    ]),
    countdown.expired
      ? el('div', { class: 'today-goal-sub' }, ['\uD83C\uDF89 The date has passed \u2014 set a new one whenever you\u2019re ready.'])
      : el('div', { class: 'cd-row', style: 'display:flex;gap:12px;' }, [
        box(countdown.days, 'Days'), box(countdown.hours, 'Hours'), box(countdown.minutes, 'Minutes')
      ])
  ]);
}

/* ---------------------------------------------------------------- */
/* Daily Study-Block Checklist                                        */
/* ---------------------------------------------------------------- */

function buildDailyChecklistCard(timetable, checklist) {
  const pct = checklist.total ? Math.round((checklist.doneCount / checklist.total) * 100) : 0;

  async function toggle(idx) {
    toggleChecklistItem(timetable, idx);
    await storage.setTimetable(timetable);
    renderRoute();
  }

  const items = checklist.items.map((item) => {
    const subj = timetable.subjects[item.subjectKey];
    const row = el('div', { class: `checklist-row${item.done ? ' is-done' : ''}` }, [
      el('div', { class: 'checklist-check' }, [item.done ? '\u2713' : '']),
      el('div', { class: 'checklist-dot', style: `background:${subj.color}` }),
      el('div', { class: 'checklist-info' }, [
        el('div', { class: 'checklist-activity' }, [item.activity]),
        el('div', { class: 'checklist-time mono' }, [item.time])
      ])
    ]);
    row.addEventListener('click', () => toggle(item.idx));
    return row;
  });

  return el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', { class: 'panel-title' }, ['\uD83D\uDCDA Today\u2019s Study Blocks']),
      el('div', { class: 'eyebrow' }, [`${checklist.doneCount} / ${checklist.total} done`])
    ]),
    el('div', { class: 'today-goal-bar-track', style: 'margin-bottom:12px;' }, [
      el('div', { class: 'today-goal-bar-fill', style: `width:${pct}%` })
    ]),
    el('div', { class: 'checklist-list stagger-in' }, items)
  ]);
}

/* ---------------------------------------------------------------- */
/* Pomodoro Timer (inside a mission)                                  */
/* ---------------------------------------------------------------- */

function formatMMSS(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60).toString().padStart(2, '0');
  const s = (totalSec % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

async function buildPomodoroPanel(missionId) {
  let pomodoro = await storage.getPomodoro();
  if (pomodoro.missionId && pomodoro.missionId !== missionId) {
    pomodoro = structuredClone(DEFAULT_POMODORO);
  }

  const display = el('div', { class: 'pomodoro-display mono' }, [
    pomodoro.running && pomodoro.endsAt ? formatMMSS(pomodoro.endsAt - Date.now())
      : pomodoro.pausedRemainingMs != null ? formatMMSS(pomodoro.pausedRemainingMs)
      : `${String(pomodoro.presetMinutes).padStart(2, '0')}:00`
  ]);

  const presetsRow = el('div', { class: 'pomodoro-presets' }, POMODORO_PRESETS.map((min) => {
    const chip = el('div', { class: `pomodoro-preset${pomodoro.presetMinutes === min && !pomodoro.running ? ' is-active' : ''}` }, [`${min} min`]);
    chip.addEventListener('click', async () => {
      if (pomodoro.running) return;
      pomodoro.presetMinutes = min;
      pomodoro.pausedRemainingMs = null;
      await storage.setPomodoro(pomodoro);
      renderRoute();
    });
    return chip;
  }));

  const startBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, [pomodoro.running ? '\u23F8 Pause' : (pomodoro.pausedRemainingMs != null ? '\u25B6 Resume' : '\u25B6 Start')]);
  const resetBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Reset']);

  startBtn.addEventListener('click', async () => {
    const fresh = await storage.getPomodoro();
    if (fresh.running) {
      fresh.pausedRemainingMs = Math.max(0, fresh.endsAt - Date.now());
      fresh.running = false;
      fresh.endsAt = null;
    } else {
      const remainingMs = fresh.pausedRemainingMs != null ? fresh.pausedRemainingMs : fresh.presetMinutes * 60000;
      fresh.running = true;
      fresh.endsAt = Date.now() + remainingMs;
      fresh.pausedRemainingMs = null;
      fresh.missionId = missionId;
    }
    await storage.setPomodoro(fresh);
    renderRoute();
  });

  resetBtn.addEventListener('click', async () => {
    const fresh = await storage.getPomodoro();
    fresh.running = false;
    fresh.endsAt = null;
    fresh.pausedRemainingMs = null;
    await storage.setPomodoro(fresh);
    renderRoute();
  });

  const panel = el('div', { class: 'panel panel-cyan view-section pomodoro-panel' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\u23F1\uFE0F Pomodoro Timer'])]),
    presetsRow,
    display,
    el('div', { style: 'display:flex;gap:8px;' }, [startBtn, resetBtn])
  ]);

  if (pomodoro.running && pomodoro.endsAt) {
    const tickId = setInterval(() => {
      const remaining = pomodoro.endsAt - Date.now();
      if (remaining <= 0) {
        clearInterval(tickId);
        display.textContent = '00:00';
        showToast('\u23F0 Pomodoro session complete! Take a short break.');
        storage.setPomodoro({ ...pomodoro, running: false, endsAt: null }).then(() => renderRoute());
        return;
      }
      display.textContent = formatMMSS(remaining);
    }, 1000);
    trackUnsub(() => clearInterval(tickId));
  }

  return panel;
}

/* ---------------------------------------------------------------- */
/* Weekly Timetable manager (add/remove subjects + schedule blocks)  */
/* ---------------------------------------------------------------- */

let timetableManageDay = getTodayDayName();

async function buildTimetableManagerPanel(timetable) {
  const subjectKeys = Object.keys(timetable.subjects);

  async function persist() {
    await storage.setTimetable(timetable);
    renderRoute();
  }

  const subjectList = el('div', { class: 'manage-list' },
    subjectKeys.length
      ? subjectKeys.map((key) => {
        const s = timetable.subjects[key];
        const removeBtn = el('div', { class: 'manage-item-remove' }, ['\u2715']);
        removeBtn.addEventListener('click', async () => {
          delete timetable.subjects[key];
          await persist();
        });
        return el('div', { class: 'manage-item' }, [
          el('div', { class: 'manage-item-dot', style: `background:${s.color}` }),
          el('div', {}, [
            el('div', { class: 'manage-item-label' }, [s.name]),
            el('div', { class: 'manage-item-sub' }, [`${s.credits}${s.hard ? ' \u00b7 HARD' : ''} \u00b7 ${s.cycles.join(' ')}`])
          ]),
          el('div', { style: 'flex:1;' }),
          removeBtn
        ]);
      })
      : [el('div', { class: 'empty-note' }, ['No subjects yet \u2014 add one below.'])]
  );

  const nameInput = el('input', { type: 'text', placeholder: 'Subject name', maxlength: '40' });
  const creditsInput = el('input', { type: 'text', placeholder: 'e.g. 3 Credits', maxlength: '24' });
  const colorInput = el('input', { type: 'color', value: '#4F7CFF' });
  const hardCheck = el('input', { type: 'checkbox' });
  const dayChips = DAY_ORDER.map((d) => {
    const chip = el('div', { class: 'day-chk' }, [DAY_SHORT[d]]);
    chip.dataset.day = DAY_SHORT[d];
    chip.addEventListener('click', () => chip.classList.toggle('is-active'));
    return chip;
  });
  const addSubjBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['+ Add Subject']);
  addSubjBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!name) { showToast('Give the subject a name first'); return; }
    const key = slugify(name, new Set(subjectKeys));
    const color = colorInput.value || '#4F7CFF';
    const cycles = dayChips.filter((c) => c.classList.contains('is-active')).map((c) => c.dataset.day);
    timetable.subjects[key] = { name, credits: creditsInput.value.trim() || '\u2014 Credits', hard: hardCheck.checked, color, cycles };
    await persist();
  });

  const subjectsPanel = el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDCD8 Subjects'])]),
    subjectList,
    el('div', { class: 'add-form' }, [
      el('div', { class: 'add-form-grid', style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;' }, [nameInput, creditsInput]),
      el('div', { class: 'add-form-grid', style: 'display:grid;grid-template-columns:auto 1fr;gap:8px;align-items:center;margin-top:8px;' }, [
        colorInput,
        el('label', { class: 'chk-label', style: 'display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);' }, [hardCheck, ' Hard subject'])
      ]),
      el('div', { class: 'day-check-row', style: 'display:flex;gap:6px;flex-wrap:wrap;margin:10px 0;' }, dayChips),
      addSubjBtn
    ])
  ]);

  const dayTabs = el('div', { class: 'day-check-row', style: 'display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;' },
    DAY_ORDER.map((d) => {
      const tab = el('div', { class: `day-chk${d === timetableManageDay ? ' is-active' : ''}` }, [DAY_SHORT[d]]);
      tab.addEventListener('click', () => { timetableManageDay = d; renderRoute(); });
      return tab;
    }));

  const rows = timetable.schedule[timetableManageDay] || [];
  const scheduleList = el('div', { class: 'manage-list' },
    rows.length
      ? rows.map(([time, act, note, type], idx) => {
        const subj = timetable.subjects[type];
        const removeBtn = el('div', { class: 'manage-item-remove' }, ['\u2715']);
        removeBtn.addEventListener('click', async () => {
          timetable.schedule[timetableManageDay].splice(idx, 1);
          await persist();
        });
        return el('div', { class: 'manage-item' }, [
          el('div', { class: 'manage-item-dot', style: `background:${subj ? subj.color : 'var(--text-dim)'}` }),
          el('div', { style: 'min-width:0;' }, [
            el('div', { class: 'manage-item-label' }, [act]),
            el('div', { class: 'manage-item-sub' }, [time])
          ]),
          el('div', { style: 'flex:1;' }),
          removeBtn
        ]);
      })
      : [el('div', { class: 'empty-note' }, ['No blocks for this day yet.'])]
  );

  const timeInput = el('input', { type: 'text', placeholder: 'Time (e.g. 7:15 \u2013 8:15 PM)', maxlength: '40' });
  const typeSelect = el('select', {}, subjectKeys.length
    ? subjectKeys.map((key) => el('option', { value: key }, [timetable.subjects[key].name]))
    : [el('option', { value: '' }, ['Add a subject first'])]);
  const actInput = el('input', { type: 'text', placeholder: 'Activity (e.g. Deep Study \u2014 Chapter 4)', maxlength: '60' });
  const noteInput = el('input', { type: 'text', placeholder: 'Note (optional)', maxlength: '80' });
  const addRowBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['+ Add Block']);
  addRowBtn.addEventListener('click', async () => {
    const time = timeInput.value.trim();
    const act = actInput.value.trim();
    if (!time || !act) { showToast('Fill in at least time + activity'); return; }
    if (!subjectKeys.length) { showToast('Add a subject first'); return; }
    if (!timetable.schedule[timetableManageDay]) timetable.schedule[timetableManageDay] = [];
    timetable.schedule[timetableManageDay].push([time, act, noteInput.value.trim(), typeSelect.value]);
    await persist();
  });

  const schedulePanel = el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDDD3\uFE0F Weekly Schedule'])]),
    dayTabs,
    scheduleList,
    el('div', { class: 'add-form' }, [
      el('div', { class: 'add-form-grid', style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;' }, [timeInput, typeSelect]),
      el('div', { class: 'add-form-grid', style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;' }, [actInput, noteInput]),
      addRowBtn
    ])
  ]);

  return el('div', { class: 'view-section' }, [
    el('div', { class: 'view-section-title' }, ['\u2699\uFE0F Manage Timetable']),
    subjectsPanel,
    schedulePanel
  ]);
}

function buildRecentRow(mission) {
  const report = computeMissionReport(mission, mission.endTime || mission.startTime);
  const row = el('div', { class: 'recent-row' }, [
    el('div', {
      class: 'rank-badge recent-row-rank',
      dataset: { rank: report.rank.letter },
      style: 'width:40px;height:40px;font-size:18px;'
    }, [report.rank.letter]),
    el('div', { class: 'recent-row-main' }, [
      el('div', { class: 'recent-row-name' }, [mission.name]),
      el('div', { class: 'recent-row-meta' }, [
        `${formatDateLabel(mission.startTime)} \u00B7 ${mission.status === MISSION_STATUS.ABANDONED ? 'Abandoned' : 'Completed'} \u00B7 ${formatDuration(report.durationMs, { short: true })}`
      ])
    ]),
    el('div', { class: 'recent-row-pct mono', style: `color: var(${report.rank.colorVar});` }, [report.focusPct === null ? 'N/A' : `${Math.round(report.focusPct)}%`])
  ]);
  row.addEventListener('click', () => navigate('report', { missionId: mission.id }));
  return row;
}

let focusModeActive = false;

const FOCUS_QUOTES = [
  'One tab. One task. That\u2019s the whole game.',
  'Future you is watching this session.',
  'Distraction is a decision. So is this.',
  'Slow is smooth. Smooth is done.',
  'You don\u2019t need motivation, you need ten more minutes.',
  'The mission doesn\u2019t care how you feel about it.'
];

function buildLiveMissionPanel(mission) {
  const ring = createRing({ size: 152, strokeWidth: 12 });
  const ringPctEl = el('div', { class: 'ring-pct' }, ['\u2014']);
  const ringWrap = el('div', { class: 'ring-wrap-lg' }, [
    ring.svg,
    el('div', { class: 'ring-center-lg' }, [ringPctEl, el('div', { class: 'ring-pct-label' }, ['Focus'])])
  ]);

  const elapsedLeft = el('span', {}, ['Elapsed \u2014']);
  const elapsedRight = el('span', {}, ['Expected \u2014']);
  const expectedFill = el('div', { class: 'expected-bar-fill' });
  const focusedTile = el('div', { class: 'mono' }, ['0m']);
  const distractedTile = el('div', { class: 'mono' }, ['0m']);

  const siteAvatar = el('div', { class: 'current-site-avatar-lg' }, ['\u2014']);
  const siteName = el('div', { class: 'current-site-name-lg' }, ['Not currently tracked']);
  const siteSince = el('div', { class: 'current-site-since-lg' }, ['']);

  const endBtn = el('button', { type: 'button', class: 'btn btn-primary' }, ['\uD83C\uDFC1 End Mission']);
  const previewBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, ['\u25B6 Preview Replay']);
  const abandonBtn = el('button', { type: 'button', class: 'btn btn-danger' }, ['Abandon']);
  const focusModeBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, [focusModeActive ? '\u2715 Exit Focus Mode' : '\uD83C\uDFAF Focus Mode']);

  focusModeBtn.addEventListener('click', () => {
    focusModeActive = !focusModeActive;
    document.body.classList.toggle('focus-mode-active', focusModeActive);
    focusModeBtn.textContent = focusModeActive ? '\u2715 Exit Focus Mode' : '\uD83C\uDFAF Focus Mode';
  });
  // Re-apply on every panel rebuild (e.g. after a full renderRoute) so the immersive state survives.
  if (focusModeActive) document.body.classList.add('focus-mode-active');

  endBtn.addEventListener('click', async () => {
    endBtn.disabled = true;
    chrome.runtime.sendMessage({ type: 'MISSION_ENDING_SOON' });
    const finished = await runDashboardMissionAction(() => missionService.endMission());
    if (finished) navigate('report', { missionId: finished.id });
  });
  previewBtn.addEventListener('click', () => openOrFocusExtensionPage(REPLAY_PATH, `?missionId=${encodeURIComponent(mission.id)}`));
  abandonBtn.addEventListener('click', async () => {
    if (!window.confirm('Abandon this mission? It will be saved to history, marked abandoned.')) return;
    const finished = await runDashboardMissionAction(() => missionService.abandonMission());
    if (finished) navigate('report', { missionId: finished.id });
  });

  const focusQuote = FOCUS_QUOTES[Math.floor(Math.random() * FOCUS_QUOTES.length)];

  const leftPanel = el('div', { class: 'panel' }, [
    el('div', { class: 'focus-mode-quote' }, [`\u201C${focusQuote}\u201D`]),
    el('div', { class: 'ring-panel' }, [
      ringWrap,
      el('div', { class: 'ring-panel-side' }, [
        el('div', { class: 'ring-panel-name' }, [mission.name]),
        mission.goal ? el('div', { class: 'ring-panel-goal' }, [mission.goal]) : null,
        el('div', { class: 'expected-bar-caption' }, [elapsedLeft, elapsedRight]),
        el('div', { class: 'expected-bar-track' }, [expectedFill])
      ])
    ]),
    el('div', { class: 'live-stat-grid' }, [
      el('div', { class: 'live-stat-tile panel is-productive' }, [el('div', { class: 'eyebrow' }, ['Focused']), focusedTile]),
      el('div', { class: 'live-stat-tile panel is-distracting' }, [el('div', { class: 'eyebrow' }, ['Distracted']), distractedTile])
    ]),
    el('div', { class: 'panel current-site-panel' }, [siteAvatar, el('div', { class: 'current-site-info-lg' }, [siteName, siteSince])]),
    el('div', { class: 'live-actions-row' }, [focusModeBtn, endBtn, previewBtn, abandonBtn])
  ]);

  const bossListContainer = el('div', {}, [el('div', { class: 'empty-note' }, ['No distractions yet \u2014 nicely done.'])]);
  const rightPanel = el('div', { class: 'panel' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Live Distractions'])]),
    bossListContainer
  ]);

  function tick(liveMission) {
    const snap = computeLiveSnapshot(liveMission, Date.now());

    ringPctEl.textContent = snap.focusPct === null ? '\u2014' : `${Math.round(snap.focusPct)}%`;
    ring.setProgress(snap.focusPct, snap.rank.colorVar);

    elapsedLeft.textContent = `Elapsed ${formatDuration(snap.elapsedMs, { short: true })}`;
    elapsedRight.textContent = `Expected ${formatDuration(snap.expectedMs, { short: true })}`;
    const expectedPct = snap.expectedMs > 0 ? (snap.elapsedMs / snap.expectedMs) * 100 : 0;
    expectedFill.style.width = `${Math.min(100, expectedPct)}%`;
    expectedFill.classList.toggle('is-overtime', snap.elapsedMs >= snap.expectedMs);

    focusedTile.textContent = formatDuration(snap.focusedMs, { short: true });
    distractedTile.textContent = formatDuration(snap.distractedMs, { short: true });

    if (snap.currentSegment) {
      siteAvatar.className = `current-site-avatar-lg cat-${snap.currentSegment.category}`;
      siteAvatar.textContent = snap.currentSegment.label.charAt(0).toUpperCase();
      siteName.textContent = snap.currentSegment.label;
      siteSince.textContent = `${formatDuration(snap.currentSegment.sinceMs, { short: true })} on this site`;
    } else {
      siteAvatar.className = 'current-site-avatar-lg';
      siteAvatar.textContent = '\u2014';
      siteName.textContent = 'Not currently tracked';
      siteSince.textContent = 'Switch to a tab to resume tracking';
    }

    setChildren(bossListContainer, [buildBossLeaderboard(aggregateBosses(liveMission))]);
  }

  tick(mission);
  routeInterval = setInterval(async () => {
    const fresh = await storage.getCurrentMission();
    if (!fresh || fresh.status !== MISSION_STATUS.ACTIVE) {
      renderRoute();
      return;
    }
    tick(fresh);
  }, 1000);

  return el('div', { class: 'live-grid' }, [leftPanel, rightPanel]);
}

// ---------------------------------------------------------------------------
// View: Mission Report
// ---------------------------------------------------------------------------

async function renderReportView(missionId) {
  const current = await storage.getCurrentMission();
  const history = await storage.getHistory();
  const sortedHistory = [...history].sort((a, b) => (b.endTime || b.startTime) - (a.endTime || a.startTime));
  const currentIsActive = current && current.status === MISSION_STATUS.ACTIVE;

  let mission = null;
  if (missionId) mission = await missionService.findMissionById(missionId);
  if (!mission && currentIsActive) mission = current;
  if (!mission) mission = sortedHistory[0] || null;

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Mission Report']),
      el('div', { class: 'view-subtitle' }, ['A finished flight recording \u2014 every site, in order.'])
    ])
  ]));

  if (!mission) {
    contentRoot.appendChild(el('div', { class: 'panel' }, [
      el('div', { class: 'empty-note' }, ['No missions yet. Start one from the Home tab to get your first report.'])
    ]));
    return;
  }

  const options = [];
  if (currentIsActive) {
    options.push(el('option', { value: current.id, selected: mission.id === current.id || undefined }, [`\uD83D\uDFE2 ${current.name} (live)`]));
  }
  for (const m of sortedHistory) {
    const label = `${m.name} \u2014 ${formatDateLabel(m.startTime)}${m.status === MISSION_STATUS.ABANDONED ? ' (abandoned)' : ''}`;
    options.push(el('option', { value: m.id, selected: mission.id === m.id || undefined }, [label]));
  }
  const picker = el('select', {}, options);
  picker.addEventListener('change', () => navigate('report', { missionId: picker.value }));
  contentRoot.appendChild(el('div', { class: 'report-picker' }, [el('span', { class: 'eyebrow' }, ['Viewing']), picker]));

  const isLiveMission = mission.status === MISSION_STATUS.ACTIVE;
  const report = computeMissionReport(mission, isLiveMission ? Date.now() : (mission.endTime || mission.startTime));

  const replayBtn = el('button', { type: 'button', class: 'btn btn-primary' }, ['\u25B6 Replay Mission']);
  replayBtn.addEventListener('click', () => openOrFocusExtensionPage(REPLAY_PATH, `?missionId=${encodeURIComponent(mission.id)}`));

  const statusBadge = isLiveMission
    ? el('span', { class: 'badge badge--neutral' }, ['LIVE'])
    : (mission.status === MISSION_STATUS.ABANDONED
      ? el('span', { class: 'badge badge--distracting' }, ['Abandoned'])
      : el('span', { class: 'badge badge--productive' }, ['Completed']));

  const summaryPanel = el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'report-summary' }, [
      el('div', { class: 'rank-badge', dataset: { rank: report.rank.letter } }, [report.rank.letter]),
      el('div', { class: 'report-summary-main' }, [
        el('div', { class: 'report-summary-name' }, [mission.name]),
        mission.goal ? el('div', { class: 'report-summary-goal' }, [mission.goal]) : null,
        el('div', { class: 'report-summary-dates' }, [
          `${formatDateLabel(mission.startTime)} \u00B7 ${formatClock(mission.startTime)} \u2192 ${isLiveMission ? 'in progress' : formatClock(mission.endTime)}`
        ])
      ]),
      statusBadge
    ]),
    el('div', { class: 'report-stat-row' }, [
      el('div', { class: 'report-stat-tile panel is-productive' }, [el('div', { class: 'eyebrow' }, ['Focus']), el('div', { class: 'mono' }, [report.focusPct === null ? 'N/A' : `${Math.round(report.focusPct)}%`])]),
      el('div', { class: 'report-stat-tile panel is-productive' }, [el('div', { class: 'eyebrow' }, ['Focused']), el('div', { class: 'mono' }, [formatDuration(report.focusedMs, { short: true })])]),
      el('div', { class: 'report-stat-tile panel is-distracting' }, [el('div', { class: 'eyebrow' }, ['Distracted']), el('div', { class: 'mono' }, [formatDuration(report.distractedMs, { short: true })])]),
      el('div', { class: 'report-stat-tile panel is-neutral' }, [el('div', { class: 'eyebrow' }, ['Total Duration']), el('div', { class: 'mono' }, [formatDuration(report.durationMs, { short: true })])])
    ]),
    el('div', { class: 'report-replay-cta' }, [replayBtn])
  ]);
  contentRoot.appendChild(summaryPanel);

  contentRoot.appendChild(el('div', { class: 'panel panel-aqua view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDC79 Boss Leaderboard'])]),
    buildBossLeaderboard(report.bosses)
  ]));

  const trajectoryContainer = el('div', { class: 'trajectory-panel' });
  contentRoot.appendChild(el('div', { class: 'panel panel-purple view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDEF0\uFE0F Attention Trajectory'])]),
    trajectoryContainer
  ]));
  renderTrajectory(trajectoryContainer, report.timeline, { interactive: false });

  if (isLiveMission) {
    // Lightweight refresh for the rare "preview an in-progress mission's
    // report" case — not as smooth as the Home tab's per-second ticking,
    // but this view is read-only, so a periodic full re-render is simplest.
    routeInterval = setInterval(() => renderRoute(), 5000);
  }
}

// ---------------------------------------------------------------------------
// View: Weekly Analytics
// ---------------------------------------------------------------------------

async function renderAnalyticsView() {
  const history = await storage.getHistory();
  const stats = computeHistoryAnalytics(history);

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Weekly Analytics']),
      el('div', { class: 'view-subtitle' }, ['Patterns across every mission you\u2019ve logged.'])
    ])
  ]));

  contentRoot.appendChild(el('div', { class: 'analytics-summary-grid view-section stagger-in' }, [
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Total Missions']), el('div', { class: 'mono' }, [String(stats.totalMissions)])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Average Focus']), el('div', { class: 'mono' }, [stats.averageFocusPct === null ? 'N/A' : `${Math.round(stats.averageFocusPct)}%`])]),
    el('div', { class: 'analytics-summary-tile panel' }, [
      el('div', { class: 'eyebrow' }, ['Most Common Distraction']),
      el('div', { class: 'mono' }, [stats.mostCommonDistraction ? `${stats.mostCommonDistraction.emoji} ${stats.mostCommonDistraction.label}` : '\u2014'])
    ]),
    el('div', { class: 'analytics-summary-tile panel' }, [
      el('div', { class: 'eyebrow' }, ['Best Day']),
      el('div', { class: 'mono' }, [stats.bestDay ? `${Math.round(stats.bestDay.avgFocusPct)}%` : '\u2014']),
      stats.bestDay ? el('div', { class: 'summary-sub' }, [formatDateLabel(stats.bestDay.time)]) : null
    ]),
    el('div', { class: 'analytics-summary-tile panel' }, [
      el('div', { class: 'eyebrow' }, ['Toughest Day']),
      el('div', { class: 'mono' }, [stats.worstDay ? `${Math.round(stats.worstDay.avgFocusPct)}%` : '\u2014']),
      stats.worstDay ? el('div', { class: 'summary-sub' }, [formatDateLabel(stats.worstDay.time)]) : null
    ])
  ]));

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Focus % \u2014 Last 14 Active Days'])]),
    buildFocusOverTimeChart(stats.chartData)
  ]));

  contentRoot.appendChild(el('div', { class: 'panel panel-cyan view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDC51 All-Time Boss Leaderboard'])]),
    buildBossLeaderboard(stats.allTimeBosses)
  ]));

  const sortedHistory = [...history].sort((a, b) => (b.endTime || b.startTime) - (a.endTime || a.startTime));
  const tableSection = el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Mission History'])])
  ]);
  if (!sortedHistory.length) {
    tableSection.appendChild(el('div', { class: 'empty-note' }, ['No missions logged yet.']));
  } else {
    const rows = sortedHistory.map((m) => {
      const report = computeMissionReport(m, m.endTime || m.startTime);
      const deleteBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm history-delete-btn', 'aria-label': `Delete ${m.name}` }, ['\uD83D\uDDD1\uFE0F']);
      deleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const choice = await showModal({
          icon: '\uD83D\uDDD1\uFE0F',
          title: 'Delete this mission?',
          message: 'This action cannot be undone.',
          dismissValue: 'cancel',
          actions: [
            { label: 'Cancel', value: 'cancel', variant: 'ghost' },
            { label: 'Delete', value: 'delete', variant: 'danger' }
          ]
        });
        if (choice !== 'delete') return;
        await storage.deleteFromHistory(m.id);
        showToast('Mission deleted');
        renderRoute();
      });
      const tr = el('tr', {}, [
        el('td', { class: 'is-name' }, [m.name]),
        el('td', {}, [formatDateLabel(m.startTime)]),
        el('td', {}, [m.status === MISSION_STATUS.ABANDONED ? 'Abandoned' : 'Completed']),
        el('td', { class: 'is-mono' }, [report.focusPct === null ? 'N/A' : `${Math.round(report.focusPct)}%`]),
        el('td', {}, [el('span', { class: 'rank-badge', dataset: { rank: report.rank.letter }, style: 'width:32px;height:32px;font-size:13px;' }, [report.rank.letter])]),
        el('td', { class: 'is-mono' }, [formatDuration(report.durationMs, { short: true })]),
        el('td', {}, [deleteBtn])
      ]);
      tr.addEventListener('click', () => navigate('report', { missionId: m.id }));
      return tr;
    });
    const table = el('table', { class: 'history-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', {}, ['Mission']), el('th', {}, ['Date']), el('th', {}, ['Status']),
        el('th', {}, ['Focus']), el('th', {}, ['Rank']), el('th', {}, ['Duration']), el('th', {}, [''])
      ])]),
      el('tbody', {}, rows)
    ]);
    tableSection.appendChild(el('div', { class: 'history-table-wrap' }, [table]));
  }
  contentRoot.appendChild(tableSection);
}

// ---------------------------------------------------------------------------
// View: Classification Config
// ---------------------------------------------------------------------------

function buildSwitch(checked, onChange) {
  const input = el('input', { type: 'checkbox' });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'switch' }, [input, el('span', { class: 'switch-track' })]);
}

function buildChipColumn({ title, category, classification }) {
  const chipListEl = el('div', { class: 'chip-list' });
  const input = el('input', { type: 'text', placeholder: 'e.g. example.com or example.com/path' });
  const addBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Add']);

  function renderChips() {
    const chips = classification[category].map((rule) => {
      const removeBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Remove ${rule}` }, ['\u00D7']);
      removeBtn.addEventListener('click', async () => {
        classification[category] = classification[category].filter((r) => r !== rule);
        await storage.setClassification(classification);
        showToast('Saved');
        renderChips();
      });
      return el('span', { class: `chip is-${category}` }, [rule, removeBtn]);
    });
    if (!chips.length) chips.push(el('span', { class: 'empty-note' }, ['No rules yet.']));
    setChildren(chipListEl, chips);
  }

  async function addRule() {
    const value = input.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
    if (!value) return;
    if (!classification[category].includes(value)) {
      classification[category] = [...classification[category], value];
      await storage.setClassification(classification);
      showToast('Saved');
      renderChips();
    }
    input.value = '';
    input.focus();
  }

  addBtn.addEventListener('click', addRule);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addRule();
    }
  });

  renderChips();

  return el('div', { class: 'panel' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, [title])]),
    chipListEl,
    el('div', { class: 'chip-add-row' }, [input, addBtn])
  ]);
}

async function renderConfigView() {
  const classification = await storage.getClassification();
  const settings = await storage.getSettings();

  const resetBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Reset to Defaults']);
  resetBtn.addEventListener('click', async () => {
    if (!window.confirm('Reset productive/distracting lists back to the built-in defaults? This cannot be undone.')) return;
    await storage.resetClassification();
    showToast('Reset to defaults');
    renderRoute();
  });

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Classification']),
      el('div', { class: 'view-subtitle' }, ['Decide what counts as productive vs. distracting. Changes save instantly and apply to new browsing right away.'])
    ]),
    el('div', { class: 'view-header-actions' }, [resetBtn])
  ]));

  // --- Accent Color -----------------------------------------------------------
  const currentAccent = settings.accentTheme || 'blue';
  const swatchRow = el('div', { class: 'accent-swatch-row' }, ACCENT_PRESETS.map((preset) => {
    const swatch = el('button', {
      type: 'button',
      class: `accent-swatch${preset.id === currentAccent ? ' is-active' : ''}`,
      style: `--swatch-color:${preset.swatch}`,
      title: preset.label,
      'aria-label': preset.label
    }, []);
    swatch.addEventListener('click', async () => {
      await setAccentTheme(preset.id);
      contentRoot.querySelectorAll('.accent-swatch').forEach((s) => s.classList.remove('is-active'));
      swatch.classList.add('is-active');
      showToast(`Accent set to ${preset.label}`);
    });
    return swatch;
  }));
  contentRoot.appendChild(el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDFA8 Accent Color']), el('div', { class: 'eyebrow' }, ['applies everywhere, instantly'])]),
    swatchRow
  ]));

  // --- Theme Mode: Light / Dark / System --------------------------------------
  const currentThemeMode = settings.themeMode || 'light';
  const THEME_MODE_OPTIONS = [
    { id: 'light', label: '\u2600\uFE0F Light' },
    { id: 'dark', label: '\uD83C\uDF19 Dark' },
    { id: 'system', label: '\uD83D\uDDA5\uFE0F System' }
  ];
  const themeModeRow = el('div', { class: 'theme-mode-row' }, THEME_MODE_OPTIONS.map((opt) => {
    const btn = el('button', { type: 'button', class: `theme-mode-btn${opt.id === currentThemeMode ? ' is-active' : ''}` }, [opt.label]);
    btn.addEventListener('click', async () => {
      await setThemeMode(opt.id);
      contentRoot.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      showToast(`Theme set to ${opt.label.replace(/^\S+\s/, '')}`);
    });
    return btn;
  }));
  contentRoot.appendChild(el('div', { class: 'panel panel-cyan view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDF13 Theme']), el('div', { class: 'eyebrow' }, ['light, dark, or match your system'])]),
    themeModeRow
  ]));

  // --- Theme Presets: full palette swaps beyond plain Light/Dark -------------
  const currentThemePreset = settings.themePreset || 'default';
  const presetGrid = el('div', { class: 'theme-preset-grid' }, THEME_PRESETS.map((preset) => {
    const card = el('div', {
      class: `theme-preset-card${preset.id === currentThemePreset ? ' is-active' : ''}`,
      style: `--swatch-color:${preset.swatch}`,
      title: preset.label
    }, [
      el('div', { class: 'theme-preset-swatch' }),
      el('div', { class: 'theme-preset-emoji' }, [preset.emoji]),
      el('div', { class: 'theme-preset-label' }, [preset.label])
    ]);
    card.addEventListener('click', async () => {
      await setThemePreset(preset.id);
      contentRoot.querySelectorAll('.theme-preset-card').forEach((c) => c.classList.remove('is-active'));
      card.classList.add('is-active');
      showToast(`Theme set to ${preset.label}`);
    });
    return card;
  }));
  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDFA8 Theme Presets']), el('div', { class: 'eyebrow' }, ['a whole new look, one tap'])]),
    presetGrid
  ]));

  // --- Custom Theme creator ---------------------------------------------------
  // Pick 4 colors + light/dark mode; setCustomTheme() derives the rest of the
  // palette (elevated surfaces, borders, secondary/dim text, accent-dim) and
  // switches themePreset to 'custom' automatically.
  const custom = { ...DEFAULT_CUSTOM_THEME, ...settings.customTheme };
  const custPreview = el('div', { class: 'custom-theme-preview' }, [
    el('div', { class: 'custom-theme-preview-swatch', style: `background:${custom.void}` }, []),
    el('div', { class: 'custom-theme-preview-swatch', style: `background:${custom.panel}` }, []),
    el('div', { class: 'custom-theme-preview-swatch', style: `background:${custom.accent}` }, []),
    el('div', { class: 'custom-theme-preview-swatch', style: `background:${custom.text}` }, [])
  ]);

  function colorField(labelText, key) {
    const input = el('input', { type: 'color', value: custom[key], class: 'custom-theme-input' }, []);
    input.addEventListener('input', () => {
      custom[key] = input.value;
      const swIdx = { void: 0, panel: 1, accent: 2, text: 3 }[key];
      custPreview.children[swIdx].style.background = input.value;
    });
    return el('label', { class: 'custom-theme-field' }, [el('span', {}, [labelText]), input]);
  }

  const modeToggle = el('div', { class: 'theme-mode-row' }, ['light', 'dark'].map((m) => {
    const btn = el('button', { type: 'button', class: `theme-mode-btn${custom.mode === m ? ' is-active' : ''}` }, [m === 'light' ? '\u2600\uFE0F Light base' : '\uD83C\uDF19 Dark base']);
    btn.addEventListener('click', () => {
      custom.mode = m;
      modeToggle.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
    return btn;
  }));

  const applyCustomBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Apply Custom Theme']);
  applyCustomBtn.addEventListener('click', async () => {
    await setCustomTheme(custom);
    contentRoot.querySelectorAll('.theme-preset-card').forEach((c) => c.classList.remove('is-active'));
    const customCard = presetGrid.querySelector('.theme-preset-card[title="Custom"]');
    if (customCard) customCard.classList.add('is-active');
    showToast('Custom theme applied \u2728');
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDF08 Create a Custom Theme']), el('div', { class: 'eyebrow' }, ['your exact colors, saved as "Custom"'])]),
    el('div', { class: 'custom-theme-builder' }, [
      el('div', { class: 'custom-theme-fields' }, [
        colorField('Background', 'void'),
        colorField('Cards', 'panel'),
        colorField('Accent', 'accent'),
        colorField('Text', 'text')
      ]),
      custPreview
    ]),
    modeToggle,
    applyCustomBtn
  ]));

  // --- Study Companion picker ------------------------------------------------
  const currentCompanion = settings.companionCharacter || 'cat';
  const companionGrid = el('div', { class: 'theme-preset-grid' }, COMPANION_CHARACTERS.map((c) => {
    const card = el('div', {
      class: `theme-preset-card${c.id === currentCompanion ? ' is-active' : ''}`,
      title: c.label
    }, [
      el('div', { class: 'companion-emoji', style: 'font-size:28px; animation:none; margin-bottom:6px;' }, [c.emoji]),
      el('div', { class: 'theme-preset-label' }, [c.label])
    ]);
    card.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.companionCharacter = c.id;
      await storage.setSettings(fresh);
      contentRoot.querySelectorAll('.theme-preset-card').forEach((el2) => {
        if (el2.parentElement === companionGrid) el2.classList.remove('is-active');
      });
      card.classList.add('is-active');
      showToast(`Companion: ${c.label} ${c.emoji}`);
    });
    return card;
  }));
  const companionEnabled = settings.companionEnabled !== false;
  const currentSize = settings.companionSize || 'md';
  const SIZE_OPTIONS = [{ id: 'sm', label: 'Small' }, { id: 'md', label: 'Medium' }, { id: 'lg', label: 'Large' }];
  const sizeRow = el('div', { class: `theme-mode-row${companionEnabled ? '' : ' is-disabled-section'}` }, SIZE_OPTIONS.map((opt) => {
    const btn = el('button', { type: 'button', class: `theme-mode-btn${opt.id === currentSize ? ' is-active' : ''}` }, [opt.label]);
    btn.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.companionSize = opt.id;
      await storage.setSettings(fresh);
      sizeRow.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      refreshSidebarCompanion();
    });
    return btn;
  }));
  if (!companionEnabled) companionGrid.classList.add('is-disabled-section');

  const currentStyle = settings.companionStyle === '3d' ? '3d' : 'desk';
  const COMPANION_STYLE_OPTIONS = [{ id: 'desk', label: 'Desk (2D)' }, { id: '3d', label: 'Classic (3D)' }];
  const companionStyleRow = el('div', { class: `theme-mode-row${companionEnabled ? '' : ' is-disabled-section'}` }, COMPANION_STYLE_OPTIONS.map((opt) => {
    const btn = el('button', { type: 'button', class: `theme-mode-btn${opt.id === currentStyle ? ' is-active' : ''}` }, [opt.label]);
    btn.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.companionStyle = opt.id;
      await storage.setSettings(fresh);
      companionStyleRow.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      showToast(`Companion look: ${opt.label}`);
      refreshSidebarCompanion();
    });
    return btn;
  }));

  const companionEnableSwitch = buildSwitch(companionEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.companionEnabled = checked;
    await storage.setSettings(fresh);
    companionGrid.classList.toggle('is-disabled-section', !checked);
    sizeRow.classList.toggle('is-disabled-section', !checked);
    showToast(checked ? 'Companion enabled' : 'Companion hidden');
    refreshSidebarCompanion();
  });

  const companionVoiceEnabled = settings.companionVoiceEnabled === true;
  const companionVoiceRow = el('div', { class: 'settings-row' }, [
    el('div', {}, [
      el('div', { class: 'settings-row-label' }, ['Speak replies aloud']),
      el('div', { class: 'settings-row-desc' }, [
        isSpeechSynthesisSupported()
          ? 'Your companion reads its reminders and chat replies out loud.'
          : 'Not supported in this browser.'
      ])
    ]),
    el('div', { class: 'settings-row-control' }, [
      buildSwitch(companionVoiceEnabled && isSpeechSynthesisSupported(), async (checked) => {
        const fresh = await storage.getSettings();
        fresh.companionVoiceEnabled = checked;
        await storage.setSettings(fresh);
        if (!checked) stopSpeaking();
        showToast(checked ? 'Companion will speak aloud' : 'Companion voice off');
      })
    ])
  ]);
  if (!isSpeechSynthesisSupported()) companionVoiceRow.classList.add('is-disabled-section');

  contentRoot.appendChild(el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', {}, [el('div', { class: 'panel-title' }, ['\uD83D\uDC3E Study Companion']), el('div', { class: 'eyebrow' }, ['reacts to your focus \u2014 not just decoration'])]),
      companionEnableSwitch
    ]),
    el('div', { class: 'config-hint' }, ['Studies alongside you: focused while you\u2019re on-task, distracted if you wander onto a blocked site, asleep when there\u2019s no mission running. Shown in the sidebar.']),
    companionGrid,
    el('div', { class: 'config-hint', style: 'margin-top:12px;' }, ['Look']),
    companionStyleRow,
    el('div', { class: 'config-hint', style: 'margin-top:12px;' }, ['Size']),
    sizeRow,
    el('div', { style: 'margin-top:12px; border-top:1px solid var(--border, rgba(0,0,0,.08)); padding-top:12px;' }, [companionVoiceRow]),
    (() => {
      const row = el('div', { class: 'settings-row', style: 'margin-top:12px; border-top:1px solid var(--border, rgba(0,0,0,.08)); padding-top:12px;' }, [
        el('div', {}, [
          el('div', { class: 'settings-row-label' }, ['Replay welcome tour']),
          el('div', { class: 'settings-row-desc' }, ['Re-run the first-run setup (focus area, companion, first goal)'])
        ]),
        el('div', { class: 'settings-row-control' }, [])
      ]);
      const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Replay']);
      btn.addEventListener('click', async () => {
        const fresh = await storage.getSettings();
        fresh.hasCompletedOnboarding = false;
        await storage.setSettings(fresh);
        location.reload();
      });
      row.querySelector('.settings-row-control').appendChild(btn);
      return row;
    })()
  ]));

  // --- Talk to your companion ---------------------------------------------
  // A small local chat: no network calls, replies come from
  // shared/companionChat.js (rule-based, grounded in real today-stats where
  // relevant — see that file's header comment for why it's built this way).
  const chatLog = el('div', { class: 'companion-chat-log' }, [
    el('div', { class: 'companion-chat-line is-companion' }, ["Hey! Ask me how you're doing today, or tell me if you're tired \u2014 I'll do what I can."])
  ]);
  const chatInput = el('input', {
    type: 'text',
    class: 'companion-chat-input',
    placeholder: isSpeechRecognitionSupported() ? 'Type or tap the mic\u2026' : 'Type a message\u2026'
  });
  const sendBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Send']);
  const micBtn = isSpeechRecognitionSupported()
    ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Talk instead of typing' }, ['\uD83C\uDF99\uFE0F'])
    : null;

  function addChatLine(text, who) {
    const line = el('div', { class: `companion-chat-line is-${who}` }, [text]);
    chatLog.appendChild(line);
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  const chatHistory = [];
  async function sendChatMessage(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return;
    addChatLine(trimmed, 'user');
    chatInput.value = '';

    const [history, currentMission, freshSettings] = await Promise.all([
      storage.getHistory(),
      storage.getCurrentMission(),
      storage.getSettings()
    ]);
    let { reply, mood } = generateReply(trimmed, { history, currentMission, goalMinutes: 0 });
    // If signed in to the backend and it has a real LLM configured, let it answer
    // free-form questions. Any failure (offline, not signed in, rule-based mode)
    // silently keeps the local reply above — chat never breaks.
    if (await api.isSignedIn()) {
      try {
        const today = computeTodayFocus(history, currentMission, freshSettings.dailyFocusGoalMinutes || 0, Date.now());
        const ai = await api.aiChat(trimmed, { focusMinutesToday: Math.round(today.focusedMs / 60000), goalMinutes: freshSettings.dailyFocusGoalMinutes || 0, missionActive: !!currentMission }, chatHistory.slice(-6));
        if (ai?.reply) reply = ai.reply;
      } catch { /* keep local reply */ }
    }
    chatHistory.push({ role: 'user', text: trimmed }, { role: 'assistant', text: reply });
    addChatLine(reply, 'companion');

    if (freshSettings.companionVoiceEnabled) speak(reply);

    if (mood) {
      const widgetEl = sidebarCompanionEl.querySelector('.companion-widget');
      const characterId = freshSettings.companionCharacter || 'cat';
      if (widgetEl) triggerMomentaryMood(widgetEl, characterId, mood, refreshSidebarCompanion);
    }
  }

  sendBtn.addEventListener('click', () => sendChatMessage(chatInput.value));
  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendChatMessage(chatInput.value);
  });

  if (micBtn) {
    let stopListening = null;
    micBtn.addEventListener('click', () => {
      if (stopListening) { stopListening(); stopListening = null; return; }
      micBtn.classList.add('is-listening');
      micBtn.textContent = '\uD83D\uDD34';
      stopListening = listenOnce({
        onResult: (transcript) => { chatInput.value = transcript; sendChatMessage(transcript); },
        onError: (message) => showToast(message),
        onEnd: () => { micBtn.classList.remove('is-listening'); micBtn.textContent = '\uD83C\uDF99\uFE0F'; stopListening = null; }
      });
    });
  }

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', {}, [el('div', { class: 'panel-title' }, ['\uD83D\uDCAC Talk to your companion']), el('div', { class: 'eyebrow' }, ['local & private \u2014 nothing you type leaves your browser'])])
    ]),
    chatLog,
    el('div', { class: 'companion-chat-row' }, [chatInput, micBtn, sendBtn].filter(Boolean))
  ]));


  const stickersEnabled = settings.stickersEnabled !== false;
  const currentStickerStyle = settings.stickerStyle || 'sparkles';
  const previewAnchor = el('div', { class: 'sticker-preview-anchor' }, []);

  const stickerStyleGrid = el('div', { class: `theme-preset-grid${stickersEnabled ? '' : ' is-disabled-section'}` }, STICKER_STYLE_IDS.map((id) => {
    const set = STICKER_SETS[id];
    const card = el('div', { class: `theme-preset-card${id === currentStickerStyle ? ' is-active' : ''}`, title: set.label }, [
      el('div', { class: 'theme-preset-emoji', style: 'margin-top:0; margin-bottom:8px; font-size:20px;' }, [set.emojis[0]]),
      el('div', { class: 'theme-preset-label' }, [set.label])
    ]);
    card.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.stickerStyle = id;
      await storage.setSettings(fresh);
      stickerStyleGrid.querySelectorAll('.theme-preset-card').forEach((c) => c.classList.remove('is-active'));
      card.classList.add('is-active');
      spawnStickerBurst(previewAnchor, id, { count: 10 });
    });
    return card;
  }));

  const stickerEnableSwitch = buildSwitch(stickersEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.stickersEnabled = checked;
    await storage.setSettings(fresh);
    stickerStyleGrid.classList.toggle('is-disabled-section', !checked);
    showToast(checked ? 'Stickers enabled' : 'Stickers disabled');
  });

  const stickerPreviewBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Preview \u2728']);
  stickerPreviewBtn.addEventListener('click', () => spawnStickerBurst(previewAnchor, currentStickerStyle, { count: 12 }));

  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', {}, [el('div', { class: 'panel-title' }, ['\u2728 Stickers']), el('div', { class: 'eyebrow' }, ['floating bursts on mission complete, streaks, and goals hit'])]),
      stickerEnableSwitch
    ]),
    stickerStyleGrid,
    el('div', { class: 'sticker-preview-row' }, [stickerPreviewBtn, previewAnchor])
  ]));

  contentRoot.appendChild(el('div', { class: 'panel view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\u2328\uFE0F Keyboard Shortcuts'])]),
    el('div', { class: 'shortcut-list' }, [
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['Alt+Shift+S']), el('span', {}, ['Open StudyVerse from anywhere'])]),
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['Alt+Shift+P']), el('span', {}, ['Pause / resume the active mission from anywhere'])]),
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['P']), el('span', {}, ['Pause / resume (in the popup)'])]),
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['E']), el('span', {}, ['End mission (in the popup)'])]),
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['1\u20139']), el('span', {}, ['Jump between sections (in this dashboard)'])]),
      el('div', { class: 'shortcut-list-row' }, [el('span', {}, ['Esc']), el('span', {}, ['Dismiss the open dialog'])])
    ])
  ]));

  contentRoot.appendChild(el('div', { class: 'config-grid view-section' }, [
    buildChipColumn({ title: '\u2705 Productive', category: 'productive', classification }),
    buildChipColumn({ title: '\u26A0\uFE0F Distracting', category: 'distracting', classification })
  ]));

  contentRoot.appendChild(el('div', { class: 'view-section' }, [
    el('div', { class: 'config-hint' }, [
      'Rules can be a whole domain ("reddit.com") or a domain plus path prefix ("youtube.com/shorts") to target just one section of a site. If a site matches both lists, productive wins.'
    ])
  ]));

  const notifSwitch = buildSwitch(settings.notificationsEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.notificationsEnabled = checked;
    await storage.setSettings(fresh);
    showToast('Saved');
  });
  const overtimeSwitch = buildSwitch(settings.overtimeAlertsEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.overtimeAlertsEnabled = checked;
    await storage.setSettings(fresh);
    showToast('Saved');
  });
  const thresholdInput = el('input', { type: 'number', min: 1, max: 120, value: settings.bossAlertThresholdMinutes });
  thresholdInput.addEventListener('change', async () => {
    const minutes = Math.max(1, Number(thresholdInput.value) || 1);
    thresholdInput.value = minutes;
    const fresh = await storage.getSettings();
    fresh.bossAlertThresholdMinutes = minutes;
    await storage.setSettings(fresh);
    showToast('Saved');
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Notifications'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Mission notifications']), el('div', { class: 'settings-row-desc' }, ['Launch / complete / abandon alerts.'])]),
      el('div', { class: 'settings-row-control' }, [notifSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Overtime + boss alerts']), el('div', { class: 'settings-row-desc' }, ['Get notified when you run over your expected duration or binge a distraction.'])]),
      el('div', { class: 'settings-row-control' }, [overtimeSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Boss alert threshold']), el('div', { class: 'settings-row-desc' }, ['Minutes on one distracting site before a boss alert fires.'])]),
      el('div', { class: 'settings-row-control' }, [thresholdInput, el('span', { class: 'eyebrow' }, ['min'])])
    ])
  ]));

  // --- Daily Habit Goal ---------------------------------------------------
  const goalInput = el('input', { type: 'number', min: 0, max: 720, step: 5, value: settings.dailyFocusGoalMinutes });
  goalInput.addEventListener('change', async () => {
    const minutes = Math.max(0, Number(goalInput.value) || 0);
    goalInput.value = minutes;
    const fresh = await storage.getSettings();
    fresh.dailyFocusGoalMinutes = minutes;
    await storage.setSettings(fresh);
    showToast('Saved');
  });
  const goalReminderSwitch = buildSwitch(settings.goalReminderEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.goalReminderEnabled = checked;
    await storage.setSettings(fresh);
    showToast('Saved');
  });
  const reminderHourInput = el('input', { type: 'number', min: 0, max: 23, value: settings.goalReminderHour });
  reminderHourInput.addEventListener('change', async () => {
    const hour = Math.min(23, Math.max(0, Number(reminderHourInput.value) || 0));
    reminderHourInput.value = hour;
    const fresh = await storage.getSettings();
    fresh.goalReminderHour = hour;
    await storage.setSettings(fresh);
    showToast('Saved');
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-aqua view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDFAF Daily Habit Goal'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Focused minutes per day']), el('div', { class: 'settings-row-desc' }, ['Shown as a card on Home. Set to 0 to hide it. Hitting it once a day counts toward the Goal Crusher badge.'])]),
      el('div', { class: 'settings-row-control' }, [goalInput, el('span', { class: 'eyebrow' }, ['min'])])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Evening reminder']), el('div', { class: 'settings-row-desc' }, ['One nudge per day if the goal isn\u2019t met yet.'])]),
      el('div', { class: 'settings-row-control' }, [goalReminderSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Reminder time']), el('div', { class: 'settings-row-desc' }, ['Local 24h hour \u2014 checked every 15 min, so it fires on the next check after this hour.'])]),
      el('div', { class: 'settings-row-control' }, [reminderHourInput, el('span', { class: 'eyebrow' }, [':00'])])
    ])
  ]));

  // --- Focus Session Experience: sound, pause reminder, break suggestions, floating timer ---
  const soundOptions = [
    { value: 'none', label: 'None' },
    { value: 'chime', label: 'Soft Chime (Default)' },
    { value: 'bell', label: 'Bell' },
    { value: 'custom', label: 'Custom Sound' }
  ];
  const soundRadioGroup = el('div', { class: 'sound-radio-group' });
  const customFileInput = el('input', { type: 'file', accept: 'audio/*', class: 'sound-file-input' });
  const customSoundLabel = el('span', { class: 'eyebrow' }, [settings.customSoundName || 'No file chosen']);
  const previewBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u25B6 Preview']);
  const customSoundRow = el('div', { class: 'settings-row', style: settings.notificationSound === 'custom' ? '' : 'display:none;' }, [
    el('div', {}, [el('div', { class: 'settings-row-label' }, ['Custom sound file']), customSoundLabel]),
    el('div', { class: 'settings-row-control' }, [customFileInput, previewBtn])
  ]);

  function renderSoundRadios() {
    setChildren(soundRadioGroup, soundOptions.map((opt) => {
      const input = el('input', { type: 'radio', name: 'notif-sound', value: opt.value, checked: settings.notificationSound === opt.value || undefined });
      input.addEventListener('change', async () => {
        if (!input.checked) return;
        const fresh = await storage.getSettings();
        fresh.notificationSound = opt.value;
        await storage.setSettings(fresh);
        settings.notificationSound = opt.value;
        customSoundRow.style.display = opt.value === 'custom' ? '' : 'none';
        showToast('Saved');
      });
      return el('label', { class: 'sound-radio-option' }, [input, opt.label]);
    }));
  }
  renderSoundRadios();

  customFileInput.addEventListener('change', async () => {
    const file = customFileInput.files?.[0];
    if (!file) return;
    if (file.size > 1_500_000) {
      showToast('Please choose a sound under ~1.5MB');
      return;
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const fresh = await storage.getSettings();
    fresh.customSoundDataUrl = dataUrl;
    fresh.customSoundName = file.name;
    await storage.setSettings(fresh);
    customSoundLabel.textContent = file.name;
    showToast('Custom sound saved');
  });
  previewBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'PLAY_COMPLETION_SOUND', sound: settings.notificationSound, customSoundDataUrl: settings.customSoundDataUrl });
  });

  const pauseReminderInput = el('input', { type: 'number', min: '1', max: '180', value: String(settings.pausedReminderMinutes ?? 15) });
  pauseReminderInput.addEventListener('change', async () => {
    const fresh = await storage.getSettings();
    fresh.pausedReminderMinutes = Math.max(1, Number(pauseReminderInput.value) || 15);
    await storage.setSettings(fresh);
    showToast('Saved');
  });

  const breakSwitch = buildSwitch(settings.breakSuggestionEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.breakSuggestionEnabled = checked;
    await storage.setSettings(fresh);
  });
  const breakMinutesInput = el('input', { type: 'number', min: '10', max: '300', value: String(settings.breakSuggestionMinutes ?? 90) });
  breakMinutesInput.addEventListener('change', async () => {
    const fresh = await storage.getSettings();
    fresh.breakSuggestionMinutes = Math.max(10, Number(breakMinutesInput.value) || 90);
    await storage.setSettings(fresh);
    showToast('Saved');
  });

  const floatingTimerSwitch = buildSwitch(settings.floatingTimerEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerEnabled = checked;
    await storage.setSettings(fresh);
  });

  const floatingOpacityInput = el('input', {
    type: 'range', min: '0.3', max: '1', step: '0.05',
    value: String(settings.floatingTimerOpacity ?? 1)
  });
  const floatingOpacityLabel = el('span', { class: 'eyebrow' }, [`${Math.round((settings.floatingTimerOpacity ?? 1) * 100)}%`]);
  floatingOpacityInput.addEventListener('input', () => {
    floatingOpacityLabel.textContent = `${Math.round(Number(floatingOpacityInput.value) * 100)}%`;
  });
  floatingOpacityInput.addEventListener('change', async () => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerOpacity = Number(floatingOpacityInput.value);
    await storage.setSettings(fresh);
  });

  const floatingDarkSwitch = buildSwitch(settings.floatingTimerDarkMode, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerDarkMode = checked;
    await storage.setSettings(fresh);
  });

  const floatingCompactSwitch = buildSwitch(settings.floatingTimerCompact, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.floatingTimerCompact = checked;
    await storage.setSettings(fresh);
  });

  const AUTO_HIDE_OPTIONS = [
    { value: 0, label: 'Off' },
    { value: 5, label: '5s' },
    { value: 15, label: '15s' },
    { value: 30, label: '30s' }
  ];
  const autoHideRow = el('div', { class: 'theme-mode-row' }, AUTO_HIDE_OPTIONS.map((opt) => {
    const btn = el('button', {
      type: 'button',
      class: `theme-mode-btn${(settings.floatingTimerAutoHideSeconds || 0) === opt.value ? ' is-active' : ''}`
    }, [opt.label]);
    btn.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.floatingTimerAutoHideSeconds = opt.value;
      await storage.setSettings(fresh);
      autoHideRow.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
    return btn;
  }));

  const STYLE_OPTIONS = [
    { value: 'card', label: '\uD83D\uDDBC\uFE0F Card' },
    { value: 'pill', label: '\uD83D\uDCF1 Pill (mobile-style)' }
  ];
  const styleRow = el('div', { class: 'theme-mode-row' }, STYLE_OPTIONS.map((opt) => {
    const btn = el('button', {
      type: 'button',
      class: `theme-mode-btn${(settings.floatingTimerStyle || 'card') === opt.value ? ' is-active' : ''}`
    }, [opt.label]);
    btn.addEventListener('click', async () => {
      const fresh = await storage.getSettings();
      fresh.floatingTimerStyle = opt.value;
      await storage.setSettings(fresh);
      styleRow.querySelectorAll('.theme-mode-btn').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
    return btn;
  }));

  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\u2728 Focus Session Experience']), el('div', { class: 'eyebrow' }, ['sounds, pauses, breaks, floating timer'])]),
    el('div', { class: 'settings-row settings-row-stack' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Completion sound']), el('div', { class: 'settings-row-desc' }, ['Played when a mission finishes.'])]),
      soundRadioGroup
    ]),
    customSoundRow,
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Paused-too-long reminder']), el('div', { class: 'settings-row-desc' }, ['Nudge if a mission stays paused this long.'])]),
      el('div', { class: 'settings-row-control' }, [pauseReminderInput, el('span', { class: 'eyebrow' }, ['min'])])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Break suggestions']), el('div', { class: 'settings-row-desc' }, ['Suggest a 5-minute break after long unbroken focus stretches.'])]),
      el('div', { class: 'settings-row-control' }, [breakSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Suggest a break after']), el('div', { class: 'settings-row-desc' }, ['Only applies while break suggestions are on.'])]),
      el('div', { class: 'settings-row-control' }, [breakMinutesInput, el('span', { class: 'eyebrow' }, ['min'])])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Floating mini timer']), el('div', { class: 'settings-row-desc' }, ['A small draggable timer that stays visible while you browse during a mission.'])]),
      el('div', { class: 'settings-row-control' }, [floatingTimerSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Timer opacity']), el('div', { class: 'settings-row-desc' }, ['How see-through the floating timer is.'])]),
      el('div', { class: 'settings-row-control' }, [floatingOpacityInput, floatingOpacityLabel])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Timer dark mode']), el('div', { class: 'settings-row-desc' }, ['Independent of the dashboard theme — useful on dark web pages.'])]),
      el('div', { class: 'settings-row-control' }, [floatingDarkSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Compact mode']), el('div', { class: 'settings-row-desc' }, ['Shrinks the floating timer to a smaller footprint.'])]),
      el('div', { class: 'settings-row-control' }, [floatingCompactSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Auto-hide']), el('div', { class: 'settings-row-desc' }, ['Fades the timer to a small peek nub after this long without hovering it.'])]),
      el('div', { class: 'settings-row-control' }, [autoHideRow])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Widget style']), el('div', { class: 'settings-row-desc' }, ['Pill mode is a slim, mobile-style bar docked at the top center instead of a draggable card.'])]),
      el('div', { class: 'settings-row-control' }, [styleRow])
    ]),
    el('div', { class: 'config-hint' }, ['Tip: drag the little grip in the timer\u2019s top-left corner to resize it right on the page.'])
  ]));

  // --- Ambient Sound Mixer: layer procedurally-generated background sounds ---
  const AMBIENT_SOUND_DEFS = [
    { id: 'rain', label: '\uD83C\uDF27\uFE0F Rain' },
    { id: 'ocean', label: '\uD83C\uDF0A Ocean Waves' },
    { id: 'fireplace', label: '\uD83D\uDD25 Fireplace' },
    { id: 'cafe', label: '\u2615 Cafe Hum' },
    { id: 'wind', label: '\uD83C\uDF2C\uFE0F Wind' },
    { id: 'brownNoise', label: '\uD83D\uDFEB Brown Noise' },
    { id: 'whiteNoise', label: '\u26AA White Noise' },
    { id: 'lofi', label: '\uD83C\uDFA7 Lo-fi Pad' }
  ];
  const ambientMix = { ...(settings.ambientMix || {}) };
  const ambientSliders = AMBIENT_SOUND_DEFS.map((def) => {
    const value = ambientMix[def.id] || 0;
    const slider = el('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(value * 100)) });
    const label = el('span', { class: 'eyebrow' }, [`${Math.round(value * 100)}%`]);
    let previewing = false;
    async function commit(vol) {
      const fresh = await storage.getSettings();
      fresh.ambientMix = { ...(fresh.ambientMix || {}), [def.id]: vol };
      await storage.setSettings(fresh);
    }
    slider.addEventListener('input', () => {
      const vol = Number(slider.value) / 100;
      label.textContent = `${Math.round(vol * 100)}%`;
      // Live-preview right in Settings so you can hear what you're adjusting,
      // without needing an active mission running.
      chrome.runtime.sendMessage({ type: 'AMBIENT_SET', sound: def.id, volume: vol });
      previewing = vol > 0;
    });
    slider.addEventListener('change', async () => {
      await commit(Number(slider.value) / 100);
    });
    return el('div', { class: 'settings-row' }, [
      el('div', { class: 'settings-row-label' }, [def.label]),
      el('div', { class: 'settings-row-control' }, [slider, label])
    ]);
  });
  const stopPreviewBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u23F9\uFE0F Stop Preview']);
  stopPreviewBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'AMBIENT_STOP_ALL' });
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', { class: 'panel-title' }, ['\uD83C\uDFB5 Ambient Sound Mixer']),
      el('div', { class: 'eyebrow' }, ['layer as many as you like \u2014 auto-plays during missions'])
    ]),
    el('div', { class: 'config-hint' }, ['Procedurally generated, no downloads needed. Drag a slider to preview it right now; it\u2019ll auto-play at that mix whenever a mission is running, and pause when you pause.']),
    ...ambientSliders,
    stopPreviewBtn
  ]));

  // --- Data Backup: Export / Import / local snapshot backups -----------------
  const exportBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['\u2B07\uFE0F Export All Data']);
  exportBtn.addEventListener('click', async () => {
    const bundle = await storage.exportAllData();
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `studyverse-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Exported');
  });

  const importInput = el('input', { type: 'file', accept: 'application/json', style: 'display:none' });
  const importBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2B06\uFE0F Import from File']);
  importBtn.addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', async () => {
    const file = importInput.files && importInput.files[0];
    importInput.value = '';
    if (!file) return;
    const choice = await showModal({
      icon: '\u26A0\uFE0F',
      title: 'Replace current data?',
      message: `Importing "${file.name}" will overwrite your current missions, settings, and history. A safety backup of what you have now will be saved first, so you can undo this.`,
      actions: [
        { label: 'Import & Replace', value: 'import', variant: 'danger' },
        { label: 'Cancel', value: 'cancel', variant: 'ghost' }
      ]
    });
    if (choice !== 'import') return;
    try {
      const text = await file.text();
      const bundle = JSON.parse(text);
      await storage.createLocalBackup('Before import');
      await storage.importAllData(bundle);
      showToast('Import complete — reloading\u2026');
      setTimeout(() => window.location.reload(), 700);
    } catch (err) {
      showToast(`Import failed: ${err.message || err}`);
    }
  });

  const createBackupBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\uD83D\uDCBE Back Up Now']);
  const backupListEl = el('div', { class: 'backup-list' }, []);

  async function renderBackupList() {
    const backups = await storage.listLocalBackups();
    if (!backups.length) {
      setChildren(backupListEl, [el('div', { class: 'config-hint' }, ['No local backups yet — they\u2019re created automatically before an import, or any time you click "Back Up Now".'])]);
      return;
    }
    setChildren(backupListEl, backups.map((b) => {
      const dt = new Date(b.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      const restoreBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Restore']);
      const deleteBtn = el('button', { type: 'button', class: 'btn btn-danger btn-sm' }, ['Delete']);
      restoreBtn.addEventListener('click', async () => {
        const choice = await showModal({
          icon: '\u23EA',
          title: 'Restore this backup?',
          message: `This will replace your current data with the snapshot from ${dt}.`,
          actions: [
            { label: 'Restore', value: 'restore', variant: 'danger' },
            { label: 'Cancel', value: 'cancel', variant: 'ghost' }
          ]
        });
        if (choice !== 'restore') return;
        await storage.restoreLocalBackup(b.id);
        showToast('Restored — reloading\u2026');
        setTimeout(() => window.location.reload(), 700);
      });
      deleteBtn.addEventListener('click', async () => {
        await storage.deleteLocalBackup(b.id);
        showToast('Backup deleted');
        renderBackupList();
      });
      return el('div', { class: 'settings-row' }, [
        el('div', {}, [el('div', { class: 'settings-row-label' }, [b.label || 'Snapshot']), el('div', { class: 'settings-row-desc mono' }, [dt])]),
        el('div', { class: 'settings-row-control' }, [restoreBtn, deleteBtn])
      ]);
    }));
  }
  createBackupBtn.addEventListener('click', async () => {
    await storage.createLocalBackup('Manual backup');
    showToast('Backup saved');
    renderBackupList();
  });
  renderBackupList();

  const syncStatusEl = el('div', { class: 'config-hint mono' }, ['Checking sync status\u2026']);
  const syncPushBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2B06\uFE0F Push Settings to Sync']);
  const syncPullBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2B07\uFE0F Pull Settings from Sync']);

  async function refreshSyncStatus() {
    try {
      const record = await new Promise((resolve, reject) => {
        chrome.storage.sync.get('studyverseSync', (result) => {
          if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
          else resolve(result.studyverseSync || null);
        });
      });
      syncStatusEl.textContent = record
        ? `Last synced: ${new Date(record.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
        : 'No synced data yet on this Chrome account.';
    } catch (err) {
      syncStatusEl.textContent = 'Sync unavailable right now.';
    }
  }
  refreshSyncStatus();

  syncPushBtn.addEventListener('click', async () => {
    try {
      await storage.pushConfigToSync();
      showToast('Settings pushed to sync');
      refreshSyncStatus();
    } catch (err) {
      showToast(`Sync push failed: ${err.message || err}`);
    }
  });
  syncPullBtn.addEventListener('click', async () => {
    const choice = await showModal({
      icon: '\u2B07\uFE0F',
      title: 'Pull settings from sync?',
      message: 'This replaces your Classification rules, Settings, and Blocking config on this device with whatever was last pushed from another device. Mission history is never touched.',
      actions: [
        { label: 'Pull & Replace', value: 'pull', variant: 'danger' },
        { label: 'Cancel', value: 'cancel', variant: 'ghost' }
      ]
    });
    if (choice !== 'pull') return;
    try {
      const record = await storage.pullConfigFromSync();
      if (!record) { showToast('Nothing to pull yet'); return; }
      showToast('Pulled from sync — reloading\u2026');
      setTimeout(() => window.location.reload(), 700);
    } catch (err) {
      showToast(`Sync pull failed: ${err.message || err}`);
    }
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDDC4\uFE0F Data Backup']), el('div', { class: 'eyebrow' }, ['export, import, and rolling local snapshots'])]),
    el('div', { class: 'config-hint' }, ['Your data lives only in this browser. Export it to keep a copy elsewhere, or set up local backups as a quick undo.']),
    el('div', { class: 'backup-actions-row' }, [exportBtn, importBtn, importInput, createBackupBtn]),
    backupListEl
  ]));

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83D\uDD01 Cross-Device Sync']), el('div', { class: 'eyebrow' }, ['settings, classification & blocking only \u2014 via your Chrome sign-in'])]),
    el('div', { class: 'config-hint' }, ['Mission history stays local-only and never syncs \u2014 only your rules and preferences follow you to another signed-in Chrome profile.']),
    el('div', { class: 'backup-actions-row' }, [syncPushBtn, syncPullBtn]),
    syncStatusEl
  ]));

  // --- AI Smart Categorization: surface neutral (unclassified) domains you've actually visited ---
  const history = await storage.getHistory();
  const seenDomains = new Map();
  for (const mission of history.slice(-30)) {
    for (const seg of mission.events || []) {
      if (seg.category !== 'neutral') continue;
      seenDomains.set(seg.domain, (seenDomains.get(seg.domain) || 0) + 1);
    }
  }
  const knownRules = new Set([...(classification.productive || []), ...(classification.distracting || [])]);
  const suggestions = Array.from(seenDomains.keys())
    .filter((d) => d && !knownRules.has(d))
    .map((d) => ({ domain: d, guess: suggestCategoryForDomain(d) }))
    .filter((s) => s.guess)
    .slice(0, 6);

  if (suggestions.length) {
    const rows = suggestions.map((s) => {
      const prodBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Productive']);
      const distBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Distracting']);
      async function addTo(listKey) {
        const fresh = await storage.getClassification();
        fresh[listKey] = [...new Set([...(fresh[listKey] || []), s.domain])];
        await storage.setClassification(fresh);
        showToast(`Added ${s.domain}`);
        renderRoute();
      }
      prodBtn.addEventListener('click', () => addTo('productive'));
      distBtn.addEventListener('click', () => addTo('distracting'));
      return el('div', { class: 'settings-row' }, [
        el('div', {}, [
          el('div', { class: 'settings-row-label mono' }, [s.domain]),
          el('div', { class: 'settings-row-desc' }, [`🧠 AI guess: ${s.guess.bucket}`])
        ]),
        el('div', { class: 'settings-row-control' }, [prodBtn, distBtn])
      ]);
    });
    contentRoot.appendChild(el('div', { class: 'panel panel-purple view-section' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🧠 AI Smart Categorization']), el('div', { class: 'eyebrow' }, ['unclassified sites you\u2019ve visited'])]),
      ...rows
    ]));
  }
}

// ---------------------------------------------------------------------------
// View: Blocking (website blocking, categories, schedule, challenge, strict mode)
// ---------------------------------------------------------------------------

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function minutesToTimeInput(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}
function timeInputToMinutes(value) {
  const [h, m] = value.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

async function saveBlocking(blocking) {
  await storage.setBlocking(blocking);
  showToast('Saved');
}

async function renderBlockingView() {
  const blocking = await storage.getBlocking();

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Blocking']),
      el('div', { class: 'view-subtitle' }, ['Block distracting sites by name, category, or schedule. Works independently of missions.'])
    ])
  ]));

  // --- Master enable + mode -------------------------------------------------
  const enabledSwitch = buildSwitch(blocking.enabled, async (checked) => {
    blocking.enabled = checked;
    await saveBlocking(blocking);
  });
  const modeSelect = el('select', { class: 'challenge-select' }, [
    el('option', { value: 'blocklist', selected: blocking.mode === 'blocklist' || undefined }, ['Blocklist — block only what I list']),
    el('option', { value: 'allowlist', selected: blocking.mode === 'allowlist' || undefined }, ['Allowlist — block everything except what I list'])
  ]);
  modeSelect.value = blocking.mode;
  modeSelect.addEventListener('change', async () => {
    blocking.mode = modeSelect.value;
    await saveBlocking(blocking);
  });
  const strictSwitch = buildSwitch(blocking.strictMode, async (checked) => {
    if (checked && !window.confirm('Strict mode removes the unlock challenge entirely — blocked sites stay locked until the schedule ends. Continue?')) {
      strictSwitch.querySelector('input').checked = false;
      return;
    }
    blocking.strictMode = checked;
    await saveBlocking(blocking);
  });
  const settingsForMissionFocus = await storage.getSettings();
  const missionFocusSwitch = buildSwitch(settingsForMissionFocus.autoBlockDuringMissions, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.autoBlockDuringMissions = checked;
    await storage.setSettings(fresh);
    showToast('Saved');
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Master Switch'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Blocking enabled']), el('div', { class: 'settings-row-desc' }, ['Turn the whole blocking engine on or off.'])]),
      el('div', { class: 'settings-row-control' }, [enabledSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Mode']), el('div', { class: 'settings-row-desc' }, ['Blocklist blocks specific sites/categories. Allowlist blocks everything except your list.'])]),
      el('div', { class: 'settings-row-control' }, [modeSelect])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['🔐 Strict mode']), el('div', { class: 'settings-row-desc' }, ['Prevent easy disabling: no unlock challenge, no override — only the schedule window ending lifts a block.'])]),
      el('div', { class: 'settings-row-control' }, [strictSwitch])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['🚀 Auto-block during missions']), el('div', { class: 'settings-row-desc' }, ['Starting a mission automatically blocks social/games/video/shopping/messaging for its duration — works even if the switch above is off.'])]),
      el('div', { class: 'settings-row-control' }, [missionFocusSwitch])
    ])
  ]));

  // --- Site list --------------------------------------------------------------
  const siteListEl = el('div', { class: 'chip-list' });
  const siteInput = el('input', { type: 'text', placeholder: 'e.g. instagram.com' });
  const siteAddBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Add']);

  function renderSiteChips() {
    const chips = blocking.sites.map((rule) => {
      const removeBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Remove ${rule}` }, ['\u00D7']);
      removeBtn.addEventListener('click', async () => {
        blocking.sites = blocking.sites.filter((r) => r !== rule);
        await saveBlocking(blocking);
        renderSiteChips();
      });
      return el('span', { class: 'chip is-distracting' }, [rule, removeBtn]);
    });
    if (!chips.length) chips.push(el('span', { class: 'empty-note' }, [blocking.mode === 'allowlist' ? 'No allowed sites yet — everything will be blocked.' : 'No sites added yet.']));
    setChildren(siteListEl, chips);
  }
  async function addSite() {
    const value = siteInput.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (!value) return;
    if (!blocking.sites.includes(value)) {
      blocking.sites = [...blocking.sites, value];
      await saveBlocking(blocking);
      renderSiteChips();
    }
    siteInput.value = '';
    siteInput.focus();
  }
  siteAddBtn.addEventListener('click', addSite);
  siteInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addSite(); } });
  renderSiteChips();

  contentRoot.appendChild(el('div', { class: 'panel panel-cyan view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, [blocking.mode === 'allowlist' ? 'Allowed Sites' : 'Blocked Sites'])]),
    siteListEl,
    el('div', { class: 'chip-add-row' }, [siteInput, siteAddBtn])
  ]));

  // --- Categories (blocklist mode only) ---------------------------------------
  if (blocking.mode !== 'allowlist') {
    const categoryRows = Object.keys(CATEGORY_SITES).map((key) => {
      const checked = blocking.categories.includes(key);
      const sw = buildSwitch(checked, async (isChecked) => {
        blocking.categories = isChecked
          ? [...new Set([...blocking.categories, key])]
          : blocking.categories.filter((c) => c !== key);
        await saveBlocking(blocking);
      });
      return el('div', { class: 'settings-row' }, [
        el('div', {}, [
          el('div', { class: 'settings-row-label' }, [CATEGORY_LABELS[key] || key]),
          el('div', { class: 'settings-row-desc mono' }, [CATEGORY_SITES[key].slice(0, 4).join(', ') + (CATEGORY_SITES[key].length > 4 ? '…' : '')])
        ]),
        el('div', { class: 'settings-row-control' }, [sw])
      ]);
    });
    contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Block Categories'])]),
      ...categoryRows
    ]));
  }

  // --- Schedule -----------------------------------------------------------
  const schedSwitch = buildSwitch(blocking.schedule.enabled, async (checked) => {
    blocking.schedule.enabled = checked;
    await saveBlocking(blocking);
  });
  const startInput = el('input', { type: 'time', value: minutesToTimeInput(blocking.schedule.startMinutes) });
  const endInput = el('input', { type: 'time', value: minutesToTimeInput(blocking.schedule.endMinutes) });
  startInput.addEventListener('change', async () => { blocking.schedule.startMinutes = timeInputToMinutes(startInput.value); await saveBlocking(blocking); });
  endInput.addEventListener('change', async () => { blocking.schedule.endMinutes = timeInputToMinutes(endInput.value); await saveBlocking(blocking); });

  const dayToggles = DAY_LABELS.map((label, idx) => {
    const btn = el('button', { type: 'button', class: `day-toggle${blocking.schedule.days.includes(idx) ? ' is-active' : ''}` }, [label]);
    btn.addEventListener('click', async () => {
      blocking.schedule.days = blocking.schedule.days.includes(idx)
        ? blocking.schedule.days.filter((d) => d !== idx)
        : [...blocking.schedule.days, idx].sort();
      btn.classList.toggle('is-active');
      await saveBlocking(blocking);
    });
    return btn;
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Scheduled Blocking'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Only block during these hours']), el('div', { class: 'settings-row-desc' }, ['Off = blocking applies all day whenever enabled.'])]),
      el('div', { class: 'settings-row-control' }, [schedSwitch])
    ]),
    el('div', { class: 'day-toggle-row' }, dayToggles),
    el('div', { class: 'time-range-row' }, [
      el('label', {}, ['From ', startInput]),
      el('label', {}, ['To ', endInput])
    ])
  ]));

  // --- Unlock challenge -----------------------------------------------------
  const typeSelect = el('select', { class: 'challenge-select' }, [
    el('option', { value: CHALLENGE_TYPE.NONE }, ['None — one-click temporary unlock']),
    el('option', { value: CHALLENGE_TYPE.TYPING }, ['Typing challenge']),
    el('option', { value: CHALLENGE_TYPE.MATH }, ['Math challenge']),
    el('option', { value: CHALLENGE_TYPE.CAPTCHA }, ['Captcha']),
    el('option', { value: CHALLENGE_TYPE.PASSWORD }, ['Password'])
  ]);
  typeSelect.value = blocking.challenge.type;
  typeSelect.addEventListener('change', async () => {
    blocking.challenge.type = typeSelect.value;
    await saveBlocking(blocking);
    renderRoute();
  });

  const overrideInput = el('input', { type: 'number', min: 1, max: 60, value: blocking.challenge.overrideMinutes });
  overrideInput.addEventListener('change', async () => {
    blocking.challenge.overrideMinutes = Math.max(1, Number(overrideInput.value) || 5);
    await saveBlocking(blocking);
  });

  const challengeExtraRows = [];
  if (blocking.challenge.type === CHALLENGE_TYPE.TYPING) {
    const phraseInput = el('input', { type: 'text', value: blocking.challenge.typingPhrase });
    const countInput = el('input', { type: 'number', min: 1, max: 100, value: blocking.challenge.typingCount });
    phraseInput.addEventListener('change', async () => { blocking.challenge.typingPhrase = phraseInput.value || 'I choose productivity.'; await saveBlocking(blocking); });
    countInput.addEventListener('change', async () => { blocking.challenge.typingCount = Math.max(1, Number(countInput.value) || 20); await saveBlocking(blocking); });
    challengeExtraRows.push(
      el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Phrase'])]), el('div', { class: 'settings-row-control' }, [phraseInput])]),
      el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Repeat count'])]), el('div', { class: 'settings-row-control' }, [countInput])])
    );
  }
  if (blocking.challenge.type === CHALLENGE_TYPE.PASSWORD) {
    const pwInput = el('input', { type: 'text', placeholder: 'Set unlock password', value: blocking.challenge.password });
    pwInput.addEventListener('change', async () => { blocking.challenge.password = pwInput.value; await saveBlocking(blocking); });
    challengeExtraRows.push(
      el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Password']), el('div', { class: 'settings-row-desc' }, ['Shown in plain text here — this is local device storage, not a security boundary against you.'])]), el('div', { class: 'settings-row-control' }, [pwInput])])
    );
  }

  contentRoot.appendChild(el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Unlock Challenge'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Challenge type']), el('div', { class: 'settings-row-desc' }, ['What you have to do to temporarily unlock a blocked site. Ignored when strict mode is on.'])]),
      el('div', { class: 'settings-row-control' }, [typeSelect])
    ]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Unlock duration']), el('div', { class: 'settings-row-desc' }, ['How long a successful unlock lasts before re-locking.'])]),
      el('div', { class: 'settings-row-control' }, [overrideInput, el('span', { class: 'eyebrow' }, ['min'])])
    ]),
    ...challengeExtraRows
  ]));

  // --- Active overrides ---------------------------------------------------
  const now = Date.now();
  const activeOverrides = Object.entries(blocking.overrides || {}).filter(([, until]) => until > now);
  if (activeOverrides.length) {
    contentRoot.appendChild(el('div', { class: 'panel panel-aqua view-section' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Active Temporary Unlocks'])]),
      ...activeOverrides.map(([dom, until]) => el('div', { class: 'settings-row' }, [
        el('div', { class: 'mono' }, [dom]),
        el('div', { class: 'settings-row-desc' }, [`unlocked until ${new Date(until).toLocaleTimeString()}`])
      ]))
    ]));
  }
}

// ---------------------------------------------------------------------------
// View: Progress (gamification — XP, level, coins, streaks, badges, challenges)
// ---------------------------------------------------------------------------

async function renderProgressView() {
  const gamification = await storage.getGamification();
  const history = await storage.getHistory();
  const { level, xpIntoLevel, xpForNextLevel } = levelFromXp(gamification.xp);
  const pct = xpForNextLevel ? (xpIntoLevel / xpForNextLevel) * 100 : 0;

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Progress']),
      el('div', { class: 'view-subtitle' }, ['XP, streaks, badges, and challenges — all earned from real completed missions.'])
    ])
  ]));

  const ring = createRing({ size: 128, strokeWidth: 12 });
  ring.setProgress(pct, '--accent-cyan');
  const ringWrap = el('div', { class: 'progress-ring-wrap' }, [
    ring.svg,
    el('div', { class: 'progress-ring-label' }, [
      el('div', { class: 'progress-ring-level' }, [`Lv ${level}`]),
      el('div', { class: 'progress-ring-sub' }, [`${xpIntoLevel} / ${xpForNextLevel} XP`])
    ])
  ]);

  contentRoot.appendChild(el('div', { class: 'panel view-section progress-hero' }, [
    ringWrap,
    el('div', { class: 'progress-stat-grid stagger-in' }, [
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [String(gamification.xp)]), el('div', { class: 'progress-stat-label' }, ['Total XP'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [`🪙 ${gamification.coins}`]), el('div', { class: 'progress-stat-label' }, ['Coins'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [`🔥 ${gamification.focusStreakDays}`]), el('div', { class: 'progress-stat-label' }, ['Day Streak'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [`\uD83C\uDFC6 ${gamification.bestFocusStreakDays || 0}`]), el('div', { class: 'progress-stat-label' }, ['Longest Streak'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [`${gamification.badges.length}/${BADGES.length}`]), el('div', { class: 'progress-stat-label' }, ['Badges'])])
    ])
  ]));

  // --- Badges ---------------------------------------------------------------
  const unlockedIds = new Set(gamification.badges.map((b) => b.id));
  const badgeTiles = BADGES.map((badge) => {
    const unlocked = unlockedIds.has(badge.id);
    return el('div', { class: `badge-tile${unlocked ? ' is-unlocked' : ''}` }, [
      el('div', { class: 'badge-emoji' }, [unlocked ? badge.emoji : '🔒']),
      el('div', { class: 'badge-label' }, [badge.label]),
      el('div', { class: 'badge-desc' }, [badge.desc])
    ]);
  });
  contentRoot.appendChild(el('div', { class: 'panel panel-purple view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Achievements'])]),
    el('div', { class: 'badge-grid stagger-in' }, badgeTiles)
  ]));

  // --- Challenges -------------------------------------------------------------
  const activeInstances = gamification.challenges || [];
  const evaluated = activeInstances.map((inst) => ({ inst, result: evaluateChallenge(inst, history) }));
  const runningTemplateIds = new Set(evaluated.filter((e) => e.result.status === 'active').map((e) => e.inst.templateId));

  const challengeRows = evaluated.map(({ inst, result }) => {
    const template = CHALLENGE_TEMPLATES.find((t) => t.id === inst.templateId);
    if (!template) return null;
    const statusLabel = { active: `Day ${result.daysElapsed}/${result.daysTarget}`, completed: '✅ Completed!', failed: '❌ Broken' }[result.status] || '';
    return el('div', { class: `challenge-row is-${result.status}` }, [
      el('div', {}, [
        el('div', { class: 'settings-row-label' }, [`${template.emoji} ${template.label}`]),
        el('div', { class: 'settings-row-desc' }, [statusLabel])
      ]),
      el('div', { class: 'challenge-progress-bar' }, [el('div', { class: 'challenge-progress-fill', style: `width:${Math.round(result.progressPct)}%` })])
    ]);
  }).filter(Boolean);

  const availableTemplates = CHALLENGE_TEMPLATES.filter((t) => !runningTemplateIds.has(t.id));
  const startButtons = availableTemplates.map((template) => {
    const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [`+ ${template.emoji} ${template.label}`]);
    btn.addEventListener('click', async () => {
      const fresh = await storage.getGamification();
      fresh.challenges = [...(fresh.challenges || []), { templateId: template.id, startedAt: Date.now() }];
      await storage.setGamification(fresh);
      showToast('Challenge started');
      renderRoute();
    });
    return btn;
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Challenges'])]),
    challengeRows.length ? el('div', { class: 'challenge-list' }, challengeRows) : el('div', { class: 'empty-note' }, ['No active challenges yet.']),
    el('div', { class: 'challenge-start-row' }, startButtons)
  ]));
}

// ---------------------------------------------------------------------------
// View: Virtual Study Room — furniture unlocked by real progress, placed
// per-slot. Nothing here is purchasable or random; every item's unlock
// condition is checked live against gamification + history each render.
// ---------------------------------------------------------------------------

async function renderRoomView() {
  const [gamification, history, room] = await Promise.all([
    storage.getGamification(), storage.getHistory(), storage.getRoom()
  ]);
  const stats = computeUnlockStats(gamification, history);
  const catalog = getAnnotatedCatalog(stats);
  const progress = computeUnlockProgress(stats);

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Study Room']),
      el('div', { class: 'view-subtitle' }, ['Furnishes itself as you actually study — every piece here was earned, not bought.'])
    ]),
    el('div', { class: 'eyebrow' }, [`${progress.unlocked} / ${progress.total} items unlocked`])
  ]));

  // --- The room itself: a simple layered scene, one tile per slot ------------
  const roomScene = el('div', { class: 'room-scene' });
  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section room-scene-panel' }, [roomScene]));

  // --- Inventory: every item, grouped by slot, click to place/swap/remove ----
  const inventoryGrid = el('div', { class: 'room-inventory-grid' });
  contentRoot.appendChild(el('div', { class: 'panel view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\uD83C\uDF9E\uFE0F Furniture Catalog']), el('div', { class: 'eyebrow' }, ['tap an unlocked item to place or remove it'])]),
    inventoryGrid
  ]));

  async function persistAndRerender(nextRoom) {
    await storage.setRoom(nextRoom);
    renderRoute();
  }

  function renderScene(currentRoom) {
    const tiles = ROOM_SLOTS.map((slot) => {
      const itemId = currentRoom.placed[slot.id];
      const item = itemId ? catalog.find((c) => c.id === itemId) : null;
      return el('div', { class: `room-slot-tile${item ? ' is-filled' : ''}`, title: item ? item.label : `${slot.label} (empty)` }, [
        el('div', { class: 'room-slot-emoji' }, [item ? item.emoji : '\u00B7']),
        el('div', { class: 'room-slot-label' }, [item ? item.label : slot.label])
      ]);
    });
    setChildren(roomScene, tiles);
  }

  function renderInventory(currentRoom) {
    const cards = catalog.map((item) => {
      const isPlaced = currentRoom.placed[item.slot] === item.id;
      const card = el('div', {
        class: `room-item-card${item.unlocked ? '' : ' is-locked'}${isPlaced ? ' is-placed' : ''}`,
        title: item.unlocked ? (isPlaced ? 'Placed \u2014 tap to remove' : 'Tap to place') : describeUnlock(item)
      }, [
        el('div', { class: 'room-item-emoji' }, [item.unlocked ? item.emoji : '\uD83D\uDD12']),
        el('div', { class: 'room-item-label' }, [item.label]),
        el('div', { class: 'room-item-sub' }, [item.unlocked ? (isPlaced ? '\u2713 Placed' : 'Tap to place') : describeUnlock(item)])
      ]);
      if (item.unlocked) {
        card.addEventListener('click', async () => {
          const next = togglePlacement(currentRoom, item);
          await persistAndRerender(next);
        });
      }
      return card;
    });
    setChildren(inventoryGrid, cards);
  }

  renderScene(room);
  renderInventory(room);
}

// ---------------------------------------------------------------------------
// View: Insights (heatmap, week/month comparison, forecast, lifetime stats)
// ---------------------------------------------------------------------------

function buildHeatmapGrid(heatmap) {
  // Lay cells into week columns (7 rows, Sun-Sat) like a GitHub contribution graph.
  const { cells } = heatmap;
  const firstDow = new Date(cells[0].date).getDay();
  const padded = Array(firstDow).fill(null).concat(cells);
  const weekCount = Math.ceil(padded.length / 7);

  const grid = el('div', { class: 'heatmap-grid', style: `grid-template-columns: repeat(${weekCount}, 1fr);` });
  for (let col = 0; col < weekCount; col++) {
    const colEl = el('div', { class: 'heatmap-col' });
    for (let row = 0; row < 7; row++) {
      const cell = padded[col * 7 + row];
      if (!cell) { colEl.appendChild(el('div', { class: 'heatmap-cell is-empty' })); continue; }
      const title = `${cell.date}: ${formatDuration(cell.focusedMs, { short: true })} focused, ${cell.missionCount} mission(s)`;
      colEl.appendChild(el('div', { class: `heatmap-cell level-${cell.level}`, title }));
    }
    grid.appendChild(colEl);
  }
  return grid;
}

function buildComparisonBars(label, current, previous, deltaPct) {
  const maxMs = Math.max(current.focusedMs, previous.focusedMs, 1);
  const curPct = (current.focusedMs / maxMs) * 100;
  const prevPct = (previous.focusedMs / maxMs) * 100;
  const deltaLabel = deltaPct === null ? 'no prior data' : `${deltaPct >= 0 ? '+' : ''}${Math.round(deltaPct)}% vs previous`;
  const deltaClass = deltaPct === null ? '' : (deltaPct >= 0 ? 'is-positive' : 'is-negative');

  return el('div', { class: 'compare-block' }, [
    el('div', { class: 'panel-title' }, [label]),
    el('div', { class: 'compare-bar-row' }, [
      el('div', { class: 'compare-bar-label' }, ['This period']),
      el('div', { class: 'compare-bar-track' }, [el('div', { class: 'compare-bar-fill is-current', style: `width:${curPct}%` })]),
      el('div', { class: 'compare-bar-value mono' }, [formatDuration(current.focusedMs, { short: true })])
    ]),
    el('div', { class: 'compare-bar-row' }, [
      el('div', { class: 'compare-bar-label' }, ['Previous']),
      el('div', { class: 'compare-bar-track' }, [el('div', { class: 'compare-bar-fill is-previous', style: `width:${prevPct}%` })]),
      el('div', { class: 'compare-bar-value mono' }, [formatDuration(previous.focusedMs, { short: true })])
    ]),
    el('div', { class: `compare-delta ${deltaClass}` }, [deltaLabel])
  ]);
}

async function renderInsightsView() {
  const history = await storage.getHistory();

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Insights']),
      el('div', { class: 'view-subtitle' }, ['Longer-range patterns: activity heatmap, period comparisons, and a screen-time forecast.'])
    ])
  ]));

  if (!history.length) {
    contentRoot.appendChild(el('div', { class: 'panel panel-cyan view-section' }, ['Complete a few missions first — insights need history to work with.']));
    return;
  }

  // --- Lifetime stats ---------------------------------------------------------
  const lifetime = computeLifetimeStats(history);
  contentRoot.appendChild(el('div', { class: 'analytics-summary-grid view-section stagger-in' }, [
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Lifetime Focus']), el('div', { class: 'mono' }, [formatDuration(lifetime.totalFocusedMs, { short: true })])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Lifetime Distracted']), el('div', { class: 'mono' }, [formatDuration(lifetime.totalDistractedMs, { short: true })])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Total Missions']), el('div', { class: 'mono' }, [String(lifetime.totalMissions)])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Active Days']), el('div', { class: 'mono' }, [String(lifetime.daysActive)])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Avg Daily Focus']), el('div', { class: 'mono' }, [formatDuration(lifetime.avgDailyFocusedMs, { short: true })])]),
    el('div', { class: 'analytics-summary-tile panel' }, [el('div', { class: 'eyebrow' }, ['Avg Daily Distracted']), el('div', { class: 'mono' }, [formatDuration(lifetime.avgDailyDistractedMs, { short: true })])])
  ]));

  // --- Heatmap ------------------------------------------------------------
  const heatmap = computeHeatmap(history, 182);
  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Focus Heatmap']), el('div', { class: 'eyebrow' }, ['last 26 weeks'])]),
    buildHeatmapGrid(heatmap),
    el('div', { class: 'heatmap-legend' }, ['Less', ...[0, 1, 2, 3, 4].map((lvl) => el('div', { class: `heatmap-cell level-${lvl}` })), 'More'])
  ]));

  // --- Week / Month comparison ----------------------------------------------
  const weekCmp = computeWeekComparison(history);
  const monthCmp = computeMonthComparison(history);
  contentRoot.appendChild(el('div', { class: 'compare-grid view-section' }, [
    el('div', { class: 'panel' }, [buildComparisonBars('This Week vs Last Week', weekCmp.thisWeek, weekCmp.lastWeek, weekCmp.deltaPct)]),
    el('div', { class: 'panel' }, [buildComparisonBars('This Month vs Last Month', monthCmp.thisMonth, monthCmp.lastMonth, monthCmp.deltaPct)])
  ]));

  // --- Forecast -------------------------------------------------------------
  const forecast = computeDistractionForecast(history);
  if (forecast) {
    contentRoot.appendChild(el('div', { class: 'panel view-section forecast-panel' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Screen-Time Forecast'])]),
      el('div', { class: 'forecast-body' }, [
        el('span', { class: 'forecast-emoji' }, [forecast.emoji]),
        el('span', {}, [
          'At your current pace, you\u2019ll spend roughly ',
          el('span', { class: 'forecast-highlight mono' }, [`${Math.round(forecast.projectedYearlyHours)} hours/year`]),
          ` on ${forecast.label} — based on the last ${forecast.activeDays} active day(s).`
        ])
      ])
    ]));
  }

  // --- Peak Productivity Hours ------------------------------------------------
  const peakHours = computePeakHours(history);
  const peakBars = peakHours.map((h) => {
    const label = h.hour === 0 ? '12a' : h.hour < 12 ? `${h.hour}a` : h.hour === 12 ? '12p' : `${h.hour - 12}p`;
    return el('div', { class: 'peak-hour-col', title: `${label}: ${formatDuration(h.ms, { short: true })} focused` }, [
      el('div', { class: 'peak-hour-bar', style: `height:${Math.max(3, h.pctOfPeak)}%` }),
      el('div', { class: 'peak-hour-label' }, [h.hour % 3 === 0 ? label : ''])
    ]);
  });
  contentRoot.appendChild(el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Peak Productivity Hours']), el('div', { class: 'eyebrow' }, ['by hour of day'])]),
    el('div', { class: 'peak-hour-chart' }, peakBars)
  ]));

  // --- Category Distribution ---------------------------------------------------
  const dist = computeCategoryDistribution(history);
  if (dist.totalMs > 0) {
    const circumference = 2 * Math.PI * 52;
    const productiveLen = (dist.productivePct / 100) * circumference;
    const distractingLen = (dist.distractingPct / 100) * circumference;
    const neutralLen = (dist.neutralPct / 100) * circumference;
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 140 140');
    svg.setAttribute('class', 'donut-svg');
    const ring = (offset, len, color) => {
      const c = document.createElementNS(svgNs, 'circle');
      c.setAttribute('cx', '70'); c.setAttribute('cy', '70'); c.setAttribute('r', '52');
      c.setAttribute('fill', 'none'); c.setAttribute('stroke', color); c.setAttribute('stroke-width', '16');
      c.setAttribute('stroke-dasharray', `${len} ${circumference - len}`);
      c.setAttribute('stroke-dashoffset', String(-offset));
      c.setAttribute('transform', 'rotate(-90 70 70)');
      return c;
    };
    let cursor = 0;
    svg.appendChild(ring(cursor, productiveLen, 'var(--cat-productive)')); cursor += productiveLen;
    svg.appendChild(ring(cursor, distractingLen, 'var(--cat-distracting)')); cursor += distractingLen;
    svg.appendChild(ring(cursor, neutralLen, 'var(--text-dim)'));

    contentRoot.appendChild(el('div', { class: 'panel view-section donut-panel' }, [
      el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Time by Category'])]),
      el('div', { class: 'donut-row' }, [
        svg,
        el('div', { class: 'donut-legend' }, [
          el('div', { class: 'donut-legend-item' }, [el('span', { class: 'donut-dot', style: 'background:var(--cat-productive)' }), `Productive — ${Math.round(dist.productivePct)}% (${formatDuration(dist.productiveMs, { short: true })})`]),
          el('div', { class: 'donut-legend-item' }, [el('span', { class: 'donut-dot', style: 'background:var(--cat-distracting)' }), `Distracting — ${Math.round(dist.distractingPct)}% (${formatDuration(dist.distractingMs, { short: true })})`]),
          el('div', { class: 'donut-legend-item' }, [el('span', { class: 'donut-dot', style: 'background:var(--text-dim)' }), `Neutral — ${Math.round(dist.neutralPct)}% (${formatDuration(dist.neutralMs, { short: true })})`])
        ])
      ])
    ]));
  }
}

// ---------------------------------------------------------------------------
// View: Student (Study Mode, subjects/study hours, CGPA, assignments, exam mode)
// ---------------------------------------------------------------------------

async function saveStudent(student) {
  await storage.setStudent(student);
  showToast('Saved');
}

function formatMinutes(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

async function renderStudentView() {
  const student = await storage.getStudent();

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Student']),
      el('div', { class: 'view-subtitle' }, ['Study Mode, subject hours, CGPA goals, and assignments.'])
    ])
  ]));

  // --- Study Mode ------------------------------------------------------------
  const studyModeSwitch = buildSwitch(student.studyModeEnabled, async (checked) => {
    student.studyModeEnabled = checked;
    await saveStudent(student);
  });
  contentRoot.appendChild(el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🎓 Study Mode'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [
        el('div', { class: 'settings-row-label' }, ['Enable Study Mode']),
        el('div', { class: 'settings-row-desc' }, ['Auto-blocks social/games/video/shopping/messaging, always allows LeetCode, Codeforces, GeeksforGeeks, GitHub, Stack Overflow, MDN, Wikipedia. Works independently of the Blocking tab.'])
      ]),
      el('div', { class: 'settings-row-control' }, [studyModeSwitch])
    ]),
    el('div', { class: 'study-mode-legend' }, [
      el('div', {}, [el('span', { class: 'eyebrow' }, ['Blocks: ']), STUDY_MODE_BLOCK_CATEGORIES.map((c) => CATEGORY_LABELS[c]).join(', ')]),
      el('div', {}, [el('span', { class: 'eyebrow' }, ['Always allows: ']), STUDY_MODE_ALLOW_SITES.join(', ')])
    ])
  ]));

  // --- Exam mode --------------------------------------------------------------
  const examSwitch = buildSwitch(student.examMode.enabled, async (checked) => {
    student.examMode.enabled = checked;
    await saveStudent(student);
  });
  const examDateInput = el('input', { type: 'date', value: student.examMode.examDate || '' });
  const examSubjectInput = el('input', { type: 'text', placeholder: 'Subject (e.g. DBMS)', value: student.examMode.subject || '' });
  examDateInput.addEventListener('change', async () => { student.examMode.examDate = examDateInput.value; await saveStudent(student); });
  examSubjectInput.addEventListener('change', async () => { student.examMode.subject = examSubjectInput.value; await saveStudent(student); });

  const daysLeft = student.examMode.examDate ? Math.ceil((new Date(student.examMode.examDate).getTime() - Date.now()) / 86400000) : null;

  contentRoot.appendChild(el('div', { class: 'panel panel-aqua view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['📅 Exam Mode'])]),
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['Exam Mode active']), el('div', { class: 'settings-row-desc' }, ['Same distraction blocking as Study Mode, with a countdown to keep the deadline visible.'])]),
      el('div', { class: 'settings-row-control' }, [examSwitch])
    ]),
    el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Subject'])]), el('div', { class: 'settings-row-control' }, [examSubjectInput])]),
    el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Exam date'])]), el('div', { class: 'settings-row-control' }, [examDateInput])]),
    daysLeft !== null ? el('div', { class: 'exam-countdown' }, [daysLeft >= 0 ? `⏳ ${daysLeft} day(s) left` : 'Exam date has passed']) : null
  ].filter(Boolean)));

  // --- Subjects / study hours ---------------------------------------------
  const subjectListEl = el('div', { class: 'subject-list' });
  const subjectNameInput = el('input', { type: 'text', placeholder: 'Subject name (e.g. DBMS)' });
  const subjectHoursInput = el('input', { type: 'number', placeholder: 'Target hrs/week', min: 1, style: 'width:120px;' });
  const subjectAddBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Add subject']);

  function renderSubjects() {
    const rows = student.subjects.map((subject) => {
      const targetMins = (subject.targetHoursPerWeek || 0) * 60;
      const pct = targetMins ? Math.min(100, (subject.loggedMinutes / targetMins) * 100) : 0;
      const addBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+30m']);
      const removeBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Remove ${subject.name}` }, ['\u00D7']);
      addBtn.addEventListener('click', async () => {
        subject.loggedMinutes = (subject.loggedMinutes || 0) + 30;
        await saveStudent(student);
        renderSubjects();
      });
      removeBtn.addEventListener('click', async () => {
        student.subjects = student.subjects.filter((s) => s.id !== subject.id);
        await saveStudent(student);
        renderSubjects();
      });
      return el('div', { class: 'subject-row' }, [
        el('div', { class: 'subject-row-top' }, [
          el('div', { class: 'settings-row-label' }, [subject.name]),
          el('div', { class: 'subject-row-actions' }, [addBtn, removeBtn])
        ]),
        el('div', { class: 'compare-bar-track' }, [el('div', { class: 'compare-bar-fill is-current', style: `width:${pct}%` })]),
        el('div', { class: 'settings-row-desc mono' }, [`${formatMinutes(subject.loggedMinutes || 0)} / ${subject.targetHoursPerWeek || 0}h target this week`])
      ]);
    });
    if (!rows.length) rows.push(el('div', { class: 'empty-note' }, ['No subjects yet — add one below.']));
    setChildren(subjectListEl, rows);
  }
  subjectAddBtn.addEventListener('click', async () => {
    const name = subjectNameInput.value.trim();
    if (!name) return;
    student.subjects = [...student.subjects, { id: crypto.randomUUID(), name, targetHoursPerWeek: Number(subjectHoursInput.value) || 5, loggedMinutes: 0 }];
    await saveStudent(student);
    subjectNameInput.value = '';
    subjectHoursInput.value = '';
    renderSubjects();
  });
  renderSubjects();

  contentRoot.appendChild(el('div', { class: 'panel panel-purple view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['📚 Study Hours by Subject'])]),
    subjectListEl,
    el('div', { class: 'chip-add-row' }, [subjectNameInput, subjectHoursInput, subjectAddBtn])
  ]));

  // --- CGPA -----------------------------------------------------------------
  const currentCgpaInput = el('input', { type: 'number', step: '0.01', min: 0, max: 10, placeholder: 'e.g. 8.2', value: student.currentCgpa ?? '' });
  const cgpaGoalInput = el('input', { type: 'number', step: '0.01', min: 0, max: 10, placeholder: 'e.g. 9.0', value: student.cgpaGoal ?? '' });
  currentCgpaInput.addEventListener('change', async () => { student.currentCgpa = currentCgpaInput.value ? Number(currentCgpaInput.value) : null; await saveStudent(student); });
  cgpaGoalInput.addEventListener('change', async () => { student.cgpaGoal = cgpaGoalInput.value ? Number(cgpaGoalInput.value) : null; await saveStudent(student); });

  const gap = (student.currentCgpa !== null && student.cgpaGoal !== null) ? (student.cgpaGoal - student.currentCgpa) : null;

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🎯 CGPA Goal Tracker'])]),
    el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Current CGPA'])]), el('div', { class: 'settings-row-control' }, [currentCgpaInput])]),
    el('div', { class: 'settings-row' }, [el('div', {}, [el('div', { class: 'settings-row-label' }, ['Goal CGPA'])]), el('div', { class: 'settings-row-control' }, [cgpaGoalInput])]),
    gap !== null ? el('div', { class: `exam-countdown ${gap <= 0 ? 'is-positive' : ''}` }, [gap <= 0 ? '🎉 Goal met or exceeded!' : `Need +${gap.toFixed(2)} to hit your goal`]) : null
  ].filter(Boolean)));

  // --- Assignments ------------------------------------------------------------
  const assignmentListEl = el('div', { class: 'assignment-list' });
  const assignTitleInput = el('input', { type: 'text', placeholder: 'Assignment title' });
  const assignSubjectInput = el('input', { type: 'text', placeholder: 'Subject', style: 'width:120px;' });
  const assignDueInput = el('input', { type: 'date' });
  const assignAddBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['+ Add']);

  function renderAssignments() {
    const sorted = [...student.assignments].sort((a, b) => (a.done - b.done) || (a.dueDate || '').localeCompare(b.dueDate || ''));
    const rows = sorted.map((a) => {
      const checkbox = el('input', { type: 'checkbox' });
      checkbox.checked = a.done;
      checkbox.addEventListener('change', async () => { a.done = checkbox.checked; await saveStudent(student); renderAssignments(); });
      const removeBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Remove ${a.title}` }, ['\u00D7']);
      removeBtn.addEventListener('click', async () => { student.assignments = student.assignments.filter((x) => x.id !== a.id); await saveStudent(student); renderAssignments(); });
      const overdue = !a.done && a.dueDate && new Date(a.dueDate).getTime() < Date.now();
      return el('div', { class: `assignment-row${a.done ? ' is-done' : ''}${overdue ? ' is-overdue' : ''}` }, [
        checkbox,
        el('div', { class: 'assignment-info' }, [
          el('div', { class: 'settings-row-label' }, [a.title]),
          el('div', { class: 'settings-row-desc' }, [`${a.subject || 'General'} \u2014 due ${a.dueDate || 'no date'}${overdue ? ' (overdue)' : ''}`])
        ]),
        removeBtn
      ]);
    });
    if (!rows.length) rows.push(el('div', { class: 'empty-note' }, ['No assignments tracked yet.']));
    setChildren(assignmentListEl, rows);
  }
  assignAddBtn.addEventListener('click', async () => {
    const title = assignTitleInput.value.trim();
    if (!title) return;
    student.assignments = [...student.assignments, { id: crypto.randomUUID(), title, subject: assignSubjectInput.value.trim(), dueDate: assignDueInput.value || null, done: false }];
    await saveStudent(student);
    assignTitleInput.value = ''; assignSubjectInput.value = ''; assignDueInput.value = '';
    renderAssignments();
  });
  renderAssignments();

  contentRoot.appendChild(el('div', { class: 'panel panel-cyan view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['📝 Assignment Reminders'])]),
    assignmentListEl,
    el('div', { class: 'chip-add-row' }, [assignTitleInput, assignSubjectInput, assignDueInput, assignAddBtn])
  ]));
}

// ---------------------------------------------------------------------------
// View: AI Insights (rule-based coach, weekly review, goal planner, block suggestions)
// ---------------------------------------------------------------------------

async function renderAiView() {
  const [history, currentMission, blocking] = await Promise.all([
    storage.getHistory(), storage.getCurrentMission(), storage.getBlocking()
  ]);

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['AI Insights']),
      el('div', { class: 'view-subtitle' }, ['Generated locally from your real mission data — no external API, no data leaves your device.'])
    ])
  ]));

  // --- AI Coach ---------------------------------------------------------------
  const coach = generateDailyCoachInsight(history, currentMission);
  contentRoot.appendChild(el('div', { class: 'panel view-section ai-card' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🧠 AI Productivity Coach'])]),
    coach.hasData
      ? el('div', {}, [
          el('div', { class: 'ai-today-list' }, coach.lines.map((l) => el('div', { class: 'ai-today-row mono' }, [l]))),
          el('div', { class: 'ai-suggestion' }, [`💡 ${coach.suggestion}`])
        ])
      : el('div', { class: 'empty-note' }, [coach.suggestion])
  ]));

  // --- AI Weekly Review ---------------------------------------------------------
  const review = generateWeeklyReview(history);
  contentRoot.appendChild(el('div', { class: 'panel view-section ai-card' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['📋 AI Weekly Review'])]),
    el('div', { class: 'ai-narrative' }, [review.narrative])
  ]));

  // --- AI Block Suggestions -------------------------------------------------
  const suggestions = generateBlockSuggestions(history, blocking);
  const suggestionRows = suggestions.map((s) => {
    const addBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Block it']);
    addBtn.addEventListener('click', async () => {
      const fresh = await storage.getBlocking();
      if (!fresh.sites.includes(s.domain)) fresh.sites = [...fresh.sites, s.domain];
      await storage.setBlocking(fresh);
      showToast(`Added ${s.domain} to block list`);
      renderRoute();
    });
    return el('div', { class: 'settings-row' }, [
      el('div', {}, [
        el('div', { class: 'settings-row-label mono' }, [s.domain]),
        el('div', { class: 'settings-row-desc' }, [`${s.visits} visits, ${formatDuration(s.ms, { short: true })} this week`])
      ]),
      el('div', { class: 'settings-row-control' }, [addBtn])
    ]);
  });
  contentRoot.appendChild(el('div', { class: 'panel view-section ai-card' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🚫 AI Block Suggestions'])]),
    suggestionRows.length ? el('div', {}, suggestionRows) : el('div', { class: 'empty-note' }, ['No frequent-visit distractions detected this week.'])
  ]));

  // --- AI Goal Planner -------------------------------------------------------
  const goalInput = el('input', { type: 'text', placeholder: 'e.g. "I want to crack GSoC" or "AKTU exam prep"' });
  const planBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['Generate plan']);
  const planOutput = el('div', { class: 'ai-plan-output' });

  planBtn.addEventListener('click', () => {
    const text = goalInput.value.trim();
    if (!text) return;
    const plan = generateGoalPlan(text);
    const applyBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Apply to Blocking']);
    applyBtn.addEventListener('click', async () => {
      const fresh = await storage.getBlocking();
      fresh.enabled = true;
      fresh.mode = 'blocklist';
      fresh.categories = [...new Set([...fresh.categories, ...plan.blockCategories])];
      await storage.setBlocking(fresh);
      showToast('Plan applied to Blocking');
    });
    setChildren(planOutput, [
      el('div', { class: 'ai-plan-title' }, [`📌 ${plan.label}`]),
      el('div', { class: 'settings-row-desc' }, [plan.scheduleNote]),
      el('div', { class: 'ai-plan-row' }, [el('span', { class: 'eyebrow' }, ['Daily goal: ']), `${plan.dailyGoalMinutes} min`]),
      el('div', { class: 'ai-plan-row' }, [el('span', { class: 'eyebrow' }, ['Block: ']), plan.blockCategoryLabels.join(', ') || 'none']),
      plan.allowedSites.length ? el('div', { class: 'ai-plan-row' }, [el('span', { class: 'eyebrow' }, ['Always allow: ']), plan.allowedSites.join(', ')]) : null,
      applyBtn
    ].filter(Boolean));
  });
  goalInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') planBtn.click(); });

  contentRoot.appendChild(el('div', { class: 'panel view-section ai-card' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['🎯 AI Goal Planner'])]),
    el('div', { class: 'chip-add-row' }, [goalInput, planBtn]),
    planOutput
  ]));
}

// ---------------------------------------------------------------------------
// View: Habits (build recurring routines — cue -> routine -> reward)
// ---------------------------------------------------------------------------

function buildHabitMiniHeatmap(habit) {
  const cells = computeHabitHeatmap(habit, 84);
  const grid = el('div', { class: 'habit-heatmap' });
  for (const cell of cells) {
    const cls = !cell.scheduled ? 'is-off' : cell.done ? 'is-done' : 'is-missed';
    grid.appendChild(el('div', { class: `habit-heatmap-cell ${cls}`, title: cell.date }));
  }
  return grid;
}

async function awardHabitXp() {
  const gamification = await storage.getGamification();
  const before = levelFromXp(gamification.xp);
  gamification.xp += XP_PER_HABIT_CHECKIN;
  const after = levelFromXp(gamification.xp);
  gamification.level = after.level;
  await storage.setGamification(gamification);
  if (after.level > before.level) showToast(`Level up! Now level ${after.level} 🎉`);
}

async function checkHabitBadges(streak) {
  if (streak < 7) return;
  const gamification = await storage.getGamification();
  const unlockedIds = new Set(gamification.badges.map((b) => b.id));
  const toUnlock = [];
  if (streak >= 7 && !unlockedIds.has('habit_builder')) toUnlock.push('habit_builder');
  if (streak >= 30 && !unlockedIds.has('habit_master')) toUnlock.push('habit_master');
  if (!toUnlock.length) return;
  for (const id of toUnlock) gamification.badges.push({ id, unlockedAt: Date.now() });
  await storage.setGamification(gamification);
  for (const id of toUnlock) {
    const badge = BADGES.find((b) => b.id === id);
    if (badge) showToast(`${badge.emoji} Badge unlocked: ${badge.label}`);
  }
}

async function renderHabitsView() {
  const habits = await storage.getHabits();
  const settingsForHabits = await storage.getSettings();

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Habits']),
      el('div', { class: 'view-subtitle' }, ['Build routines, not just avoid distractions. Each check-in earns XP and builds a streak.'])
    ])
  ]));

  const reminderSwitch = buildSwitch(settingsForHabits.habitRemindersEnabled, async (checked) => {
    const fresh = await storage.getSettings();
    fresh.habitRemindersEnabled = checked;
    await storage.setSettings(fresh);
    showToast('Saved');
  });
  contentRoot.appendChild(el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'settings-row' }, [
      el('div', {}, [el('div', { class: 'settings-row-label' }, ['🔔 Evening reminder']), el('div', { class: 'settings-row-desc' }, ['A one-time nudge after 8 PM for any habit scheduled today that\u2019s not yet checked in.'])]),
      el('div', { class: 'settings-row-control' }, [reminderSwitch])
    ])
  ]));

  const habitListEl = el('div', { class: 'habit-list' });

  function renderHabits() {
    if (!habits.length) {
      setChildren(habitListEl, [el('div', { class: 'empty-note' }, ['No habits yet — add your first one below.'])]);
      return;
    }
    const cards = habits.map((habit) => {
      const streak = computeStreak(habit);
      const completionRate = computeCompletionRate(habit);
      const todayKey = habitDayKey(Date.now());
      const doneToday = !!habit.checkIns[todayKey];

      const checkBtn = el('button', { type: 'button', class: `btn btn-sm ${doneToday ? '' : 'btn-primary'}` }, [doneToday ? '✓ Done today' : 'Mark done today']);
      checkBtn.addEventListener('click', async () => {
        const fresh = await storage.getHabits();
        const idx = fresh.findIndex((h) => h.id === habit.id);
        if (idx === -1) return;
        const { habit: updated, justCompleted } = toggleTodayCheckIn(fresh[idx]);
        fresh[idx] = updated;
        await storage.setHabits(fresh);
        if (justCompleted) {
          await awardHabitXp();
          await checkHabitBadges(computeStreak(updated));
        }
        showToast(justCompleted ? `+${XP_PER_HABIT_CHECKIN} XP` : 'Unmarked');
        renderRoute();
      });

      const deleteBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Delete ${habit.name}` }, ['\u00D7']);
      deleteBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete habit "${habit.name}"? This can't be undone.`)) return;
        const fresh = (await storage.getHabits()).filter((h) => h.id !== habit.id);
        await storage.setHabits(fresh);
        showToast('Habit deleted');
        renderRoute();
      });

      return el('div', { class: 'panel view-section habit-card' }, [
        el('div', { class: 'habit-card-top' }, [
          el('div', {}, [
            el('div', { class: 'settings-row-label' }, [habit.name]),
            habit.cue ? el('div', { class: 'settings-row-desc' }, [`\uD83D\uDCCD Cue: ${habit.cue}`]) : null,
            habit.reward ? el('div', { class: 'settings-row-desc' }, [`\uD83C\uDF81 Reward: ${habit.reward}`]) : null
          ].filter(Boolean)),
          deleteBtn
        ]),
        el('div', { class: 'habit-card-stats' }, [
          el('div', { class: 'habit-stat' }, [el('span', { class: 'mono' }, [`\uD83D\uDD25 ${streak}`]), ' day streak']),
          el('div', { class: 'habit-stat' }, [el('span', { class: 'mono' }, [`${habit.bestStreak || 0}`]), ' best']),
          completionRate !== null ? el('div', { class: 'habit-stat' }, [el('span', { class: 'mono' }, [`${completionRate}%`]), ' last 28d']) : null
        ].filter(Boolean)),
        buildHabitMiniHeatmap(habit),
        checkBtn
      ]);
    });
    setChildren(habitListEl, cards);
  }
  renderHabits();
  contentRoot.appendChild(habitListEl);

  // --- Add habit form ---------------------------------------------------------
  const nameInput = el('input', { type: 'text', placeholder: 'Habit name (e.g. "1 LeetCode problem")' });
  const cueInput = el('input', { type: 'text', placeholder: 'Cue / trigger (e.g. "After breakfast")' });
  const rewardInput = el('input', { type: 'text', placeholder: 'Reward (e.g. "5 min break")' });
  const freqSelect = el('select', { class: 'challenge-select' }, [
    el('option', { value: HABIT_FREQUENCY.DAILY }, ['Every day']),
    el('option', { value: HABIT_FREQUENCY.WEEKDAYS }, ['Weekdays only']),
  ]);
  const addBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['+ Add Habit']);

  addBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!name) return;
    const fresh = await storage.getHabits();
    fresh.push(createHabit({ name, cue: cueInput.value.trim(), reward: rewardInput.value.trim(), frequency: freqSelect.value }));
    await storage.setHabits(fresh);
    nameInput.value = ''; cueInput.value = ''; rewardInput.value = '';
    showToast('Habit added');
    renderRoute();
  });

  contentRoot.appendChild(el('div', { class: 'panel panel-mint view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['\u2795 New Habit']), el('div', { class: 'eyebrow' }, ['cue \u2192 routine \u2192 reward'])]),
    el('div', { class: 'habit-form-grid' }, [nameInput, cueInput, rewardInput, freqSelect]),
    addBtn
  ]));
}

// ---------------------------------------------------------------------------
// View: Goals (monthly wall-calendar planner — write goals per day, strike
// through when done, or pin to a running Backlog to carry forward)
// ---------------------------------------------------------------------------

async function renderGoalsView(monthParam) {
  const today = new Date();
  let [viewYear, viewMonth] = monthParam && /^\d{4}-\d{2}$/.test(monthParam)
    ? monthParam.split('-').map((n, i) => (i === 0 ? Number(n) : Number(n) - 1))
    : [today.getFullYear(), today.getMonth()];

  const todayKey = goalDayKey(Date.now());
  // Default the selected day to "today" when viewing the current month, otherwise the 1st of whatever month is shown.
  let selectedDate = (viewYear === today.getFullYear() && viewMonth === today.getMonth())
    ? todayKey
    : goalDayKey(new Date(viewYear, viewMonth, 1).getTime());

  const allGoals = await storage.getGoals();

  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Goals']),
      el('div', { class: 'view-subtitle' }, ['Write a goal for any day of the month. Strike it through when it\u2019s done, or send it to the Backlog to carry it forward.'])
    ])
  ]));

  // --- Backlog panel (persistent, independent of the month grid) -------------
  const backlogListEl = el('div', { class: 'goal-backlog-list' });
  const backlogPanel = el('div', { class: 'panel panel-peach view-section' }, [
    el('div', { class: 'panel-header' }, [
      el('div', { class: 'panel-title' }, ['\uD83D\uDCCC Backlog']),
      el('div', { class: 'eyebrow' }, ['carried forward until done'])
    ]),
    backlogListEl
  ]);
  contentRoot.appendChild(backlogPanel);

  function renderBacklog() {
    const items = backlogGoals(allGoals);
    if (!items.length) {
      setChildren(backlogListEl, [el('div', { class: 'empty-note' }, ['Nothing in the backlog \u2014 mark an unfinished goal as Backlog to carry it forward here.'])]);
      return;
    }
    setChildren(backlogListEl, items.map((goal) => {
      const doneBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u2713 Done']);
      doneBtn.addEventListener('click', async () => {
        const fresh = setGoalStatus(await storage.getGoals(), goal.id, GOAL_STATUS.DONE);
        await storage.setGoals(fresh);
        showToast('Goal completed');
        renderRoute();
      });
      const carryBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['\u21BB To today']);
      carryBtn.addEventListener('click', async () => {
        const fresh = rescheduleGoal(await storage.getGoals(), goal.id, todayKey);
        await storage.setGoals(fresh);
        showToast('Moved to today');
        renderRoute();
      });
      const delBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Delete ${goal.text}` }, ['\u00D7']);
      delBtn.addEventListener('click', async () => {
        const fresh = deleteGoal(await storage.getGoals(), goal.id);
        await storage.setGoals(fresh);
        showToast('Goal deleted');
        renderRoute();
      });
      return el('div', { class: 'goal-backlog-row' }, [
        el('div', { class: 'goal-backlog-text' }, [
          goal.text,
          el('div', { class: 'goal-backlog-date mono' }, [`originally ${goal.date}`])
        ]),
        el('div', { class: 'goal-backlog-actions' }, [doneBtn, carryBtn, delBtn])
      ]);
    }));
  }
  renderBacklog();

  // --- Month navigator + calendar grid ---------------------------------------
  const calendarHeader = el('div', { class: 'goal-cal-header' });
  const calendarGrid = el('div', { class: 'goal-cal-grid' });
  contentRoot.appendChild(el('div', { class: 'panel view-section goal-cal-panel' }, [calendarHeader, calendarGrid]));

  // --- Selected-day editor -----------------------------------------------------
  const dayEditorTitle = el('div', { class: 'panel-title' });
  const dayEditorList = el('div', { class: 'goal-day-list' });
  const goalInput = el('input', { type: 'text', placeholder: 'Write a goal for this day\u2026' });
  const addGoalBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, ['+ Add Goal']);
  const dayEditorPanel = el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [dayEditorTitle, el('div', { class: 'eyebrow' }, ['tap a day to switch'])]),
    dayEditorList,
    el('div', { class: 'chip-add-row' }, [goalInput, addGoalBtn])
  ]);
  contentRoot.appendChild(dayEditorPanel);

  async function addGoal() {
    const text = goalInput.value.trim();
    if (!text) return;
    const fresh = await storage.getGoals();
    fresh.push(createGoal(text, selectedDate));
    await storage.setGoals(fresh);
    goalInput.value = '';
    showToast('Goal added');
    renderRoute();
  }
  addGoalBtn.addEventListener('click', addGoal);
  goalInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addGoal(); });

  function formatDayLabel(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function renderDayEditor() {
    dayEditorTitle.textContent = `\uD83D\uDCDD ${formatDayLabel(selectedDate)}`;
    const dayGoals = goalsForDay(allGoals, selectedDate);
    if (!dayGoals.length) {
      setChildren(dayEditorList, [el('div', { class: 'empty-note' }, ['No goals written for this day yet.'])]);
      return;
    }
    setChildren(dayEditorList, dayGoals.map((goal) => {
      const isDone = goal.status === GOAL_STATUS.DONE;
      const isBacklog = goal.status === GOAL_STATUS.BACKLOG;

      const strikeBtn = el('button', {
        type: 'button',
        class: `btn btn-ghost btn-sm ${isDone ? 'btn-primary' : ''}`,
        title: 'Toggle strikethrough (mark done)'
      }, [isDone ? '\u2713 Done' : 'Mark done']);
      strikeBtn.addEventListener('click', async () => {
        const nextStatus = isDone ? GOAL_STATUS.OPEN : GOAL_STATUS.DONE;
        const fresh = setGoalStatus(await storage.getGoals(), goal.id, nextStatus);
        await storage.setGoals(fresh);
        renderRoute();
      });

      const backlogBtn = el('button', {
        type: 'button',
        class: `btn btn-ghost btn-sm ${isBacklog ? 'btn-primary' : ''}`,
        title: 'Send to Backlog to carry forward instead of striking through'
      }, [isBacklog ? '\uD83D\uDCCC Backlogged' : 'Backlog']);
      backlogBtn.addEventListener('click', async () => {
        const nextStatus = isBacklog ? GOAL_STATUS.OPEN : GOAL_STATUS.BACKLOG;
        const fresh = setGoalStatus(await storage.getGoals(), goal.id, nextStatus);
        await storage.setGoals(fresh);
        renderRoute();
      });

      const delBtn = el('button', { type: 'button', class: 'chip-remove', 'aria-label': `Delete ${goal.text}` }, ['\u00D7']);
      delBtn.addEventListener('click', async () => {
        const fresh = deleteGoal(await storage.getGoals(), goal.id);
        await storage.setGoals(fresh);
        showToast('Goal deleted');
        renderRoute();
      });

      return el('div', { class: `goal-day-row ${isDone ? 'is-done' : ''} ${isBacklog ? 'is-backlog' : ''}` }, [
        el('div', { class: 'goal-day-text' }, [goal.text]),
        el('div', { class: 'goal-day-actions' }, [strikeBtn, backlogBtn, delBtn])
      ]);
    }));
  }

  function renderCalendar() {
    setChildren(calendarHeader, [
      (() => {
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': 'Previous month' }, ['\u2039']);
        btn.addEventListener('click', () => {
          const prev = new Date(viewYear, viewMonth - 1, 1);
          navigate('goals', { month: `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}` });
        });
        return btn;
      })(),
      el('div', { class: 'goal-cal-title' }, [`${MONTH_LABELS[viewMonth]} ${viewYear}`]),
      (() => {
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': 'Next month' }, ['\u203A']);
        btn.addEventListener('click', () => {
          const next = new Date(viewYear, viewMonth + 1, 1);
          navigate('goals', { month: `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}` });
        });
        return btn;
      })(),
      (() => {
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, ['Today']);
        btn.addEventListener('click', () => navigate('goals', { month: goalMonthKey(Date.now()) }));
        return btn;
      })()
    ]);

    const weeks = buildMonthGrid(viewYear, viewMonth);
    const grid = el('div', { class: 'goal-cal-body' });
    grid.appendChild(el('div', { class: 'goal-cal-weekdays' }, WEEKDAY_LABELS.map((w) => el('div', { class: 'goal-cal-weekday' }, [w]))));

    for (const week of weeks) {
      const row = el('div', { class: 'goal-cal-week' });
      for (const cell of week) {
        const cellGoals = goalsForDay(allGoals, cell.date);
        const visible = cellGoals.slice(0, 3);
        const overflow = cellGoals.length - visible.length;

        const dayCell = el('div', {
          class: [
            'goal-cal-cell',
            cell.inMonth ? '' : 'is-outside',
            cell.date === todayKey ? 'is-today' : '',
            cell.date === selectedDate ? 'is-selected' : ''
          ].filter(Boolean).join(' ')
        }, [
          el('div', { class: 'goal-cal-daynum' }, [String(cell.dayNum)]),
          el('div', { class: 'goal-cal-chips' }, [
            ...visible.map((g) => el('div', {
              class: `goal-chip ${g.status === GOAL_STATUS.DONE ? 'is-done' : ''} ${g.status === GOAL_STATUS.BACKLOG ? 'is-backlog' : ''}`
            }, [g.text])),
            overflow > 0 ? el('div', { class: 'goal-chip-more' }, [`+${overflow} more`]) : null
          ].filter(Boolean))
        ]);

        dayCell.addEventListener('click', () => {
          selectedDate = cell.date;
          renderCalendar();
          renderDayEditor();
        });

        row.appendChild(dayCell);
      }
      grid.appendChild(row);
    }
    setChildren(calendarGrid, [grid]);
  }

  renderCalendar();
  renderDayEditor();

  // --- Monthly Analytics / lifetime track record ------------------------------
  // Nothing here is trimmed or expired — every goal ever written stays in
  // chrome.storage.local (there's no history cap like missionHistory has),
  // so this is a permanent, ever-growing record you can revisit any time.
  const lifetime = computeLifetimeGoalStats(allGoals);
  const monthlyRows = computeMonthlyGoalBreakdown(allGoals);

  contentRoot.appendChild(el('div', { class: 'view-section-title' }, ['\uD83D\uDCCA Monthly Analytics \u2014 Track Record']));

  contentRoot.appendChild(el('div', { class: 'panel view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Lifetime']), el('div', { class: 'eyebrow' }, ['every goal you\u2019ve ever written, saved permanently'])]),
    el('div', { class: 'progress-stat-grid' }, [
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [String(lifetime.total)]), el('div', { class: 'progress-stat-label' }, ['Goals written'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [String(lifetime.done)]), el('div', { class: 'progress-stat-label' }, ['Completed'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [lifetime.completionRate === null ? '\u2014' : `${lifetime.completionRate}%`]), el('div', { class: 'progress-stat-label' }, ['Completion rate'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [String(lifetime.backlog)]), el('div', { class: 'progress-stat-label' }, ['In backlog now'])]),
      el('div', { class: 'progress-stat-tile' }, [el('div', { class: 'progress-stat-value mono' }, [`\uD83D\uDD25 ${lifetime.currentStreak}`]), el('div', { class: 'progress-stat-label' }, ['Day streak (goal completed)'])])
    ])
  ]));

  contentRoot.appendChild(el('div', { class: 'panel panel-lavender view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Completion % by Month'])]),
    buildGoalCompletionChart(monthlyRows)
  ]));

  const monthlyTableSection = el('div', { class: 'panel panel-sky view-section' }, [
    el('div', { class: 'panel-header' }, [el('div', { class: 'panel-title' }, ['Every Month on Record'])])
  ]);
  if (!monthlyRows.length) {
    monthlyTableSection.appendChild(el('div', { class: 'empty-note' }, ['No goals logged yet \u2014 add your first one above and it\u2019ll show up here forever.'])); 
  } else {
    const rows = monthlyRows.map((row) => {
      const tr = el('tr', {}, [
        el('td', { class: 'is-name' }, [row.label]),
        el('td', { class: 'is-mono' }, [String(row.total)]),
        el('td', { class: 'is-mono' }, [String(row.done)]),
        el('td', { class: 'is-mono' }, [String(row.backlog)]),
        el('td', { class: 'is-mono' }, [String(row.open)]),
        el('td', { class: 'is-mono' }, [row.completionRate === null ? '\u2014' : `${row.completionRate}%`])
      ]);
      tr.addEventListener('click', () => navigate('goals', { month: row.month }));
      return tr;
    });
    const table = el('table', { class: 'history-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', {}, ['Month']), el('th', {}, ['Total']), el('th', {}, ['Done']),
        el('th', {}, ['Backlog']), el('th', {}, ['Open']), el('th', {}, ['Completion'])
      ])]),
      el('tbody', {}, rows)
    ]);
    monthlyTableSection.appendChild(el('div', { class: 'history-table-wrap' }, [table]));
  }
  contentRoot.appendChild(monthlyTableSection);
}

// ---------------------------------------------------------------------------
// View: Contact
// ---------------------------------------------------------------------------

const CONTACT_LINKS = [
  {
    id: 'gmail',
    label: 'Gmail',
    handle: 'rajgahoi01@gmail.com',
    href: 'https://mail.google.com/mail/?view=cm&fs=1&to=rajgahoi01@gmail.com',
    color: '#EA4335',
    icon: 'M2 4.5A2.5 2.5 0 0 1 4.5 2h15A2.5 2.5 0 0 1 22 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 19.5v-15Zm2.2.3 7.8 6.1 7.8-6.1c-.16-.5-.6-.8-1.3-.8H5.5c-.7 0-1.14.3-1.3.8ZM4 6.9v12.1c0 .55.45 1 1 1h1V8.9L4 6.9Zm16 12.1V6.9l-2 1.6V20h1c.55 0 1-.45 1-1ZM7 20h10V9.5l-5 3.9-5-3.9V20Z'
  },
  {
    id: 'github',
    label: 'GitHub',
    handle: 'RajGahoi',
    href: 'https://github.com/RajGahoi',
    color: '#181717',
    icon: 'M12 2C6.48 2 2 6.58 2 12.2c0 4.5 2.87 8.32 6.84 9.67.5.1.68-.22.68-.5 0-.24-.01-1.03-.01-1.87-2.78.62-3.37-1.22-3.37-1.22-.45-1.18-1.11-1.5-1.11-1.5-.9-.63.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.9 1.56 2.36 1.11 2.94.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.31.1-2.72 0 0 .84-.28 2.75 1.05a9.3 9.3 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.46.1 2.72.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.8-4.57 5.06.36.32.68.95.68 1.92 0 1.39-.01 2.51-.01 2.85 0 .28.18.61.69.5A10.03 10.03 0 0 0 22 12.2C22 6.58 17.52 2 12 2Z'
  },
  {
    id: 'linkedin',
    label: 'LinkedIn',
    handle: 'rajgahoi0411',
    href: 'https://www.linkedin.com/in/rajgahoi0411/',
    color: '#0A66C2',
    icon: 'M20.45 20.45h-3.55v-5.57c0-1.33-.02-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.36V9h3.41v1.56h.05c.47-.9 1.63-1.85 3.36-1.85 3.6 0 4.27 2.37 4.27 5.45v6.29ZM5.34 7.43a2.06 2.06 0 1 1 0-4.12 2.06 2.06 0 0 1 0 4.12ZM7.12 20.45H3.56V9h3.56v11.45Z'
  },
  {
    id: 'instagram',
    label: 'Instagram',
    handle: 'coldcoffffeee',
    href: 'https://www.instagram.com/coldcoffffeee/?hl=en',
    color: '#E1306C',
    icon: 'M12 2.16c3.2 0 3.58.01 4.85.07 1.17.05 1.8.25 2.23.41.56.22.96.48 1.38.9.42.42.68.82.9 1.38.16.42.36 1.06.41 2.23.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.05 1.17-.25 1.8-.41 2.23-.22.56-.48.96-.9 1.38-.42.42-.82.68-1.38.9-.42.16-1.06.36-2.23.41-1.27.06-1.65.07-4.85.07s-3.58-.01-4.85-.07c-1.17-.05-1.8-.25-2.23-.41a3.72 3.72 0 0 1-1.38-.9 3.72 3.72 0 0 1-.9-1.38c-.16-.42-.36-1.06-.41-2.23-.06-1.27-.07-1.65-.07-4.85s.01-3.58.07-4.85c.05-1.17.25-1.8.41-2.23.22-.56.48-.96.9-1.38.42-.42.82-.68 1.38-.9.42-.16 1.06-.36 2.23-.41 1.27-.06 1.65-.07 4.85-.07ZM12 0C8.74 0 8.33.01 7.05.07c-1.28.06-2.15.26-2.91.56a5.9 5.9 0 0 0-2.13 1.39A5.9 5.9 0 0 0 .62 4.15c-.3.76-.5 1.63-.56 2.9C0 8.33 0 8.74 0 12s.01 3.67.07 4.95c.06 1.28.26 2.15.56 2.91.3.79.71 1.46 1.38 2.12.66.67 1.33 1.08 2.12 1.38.76.3 1.63.5 2.9.56C8.33 24 8.74 24 12 24s3.67-.01 4.95-.07c1.28-.06 2.15-.26 2.91-.56a5.9 5.9 0 0 0 2.12-1.38 5.9 5.9 0 0 0 1.38-2.12c.3-.76.5-1.63.56-2.9.06-1.28.07-1.69.07-4.95s-.01-3.67-.07-4.95c-.06-1.28-.26-2.15-.56-2.91a5.9 5.9 0 0 0-1.38-2.12A5.9 5.9 0 0 0 19.85.63c-.76-.3-1.63-.5-2.9-.56C15.67.01 15.26 0 12 0Zm0 5.84A6.16 6.16 0 1 0 12 18.16 6.16 6.16 0 0 0 12 5.84Zm0 10.16a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm6.4-10.4a1.44 1.44 0 1 1-2.88 0 1.44 1.44 0 0 1 2.88 0Z'
  },
  {
    id: 'whatsapp',
    label: 'WhatsApp',
    handle: 'Rajgahoi',
    href: 'https://wa.me/Rajgahoi',
    color: '#25D366',
    icon: 'M17.47 14.38c-.29-.15-1.7-.84-1.97-.93-.26-.1-.46-.15-.65.15-.2.29-.75.93-.92 1.13-.17.19-.34.22-.63.07-.29-.15-1.22-.45-2.32-1.43-.86-.76-1.44-1.71-1.6-2-.17-.29-.02-.45.13-.6.13-.13.29-.34.44-.51.15-.17.19-.29.29-.48.1-.2.05-.36-.02-.51-.07-.15-.65-1.58-.9-2.16-.24-.58-.48-.5-.65-.5-.17 0-.36-.02-.56-.02s-.51.07-.78.36c-.26.29-1.02.99-1.02 2.42s1.04 2.81 1.19 3c.15.19 2.05 3.13 4.96 4.39.69.3 1.23.48 1.65.61.7.22 1.33.19 1.83.12.56-.08 1.7-.7 1.94-1.36.24-.67.24-1.24.17-1.36-.07-.12-.26-.19-.55-.34ZM12.02 2C6.5 2 2.03 6.47 2.03 12c0 1.87.5 3.62 1.4 5.13L2 22l4.98-1.4A9.9 9.9 0 0 0 12.02 22C17.53 22 22 17.53 22 12S17.53 2 12.02 2Zm0 18.06a8.06 8.06 0 0 1-4.36-1.27l-.31-.19-3.15.89.88-3.15-.2-.32a8.06 8.06 0 1 1 7.14 4.04Z'
  }
];

async function renderContactView() {
  contentRoot.appendChild(el('div', { class: 'view-header' }, [
    el('div', {}, [
      el('div', { class: 'view-title' }, ['Contact Me']),
      el('div', { class: 'view-subtitle' }, ['Questions, feedback, or just want to say hi \u2014 reach out on any of these.'])
    ])
  ]));

  const cards = CONTACT_LINKS.map((c) => {
    const svgIcon = el('svg', { ns: 'svg', viewBox: '0 0 24 24', class: 'contact-icon-svg', style: `fill:${c.color};` }, [
      el('path', { ns: 'svg', d: c.icon })
    ]);
    const card = el('a', { class: 'contact-card', href: c.href, target: '_blank', rel: 'noopener noreferrer' }, [
      el('div', { class: 'contact-card-icon' }, [svgIcon]),
      el('div', { class: 'contact-card-text' }, [
        el('div', { class: 'contact-card-label' }, [c.label]),
        el('div', { class: 'contact-card-handle mono' }, [c.handle])
      ]),
      el('div', { class: 'contact-card-arrow' }, ['\u2197'])
    ]);
    return card;
  });

  contentRoot.appendChild(el('div', { class: 'panel view-section' }, [
    el('div', { class: 'contact-grid' }, cards)
  ]));

  contentRoot.appendChild(el('div', { class: 'contact-footer' }, [
    'Made with ',
    el('span', { class: 'contact-heart' }, ['\u2764\uFE0F']),
    ' by ',
    el('span', { class: 'contact-footer-name' }, ['Raj Gahoi'])
  ]));
}
