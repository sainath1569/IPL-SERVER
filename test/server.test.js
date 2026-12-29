import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setupAuction, startTestServer } from './helpers.js';

let t;
before(async () => { t = await startTestServer(); });
after(async () => { await t.stop(); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('auth', () => {
  test('signup, signin, me, wrong password, duplicate email', async () => {
    const r = await t.api('POST', '/auth/signup', { name: 'Ann', email: 'Ann@Example.com', password: 'secret123' });
    assert.equal(r.status, 201);
    assert.equal(r.data.user.email, 'ann@example.com');
    assert.ok(r.data.user.id && !r.data.user._id);

    const dup = await t.api('POST', '/auth/signup', { name: 'Ann', email: 'ann@example.com', password: 'secret123' });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error.code, 'EMAIL_TAKEN');

    const bad = await t.api('POST', '/auth/signin', { email: 'ann@example.com', password: 'nope' });
    assert.equal(bad.status, 401);

    const ok = await t.api('POST', '/auth/signin', { email: 'ann@example.com', password: 'secret123' });
    assert.equal(ok.status, 200);
    const me = await t.api('GET', '/auth/me', undefined, ok.data.token);
    assert.equal(me.data.user.name, 'Ann');

    const forgot = await t.api('POST', '/auth/forgot', { email: 'nobody@example.com' });
    assert.deepEqual(forgot.data, { ok: true });

    const v = await t.api('POST', '/auth/signup', { name: 'X', email: 'not-an-email', password: '1' });
    assert.equal(v.status, 400);
    assert.equal(v.data.error.code, 'VALIDATION');
  });

  test('protected routes need a token', async () => {
    const r = await t.api('GET', '/auctions/mine');
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, 'UNAUTHORIZED');
  });
});

describe('players bulk upsert (Excel round-trip)', () => {
  test('re-uploading the same sheet creates no duplicates; ids update; library ids skipped', async () => {
    const u = await t.user('Sheet');
    const rows = [
      { name: 'Local Hero', country: 'India', role: 'Batter', basePrice: 30 },
      { name: 'Far Away', country: 'England', role: 'Bowler', basePrice: 40 },
    ];
    const first = await t.api('POST', '/players/bulk', { players: rows }, u.token);
    assert.equal(first.status, 201);
    assert.equal(first.data.created, 2);
    assert.equal(first.data.updated, 0);
    assert.equal(first.data.ids.length, 2);

    const again = await t.api('POST', '/players/bulk', { players: rows }, u.token);
    assert.equal(again.data.created, 0);
    assert.equal(again.data.updated, 2);
    assert.deepEqual(again.data.ids, first.data.ids);

    const withIds = await t.api('POST', '/players/bulk', {
      players: [{ id: first.data.ids[0], name: 'Local Hero Renamed', country: 'India', basePrice: 55 }, { id: 'ffffffffffffffffffffffff', name: 'Ghost' }],
    }, u.token);
    assert.equal(withIds.data.updated, 1);
    assert.equal(withIds.data.skipped.length, 1);
    assert.equal(withIds.data.ids[1], null);

    const mine = await t.api('GET', '/players?scope=mine', undefined, u.token);
    assert.equal(mine.data.total, 2);
    const hero = mine.data.items.find((p) => p.id === first.data.ids[0]);
    assert.equal(hero.name, 'Local Hero Renamed');
    assert.equal(hero.basePrice, 55);
    assert.equal(mine.data.items.find((p) => p.name === 'Far Away').overseas, true);

    // library player id: skipped unless copyLibrary
    const other = await t.user('Other');
    const otherBulk = await t.api('POST', '/players/bulk', { players: [{ name: 'Not Yours' }] }, other.token);
    const libId = otherBulk.data.ids[0];
    const skip = await t.api('POST', '/players/bulk', { players: [{ id: libId, name: 'Not Yours' }] }, u.token);
    assert.equal(skip.data.skipped.length, 1);
    const copy = await t.api('POST', '/players/bulk', { players: [{ id: libId, name: 'Not Yours' }], copyLibrary: true }, u.token);
    assert.equal(copy.data.created, 1);
    assert.notEqual(copy.data.ids[0], libId);

    const bad = await t.api('POST', '/players/bulk', { players: [{ name: '' }, { name: 'Ok', role: 'Spinner' }] }, u.token);
    assert.equal(bad.data.skipped.length, 2);
  });
});

