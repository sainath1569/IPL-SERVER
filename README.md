# Auction Room: server

The backend for a live cricket player auction app (IPL-style). It is one small Node.js process that provides:

- a **REST API**: accounts, the player library, auctions, teams, results and Excel/CSV support;
- **realtime bidding** over Socket.IO, on the same port;
- optionally, the **web app** itself (`STATIC_DIR`), so a single free instance hosts everything.

The full API and socket contract is in [docs/CONTRACT.md](docs/CONTRACT.md).

## How a live auction works

1. The organiser creates an auction (purse, squad sizes, overseas cap, bid steps, timer), adds players in sets, and publishes it.
2. Teams ask to join, optionally with a payment screenshot. The organiser approves them, or adds teams directly by name or email.
3. In the live room the organiser opens a player. Team owners press **Bid**. Each bid is exactly the next step: the server works out the amount, so two teams pressing at once can never both win.
4. The server checks every bid against the purse, squad size, overseas cap and the reserve needed to complete a squad.
5. When the timer runs out the player is sold automatically (if auto-sell is on), or the organiser brings the hammer down. Undo bid, undo result and re-running unsold players are all built in.
6. Results: squads per team, as JSON, CSV or Excel (built by the web app).

Each auction has its own room, lock and timer, so many auctions can run at the same time. Every change is saved to MongoDB first, so a restart continues where it stopped and timers are re-armed.

## Run it locally (no MongoDB needed)

```bash
npm install
npm run dev:memory      # in-memory MongoDB + demo data, http://localhost:4000
```

Demo logins (password `demo1234`): `organiser@demo.test`, `team1@demo.test` … `team4@demo.test`.
The organiser has **Demo Mega Auction**: 4 approved teams and 40 players in 5 sets, ready to start.
The in-memory data is lost when you stop it.

With a real database: copy `.env.example` to `.env`, set `MONGODB_URI`, then `npm run seed` once and `npm run dev`.

Tests: `npm test` (node:test + in-memory MongoDB + real socket clients).

## Environment variables

| Name | Required | What it does |
|---|---|---|
| `MONGODB_URI` | yes | MongoDB connection string (Atlas M0 is fine) |
| `JWT_SECRET` | yes in production | Long random string used to sign logins |
| `PORT` | no (4000) | Port to listen on (hosts usually set this) |
| `APP_URL` | yes for email | Public URL of the web app, used in password-reset links |
| `CLIENT_ORIGINS` | if the web app is on another domain | Comma-separated allowed origins, e.g. `https://auction.vercel.app` |
| `STATIC_DIR` | no | Path to the web app build (`IPL_FRONTEND/dist`); serves app + API from one process |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | no | Password-reset email. Without them the link is printed to the log |
| `OLD_MONGODB_URI` | migration only | The v1 database, for `npm run migrate:v1` |

## Moving data from the old version

```bash
OLD_MONGODB_URI="<old connection string>" MONGODB_URI="<new connection string>" npm run migrate:v1
```

This copies users (old passwords keep working) and turns the old `players` collection into the shared player library. It is safe to run twice. Old auctions are not copied, because their structure was different.

## Database: MongoDB Atlas M0 (free)

1. Create a free M0 cluster at <https://cloud.mongodb.com>.
2. Create a database user.
3. Under *Network Access*, allow `0.0.0.0/0`: free hosts have changing IPs.
4. Use the `mongodb+srv://…/ipl_auction` string as `MONGODB_URI`.

The 512 MB limit is plenty. Images are compressed in the browser to well under 1 MB, logos to about 50 KB, and each is stored once in a separate `files` collection.

## Deploying (pick one)

Important: run **one instance**. Live state, locks and timers live in that process. To run several instances you would add the Socket.IO Redis adapter and a shared lock, which isn't needed at this scale.

The simplest setup is to build the web app and let this server serve it:

```bash
cd ../IPL_FRONTEND && npm ci && npm run build    # makes IPL_FRONTEND/dist
# then set STATIC_DIR=../IPL_FRONTEND/dist (or copy dist into the server image)
```

If you host the web app separately (Vercel, Netlify, Cloudflare Pages), set `VITE_API_URL=https://your-server` there, and `CLIENT_ORIGINS=https://your-web-app` here.

### Render (free web service)
- New → Web Service → this repo. Build: `npm ci`. Start: `node src/index.js`. Add the env vars.
- Free instances **sleep after ~15 minutes without traffic** and take about a minute to wake. Open the site a minute before an auction. An auction in progress keeps it awake.

### Railway
- New project → deploy from GitHub. Railway detects Node and runs `npm start`. Add the env vars.
- It runs on trial or usage credit, not a permanent free tier.

### Koyeb
- Create a Web Service from GitHub (buildpack) or from the Dockerfile. Port `4000`, with env vars.
- The free instance can scale to zero when idle, with a short cold start.

### Fly.io
- `fly launch` (uses the Dockerfile) → `fly secrets set MONGODB_URI=… JWT_SECRET=…` → `fly deploy`.
- Keep `min_machines_running = 1` if you don't want it to stop when idle.

### Any VPS (Oracle Cloud "Always Free", etc.): always on, never sleeps
```bash
# Ubuntu VM, ports 80/443 open in the cloud firewall and in iptables/ufw
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
sudo npm i -g pm2
git clone <this repo> server && cd server && npm ci --omit=dev
cp .env.example .env && nano .env          # MONGODB_URI, JWT_SECRET, APP_URL, STATIC_DIR
pm2 start src/index.js --name auction && pm2 save && pm2 startup
```
HTTPS with Caddy (automatic certificates, WebSockets work out of the box):
```bash
sudo apt install -y caddy
echo 'auction.example.com {
  reverse_proxy localhost:4000
}' | sudo tee /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

### Docker anywhere
```bash
docker build -t auction-server .
docker run -d -p 4000:4000 --env-file .env --restart unless-stopped auction-server
```

## Project layout

```
src/
  index.js          start, connect DB, graceful shutdown
  server.js         HTTP + Socket.IO server (also used by tests)
  app.js            Express app: security headers, CORS, routes, optional SPA hosting
  config.js  db.js
  models/           User, Player, Auction, Team, Lot, Bid, File
  routes/           auth, files, players, auctions (lots, teams, results, bids)
  live/engine.js    per-auction lock + timer + all live actions and rules
  live/socket.js    socket auth, rooms, presence, rate limiting
  live/snapshot.js  full room state for joiners and reconnects
  lib/              money and bid steps, serializers, mailer, share codes
scripts/            seed, dev-memory, migrate-v1
test/               end-to-end tests
```
