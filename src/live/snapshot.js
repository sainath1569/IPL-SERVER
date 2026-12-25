import { Bid, Lot, Team } from '../models/index.js';
import { auctionOutFull } from '../lib/auctionInfo.js';
import { bidOut, liveOut, lotOut, teamOut } from '../lib/serialize.js';
import { presenceOf } from './hub.js';

export const lotSort = { round: 1, setIndex: 1, order: 1, _id: 1 };

export async function buildSnapshot(auction, userId) {
  const purse = auction.rules.purse;
  const [auctionJson, teams, lots, bids] = await Promise.all([
    auctionOutFull(auction, userId),
    Team.find({ auction: auction._id, status: 'approved' }).sort({ createdAt: 1 }).lean(),
    Lot.find({ auction: auction._id }).sort({ setIndex: 1, order: 1, _id: 1 }).lean(),
    auction.live?.lotId ? Bid.find({ lot: auction.live.lotId }).sort({ at: -1, _id: -1 }).limit(30).lean() : [],
  ]);
  const isOrg = auctionJson.myRole === 'organiser';
  return {
    auction: auctionJson,
    teams: teams.map((t) => teamOut(t, purse, isOrg || (userId && String(t.ownerId) === String(userId)))),
    lots: lots.map(lotOut),
    live: liveOut(auction),
    bids: bids.map(bidOut),
    online: presenceOf(auction._id),
    serverTime: new Date().toISOString(),
  };
}