describe('auction setup', () => {
  test('create, lots, publish, join, approve, roles, privacy', async () => {
    const { org, auction, teams, lots } = await setupAuction(t, { teams: 2 });
    assert.equal(auction.status, 'draft');
    assert.equal(auction.code.length, 6);
    assert.equal(lots.length, 3);

    const view = await t.api('GET', `/auctions/${auction.id}`, undefined, org.token);
    assert.equal(view.data.auction.status, 'upcoming');
    assert.equal(view.data.auction.myRole, 'organiser');
    assert.equal(view.data.auction.counts.teams, 2);
    assert.equal(view.data.auction.counts.lots, 3);

    const asTeam = await t.api('GET', `/auctions/${auction.id}`, undefined, teams[0].token);
    assert.equal(asTeam.data.auction.myRole, 'team');
    assert.equal(asTeam.data.auction.myTeamId, teams[0].team.id);

    const byCode = await t.api('GET', `/auctions/by-code/${auction.code.toLowerCase()}`);
    assert.equal(byCode.data.auction.id, auction.id);

    // organiser cannot join own auction; duplicate request refused
    const self = await t.api('POST', `/auctions/${auction.id}/teams`, { name: 'Mine', phone: '12345' }, org.token);
    assert.equal(self.data.error.code, 'ORGANISER_CANNOT_JOIN');
    const dup = await t.api('POST', `/auctions/${auction.id}/teams`, { name: 'Again', phone: '12345' }, teams[0].token);
    assert.equal(dup.data.error.code, 'ALREADY_REQUESTED');

    // stranger cannot approve / edit
    const stranger = await t.user('Stranger');
    const req = await t.api('POST', `/auctions/${auction.id}/teams`, { name: 'Team 1', phone: '12345' }, stranger.token);
    assert.equal(req.data.error.code, 'TEAM_NAME_TAKEN');
    const req2 = await t.api('POST', `/auctions/${auction.id}/teams`, { name: 'Strangers', phone: '12345' }, stranger.token);
    assert.equal(req2.status, 201);
    const nope = await t.api('POST', `/auctions/${auction.id}/teams/${req2.data.team.id}/approve`, undefined, stranger.token);
    assert.equal(nope.status, 403);
    const patch = await t.api('PATCH', `/auctions/${auction.id}`, { name: 'Hacked' }, stranger.token);
    assert.equal(patch.status, 403);

    const pub = await t.api('GET', `/auctions/${auction.id}/teams`);
    assert.equal(pub.data.items.length, 2, 'public sees approved only');
    const orgTeams = await t.api('GET', `/auctions/${auction.id}/teams`, undefined, org.token);
    assert.equal(orgTeams.data.items.length, 3);

    const mine = await t.api('GET', '/auctions/mine', undefined, stranger.token);
    assert.equal(mine.data.joined.length, 1);
    assert.equal(mine.data.joined[0].myRole, 'pending');

    const discover = await t.api('GET', '/auctions/discover');
    assert.ok(discover.data.items.some((a) => a.id === auction.id));
  });

  test('joining: pick a ready-made team, no double picks, approve hands it over, reject frees it, full', async () => {
    const { org, auction } = await setupAuction(t, { teams: 0, maxTeams: 2 });
    const url = `/auctions/${auction.id}`;
    const lions = (await t.api('POST', `${url}/teams/direct`, { name: 'Lions' }, org.token)).data.team;
    const [u1, u2, u3] = [await t.user('A'), await t.user('B'), await t.user('C')];
    let o = (await t.api('GET', `${url}/join-options`)).data;
    assert.deepEqual([o.open.map((x) => x.name), o.taken, o.placesLeft], [['Lions'], [], 1]);

    const r1 = await t.api('POST', `${url}/teams`, { teamId: lions.id, phone: '99999' }, u1.token);
    assert.equal(r1.status, 201);
    assert.equal(r1.data.team.status, 'pending');
    assert.equal((await t.api('POST', `${url}/teams`, { teamId: lions.id, phone: '99999' }, u2.token)).data.error.code, 'TEAM_TAKEN');
    assert.equal((await t.api('POST', `${url}/teams`, { name: 'lions', phone: '99999' }, u2.token)).data.error.code, 'TEAM_NAME_TAKEN');
    assert.equal((await t.api('POST', `${url}/teams`, { phone: '99999' }, u2.token)).status, 400);
    o = (await t.api('GET', `${url}/join-options`)).data;
    assert.deepEqual([o.open, o.taken, o.placesLeft], [[], ['Lions'], 1]);

    await t.api('POST', `${url}/teams/${r1.data.team.id}/reject`, undefined, org.token);
    assert.equal((await t.api('GET', `${url}/join-options`)).data.open.length, 1, 'rejecting frees the team');

    const own = await t.api('POST', `${url}/teams`, { name: 'Tigers', phone: '99999' }, u2.token);
    assert.equal((await t.api('POST', `${url}/teams/${own.data.team.id}/approve`, undefined, org.token)).status, 200);
    assert.equal((await t.api('POST', `${url}/teams`, { name: 'Bears', phone: '99999' }, u3.token)).data.error.code, 'AUCTION_FULL');

    // no new places left, but the ready-made team can still be picked and approved
    const again = await t.api('POST', `${url}/teams`, { teamId: lions.id, phone: '99999' }, u1.token);
    const ok = await t.api('POST', `${url}/teams/${again.data.team.id}/approve`, undefined, org.token);
    assert.equal(ok.data.team.id, lions.id);
    assert.equal(ok.data.team.ownerId, u1.user.id);
    const view = (await t.api('GET', url, undefined, u1.token)).data.auction;
    assert.deepEqual([view.myRole, view.myTeamId, view.counts.teams, view.counts.pending], ['team', lions.id, 2, 0]);
    o = (await t.api('GET', `${url}/join-options`)).data;
    assert.deepEqual([o.open, o.placesLeft], [[], 0]);
  });

  test('payment proof file is private to owner and organiser', async () => {
    const { org, auction } = await setupAuction(t, { teams: 0 });
    const owner = await t.user('Payer');
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'proof.png');
    const up = await t.api('POST', '/files', form, owner.token);
    assert.equal(up.status, 201);
    const fileId = up.data.fileId;
    const join = await t.api('POST', `/auctions/${auction.id}/teams`, { name: 'Payers', phone: '12345', paymentProofFileId: fileId }, owner.token);
    assert.equal(join.status, 201);
    assert.equal((await t.api('GET', `/files/${fileId}`)).status, 404);
    assert.equal((await t.api('GET', `/files/${fileId}`, undefined, owner.token)).status, 200);
    assert.equal((await t.api('GET', `/files/${fileId}`, undefined, org.token)).status, 200);
    const orgTeams = await t.api('GET', `/auctions/${auction.id}/teams`, undefined, org.token);
    assert.equal(orgTeams.data.items[0].paymentProofFileId, fileId);
  });

  test('teams bulk upsert: re-upload makes no duplicates, colours, maxTeams', async () => {
    const { org, auction } = await setupAuction(t, { teams: 0, maxTeams: 3 });
    const rows = [
      { name: 'Red Rhinos', shortName: 'RR', color: '#ff0000', phone: '111' },
      { name: 'Blue Bulls', color: 'blue' },
      { name: 'Green Geckos', ownerEmail: 'later@x.test' },
      { name: 'Too Many' },
    ];
    const first = await t.api('POST', `/auctions/${auction.id}/teams/bulk`, { teams: rows }, org.token);
    assert.equal(first.status, 200);
    assert.equal(first.data.created, 3);
    assert.equal(first.data.skipped.length, 1);
    assert.match(first.data.skipped[0].reason, /full/);
    const blue = first.data.items.find((x) => x.name === 'Blue Bulls');
    assert.match(blue.color, /^#[0-9a-f]{6}$/);
    assert.equal(first.data.items.find((x) => x.name === 'Red Rhinos').color, '#ff0000');
    assert.equal(blue.shortName, 'BB');

    const again = await t.api('POST', `/auctions/${auction.id}/teams/bulk`, { teams: rows.slice(0, 3) }, org.token);
    assert.equal(again.data.created, 0);
    assert.equal(again.data.updated, 3);
    assert.equal(again.data.items.length, 3);

    const byId = await t.api('POST', `/auctions/${auction.id}/teams/bulk`, { teams: [{ id: blue.id, name: 'Blue Bears' }] }, org.token);
    assert.equal(byId.data.updated, 1);
    assert.ok(byId.data.items.some((x) => x.name === 'Blue Bears'));

    // email owner links on signup
    const later = await t.api('POST', '/auth/signup', { name: 'Later', email: 'later@x.test', password: 'secret123' });
    const view = await t.api('GET', `/auctions/${auction.id}`, undefined, later.data.token);
    assert.equal(view.data.auction.myRole, 'team');
  });
});

