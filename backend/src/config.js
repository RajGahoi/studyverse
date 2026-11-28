import 'node:process';
import fs from 'node:fs';

// Tiny .env loader so there is no extra dependency.
if (fs.existsSync('.env')) {
  for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const isProd = process.env.NODE_ENV === 'production';
if (isProd && (!process.env.JWT_SECRET || !process.env.REFRESH_SECRET)) {
  throw new Error('JWT_SECRET and REFRESH_SECRET must be set in production');
}

export const config = {
  port: Number(process.env.PORT || 4000),
  isProd,
  jwtSecret: process.env.JWT_SECRET || 'dev-access-secret',
  refreshSecret: process.env.REFRESH_SECRET || 'dev-refresh-secret',
  accessTtl: '365d',
  refreshTtlMs: 3650 * 24 * 3600 * 1000,
  dbPath: process.env.DATABASE_PATH || './data/studyverse.db',
  corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6'
};
