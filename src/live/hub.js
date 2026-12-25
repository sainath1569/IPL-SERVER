// Holds the Socket.IO server and per-auction presence so routes and the engine can broadcast.
let io = null;
export const setIo = (server) => { io = server; };
export const getIo = () => io;
export const roomOf = (auctionId) => `auction:${auctionId}`;

export function emitTo(auctionId, event, payload) {
  if (io) io.to(roomOf(auctionId)).emit(event, payload);
}

// auctionId -> Map(socketId -> teamId|null)
const presence = new Map();

export function presenceAdd(auctionId, socketId, teamId) {
  if (!presence.has(auctionId)) presence.set(auctionId, new Map());
  presence.get(auctionId).set(socketId, teamId || null);
}

export function presenceRemove(auctionId, socketId) {
  const m = presence.get(auctionId);
  if (!m) return;
  m.delete(socketId);
  if (!m.size) presence.delete(auctionId);
}

export function presenceOf(auctionId) {
  const m = presence.get(String(auctionId));
  if (!m) return { teamIds: [], viewers: 0 };
  const teamIds = new Set();
  let viewers = 0;
  for (const t of m.values()) (t ? teamIds.add(t) : viewers++);
  return { teamIds: [...teamIds], viewers };
}

export function emitPresence(auctionId) {
  emitTo(auctionId, 'presence', presenceOf(auctionId));
}
