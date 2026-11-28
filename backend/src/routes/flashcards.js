import { Router } from 'express';
import { uid, now } from '../db.js';
import { HttpError, wrap, parse, z } from '../util.js';
import { runTool } from '../ai.js';

const DAY = 86400000;
// SM-2 spaced repetition. grade: again | hard | good | easy
export function schedule(card, grade) {
  const q = { again: 1, hard: 3, good: 4, easy: 5 }[grade];
  let { ease, interval_days: interval, reps, lapses } = card;
  let dueIn;
  if (q < 3) { reps = 0; lapses++; interval = 0; dueIn = 10 * 60 * 1000; } // relearn in 10 min
  else {
    reps++;
    interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.round(interval * ease * (grade === 'hard' ? 0.85 : grade === 'easy' ? 1.3 : 1));
    dueIn = interval * DAY;
  }
  ease = Math.max(1.3, ease + 0.1 - (5 - q) * (0.08 + (5 - q) * 0.02));
  return { ease: Math.round(ease * 100) / 100, interval_days: interval, reps, lapses, due_at: now() + dueIn };
}

export function flashcardsRouter(db) {
  const r = Router();
  const cardShape = (c) => ({ id: c.id, deckId: c.deck_id, front: c.front, back: c.back, ease: c.ease, intervalDays: c.interval_days, reps: c.reps, lapses: c.lapses, dueAt: c.due_at });
  const ownDeck = (req, id = req.params.id) => {
    const d = db.prepare('SELECT * FROM decks WHERE id=? AND user_id=?').get(id, req.user.id);
    if (!d) throw new HttpError(404, 'Deck not found');
    return d;
  };

  r.get('/decks', wrap((req, res) => {
    const rows = db.prepare(`SELECT d.id, d.name, COUNT(c.id) AS total, COALESCE(SUM(c.due_at <= ?),0) AS due
      FROM decks d LEFT JOIN cards c ON c.deck_id=d.id WHERE d.user_id=? GROUP BY d.id ORDER BY d.created_at DESC`).all(now(), req.user.id);
    res.json({ decks: rows });
  }));
  r.post('/decks', wrap((req, res) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(80) }), req.body);
    const deck = { id: uid(), name, total: 0, due: 0 };
    db.prepare('INSERT INTO decks VALUES (?,?,?,?)').run(deck.id, req.user.id, name, now());
    res.status(201).json({ deck });
  }));
  r.delete('/decks/:id', wrap((req, res) => { ownDeck(req); db.prepare('DELETE FROM decks WHERE id=?').run(req.params.id); res.status(204).end(); }));

  r.get('/decks/:id/cards', wrap((req, res) => {
    ownDeck(req);
    res.json({ cards: db.prepare('SELECT * FROM cards WHERE deck_id=? ORDER BY created_at').all(req.params.id).map(cardShape) });
  }));

  const cardBody = z.object({ front: z.string().trim().min(1).max(1000), back: z.string().trim().min(1).max(2000) });
  const insertCard = db.prepare('INSERT INTO cards (id,deck_id,user_id,front,back,due_at,created_at) VALUES (?,?,?,?,?,?,?)');

  r.post('/decks/:id/cards', wrap((req, res) => {
    ownDeck(req);
    const { front, back } = parse(cardBody, req.body);
    const id = uid(); insertCard.run(id, req.params.id, req.user.id, front, back, now(), now());
    res.status(201).json({ card: cardShape(db.prepare('SELECT * FROM cards WHERE id=?').get(id)) });
  }));

  // Generate cards from pasted notes (LLM when configured, rule-based otherwise).
  r.post('/decks/:id/generate', wrap(async (req, res) => {
    ownDeck(req);
    const { text, count } = parse(z.object({ text: z.string().min(20).max(12000), count: z.number().int().min(1).max(20).optional() }), req.body);
    const generated = (await runTool('flashcards', text, { count })).filter((c) => c?.front && c?.back).slice(0, count || 12);
    if (!generated.length) throw new HttpError(422, 'Could not find anything to turn into flashcards — try longer, more detailed notes');
    db.transaction(() => generated.forEach((c) => insertCard.run(uid(), req.params.id, req.user.id, String(c.front).slice(0, 1000), String(c.back).slice(0, 2000), now(), now())))();
    res.status(201).json({ added: generated.length });
  }));

  r.delete('/cards/:id', wrap((req, res) => {
    const n = db.prepare('DELETE FROM cards WHERE id=? AND user_id=?').run(req.params.id, req.user.id).changes;
    if (!n) throw new HttpError(404, 'Card not found');
    res.status(204).end();
  }));

  r.get('/due', wrap((req, res) => {
    const limit = Math.min(Number(req.query.limit || 30), 100);
    const rows = req.query.deckId
      ? db.prepare('SELECT * FROM cards WHERE user_id=? AND deck_id=? AND due_at<=? ORDER BY due_at LIMIT ?').all(req.user.id, req.query.deckId, now(), limit)
      : db.prepare('SELECT * FROM cards WHERE user_id=? AND due_at<=? ORDER BY due_at LIMIT ?').all(req.user.id, now(), limit);
    res.json({ cards: rows.map(cardShape) });
  }));

  r.post('/cards/:id/review', wrap((req, res) => {
    const { grade } = parse(z.object({ grade: z.enum(['again', 'hard', 'good', 'easy']) }), req.body);
    const card = db.prepare('SELECT * FROM cards WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
    if (!card) throw new HttpError(404, 'Card not found');
    const n = schedule(card, grade);
    db.prepare('UPDATE cards SET ease=@ease, interval_days=@interval_days, reps=@reps, lapses=@lapses, due_at=@due_at WHERE id=@id').run({ ...n, id: card.id });
    res.json({ card: cardShape({ ...card, ...n }) });
  }));
  return r;
}
