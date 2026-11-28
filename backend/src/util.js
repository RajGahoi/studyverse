import { z } from 'zod';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function parse(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new HttpError(400, `${first.path.join('.') || 'body'}: ${first.message}`);
  }
  return r.data;
}
export { z };

export const publicUser = (u) => ({ id: u.id, email: u.email, displayName: u.display_name });
export const dayKey = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
