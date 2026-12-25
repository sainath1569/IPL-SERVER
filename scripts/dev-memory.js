// Local development without installing MongoDB: in-memory database, seeded, then the normal server.
// Data is lost when the process stops.
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri('ipl_auction');
const { config } = await import('../src/config.js');
config.mongoUri = process.env.MONGODB_URI;
const { connectDb } = await import('../src/db.js');
const { seed } = await import('./seed.js');
const { startServer } = await import('../src/server.js');

await connectDb(config.mongoUri);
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
