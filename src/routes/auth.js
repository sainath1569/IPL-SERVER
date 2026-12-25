import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config.js';
import { User, Team } from '../models/index.js';
import { requireAuth, signToken } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { badRequest, conflict, notFound, unauthorized } from '../lib/errors.js';
import { userOut } from '../lib/serialize.js';
import { sendMail } from '../lib/mailer.js';
import { resetPasswordEmail } from '../lib/emailTemplates.js';

const router = Router();
const email = z.email('Enter a valid email').transform((s) => s.trim().toLowerCase());
const password = z.string().min(6, 'Password must be at least 6 characters').max(200);

async function linkTeams(user) {
  await Team.updateMany({ ownerEmail: user.email, ownerId: null }, { $set: { ownerId: user._id } });
}

router.post('/signup', validate(z.object({ name: z.string().trim().min(1, 'Name is required').max(80), email, password })), async (req, res) => {
  const { name, email: em, password: pw } = req.data;
  if (await User.exists({ email: em })) throw conflict('An account with this email already exists.', 'EMAIL_TAKEN');
  const user = await User.create({ name, email: em, passwordHash: await bcrypt.hash(pw, 10) });
  await linkTeams(user);
  res.status(201).json({ token: signToken(user._id), user: userOut(user) });
});

router.post('/signin', validate(z.object({ email, password: z.string().min(1) })), async (req, res) => {
  const user = await User.findOne({ email: req.data.email });
  if (!user || !(await bcrypt.compare(req.data.password, user.passwordHash))) {
    throw unauthorized('Email or password is incorrect.');
  }
  await linkTeams(user);
  res.json({ token: signToken(user._id), user: userOut(user) });
});

router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) throw unauthorized();
  res.json({ user: userOut(user) });
});

router.patch('/me', requireAuth, validate(z.object({
  name: z.string().trim().min(1).max(80).optional(),
  password: password.optional(),
  currentPassword: z.string().optional(),
})), async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) throw notFound();
  const { name, password: pw, currentPassword } = req.data;
  if (name) user.name = name;
  if (pw) {
    if (!currentPassword || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      throw badRequest('Current password is incorrect.', 'WRONG_PASSWORD');
    }
    user.passwordHash = await bcrypt.hash(pw, 10);
  }
  await user.save();
  res.json({ user: userOut(user) });
});

// Reset tokens carry the tail of the current hash, so a token stops working once the password changes.
const resetMark = (user) => user.passwordHash.slice(-12);

router.post('/forgot', validate(z.object({ email })), async (req, res) => {
  const user = await User.findOne({ email: req.data.email });
  if (user) {
    const token = jwt.sign({ sub: String(user._id), typ: 'reset', h: resetMark(user) }, config.jwtSecret, { expiresIn: '30m' });
    const link = `${config.appUrl}/reset-password?token=${encodeURIComponent(token)}`;
    sendMail({ to: user.email, ...resetPasswordEmail({ name: user.name, link }) }).catch((e) => console.error('[mail] failed:', e.message));
  }
  res.json({ ok: true });
});

router.post('/reset', validate(z.object({ token: z.string().min(10), password })), async (req, res) => {
  let payload;
  try {
    payload = jwt.verify(req.data.token, config.jwtSecret);
  } catch {
    throw badRequest('This reset link is invalid or has expired.', 'INVALID_TOKEN');
  }
  const user = payload.typ === 'reset' ? await User.findById(payload.sub) : null;
  if (!user || resetMark(user) !== payload.h) throw badRequest('This reset link is invalid or has expired.', 'INVALID_TOKEN');
  user.passwordHash = await bcrypt.hash(req.data.password, 10);
  await user.save();
  res.json({ ok: true });
});

export default router;
