import dns from 'node:dns/promises';
import net from 'node:net';
import { File } from '../models/index.js';

// Image links from a sheet or the player form are copied into the database once,
// so a photo never breaks later when the other site removes or blocks it.
const MAX_BYTES = 2.5 * 1024 * 1024;
const TYPES = /^image\/(jpeg|png|webp|gif|avif)$/;

function isPrivate(ip) {
  if (net.isIPv6(ip)) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip) || ip.startsWith('::ffff:') && isPrivate(ip.slice(7));
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

async function safeUrl(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (process.env.ALLOW_PRIVATE_PHOTO_URLS === '1') return url;
  const { address } = await dns.lookup(url.hostname).catch(() => ({}));
  return address && !isPrivate(address) ? url : null;
}

/** External link → '/api/files/<id>'. Returns { imageUrl } or { error } (the caller keeps the link then). */
export async function copyPhoto(link, owner) {
  if (!link || !/^https?:\/\//i.test(link)) return { imageUrl: link ?? null };
  try {
    let url = await safeUrl(link);
    let res;
    for (let hop = 0; hop < 4; hop++) {
      if (!url) return { error: 'The link is not a public web address' };
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0 (auction photo copy)', Accept: 'image/*' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = await safeUrl(new URL(res.headers.get('location'), url).href); continue; }
      break;
    }
    if (!res.ok) return { error: `The photo link answered ${res.status}` };
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!TYPES.test(type)) return { error: 'The link is not a JPEG, PNG, WebP or GIF image' };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) return { error: 'The photo is bigger than 2.5 MB' };
    if (buf.length < 200) return { error: 'The photo is empty' };
    const f = await File.create({ data: buf, contentType: type, size: buf.length, owner });
    return { imageUrl: `/api/files/${f._id}` };
  } catch (e) {
    return { error: e.name === 'TimeoutError' ? 'The photo link took too long' : 'The photo could not be downloaded' };
  }
}

/** Copies the photos of many rows, a few at a time, once per distinct link. Mutates rows[i].imageUrl. */
export async function copyPhotos(rows, owner) {
  const cache = new Map();
  const failed = [];
  let i = 0;
  const work = async () => {
    while (i < rows.length) {
      const idx = i++;
      const link = rows[idx]?.imageUrl;
      if (!link || !/^https?:\/\//i.test(link)) continue;
      if (!cache.has(link)) cache.set(link, copyPhoto(link, owner));
      const r = await cache.get(link);
      if (r.imageUrl) rows[idx].imageUrl = r.imageUrl;
      else failed.push({ index: idx, reason: r.error });
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return failed;
}
