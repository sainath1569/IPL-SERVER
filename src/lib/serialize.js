import { config } from '../config.js';
// Every response uses `id`, never `_id`/`__v`. ObjectIds become strings.
const sid = (v) => (v == null ? null : String(v));
const iso = (d) => (d ? new Date(d).toISOString() : null);

export function userOut(u) {
  return { id: sid(u._id), name: u.name, email: u.email, createdAt: iso(u.createdAt) };
}

export function playerOut(p) {
  return {
    id: sid(p._id), owner: sid(p.owner), name: p.name, country: p.country, role: p.role,
    overseas: !!p.overseas, capped: !!p.capped, age: p.age ?? null, basePrice: p.basePrice,
    imageUrl: p.imageUrl || null, previousTeams: p.previousTeams || [], createdAt: iso(p.createdAt),
  };
}

export function rulesOut(r = {}) {
  return {
    purse: r.purse, squadMin: r.squadMin, squadMax: r.squadMax, overseasMax: r.overseasMax,
    increments: (r.increments || []).map((i) => ({ upto: i.upto ?? null, step: i.step })),
    bidTimerSec: r.bidTimerSec, autoSell: !!r.autoSell, autoRequeue: !!r.autoRequeue, enforceReserve: !!r.enforceReserve,
  };
}

/** a: auction doc; extra: { organiserName, counts, myRole, myTeamId } */
export function auctionOut(a, extra = {}) {
  return {
    id: sid(a._id), code: a.code, name: a.name, description: a.description || '', venue: a.venue || '',
    contactPhone: a.contactPhone || '', scheduledAt: iso(a.scheduledAt), status: a.status,
    organiser: { id: sid(a.organiser?._id ?? a.organiser), name: extra.organiserName ?? a.organiser?.name ?? '' },
    maxTeams: a.maxTeams, entryFee: config.paymentsEnabled ? a.entryFee || 0 : 0, prize: a.prize || 0,
    paymentQrFileId: config.paymentsEnabled ? sid(a.paymentQrFileId) : null, bannerFileId: sid(a.bannerFileId),
    mode: a.mode || 'online', rules: rulesOut(a.rules),
    counts: extra.counts || { teams: 0, pending: 0, lots: 0, sold: 0, unsold: 0 },
    ...(extra.myRole !== undefined ? { myRole: extra.myRole, myTeamId: extra.myTeamId ?? null } : {}),
    createdAt: iso(a.createdAt),
  };
}

/** showPrivate: include paymentProofFileId (organiser / owner only). */
export function teamOut(t, purse, showPrivate = false) {
  return {
    id: sid(t._id), auctionId: sid(t.auction), name: t.name, shortName: t.shortName || '', color: t.color,
    logoFileId: sid(t.logoFileId), logoUrl: t.logoUrl || null, done: !!t.done, phone: t.phone || '', ownerId: sid(t.ownerId), ownerEmail: t.ownerEmail || null,
    claimOf: sid(t.claimOf), open: t.status === 'approved' && !t.ownerId && !t.ownerEmail, // open: ready-made team a joiner can pick
    status: t.status, paymentProofFileId: showPrivate && config.paymentsEnabled ? sid(t.paymentProofFileId) : null,
    spent: t.spent || 0, count: t.count || 0, overseasCount: t.overseasCount || 0,
    purseAdjust: t.purseAdjust || 0,
    adjustments: (t.adjustments || []).slice(-10).map((x) => ({ amount: x.amount, note: x.note || '', at: iso(x.at) })),
    remaining: (purse ?? 0) + (t.purseAdjust || 0) - (t.spent || 0), createdAt: iso(t.createdAt),
  };
}

export function lotOut(l) {
  return {
    id: sid(l._id), auctionId: sid(l.auction), playerId: sid(l.playerId), name: l.name, country: l.country,
    role: l.role, overseas: !!l.overseas, capped: !!l.capped, imageUrl: l.imageUrl || null, age: l.age ?? null,
    set: l.set, setIndex: l.setIndex || 0, order: l.order, basePrice: l.basePrice, status: l.status, round: l.round || 1,
    soldTo: sid(l.soldTo), soldPrice: l.soldPrice ?? null, closedAt: iso(l.closedAt),
  };
}

export function bidOut(b) {
  return { id: sid(b._id), lotId: sid(b.lot), teamId: sid(b.team), amount: b.amount, by: sid(b.by), at: iso(b.at) };
}

export function liveOut(a) {
  const l = a.live || {};
  return {
    auctionId: sid(a._id), status: a.status, lotId: sid(l.lotId),
    bid: l.bid && l.bid.amount != null ? { amount: l.bid.amount, teamId: sid(l.bid.teamId), at: iso(l.bid.at) } : null,
    nextBid: l.nextBid ?? null, endsAt: iso(l.endsAt), pausedRemainingMs: l.pausedRemainingMs ?? null,
    expired: !!l.expired, advanceAt: iso(l.advanceAt), roundOver: !!l.roundOver,
    // the room sees who it's going to: "Going once… to CSK"
    message: l.message || null,
    call: l.call && l.call.stage ? { stage: l.call.stage, startedAt: iso(l.call.startedAt), teamId: l.call.teamId ? String(l.call.teamId) : null } : null,
    lastResult: l.lastResult && l.lastResult.lotId ? {
      lotId: sid(l.lastResult.lotId), outcome: l.lastResult.outcome, teamId: sid(l.lastResult.teamId),
      amount: l.lastResult.amount ?? null, at: iso(l.lastResult.at),
    } : null,
    seq: l.seq || 0,
  };
}
