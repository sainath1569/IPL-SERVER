import { config } from '../config.js';
import { Router } from 'express';
import { z } from 'zod';
import { Auction, Bid, File, Lot, Player, Team, User } from '../models/index.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { objectId, parse, validate } from '../middleware/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { makeCode } from '../lib/code.js';
import { DEFAULT_INCREMENTS } from '../lib/money.js';
import { auctionOutFull, auctionsOut, loadAuction } from '../lib/auctionInfo.js';
import { bidOut, lotOut, teamOut } from '../lib/serialize.js';
import { buildSnapshot } from '../live/snapshot.js';
import { runExclusive } from '../live/engine.js';
import { emitTo } from '../live/hub.js';

const router = Router();

const TEAM_COLORS = ['#f5b83d', '#3b82f6', '#ef4444', '#22c55e', '#a855f7', '#f97316', '#14b8a6', '#eab308', '#ec4899', '#0ea5e9', '#84cc16', '#e11d48', '#6366f1', '#10b981', '#f43f5e', '#8b5cf6'];
const RUNNING = ['live', 'paused'];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isOrganiser = (a, userId) => userId && String(a.organiser) === String(userId);

/* ---------------- schemas ---------------- */

const fileId = objectId.nullable().optional();
const money = z.number().int().min(0).max(10_000_000);

const rulesInput = z.object({
  purse: z.number().int().min(1).max(10_000_000),
  squadMin: z.number().int().min(1).max(50),
  squadMax: z.number().int().min(1).max(50),
  overseasMax: z.number().int().min(0).max(50),
  increments: z.array(z.object({ upto: z.number().int().min(1).nullable(), step: z.number().int().min(1).max(100000) })).min(1).max(12),
  bidTimerSec: z.number().int().min(0).max(600),
  autoSell: z.boolean(),
  autoRequeue: z.boolean(),
  enforceReserve: z.boolean(),
}).partial();

const auctionFields = {
  name: z.string().trim().min(2, 'Name is too short').max(120),
  description: z.string().trim().max(2000).optional(),
  venue: z.string().trim().max(200).optional(),
  contactPhone: z.string().trim().max(30).optional(),
  scheduledAt: z.coerce.date(),
  maxTeams: z.number().int().min(2).max(16).optional(),
  entryFee: money.optional(),
  prize: money.optional(),
  paymentQrFileId: fileId,
  bannerFileId: fileId,
  mode: z.enum(['online', 'room']).optional(),
  rules: rulesInput.optional(),
};
const createSchema = z.object(auctionFields);
const patchSchema = z.object(auctionFields).partial();

const teamFields = {
  name: z.string().trim().min(2, 'Team name is too short').max(60),
  shortName: z.string().trim().max(4).optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i, 'Colour must be like #f5b83d').optional(),
  phone: z.string().trim().max(30).optional(),
  logoFileId: fileId,
  logoUrl: z.string().regex(/^\/teams\/[A-Za-z0-9_-]+\.png$/).nullable().optional(),
};

/* ---------------- helpers ---------------- */

/** Sorted by `upto`, exactly one open-ended (upto: null) step at the end. */
function normaliseIncrements(list) {
  const bounded = list.filter((i) => i.upto != null).sort((x, y) => x.upto - y.upto);
  const open = list.find((i) => i.upto == null) || bounded[bounded.length - 1];
  return [...bounded, { upto: null, step: open.step }];
}

function applyRules(auction, rules) {
  const next = { ...auction.rules.toObject?.() ?? auction.rules, ...rules };
  if (rules.increments) next.increments = normaliseIncrements(rules.increments);
  if (next.squadMin > next.squadMax) throw badRequest('Minimum squad size cannot be more than the maximum.', 'VALIDATION');
  auction.rules = next;
}

async function getAuctionOr404(id, userId) {
  const a = await loadAuction(id);
  if (!a || (a.status === 'draft' && !isOrganiser(a, userId))) throw notFound('Auction not found.');
  return a;
}

async function getOwnedAuction(id, userId) {
  const a = await loadAuction(id);
  if (!a) throw notFound('Auction not found.');
  if (!isOrganiser(a, userId)) throw forbidden('Only the organiser can do that.');
  return a;
}

function initialsOf(name) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const s = words.length > 1 ? words.map((w) => w[0]).join('') : name.replace(/[^a-z0-9]/gi, '');
  return s.slice(0, 4).toUpperCase();
}

