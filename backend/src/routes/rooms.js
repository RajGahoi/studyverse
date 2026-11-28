import { Router } from 'express';
import crypto from 'node:crypto';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z, publicUser } from '../util.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const newCode = () => 'SV-' + Array.from(crypto.randomBytes(5), (b) => ALPHABET[b % ALPHABET.length]).join('');

export function roomsRouter(db, presence) {
  const r = Router();

  function uniqueCode() {
    for (let i = 0; i < 10; i++) { const c = newCode(); if (!db.prepare('SELECT 1 FROM rooms WHERE code=?').get(c)) return c; }
    throw new HttpError(500, 'Could not allocate a room code');
  }
  const membership = (roomId, userId) => db.prepare('SELECT * FROM room_members WHERE room_id=? AND user_id=?').get(roomId, userId);
  function mustBeMember(roomId, userId) {
    const m = membership(roomId, userId);
    if (!m) throw new HttpError(404, 'Room not found');
    return m;
  }
  const mustBeOwner = (roomId, userId) => { if (mustBeMember(roomId, userId).role !== 'OWNER') throw new HttpError(403, 'Only the room owner can do that'); };

  // Exported so the socket layer can reuse the exact same shape.
  r.shape = (roomId) => {
    const room = db.prepare('SELECT * FROM rooms WHERE id=?').get(roomId);
    if (!room) return null;
    const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const members = db.prepare('SELECT m.role, m.joined_at, u.* FROM room_members m JOIN users u ON u.id=m.user_id WHERE m.room_id=? ORDER BY m.joined_at').all(roomId)
      .map((m) => {
        // Compute this member's total focused time this week (from focus logs)
        const log = db.prepare('SELECT COALESCE(SUM(focused_ms),0) AS totalMs FROM focus_logs WHERE user_id=? AND day >= ?').get(m.id, since);
        // Also check if they have a currently active running session right now
        const activeSess = db.prepare("SELECT title, started_at, paused_at, accumulated_ms, status FROM study_sessions WHERE user_id=? AND status IN ('ACTIVE','PAUSED') LIMIT 1").get(m.id);
        const liveSessionMs = activeSess ? (activeSess.accumulated_ms + (activeSess.status === 'ACTIVE' ? now() - (activeSess.paused_at || activeSess.started_at) : 0)) : 0;
        const totalMinutes = Math.round(((log?.totalMs || 0) + liveSessionMs) / 60000);
        return {
          userId: m.id,
          role: m.role,
          presence: presence.get(m.id),
          studyMinutes: totalMinutes,
          activeSession: activeSess ? { title: activeSess.title, status: activeSess.status, minutes: Math.round(liveSessionMs / 60000) } : null,
          user: publicUser(m)
        };
      });
    return { id: room.id, name: room.name, code: room.code, ownerId: room.owner_id, createdAt: room.created_at, members };
  };

  r.post('/', wrap((req, res) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
    const id = uid();
    db.transaction(() => {
      db.prepare('INSERT INTO rooms (id,name,code,owner_id,created_at) VALUES (?,?,?,?,?)').run(id, name, uniqueCode(), req.user.id, now());
      db.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at) VALUES (?,?,'OWNER',?)").run(id, req.user.id, now());
    })();
    res.status(201).json({ room: r.shape(id) });
  }));

  r.post('/join', wrap((req, res) => {
    const { code } = parse(z.object({ code: z.string().trim().min(3).max(20) }), req.body);
    const room = db.prepare('SELECT * FROM rooms WHERE code=?').get(code.toUpperCase());
    if (!room) throw new HttpError(404, 'No room with that code');
    if (!membership(room.id, req.user.id)) {
      const count = db.prepare('SELECT COUNT(*) c FROM room_members WHERE room_id=?').get(room.id).c;
      if (count >= 50) throw new HttpError(409, 'This room is full');
      db.prepare("INSERT INTO room_members (room_id,user_id,role,joined_at) VALUES (?,?,'MEMBER',?)").run(room.id, req.user.id, now());
      presence.emitRoom(room.id, 'room:member_joined', { userId: req.user.id });
    }
    res.json({ room: r.shape(room.id) });
  }));

  r.get('/', wrap((req, res) => {
    const ids = db.prepare('SELECT room_id FROM room_members WHERE user_id=?').all(req.user.id);
    res.json({ rooms: ids.map((x) => r.shape(x.room_id)) });
  }));

  r.get('/:id', wrap((req, res) => { mustBeMember(req.params.id, req.user.id); res.json({ room: r.shape(req.params.id) }); }));

  r.post('/:id/leave', wrap((req, res) => {
    const m = mustBeMember(req.params.id, req.user.id);
    if (m.role === 'OWNER') throw new HttpError(409, 'Owners cannot leave — delete the room instead');
    db.prepare('DELETE FROM room_members WHERE room_id=? AND user_id=?').run(req.params.id, req.user.id);
    presence.emitRoom(req.params.id, 'room:member_left', { userId: req.user.id });
    res.json({ ok: true });
  }));

  r.delete('/:id', wrap((req, res) => {
    mustBeOwner(req.params.id, req.user.id);
    presence.emitRoom(req.params.id, 'room:deleted');
    db.prepare('DELETE FROM rooms WHERE id=?').run(req.params.id);
    res.status(204).end();
  }));

  r.delete('/:id/members/:userId', wrap((req, res) => {
    mustBeOwner(req.params.id, req.user.id);
    if (req.params.userId === req.user.id) throw new HttpError(400, 'Owner cannot remove themselves');
    db.prepare('DELETE FROM room_members WHERE room_id=? AND user_id=?').run(req.params.id, req.params.userId);
    presence.emitRoom(req.params.id, 'room:member_removed', { userId: req.params.userId });
    res.status(204).end();
  }));

  r.post('/:id/regenerate-code', wrap((req, res) => {
    mustBeOwner(req.params.id, req.user.id);
    db.prepare('UPDATE rooms SET code=? WHERE id=?').run(uniqueCode(), req.params.id);
    res.json({ room: r.shape(req.params.id) });
  }));

  r.post('/:id/goals', wrap((req, res) => {
    mustBeMember(req.params.id, req.user.id);
    const { title, targetMinutes } = parse(z.object({ title: z.string().trim().min(1).max(120), targetMinutes: z.number().int().min(1).max(100000) }), req.body);
    const goal = { id: uid(), roomId: req.params.id, title, targetMinutes, createdBy: req.user.id, createdAt: now() };
    db.prepare('INSERT INTO room_goals VALUES (?,?,?,?,?,?)').run(goal.id, goal.roomId, title, targetMinutes, goal.createdBy, goal.createdAt);
    presence.emitRoom(req.params.id, 'room:goal_added', { goalId: goal.id });
    res.status(201).json({ goal });
  }));

  r.get('/:id/goals', wrap((req, res) => {
    mustBeMember(req.params.id, req.user.id);
    const goals = db.prepare('SELECT id, room_id AS roomId, title, target_minutes AS targetMinutes, created_by AS createdBy, created_at AS createdAt FROM room_goals WHERE room_id=? ORDER BY created_at').all(req.params.id);
    res.json({ goals });
  }));

  // Room leaderboard for this week (focused minutes, from completed sessions + synced missions).
  r.get('/:id/leaderboard', wrap((req, res) => {
    mustBeMember(req.params.id, req.user.id);
    const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const rows = db.prepare(`
      SELECT u.id, u.display_name AS displayName, COALESCE(SUM(f.focused_ms),0) AS focusedMs
      FROM room_members m JOIN users u ON u.id = m.user_id
      LEFT JOIN focus_logs f ON f.user_id = u.id AND f.day >= ?
      WHERE m.room_id = ? GROUP BY u.id ORDER BY focusedMs DESC`).all(since, req.params.id);
    res.json({ since, leaderboard: rows.map((x, i) => ({ rank: i + 1, userId: x.id, displayName: x.displayName, focusMinutes: Math.round(x.focusedMs / 60000) })) });
  }));

  r.membership = membership;
  return r;
}
