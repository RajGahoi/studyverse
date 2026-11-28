// shared/api.js
// The extension's only connection to the StudyVerse backend (Phases 1/2/4:
// auth, Study Together, Study Board). Nothing else in the extension talks
// to the network directly — dashboard.js calls these functions, these
// functions call fetch().
//
// Auth storage: chrome.storage.local key 'backendSession' = { user,
// accessToken, refreshToken }. The refreshToken is stored here (not
// relied on as an httpOnly cookie) because a chrome-extension:// origin is
// cross-site to any real API host — it would never receive a SameSite
// cookie back, and couldn't read an httpOnly one even if it did. The
// backend's register/login responses include refreshToken in the JSON
// body specifically so non-browser clients like this one can do this. See
// the backend's auth.controller.ts for the other half of this.
//
// This file intentionally has no knowledge of UI — dashboard.js owns all
// rendering; this just returns plain data or throws ApiError.

import * as storage from '../utils/storage.js';

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data; // full error body, e.g. { serverUpdatedAt } on a sync conflict
  }
}

async function getBaseUrl() {
  const settings = await storage.getSettings();
  return (settings.backendApiUrl || 'https://studyverse-backend-d0f4.onrender.com').replace(/\/$/, '');
}

async function getSession() {
  const result = await chrome.storage.local.get('backendSession');
  return result.backendSession || null;
}

async function setSession(session) {
  await chrome.storage.local.set({ backendSession: session });
}

export async function clearSession() {
  await chrome.storage.local.remove('backendSession');
}

export async function getCurrentUser() {
  const session = await getSession();
  return session?.user || null;
}

// Every real request goes through here. On a 401 (expired access token) it
// tries exactly one refresh-and-retry — never loops, so a genuinely dead
// refresh token surfaces as a real error instead of hanging.
async function request(path, { method = 'GET', body, auth = true, _retried = false } = {}) {
  const baseUrl = await getBaseUrl();
  const session = auth ? await getSession() : null;
  if (auth && !session) throw new ApiError(401, 'Not signed in');

  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${session.accessToken}`;

  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch (err) {
    throw new ApiError(0, `Could not reach the StudyVerse server at ${baseUrl}. Is it running?`);
  }

  if (res.status === 401 && auth && !_retried) {
    const refreshed = await tryRefresh(session);
    if (refreshed) return request(path, { method, body, auth, _retried: true });
  }

  if (res.status === 204) return null;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`, data);
  return data;
}

async function tryRefresh(session) {
  try {
    const baseUrl = await getBaseUrl();
    const res = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: session.refreshToken })
    });
    if (!res.ok) { await clearSession(); return false; }
    const data = await res.json();
    // The refresh endpoint only returns a new accessToken + rotates the
    // refresh token via cookie for browser clients — but it also accepts
    // and rotates a body-supplied one, and section on auth.service.ts's
    // `refresh()` always returns the new raw refreshToken too, so capture it.
    await setSession({ ...session, accessToken: data.accessToken, refreshToken: data.refreshToken || session.refreshToken });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- auth ---
export async function register(email, password, displayName) {
  const data = await request('/api/auth/register', { method: 'POST', body: { email, password, displayName }, auth: false });
  await setSession({ user: data.user, accessToken: data.accessToken, refreshToken: data.refreshToken });
  return data.user;
}

export async function login(email, password) {
  const data = await request('/api/auth/login', { method: 'POST', body: { email, password }, auth: false });
  await setSession({ user: data.user, accessToken: data.accessToken, refreshToken: data.refreshToken });
  return data.user;
}

export async function logout() {
  const session = await getSession();
  if (session) {
    await request('/api/auth/logout', { method: 'POST', body: { refreshToken: session.refreshToken }, auth: false }).catch(() => {});
  }
  await clearSession();
}

