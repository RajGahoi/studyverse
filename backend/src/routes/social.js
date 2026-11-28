import { Router } from 'express';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z, publicUser } from '../util.js';

export function friendsRouter(db) {
  const r = Router();
  const me = (req) => req.user.id;

  r.get('/', wrap((req, res) => {
    const rows = db.prepare(`
      SELECT f.id AS friendshipId, u.* FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.requester_id = @id THEN f.addressee_id ELSE f.requester_id END
      WHERE (f.requester_id = @id OR f.addressee_id = @id) AND f.status = 'ACCEPTED'
      ORDER BY u.display_name`).all({ id: me(req) });
    res.json({ friends: rows.map((u) => ({ friendshipId: u.friendshipId, ...publicUser(u) })) });
  }));

  r.get('/pending', wrap((req, res) => {
    const incoming = db.prepare(`SELECT f.id, u.id AS uid, u.email, u.display_name FROM friendships f JOIN users u ON u.id = f.requester_id WHERE f.addressee_id = ? AND f.status = 'PENDING'`).all(me(req));
    const outgoing = db.prepare(`SELECT f.id, u.id AS uid, u.email, u.display_name FROM friendships f JOIN users u ON u.id = f.addressee_id WHERE f.requester_id = ? AND f.status = 'PENDING'`).all(me(req));
    const shape = (x) => ({ id: x.id, user: { id: x.uid, email: x.email, displayName: x.display_name } });
    res.json({ incoming: incoming.map(shape), outgoing: outgoing.map(shape) });
  }));

  r.post('/request', wrap((req, res) => {
    const { email } = parse(z.object({ email: z.string().email() }), req.body);
    const target = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
    if (!target) throw new HttpError(404, 'No StudyVerse user with that email');
    if (target.id === me(req)) throw new HttpError(400, "You can't add yourself");
    const existing = db.prepare('SELECT * FROM friendships WHERE (requester_id=@a AND addressee_id=@b) OR (requester_id=@b AND addressee_id=@a)').get({ a: me(req), b: target.id });
    if (existing) {
      if (existing.status === 'ACCEPTED') throw new HttpError(409, 'Already friends');
      // They already asked us: sending a request back just accepts it.
      if (existing.requester_id === target.id) { db.prepare("UPDATE friendships SET status='ACCEPTED' WHERE id=?").run(existing.id); return res.json({ status: 'ACCEPTED' }); }
      throw new HttpError(409, 'Request already sent');
    }
    db.prepare('INSERT INTO friendships (id,requester_id,addressee_id,created_at) VALUES (?,?,?,?)').run(uid(), me(req), target.id, now());
    res.status(201).json({ status: 'PENDING' });
  }));

  const ownPending = (req) => {
    const f = db.prepare("SELECT * FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'PENDING'").get(req.params.id, me(req));
    if (!f) throw new HttpError(404, 'Request not found');
    return f;
  };
  r.post('/:id/accept', wrap((req, res) => { ownPending(req); db.prepare("UPDATE friendships SET status='ACCEPTED' WHERE id=?").run(req.params.id); res.json({ ok: true }); }));
  r.post('/:id/reject', wrap((req, res) => { ownPending(req); db.prepare('DELETE FROM friendships WHERE id=?').run(req.params.id); res.json({ ok: true }); }));
  r.delete('/:id', wrap((req, res) => {
    const n = db.prepare('DELETE FROM friendships WHERE id=? AND (requester_id=? OR addressee_id=?)').run(req.params.id, me(req), me(req)).changes;
    if (!n) throw new HttpError(404, 'Friendship not found');
    res.status(204).end();
  }));
  return r;
}

export const friendIds = (db, userId) => db.prepare(`
  SELECT CASE WHEN requester_id = @id THEN addressee_id ELSE requester_id END AS id FROM friendships
  WHERE (requester_id = @id OR addressee_id = @id) AND status = 'ACCEPTED'`).all({ id: userId }).map((r) => r.id);
