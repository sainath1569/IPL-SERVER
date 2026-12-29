# IPL Auction v2 — API & realtime contract

Single source of truth shared by the server (`IPL-SERVER`) and the web app (`IPL_FRONTEND`).
Change this file first if the contract has to change.

## Conventions

- Base path: `/api`. JSON in/out unless marked multipart.
- Auth: `Authorization: Bearer <jwt>`. JWT payload `{ sub: userId }`, 30-day expiry.
- Errors: HTTP 4xx/5xx with body `{ "error": { "code": "SOME_CODE", "message": "Human readable" , "details"?: any } }`.
- IDs are Mongo ObjectId strings, field name `id` in every response (never `_id`, never `__v`).
- **Money is always an integer number of lakhs** (₹1 Cr = 100), except `entryFee` and `prize`, which are plain rupees (real-world payments). UI formats: `< 100` → `₹45 L`, `>= 100` → `₹1.25 Cr`.
- Dates are ISO strings.
- Images: uploaded with `POST /api/files` (client compresses to ≤ 1280px, JPEG/WebP, ≤ 1 MB). Responses carry a `fileId`; URL is `/api/files/:fileId`. Player photos may also be plain external `imageUrl`.

## Entities (response shapes)

```ts
User    { id, name, email, createdAt }

Player  { id, owner: userId|null /* null = shared IPL library */, name, country, role, overseas: boolean,
          capped: boolean, age: number|null, basePrice: number /* lakhs */, imageUrl: string|null,
          previousTeams: string[], createdAt }
// role ∈ "Batter" | "Bowler" | "All-rounder" | "Wicketkeeper"
// overseas defaults to country.toLowerCase() !== "india"

Rules   { purse: number /*lakhs, default 1000 (= ₹10 Cr)*/, squadMin: number /*default 11*/, squadMax: number /*default 18*/,
          overseasMax: number /*default 4*/,
          increments: { upto: number|null, step: number }[] /* default [{upto:100,step:5},{upto:200,step:10},{upto:500,step:20},{upto:null,step:25}] */,
          bidTimerSec: number /* 0 = no timer, default 20 */, autoSell: boolean /* default false: when timer ends the organiser hammers */,
          enforceReserve: boolean /* default true: a team must keep (squadMin - count) * minBase in purse */ }

Auction { id, code /* 6-char share code, e.g. "K7Q2MX" */, name, description, venue, contactPhone,
          scheduledAt, status: "draft"|"upcoming"|"live"|"paused"|"completed",
          organiser: { id, name }, maxTeams, entryFee, prize, paymentQrFileId|null, bannerFileId|null,
          rules: Rules, counts: { teams /*approved*/, pending, lots, sold, unsold },
          myRole: "organiser"|"team"|"pending"|"viewer" /* only when authed */, myTeamId|null,
          createdAt }

Team    { id, auctionId, name, shortName /* ≤4 chars */, color /* hex */, logoFileId|null, phone,
          ownerId|null, ownerEmail|null /* organiser can add a team by email before the person has an account */,
          status: "pending"|"approved"|"rejected", paymentProofFileId|null /* organiser + owner only */,
          spent, count, overseasCount, remaining /* purse - spent */, createdAt }

Lot     { id, auctionId, playerId|null, name, country, role, overseas, capped, imageUrl,
          set: string /* e.g. "Marquee", "Batters 1"; default "Main" */, order: number,
          basePrice, status: "pending"|"live"|"sold"|"unsold", round: number /* 1, 2 for unsold re-run */,
          soldTo: teamId|null, soldPrice: number|null, closedAt|null }

Bid     { id, lotId, teamId, amount, by: userId, at }

LiveState { auctionId, status /*auction status*/, lotId|null, bid: { amount, teamId, at }|null,
            nextBid: number|null /* amount the next bid must be; basePrice if no bid yet */,
            endsAt: iso|null /* timer deadline, null if no timer or paused */, pausedRemainingMs: number|null,
            expired: boolean /* timer ran out, waiting for organiser hammer */,
            lastResult: { lotId, outcome: "sold"|"unsold", teamId|null, amount|null, at }|null,
            seq: number /* increments on every change */ }
```

## REST endpoints

- `GET /api/config` (public) → `{ payments: boolean }` — `PAYMENTS_ENABLED` env. When false the server returns `entryFee: 0`, `paymentQrFileId: null`, never returns `paymentProofFileId`, and ignores payment screenshots on join.