async function pickColor(auctionId) {
  const used = new Set((await Team.find({ auction: auctionId, status: { $ne: 'rejected' } }, { color: 1 }).lean()).map((t) => t.color.toLowerCase()));
  return TEAM_COLORS.find((c) => !used.has(c)) || TEAM_COLORS[Math.floor(Math.random() * TEAM_COLORS.length)];
}

/** A ready-made team (added by the organiser) that nobody owns yet. */
const isOpenTeam = (t) => t.status === 'approved' && !t.ownerId && !t.ownerEmail;

async function approvedCount(auctionId) {
  return Team.countDocuments({ auction: auctionId, status: 'approved' });
}

async function assertNameFree(auctionId, name, exceptId) {
  const clash = await Team.findOne({
    auction: auctionId, status: { $ne: 'rejected' }, name: { $regex: `^${esc(name)}$`, $options: 'i' },
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  }).lean();
  if (clash) throw conflict('Another team in this auction already uses that name.', 'TEAM_NAME_TAKEN');
}

async function notifyAuction(a) {
  try {
    emitTo(String(a._id), 'auction:update', { auction: await auctionOutFull(a, null) });
  } catch { /* broadcasting is best effort */ }
}

function teamVisibleOut(t, a, userId) {
  const priv = isOrganiser(a, userId) || (userId && String(t.ownerId) === String(userId));
  return teamOut(t, a.rules.purse, priv);
}

/* ---------------- lists ---------------- */

router.get('/discover', optionalAuth, validate(z.object({
  status: z.enum(['upcoming', 'live', 'completed']).optional().or(z.literal('').transform(() => undefined)),
  q: z.string().trim().max(100).optional(),
}), 'query'), async (req, res) => {
  const { status, q } = req.q;
  const statuses = status === 'live' ? RUNNING : status ? [status] : ['upcoming', ...RUNNING];
  const filter = { status: { $in: statuses } };
  if (q) filter.name = { $regex: esc(q), $options: 'i' };
  const sort = status === 'completed' ? { updatedAt: -1 } : { scheduledAt: 1 };
  const list = await Auction.find(filter).sort(sort).limit(60).lean();
  res.json({ items: await auctionsOut(list, req.userId ?? null) });
});

router.get('/mine', requireAuth, async (req, res) => {
  const joinedIds = await Team.find({ ownerId: req.userId }).distinct('auction');
  const [organising, joined] = await Promise.all([
    Auction.find({ organiser: req.userId }).sort({ createdAt: -1 }).lean(),
    Auction.find({ _id: { $in: joinedIds } }).sort({ scheduledAt: -1 }).lean(),
  ]);
  const [o, j] = await Promise.all([auctionsOut(organising, req.userId), auctionsOut(joined, req.userId)]);
  res.json({ organising: o, joined: j });
});

router.get('/by-code/:code', optionalAuth, async (req, res) => {
  const a = await Auction.findOne({ code: String(req.params.code).trim().toUpperCase() });
  if (!a || (a.status === 'draft' && !isOrganiser(a, req.userId))) throw notFound('No auction with that code.');
  res.json({ auction: await auctionOutFull(a, req.userId) });
});

/* ---------------- auction CRUD ---------------- */

router.post('/', requireAuth, validate(createSchema), async (req, res) => {
  const { rules, ...fields } = req.data;
  let code;
  for (let i = 0; i < 8; i++) {
    code = makeCode();
    if (!(await Auction.exists({ code }))) break;
  }
  const a = new Auction({ ...fields, code, organiser: req.userId, status: 'draft' });
  if (!a.rules.increments?.length) a.rules.increments = DEFAULT_INCREMENTS;
  if (rules) applyRules(a, rules);
  await a.save();
  res.status(201).json({ auction: await auctionOutFull(a, req.userId) });
});

router.get('/:id', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  res.json({ auction: await auctionOutFull(a, req.userId) });
});

