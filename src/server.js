import http from 'node:http';
import { createApp, corsOrigin } from './app.js';
import { attachSocket } from './live/socket.js';
import { restoreLiveAuctions, shutdownEngine } from './live/engine.js';

/** Builds the HTTP + Socket.IO server (DB must already be connected). Used by index.js and tests. */
export async function startServer(port) {
  const app = createApp();
  const server = http.createServer(app);
  const io = attachSocket(server, corsOrigin());
  const restored = await restoreLiveAuctions();
  if (restored) console.log(`[engine] re-armed timers for ${restored} live auction(s)`);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => { server.off('error', reject); resolve(); });
  });
  const close = async () => {
    shutdownEngine();
    await new Promise((resolve) => io.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return { app, server, io, port: server.address().port, close };
}
