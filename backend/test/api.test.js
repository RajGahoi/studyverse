import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioc } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { schedule } from '../src/routes/flashcards.js';

let ctx, base;
before(async () => {
  ctx = createApp({ dbFile: ':memory:' });
  await new Promise((r) => ctx.server.listen(0, r));
  base = `http://localhost:${ctx.server.address().port}`;
});
after(() => { ctx.io.close(); ctx.server.close(); });

async function call(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data };
}
const signup = async (email, name) => (await call('/api/auth/register', { method: 'POST', body: { email, password: 'password123', displayName: name } })).data;

test('auth: register, login, bad password, refresh rotation', async () => {
  const a = await signup('a@x.com', 'Alice');
  assert.ok(a.accessToken && a.refreshToken);
  assert.equal((await call('/api/auth/register', { method: 'POST', body: { email: 'a@x.com', password: 'password123', displayName: 'Dup' } })).status, 409);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { email: 'a@x.com', password: 'wrongwrong' } })).status, 401);
  const r1 = await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: a.refreshToken } });
  assert.equal(r1.status, 200);
  assert.equal((await call('/api/auth/refresh', { method: 'POST', body: { refreshToken: a.refreshToken } })).status, 401, 'old refresh token must be single-use');
  assert.equal((await call('/api/rooms')).status, 401);
});

test('rooms + friends + sessions + presence over socket', async () => {
  const a = await signup('r1@x.com', 'Rina'); const b = await signup('r2@x.com', 'Raj');
  const room = (await call('/api/rooms', { method: 'POST', token: a.accessToken, body: { name: 'DSA Night' } })).data.room;
  assert.match(room.code, /^SV-[A-Z2-9]{5}$/);
  assert.equal((await call('/api/rooms/join', { method: 'POST', token: b.accessToken, body: { code: room.code.toLowerCase() } })).data.room.members.length, 2);
  assert.equal((await call(`/api/rooms/${room.id}`, { token: (await signup('out@x.com', 'Out')).accessToken })).status, 404, 'non-members cannot see room');
  assert.equal((await call(`/api/rooms/${room.id}`, { method: 'DELETE', token: b.accessToken })).status, 403);

  const sock = ioc(base, { auth: { token: a.accessToken }, transports: ['websocket'] });
  const events = [];
  sock.on('presence:updated', (d) => events.push(d));
  await new Promise((r) => { sock.on('room:joined', r); sock.on('connect', () => sock.emit('room:join', { roomId: room.id })); });
  const s = (await call('/api/sessions/start', { method: 'POST', token: b.accessToken, body: { title: 'Trees', roomId: room.id } })).data.session;
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(events.some((e) => e.userId === b.user.id && e.presence === 'FOCUSED'), 'Alice sees Raj become FOCUSED');
  assert.equal((await call('/api/sessions/start', { method: 'POST', token: b.accessToken, body: { title: 'Again' } })).status, 409);
  await call(`/api/sessions/${s.id}/pause`, { method: 'POST', token: b.accessToken });
  assert.equal((await call('/api/sessions/active', { token: b.accessToken })).data.session.status, 'PAUSED');
  assert.equal((await call(`/api/sessions/${s.id}/complete`, { method: 'POST', token: b.accessToken })).data.session.status, 'COMPLETED');
  sock.close();

  await call(`/api/rooms/${room.id}/goals`, { method: 'POST', token: a.accessToken, body: { title: '20h DSA', targetMinutes: 1200 } });
  assert.equal((await call(`/api/rooms/${room.id}/goals`, { token: b.accessToken })).data.goals.length, 1);
});

test('friends flow + leaderboard + focus logs + stats', async () => {
  const a = await signup('f1@x.com', 'Fay'); const b = await signup('f2@x.com', 'Fox');
  assert.equal((await call('/api/friends/request', { method: 'POST', token: a.accessToken, body: { email: 'f2@x.com' } })).status, 201);
  const pend = (await call('/api/friends/pending', { token: b.accessToken })).data.incoming;
  assert.equal(pend.length, 1);
  await call(`/api/friends/${pend[0].id}/accept`, { method: 'POST', token: b.accessToken });
  const now = Date.now();
  await call('/api/focus/logs', { method: 'POST', token: a.accessToken, body: { missions: [{ id: 'm1', name: 'x', endedAt: now, focusedMs: 3600000, distractedMs: 600000 }] } });
  await call('/api/focus/logs', { method: 'POST', token: b.accessToken, body: { missions: [{ id: 'm9', endedAt: now, focusedMs: 7200000, distractedMs: 0 }] } });
  const lb = (await call('/api/leaderboard?range=week', { token: a.accessToken })).data.leaderboard;
  assert.deepEqual(lb.map((x) => [x.displayName, x.focusMinutes]), [['Fox', 120], ['Fay', 60]]);
  assert.equal(lb.find((x) => x.isMe).displayName, 'Fay');
  const st = (await call('/api/stats/me', { token: a.accessToken })).data;
  assert.equal(st.streak, 1); assert.equal(st.series.at(-1).focusMinutes, 60);
});