router.patch('/:id', requireAuth, async (req, res) => {
  const data = parse(patchSchema, req.body ?? {});
  const a = await getOwnedAuction(req.params.id, req.userId);
  const fresh = await runExclusive(a._id, async () => {
    const fresh = await Auction.findById(a._id);
    const { rules, ...fields } = data;
    if (rules && Object.keys(rules).length && (RUNNING.includes(fresh.status) || fresh.status === 'completed')) {
      throw badRequest('Rules cannot change once the auction has started.', 'RULES_LOCKED');
    }
    if (fields.mode && fields.mode !== (fresh.mode || 'online') && (RUNNING.includes(fresh.status) || fresh.status === 'completed')) {
      throw badRequest('The auction mode cannot change once the auction has started.', 'RULES_LOCKED');
    }
    if (fields.maxTeams !== undefined && fields.maxTeams < (await approvedCount(fresh._id))) {
      throw badRequest('Max teams cannot be lower than the number of approved teams.', 'VALIDATION');
    }
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) fresh[k] = v;
    if (rules) applyRules(fresh, rules);
    await fresh.save();
    return fresh;
  });
  await notifyAuction(fresh);
  res.json({ auction: await auctionOutFull(fresh, req.userId) });
});

router.delete('/:id', requireAuth, async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (!['draft', 'upcoming'].includes(a.status)) throw badRequest('Only draft or upcoming auctions can be deleted.', 'BAD_STATUS');
  await Promise.all([Lot.deleteMany({ auction: a._id }), Team.deleteMany({ auction: a._id }), Bid.deleteMany({ auction: a._id })]);
  await a.deleteOne();
  res.json({ ok: true });
});

router.post('/:id/publish', requireAuth, async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (a.status !== 'draft') throw badRequest('Only a draft can be published.', 'BAD_STATUS');
  if (!(await Lot.exists({ auction: a._id }))) throw badRequest('Add at least one player before publishing.', 'NO_LOTS');
  a.status = 'upcoming';
  await a.save();
  res.json({ auction: await auctionOutFull(a, req.userId) });
});

/* ---------------- lots ---------------- */

router.get('/:id/lots', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const lots = await Lot.find({ auction: a._id }).sort({ setIndex: 1, order: 1, _id: 1 }).lean();
  res.json({ items: lots.map(lotOut) });
});

router.put('/:id/lots', requireAuth, validate(z.object({
  lots: z.array(z.object({
    playerId: objectId,
    basePrice: z.number().int().min(0).max(10_000_000).optional(),
    set: z.string().trim().max(40).optional(),
    order: z.number().int().min(0).optional(),
  })).max(1000),
})), async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  const items = await runExclusive(a._id, async () => {
    const fresh = await Auction.findById(a._id);
    if (!['draft', 'upcoming'].includes(fresh.status)) throw badRequest('Players cannot be replaced once the auction has started.', 'BAD_STATUS');
    const input = req.data.lots;
    const ids = [...new Set(input.map((l) => l.playerId))];
    if (ids.length !== input.length) throw badRequest('A player is listed more than once.', 'DUPLICATE_PLAYER');
    const players = await Player.find({ _id: { $in: ids }, $or: [{ owner: null }, { owner: req.userId }] }).lean();
    const byId = new Map(players.map((p) => [String(p._id), p]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) throw badRequest('Some players were not found.', 'PLAYER_NOT_FOUND', { playerIds: missing });
    const setOrder = [];
    for (const l of input) {
      const s = l.set || 'Main';
      if (!setOrder.includes(s)) setOrder.push(s);
    }
    const docs = input.map((l, i) => {
      const p = byId.get(l.playerId);
      const set = l.set || 'Main';
      return {
        auction: fresh._id, playerId: p._id, name: p.name, country: p.country, role: p.role, overseas: p.overseas,
        capped: p.capped, imageUrl: p.imageUrl, age: p.age ?? null, set, setIndex: setOrder.indexOf(set), order: l.order ?? i,
        basePrice: l.basePrice ?? p.basePrice ?? 20, status: 'pending', round: 1,
      };
    });
    await Lot.deleteMany({ auction: fresh._id });
    const created = docs.length ? await Lot.insertMany(docs) : [];
    return created.sort((x, y) => x.setIndex - y.setIndex || x.order - y.order).map(lotOut);
  });
  res.json({ items });
});

