// Presence = derived from (live sockets + active study session + manual break flag).
export function createPresence(db) {
  const sockets = new Map();       // userId -> open socket count
  const onBreak = new Set();       // userIds who toggled "break"
  let io = null;

  const api = {
    attach(server) { io = server; },
    connect(userId) { sockets.set(userId, (sockets.get(userId) || 0) + 1); api.notify(userId); },
    disconnect(userId) {
      const n = (sockets.get(userId) || 1) - 1;
      if (n <= 0) { sockets.delete(userId); onBreak.delete(userId); } else sockets.set(userId, n);
      api.notify(userId);
    },
    setBreak(userId, on) { on ? onBreak.add(userId) : onBreak.delete(userId); api.notify(userId); },
    get(userId) {
      const s = db.prepare("SELECT status FROM study_sessions WHERE user_id = ? AND status IN ('ACTIVE','PAUSED') LIMIT 1").get(userId);
      if (s?.status === 'ACTIVE') return 'FOCUSED';
      if (s?.status === 'PAUSED') return 'PAUSED';
      if (onBreak.has(userId)) return 'BREAK';
      return sockets.has(userId) ? 'IDLE' : 'OFFLINE';
    },
    notify(userId) {
      if (!io) return;
      const presence = api.get(userId);
      for (const { room_id } of db.prepare('SELECT room_id FROM room_members WHERE user_id = ?').all(userId)) {
        io.to(`room:${room_id}`).emit('presence:updated', { userId, presence });
      }
    },
    emitRoom(roomId, event, data = {}) { io?.to(`room:${roomId}`).emit(event, { roomId, ...data }); }
  };
  return api;
}