### Auth `/api/auth`
| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/signup` | `{ name, email, password(min 6) }` | `{ token, user }` |
| POST | `/signin` | `{ email, password }` | `{ token, user }` |
| GET  | `/me` | – | `{ user }` |
| PATCH| `/me` | `{ name?, password?, currentPassword? }` | `{ user }` |
| POST | `/forgot` | `{ email }` | `{ ok: true }` always (no user enumeration). Email links to `${APP_URL}/reset-password?token=...` |
| POST | `/reset` | `{ token, password }` | `{ ok: true }` |

On signup/signin the server links any `Team.ownerEmail == email` to the user.

### Files `/api/files`
- `POST /` (auth, multipart field `file`, image/* ≤ 1 MB) → `{ fileId }`
- `GET /:id` → image bytes, `Cache-Control: public, max-age=31536000, immutable`

### Players `/api/players` (auth)
- `GET /?scope=all|mine|library&q=&role=&country=&overseas=true|false&page=1&limit=50` → `{ items: Player[], total, page, limit }` (`all` = library + mine)
- `GET /countries` → `{ items: string[] }`
- `POST /` `Player fields` → `{ player }` (owner = me)
- `POST /bulk` `{ players: (PlayerInput & { id?: string })[] }` (max 2000) — **upsert for Excel round-trips**: a row with `id` of one of MY players updates it; a row with `id` of a library player or unknown id is skipped (reason) unless `copyLibrary: true` is sent, which then creates my own copy; a row without `id` creates a player, **unless** I already own a player with the same name (case-insensitive) + country, which is then updated (no duplicates on re-upload).
  → `{ created: number, updated: number, skipped: { index, reason }[], ids: (string|null)[] /* by input index: resulting player id, null if skipped */ }`
- `PATCH /:id` (own only) → `{ player }`
- `DELETE /:id` (own only) → `{ ok: true }`

### Auctions `/api/auctions`
- `GET /discover?status=upcoming|live|completed&q=` (public, no auth needed) → `{ items: Auction[] }` (status draft never listed)
- `GET /mine` (auth) → `{ organising: Auction[], joined: Auction[] }` (joined = I own a team, any team status)
- `GET /by-code/:code` → `{ auction }`
- `POST /` (auth) `{ name, description?, venue?, contactPhone?, scheduledAt, maxTeams(2–16), entryFee?, prize?, paymentQrFileId?, bannerFileId?, rules?: Partial<Rules> }` → `{ auction }` (status draft)
- `GET /:id` → `{ auction }`
- `PATCH /:id` (organiser; rules locked once live) → `{ auction }`
- `DELETE /:id` (organiser; only draft/upcoming) → `{ ok }`
- `POST /:id/publish` (organiser, draft → upcoming; needs ≥1 lot) → `{ auction }`
- `GET /:id/lots` → `{ items: Lot[] }` sorted by `set` order then `order`
- `PUT /:id/lots` (organiser, not live/completed) `{ lots: { playerId, basePrice?, set?, order? }[] }` → replaces the list, snapshots player fields → `{ items: Lot[] }`
- `PATCH /:id/lots/:lotId` (organiser) `{ basePrice?, set?, order? }` (only pending lots)
- `GET /:id/teams` → `{ items: Team[] }` (organiser: all statuses; others: approved + their own)
- `POST /:id/teams` (auth; join request) `{ name, shortName?, color?, phone, logoFileId?, paymentProofFileId? }` → `{ team }` (status pending; fails if already requested, auction not upcoming, or full)
- `GET /:id/join-options` → `{ open: { id, name, shortName, color, logoFileId, logoUrl }[] /* ready-made teams nobody owns */, taken: string[] /* names in use */, takenColors: string[], placesLeft }`. `POST /:id/teams` with `teamId` of an open team (instead of `name`) asks for that team; approving hands it over, rejecting leaves it open. Errors: `TEAM_TAKEN`, `TEAM_NAME_TAKEN`, `AUCTION_FULL`. Team also has `claimOf`, `open`.
- `POST /:id/teams/direct` (organiser) `{ name, shortName?, color?, phone?, logoFileId?, ownerEmail? }` → `{ team }` (status approved)
- `POST /:id/teams/bulk` (organiser, not live/completed) `{ teams: { id?, name, shortName?, color?, phone?, ownerEmail? }[] }` → row with `id` of a team in this auction updates it; otherwise matched by name (case-insensitive) and updated, else created as approved (respecting maxTeams → skipped with reason). Colours: if missing/invalid pick an unused TEAM colour. → `{ created, updated, skipped: { index, reason }[], items: Team[] /* all teams after */ }`
- `GET /:id/bids` → `{ items: (Bid & { lotName, teamName })[] }` every bid in the auction, oldest first (for the Excel bid log)
- `PATCH /:id/teams/:teamId` (organiser or owner while pending) `{ name?, shortName?, color?, phone?, logoFileId? }`
- `POST /:id/teams/:teamId/approve` | `/reject` (organiser) → `{ team }`
- `DELETE /:id/teams/:teamId` (organiser before live, or owner while pending) → `{ ok }`
- `GET /:id/live` → snapshot (same shape as socket `snapshot`)
- `GET /:id/results` → `{ auction, teams: (Team & { players: Lot[] })[], unsold: Lot[] }`
- `GET /:id/results.csv` → CSV download (Team, Player, Role, Country, Overseas, Price (L))

## Excel everywhere (client side, SheetJS `xlsx` package; one shared helper `src/lib/excel.js`)

Column headers are human-readable and identical for download and upload, so a downloaded file can be edited and uploaded back. Money columns are in **lakhs** with the header "Base price (L)". Uploads accept `.xlsx`, `.xls` and `.csv`, show a preview with per-row errors before anything is saved, and report created / updated / skipped.

| Area | Download | Upload |
|---|---|---|
| Players page | `players.xlsx`: ID, Name, Role, Country, Overseas (Yes/No), Capped (Yes/No), Age, Base price (L), Image URL, Previous teams (comma list) | `POST /players/bulk` (upsert) |
| Auction players (editor step 3 + auction page) | `<auction>-players.xlsx`: Player ID, Name, Role, Country, Overseas, Set, Order, Base price (L) | resolve rows: Player ID → name+country match in library/mine → else create via `/players/bulk`; then `PUT /auctions/:id/lots` |
| Teams (organiser) | `<auction>-teams.xlsx`: Team ID, Name, Short name, Colour, Phone, Owner email, Status, Spent (L), Remaining (L), Players, Overseas | `POST /auctions/:id/teams/bulk` |
| Results | `<auction>-results.xlsx`: sheet "Summary" (team, spent, remaining, players, overseas), one sheet per team (player, role, country, overseas, price), "Unsold", "Bid log" (from `GET /:id/bids`) | – |

## Realtime (Socket.IO, same origin/port, path `/socket.io`)

Client connects with `io(SERVER_URL, { auth: { token } })` (token optional → viewer).
Every client→server event takes an **ack callback** that receives `{ ok: true, ...data }` or `{ ok: false, error: { code, message } }`.

### Client → server
| Event | Payload | Who |
|---|---|---|
| `room:join` | `{ auctionId }` → ack `{ ok, snapshot }` | anyone |
| `room:leave` | `{ auctionId }` | anyone |
| `bid` | `{ auctionId, lotId, amount }` amount must equal `nextBid` (prevents double bids when two teams click together) | team owner (approved) |
| `org:start` | `{ auctionId }` upcoming/paused → live | organiser |
| `org:pause` / `org:resume` | `{ auctionId }` | organiser |
| `org:open` | `{ auctionId, lotId? }` opens given lot, or next pending lot by set/order | organiser |
| `org:bidFor` | `{ auctionId, teamId, amount }` organiser places a bid for a team (offline rooms) | organiser |
| `org:undoBid` | `{ auctionId }` removes the latest bid on the live lot | organiser |
| `org:sell` | `{ auctionId }` hammer to current highest bidder | organiser |
| `org:unsold` | `{ auctionId }` | organiser |
| `org:undoResult` | `{ auctionId }` reverts the most recent sold/unsold lot back to pending (refunds team) | organiser |
| `org:requeueUnsold` | `{ auctionId }` all unsold lots → pending, round+1 | organiser |
| `org:end` | `{ auctionId }` → completed | organiser |

### Server → client (room `auction:<id>`)
| Event | Payload |
|---|---|
| `snapshot` | `{ auction, teams: Team[], lots: Lot[], live: LiveState, bids: Bid[] /* current lot, newest first, ≤ 30 */, online: { teamIds: string[], viewers: number }, serverTime }` |
| `live:update` | `{ seq, live: LiveState, lots?: Lot[] /* changed only */, teams?: Team[] /* changed only */, bid?: Bid /* new bid */, bidsReset?: true /* new lot opened or bid undone: replace bid list */, bids?: Bid[], event: { type, ... } }` — `event.type` ∈ `started, paused, resumed, opened, bid, bidUndone, sold, unsold, resultUndone, requeued, ended, expired` |
| `presence` | `{ teamIds: string[], viewers: number }` |
| `auction:update` | `{ auction }` (settings/status changed, team approved, etc.) |

Clients track `seq`; if an update arrives with `seq !== last + 1`, re-request a snapshot via `room:join`. Snapshot is also resent on reconnect.

`serverTime` lets clients correct their clock for the countdown: `offset = serverTime - Date.now()`.

### Bid validation (server, inside a per-auction lock)
1. auction live (not paused), lot live, team approved in this auction;
2. `amount === nextBid`; team is not already the highest bidder;
3. `count < squadMax`; if lot.overseas then `overseasCount < overseasMax`;
4. `remaining - amount >= 0`, and if `enforceReserve`: `remaining - amount >= max(0, squadMin - (count + 1)) * minBase` where `minBase` = smallest `basePrice` among the auction's lots.
5. Accepted bid → `endsAt = now + bidTimerSec` (if timer), `nextBid = amount + step(amount)`.

Timer expiry: if `autoSell` → sell (or unsold if no bid). Otherwise set `expired: true` and wait for the organiser.

Several auctions run at once: every auction has its own room, its own lock and its own timer. State is kept in memory and saved to MongoDB on every change, so a restart picks up where it left off.