router.patch('/:id/lots/:lotId', requireAuth, async (req, res) => {
  const data = parse(z.object({
    basePrice: z.number().int().min(0).max(10_000_000).optional(),
    set: z.string().trim().min(1).max(40).optional(),
    order: z.number().int().min(0).optional(),
  }), req.body ?? {});
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (a.status === 'completed') throw badRequest('This auction has ended.', 'BAD_STATUS');
  const lot = await runExclusive(a._id, async () => {
    const l = /^[a-f0-9]{24}$/i.test(req.params.lotId) ? await Lot.findOne({ _id: req.params.lotId, auction: a._id }) : null;
    if (!l) throw notFound('Player not found in this auction.');
    if (l.status !== 'pending') throw badRequest('Only players not yet auctioned can be changed.', 'LOT_NOT_PENDING');
    if (data.basePrice !== undefined) l.basePrice = data.basePrice;
    if (data.order !== undefined) l.order = data.order;
    if (data.set !== undefined && data.set !== l.set) {
      const same = await Lot.findOne({ auction: a._id, set: data.set }, { setIndex: 1 }).lean();
      const max = await Lot.findOne({ auction: a._id }, { setIndex: 1 }).sort({ setIndex: -1 }).lean();
      l.set = data.set;
      l.setIndex = same ? same.setIndex : (max?.setIndex ?? -1) + 1;
    }
    await l.save();
    return l;
  });
  res.json({ lot: lotOut(lot) });
});

/* ---------------- teams ---------------- */

router.get('/:id/teams', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const filter = { auction: a._id };
  if (!isOrganiser(a, req.userId)) {
    filter.$or = [{ status: 'approved' }, ...(req.userId ? [{ ownerId: req.userId }] : [])];
  }
  const teams = await Team.find(filter).sort({ createdAt: 1 }).lean();
  res.json({ items: teams.map((t) => teamVisibleOut(t, a, req.userId)) });
});

/** What a joiner can choose: ready-made teams nobody owns, names already in use, and how many new teams still fit. */
router.get('/:id/join-options', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const teams = await Team.find({ auction: a._id, status: { $ne: 'rejected' } }).sort({ createdAt: 1 }).lean();
  const claimed = new Set(teams.filter((t) => t.claimOf).map((t) => String(t.claimOf)));
  const open = teams.filter((t) => isOpenTeam(t) && !claimed.has(String(t._id)));
  const openIds = new Set(open.map((t) => String(t._id)));
  res.json({
    open: open.map((t) => ({ id: String(t._id), name: t.name, shortName: t.shortName || '', color: t.color, logoFileId: t.logoFileId ? String(t.logoFileId) : null, logoUrl: t.logoUrl || null })),
    taken: [...new Set(teams.filter((t) => !openIds.has(String(t._id))).map((t) => t.name))],
    takenColors: [...new Set(teams.map((t) => t.color.toLowerCase()))],
    placesLeft: Math.max(0, a.maxTeams - teams.filter((t) => t.status === 'approved').length),
  });
});

router.post('/:id/teams', requireAuth, validate(z.object({
  ...teamFields,
  name: teamFields.name.optional(), // not needed when picking a ready-made team
  teamId: objectId.optional(),
  phone: z.string().trim().min(5, 'Enter a phone number').max(30),
  paymentProofFileId: fileId,
})), async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  if (isOrganiser(a, req.userId)) throw badRequest('You organise this auction, so you cannot join it as a team.', 'ORGANISER_CANNOT_JOIN');
  if (a.status !== 'upcoming') throw badRequest('This auction is not taking new teams.', 'NOT_OPEN');
  const team = await runExclusive(a._id, async () => {
    const mine = await Team.findOne({ auction: a._id, ownerId: req.userId, status: { $ne: 'rejected' } }).lean();
    if (mine) throw conflict('You have already asked to join this auction.', 'ALREADY_REQUESTED');
    let claim = null;
    if (req.data.teamId) {
      claim = await Team.findOne({ _id: req.data.teamId, auction: a._id }).lean();
      if (!claim || !isOpenTeam(claim) || (await Team.exists({ auction: a._id, claimOf: claim._id, status: 'pending' }))) {
        throw conflict('Someone else has just taken that team. Pick another one.', 'TEAM_TAKEN');
      }
      Object.assign(req.data, { name: claim.name, shortName: claim.shortName, color: claim.color, logoFileId: claim.logoFileId, logoUrl: claim.logoUrl });
    } else {
      if (!req.data.name) throw badRequest('Pick a team or enter a team name.', 'VALIDATION');
      if ((await approvedCount(a._id)) >= a.maxTeams) throw conflict('This auction is full.', 'AUCTION_FULL');
      await assertNameFree(a._id, req.data.name);
    }
    const user = await User.findById(req.userId, { email: 1 }).lean();
    if (!config.paymentsEnabled) req.data.paymentProofFileId = null;
    if (req.data.paymentProofFileId) {
      const f = await File.findOne({ _id: req.data.paymentProofFileId, owner: req.userId });
      if (!f) throw badRequest('Upload the payment screenshot again.', 'FILE_NOT_FOUND');
      f.private = true;
      f.allowed = [a.organiser];
      await f.save();
    }
    return Team.create({
      auction: a._id, name: req.data.name, shortName: req.data.shortName || initialsOf(req.data.name),
      color: req.data.color || (await pickColor(a._id)), phone: req.data.phone, logoFileId: req.data.logoFileId || null, logoUrl: req.data.logoUrl || null,
      ownerId: req.userId, ownerEmail: user?.email || null, status: 'pending', claimOf: claim?._id || null, paymentProofFileId: req.data.paymentProofFileId || null,
    });
  });
  await notifyAuction(a);
  res.status(201).json({ team: teamVisibleOut(team, a, req.userId) });
});

