import { Router, json } from 'express';
import { now } from '../db.js';
import { HttpError, wrap, parse, z, dayKey } from '../util.js';
import { friendIds } from './social.js';

export function syncRouter(db) {
  const r = Router();

  // ---- cloud backup of the extension's exportAllData() bundle ---------------
  r.get('/sync', wrap((req, res) => {
    const row = db.prepare('SELECT * FROM cloud_backups WHERE user_id=?').get(req.user.id);
    if (!row) return res.json({ bundle: null, updatedAt: null });
    res.json({ bundle: JSON.parse(row.bundle), updatedAt: row.updated_at, device: row.device });
  }));

  r.get('/sync/meta', wrap((req, res) => {
    const row = db.prepare('SELECT updated_at, device, length(bundle) AS bytes FROM cloud_backups WHERE user_id=?').get(req.user.id);
    res.json(row ? { updatedAt: row.updated_at, device: row.device, bytes: row.bytes } : { updatedAt: null });
  }));

  r.put('/sync', json({ limit: '12mb' }), wrap((req, res) => {
    const { bundle, baseUpdatedAt, device, force } = parse(z.object({
      bundle: z.object({}).passthrough(), baseUpdatedAt: z.number().nullable().optional(), device: z.string().max(80).optional(), force: z.boolean().optional()
    }), req.body);
    const existing = db.prepare('SELECT updated_at FROM cloud_backups WHERE user_id=?').get(req.user.id);
    // Optimistic concurrency: refuse to silently overwrite a newer backup from another device.
    if (existing && !force && baseUpdatedAt !== undefined && baseUpdatedAt !== existing.updated_at) {
      throw Object.assign(new HttpError(409, 'Cloud backup changed since you last synced (another device?)'), { extra: { serverUpdatedAt: existing.updated_at } });
    }
    // Never store credentials, even if a client mistakenly includes them.
    delete bundle.backendSession;
    const t = now();
    db.prepare('INSERT INTO cloud_backups (user_id,bundle,updated_at,device) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET bundle=excluded.bundle, updated_at=excluded.updated_at, device=excluded.device')
      .run(req.user.id, JSON.stringify(bundle), t, device || null);
    res.json({ updatedAt: t });
  }));

  // ---- focus logs (finished missions) --------------------------------------
  r.post('/focus/logs', wrap((req, res) => {
    const { missions } = parse(z.object({ missions: z.array(z.object({
      id: z.string().max(100), name: z.string().max(120).optional().nullable(), endedAt: z.number(),
      focusedMs: z.number().min(0).max(86400000), distractedMs: z.number().min(0).max(86400000)
    })).max(500) }), req.body);
    const ins = db.prepare('INSERT OR REPLACE INTO focus_logs VALUES (?,?,?,?,?,?,?)');
    db.transaction(() => { for (const m of missions) ins.run(req.user.id, m.id, dayKey(m.endedAt), m.name || null, Math.round(m.focusedMs), Math.round(m.distractedMs), m.endedAt); })();
    res.json({ synced: missions.length });
  }));

  // ---- personal stats: totals, per-day minutes, streak ---------------------
  r.get('/stats/me', wrap((req, res) => {
    const days = Math.min(Number(req.query.days || 14), 90);
    const since = dayKey(Date.now() - (days - 1) * 86400000);
    const rows = db.prepare('SELECT day, SUM(focused_ms) f, SUM(distracted_ms) d FROM focus_logs WHERE user_id=? AND day>=? GROUP BY day').all(req.user.id, since);
    const map = Object.fromEntries(rows.map((x) => [x.day, x]));
    const series = Array.from({ length: days }, (_, i) => {
      const day = dayKey(Date.now() - (days - 1 - i) * 86400000);
      const x = map[day]; const f = x?.f || 0; const d = x?.d || 0;
      return { day, focusMinutes: Math.round(f / 60000), focusPct: f + d ? Math.round((f / (f + d)) * 100) : null };
    });
    const allDays = new Set(db.prepare('SELECT DISTINCT day FROM focus_logs WHERE user_id=?').all(req.user.id).map((x) => x.day));
    let streak = 0; let cursor = Date.now();
    if (!allDays.has(dayKey(cursor))) cursor -= 86400000; // today may not be done yet
    while (allDays.has(dayKey(cursor))) { streak++; cursor -= 86400000; }
    res.json({ series, streak, totalFocusMinutes: Math.round(db.prepare('SELECT COALESCE(SUM(focused_ms),0) s FROM focus_logs WHERE user_id=?').get(req.user.id).s / 60000) });
  }));

  // ---- leaderboard: me + friends, week / month / all ------------------------
  r.get('/leaderboard', wrap((req, res) => {
    const range = z.enum(['week', 'month', 'all']).catch('week').parse(req.query.range);
    const since = range === 'all' ? '0000-00-00' : dayKey(Date.now() - (range === 'week' ? 6 : 29) * 86400000);
    const ids = [req.user.id, ...friendIds(db, req.user.id)];
    const q = db.prepare(`SELECT u.id, u.display_name AS displayName, COALESCE(SUM(f.focused_ms),0) AS ms, COUNT(DISTINCT f.day) AS activeDays
      FROM users u LEFT JOIN focus_logs f ON f.user_id=u.id AND f.day>=? WHERE u.id=? GROUP BY u.id`);
    const rows = ids.map((id) => q.get(since, id)).sort((a, b) => b.ms - a.ms);
    res.json({ range, since, leaderboard: rows.map((x, i) => ({ rank: i + 1, userId: x.id, displayName: x.displayName, focusMinutes: Math.round(x.ms / 60000), activeDays: x.activeDays, isMe: x.id === req.user.id })) });
  }));
  return r;
}