describe('live bidding', () => {
  test('start, simultaneous bids: exactly one accepted, sell, undo result refunds', async () => {
    const { org, auction, teams, lots } = await setupAuction(t, { teams: 2 });
    const so = await t.connect(org.token);
    const s1 = await t.connect(teams[0].token);
    const s2 = await t.connect(teams[1].token);
    const joined = await t.emit(s1, 'room:join', { auctionId: auction.id });
    assert.ok(joined.ok);
    assert.equal(joined.snapshot.teams.length, 2);
    await t.emit(s2, 'room:join', { auctionId: auction.id });
    await t.emit(so, 'room:join', { auctionId: auction.id });

    const updates = [];
    s1.on('live:update', (u) => updates.push(u));

    assert.ok((await t.emit(so, 'org:start', { auctionId: auction.id })).ok);
    const open = await t.emit(so, 'org:open', { auctionId: auction.id });
    assert.ok(open.ok);
    assert.equal(open.live.lotId, lots[0].id);
    assert.equal(open.live.nextBid, 20);

    const [b1, b2] = await Promise.all([
      t.emit(s1, 'bid', { auctionId: auction.id, lotId: lots[0].id, amount: 20 }),
      t.emit(s2, 'bid', { auctionId: auction.id, lotId: lots[0].id, amount: 20 }),
    ]);
    assert.equal([b1, b2].filter((b) => b.ok).length, 1, 'exactly one of two simultaneous bids wins');
    const loser = b1.ok ? b2 : b1;
    assert.equal(loser.error.code, 'PRICE_MOVED');
    const winnerIdx = b1.ok ? 0 : 1;
    const winnerSocket = winnerIdx === 0 ? s1 : s2;
    const loserSocket = winnerIdx === 0 ? s2 : s1;

    const same = await t.emit(winnerSocket, 'bid', { auctionId: auction.id, lotId: lots[0].id, amount: 25 });
    assert.equal(same.error.code, 'ALREADY_HIGHEST');
    const raise = await t.emit(loserSocket, 'bid', { auctionId: auction.id, lotId: lots[0].id, amount: 25 });
    assert.ok(raise.ok);
    assert.equal(raise.live.nextBid, 30);

    // undo the last bid → back to winner's 20
    const ub = await t.emit(so, 'org:undoBid', { auctionId: auction.id });
    assert.equal(ub.live.bid.amount, 20);
    assert.equal(ub.live.nextBid, 25);

    const sold = await t.emit(so, 'org:sell', { auctionId: auction.id });
    assert.ok(sold.ok);
    assert.equal(sold.live.lotId, null);
    assert.equal(sold.live.lastResult.outcome, 'sold');

    await wait(100);
    const seqs = updates.map((u) => u.seq);
    for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1, 'seq increments by one');
    const soldUpdate = updates.find((u) => u.event.type === 'sold');
    assert.equal(soldUpdate.teams[0].spent, 20);
    assert.equal(soldUpdate.teams[0].remaining, 980);

    const undo = await t.emit(so, 'org:undoResult', { auctionId: auction.id });
    assert.ok(undo.ok);
    const tm = await t.api('GET', `/auctions/${auction.id}/teams`);
    assert.ok(tm.data.items.every((x) => x.spent === 0 && x.count === 0), 'refunded');
    const lotsNow = await t.api('GET', `/auctions/${auction.id}/lots`);
    assert.equal(lotsNow.data.items[0].status, 'pending');

    // bids log endpoint
    const reopen = await t.emit(so, 'org:open', { auctionId: auction.id });
    assert.ok(reopen.ok);
    await t.emit(s1, 'bid', { auctionId: auction.id, lotId: reopen.live.lotId, amount: reopen.live.nextBid });
    const log = await t.api('GET', `/auctions/${auction.id}/bids`);
    assert.equal(log.data.items.length, 1);
    assert.equal(log.data.items[0].teamName, 'Team 1');
    assert.equal(log.data.items[0].lotName, lots[0].name);
  });

  test('viewer and team members cannot run organiser actions; viewer cannot bid', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2 });
    const viewer = await t.connect();
    const j = await t.emit(viewer, 'room:join', { auctionId: auction.id });
    assert.ok(j.ok);
    assert.equal(j.snapshot.auction.myRole, 'viewer');
    const st = await t.emit(viewer, 'org:start', { auctionId: auction.id });
    assert.equal(st.error.code, 'UNAUTHORIZED');
    const s1 = await t.connect(teams[0].token);
    const st2 = await t.emit(s1, 'org:start', { auctionId: auction.id });
    assert.equal(st2.error.code, 'FORBIDDEN');

    const so = await t.connect(org.token);
    await t.emit(so, 'org:start', { auctionId: auction.id });
    const open = await t.emit(so, 'org:open', { auctionId: auction.id });
    const vb = await t.emit(viewer, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: open.live.nextBid });
    assert.equal(vb.error.code, 'UNAUTHORIZED');
    const outsider = await t.user('Outsider');
    const so2 = await t.connect(outsider.token);
    const ob = await t.emit(so2, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: open.live.nextBid });
    assert.equal(ob.error.code, 'NOT_A_TEAM');
    for (const ev of ['org:sell', 'org:unsold', 'org:pause', 'org:end', 'org:undoResult', 'org:bidFor']) {
      const r = await t.emit(s1, ev, { auctionId: auction.id, teamId: teams[0].team.id, amount: open.live.nextBid });
      assert.equal(r.error.code, 'FORBIDDEN', ev);
    }
  });

  test('purse, squad, overseas and reserve rules reject bids', async () => {
    const { org, auction, teams } = await setupAuction(t, {
      teams: 2,
      rules: { purse: 100, squadMin: 1, squadMax: 1, overseasMax: 0, enforceReserve: false, increments: [{ upto: null, step: 50 }] },
      lots: [
        { name: 'Overseas Star', country: 'England', basePrice: 10 },
        { name: 'Pricey', country: 'India', basePrice: 120 },
        { name: 'Cheap One', country: 'India', basePrice: 10 },
        { name: 'Cheap Two', country: 'India', basePrice: 10 },
      ],
    });
    const so = await t.connect(org.token);
    const s1 = await t.connect(teams[0].token);
    await t.emit(so, 'org:start', { auctionId: auction.id });

    let open = await t.emit(so, 'org:open', { auctionId: auction.id });
    let r = await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: 10 });
    assert.equal(r.error.code, 'OVERSEAS_LIMIT');
    await t.emit(so, 'org:unsold', { auctionId: auction.id });

    open = await t.emit(so, 'org:open', { auctionId: auction.id });
    r = await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: 120 });
    assert.equal(r.error.code, 'PURSE_EXCEEDED');
    await t.emit(so, 'org:unsold', { auctionId: auction.id });

    open = await t.emit(so, 'org:open', { auctionId: auction.id });
    r = await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: 10 });
    assert.ok(r.ok);
    await t.emit(so, 'org:sell', { auctionId: auction.id });

    open = await t.emit(so, 'org:open', { auctionId: auction.id });
    r = await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: 10 });
    assert.equal(r.error.code, 'SQUAD_FULL');
    const wrong = await t.emit(so, 'org:bidFor', { auctionId: auction.id, teamId: teams[1].team.id, amount: 999 });
    assert.equal(wrong.error.code, 'PRICE_MOVED');
    const forTeam = await t.emit(so, 'org:bidFor', { auctionId: auction.id, teamId: teams[1].team.id, amount: 10 });
    assert.ok(forTeam.ok, 'organiser can bid for a team');

    // reserve: squadMin 5, minBase 10 → after a bid at count 0, must keep (5-1)*10 = 40 of 100 → max bid 60
    const res = await setupAuction(t, {
      teams: 2,
      rules: { purse: 100, squadMin: 5, squadMax: 10, enforceReserve: true, increments: [{ upto: null, step: 70 }] },
      lots: [{ name: 'Big One', country: 'India', basePrice: 70 }, { name: 'Small', country: 'India', basePrice: 10 }],
    });
    const so2 = await t.connect(res.org.token);
    const sa = await t.connect(res.teams[0].token);
    await t.emit(so2, 'org:start', { auctionId: res.auction.id });
    const o2 = await t.emit(so2, 'org:open', { auctionId: res.auction.id });
    const rr = await t.emit(sa, 'bid', { auctionId: res.auction.id, lotId: o2.live.lotId, amount: 70 });
    assert.equal(rr.error.code, 'RESERVE_REQUIRED');
  });

  test('timer expiry with autoSell sells to the highest bidder; without autoSell marks expired', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2, rules: { bidTimerSec: 1, autoSell: true } });
    const so = await t.connect(org.token);
    const s1 = await t.connect(teams[0].token);
    await t.emit(s1, 'room:join', { auctionId: auction.id });
    const events = [];
    s1.on('live:update', (u) => events.push(u.event));
    await t.emit(so, 'org:start', { auctionId: auction.id });
    const open = await t.emit(so, 'org:open', { auctionId: auction.id });
    assert.ok(open.live.endsAt);
    await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: open.live.nextBid });
    await wait(1500);
    const sold = events.find((e) => e.type === 'sold');
    assert.ok(sold, 'auto sold');
    assert.equal(sold.auto, true);

    // no bids → unsold automatically
    await t.emit(so, 'org:open', { auctionId: auction.id });
    await wait(1400);
    assert.ok(events.some((e) => e.type === 'unsold' && e.auto));

    // in-room without autoSell → expired flag, organiser hammers; teams never bid themselves
    const b = await setupAuction(t, { teams: 2, mode: 'room', rules: { bidTimerSec: 1, autoSell: false } });
    const sb = await t.connect(b.org.token);
    await t.emit(sb, 'room:join', { auctionId: b.auction.id });
    await t.emit(sb, 'org:start', { auctionId: b.auction.id });
    await t.emit(sb, 'org:open', { auctionId: b.auction.id });
    await wait(1400);
    const snap = await t.api('GET', `/auctions/${b.auction.id}/live`);
    assert.equal(snap.data.live.expired, true);
    const tb = await t.connect(b.teams[0].token);
    const late = await t.emit(tb, 'bid', { auctionId: b.auction.id, lotId: snap.data.live.lotId, amount: snap.data.live.nextBid });
    assert.equal(late.error.code, 'ROOM_MODE');
    assert.ok((await t.emit(sb, 'org:unsold', { auctionId: b.auction.id })).ok);
  });

  test('pause freezes the timer; requeue unsold bumps round; end completes', async () => {
    const { org, auction } = await setupAuction(t, { teams: 2, rules: { bidTimerSec: 30 } });
    const so = await t.connect(org.token);
    await t.emit(so, 'org:start', { auctionId: auction.id });
    await t.emit(so, 'org:open', { auctionId: auction.id });
    const p = await t.emit(so, 'org:pause', { auctionId: auction.id });
    assert.equal(p.live.status, 'paused');
    assert.equal(p.live.endsAt, null);
    assert.ok(p.live.pausedRemainingMs > 25000);
    const r = await t.emit(so, 'org:resume', { auctionId: auction.id });
    assert.ok(r.live.endsAt);
    await t.emit(so, 'org:unsold', { auctionId: auction.id });
    const rq = await t.emit(so, 'org:requeueUnsold', { auctionId: auction.id });
    assert.ok(rq.ok);
    const lots = await t.api('GET', `/auctions/${auction.id}/lots`);
    assert.equal(lots.data.items.find((l) => l.round === 2).status, 'pending');
    const end = await t.emit(so, 'org:end', { auctionId: auction.id });
    assert.equal(end.live.status, 'completed');
    const results = await t.api('GET', `/auctions/${auction.id}/results`);
    assert.equal(results.data.teams.length, 2);
    const csv = await t.api('GET', `/auctions/${auction.id}/results.csv`);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
  });

  test('two auctions live at once do not interfere', async () => {
    const A = await setupAuction(t, { name: 'Auction A', teams: 2 });
    const B = await setupAuction(t, { name: 'Auction B', teams: 2 });
    const oa = await t.connect(A.org.token);
    const ob = await t.connect(B.org.token);
    const ta = await t.connect(A.teams[0].token);
    const tb = await t.connect(B.teams[0].token);
    await t.emit(ta, 'room:join', { auctionId: A.auction.id });
    await t.emit(tb, 'room:join', { auctionId: B.auction.id });
    const gotA = [];
    const gotB = [];
    ta.on('live:update', (u) => gotA.push(u.live.auctionId));
    tb.on('live:update', (u) => gotB.push(u.live.auctionId));
    await Promise.all([t.emit(oa, 'org:start', { auctionId: A.auction.id }), t.emit(ob, 'org:start', { auctionId: B.auction.id })]);
    const [opA, opB] = await Promise.all([t.emit(oa, 'org:open', { auctionId: A.auction.id }), t.emit(ob, 'org:open', { auctionId: B.auction.id })]);
    const [bA, bB] = await Promise.all([
      t.emit(ta, 'bid', { auctionId: A.auction.id, lotId: opA.live.lotId, amount: opA.live.nextBid }),
      t.emit(tb, 'bid', { auctionId: B.auction.id, lotId: opB.live.lotId, amount: opB.live.nextBid }),
    ]);
    assert.ok(bA.ok && bB.ok);
    // a team of A cannot bid in B
    const cross = await t.emit(ta, 'bid', { auctionId: B.auction.id, lotId: opB.live.lotId, amount: bB.live.nextBid });
    assert.equal(cross.error.code, 'NOT_A_TEAM');
    await wait(100);
    assert.ok(gotA.length > 0 && gotA.every((id) => id === A.auction.id));
    assert.ok(gotB.length > 0 && gotB.every((id) => id === B.auction.id));
  });

  test('reconnect gets a fresh snapshot with the current state', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2 });
    const so = await t.connect(org.token);
    await t.emit(so, 'org:start', { auctionId: auction.id });
    const open = await t.emit(so, 'org:open', { auctionId: auction.id });
    const s1 = await t.connect(teams[0].token);
    await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: open.live.nextBid });
    s1.close();
    const s1b = await t.connect(teams[0].token);
    const j = await t.emit(s1b, 'room:join', { auctionId: auction.id });
    assert.equal(j.snapshot.live.lotId, open.live.lotId);
    assert.equal(j.snapshot.live.bid.teamId, teams[0].team.id);
    assert.equal(j.snapshot.bids.length, 1);
    assert.equal(j.snapshot.auction.myRole, 'team');
    assert.ok(j.snapshot.serverTime);
    assert.ok(j.snapshot.online.teamIds.includes(teams[0].team.id));
  });
});

