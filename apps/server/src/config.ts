// Central configuration, read once from the environment.
import { readFileSync } from 'node:fs';

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}`);
  return n;
}
function str(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Missing required env ${name}`);
    return def;
  }
  return v;
}

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

export const config = {
  isProd,
  isTest,
  port: num('PORT', 4000),
  host: str('HOST', '0.0.0.0'),
  databaseUrl: str('DATABASE_URL', 'postgres://nexus:nexus@localhost:5432/nexus'),
  // Public URL of the web app, used in emails and for Origin checks.
  publicUrl: str('PUBLIC_URL', 'http://localhost:5173'),
  // URL the Windows host agent uses to reach this API (defaults to PUBLIC_URL when served behind the same domain).
  publicApiUrl: process.env.PUBLIC_API_URL || undefined as string | undefined,
  allowedOrigins: str('ALLOWED_ORIGINS', 'http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean),
  // Secret for signing access tokens. Must be long and random in production.
  jwtSecret: str('JWT_SECRET', isProd ? undefined : 'dev-only-insecure-secret-change-me-0123456789'),
  accessTokenTtlSec: num('ACCESS_TOKEN_TTL_SEC', 600),
  refreshTokenTtlDays: num('REFRESH_TOKEN_TTL_DAYS', 30),
  cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProd,
  // Sites allowed to show NEXUS inside a frame (Figure OS). Comma separated origins; empty turns it off.
  // When set, the sign-in cookie is sent inside that frame (SameSite=None, Partitioned).
  embedOrigins: (process.env.FIGURE_OS_ORIGINS ?? '').split(/[\s,]+/).map(s => s.trim().replace(/\/+$/, '')).filter(Boolean),
  smtpUrl: process.env.SMTP_URL || '',
  mailFrom: str('MAIL_FROM', 'NEXUS <no-reply@localhost>'),
  uploadDir: str('UPLOAD_DIR', './uploads-data'),
  maxImageBytes: num('MAX_IMAGE_BYTES', 5 * 1024 * 1024),
  rateLimit: {
    globalPerMinute: num('RATE_LIMIT_GLOBAL_PER_MIN', 600),
    authPerMinute: num('RATE_LIMIT_AUTH_PER_MIN', isTest ? 1000 : 10),
  },
  livekit: {
    url: str('LIVEKIT_URL', 'ws://localhost:7880'),
    apiKey: str('LIVEKIT_API_KEY', 'devkey'),
    apiSecret: str('LIVEKIT_API_SECRET', 'secret-secret-secret-secret-secret-0123'),
    tokenTtlSec: num('LIVEKIT_TOKEN_TTL_SEC', 600),
  },
  queue: {
    offerTimeoutSec: num('QUEUE_OFFER_TIMEOUT_SEC', 60),
    leaseTtlSec: num('LEASE_TTL_SEC', 30),
    graceSec: num('LEASE_GRACE_SEC', 90),
    rejoinCooldownSec: num('QUEUE_REJOIN_COOLDOWN_SEC', 120),
    agentStopTimeoutSec: num('AGENT_STOP_TIMEOUT_SEC', 20),
    sweepIntervalMs: num('QUEUE_SWEEP_INTERVAL_MS', 1000),
    turnSoonPosition: num('QUEUE_TURN_SOON_POSITION', 1),
  },
  // Ed25519 private key (PKCS8 PEM) used to sign stream tickets for host agents.
  // Either inline (\n escapes allowed) or STREAM_TICKET_PRIVATE_KEY_FILE pointing at a PEM file / Docker secret.
  streamTicketPrivateKey: process.env.STREAM_TICKET_PRIVATE_KEY
    || (process.env.STREAM_TICKET_PRIVATE_KEY_FILE ? readFileSync(process.env.STREAM_TICKET_PRIVATE_KEY_FILE, 'utf8') : ''),
  streamTicketTtlSec: num('STREAM_TICKET_TTL_SEC', 60),
};

export type Config = typeof config;
