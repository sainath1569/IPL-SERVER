import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import helmet from 'helmet';
import compression from 'compression';
import cors from 'cors';
import mongoose from 'mongoose';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import authRoutes from './routes/auth.js';
import fileRoutes from './routes/files.js';
import playerRoutes from './routes/players.js';
import auctionRoutes from './routes/auctions.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { KEEP_AWAKE_HEADER, touch } from './lib/activity.js';

/** CORS origin setting shared by Express and Socket.IO. */
export function corsOrigin() {
  if (config.clientOrigins.length) return config.clientOrigins;
  return config.isProd ? false : true; // prod with no list = same origin only; dev = allow all
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(helmet({
    contentSecurityPolicy: false, // the SPA loads player photos from many hosts
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(compression());
  app.use(cors({ origin: corsOrigin(), credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => { if (!req.get(KEEP_AWAKE_HEADER)) touch(); next(); });

  app.get('/api/health', (_req, res) => {
    const m = process.memoryUsage();
    const mb = (n) => Math.round(n / 1048576);
    res.json({ ok: true, db: mongoose.connection.readyState === 1 ? 'up' : 'down', uptime: Math.round(process.uptime()), memoryMb: { rss: mb(m.rss), heapUsed: mb(m.heapUsed), heapTotal: mb(m.heapTotal) } });
  });

  // Public feature switches the web app reads on start.
  app.get('/api/config', (_req, res) => res.json({ payments: config.paymentsEnabled }));

  app.use('/api/auth', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // Only the credential endpoints are limited. GET/PATCH /me run on every page load and must never 429,
    // or the app would treat the error as a bad session and sign the user out.
    skip: (req) => process.env.NODE_ENV === 'test' || req.path === '/me',
    handler: (_req, res) => res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Try again in a few minutes.' } }),
  }), authRoutes);
  app.use('/api/files', fileRoutes);
  app.use('/api/players', playerRoutes);
  app.use('/api/auctions', auctionRoutes);
  app.use('/api', notFoundHandler);

  // Optional: serve the built web app from the same process (one deploy, one origin).
  if (config.staticDir) {
    const dir = path.resolve(config.staticDir);
    const index = path.join(dir, 'index.html');
    if (fs.existsSync(index)) {
      app.use(express.static(dir, {
        index: false,
        setHeaders: (res, file) => {
          if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        },
      }));
      app.use((req, res, next) => {
        if (req.method !== 'GET' || req.path.startsWith('/socket.io')) return next();
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(index);
      });
    } else {
      console.warn(`[static] STATIC_DIR set but ${index} not found; not serving the web app.`);
    }
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
