import 'dotenv/config';

const env = process.env;
const isProd = env.NODE_ENV === 'production';

if (isProd && !env.JWT_SECRET) {
  console.error('JWT_SECRET must be set in production.');
  process.exit(1);
}

export const config = {
  isProd,
  port: Number(env.PORT) || 4000,
  mongoUri: env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ipl_auction',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
  jwtExpires: '30d',
  appUrl: (env.APP_URL || 'http://localhost:5173').replace(/\/$/, ''),
  clientOrigins: (env.CLIENT_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  staticDir: env.STATIC_DIR || '',
  // Entry fees, the organiser's payment QR and teams' payment screenshots. Set PAYMENTS_ENABLED=false to switch them off app-wide.
  paymentsEnabled: !/^(false|0|no|off)$/i.test(env.PAYMENTS_ENABLED || 'true'),
  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT) || 465,
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.SMTP_FROM || env.SMTP_USER || 'Auction Room <no-reply@example.com>',
  },
  maxFileBytes: 1024 * 1024,
};