router.post('/:id/teams/direct', requireAuth, validate(z.object({
  ...teamFields,
  ownerEmail: z.union([z.email().transform((s) => s.trim().toLowerCase()), z.literal('').transform(() => undefined)]).optional(),
})), async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (a.status === 'completed') throw badRequest('This auction has ended.', 'BAD_STATUS');
  const team = await runExclusive(a._id, async () => {
    if ((await approvedCount(a._id)) >= a.maxTeams) throw conflict('This auction is full. Raise max teams first.', 'AUCTION_FULL');
    await assertNameFree(a._id, req.data.name);
    let ownerId = null;
    const ownerEmail = req.data.ownerEmail || null;
    if (ownerEmail) {
      const u = await User.findOne({ email: ownerEmail }, { _id: 1 }).lean();
      if (u) {
        if (String(u._id) === String(a.organiser)) throw badRequest('The organiser cannot own a team.', 'ORGANISER_CANNOT_JOIN');
        if (await Team.exists({ auction: a._id, ownerId: u._id, status: { $ne: 'rejected' } })) {
          throw conflict('That person already has a team in this auction.', 'ALREADY_HAS_TEAM');
        }
        ownerId = u._id;
      } else if (await Team.exists({ auction: a._id, ownerEmail, status: { $ne: 'rejected' } })) {
        throw conflict('That email already has a team in this auction.', 'ALREADY_HAS_TEAM');
      }
    }
    return Team.create({
      auction: a._id, name: req.data.name, shortName: req.data.shortName || initialsOf(req.data.name),
      color: req.data.color || (await pickColor(a._id)), phone: req.data.phone || '', logoFileId: req.data.logoFileId || null, logoUrl: req.data.logoUrl || null,
      ownerId, ownerEmail, status: 'approved',
    });
  });
  await notifyAuction(a);
  res.status(201).json({ team: teamVisibleOut(team, a, req.userId) });
});

