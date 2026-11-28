import { Router } from 'express';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z, dayKey } from '../util.js';

export function sessionsRouter(db, presence) {
  const r = Router();
  const shape = (s) => s && ({
    id: s.id, title: s.title, roomId: s.room_id, status: s.status, startedAt: s.started_at, endedAt: s.ended_at,
    focusedMs: s.accumulated_ms + (s.status === 'ACTIVE' ? now() - (s.paused_at || s.started_at) : 0)
  });
  // paused_at doubles as "time the current running stretch began" while ACTIVE.
  const get = (req) => {
    const s = db.prepare('SELECT * FROM study_sessions WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
    if (!s) throw new HttpError(404, 'Session not found');
    return s;
  };

  r.post('/start', wrap((req, res) => {
    const { title, roomId } = parse(z.object({ title: z.string().trim().min(1).max(120), roomId: z.string().optional().nullable() }), req.body);
    if (db.prepare("SELECT 1 FROM study_sessions WHERE user_id=? AND status IN ('ACTIVE','PAUSED')").get(req.user.id)) throw new HttpError(409, 'You already have a session in progress');
    if (roomId && !db.prepare('SELECT 1 FROM room_members WHERE room_id=? AND user_id=?').get(roomId, req.user.id)) throw new HttpError(403, 'You are not a member of that room');
    const id = uid(); const t = now();
    db.prepare("INSERT INTO study_sessions (id,user_id,room_id,title,status,started_at,paused_at) VALUES (?,?,?,?, 'ACTIVE',?,?)").run(id, req.user.id, roomId || null, title, t, t);
    presence.notify(req.user.id);
    res.status(201).json({ session: shape(db.prepare('SELECT * FROM study_sessions WHERE id=?').get(id)) });
  }));

  r.post('/:id/pause', wrap((req, res) => {
    const s = get(req);
    if (s.status !== 'ACTIVE') throw new HttpError(409, 'Session is not running');
    db.prepare("UPDATE study_sessions SET status='PAUSED', accumulated_ms = accumulated_ms + ?, paused_at=? WHERE id=?").run(now() - s.paused_at, now(), s.id);
    presence.notify(req.user.id);
    res.json({ session: shape(db.prepare('SELECT * FROM study_sessions WHERE id=?').get(s.id)) });
  }));

  r.post('/:id/resume', wrap((req, res) => {
    const s = get(req);
    if (s.status !== 'PAUSED') throw new HttpError(409, 'Session is not paused');
    db.prepare("UPDATE study_sessions SET status='ACTIVE', paused_at=? WHERE id=?").run(now(), s.id);
    presence.notify(req.user.id);
    res.json({ session: shape(db.prepare('SELECT * FROM study_sessions WHERE id=?').get(s.id)) });
  }));

  function finish(req, res, status) {
    const s = get(req);
    if (!['ACTIVE', 'PAUSED'].includes(s.status)) throw new HttpError(409, 'Session already finished');
    const total = s.accumulated_ms + (s.status === 'ACTIVE' ? now() - s.paused_at : 0);
    db.transaction(() => {
      db.prepare('UPDATE study_sessions SET status=?, ended_at=?, accumulated_ms=?, paused_at=NULL WHERE id=?').run(status, now(), total, s.id);
      // Completed sessions feed the leaderboards just like synced missions.
      if (status === 'COMPLETED' && total > 0) {
        db.prepare('INSERT OR REPLACE INTO focus_logs VALUES (?,?,?,?,?,?,?)').run(req.user.id, `session:${s.id}`, dayKey(), s.title, total, 0, now());
      }
    })();
    presence.notify(req.user.id);
    res.json({ session: shape(db.prepare('SELECT * FROM study_sessions WHERE id=?').get(s.id)) });
  }
  r.post('/:id/complete', wrap((req, res) => finish(req, res, 'COMPLETED')));
  r.post('/:id/abandon', wrap((req, res) => finish(req, res, 'ABANDONED')));

  r.get('/active', wrap((req, res) => {
    const s = db.prepare("SELECT * FROM study_sessions WHERE user_id=? AND status IN ('ACTIVE','PAUSED') LIMIT 1").get(req.user.id);
    res.json({ session: shape(s) || null });
  }));
  return r;
}
