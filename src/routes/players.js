import { Router } from 'express';
import { z } from 'zod';
import { Player, PLAYER_ROLES } from '../models/index.js';
import { requireAuth } from '../middleware/auth.js';
import { validate, parse } from '../middleware/validate.js';
import { notFound } from '../lib/errors.js';
import { playerOut } from '../lib/serialize.js';
import { copyPhoto, copyPhotos } from '../lib/photos.js';

const router = Router();
router.use(requireAuth);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const playerFields = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  country: z.string().trim().max(60).optional(),
  role: z.enum(PLAYER_ROLES).optional(),
  overseas: z.boolean().optional(),
  capped: z.boolean().optional(),
  age: z.number().int().min(10).max(70).nullable().optional(),
  basePrice: z.number().int().min(0).max(100000).optional(),
  imageUrl: z.union([z.url().max(1000), z.string().regex(/^\/api\/files\/[a-f0-9]{24}$/i), z.literal(''), z.null()]).optional().transform((v) => (v === '' ? null : v)),
  previousTeams: z.array(z.string().trim().max(60)).max(30).optional(),
});
export const playerInput = playerFields;

/** Fills defaults for a new player. */
export function withDefaults(p) {
  const country = p.country || 'India';
  return {
    name: p.name, country, role: p.role || 'Batter',
    overseas: p.overseas ?? country.toLowerCase() !== 'india',
    capped: p.capped ?? false, age: p.age ?? null, basePrice: p.basePrice ?? 20,
    imageUrl: p.imageUrl ?? null, previousTeams: p.previousTeams || [],
  };
}

function scopeFilter(scope, userId) {
  if (scope === 'library') return { owner: null };
  if (scope === 'mine') return { owner: userId };
  return { $or: [{ owner: null }, { owner: userId }] };
}

router.get('/', validate(z.object({
  scope: z.enum(['all', 'mine', 'library']).optional().default('all'),
  q: z.string().trim().max(100).optional(),
  role: z.enum(PLAYER_ROLES).optional().or(z.literal('').transform(() => undefined)),
  country: z.string().trim().max(60).optional(),
  overseas: z.enum(['true', 'false']).optional().or(z.literal('').transform(() => undefined)),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(50),
}), 'query'), async (req, res) => {
  const { scope, q, role, country, overseas, page, limit } = req.q;
  const filter = { $and: [scopeFilter(scope, req.userId)] };
  if (q) filter.$and.push({ name: { $regex: esc(q), $options: 'i' } });
  if (role) filter.$and.push({ role });
  if (country) filter.$and.push({ country: { $regex: `^${esc(country)}$`, $options: 'i' } });
  if (overseas) filter.$and.push({ overseas: overseas === 'true' });
  const [items, total] = await Promise.all([
    Player.find(filter).sort({ name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Player.countDocuments(filter),
  ]);
  res.json({ items: items.map(playerOut), total, page, limit });
});

router.get('/countries', async (req, res) => {
  const items = await Player.distinct('country', scopeFilter('all', req.userId));
  res.json({ items: items.filter(Boolean).sort((a, b) => a.localeCompare(b)) });
});

router.post('/', validate(playerInput), async (req, res) => {
  if (req.data.imageUrl) req.data.imageUrl = (await copyPhoto(req.data.imageUrl, req.userId)).imageUrl ?? req.data.imageUrl;
  const player = await Player.create({ ...withDefaults(req.data), owner: req.userId });
  res.status(201).json({ player: playerOut(player) });
});

// Upsert for Excel round-trips (see CONTRACT.md).
router.post('/bulk', validate(z.object({ players: z.array(z.any()).min(1).max(2000), copyLibrary: z.boolean().optional() })), async (req, res) => {
  const { players, copyLibrary } = req.data;
  const photoFailed = await copyPhotos(players, req.userId);
  const mine = await Player.find({ owner: req.userId }).lean();
  const mineById = new Map(mine.map((p) => [String(p._id), p]));
  const key = (name, country) => `${name.trim().toLowerCase()}|${(country || 'India').trim().toLowerCase()}`;
  const mineByKey = new Map(mine.map((p) => [key(p.name, p.country), p]));
  const rowIds = players.map((r) => (r && typeof r.id === 'string' && /^[a-f0-9]{24}$/i.test(r.id.trim()) ? r.id.trim() : null));
  const foreign = new Set((await Player.find({ _id: { $in: rowIds.filter((id) => id && !mineById.has(id)) } }, { _id: 1 }).lean()).map((p) => String(p._id)));

  const ids = new Array(players.length).fill(null);
  const skipped = [];
  const creates = [];
  const updates = [];
  const seenKeys = new Set();
  const changes = (data) => {
    const set = {};
    for (const [f, v] of Object.entries(data)) if (v !== undefined) set[f] = v;
    if (data.country !== undefined && data.overseas === undefined) set.overseas = (data.country || 'India').toLowerCase() !== 'india';
    return set;
  };

  players.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return skipped.push({ index, reason: 'Empty row' });
    const { id: _id, ...fields } = raw;
    const r = playerFields.safeParse(fields);
    if (!r.success) {
      const i = r.error.issues[0];
      return skipped.push({ index, reason: `${i.path.join('.') || 'row'}: ${i.message}` });
    }
    const data = r.data;
    const rowId = rowIds[index];
    const k = key(data.name, data.country);
    if (seenKeys.has(k)) return skipped.push({ index, reason: 'Listed twice in this file' });
    seenKeys.add(k);
    if (rowId && mineById.has(rowId)) return updates.push({ index, id: rowId, set: changes(data) });
    if (rowId && !copyLibrary) {
      return skipped.push({ index, reason: foreign.has(rowId) ? 'Library player: not yours to edit' : 'Unknown player ID' });
    }
    const existing = mineByKey.get(k);
    if (existing) return updates.push({ index, id: String(existing._id), set: changes(data) });
    creates.push({ index, doc: { ...withDefaults(data), owner: req.userId } });
  });

  if (updates.length) {
    await Player.bulkWrite(updates.map((u) => ({ updateOne: { filter: { _id: u.id, owner: req.userId }, update: { $set: u.set } } })));
    updates.forEach((u) => { ids[u.index] = u.id; });
  }
  if (creates.length) {
    const created = await Player.insertMany(creates.map((c) => c.doc));
    created.forEach((p, i) => { ids[creates[i].index] = String(p._id); });
  }
  res.status(201).json({ created: creates.length, updated: updates.length, skipped, ids, photoFailed });
});

router.patch('/:id', async (req, res) => {
  const data = parse(playerFields.partial(), req.body ?? {});
  if (data.imageUrl) data.imageUrl = (await copyPhoto(data.imageUrl, req.userId)).imageUrl ?? data.imageUrl;
  const player = await Player.findOne({ _id: req.params.id, owner: req.userId });
  if (!player) throw notFound('Player not found (you can only edit your own players).');
  for (const [k, v] of Object.entries(data)) if (v !== undefined) player[k] = v;
  if (data.country !== undefined && data.overseas === undefined) player.overseas = (player.country || 'India').toLowerCase() !== 'india';
  await player.save();
  res.json({ player: playerOut(player) });
});

router.delete('/:id', async (req, res) => {
  const r = await Player.deleteOne({ _id: req.params.id, owner: req.userId });
  if (!r.deletedCount) throw notFound('Player not found (you can only delete your own players).');
  res.json({ ok: true });
});

export default router;