describe('restart', () => {
  test('an overdue timer from before a restart fires when timers are restored', async () => {
    const { org, auction } = await setupAuction(t, { teams: 2, rules: { bidTimerSec: 30, autoSell: true } });
    const so = await t.connect(org.token);
    await t.emit(so, 'org:start', { auctionId: auction.id });
    await t.emit(so, 'org:open', { auctionId: auction.id });
    const { Auction } = await import('../src/models/index.js');
    const { shutdownEngine, restoreLiveAuctions } = await import('../src/live/engine.js');
    shutdownEngine(); // simulate the process stopping: timers gone
    await Auction.updateOne({ _id: auction.id }, { $set: { 'live.endsAt': new Date(Date.now() - 1000) } });
    const n = await restoreLiveAuctions();
    assert.ok(n >= 1);
    await wait(300);
    const snap = await t.api('GET', `/auctions/${auction.id}/live`);
    assert.equal(snap.data.live.lotId, null);
    assert.equal(snap.data.live.lastResult.outcome, 'unsold');
  });
});

describe('modes', () => {

  test('online mode runs itself: opens players, sells on the timer, pauses for the unsold round, team can finish', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2, rules: { bidTimerSec: 1, squadMin: 1 } });
    const so = await t.connect(org.token);
    const s1 = await t.connect(teams[0].token);
    await t.emit(s1, 'room:join', { auctionId: auction.id });
    const events = [];
    s1.on('live:update', (u) => events.push(u.event));
    await t.emit(so, 'org:start', { auctionId: auction.id });
    await wait(1800); // first player opens by itself
    let snap = await t.api('GET', `/auctions/${auction.id}/live`);
    assert.ok(snap.data.live.lotId, 'a player opened automatically');
    await t.emit(s1, 'bid', { auctionId: auction.id, lotId: snap.data.live.lotId, amount: snap.data.live.nextBid });
    await wait(1400);
    assert.ok(events.some((e) => e.type === 'sold' && e.auto));
    // team 1 has 1 player and squadMin 1, so it may finish
    assert.ok((await t.emit(s1, 'team:done', { auctionId: auction.id })).ok);
    const again = await t.emit(s1, 'team:done', { auctionId: auction.id });
    assert.equal(again.error.code, 'ALREADY_DONE');
    // team 2 cannot finish with 0 players
    const s2 = await t.connect(teams[1].token);
    const early = await t.emit(s2, 'team:done', { auctionId: auction.id });
    assert.equal(early.error.code, 'SQUAD_TOO_SMALL');
    snap = await t.api('GET', `/auctions/${auction.id}/live`);
    assert.ok(['live', 'paused'].includes(snap.data.live.status));
  });

  test('in-room: organiser sets the price and sells to a team; teams cannot bid', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2, mode: 'room' });
    const so = await t.connect(org.token);
    await t.emit(so, 'room:join', { auctionId: auction.id });
    await t.emit(so, 'org:start', { auctionId: auction.id });
    const open = await t.emit(so, 'org:open', { auctionId: auction.id });
    const base = open.live.nextBid;
    const low = await t.emit(so, 'org:setPrice', { auctionId: auction.id, amount: base - 1 });
    assert.equal(low.error.code, 'BELOW_BASE');
    const up = await t.emit(so, 'org:setPrice', { auctionId: auction.id, amount: base + 30 });
    assert.ok(up.ok);
    assert.equal(up.live.bid.amount, base + 30);
    assert.equal(up.live.bid.teamId, null);
    const s1 = await t.connect(teams[0].token);
    const tb = await t.emit(s1, 'bid', { auctionId: auction.id, lotId: open.live.lotId, amount: up.live.nextBid });
    assert.equal(tb.error.code, 'ROOM_MODE');
    const sold = await t.emit(so, 'org:sellTo', { auctionId: auction.id, teamId: teams[0].team.id });
    assert.ok(sold.ok, JSON.stringify(sold));
    assert.equal(sold.live.lastResult.outcome, 'sold');
    assert.equal(sold.live.lastResult.amount, base + 30);
    assert.equal(sold.live.lastResult.teamId, teams[0].team.id);
  });

  test('in-room: going once, going twice, sold by hand; a new price or another team starts over', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2, mode: 'room' });
    const so = await t.connect(org.token);
    const id = auction.id;
    const a = teams[0].team.id, b = teams[1].team.id;
    await t.emit(so, 'room:join', { auctionId: id });
    await t.emit(so, 'org:start', { auctionId: id });
    const open = await t.emit(so, 'org:open', { auctionId: id });
    const once = await t.emit(so, 'org:call', { auctionId: id, teamId: b });
    assert.ok(once.ok, JSON.stringify(once));
    assert.equal(once.live.call.stage, 1);
    assert.equal(once.live.call.teamId, b, 'the room sees which team it is going to');
    await new Promise((r) => setTimeout(r, 1500));
    const still = await t.emit(so, 'room:join', { auctionId: id });
    assert.equal(still.snapshot.live.call.stage, 1, 'no timer: the call waits for the auctioneer');
    const twice = await t.emit(so, 'org:call', { auctionId: id, teamId: b });
    assert.equal(twice.live.call.stage, 2);
    const other = await t.emit(so, 'org:call', { auctionId: id, teamId: a });
    assert.equal(other.live.call.stage, 1, 'another team starts over');
    const bump = await t.emit(so, 'org:setPrice', { auctionId: id, amount: open.live.nextBid + 20 });
    assert.equal(bump.live.call, null);
    await t.emit(so, 'org:call', { auctionId: id, teamId: b });
    await t.emit(so, 'org:call', { auctionId: id, teamId: b });
    const sold = await t.emit(so, 'org:call', { auctionId: id, teamId: b });
    assert.ok(sold.ok, JSON.stringify(sold));
    assert.equal(sold.live.lastResult.outcome, 'sold');
    assert.equal(sold.live.lastResult.teamId, b);
    assert.equal(sold.live.lastResult.amount, open.live.nextBid + 20);
    assert.equal(sold.live.call, null);
  });

  test('organiser fixes: edit a sale, skip a player, purse bonus/penalty, screen message', async () => {
    const { org, auction, teams } = await setupAuction(t, { teams: 2, mode: 'room' });
    const so = await t.connect(org.token);
    const id = auction.id;
    await t.emit(so, 'room:join', { auctionId: id });
    await t.emit(so, 'org:start', { auctionId: id });
    const first = await t.emit(so, 'org:open', { auctionId: id });
    const second = await t.emit(so, 'org:skip', { auctionId: id });
    assert.ok(second.ok, JSON.stringify(second));
    assert.ok(second.live.lotId, 'the next player goes up straight away');
    assert.notEqual(second.live.lotId, first.live.lotId, 'the skipped player went to the back');
    const base = second.live.nextBid;
    await t.emit(so, 'org:sellTo', { auctionId: id, teamId: teams[0].team.id });
    const fix = await t.emit(so, 'org:editSale', { auctionId: id, lotId: second.live.lotId, teamId: teams[1].team.id, amount: base + 50 });
    assert.ok(fix.ok, JSON.stringify(fix));
    assert.equal(fix.live.lastResult.teamId, teams[1].team.id);
    assert.equal(fix.live.lastResult.amount, base + 50);
    const adj = await t.emit(so, 'org:adjustPurse', { auctionId: id, teamId: teams[0].team.id, amount: -100, note: 'Late' });
    assert.ok(adj.ok, JSON.stringify(adj));
    const snap = await t.emit(so, 'room:join', { auctionId: id });
    const t0 = snap.snapshot.teams.find((x) => x.id === teams[0].team.id);
    const t1 = snap.snapshot.teams.find((x) => x.id === teams[1].team.id);
    assert.equal(t0.spent, 0);
    assert.equal(t0.purseAdjust, -100);
    assert.equal(t0.remaining, auction.rules.purse - 100);
    assert.equal(t1.spent, base + 50);
    const msg = await t.emit(so, 'org:message', { auctionId: id, text: 'Tea break, back in 10 minutes' });
    assert.equal(msg.live.message, 'Tea break, back in 10 minutes');
    const clear = await t.emit(so, 'org:message', { auctionId: id, text: '' });
    assert.equal(clear.live.message, null);
  });

  test('in-room: change the player on the block; next player opens by itself after the result', async () => {
    const { org, auction, lots, teams } = await setupAuction(t, { teams: 2, mode: 'room' });
    const so = await t.connect(org.token);
    const id = auction.id;
    await t.emit(so, 'room:join', { auctionId: id });
    await t.emit(so, 'org:start', { auctionId: id });
    await new Promise((r) => setTimeout(r, 1800)); // first player opens by itself
    let snap = await t.emit(so, 'room:join', { auctionId: id });
    const firstId = snap.snapshot.live.lotId;
    assert.ok(firstId, 'first player opened after start');
    const other = lots.find((l) => l.id !== firstId);
    const swap = await t.emit(so, 'org:open', { auctionId: id, lotId: other.id });
    assert.ok(swap.ok, JSON.stringify(swap));
    assert.equal(swap.live.lotId, other.id);
    snap = await t.emit(so, 'room:join', { auctionId: id });
    assert.equal(snap.snapshot.lots.find((l) => l.id === firstId).status, 'pending', 'swapped player is back in the queue');
    await t.emit(so, 'org:sellTo', { auctionId: id, teamId: teams[0].team.id });
    await new Promise((r) => setTimeout(r, 4400));
    snap = await t.emit(so, 'room:join', { auctionId: id });
    assert.ok(snap.snapshot.live.lotId, 'next player opened 4 s after the sale');
    assert.notEqual(snap.snapshot.live.lotId, other.id);
    const undo = await t.emit(so, 'org:undoResult', { auctionId: id });
    assert.ok(undo.ok, JSON.stringify(undo));
    assert.equal(undo.live.lotId, null);
  });
});
