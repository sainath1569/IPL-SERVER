// Seeds the shared player library and a ready-to-run demo auction.
// Run against MONGODB_URI: `npm run seed`. Safe to run again (library upserts; demo users/auction recreated only if missing).
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { config } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { Auction, Lot, Player, Team, User } from '../src/models/index.js';
import { LIBRARY } from './seed-data.js';
import { makeCode } from '../src/lib/code.js';

const SETS = ['Marquee', 'Batters', 'Wicketkeepers', 'All-rounders', 'Bowlers'];
const setFor = (p, i) => (i < 8 ? 'Marquee' : p.role === 'Wicketkeeper' ? 'Wicketkeepers' : p.role === 'All-rounder' ? 'All-rounders' : p.role === 'Bowler' ? 'Bowlers' : 'Batters');

export async function seed({ log = console.log } = {}) {
  // 1. Library
  const ops = LIBRARY.map(([name, country, role, basePrice, capped]) => ({
    updateOne: {
      filter: { owner: null, name },
      update: { $set: { owner: null, name, country, role, basePrice, capped, overseas: country !== 'India' } },
      upsert: true,
    },
  }));
  await Player.bulkWrite(ops);
  log(`[seed] library: ${LIBRARY.length} players`);

  // 2. Demo users
  const hash = await bcrypt.hash('demo1234', 10);
  const users = {};
  for (const [key, name, email] of [
    ['org', 'Demo Organiser', 'organiser@demo.test'],
    ['t1', 'Team One Owner', 'team1@demo.test'], ['t2', 'Team Two Owner', 'team2@demo.test'],
    ['t3', 'Team Three Owner', 'team3@demo.test'], ['t4', 'Team Four Owner', 'team4@demo.test'],
  ]) {
    users[key] = await User.findOneAndUpdate({ email }, { $setOnInsert: { name, email, passwordHash: hash } }, { upsert: true, returnDocument: 'after' });
  }

  // 3. Demo auction
  if (await Auction.exists({ organiser: users.org._id, name: 'Demo Mega Auction' })) {
    log('[seed] demo auction already exists');
    return;
  }
  const auction = await Auction.create({
    code: makeCode(), name: 'Demo Mega Auction', description: 'A ready-to-run demo: 4 teams, 40 players in 5 sets.',
    venue: "Lord's (online)", scheduledAt: new Date(Date.now() + 3600e3), status: 'upcoming', organiser: users.org._id,
    maxTeams: 8, entryFee: 0, prize: 0,
    rules: { purse: 1000, squadMin: 5, squadMax: 12, overseasMax: 4, bidTimerSec: 20, autoSell: false, enforceReserve: true },
  });
  const players = await Player.find({ owner: null }).lean();
  const byName = new Map(players.map((p) => [p.name, p]));
  const picked = LIBRARY.filter((_, i) => i % 2 === 0).slice(0, 40).map(([name]) => byName.get(name));
  const lots = picked.map((p, i) => {
    const set = setFor(p, i);
    return {
      auction: auction._id, playerId: p._id, name: p.name, country: p.country, role: p.role, overseas: p.overseas,
      capped: p.capped, imageUrl: p.imageUrl, set, setIndex: SETS.indexOf(set), order: i, basePrice: p.basePrice,
    };
  });
  await Lot.insertMany(lots);
  const teamDefs = [
    ['Chennai Chargers', 'CHC', '#eab308', 't1'], ['Mumbai Mariners', 'MUM', '#3b82f6', 't2'],
    ['Bengaluru Blasters', 'BLR', '#ef4444', 't3'], ['Kolkata Knights', 'KOL', '#a855f7', 't4'],
  ];
  await Team.insertMany(teamDefs.map(([name, shortName, color, key]) => ({
    auction: auction._id, name, shortName, color, ownerId: users[key]._id, ownerEmail: users[key].email, phone: '9999999999', status: 'approved',
  })));
  log(`[seed] demo auction "${auction.name}" code ${auction.code}: 40 players, 4 teams`);
}

// CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  connectDb(config.mongoUri)
    .then(() => seed())
    .then(() => disconnectDb())
    .catch((e) => { console.error(e); process.exit(1); });
}