test('boards: ordered, idempotent ops, materialized state, access control', async () => {
  const a = await signup('b1@x.com', 'Bo'); const other = await signup('b2@x.com', 'Eve');
  const board = (await call('/api/boards', { method: 'POST', token: a.accessToken, body: { title: 'Trees' } })).data.board;
  const op = { type: 'TEXT_ADD', clientOpId: 'c1', payload: { elementId: 'e1', content: 'hi', x: 1, y: 2 } };
  const o1 = (await call(`/api/boards/${board.id}/operations`, { method: 'POST', token: a.accessToken, body: op })).data.operation;
  const dup = await call(`/api/boards/${board.id}/operations`, { method: 'POST', token: a.accessToken, body: op });
  assert.equal(dup.data.operation.seq, o1.seq, 'retry returns same op');
  await call(`/api/boards/${board.id}/operations`, { method: 'POST', token: a.accessToken, body: { type: 'TEXT_ADD', payload: { elementId: 'e2', content: 'x' } } });
  await call(`/api/boards/${board.id}/operations`, { method: 'POST', token: a.accessToken, body: { type: 'TEXT_DELETE', payload: { elementId: 'e2' } } });
  const got = (await call(`/api/boards/${board.id}`, { token: a.accessToken })).data;
  assert.equal(got.lastSeq, 3); assert.deepEqual(Object.keys(got.state.texts), ['e1']);
  assert.equal((await call(`/api/boards/${board.id}`, { token: other.accessToken })).status, 404);
  assert.equal((await call(`/api/boards/${board.id}/operations`, { method: 'POST', token: a.accessToken, body: { type: 'HACK', payload: { elementId: 'z' } } })).status, 400);
  const ai = await call(`/api/boards/${board.id}/ai`, { method: 'POST', token: a.accessToken, body: { action: 'flashcards', text: 'A stack is a LIFO data structure. A queue is a FIFO data structure.' } });
  assert.equal(ai.status, 200); assert.ok(ai.data.result.length >= 1);
});

test('cloud sync: backup, restore, conflict detection, secrets stripped', async () => {
  const a = await signup('s1@x.com', 'Sy');
  assert.equal((await call('/api/sync', { token: a.accessToken })).data.bundle, null);
  const put1 = await call('/api/sync', { method: 'PUT', token: a.accessToken, body: { bundle: { data: { settings: { a: 1 } }, backendSession: { accessToken: 'SECRET' } }, device: 'laptop' } });
  assert.equal(put1.status, 200);
  const got = (await call('/api/sync', { token: a.accessToken })).data;
  assert.equal(got.bundle.backendSession, undefined); assert.equal(got.bundle.data.settings.a, 1);
  const stale = await call('/api/sync', { method: 'PUT', token: a.accessToken, body: { bundle: { x: 1 }, baseUpdatedAt: 123 } });
  assert.equal(stale.status, 409); assert.equal(stale.data.serverUpdatedAt, put1.data.updatedAt);
  assert.equal((await call('/api/sync', { method: 'PUT', token: a.accessToken, body: { bundle: { x: 2 }, baseUpdatedAt: put1.data.updatedAt } })).status, 200);
  const big = await call('/api/sync', { method: 'PUT', token: a.accessToken, body: { bundle: { blob: 'x'.repeat(500_000) }, force: true } });
  assert.equal(big.status, 200, 'sync accepts bundles larger than the default 100kb body limit');
});

test('flashcards: SM-2 scheduling, generation, due queue', async () => {
  const c = { ease: 2.5, interval_days: 0, reps: 0, lapses: 0 };
  const g1 = schedule(c, 'good'); assert.equal(g1.interval_days, 1);
  const g2 = schedule({ ...c, ...g1 }, 'good'); assert.equal(g2.interval_days, 6);
  const g3 = schedule({ ...c, ...g2 }, 'good'); assert.ok(g3.interval_days >= 14);
  const f = schedule({ ...c, ...g3 }, 'again'); assert.equal(f.reps, 0); assert.equal(f.lapses, 1); assert.ok(f.ease < g3.ease);

  const a = await signup('c1@x.com', 'Cy');
  const deck = (await call('/api/flashcards/decks', { method: 'POST', token: a.accessToken, body: { name: 'CS' } })).data.deck;
  const gen = await call(`/api/flashcards/decks/${deck.id}/generate`, { method: 'POST', token: a.accessToken, body: { text: 'Photosynthesis is the process plants use to convert light into energy. A mitochondrion is the organelle that produces ATP in a cell.' } });
  assert.equal(gen.status, 201); assert.ok(gen.data.added >= 1);
  const due = (await call('/api/flashcards/due', { token: a.accessToken })).data.cards;
  assert.equal(due.length, gen.data.added);
  const rev = (await call(`/api/flashcards/cards/${due[0].id}/review`, { method: 'POST', token: a.accessToken, body: { grade: 'good' } })).data.card;
  assert.equal(rev.intervalDays, 1);
  assert.equal((await call('/api/flashcards/due', { token: a.accessToken })).data.cards.length, due.length - 1);
  assert.equal((await call('/api/flashcards/decks', { token: a.accessToken })).data.decks[0].total, gen.data.added);
});

