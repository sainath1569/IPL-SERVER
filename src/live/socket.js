import { Server } from 'socket.io';
import { Auction, Team } from '../models/index.js';
import { AppError } from '../lib/errors.js';
import { verifyToken } from '../middleware/auth.js';
import { act } from './engine.js';
import { buildSnapshot } from './snapshot.js';
import { emitPresence, presenceAdd, presenceRemove, roomOf, setIo } from './hub.js';
import { touch } from '../lib/activity.js';

const ORG_EVENTS = ['org:start', 'org:pause', 'org:resume', 'org:open', 'org:bidFor', 'org:undoBid', 'org:sell', 'org:unsold', 'org:undoResult', 'org:requeueUnsold', 'org:end', 'org:setPrice', 'org:sellTo', 'org:call', 'org:cancelCall', 'org:editSale', 'org:skip', 'org:adjustPurse', 'org:message'];
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));

function errorOut(e) {
  if (e instanceof AppError) return { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) };
  console.error('[socket]', e);
  return { code: 'INTERNAL', message: 'Something went wrong on the server.' };
}

/** Wraps a handler so it always answers its ack with { ok, ... } or { ok:false, error }. */
const handle = (fn) => async (payload, ack) => {
  if (typeof payload === 'function') { ack = payload; payload = {}; }
  const reply = typeof ack === 'function' ? ack : () => {};
  try {
    const res = await fn(payload && typeof payload === 'object' ? payload : {});
    reply({ ok: true, ...(res || {}) });
  } catch (e) {
    reply({ ok: false, error: errorOut(e) });
  }
};

export function attachSocket(httpServer, corsOrigin) {
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin, credentials: true },
    pingInterval: 20000,
    pingTimeout: 25000,
    maxHttpBufferSize: 1e5,
  });
  setIo(io);

  io.use((socket, next) => {
    socket.data.userId = verifyToken(socket.handshake.auth?.token);
    next();
  });

  io.on('connection', (socket) => {
    touch();
    socket.onAny(() => touch());
    const userId = socket.data.userId;
    const joined = new Map(); // auctionId -> teamId|null
    const bidTimes = [];

    socket.on('room:join', handle(async ({ auctionId }) => {
      if (!isId(auctionId)) throw new AppError(404, 'NOT_FOUND', 'Auction not found.');
      const auction = await Auction.findById(auctionId);
      if (!auction || (auction.status === 'draft' && String(auction.organiser) !== String(userId))) {
        throw new AppError(404, 'NOT_FOUND', 'Auction not found.');
      }
      const team = userId ? await Team.findOne({ auction: auction._id, ownerId: userId, status: 'approved' }, { _id: 1 }).lean() : null;
      const id = String(auction._id);
      socket.join(roomOf(id));
      joined.set(id, team ? String(team._id) : null);
      presenceAdd(id, socket.id, team ? String(team._id) : null);
      const snapshot = await buildSnapshot(auction, userId);
      socket.emit('snapshot', snapshot);
      emitPresence(id);
      return { snapshot };
    }));

    socket.on('room:leave', handle(async ({ auctionId }) => {
      const id = String(auctionId || '');
      if (!joined.has(id)) return {};
      socket.leave(roomOf(id));
      joined.delete(id);
      presenceRemove(id, socket.id);
      emitPresence(id);
      return {};
    }));

    socket.on('bid', handle(async ({ auctionId, lotId, amount }) => {
      if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in to bid.');
      const now = Date.now();
      while (bidTimes.length && now - bidTimes[0] > 1000) bidTimes.shift();
      if (bidTimes.length >= 5) throw new AppError(429, 'TOO_FAST', 'Slow down a little.');
      bidTimes.push(now);
      if (!Number.isInteger(Number(amount))) throw new AppError(400, 'BAD_AMOUNT', 'Invalid amount.');
      return act(auctionId, 'bid', { userId }, { lotId, amount: Number(amount) });
    }));

    socket.on('team:done', handle(async ({ auctionId }) => {
      if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in first.');
      return act(auctionId, 'team:done', { userId });
    }));

    for (const ev of ORG_EVENTS) {
      socket.on(ev, handle(async (payload) => {
        if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in first.');
        return act(payload.auctionId, ev, { userId }, payload);
      }));
    }

    socket.on('disconnect', () => {
      for (const id of joined.keys()) {
        presenceRemove(id, socket.id);
        emitPresence(id);
      }
      joined.clear();
    });
  });

  return io;
}
