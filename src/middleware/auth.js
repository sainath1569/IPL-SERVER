import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { unauthorized } from '../lib/errors.js';

export function signToken(userId) {
  return jwt.sign({ sub: String(userId) }, config.jwtSecret, { expiresIn: config.jwtExpires });
}

/** Returns userId string or null. */
export function verifyToken(token) {
  if (!token) return null;
  try {
    const p = jwt.verify(token, config.jwtSecret);
    if (p.typ) return null; // reset tokens are not session tokens
    return p.sub || null;
  } catch {
    return null;
  }
}

function tokenFrom(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

export function optionalAuth(req, _res, next) {
  req.userId = verifyToken(tokenFrom(req));
  next();
}

export function requireAuth(req, _res, next) {
  req.userId = verifyToken(tokenFrom(req));
  if (!req.userId) return next(unauthorized());
  next();
}