router.post('/:id/teams/bulk', requireAuth, validate(z.object({ teams: z.array(z.any()).min(1).max(100) })), async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (RUNNING.includes(a.status) || a.status === 'completed') throw badRequest('Teams cannot be bulk-edited once the auction has started.', 'BAD_STATUS');
  const rowSchema = z.object({
    id: z.string().trim().optional().or(z.null().transform(() => undefined)),
    name: teamFields.name,
    shortName: z.string().trim().max(4).optional(),
    color: z.string().trim().optional(),
    phone: z.string().trim().max(30).optional(),
    ownerEmail: z.union([z.email().transform((s) => s.trim().toLowerCase()), z.literal('').transform(() => undefined), z.null().transform(() => undefined)]).optional(),
  });
  const result = await runExclusive(a._id, async () => {
    const teams = await Team.find({ auction: a._id, claimOf: null });
    const byId = new Map(teams.map((t) => [String(t._id), t]));
    const byName = new Map(teams.filter((t) => t.status !== 'rejected').map((t) => [t.name.toLowerCase(), t]));
    let approved = teams.filter((t) => t.status === 'approved').length;
    const used = new Set(teams.filter((t) => t.status !== 'rejected').map((t) => t.color.toLowerCase()));
    const freeColor = () => {
      const c = TEAM_COLORS.find((x) => !used.has(x)) || TEAM_COLORS[used.size % TEAM_COLORS.length];
      used.add(c);
      return c;
    };
    const validColor = (c) => (c && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : null);
    const seen = new Set();
    let created = 0;
    let updated = 0;
    const skipped = [];
    for (const [index, raw] of req.data.teams.entries()) {
      const r = rowSchema.safeParse(raw ?? {});
      if (!r.success) {
        const i = r.error.issues[0];
        skipped.push({ index, reason: `${i.path.join('.') || 'row'}: ${i.message}` });
        continue;
      }
      const row = r.data;
      const lower = row.name.toLowerCase();
      if (seen.has(lower)) { skipped.push({ index, reason: 'Listed twice in this file' }); continue; }
      seen.add(lower);
      let team = (row.id && byId.get(row.id)) || byName.get(lower);
      if (row.id && !byId.has(row.id) && !team) { skipped.push({ index, reason: 'Unknown team ID' }); continue; }
      const clash = byName.get(lower);
      if (team && clash && clash !== team) { skipped.push({ index, reason: 'Another team already uses that name' }); continue; }
      let ownerId;
      if (row.ownerEmail) {
        const u = await User.findOne({ email: row.ownerEmail }, { _id: 1 }).lean();
        if (u && String(u._id) === String(a.organiser)) { skipped.push({ index, reason: 'The organiser cannot own a team' }); continue; }
        const other = teams.find((t) => t !== team && t.status !== 'rejected' && (t.ownerEmail === row.ownerEmail || (u && String(t.ownerId) === String(u._id))));
        if (other) { skipped.push({ index, reason: 'That email already has a team in this auction' }); continue; }
        ownerId = u ? u._id : null;
      }
      if (team) {
        if (team.name.toLowerCase() !== lower) { byName.delete(team.name.toLowerCase()); byName.set(lower, team); }
        team.name = row.name;
        if (row.shortName !== undefined) team.shortName = row.shortName || initialsOf(row.name);
        const c = validColor(row.color);
        if (c) team.color = c;
        if (row.phone !== undefined) team.phone = row.phone;
        if (row.ownerEmail !== undefined) { team.ownerEmail = row.ownerEmail; team.ownerId = ownerId; }
        await team.save();
        updated++;
      } else {
        if (approved >= a.maxTeams) { skipped.push({ index, reason: `Auction is full (max ${a.maxTeams} teams)` }); continue; }
        const c = validColor(row.color);
        if (c) used.add(c);
        team = await Team.create({
          auction: a._id, name: row.name, shortName: row.shortName || initialsOf(row.name), color: c || freeColor(),
          phone: row.phone || '', ownerEmail: row.ownerEmail || null, ownerId: ownerId || null, status: 'approved',
        });
        teams.push(team);
        byId.set(String(team._id), team);
        byName.set(lower, team);
        approved++;
        created++;
      }
    }
    return { created, updated, skipped };
  });
  const items = (await Team.find({ auction: a._id }).sort({ createdAt: 1 }).lean()).map((t) => teamVisibleOut(t, a, req.userId));
  await notifyAuction(a);
  res.json({ ...result, items });
});

router.get('/:id/bids', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const [bids, lots, teams] = await Promise.all([
    Bid.find({ auction: a._id }).sort({ at: 1, _id: 1 }).lean(),
    Lot.find({ auction: a._id }, { name: 1 }).lean(),
    Team.find({ auction: a._id }, { name: 1 }).lean(),
  ]);
  const lotName = new Map(lots.map((l) => [String(l._id), l.name]));
  const teamName = new Map(teams.map((t) => [String(t._id), t.name]));
  res.json({ items: bids.map((b) => ({ ...bidOut(b), lotName: lotName.get(String(b.lot)) || '', teamName: teamName.get(String(b.team)) || '' })) });
});

async function findTeam(a, teamId) {
  const t = /^[a-f0-9]{24}$/i.test(teamId) ? await Team.findOne({ _id: teamId, auction: a._id }) : null;
  if (!t) throw notFound('Team not found.');
  return t;
}

router.patch('/:id/teams/:teamId', requireAuth, async (req, res) => {
  const data = parse(z.object(teamFields).partial(), req.body ?? {});
  const a = await getAuctionOr404(req.params.id, req.userId);
  const team = await findTeam(a, req.params.teamId);
  const owner = String(team.ownerId) === String(req.userId);
  if (!isOrganiser(a, req.userId) && !(owner && team.status === 'pending')) throw forbidden('You cannot edit this team.');
  if (data.name && data.name !== team.name) await assertNameFree(a._id, data.name, team._id);
  for (const [k, v] of Object.entries(data)) if (v !== undefined) team[k] = v;
  await team.save();
  await notifyAuction(a);
  res.json({ team: teamVisibleOut(team, a, req.userId) });
});

