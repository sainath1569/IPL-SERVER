// Local development without installing MongoDB: in-memory database, seeded, then the normal server.
// Data is lost when the process stops.
import 'dotenv/config';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// The real database in .env (if any) lends its players and their photos, so the demo shows real cricketers.
const realUri = process.env.MONGODB_URI;
const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri('ipl_auction');
const { config } = await import('../src/config.js');
config.mongoUri = process.env.MONGODB_URI;
const { connectDb } = await import('../src/db.js');
const { seed } = await import('./seed.js');
const { startServer } = await import('../src/server.js');

await connectDb(config.mongoUri);
if (realUri && !realUri.includes('127.0.0.1') && !realUri.includes('localhost')) {
  try {
    const src = await mongoose.createConnection(realUri, { serverSelectionTimeoutMS: 8000 }).asPromise();
    const players = await src.db.collection('players').find({ owner: null }).toArray();
    const fileIds = players.map((p) => /^\/api\/files\/([a-f0-9]{24})$/.exec(p.imageUrl || '')?.[1]).filter(Boolean)
      .map((id) => new mongoose.Types.ObjectId(id));
    const files = fileIds.length ? await src.db.collection('files').find({ _id: { $in: fileIds } }).toArray() : [];
    const dst = mongoose.connection.db;
    if (players.length) await dst.collection('players').insertMany(players);
    if (files.length) await dst.collection('files').insertMany(files);
    await src.close();
    console.log(`[dev] copied ${players.length} real players and ${files.length} photos`);
  } catch (e) {
    console.log(`[dev] could not copy real players (${e.message}); using the built-in list`);
  }
}
await seed();
const srv = await startServer(config.port);
console.log(`[dev] in-memory MongoDB at ${config.mongoUri}`);
console.log(`[dev] server on http://localhost:${srv.port}`);
console.log('[dev] demo logins (password demo1234): organiser@demo.test, team1..team4@demo.test');

const stop = async () => {
  await srv.close().catch(() => {});
  await mongo.stop().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
