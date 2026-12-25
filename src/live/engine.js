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

const ORG_ACTIONS = new Set(['org:start', 'org:pause', 'org:resume', 'org:open', 'org:bidFor', 'org:undoBid', 'org:sell', 'org:unsold', 'org:undoResult', 'org:requeueUnsold', 'org:end', 'org:setPrice', 'org:sellTo', 'org:call', 'org:cancelCall', 'org:editSale', 'org:skip', 'org:adjustPurse', 'org:message']);
const SYSTEM_ACTIONS = new Set(['expire', 'advance']);
export const ACTIONS = new Set([...ORG_ACTIONS, ...SYSTEM_ACTIONS, 'bid', 'team:done']);

const RESULT_HOLD_MS = 4000; // both modes: SOLD / UNSOLD stays on screen this long before the next player opens
const START_DELAY_MS = 1500;
const isRoom = (a) => a.mode === 'room';

function timerEnd(a) {
  const sec = a.rules.bidTimerSec || 0;
  return sec > 0 ? new Date(Date.now() + sec * 1000) : null;
}

function clearLot(a) {
  a.live.call = null;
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
  await checkTeamCanBuy(a, lot, team, amount);
}

/** Squad, overseas, purse and reserve limits for `team` buying `lot` at `amount`. */
async function checkTeamCanBuy(a, lot, team, amount) {
  if (!team || String(team.auction) !== String(a._id) || team.status !== 'approved') throw fail('NOT_A_TEAM', 'That team is not in this auction.');
  if (team.done) throw fail('TEAM_DONE', `${team.name} has finished its squad.`);
  const r = a.rules;
  if (team.count >= r.squadMax) throw fail('SQUAD_FULL', `${team.name} already has ${r.squadMax} players (the maximum).`);
  if (lot.overseas && team.overseasCount >= r.overseasMax) {
    throw fail('OVERSEAS_LIMIT', `${team.name} already has ${r.overseasMax} overseas players (the maximum).`);
  }
  const remaining = r.purse + (team.purseAdjust || 0) - team.spent;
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
  if (a.status === 'live') a.live.advanceAt = new Date(Date.now() + RESULT_HOLD_MS);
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
  if (a.status === 'live') a.live.advanceAt = new Date(Date.now() + RESULT_HOLD_MS);
  return { event: { type: 'unsold', lotId: String(lot._id), auto }, lots: [lot] };
}

/** Teams that can still buy: not finished, squad not full, and can afford the cheapest player left. */
async function activeTeams(a) {
  const teams = await Team.find({ auction: a._id, status: 'approved' }).lean();
  const left = await Lot.findOne({ auction: a._id, status: { $in: ['pending', 'unsold', 'live'] } }, { basePrice: 1 }).sort({ basePrice: 1 }).lean();
  const cheapest = left ? left.basePrice : 0;
  return teams.filter((t) => !t.done && (t.count || 0) < a.rules.squadMax && a.rules.purse + (t.purseAdjust || 0) - (t.spent || 0) >= cheapest);
}

/** Put the player on the block back where it was in the queue (bids on it are dropped). */
async function returnToQueue(a, lot) {
  lot.status = 'pending';
  await lot.save();
  await Bid.deleteMany({ lot: lot._id });
  clearLot(a);
  return lot;
}

async function openLotDoc(a, lot) {
  lot.status = 'live';
  await lot.save();
  a.live.lotId = lot._id;
  a.live.bid = null;
  a.live.nextBid = lot.basePrice;
  a.live.expired = false;
  a.live.pausedRemainingMs = null;
  a.live.advanceAt = null;
  a.live.roundOver = false;
  a.live.endsAt = timerEnd(a);
  return { event: { type: 'opened', lotId: String(lot._id) }, lots: [lot], bidsReset: true, bids: [] };
}

async function requeue(a) {
  const ids = (await Lot.find({ auction: a._id, status: 'unsold' }, { _id: 1 }).lean()).map((l) => l._id);
  if (!ids.length) return [];
  await Lot.updateMany({ _id: { $in: ids } }, { $set: { status: 'pending', closedAt: null }, $inc: { round: 1 } });
  await Bid.deleteMany({ lot: { $in: ids } });
  return Lot.find({ _id: { $in: ids } });
}

