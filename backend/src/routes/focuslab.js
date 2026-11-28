import { Router } from 'express';
import { now } from '../db.js';
import { wrap, parse, z, dayKey } from '../util.js';
import { friendIds } from './social.js';

export const CATEGORIES = ['university', 'coding', 'school', 'language', 'exam', 'other'];
const STATUS_TTL_MS = 15 * 60 * 1000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Focus Lab server side:
 *   POST /focus/study-daily   – device pushes minutes per (day, category); replaces what it sends
 *   GET  /rank/category       – leaderboard inside one study category (friends or opt-in global)
 *   GET/PUT /rank/privacy     – opt in to appearing in global rankings (off by default)
 *   PUT  /focus/status        – "studying now" status shared with friends & room-mates (in-memory, TTL)
 *   GET  /focus/status/friends
 */
export function focusLabRouter(db) {
  const r = Router();
  const statuses = new Map(); // userId -> { status, at }  (single instance by design, like presence)

  r.post('/focus/study-daily', wrap((req, res) => {
    const { rows } = parse(z.object({
      rows: z.array(z.object({ day: z.string().regex(DAY_RE), category: z.enum(CATEGORIES), minutes: z.number().int().min(0).max(1440) })).max(400)
    }), req.body);
    const up = db.prepare('INSERT INTO study_daily (user_id, day, category, minutes) VALUES (?,?,?,?) ON CONFLICT(user_id, day, category) DO UPDATE SET minutes = excluded.minutes');
    const del = db.prepare('DELETE FROM study_daily WHERE user_id=? AND day=? AND category=?');
    db.transaction(() => { for (const x of rows) (x.minutes > 0 ? up.run(req.user.id, x.day, x.category, x.minutes) : del.run(req.user.id, x.day, x.category)); })();
    res.json({ ok: true, count: rows.length });
  }));

  r.get('/rank/privacy', wrap((req, res) => {
    const row = db.prepare('SELECT rank_public FROM user_prefs WHERE user_id=?').get(req.user.id);
    res.json({ rankPublic: !!row?.rank_public });
  }));
  r.put('/rank/privacy', wrap((req, res) => {
    const { rankPublic } = parse(z.object({ rankPublic: z.boolean() }), req.body);
    db.prepare('INSERT INTO user_prefs (user_id, rank_public) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET rank_public=excluded.rank_public').run(req.user.id, rankPublic ? 1 : 0);
    res.json({ rankPublic });
  }));

  r.get('/rank/category', wrap((req, res) => {
    const category = z.enum(CATEGORIES).catch('other').parse(req.query.category);
    const range = z.enum(['week', 'month', 'all']).catch('week').parse(req.query.range);
    const scope = z.enum(['friends', 'global']).catch('friends').parse(req.query.scope);
    const since = range === 'all' ? '0000-00-00' : dayKey(now() - (range === 'week' ? 6 : 29) * 86400000);
    const me = req.user.id;
    const base = `SELECT u.id, u.display_name AS name, SUM(s.minutes) AS minutes FROM study_daily s JOIN users u ON u.id = s.user_id
      WHERE s.category=@category AND s.day>=@since AND `;
    const tail = ' GROUP BY u.id HAVING minutes > 0 ORDER BY minutes DESC, u.display_name ASC';
    const rows = scope === 'friends'
      ? db.prepare(`${base}s.user_id IN (SELECT value FROM json_each(@ids))${tail}`).all({ category, since, ids: JSON.stringify([me, ...friendIds(db, me)]) })
      : db.prepare(`${base}(s.user_id=@me OR s.user_id IN (SELECT user_id FROM user_prefs WHERE rank_public=1))${tail}`).all({ category, since, me });
    const ranked = rows.map((x, i) => ({ rank: i + 1, userId: x.id, displayName: x.name, minutes: x.minutes, isMe: x.id === me }));
    const mine = ranked.find((x) => x.isMe) || null;
    res.json({ category, range, scope, total: ranked.length, me: mine && { rank: mine.rank, minutes: mine.minutes }, leaderboard: ranked.slice(0, 20) });
  }));

  r.put('/focus/status', wrap((req, res) => {
    const { status } = parse(z.object({ status: z.object({ label: z.string().max(120), endsAt: z.number().optional(), strict: z.boolean().optional() }).nullable() }), req.body);
    if (!status) statuses.delete(req.user.id); else statuses.set(req.user.id, { status, at: now() });
    res.json({ ok: true });
  }));

  r.get('/focus/status/friends', wrap((req, res) => {
    const me = req.user.id;
    const mates = db.prepare(`SELECT DISTINCT m2.user_id AS id FROM room_members m1 JOIN room_members m2 ON m1.room_id = m2.room_id WHERE m1.user_id = ? AND m2.user_id <> ?`).all(me, me).map((x) => x.id);
    const ids = [...new Set([...friendIds(db, me), ...mates])];
    const out = [];
    for (const id of ids) {
      const e = statuses.get(id);
      if (!e) continue;
      if (now() - e.at > STATUS_TTL_MS || (e.status.endsAt && e.status.endsAt < now() - 60000)) { statuses.delete(id); continue; }
      const u = db.prepare('SELECT display_name FROM users WHERE id=?').get(id);
      if (u) out.push({ userId: id, displayName: u.display_name, label: e.status.label, endsAt: e.status.endsAt || null, strict: !!e.status.strict });
    }
    res.json({ statuses: out });
  }));
  return r;
}
