import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from './config.js';
import { uid, now } from './db.js';
import { HttpError, wrap, parse, z, publicUser } from './util.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const signAccess = (user) => jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: config.accessTtl });
export const verifyAccess = (token) => jwt.verify(token, config.jwtSecret).sub;

export function requireAuth(db) {
  return (req, _res, next) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return next(new HttpError(401, 'Not signed in'));
    try {
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(verifyAccess(token));
      if (!user) return next(new HttpError(401, 'Account no longer exists'));
      req.user = user;
      next();
    } catch { next(new HttpError(401, 'Session expired')); }
  };
}

function issueRefresh(db, userId) {
  const raw = crypto.randomBytes(48).toString('hex');
  db.prepare('INSERT INTO refresh_tokens (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)')
    .run(uid(), userId, sha(raw), now() + config.refreshTtlMs);
  return raw;
}

export function authRouter(db) {
  const r = Router();
  const creds = z.object({ email: z.string().email().max(200), password: z.string().min(8).max(200) });

  r.post('/register', wrap(async (req, res) => {
    const { email, password, displayName } = parse(creds.extend({ displayName: z.string().trim().min(1).max(60) }), req.body);
    const lower = email.toLowerCase();
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(lower)) throw new HttpError(409, 'An account with that email already exists');
    const user = { id: uid(), email: lower, password_hash: await bcrypt.hash(password, 11), display_name: displayName, created_at: now() };
    db.prepare('INSERT INTO users (id,email,password_hash,display_name,created_at) VALUES (@id,@email,@password_hash,@display_name,@created_at)').run(user);
    res.status(201).json({ user: publicUser(user), accessToken: signAccess(user), refreshToken: issueRefresh(db, user.id) });
  }));

  r.post('/login', wrap(async (req, res) => {
    const { email, password } = parse(creds, req.body);
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
    // Same error for unknown email and wrong password: don't leak which accounts exist.
    if (!user || !(await bcrypt.compare(password, user.password_hash))) throw new HttpError(401, 'Invalid email or password');
    res.json({ user: publicUser(user), accessToken: signAccess(user), refreshToken: issueRefresh(db, user.id) });
  }));

  // Refresh-token rotation: each token is single-use. Replaying a used one fails.
  r.post('/refresh', wrap(async (req, res) => {
    const { refreshToken } = parse(z.object({ refreshToken: z.string().min(10) }), req.body);
    const row = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(sha(refreshToken));
    if (!row || row.revoked || row.expires_at < now()) throw new HttpError(401, 'Refresh token invalid');
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE id = ?').run(row.id);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    res.json({ accessToken: signAccess(user), refreshToken: issueRefresh(db, user.id) });
  }));

  r.post('/logout', wrap(async (req, res) => {
    const t = req.body?.refreshToken;
    if (t) db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?').run(sha(t));
    res.status(204).end();
  }));

  r.get('/me', requireAuth(db), (req, res) => res.json({ user: publicUser(req.user) }));
  return r;
}
