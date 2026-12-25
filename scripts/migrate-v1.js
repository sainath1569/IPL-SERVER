// One-off copy from the old v1 database into v2.
//   OLD_MONGODB_URI=<old uri> MONGODB_URI=<new uri> npm run migrate:v1
// Copies users (keeps their passwords: v1 used bcrypt, which bcryptjs reads) and maps the
// v1 players collection into the shared library. Safe to run more than once (upserts).
import mongoose from 'mongoose';
import { config } from '../src/config.js';
import { connectDb, disconnectDb } from '../src/db.js';
import { File, Player, User } from '../src/models/index.js';
import { parseMoney } from '../src/lib/money.js';

const OLD = process.env.OLD_MONGODB_URI;
if (!OLD) {
  console.error('Set OLD_MONGODB_URI to the v1 database connection string.');
  process.exit(1);
}

export function mapRole(s = '') {
  const v = String(s).toLowerCase();
  if (v.includes('keep') || v.includes('wk')) return 'Wicketkeeper';
  if (v.includes('all')) return 'All-rounder';
  if (v.includes('bowl')) return 'Bowler';
  return 'Batter';
}

async function main() {
  const old = await mongoose.createConnection(OLD).asPromise();
  await connectDb(config.mongoUri);

  const playersOnly = process.argv.includes('--players-only');
  const oldUsers = playersOnly ? [] : await old.collection('users').find({}).toArray();
  let users = 0;
  for (const u of oldUsers) {
    if (!u.email || !u.password) continue;
    const email = String(u.email).trim().toLowerCase();
    const r = await User.updateOne(
      { email },
      { $setOnInsert: { email, name: u.username || email.split('@')[0], passwordHash: u.password } },
      { upsert: true },
    );
    if (r.upsertedCount) users++;
  }
  console.log(playersOnly ? '[migrate] users: skipped (--players-only)' : `[migrate] users: ${users} new of ${oldUsers.length}`);

  // v1 kept many photos inline as data: URIs. Store each as a public File and point the player at it.
  const LIBRARY_OWNER = new mongoose.Types.ObjectId('000000000000000000000000');
  const imageFrom = async (img) => {
    if (!img) return null;
    if (/^https?:\/\//.test(img)) return img;
    const m = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,(.+)$/s.exec(img);
    if (!m) return null;
    const data = Buffer.from(m[2], 'base64');
    if (!data.length || data.length > 1024 * 1024) return null;
    const f = await File.create({ data, contentType: m[1].replace('jpg', 'jpeg'), size: data.length, owner: LIBRARY_OWNER });
    return `/api/files/${f._id}`;
  };

  const oldPlayers = await old.collection('players').find({}).toArray();
  const ops = [];
  for (const p of oldPlayers) {
    if (!p.name) continue;
    const country = (p.country || 'India').trim() || 'India';
    const basePrice = parseMoney(p.base) ?? 20;
    const doc = {
      owner: null,
      name: String(p.name).trim(),
      country,
      role: mapRole(p.specialism),
      overseas: country.toLowerCase() !== 'india',
      // v1 'category' holds the bowling style, not capped/uncapped; uncapped players start at ₹30 L or less
      capped: basePrice > 30,
      age: Number(p.age) || null,
      basePrice,
      imageUrl: await imageFrom(p.image),
      previousTeams: Array.isArray(p.previousiplTeams) ? p.previousiplTeams.filter(Boolean) : [],
      legacyId: Number(p.playerId) || null,
    };
    const filter = doc.legacyId ? { owner: null, legacyId: doc.legacyId } : { owner: null, name: doc.name };
    ops.push({ updateOne: { filter, update: { $set: doc }, upsert: true } });
  }
  if (ops.length) await Player.bulkWrite(ops);
  console.log(`[migrate] library players: ${ops.length}`);

  await old.close();
  await disconnectDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
