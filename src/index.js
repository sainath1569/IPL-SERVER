import { config } from './config.js';
import { connectDb, disconnectDb } from './db.js';
import { startServer } from './server.js';
import { KEEP_AWAKE_HEADER, idleMs } from './lib/activity.js';

async function main() {
  await connectDb(config.mongoUri);
  console.log('[db] connected');
  const srv = await startServer(config.port);
  console.log(`[server] listening on http://localhost:${srv.port}`);
  const keepAwake = startKeepAwake();

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[server] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    clearInterval(keepAwake);
    try {
      await srv.close();
      await disconnectDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

/**
 * Free hosts (Render) put an app to sleep after ~15 min without inbound traffic. When the host tells us our
 * public URL (RENDER_EXTERNAL_URL, or KEEP_AWAKE_URL), visit our own /api/health through it every 10 minutes:
 * the request leaves and comes back in through the host's proxy, so it counts as a visitor.
 * It only keeps the server up for KEEP_AWAKE_HOURS (default 12) after the last real visitor; after that it stops
 * pinging and the host may sleep it. The next visitor wakes it and starts another window. KEEP_AWAKE=false turns it off.
 */
function startKeepAwake() {
  const base = (process.env.KEEP_AWAKE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (!base || /^(false|0|off|no)$/i.test(process.env.KEEP_AWAKE || '')) return null;
  const hours = Number(process.env.KEEP_AWAKE_HOURS) > 0 ? Number(process.env.KEEP_AWAKE_HOURS) : 12;
  const ping = () => {
    if (idleMs() > hours * 3600_000) return; // nobody for a while: let the host sleep us
    fetch(`${base}/api/health`, { headers: { [KEEP_AWAKE_HEADER]: '1' }, signal: AbortSignal.timeout(20_000) })
      .then((r) => { if (!r.ok) console.warn(`[keep-awake] ${r.status}`); })
      .catch((e) => console.warn(`[keep-awake] ${e.message}`));
  };
  console.log(`[keep-awake] pinging ${base}/api/health every 10 min, for ${hours} h after the last visitor`);
  const t = setInterval(ping, 10 * 60 * 1000);
  t.unref();
  return t;
}

main().catch((err) => {
  console.error('[server] failed to start:', err);
  process.exit(1);
});
