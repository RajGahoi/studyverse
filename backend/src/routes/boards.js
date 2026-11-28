import { Router } from 'express';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z } from '../util.js';
import { runTool } from '../ai.js';

// Same rules as the extension's shared/boardReducer.js — keep in sync.
const KIND_BY_TYPE = {
  STROKE_ADD: 'strokes', STROKE_UPDATE: 'strokes', STROKE_DELETE: 'strokes',
  TEXT_ADD: 'texts', TEXT_UPDATE: 'texts', TEXT_DELETE: 'texts',
  SHAPE_ADD: 'shapes', SHAPE_UPDATE: 'shapes', SHAPE_DELETE: 'shapes',
  NOTE_ADD: 'notes', NOTE_UPDATE: 'notes', NOTE_DELETE: 'notes'
};
export function materialize(ops) {
  const state = { strokes: {}, texts: {}, shapes: {}, notes: {} };
  for (const op of ops) {
    const kind = KIND_BY_TYPE[op.type]; const id = op.payload?.elementId;
    if (!kind || !id) continue;
    if (op.type.endsWith('_DELETE')) delete state[kind][id]; else state[kind][id] = op.payload;
  }
  return state;
}

export function boardsRouter(db, presence, io) {
  const r = Router();
  const opShape = (o) => ({ id: o.id, boardId: o.board_id, seq: o.seq, userId: o.user_id, type: o.type, payload: JSON.parse(o.payload), clientOpId: o.client_op_id, createdAt: o.created_at });

  const canAccess = (board, userId) => board.owner_id === userId ||
    (board.room_id && db.prepare('SELECT 1 FROM room_members WHERE room_id=? AND user_id=?').get(board.room_id, userId));
  const load = (req) => {
    const b = db.prepare('SELECT * FROM boards WHERE id=?').get(req.params.id);
    if (!b || !canAccess(b, req.user.id)) throw new HttpError(404, 'Board not found');
    return b;
  };
  r.canAccessBoard = (boardId, userId) => { const b = db.prepare('SELECT * FROM boards WHERE id=?').get(boardId); return !!(b && canAccess(b, userId)); };

  r.post('/', wrap((req, res) => {
    const { title, roomId } = parse(z.object({ title: z.string().trim().min(1).max(100), roomId: z.string().optional().nullable() }), req.body);
    if (roomId && !db.prepare('SELECT 1 FROM room_members WHERE room_id=? AND user_id=?').get(roomId, req.user.id)) throw new HttpError(403, 'You are not a member of that room');
    const id = uid();
    db.prepare('INSERT INTO boards (id,title,room_id,owner_id,created_at) VALUES (?,?,?,?,?)').run(id, title, roomId || null, req.user.id, now());
    res.status(201).json({ board: { id, title, roomId: roomId || null, ownerId: req.user.id } });
  }));

  r.get('/', wrap((req, res) => {
    const rows = db.prepare(`SELECT * FROM boards WHERE owner_id=@u OR room_id IN (SELECT room_id FROM room_members WHERE user_id=@u) ORDER BY created_at DESC`).all({ u: req.user.id });
    res.json({ boards: rows.map((b) => ({ id: b.id, title: b.title, roomId: b.room_id, ownerId: b.owner_id, createdAt: b.created_at })) });
  }));

  r.get('/:id', wrap((req, res) => {
    const b = load(req);
    const ops = db.prepare('SELECT * FROM board_operations WHERE board_id=? ORDER BY seq').all(b.id).map(opShape);
    res.json({ board: { id: b.id, title: b.title, roomId: b.room_id, ownerId: b.owner_id }, state: materialize(ops), lastSeq: ops.length ? ops[ops.length - 1].seq : 0 });
  }));

  r.get('/:id/operations', wrap((req, res) => {
    const b = load(req); const since = Number(req.query.since || 0);
    res.json({ operations: db.prepare('SELECT * FROM board_operations WHERE board_id=? AND seq>? ORDER BY seq').all(b.id, since).map(opShape) });
  }));

  r.post('/:id/operations', wrap((req, res) => {
    const b = load(req);
    const { type, payload, clientOpId } = parse(z.object({ type: z.enum(Object.keys(KIND_BY_TYPE)), payload: z.object({ elementId: z.string().min(1) }).passthrough(), clientOpId: z.string().max(100).optional() }), req.body);
    if (JSON.stringify(payload).length > 100_000) throw new HttpError(413, 'Operation too large');
    // Idempotent: a retried request with the same clientOpId returns the original op.
    if (clientOpId) {
      const dup = db.prepare('SELECT * FROM board_operations WHERE board_id=? AND client_op_id=?').get(b.id, clientOpId);
      if (dup) return res.status(200).json({ operation: opShape(dup) });
    }
    // seq assignment + insert in one immediate transaction => gap-free, race-free.
    const op = db.transaction(() => {
      const seq = (db.prepare('SELECT COALESCE(MAX(seq),0) m FROM board_operations WHERE board_id=?').get(b.id).m) + 1;
      const row = { id: uid(), board_id: b.id, seq, user_id: req.user.id, type, payload: JSON.stringify(payload), client_op_id: clientOpId || null, created_at: now() };
      db.prepare('INSERT INTO board_operations VALUES (@id,@board_id,@seq,@user_id,@type,@payload,@client_op_id,@created_at)').run(row);
      return opShape(row);
    }).immediate();
    io?.to(`board:${b.id}`).emit('board:operation', op);
    res.status(201).json({ operation: op });
  }));

  r.delete('/:id', wrap((req, res) => {
    const b = load(req);
    if (b.owner_id !== req.user.id) throw new HttpError(403, 'Only the board owner can delete it');
    db.prepare('DELETE FROM boards WHERE id=?').run(b.id);
    res.status(204).end();
  }));

  r.post('/:id/ai', wrap(async (req, res) => {
    load(req);
    const { action, text } = parse(z.object({ action: z.enum(['explain', 'summarize', 'notes', 'quiz', 'flashcards']), text: z.string().min(3).max(12000) }), req.body);
    res.json({ result: await runTool(action, text) });
  }));
  return r;
}
