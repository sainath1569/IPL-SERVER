import mongoose from 'mongoose';
import { Auction, Lot, Team, User } from '../models/index.js';
import { auctionOut } from './serialize.js';

const empty = () => ({ teams: 0, pending: 0, lots: 0, sold: 0, unsold: 0 });

/** counts for many auctions in two aggregate queries. Returns Map(id -> counts). */
export async function countsFor(ids) {
  const oids = ids.map((i) => new mongoose.Types.ObjectId(String(i)));
  const map = new Map(ids.map((i) => [String(i), empty()]));
  if (!oids.length) return map;
  const [teams, lots] = await Promise.all([
    Team.aggregate([{ $match: { auction: { $in: oids } } }, { $group: { _id: { a: '$auction', s: '$status' }, n: { $sum: 1 } } }]),
    Lot.aggregate([{ $match: { auction: { $in: oids } } }, { $group: { _id: { a: '$auction', s: '$status' }, n: { $sum: 1 } } }]),
  ]);
  for (const t of teams) {
    const c = map.get(String(t._id.a));
    if (t._id.s === 'approved') c.teams += t.n;
    if (t._id.s === 'pending') c.pending += t.n;
  }
  for (const l of lots) {
    const c = map.get(String(l._id.a));
    c.lots += l.n;
    if (l._id.s === 'sold') c.sold += l.n;
    if (l._id.s === 'unsold') c.unsold += l.n;
  }
  return map;
}

/** Role of userId in auction: organiser | team | pending | viewer, plus their team id. */
export async function roleIn(auction, userId) {
  if (!userId) return { myRole: 'viewer', myTeamId: null };
  if (String(auction.organiser?._id ?? auction.organiser) === String(userId)) return { myRole: 'organiser', myTeamId: null };
  const teams = await Team.find({ auction: auction._id, ownerId: userId }).sort({ createdAt: -1 }).lean();
  const team = teams.find((t) => t.status === 'approved') || teams.find((t) => t.status === 'pending') || teams[0];
  if (!team) return { myRole: 'viewer', myTeamId: null };
  if (team.status === 'approved') return { myRole: 'team', myTeamId: String(team._id) };
  if (team.status === 'pending') return { myRole: 'pending', myTeamId: String(team._id) };
  return { myRole: 'viewer', myTeamId: String(team._id) };
}

/** Serialize a list of auctions with organiser names and counts (and myRole if userId given). */
export async function auctionsOut(list, userId) {
  const ids = list.map((a) => a._id);
  const [counts, users] = await Promise.all([
    countsFor(ids),
    User.find({ _id: { $in: [...new Set(list.map((a) => String(a.organiser)))] } }, { name: 1 }).lean(),
  ]);
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  return Promise.all(list.map(async (a) => auctionOut(a, {
    organiserName: names.get(String(a.organiser)) || '',
    counts: counts.get(String(a._id)),
    ...(userId !== undefined ? await roleIn(a, userId) : {}),
  })));
}

export async function auctionOutFull(auction, userId) {
  const [out] = await auctionsOut([auction], userId ?? null);
  return out;
}

export async function loadAuction(id) {
  if (!/^[a-f0-9]{24}$/i.test(String(id))) return null;
  return Auction.findById(id);
}