// -------------------------------------------------------------- friends --
export const listFriends = () => request('/api/friends').then((d) => d.friends);
export const listPendingFriends = () => request('/api/friends/pending');
export const sendFriendRequest = (email) => request('/api/friends/request', { method: 'POST', body: { email } });
export const acceptFriendRequest = (id) => request(`/api/friends/${id}/accept`, { method: 'POST' });
export const rejectFriendRequest = (id) => request(`/api/friends/${id}/reject`, { method: 'POST' });
export const removeFriend = (id) => request(`/api/friends/${id}`, { method: 'DELETE' });

// ---------------------------------------------------------------- rooms --
export const createRoom = (name) => request('/api/rooms', { method: 'POST', body: { name } }).then((d) => d.room);
export const joinRoom = (code) => request('/api/rooms/join', { method: 'POST', body: { code } }).then((d) => d.room);
export const listMyRooms = () => request('/api/rooms').then((d) => d.rooms);
export const getRoom = (id) => request(`/api/rooms/${id}`).then((d) => d.room);
export const leaveRoom = (id) => request(`/api/rooms/${id}/leave`, { method: 'POST' });
export const deleteRoom = (id) => request(`/api/rooms/${id}`, { method: 'DELETE' });
export const removeRoomMember = (roomId, userId) => request(`/api/rooms/${roomId}/members/${userId}`, { method: 'DELETE' });
export const regenerateRoomCode = (id) => request(`/api/rooms/${id}/regenerate-code`, { method: 'POST' }).then((d) => d.room);
export const addRoomGoal = (roomId, title, targetMinutes) =>
  request(`/api/rooms/${roomId}/goals`, { method: 'POST', body: { title, targetMinutes } }).then((d) => d.goal);
export const listRoomGoals = (roomId) => request(`/api/rooms/${roomId}/goals`).then((d) => d.goals);

// ------------------------------------------------------------- sessions --
export const startSession = (title, roomId) => request('/api/sessions/start', { method: 'POST', body: { title, roomId } }).then((d) => d.session);
export const pauseSession = (id) => request(`/api/sessions/${id}/pause`, { method: 'POST' }).then((d) => d.session);
export const resumeSession = (id) => request(`/api/sessions/${id}/resume`, { method: 'POST' }).then((d) => d.session);
export const completeSession = (id) => request(`/api/sessions/${id}/complete`, { method: 'POST' }).then((d) => d.session);
export const abandonSession = (id) => request(`/api/sessions/${id}/abandon`, { method: 'POST' }).then((d) => d.session);
export const getActiveSession = () => request('/api/sessions/active').then((d) => d.session);

// --------------------------------------------------------------- boards --
export const createBoard = (title, roomId) => request('/api/boards', { method: 'POST', body: { title, roomId } }).then((d) => d.board);
export const listMyBoards = () => request('/api/boards').then((d) => d.boards);
export const getBoard = (id) => request(`/api/boards/${id}`);
export const getBoardOperationsSince = (id, since) => request(`/api/boards/${id}/operations?since=${since}`).then((d) => d.operations);
export const appendBoardOperation = (id, op) => request(`/api/boards/${id}/operations`, { method: 'POST', body: op }).then((d) => d.operation);
export const deleteBoard = (id) => request(`/api/boards/${id}`, { method: 'DELETE' });
export const runBoardAI = (id, action, text) => request(`/api/boards/${id}/ai`, { method: 'POST', body: { action, text } }).then((d) => d.result);

// ------------------------------------------------------------ realtime --
// Deliberately NOT imported/connected here. Dashboard.js owns the one
// socket connection (it needs the access token live, and only the
// dashboard page — not this module — knows when the user has navigated
// to a screen that needs realtime updates) and imports `io` from
// ../vendor/socket.io.esm.min.js directly. getAccessTokenForSocket below
// is the only thing this module contributes to that.
export async function getAccessTokenForSocket() {
  const session = await getSession();
  return session?.accessToken || null;
}


