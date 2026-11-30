import { SignJWT, jwtVerify } from 'jose';
import type { Ctx, AuthUser } from '../../context.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { unauthorized, forbidden } from '../../lib/errors.js';
import { one } from '../../db.js';
import type { FastifyRequest } from 'fastify';

const enc = new TextEncoder();

export async function signAccessToken(ctx: Ctx, userId: string, sessionId: string) {
  return new SignJWT({ sid: sessionId, typ: 'access' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setIssuer('nexus')
    .setAudience('nexus-api')
    .setExpirationTime(`${ctx.config.accessTokenTtlSec}s`)
    .sign(enc.encode(ctx.config.jwtSecret));
}

/** Verify an access token AND that its session is still live. */
export async function authenticate(ctx: Ctx, token: string): Promise<AuthUser> {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, enc.encode(ctx.config.jwtSecret), {
      issuer: 'nexus', audience: 'nexus-api', algorithms: ['HS256'],
    }));
  } catch (e: any) {
    throw unauthorized(e?.code === 'ERR_JWT_EXPIRED' ? 'token_expired' : 'invalid_token', 'Session expired, please sign in again');
  }
  if (payload.typ !== 'access' || typeof payload.sub !== 'string' || typeof payload.sid !== 'string') throw unauthorized('invalid_token');
  const row = await one<any>(ctx.db, `
    SELECT u.id, u.username, u.email_verified_at, u.is_admin
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [payload.sid, payload.sub]);
  if (!row) throw unauthorized('session_revoked', 'This session was signed out');
  return { id: row.id, sessionId: payload.sid as string, username: row.username, emailVerified: !!row.email_verified_at, isAdmin: row.is_admin };
}

export function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice(7).trim() || null;
}

export function makeGuards(ctx: Ctx) {
  const requireAuth = async (req: FastifyRequest) => {
    const t = bearer(req);
    if (!t) throw unauthorized();
    req.user = await authenticate(ctx, t);
  };
  const requireVerified = async (req: FastifyRequest) => {
    await requireAuth(req);
    if (ctx.config.requireEmailVerification && !req.user!.emailVerified) {
      throw forbidden('email_not_verified', 'Verify your email address first');
    }
  };
  return { requireAuth, requireVerified };
}

export function newRefreshToken() {
  const token = randomToken(32);
  return { token, hash: sha256(token) };
}
