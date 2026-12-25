// The live auction engine.
// Every auction has its own promise queue (lock) and its own timer, so many auctions run side by side
// without blocking each other, and inside one auction every action runs strictly one at a time.
// The auction document is the source of truth: each action loads it, changes it, saves it, then broadcasts.
import { Auction, Bid, Lot, Team } from '../models/index.js';
import { AppError } from '../lib/errors.js';
import { stepFor, formatMoney } from '../lib/money.js';
import { auctionOutFull } from '../lib/auctionInfo.js';
import { bidOut, liveOut, lotOut, teamOut } from '../lib/serialize.js';
import { emitTo } from './hub.js';

const engines = new Map(); // auctionId -> { queue: Promise, timer: Timeout|null }

function engineFor(id) {
  let e = engines.get(id);
  if (!e) {
    e = { queue: Promise.resolve(), timer: null };
    engines.set(id, e);
  }
  return e;
}

/** Runs fn exclusively for this auction. */
export function runExclusive(auctionId, fn) {
  const e = engineFor(String(auctionId));
  const run = e.queue.then(() => fn());
  e.queue = run.catch(() => {});
  return run;
}

const fail = (code, message, details) => new AppError(400, code, message, details);
export const SYSTEM = { system: true, userId: null };

const ORG_ACTIONS = new Set(['org:start', 'org:pause', 'org:resume', 'org:open', 'org:bidFor', 'org:undoBid', 'org:sell', 'org:unsold', 'org:undoResult', 'org:requeueUnsold', 'org:end']);
export const ACTIONS = new Set([...ORG_ACTIONS, 'bid', 'expire']);

function timerEnd(a) {
  const sec = a.rules.bidTimerSec || 0;
  return sec > 0 ? new Date(Date.now() + sec * 1000) : null;
}

function clearLot(a) {
  a.live.lotId = null;
  a.live.bid = null;
  a.live.nextBid = null;
  a.live.endsAt = null;
  a.live.pausedRemainingMs = null;
  a.live.expired = false;
}

function requireLive(a) {
  if (a.status === 'paused') throw fail('AUCTION_PAUSED', 'The auction is paused.');
  if (a.status !== 'live') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
}

async function currentLot(a) {
  if (!a.live.lotId) return null;
  const lot = await Lot.findById(a.live.lotId);
  return lot && lot.status === 'live' ? lot : null;
}

async function requireCurrentLot(a) {
  const lot = await currentLot(a);
  if (!lot) throw fail('NO_LIVE_LOT', 'No player is up for bidding right now.');
  return lot;
}

async function minBase(auctionId) {
  const l = await Lot.findOne({ auction: auctionId }, { basePrice: 1 }).sort({ basePrice: 1 }).lean();
  return l ? l.basePrice : 0;
}

/** Recomputes a team's spent / count / overseasCount from its sold lots. */
async function recount(teamId) {
  const team = await Team.findById(teamId);
  if (!team) return null;
  const lots = await Lot.find({ soldTo: team._id, status: 'sold' }, { soldPrice: 1, overseas: 1 }).lean();
  team.spent = lots.reduce((s, l) => s + (l.soldPrice || 0), 0);
  team.count = lots.length;
  team.overseasCount = lots.filter((l) => l.overseas).length;
  await team.save();
  return team;
}

/** Checks whether `team` may bid `amount` on `lot`. Throws a clear error if not. */
async function validateBid(a, lot, team, amount, { ignoreExpired = false } = {}) {
  if (!team || String(team.auction) !== String(a._id) || team.status !== 'approved') {
    throw fail('NOT_A_TEAM', 'Only approved teams in this auction can bid.');
  }
  if (a.live.expired && !ignoreExpired) throw fail('BIDDING_CLOSED', 'Time is up for this player. Waiting for the organiser.');
  if (amount !== a.live.nextBid) {
    throw fail('PRICE_MOVED', `The price moved. The next bid is ${formatMoney(a.live.nextBid)}.`, { nextBid: a.live.nextBid });
  }
  if (a.live.bid && String(a.live.bid.teamId) === String(team._id)) {
    throw fail('ALREADY_HIGHEST', 'Your team already has the highest bid.');
  }
  const r = a.rules;
  if (team.count >= r.squadMax) throw fail('SQUAD_FULL', `${team.name} already has ${r.squadMax} players (the maximum).`);
  if (lot.overseas && team.overseasCount >= r.overseasMax) {
    throw fail('OVERSEAS_LIMIT', `${team.name} already has ${r.overseasMax} overseas players (the maximum).`);
  }
  const remaining = r.purse - team.spent;
  if (remaining - amount < 0) throw fail('PURSE_EXCEEDED', `${team.name} has only ${formatMoney(remaining)} left.`);
  if (r.enforceReserve) {
    const need = Math.max(0, r.squadMin - (team.count + 1)) * (await minBase(a._id));
    if (remaining - amount < need) {
      throw fail('RESERVE_REQUIRED', `${team.name} must keep ${formatMoney(need)} to complete a squad of ${r.squadMin}. The most it can bid is ${formatMoney(Math.max(0, remaining - need))}.`);
    }
  }
}

