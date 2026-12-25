import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { File } from '../models/index.js';
import { requireAuth, verifyToken } from '../middleware/auth.js';
import { badRequest, notFound } from '../lib/errors.js';

const router = Router();
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxFileBytes, files: 1 },
  fileFilter: (_req, file, cb) => cb(ALLOWED.has(file.mimetype) ? null : badRequest('Only JPEG, PNG, WebP or GIF images are allowed.', 'BAD_FILE_TYPE'), ALLOWED.has(file.mimetype)),
});

router.post('/', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) throw badRequest('Attach an image in the "file" field.', 'NO_FILE');
  const f = await File.create({ data: req.file.buffer, contentType: req.file.mimetype, size: req.file.size, owner: req.userId });
  res.status(201).json({ fileId: String(f._id) });
});

router.get('/:id', async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) throw notFound();
  const f = await File.findById(req.params.id).lean();
  if (!f) throw notFound();
  if (f.private) {
    const h = req.headers.authorization || '';
    const userId = verifyToken(h.startsWith('Bearer ') ? h.slice(7) : req.query.t);
    const ok = userId && (String(f.owner) === userId || (f.allowed || []).some((a) => String(a) === userId));
    if (!ok) throw notFound();
    res.set('Cache-Control', 'private, max-age=3600');
  } else {
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
  res.type(f.contentType).send(Buffer.from(f.data.buffer ?? f.data));
});

export default router;