router.post('/:id/teams/:teamId/approve', requireAuth, async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  if (a.status === 'completed') throw badRequest('This auction has ended.', 'BAD_STATUS');
  const team = await runExclusive(a._id, async () => {
    const t = await findTeam(a, req.params.teamId);
    if (t.status === 'approved') return t;
    if (t.claimOf) {
      const ready = await Team.findOne({ _id: t.claimOf, auction: a._id });
      if (ready && isOpenTeam(ready)) { // hand the ready-made team to this person; it already holds its place
        Object.assign(ready, { ownerId: t.ownerId, ownerEmail: t.ownerEmail, phone: t.phone, paymentProofFileId: t.paymentProofFileId });
        await ready.save();
        await t.deleteOne();
        return ready;
      }
      await assertNameFree(a._id, t.name, t._id); // that team was removed or given away meanwhile
      t.claimOf = null;
    }
    if ((await approvedCount(a._id)) >= a.maxTeams) throw conflict('This auction is full. Raise max teams first.', 'AUCTION_FULL');
    t.status = 'approved';
    await t.save();
    return t;
  });
  await notifyAuction(a);
  res.json({ team: teamVisibleOut(team, a, req.userId) });
});

router.post('/:id/teams/:teamId/reject', requireAuth, async (req, res) => {
  const a = await getOwnedAuction(req.params.id, req.userId);
  const team = await runExclusive(a._id, async () => {
    const t = await findTeam(a, req.params.teamId);
    if (t.status === 'approved' && (RUNNING.includes(a.status) || a.status === 'completed' || t.count > 0)) {
      throw badRequest('An approved team cannot be rejected after the auction has started.', 'BAD_STATUS');
    }
    t.status = 'rejected';
    await t.save();
    return t;
  });
  await notifyAuction(a);
  res.json({ team: teamVisibleOut(team, a, req.userId) });
});

router.delete('/:id/teams/:teamId', requireAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const team = await findTeam(a, req.params.teamId);
  const org = isOrganiser(a, req.userId);
  const owner = String(team.ownerId) === String(req.userId);
  if (org) {
    if (!['draft', 'upcoming'].includes(a.status)) throw badRequest('Teams cannot be removed once the auction has started.', 'BAD_STATUS');
  } else if (!(owner && team.status === 'pending')) {
    throw forbidden('You can only withdraw your own pending request.');
  }
  await team.deleteOne();
  await notifyAuction(a);
  res.json({ ok: true });
});

/* ---------------- live + results ---------------- */

router.get('/:id/live', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  res.json(await buildSnapshot(a, req.userId));
});

async function results(a, userId) {
  const [teams, lots] = await Promise.all([
    Team.find({ auction: a._id, status: 'approved' }).sort({ createdAt: 1 }).lean(),
    Lot.find({ auction: a._id, status: { $in: ['sold', 'unsold'] } }).sort({ soldPrice: -1, closedAt: 1 }).lean(),
  ]);
  return {
    auction: await auctionOutFull(a, userId),
    teams: teams.map((t) => ({
      ...teamVisibleOut(t, a, userId),
      players: lots.filter((l) => l.status === 'sold' && String(l.soldTo) === String(t._id)).map(lotOut),
    })),
    unsold: lots.filter((l) => l.status === 'unsold').map(lotOut),
  };
}

router.get('/:id/results', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  res.json(await results(a, req.userId));
});

router.get('/:id/results.csv', optionalAuth, async (req, res) => {
  const a = await getAuctionOr404(req.params.id, req.userId);
  const r = await results(a, req.userId);
  const cell = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['Team', 'Player', 'Role', 'Country', 'Overseas', 'Price (L)']];
  for (const t of r.teams) for (const p of t.players) rows.push([t.name, p.name, p.role, p.country, p.overseas ? 'Yes' : 'No', p.soldPrice]);
  for (const p of r.unsold) rows.push(['UNSOLD', p.name, p.role, p.country, p.overseas ? 'Yes' : 'No', '']);
  const filename = `${a.name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'auction'}-results.csv`;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n'));
});

export default router;