async function finish(a, reason) {
  const lots = [];
  const lot = await currentLot(a);
  if (lot) {
    lot.status = 'pending';
    await lot.save();
    await Bid.deleteMany({ lot: lot._id });
    lots.push(lot);
  }
  clearLot(a);
  a.live.advanceAt = null;
  a.live.roundOver = false;
  a.status = 'completed';
  return { event: { type: 'ended', reason }, lots, statusChanged: true };
}

/** Online mode: what happens after a result — next player, the unsold round, or the end. */
async function nextStep(a) {
  a.live.advanceAt = null;
  if (!(await activeTeams(a)).length) return finish(a, 'teamsDone');
  let lot = await Lot.findOne({ auction: a._id, status: 'pending' }).sort({ round: 1, setIndex: 1, order: 1, _id: 1 });
  if (lot) return openLotDoc(a, lot);
  const top = await Lot.findOne({ auction: a._id, status: 'unsold' }, { round: 1 }).sort({ round: -1 }).lean();
  if (!top) return finish(a, 'allDone');
  // One automatic unsold round when the organiser asked for it; after that (or without it) the organiser decides.
  if (!a.rules.autoRequeue || (top.round || 1) >= 2) {
    a.live.roundOver = true;
    a.status = 'paused';
    const count = await Lot.countDocuments({ auction: a._id, status: 'unsold' });
    return { event: { type: 'roundOver', count }, statusChanged: true };
  }
  const back = await requeue(a);
  lot = await Lot.findOne({ auction: a._id, status: 'pending' }).sort({ round: 1, setIndex: 1, order: 1, _id: 1 });
  const opened = await openLotDoc(a, lot);
  const others = back.filter((l) => String(l._id) !== String(lot._id));
  return { ...opened, lots: [...others, lot], event: { type: 'opened', lotId: String(lot._id), requeued: back.length } };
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
    a.live.advanceAt = new Date(Date.now() + START_DELAY_MS);
    return { event: { type: 'started' }, statusChanged: true };
  },

  async 'org:pause'(a) {
    if (a.status !== 'live') throw fail('AUCTION_NOT_LIVE', 'Only a live auction can be paused.');
    a.status = 'paused';
    a.live.call = null;
    a.live.pausedRemainingMs = a.live.endsAt ? Math.max(0, a.live.endsAt.getTime() - Date.now()) : null;
    a.live.endsAt = null;
    a.live.advanceAt = null;
    return { event: { type: 'paused' }, statusChanged: true };
  },

  async 'org:resume'(a) {
    if (a.status !== 'paused') throw fail('NOT_PAUSED', 'The auction is not paused.');
    if (a.live.roundOver) throw fail('ROUND_OVER', 'Bring back the unsold players or end the auction.');
    a.status = 'live';
    if (!(await currentLot(a))) a.live.advanceAt = new Date(Date.now() + START_DELAY_MS);
    if (a.live.pausedRemainingMs != null) a.live.endsAt = new Date(Date.now() + a.live.pausedRemainingMs);
    a.live.pausedRemainingMs = null;
    return { event: { type: 'resumed' }, statusChanged: true };
  },

  async 'org:open'(a, _actor, { lotId }) {
    requireLive(a);
    const onBlock = await currentLot(a);
    let swapped = null;
    if (onBlock) {
      // In-room: the auctioneer may put up a different player; the one on the block goes back to its place in the queue.
      if (!isRoom(a) || !lotId) throw fail('LOT_IN_PROGRESS', 'Sell or mark the current player unsold first.');
      if (String(onBlock._id) === String(lotId)) throw fail('ALREADY_UP', 'That player is already up.');
      swapped = await returnToQueue(a, onBlock);
    }
    let lot;
    if (lotId) {
      lot = /^[a-f0-9]{24}$/i.test(String(lotId)) ? await Lot.findOne({ _id: lotId, auction: a._id }) : null;
      if (!lot) throw fail('LOT_NOT_FOUND', 'That player is not in this auction.');
      if (lot.status !== 'pending') throw fail('LOT_NOT_PENDING', 'That player has already been auctioned.');
    } else {
      lot = await Lot.findOne({ auction: a._id, status: 'pending' }).sort({ round: 1, setIndex: 1, order: 1, _id: 1 });
      if (!lot) throw fail('NO_PENDING_LOTS', 'No players left. Re-run the unsold players or end the auction.');
    }
    const opened = await openLotDoc(a, lot);
    return swapped ? { ...opened, lots: [swapped, ...(opened.lots || [lot])], bidsReset: true, bids: [] } : opened;
  },

  async bid(a, actor, { lotId, amount }) {
    requireLive(a);
    const lot = await requireCurrentLot(a);
    if (isRoom(a)) throw fail('ROOM_MODE', 'In this auction the organiser takes the bids in the room.');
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
    const onBlock = await currentLot(a);
    if (onBlock && !isRoom(a)) throw fail('LOT_IN_PROGRESS', 'Finish the current player first.');
    const returned = onBlock ? await returnToQueue(a, onBlock) : null;
    a.live.advanceAt = null;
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
    return { event: { type: 'resultUndone', lotId: String(lot._id), teamId: teamId ? String(teamId) : null }, lots: returned ? [lot, returned] : [lot], teams: team ? [team] : [], ...(returned ? { bidsReset: true, bids: [] } : {}) };
  },

  async 'org:requeueUnsold'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    if (await currentLot(a)) throw fail('LOT_IN_PROGRESS', 'Finish the current player first.');
    const lots = await requeue(a);
    if (!lots.length) throw fail('NO_UNSOLD', 'There are no unsold players.');
    let statusChanged = false;
    if (a.live.roundOver) {
      a.live.roundOver = false;
      a.status = 'live';
      statusChanged = true;
    }
    if (a.status === 'live') a.live.advanceAt = new Date(Date.now() + START_DELAY_MS);
    return { event: { type: 'requeued', count: lots.length }, lots, statusChanged };
  },

  async 'org:end'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'Only a running auction can be ended.');
    return finish(a, 'organiser');
  },

  /** In-room: the organiser sets the price the room has reached. Nobody sees which team raised. */
  async 'org:setPrice'(a, _actor, { amount }) {
    if (!isRoom(a)) throw fail('ONLINE_MODE', 'Teams place their own bids in this auction.');
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    const lot = await requireCurrentLot(a);
    const n = Number(amount);
    if (!Number.isInteger(n) || n > 10_000_000) throw fail('BAD_AMOUNT', 'Enter a valid amount.');
    if (n < lot.basePrice) throw fail('BELOW_BASE', `The price cannot go below the base price of ${formatMoney(lot.basePrice)}.`);
    a.live.call = null; // a new price means someone bid: the call stops
    a.live.bid = { amount: n, teamId: null, at: new Date() };
    a.live.nextBid = n + stepFor(n, a.rules.increments);
    a.live.expired = false;
    if (a.status === 'live') a.live.endsAt = timerEnd(a);
    else if (a.live.pausedRemainingMs != null) a.live.pausedRemainingMs = (a.rules.bidTimerSec || 0) * 1000;
    return { event: { type: 'price', amount: n, lotId: String(lot._id) } };
  },

  /** Sell the current player to a team at the current price (in-room), or at the base price if nobody raised. */
  async 'org:sellTo'(a, actor, { teamId }) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    const lot = await requireCurrentLot(a);
    const team = /^[a-f0-9]{24}$/i.test(String(teamId)) ? await Team.findOne({ _id: teamId, auction: a._id }) : null;
    const amount = a.live.bid?.amount ?? lot.basePrice;
    await checkTeamCanBuy(a, lot, team, amount);
    a.live.call = null;
    const bid = await Bid.create({ auction: a._id, lot: lot._id, team: team._id, amount, by: actor.userId, at: new Date() });
    a.live.bid = { amount, teamId: team._id, at: bid.at };
    const sold = await sellCurrent(a, lot);
    return { ...sold, bid: bidOut(bid) };
  },

  /**
   * In-room: the auctioneer calls it step by step for the picked team.
   * 1st press "Going once", 2nd "Going twice", 3rd sells. Another team or a new price starts over.
   */
  async 'org:call'(a, _actor, { teamId }) {
    if (!isRoom(a)) throw fail('ONLINE_MODE', 'Teams place their own bids in this auction.');
    requireLive(a);
    const lot = await requireCurrentLot(a);
    const team = /^[a-f0-9]{24}$/i.test(String(teamId)) ? await Team.findOne({ _id: teamId, auction: a._id }) : null;
    await checkTeamCanBuy(a, lot, team, a.live.bid?.amount ?? lot.basePrice);
    const c = a.live.call;
    const same = c && String(c.teamId) === String(team._id);
    if (same && c.stage >= 2) return handlers['org:sellTo'](a, _actor, { teamId: String(team._id) });
    a.live.call = { stage: same ? 2 : 1, startedAt: new Date(), teamId: team._id };
    return { event: { type: 'call', lotId: String(lot._id), stage: a.live.call.stage } };
  },

  async 'org:cancelCall'(a) {
    if (!a.live.call) return { event: { type: 'noop' } };
    a.live.call = null;
    return { event: { type: 'callCancelled' } };
  },

  /** Fix a sale after the hammer: another team and/or another price. Both teams' totals are recounted. */
  async 'org:editSale'(a, _actor, { lotId, teamId, amount }) {
    const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v));
    const lot = isId(lotId) ? await Lot.findOne({ _id: lotId, auction: a._id }) : null;
    if (!lot || lot.status !== 'sold') throw fail('NOT_SOLD', 'Pick a player who has been sold.');
    const team = isId(teamId) ? await Team.findOne({ _id: teamId, auction: a._id, status: 'approved' }) : null;
    if (!team) throw fail('NOT_A_TEAM', 'That team is not in this auction.');
    const n = Number(amount);
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000) throw fail('BAD_AMOUNT', 'Enter a valid price.');
    const sameTeam = String(lot.soldTo) === String(team._id);
    const r = a.rules;
    if (!sameTeam) {
      if (team.count >= r.squadMax) throw fail('SQUAD_FULL', `${team.name} already has ${r.squadMax} players.`);
      if (lot.overseas && team.overseasCount >= r.overseasMax) throw fail('OVERSEAS_LIMIT', `${team.name} already has ${r.overseasMax} overseas players.`);
    }
    const left = r.purse + (team.purseAdjust || 0) - team.spent + (sameTeam ? lot.soldPrice || 0 : 0);
    if (left - n < 0) throw fail('PURSE_EXCEEDED', `${team.name} has only ${formatMoney(left)} for this player.`);
    const oldTeamId = lot.soldTo;
    lot.soldTo = team._id;
    lot.soldPrice = n;
    await lot.save();
    const teams = [await recount(team._id)];
    if (!sameTeam) teams.push(await recount(oldTeamId));
    if (a.live.lastResult && String(a.live.lastResult.lotId) === String(lot._id)) {
      a.live.lastResult = { ...a.live.lastResult, teamId: team._id, amount: n };
    }
    return { event: { type: 'saleEdited', lotId: String(lot._id), teamId: String(team._id), amount: n }, lots: [lot], teams };
  },

  /** Skip: the player on the block goes to the back of the queue instead of the unsold list. */
  async 'org:skip'(a) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not live.');
    const lot = await requireCurrentLot(a);
    const last = await Lot.findOne({ auction: a._id }).sort({ setIndex: -1, order: -1 }).lean();
    lot.status = 'pending';
    lot.setIndex = (last?.setIndex || 0) + 1;
    lot.order = (last?.order || 0) + 1;
    await lot.save();
    await Bid.deleteMany({ lot: lot._id });
    clearLot(a);
    // The next player goes up straight away.
    if (a.status === 'live') {
      const next = await nextStep(a);
      return { ...next, lots: [lot, ...(next.lots || [])], bidsReset: true, bids: [] };
    }
    return { event: { type: 'skipped', lotId: String(lot._id) }, lots: [lot], bidsReset: true, bids: [] };
  },

  /** Bonus (+) or penalty (−) on a team's purse, with a short reason. */
  async 'org:adjustPurse'(a, _actor, { teamId, amount, note }) {
    const team = /^[a-f0-9]{24}$/i.test(String(teamId)) ? await Team.findOne({ _id: teamId, auction: a._id }) : null;
    if (!team) throw fail('NOT_A_TEAM', 'That team is not in this auction.');
    const n = Number(amount);
    if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 1_000_000) throw fail('BAD_AMOUNT', 'Enter an amount to add or take away.');
    team.purseAdjust = (team.purseAdjust || 0) + n;
    team.adjustments.push({ amount: n, note: String(note || '').trim().slice(0, 80), at: new Date() });
    await team.save();
    return { event: { type: 'purseAdjusted', teamId: String(team._id), amount: n }, teams: [team] };
  },

  /** A short line on every screen, e.g. "Tea break, back in 10 minutes". Empty text clears it. */
  async 'org:message'(a, _actor, { text }) {
    const t = String(text || '').trim().slice(0, 90);
    a.live.message = t || null;
    return { event: { type: 'message', text: a.live.message } };
  },

  /** A team says its squad is complete; it stops bidding. When every team is out, the auction ends. */
  async 'team:done'(a, actor) {
    if (a.status !== 'live' && a.status !== 'paused') throw fail('AUCTION_NOT_LIVE', 'The auction is not running.');
    const team = await Team.findOne({ auction: a._id, ownerId: actor.userId, status: 'approved' });
    if (!team) throw fail('NOT_A_TEAM', 'Only a team in this auction can do that.');
    if (team.done) throw fail('ALREADY_DONE', 'Your team has already finished.');
    if ((team.count || 0) < a.rules.squadMin) {
      throw fail('SQUAD_TOO_SMALL', `You need at least ${a.rules.squadMin} players before finishing. You have ${team.count || 0}.`);
    }
    if (a.live.bid && String(a.live.bid.teamId) === String(team._id)) throw fail('LEADING', 'You have the highest bid on this player. Finish after it is sold.');
    team.done = true;
    await team.save();
    const result = { event: { type: 'teamDone', teamId: String(team._id) }, teams: [team] };
    if (isRoom(a) || (await activeTeams(a)).length) return result;
    const lot = await currentLot(a);
    if (lot && !a.live.bid) {
      const un = await unsoldCurrent(a, lot);
      return { ...un, teams: [team] };
    }
    if (!lot) return { ...(await finish(a, 'teamsDone')), teams: [team] };
    return result;
  },

  /** Online mode: the result has been shown; open the next player (or the unsold round, or finish). */
  async advance(a) {
    if (a.status !== 'live' || !a.live.advanceAt || a.live.advanceAt.getTime() > Date.now() + 50) return null;
    if (await currentLot(a)) {
      a.live.advanceAt = null;
      return { event: { type: 'noop' } };
    }
    return nextStep(a);
  },

  /** Timer ran out. Stale timers (a newer bid pushed endsAt) do nothing. */
  async expire(a) {
    if (a.status !== 'live' || !a.live.endsAt || a.live.endsAt.getTime() > Date.now() + 50) return null;
    const lot = await currentLot(a);
    if (!lot) return null;
    if (!isRoom(a) || a.rules.autoSell) return a.live.bid?.teamId ? sellCurrent(a, lot, true) : unsoldCurrent(a, lot, true);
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
    if (SYSTEM_ACTIONS.has(action) && !actor.system) throw fail('FORBIDDEN', 'Not allowed.');
    if (ORG_ACTIONS.has(action) && String(a.organiser) !== String(actor.userId)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the organiser can do that.');
    }
    if ((action === 'bid' || action === 'team:done') && !actor.userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in to bid.');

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
  if (a.status !== 'live') return;
  const at = a.live?.endsAt || a.live?.advanceAt;
  if (!at) return;
  const action = a.live.endsAt ? 'expire' : 'advance';
  const delay = Math.max(0, at.getTime() - Date.now());
  e.timer = setTimeout(() => {
    e.timer = null;
    act(id, action, SYSTEM).catch((err) => console.error(`[engine] ${action} ${id}:`, err.message));
  }, delay);
}

/** On boot: re-arm timers for auctions that were live when the server stopped (fires at once if overdue). */
export async function restoreLiveAuctions() {
  const list = await Auction.find({ status: 'live', $or: [{ 'live.endsAt': { $ne: null } }, { 'live.advanceAt': { $ne: null } }] });
  list.forEach(schedule);
  return list.length;
}

export function shutdownEngine() {
  for (const e of engines.values()) if (e.timer) clearTimeout(e.timer);
  engines.clear();
}