async function placeBid(a, lot, team, amount, by) {
  const bid = await Bid.create({ auction: a._id, lot: lot._id, team: team._id, amount, by, at: new Date() });
  a.live.bid = { amount, teamId: team._id, at: bid.at };
  a.live.nextBid = amount + stepFor(amount, a.rules.increments);
  a.live.expired = false;
  a.live.endsAt = timerEnd(a);
  return { event: { type: 'bid', teamId: String(team._id), amount, lotId: String(lot._id) }, bid: bidOut(bid) };
}

async function sellCurrent(a, lot, auto = false) {
  if (!a.live.bid) throw fail('NO_BIDS', 'No team has bid on this player yet. Mark unsold instead.');
  const { amount, teamId } = a.live.bid;
  lot.status = 'sold';
  lot.soldTo = teamId;
  lot.soldPrice = amount;
  lot.closedAt = new Date();
  await lot.save();
  const team = await recount(teamId);
  a.live.lastResult = { lotId: lot._id, outcome: 'sold', teamId, amount, at: lot.closedAt };
  clearLot(a);
  return { event: { type: 'sold', lotId: String(lot._id), teamId: String(teamId), amount, auto }, lots: [lot], teams: [team] };
}

async function unsoldCurrent(a, lot, auto = false) {
  lot.status = 'unsold';
  lot.soldTo = null;
  lot.soldPrice = null;
  lot.closedAt = new Date();
  await lot.save();
  a.live.lastResult = { lotId: lot._id, outcome: 'unsold', teamId: null, amount: null, at: lot.closedAt };
  clearLot(a);
  return { event: { type: 'unsold', lotId: String(lot._id), auto }, lots: [lot] };
}

