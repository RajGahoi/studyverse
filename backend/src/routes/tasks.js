import { Router } from 'express';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z } from '../util.js';
import { makePlan, runTool, chat, coach, aiMode } from '../ai.js';

const taskBody = z.object({
  title: z.string().trim().min(1).max(160), subject: z.string().max(60).optional().nullable(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  estimateMin: z.number().int().min(5).max(2400).optional().nullable(), priority: z.number().int().min(1).max(3).optional()
});
const shape = (t) => ({ id: t.id, title: t.title, subject: t.subject, dueDate: t.due_date, estimateMin: t.estimate_min, priority: t.priority, done: !!t.done });

export function tasksRouter(db) {
  const r = Router();
  r.get('/', wrap((req, res) => {
    res.json({ tasks: db.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY done, COALESCE(due_date,\'9999\'), priority DESC').all(req.user.id).map(shape) });
  }));
  r.post('/', wrap((req, res) => {
    const b = parse(taskBody, req.body); const id = uid();
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,0,?,?)').run(id, req.user.id, b.title, b.subject ?? null, b.dueDate ?? null, b.estimateMin ?? null, b.priority ?? 2, now(), now());
    res.status(201).json({ task: shape(db.prepare('SELECT * FROM tasks WHERE id=?').get(id)) });
  }));
  r.patch('/:id', wrap((req, res) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
    if (!t) throw new HttpError(404, 'Task not found');
    const b = parse(taskBody.partial().extend({ done: z.boolean().optional() }), req.body);
    db.prepare('UPDATE tasks SET title=?, subject=?, due_date=?, estimate_min=?, priority=?, done=?, updated_at=? WHERE id=?')
      .run(b.title ?? t.title, b.subject !== undefined ? b.subject : t.subject, b.dueDate !== undefined ? b.dueDate : t.due_date,
        b.estimateMin !== undefined ? b.estimateMin : t.estimate_min, b.priority ?? t.priority, b.done !== undefined ? +b.done : t.done, now(), t.id);
    res.json({ task: shape(db.prepare('SELECT * FROM tasks WHERE id=?').get(t.id)) });
  }));
  r.delete('/:id', wrap((req, res) => {
    if (!db.prepare('DELETE FROM tasks WHERE id=? AND user_id=?').run(req.params.id, req.user.id).changes) throw new HttpError(404, 'Task not found');
    res.status(204).end();
  }));
  return r;
}

export function aiRouter(db) {
  const r = Router();
  r.get('/status', (_req, res) => res.json({ mode: aiMode() }));

  r.post('/run', wrap(async (req, res) => {
    const { action, text } = parse(z.object({ action: z.enum(['explain', 'summarize', 'notes', 'quiz', 'flashcards']), text: z.string().min(3).max(12000) }), req.body);
    res.json({ result: await runTool(action, text), mode: aiMode() });
  }));

  // Builds a day-by-day plan from the user's saved (not-done) tasks or ones passed in.
  r.post('/plan', wrap(async (req, res) => {
    const b = parse(z.object({ days: z.number().int().min(1).max(30).default(7), minutesPerDay: z.number().int().min(30).max(720).default(180), startDate: z.string().optional(), tasks: z.array(taskBody).optional() }), req.body);
    const tasks = b.tasks || db.prepare('SELECT * FROM tasks WHERE user_id=? AND done=0').all(req.user.id).map(shape);
    if (!tasks.length) throw new HttpError(422, 'Add some tasks first, then I can plan them');
    res.json(await makePlan({ tasks, days: b.days, minutesPerDay: b.minutesPerDay, startDate: b.startDate }));
  }));

  r.post('/chat', wrap(async (req, res) => {
    const b = parse(z.object({ message: z.string().min(1).max(1000), context: z.record(z.any()).optional(), history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(1000) })).max(12).optional() }), req.body);
    res.json(await chat(b));
  }));

  r.post('/coach', wrap(async (req, res) => {
    res.json(await coach(parse(z.object({}).passthrough(), req.body)));
  }));
  return r;
}
