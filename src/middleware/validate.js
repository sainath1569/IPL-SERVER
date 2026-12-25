import { z } from 'zod';
import { badRequest } from '../lib/errors.js';

export function parse(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) {
    const first = r.error.issues[0];
    const where = first?.path?.length ? `${first.path.join('.')}: ` : '';
    throw badRequest(`${where}${first?.message || 'Invalid input'}`, 'VALIDATION', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

/** validate(schema) → req.body parsed into req.data. validate(schema, 'query') → req.q */
export const validate = (schema, where = 'body') => (req, _res, next) => {
  try {
    if (where === 'query') req.q = parse(schema, req.query);
    else req.data = parse(schema, req.body ?? {});
    next();
  } catch (e) { next(e); }
};

export const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
