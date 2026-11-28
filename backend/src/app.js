import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import http from 'node:http';
import { Server as IOServer } from 'socket.io';
import { config } from './config.js';
import { openDb } from './db.js';
import { HttpError } from './util.js';
import { authRouter, requireAuth, verifyAccess } from './auth.js';
import { createPresence } from './presence.js';
import { friendsRouter } from './routes/social.js';
import { roomsRouter } from './routes/rooms.js';
import { sessionsRouter } from './routes/sessions.js';
import { boardsRouter } from './routes/boards.js';
import { syncRouter } from './routes/sync.js';
import { flashcardsRouter } from './routes/flashcards.js';
import { tasksRouter, aiRouter } from './routes/tasks.js';
import { focusLabRouter } from './routes/focuslab.js';
import { aiMode } from './ai.js';

// Chrome extensions call from chrome-extension://<id>, so allow that scheme plus any configured origins.
const originAllowed = (origin) => !origin || origin.startsWith('chrome-extension://') || config.corsOrigins.includes(origin) || (!config.isProd && /^http:\/\/localhost(:\d+)?$/.test(origin));
const corsOpts = { origin: (o, cb) => cb(null, originAllowed(o)), credentials: true };

export function createApp({ dbFile } = {}) {
  const db = openDb(dbFile);
  const app = express();
  const server = http.createServer(app);
  const io = new IOServer(server, { cors: corsOpts });
  const presence = createPresence(db);
  presence.attach(io);

  app.use(helmet());
  app.use(cors(corsOpts));
  // /api/sync carries a large backup bundle and sets its own body limit.
  app.use((req, res, next) => (req.path === '/api/sync' && req.method === 'PUT' ? next() : express.json({ limit: '1mb' })(req, res, next)));

  app.get('/health', (_req, res) => res.json({ ok: true, ai: aiMode(), time: Date.now() }));

  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts, try again later' } });
  const aiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, keyGenerator: (req) => req.user?.id || req.ip, message: { error: 'Slow down — AI is limited to 20 requests a minute' } });
  const auth = requireAuth(db);

  app.use('/api/auth', authLimiter, authRouter(db));
  const rooms = roomsRouter(db, presence);
  const boards = boardsRouter(db, presence, io);
  app.use('/api/friends', auth, friendsRouter(db));
  app.use('/api/rooms', auth, rooms);
  app.use('/api/sessions', auth, sessionsRouter(db, presence));
  app.use('/api/boards', auth, aiLimiter, boards);
  app.use('/api', auth, syncRouter(db));
  app.use('/api', auth, focusLabRouter(db));
  app.use('/api/flashcards', auth, aiLimiter, flashcardsRouter(db));
  app.use('/api/tasks', auth, tasksRouter(db));
  app.use('/api/ai', auth, aiLimiter, aiRouter(db));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : err.message, ...(err.extra || {}) });
  });

  // ------------------------------------------------------------ realtime ---
  io.use((socket, next) => {
    try {
      const id = verifyAccess(socket.handshake.auth?.token || '');
      const user = db.prepare('SELECT id FROM users WHERE id=?').get(id);
      if (!user) return next(new Error('Unknown user'));
      socket.data.userId = id; next();
    } catch { next(new Error('Authentication failed')); }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    presence.connect(userId);

    socket.on('room:join', ({ roomId } = {}) => {
      if (!rooms.membership(roomId, userId)) return socket.emit('error:forbidden', { roomId });
      socket.join(`room:${roomId}`);
      socket.emit('room:joined', { roomId, members: rooms.shape(roomId).members });
    });
    socket.on('room:leave', ({ roomId } = {}) => socket.leave(`room:${roomId}`));

    // Manual "I'm on a break" toggle — shows as BREAK to everyone in your rooms.
    socket.on('presence:break', ({ on } = {}) => presence.setBreak(userId, !!on));

    socket.on('board:join', ({ boardId } = {}) => {
      if (!boards.canAccessBoard(boardId, userId)) return socket.emit('error:forbidden', { boardId });
      socket.join(`board:${boardId}`);
      socket.data.boardId = boardId;
    });
    socket.on('board:cursor', ({ x, y } = {}) => {
      if (!socket.data.boardId || !Number.isFinite(x) || !Number.isFinite(y)) return;
      socket.to(`board:${socket.data.boardId}`).emit('board:cursor', { userId, x, y });
    });

    socket.on('disconnect', () => presence.disconnect(userId));
  });

  return { app, server, io, db, presence };
}