const handlers = {
  async 'org:start'(a) {
    if (a.status === 'paused') return handlers['org:resume'](a);
    if (a.status === 'live') throw fail('ALREADY_LIVE', 'The auction is already live.');
    if (a.status !== 'upcoming') throw fail('BAD_STATUS', a.status === 'draft' ? 'Publish the auction before starting it.' : 'This auction has ended.');
    const teams = await Team.countDocuments({ auction: a._id, status: 'approved' });
    if (teams < 2) throw fail('NOT_ENOUGH_TEAMS', 'At least 2 approved teams are needed to start.');
    if (!(await Lot.exists({ auction: a._id, status: 'pending' }))) throw fail('NO_LOTS', 'Add players to the auction before starting.');
    a.status = 'live';
    a.live.minBase = await minBase(a._id);
    return { event: { type: 'started' }, statusChanged: true };
  },

  async 'org:pause'(a) {
    if (a.status !== 'live') throw fail('AUCTION_NOT_LIVE', 'Only a live auction can be paused.');
    a.status = 'paused';
    a.live.pausedRemainingMs = a.live.endsAt ? Math.max(0, a.live.endsAt.getTime() - Date.now()) : null;
    a.live.endsAt = null;
    return { event: { type: 'paused' }, statusChanged: true };
  },

  async 'org:resume'(a) {
    if (a.status !== 'paused') throw fail('NOT_PAUSED', 'The auction is not paused.');
    a.status = 'live';
    if (a.live.pausedRemainingMs != null) a.live.endsAt = new Date(Date.now() + a.live.pausedRemainingMs);
    a.live.pausedRemainingMs = null;
    return { event: { type: 'resumed' }, statusChanged: true };
  },

  async 'org:open'(a, _actor, { lotId }) {
    requireLive(a);
    if (await currentLot(a)) throw fail('LOT_IN_PROGRESS', 'Sell or mark the current player unsold first.');
    let lot;
    if (lotId) {
      lot = /^[a-f0-9]{24}$/i.test(String(lotId)) ? await Lot.findOne({ _id: lotId, auction: a._id }) : null;
      if (!lot) throw fail('LOT_NOT_FOUND', 'That player is not in this auction.');
      if (lot.status !== 'pending') throw fail('LOT_NOT_PENDING', 'That player has already been auctioned.');
    } else {
      lot = await Lot.findOne({ auction: a._id, status: 'pending' }).sort({ round: 1, setIndex: 1, order: 1, _id: 1 });
      if (!lot) throw fail('NO_PENDING_LOTS', 'No players left. Re-run the unsold players or end the auction.');
    }
    lot.status = 'live';
    await lot.save();
    a.live.lotId = lot._id;
    a.live.bid = null;
    a.live.nextBid = lot.basePrice;
    a.live.expired = false;
    a.live.pausedRemainingMs = null;
    a.live.endsAt = timerEnd(a);
    return { event: { type: 'opened', lotId: String(lot._id) }, lots: [lot], bidsReset: true, bids: [] };
  },

  async bid(a, actor, { lotId, amount }) {
    requireLive(a);
    const lot = await requireCurrentLot(a);
    if (lotId && String(lotId) !== String(lot._id)) throw fail('LOT_CHANGED', 'Bidding has moved on to another player.');
    const team = await Team.findOne({ auction: a._id, ownerId: actor.userId, status: 'approved' });
    await validateBid(a, lot, team, Number(amount));
    return placeBid(a, lot, team, Number(amount), actor.userId);
  },

  async 'org:bidFor'(a, actor, { teamId, amount }) {
    requireLive(a);
    const lot = await requireCurrentLot(a);
    const team = /^[a-f0-9]{24}$/i.test(String(teamId)) ? await Team.findOne({ _id: teamId, auction: a._id }) : null;
    await validateBid(a, lot, team, Number(amount), { ignoreExpired: true });
    return placeBid(a, lot, team, Number(amount), actor.userId);
  },

  async 'org:undoBid'(a) {
    const lot = await requireCurrentLot(a);
    const latest = await Bid.findOne({ lot: lot._id }).sort({ at: -1, _id: -1 });
    if (!latest) throw fail('NO_BIDS', 'There is no bid to undo.');
    await latest.deleteOne();
    const bids = await Bid.find({ lot: lot._id }).sort({ at: -1, _id: -1 }).limit(30).lean();
    const prev = bids[0];
    a.live.bid = prev ? { amount: prev.amount, teamId: prev.team, at: prev.at } : null;
    a.live.nextBid = prev ? prev.amount + stepFor(prev.amount, a.rules.increments) : lot.basePrice;
    a.live.expired = false;
    if (a.status === 'live') a.live.endsAt = timerEnd(a);
    else if (a.live.pausedRemainingMs != null) a.live.pausedRemainingMs = (a.rules.bidTimerSec || 0) * 1000;
    return { event: { type: 'bidUndone', lotId: String(lot._id) }, bidsReset: true, bids: bids.map(bidOut) };
  },

  async 'org:sell'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    return sellCurrent(a, await requireCurrentLot(a));
  },

  async 'org:unsold'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    return unsoldCurrent(a, await requireCurrentLot(a));
  },

  async 'org:undoResult'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    if (await currentLot(a)) throw fail('LOT_IN_PROGRESS', 'Finish the current player first.');
    const lot = await Lot.findOne({ auction: a._id, status: { $in: ['sold', 'unsold'] } }).sort({ closedAt: -1, _id: -1 });
    if (!lot) throw fail('NOTHING_TO_UNDO', 'There is no result to undo.');
    const teamId = lot.soldTo;
    lot.status = 'pending';
    lot.soldTo = null;
    lot.soldPrice = null;
    lot.closedAt = null;
    await lot.save();
    await Bid.deleteMany({ lot: lot._id });
    const team = teamId ? await recount(teamId) : null;
    a.live.lastResult = null;
    return { event: { type: 'resultUndone', lotId: String(lot._id), teamId: teamId ? String(teamId) : null }, lots: [lot], teams: team ? [team] : [] };
  },

  async 'org:requeueUnsold'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    if (await currentLot(a)) throw fail('LOT_IN_PROGRESS', 'Finish the current player first.');
    const ids = (await Lot.find({ auction: a._id, status: 'unsold' }, { _id: 1 }).lean()).map((l) => l._id);
    if (!ids.length) throw fail('NO_UNSOLD', 'There are no unsold players.');
    await Lot.updateMany({ _id: { $in: ids } }, { $set: { status: 'pending', closedAt: null }, $inc: { round: 1 } });
    await Bid.deleteMany({ lot: { $in: ids } });
    const lots = await Lot.find({ _id: { $in: ids } });
    return { event: { type: 'requeued', count: ids.length }, lots };
  },

  async 'org:end'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'Only a running auction can be ended.');
    const lots = [];
    const lot = await currentLot(a);
    if (lot) {
      lot.status = 'pending';
      await lot.save();
      await Bid.deleteMany({ lot: lot._id });
      lots.push(lot);
    }
    clearLot(a);
    a.status = 'completed';
    return { event: { type: 'ended' }, lots, statusChanged: true };
  },

  /** Timer ran out. Stale timers (a newer bid pushed endsAt) do nothing. */
  async expire(a) {
    if (a.status !== 'live' || !a.live.endsAt || a.live.endsAt.getTime() > Date.now() + 50) return null;
    const lot = await currentLot(a);
    if (!lot) return null;
    if (a.rules.autoSell) return a.live.bid ? sellCurrent(a, lot, true) : unsoldCurrent(a, lot, true);
    a.live.expired = true;
    a.live.endsAt = null;
    return { event: { type: 'expired', lotId: String(lot._id) } };
  },
};