// ------------------------------------------------- v1.1: leaderboard/stats --
export const getLeaderboard = (range = 'week') => request(`/api/leaderboard?range=${range}`).then((d) => d.leaderboard);
export const getRoomLeaderboard = (roomId) => request(`/api/rooms/${roomId}/leaderboard`).then((d) => d.leaderboard);
export const getMyStats = (days = 14) => request(`/api/stats/me?days=${days}`);
export const pushFocusLogs = (missions) => request('/api/focus/logs', { method: 'POST', body: { missions } });

// ------------------------------------------------------------ cloud sync ---
export const getCloudMeta = () => request('/api/sync/meta');
export const getCloudBackup = () => request('/api/sync');
export const putCloudBackup = (bundle, { baseUpdatedAt, device, force } = {}) =>
  request('/api/sync', { method: 'PUT', body: { bundle, baseUpdatedAt, device, force } });

// ------------------------------------------------------------ flashcards ---
export const listDecks = () => request('/api/flashcards/decks').then((d) => d.decks);
export const createDeck = (name) => request('/api/flashcards/decks', { method: 'POST', body: { name } }).then((d) => d.deck);
export const deleteDeck = (id) => request(`/api/flashcards/decks/${id}`, { method: 'DELETE' });
export const listCards = (deckId) => request(`/api/flashcards/decks/${deckId}/cards`).then((d) => d.cards);
export const addCard = (deckId, front, back) => request(`/api/flashcards/decks/${deckId}/cards`, { method: 'POST', body: { front, back } }).then((d) => d.card);
export const generateCards = (deckId, text, count) => request(`/api/flashcards/decks/${deckId}/generate`, { method: 'POST', body: { text, count } });
export const deleteCard = (id) => request(`/api/flashcards/cards/${id}`, { method: 'DELETE' });
export const dueCards = (deckId) => request(`/api/flashcards/due${deckId ? `?deckId=${deckId}` : ''}`).then((d) => d.cards);
export const reviewCard = (id, grade) => request(`/api/flashcards/cards/${id}/review`, { method: 'POST', body: { grade } }).then((d) => d.card);

// ----------------------------------------------------------------- tasks ---
export const listTasks = () => request('/api/tasks').then((d) => d.tasks);
export const addTask = (task) => request('/api/tasks', { method: 'POST', body: task }).then((d) => d.task);
export const updateTask = (id, patch) => request(`/api/tasks/${id}`, { method: 'PATCH', body: patch }).then((d) => d.task);
export const deleteTask = (id) => request(`/api/tasks/${id}`, { method: 'DELETE' });

// -------------------------------------------------------------------- AI ---
export const aiStatus = () => request('/api/ai/status');
export const aiRun = (action, text) => request('/api/ai/run', { method: 'POST', body: { action, text } });
export const aiPlan = (opts) => request('/api/ai/plan', { method: 'POST', body: opts });
export const aiChat = (message, context, history) => request('/api/ai/chat', { method: 'POST', body: { message, context, history } });
export const aiCoach = (stats) => request('/api/ai/coach', { method: 'POST', body: stats });

/** True when a backend session exists (cheap local check, no network). */
// ---- Focus Lab: category ranking, privacy, live study status --------------------
export const pushStudyDaily = (rows) => request('/api/focus/study-daily', { method: 'POST', body: { rows } });
export const getCategoryRank = (category, range = 'week', scope = 'friends') =>
  request(`/api/rank/category?category=${encodeURIComponent(category)}&range=${range}&scope=${scope}`);
export const getRankPrivacy = () => request('/api/rank/privacy');
export const setRankPrivacy = (rankPublic) => request('/api/rank/privacy', { method: 'PUT', body: { rankPublic } });
export const setStudyStatus = (status) => request('/api/focus/status', { method: 'PUT', body: { status } });
export const getFriendsStatus = () => request('/api/focus/status/friends').then((d) => d.statuses);

export async function isSignedIn() { return !!(await getSession()); }
export async function pingBackend() {
  try { const res = await fetch(`${await getBaseUrl()}/health`, { signal: AbortSignal.timeout(4000) }); return res.ok ? await res.json() : null; }
  catch { return null; }
}
