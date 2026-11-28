// shared/boardReducer.js
// Mirrors studyverse-backend/src/services/boards.service.ts's materialize()
// and applyOperation() exactly — same KIND_BY_TYPE map, same "payload must
// have elementId" convention, same ADD/UPDATE upsert + DELETE removal
// rules. Kept as pure, DOM-free functions specifically so this can be unit
// tested in Node (see the bottom of this file's companion test) — the
// canvas rendering code that calls this is not testable the same way.

export const KIND_BY_TYPE = {
  STROKE_ADD: 'strokes', STROKE_UPDATE: 'strokes', STROKE_DELETE: 'strokes',
  TEXT_ADD: 'texts', TEXT_UPDATE: 'texts', TEXT_DELETE: 'texts',
  SHAPE_ADD: 'shapes', SHAPE_UPDATE: 'shapes', SHAPE_DELETE: 'shapes',
  NOTE_ADD: 'notes', NOTE_UPDATE: 'notes', NOTE_DELETE: 'notes'
};

export function emptyState() {
  return { strokes: {}, texts: {}, shapes: {}, notes: {} };
}

export function applyOperation(state, op) {
  const kind = KIND_BY_TYPE[op.type];
  if (!kind) return state;
  const elementId = op.payload?.elementId;
  if (!elementId) return state;
  if (op.type.endsWith('_DELETE')) {
    delete state[kind][elementId];
  } else {
    state[kind][elementId] = op.payload;
  }
  return state;
}

export function materialize(baseState, ops) {
  const state = baseState ? JSON.parse(JSON.stringify(baseState)) : emptyState();
  for (const op of ops) applyOperation(state, op);
  return state;
}

/**
 * Applies a batch of operations that arrived out of order relative to a
 * known `lastSeq` (e.g. socket events buffered while initial state was
 * still loading) — only applies ops the caller hasn't already accounted
 * for. Mutates and returns state.
 */
export function applyIfNewer(state, op, lastSeqRef) {
  if (op.seq <= lastSeqRef.value) return state;
  applyOperation(state, op);
  lastSeqRef.value = op.seq;
  return state;
}

export function generateElementId() {
  return `el-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function generateClientOpId() {
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}
