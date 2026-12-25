import { MongoMemoryServer } from 'mongodb-memory-server';
import { io as ioClient } from 'socket.io-client';

process.env.NODE_ENV = 'test';

export async function startTestServer() {
  const mongo = await MongoMemoryServer.create();
  const { connectDb, disconnectDb } = await import('../src/db.js');
  const { startServer } = await import('../src/server.js');
  await connectDb(mongo.getUri('ipl_test'));
  const srv = await startServer(0);
  const base = `http://127.0.0.1:${srv.port}`;
  const sockets = [];

  async function api(method, path, body, token) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(`${base}/api${path}`, { method, headers, body: payload });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }

  function connect(token) {
    const s = ioClient(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    return new Promise((resolve, reject) => {
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
  }

  const emit = (s, ev, payload) => new Promise((resolve) => s.timeout(5000).emit(ev, payload, (err, res) => resolve(err ? { ok: false, error: { code: 'TIMEOUT' } } : res)));

  async function user(name) {
    const email = `${name.toLowerCase().replace(/\W/g, '')}${Math.random().toString(36).slice(2, 7)}@t.test`;
    const r = await api('POST', '/auth/signup', { name, email, password: 'secret123' });
    if (r.status !== 201) throw new Error('signup failed ' + JSON.stringify(r.data));
    return { token: r.data.token, user: r.data.user, email };
  }

  async function stop() {
    sockets.forEach((s) => s.close());
    await srv.close();
    await disconnectDb();
    await mongo.stop();
  }

  return { api, connect, emit, user, stop, srv };
}

/**
 * Builds a ready auction: organiser + n teams (approved, owned) + lots from library players created on the fly.
 * opts: { rules, lots: [{ name, country, basePrice, set }], teams: n }
 */
export async function setupAuction(t, opts = {}) {
  const org = await t.user('Organiser');
  const nTeams = opts.teams ?? 2;
  const created = await t.api('POST', '/auctions', {
    name: opts.name || 'Test Auction', scheduledAt: new Date(Date.now() + 3600e3).toISOString(), maxTeams: opts.maxTeams ?? 8, ...(opts.mode ? { mode: opts.mode } : {}),
    rules: { bidTimerSec: 0, enforceReserve: false, ...opts.rules },
  }, org.token);
  if (created.status !== 201) throw new Error(JSON.stringify(created.data));
  const auction = created.data.auction;
  const lotDefs = opts.lots || [
    { name: 'Alpha Batter', country: 'India', basePrice: 20 },
    { name: 'Beta Bowler', country: 'Australia', basePrice: 50 },
    { name: 'Gamma Keeper', country: 'India', basePrice: 100 },
  ];
  const bulk = await t.api('POST', '/players/bulk', { players: lotDefs.map(({ set, ...p }) => p) }, org.token);
  const lots = await t.api('PUT', `/auctions/${auction.id}/lots`, {
    lots: bulk.data.ids.map((playerId, i) => ({ playerId, set: lotDefs[i].set })),
  }, org.token);
  if (lots.status !== 200) throw new Error(JSON.stringify(lots.data));
  await t.api('POST', `/auctions/${auction.id}/publish`, undefined, org.token);
  const teams = [];
  for (let i = 0; i < nTeams; i++) {
    const owner = await t.user(`Owner${i}`);
    const join = await t.api('POST', `/auctions/${auction.id}/teams`, { name: `Team ${i + 1}`, phone: '9999999999' }, owner.token);
    if (join.status !== 201) throw new Error(JSON.stringify(join.data));
    await t.api('POST', `/auctions/${auction.id}/teams/${join.data.team.id}/approve`, undefined, org.token);
    teams.push({ ...owner, team: join.data.team });
  }
  return { org, auction, teams, lots: lots.data.items };
}