test('tasks + planner respects deadlines and daily capacity', async () => {
  const a = await signup('t1@x.com', 'Tia');
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await call('/api/ai/plan', { method: 'POST', token: a.accessToken, body: {} })).status, 422);
  await call('/api/tasks', { method: 'POST', token: a.accessToken, body: { title: 'Physics', estimateMin: 120, dueDate: today, priority: 3 } });
  await call('/api/tasks', { method: 'POST', token: a.accessToken, body: { title: 'Maths', estimateMin: 100, priority: 2 } });
  const plan = (await call('/api/ai/plan', { method: 'POST', token: a.accessToken, body: { days: 3, minutesPerDay: 120 } })).data;
  assert.equal(plan.plan[0].blocks[0].title, 'Physics', 'earliest deadline scheduled first');
  const day = (d) => d.blocks.reduce((s, b) => s + b.minutes, 0);
  assert.ok(plan.plan.every((d) => day(d) <= 120));
  assert.equal(plan.plan.flatMap((d) => d.blocks).filter((b) => b.title === 'Maths').reduce((s, b) => s + b.minutes, 0), 100);
  const chat = (await call('/api/ai/chat', { method: 'POST', token: a.accessToken, body: { message: 'hi' } })).data;
  assert.equal(chat.mode, 'rule-based');
  assert.ok((await call('/api/ai/coach', { method: 'POST', token: a.accessToken, body: { focusMinutesToday: 10, goalMinutes: 60 } })).data.text.includes('50 min'));
});

test('focus lab: category ranking, friends scope, opt-in global, status sharing', async () => {
  const a = await signup('fl-a@x.com', 'Ana'); const b = await signup('fl-b@x.com', 'Ben'); const c = await signup('fl-c@x.com', 'Cy');
  const today = new Date().toISOString().slice(0, 10);
  const push = (u, rows) => call('/api/focus/study-daily', { method: 'POST', token: u.accessToken, body: { rows } });
  assert.equal((await push(a, [{ day: today, category: 'coding', minutes: 90 }, { day: today, category: 'school', minutes: 30 }])).status, 200);
  await push(b, [{ day: today, category: 'coding', minutes: 120 }]); await push(c, [{ day: today, category: 'coding', minutes: 500 }]);
  assert.equal((await push(a, [{ day: today, category: 'bogus', minutes: 5 }])).status, 400, 'unknown category rejected');
  assert.equal((await push(a, [{ day: today, category: 'coding', minutes: 99999 }])).status, 400, 'absurd minutes rejected');
  // not friends yet: only me
  let r = (await call('/api/rank/category?category=coding&range=week&scope=friends', { token: a.accessToken })).data;
  assert.equal(r.total, 1); assert.equal(r.me.rank, 1);
  await call('/api/friends/request', { method: 'POST', token: a.accessToken, body: { email: 'fl-b@x.com' } });
  const pending = (await call('/api/friends/pending', { token: b.accessToken })).data.incoming[0];
  await call(`/api/friends/${pending.id}/accept`, { method: 'POST', token: b.accessToken });
  r = (await call('/api/rank/category?category=coding&range=week&scope=friends', { token: a.accessToken })).data;
  assert.deepEqual(r.leaderboard.map((x) => [x.displayName, x.minutes]), [['Ben', 120], ['Ana', 90]]); assert.equal(r.me.rank, 2);
  assert.ok(!r.leaderboard.some((x) => x.displayName === 'Cy'), 'strangers never appear in friends scope');
  // global is opt-in
  let g = (await call('/api/rank/category?category=coding&range=week&scope=global', { token: a.accessToken })).data;
  assert.deepEqual(g.leaderboard.map((x) => x.displayName), ['Ana']);
  assert.equal((await call('/api/rank/privacy', { method: 'PUT', token: c.accessToken, body: { rankPublic: true } })).data.rankPublic, true);
  g = (await call('/api/rank/category?category=coding&range=week&scope=global', { token: a.accessToken })).data;
  assert.deepEqual(g.leaderboard.map((x) => x.displayName), ['Cy', 'Ana']); assert.equal(g.me.rank, 2);
  // re-push replaces; zero removes
  await push(a, [{ day: today, category: 'coding', minutes: 0 }]);
  assert.equal((await call('/api/rank/category?category=coding&range=all&scope=friends', { token: a.accessToken })).data.me, null);
  // status sharing reaches friends only
  await call('/api/focus/status', { method: 'PUT', token: b.accessToken, body: { status: { label: '💻 Coding', endsAt: Date.now() + 600000, strict: true } } });
  assert.equal((await call('/api/focus/status/friends', { token: a.accessToken })).data.statuses[0].label, '💻 Coding');
  assert.equal((await call('/api/focus/status/friends', { token: c.accessToken })).data.statuses.length, 0);
  await call('/api/focus/status', { method: 'PUT', token: b.accessToken, body: { status: null } });
  assert.equal((await call('/api/focus/status/friends', { token: a.accessToken })).data.statuses.length, 0);
});
