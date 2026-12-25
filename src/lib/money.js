// All money is integer lakhs. 100 L = 1 Cr.
export const DEFAULT_INCREMENTS = [
  { upto: 100, step: 5 },
  { upto: 200, step: 10 },
  { upto: 500, step: 20 },
  { upto: null, step: 25 },
];

/** Step to add on top of `amount` (the current highest bid). */
export function stepFor(amount, increments = DEFAULT_INCREMENTS) {
  const list = increments?.length ? increments : DEFAULT_INCREMENTS;
  for (const inc of list) {
    if (inc.upto == null || amount < inc.upto) return inc.step;
  }
  return list[list.length - 1].step;
}

export function formatMoney(l) {
  return l >= 100 ? `₹${Number((l / 100).toFixed(2))} Cr` : `₹${l} L`;
}

/** Parses "200", 200, "2 Cr", "₹50 L", "Rs 1.5 crore", "75 lakh" → lakhs. Bare numbers are lakhs. */
export function parseMoney(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const s = String(v).toLowerCase().replace(/,/g, '').replace(/₹|rs\.?|inr/g, '').trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*(cr|crore|crores|l|lakh|lakhs|lac|lacs)?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (m[2] && m[2].startsWith('c')) return Math.round(n * 100);
  return Math.round(n);
}