/**
 * act(auctionId, action, actor, payload) → { live }
 * actor: { userId } (or SYSTEM for timers). Throws AppError for anything not allowed.
 */
export function act(auctionId, action, actor, payload = {}) {
  if (!ACTIONS.has(action)) return Promise.reject(fail('UNKNOWN_ACTION', 'Unknown action.'));
  if (!/^[a-f0-9]{24}$/i.test(String(auctionId))) return Promise.reject(new AppError(404, 'NOT_FOUND', 'Auction not found.'));
  return runExclusive(auctionId, async () => {
    const a = await Auction.findById(auctionId);
    if (!a) throw new AppError(404, 'NOT_FOUND', 'Auction not found.');
    if (action === 'expire' && !actor.system) throw fail('FORBIDDEN', 'Not allowed.');
    if (ORG_ACTIONS.has(action) && String(a.organiser) !== String(actor.userId)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the organiser can do that.');
    }
    if (action === 'bid' && !actor.userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in to bid.');

    const result = await handlers[action](a, actor, payload);
    if (!result) return { live: liveOut(a) };

    a.live.seq = (a.live.seq || 0) + 1;
    a.markModified('live');
    await a.save();
    schedule(a);

    const purse = a.rules.purse;
    const update = {
      seq: a.live.seq,
      live: liveOut(a),
      ...(result.lots?.length ? { lots: result.lots.map(lotOut) } : {}),
      ...(result.teams?.length ? { teams: result.teams.filter(Boolean).map((t) => teamOut(t, purse)) } : {}),
      ...(result.bid ? { bid: result.bid } : {}),
      ...(result.bidsReset ? { bidsReset: true, bids: result.bids || [] } : {}),
      event: result.event,
    };
    emitTo(String(a._id), 'live:update', update);
    if (result.statusChanged) {
      auctionOutFull(a, null).then((auction) => emitTo(String(a._id), 'auction:update', { auction })).catch(() => {});
    }
    return { live: update.live };
  });
}

/** (Re)arms the auction's timer from its saved endsAt. */
function schedule(a) {
  const id = String(a._id);
  const e = engineFor(id);
  if (e.timer) {
    clearTimeout(e.timer);
    e.timer = null;
  }
  if (a.status !== 'live' || !a.live?.endsAt) return;
  const delay = Math.max(0, a.live.endsAt.getTime() - Date.now());
  e.timer = setTimeout(() => {
    e.timer = null;
    act(id, 'expire', SYSTEM).catch((err) => console.error(`[engine] expire ${id}:`, err.message));
  }, delay);
}

/** On boot: re-arm timers for auctions that were live when the server stopped (fires at once if overdue). */
export async function restoreLiveAuctions() {
  const list = await Auction.find({ status: 'live', 'live.endsAt': { $ne: null } });
  list.forEach(schedule);
  return list.length;
}

export function shutdownEngine() {
  for (const e of engines.values()) if (e.timer) clearTimeout(e.timer);
  engines.clear();
}
