import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, email, username, password, displayName, uuid } from '../../lib/validate.js';
import { hashPassword, verifyPassword, dummyVerify } from '../../lib/password.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { badRequest, conflict, unauthorized, notFound, HttpError } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { one, many, tx } from '../../db.js';
import { signAccessToken, makeGuards, newRefreshToken } from './tokens.js';

const COOKIE = 'nexus_rt';
const REFRESH_RACE_GRACE_MS = 15_000;

export async function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const authLimit = { config: { rateLimit: { max: ctx.config.rateLimit.authPerMinute, timeWindow: '1 minute' } } };

  const cookieOpts = () => ({
    httpOnly: true, secure: ctx.config.cookieSecure, sameSite: 'strict' as const, path: '/api/auth',
    maxAge: ctx.config.refreshTokenTtlDays * 86400,
  });

  async function startSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
    const { token, hash } = newRefreshToken();
    const s = await one<{ id: string }>(ctx.db, `
      INSERT INTO sessions(user_id, refresh_hash, user_agent, ip, expires_at)
      VALUES ($1,$2,$3,$4, now() + make_interval(days => $5)) RETURNING id`,
      [userId, hash, String(req.headers['user-agent'] ?? '').slice(0, 300), req.ip, ctx.config.refreshTokenTtlDays]);
    reply.setCookie(COOKIE, token, cookieOpts());
    return { accessToken: await signAccessToken(ctx, userId, s!.id), sessionId: s!.id, expiresIn: ctx.config.accessTokenTtlSec };
  }

  async function sendEmailToken(userId: string, to: string, kind: 'verify' | 'reset') {
    const token = randomToken(32);
    const ttlMin = kind === 'verify' ? 24 * 60 : 30;
    await ctx.db.query(`UPDATE email_tokens SET used_at = now() WHERE user_id=$1 AND kind=$2 AND used_at IS NULL`, [userId, kind]);
    await ctx.db.query(`INSERT INTO email_tokens(user_id, kind, token_hash, expires_at)
      VALUES ($1,$2,$3, now() + make_interval(mins => $4))`, [userId, kind, sha256(token), ttlMin]);
    const link = `${ctx.config.publicUrl}/#/${kind === 'verify' ? 'verify-email' : 'reset-password'}?token=${token}`;
    await ctx.mailer.send(kind === 'verify'
      ? { to, subject: 'Verify your NEXUS email', text: `Welcome to NEXUS!\n\nConfirm your email address:\n${link}\n\nThis link expires in 24 hours.` }
      : { to, subject: 'Reset your NEXUS password', text: `Someone asked to reset your NEXUS password.\n\nReset it here:\n${link}\n\nThis link expires in 30 minutes. If this wasn't you, ignore this email.` });
    return token;
  }

  async function securityEvent(userId: string, event: string, req: FastifyRequest, title: string) {
    await audit(ctx.db, userId, event, req.ip, { ua: req.headers['user-agent'] });
    await ctx.services.notify?.(userId, { kind: 'security', title, body: `From ${req.ip}` });
  }

  async function consumeEmailToken(token: string, kind: 'verify' | 'reset') {
    return tx(ctx.db, async (c) => {
      const row = await one<any>(c, `SELECT id, user_id FROM email_tokens
        WHERE token_hash=$1 AND kind=$2 AND used_at IS NULL AND expires_at > now() FOR UPDATE`, [sha256(token), kind]);
      if (!row) throw badRequest('invalid_token', 'This link is invalid or has expired');
      await c.query('UPDATE email_tokens SET used_at = now() WHERE id=$1', [row.id]);
      return row.user_id as string;
    });
  }

  // ---- registration & login -------------------------------------------------
  app.post('/api/auth/register', authLimit, async (req, reply) => {
    const b = parse(z.object({ email, username, displayName: displayName.optional(), password }), req.body);
    const pwHash = await hashPassword(b.password);
    let user;
    try {
      user = await tx(ctx.db, async (c) => {
        const u = await one<any>(c, `INSERT INTO users(email, username, display_name, password_hash)
          VALUES ($1,$2,$3,$4) RETURNING id, email, username`, [b.email, b.username, b.displayName || b.username, pwHash]);
        await c.query('INSERT INTO user_settings(user_id) VALUES ($1)', [u.id]);
        await audit(c, u.id, 'account.registered', req.ip);
        return u;
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        throw conflict(String(e.constraint).includes('username') ? 'username_taken' : 'email_taken',
          String(e.constraint).includes('username') ? 'That username is taken' : 'An account with that email already exists');
      }
      throw e;
    }
    await sendEmailToken(user.id, user.email, 'verify');
    const s = await startSession(req, reply, user.id);
    reply.code(201);
    return { ...s, user: { id: user.id, username: user.username } };
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const b = parse(z.object({ login: z.string().trim().min(1).max(254), password: z.string().min(1).max(256) }), req.body);
    const user = await one<any>(ctx.db, `SELECT id, username, password_hash FROM users WHERE email=$1 OR username=$1`, [b.login]);
    if (!user) { await dummyVerify(b.password); throw unauthorized('invalid_credentials', 'Wrong email/username or password'); }
    if (!(await verifyPassword(user.password_hash, b.password))) {
      await audit(ctx.db, user.id, 'auth.login_failed', req.ip);
      throw unauthorized('invalid_credentials', 'Wrong email/username or password');
    }
    await audit(ctx.db, user.id, 'auth.login', req.ip, { ua: req.headers['user-agent'] });
    const s = await startSession(req, reply, user.id);
    return { ...s, user: { id: user.id, username: user.username } };
  });

  app.post('/api/auth/refresh', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (!token) throw unauthorized('no_refresh_token');
    const h = sha256(token);
    const result = await tx(ctx.db, async (c) => {
      const s = await one<any>(c, `SELECT id, user_id, revoked_at, expires_at > now() AS live FROM sessions WHERE refresh_hash=$1 FOR UPDATE`, [h]);
      if (s) {
        if (s.revoked_at || !s.live) throw unauthorized('session_revoked');
        const next = newRefreshToken();
        await c.query(`UPDATE sessions SET prev_refresh_hash = refresh_hash, refresh_hash=$2, rotated_at=now(), last_used_at=now(), ip=$3 WHERE id=$1`,
          [s.id, next.hash, req.ip]);
        return { userId: s.user_id, sessionId: s.id, token: next.token };
      }
      const prev = await one<any>(c, `SELECT id, user_id, rotated_at, revoked_at FROM sessions WHERE prev_refresh_hash=$1 FOR UPDATE`, [h]);
      if (!prev || prev.revoked_at) throw unauthorized('session_revoked');
      if (Date.now() - new Date(prev.rotated_at).getTime() < REFRESH_RACE_GRACE_MS) {
        // Two tabs refreshed at once; the cookie already holds the newer token. Ask the client to retry.
        throw new HttpError(409, 'refresh_race', 'Retry refresh');
      }
      // An old refresh token was replayed: treat as theft and kill the session.
      await c.query(`UPDATE sessions SET revoked_at=now(), revoke_reason='refresh_reuse' WHERE id=$1`, [prev.id]);
      await audit(c, prev.user_id, 'auth.refresh_reuse_detected', req.ip);
      return { revoked: prev.id as string, userId: prev.user_id as string };
    });
    if ('revoked' in result) {
      ctx.hub.closeSession(result.revoked!);
      await ctx.services.notify?.(result.userId, { kind: 'security', title: 'A session was signed out for your safety', body: 'An old sign-in token was reused.' });
      reply.clearCookie(COOKIE, { path: '/api/auth' });
      throw unauthorized('session_revoked');
    }
    reply.setCookie(COOKIE, result.token, cookieOpts());
    return { accessToken: await signAccessToken(ctx, result.userId, result.sessionId), sessionId: result.sessionId, expiresIn: ctx.config.accessTokenTtlSec };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) {
      const s = await one<any>(ctx.db, `UPDATE sessions SET revoked_at=now(), revoke_reason='logout'
        WHERE refresh_hash=$1 AND revoked_at IS NULL RETURNING id, user_id`, [sha256(token)]);
      if (s) { ctx.hub.closeSession(s.id); await audit(ctx.db, s.user_id, 'auth.logout', req.ip); }
    }
    reply.clearCookie(COOKIE, { path: '/api/auth' });
    return { ok: true };
  });

  // ---- email verification & password reset -------------------------------
  app.post('/api/auth/verify-email', authLimit, async (req) => {
    const b = parse(z.object({ token: z.string().min(10).max(200) }), req.body);
    const userId = await consumeEmailToken(b.token, 'verify');
    await ctx.db.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id=$1', [userId]);
    await audit(ctx.db, userId, 'account.email_verified', req.ip);
    return { ok: true };
  });

  app.post('/api/auth/resend-verification', { ...authLimit, preHandler: requireAuth }, async (req) => {
    const u = await one<any>(ctx.db, 'SELECT email, email_verified_at FROM users WHERE id=$1', [req.user!.id]);
    if (u.email_verified_at) return { ok: true, alreadyVerified: true };
    await sendEmailToken(req.user!.id, u.email, 'verify');
    return { ok: true };
  });

  app.post('/api/auth/forgot-password', authLimit, async (req) => {
    const b = parse(z.object({ email }), req.body);
    const u = await one<any>(ctx.db, 'SELECT id, email FROM users WHERE email=$1', [b.email]);
    if (u) { await sendEmailToken(u.id, u.email, 'reset'); await audit(ctx.db, u.id, 'auth.reset_requested', req.ip); }
    return { ok: true }; // same answer whether or not the account exists
  });

  app.post('/api/auth/reset-password', authLimit, async (req) => {
    const b = parse(z.object({ token: z.string().min(10).max(200), password }), req.body);
    const userId = await consumeEmailToken(b.token, 'reset');
    await ctx.db.query('UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1', [userId, await hashPassword(b.password)]);
    await ctx.db.query(`UPDATE sessions SET revoked_at=now(), revoke_reason='password_reset' WHERE user_id=$1 AND revoked_at IS NULL`, [userId]);
    ctx.hub.closeUser(userId);
    await securityEvent(userId, 'auth.password_reset', req, 'Your password was reset');
    return { ok: true };
  });

  app.post('/api/auth/change-password', { ...authLimit, preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ currentPassword: z.string().min(1).max(256), newPassword: password }), req.body);
    const u = await one<any>(ctx.db, 'SELECT password_hash FROM users WHERE id=$1', [req.user!.id]);
    if (!(await verifyPassword(u.password_hash, b.currentPassword))) throw unauthorized('invalid_credentials', 'Current password is wrong');
    await ctx.db.query('UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1', [req.user!.id, await hashPassword(b.newPassword)]);
    const others = await many<any>(ctx.db, `UPDATE sessions SET revoked_at=now(), revoke_reason='password_changed'
      WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL RETURNING id`, [req.user!.id, req.user!.sessionId]);
    others.forEach(s => ctx.hub.closeSession(s.id));
    await securityEvent(req.user!.id, 'auth.password_changed', req, 'Your password was changed');
    return { ok: true, signedOutSessions: others.length };
  });

  app.post('/api/auth/change-email', { ...authLimit, preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ password: z.string().min(1).max(256), email }), req.body);
    const u = await one<any>(ctx.db, 'SELECT password_hash FROM users WHERE id=$1', [req.user!.id]);
    if (!(await verifyPassword(u.password_hash, b.password))) throw unauthorized('invalid_credentials', 'Password is wrong');
    try {
      await ctx.db.query('UPDATE users SET email=$2, email_verified_at=NULL, updated_at=now() WHERE id=$1', [req.user!.id, b.email]);
    } catch (e: any) { if (e?.code === '23505') throw conflict('email_taken', 'An account with that email already exists'); throw e; }
    await sendEmailToken(req.user!.id, b.email, 'verify');
    await securityEvent(req.user!.id, 'account.email_changed', req, 'Your email address was changed');
    return { ok: true };
  });

  // ---- active sessions ---------------------------------------------------
  app.get('/api/auth/sessions', { preHandler: requireAuth }, async (req) => {
    const rows = await many<any>(ctx.db, `SELECT id, user_agent, host(ip) AS ip, created_at, last_used_at
      FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_used_at DESC`, [req.user!.id]);
    return { sessions: rows.map(r => ({ id: r.id, userAgent: r.user_agent, ip: r.ip, createdAt: r.created_at, lastUsedAt: r.last_used_at, current: r.id === req.user!.sessionId })) };
  });

  app.delete('/api/auth/sessions/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const s = await one(ctx.db, `UPDATE sessions SET revoked_at=now(), revoke_reason='user_revoked'
      WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id`, [id, req.user!.id]);
    if (!s) throw notFound();
    ctx.hub.closeSession(id);
    await audit(ctx.db, req.user!.id, 'auth.session_revoked', req.ip, { sessionId: id });
    return { ok: true };
  });

  app.post('/api/auth/sessions/revoke-others', { preHandler: requireAuth }, async (req) => {
    const rows = await many<any>(ctx.db, `UPDATE sessions SET revoked_at=now(), revoke_reason='user_revoked'
      WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL RETURNING id`, [req.user!.id, req.user!.sessionId]);
    rows.forEach(r => ctx.hub.closeSession(r.id));
    await audit(ctx.db, req.user!.id, 'auth.sessions_revoked_all', req.ip);
    return { ok: true, count: rows.length };
  });

  // ---- account deletion --------------------------------------------------
  app.delete('/api/account', { ...authLimit, preHandler: requireAuth }, async (req, reply) => {
    const b = parse(z.object({ password: z.string().min(1).max(256), confirm: z.literal('DELETE') }), req.body);
    const u = await one<any>(ctx.db, 'SELECT password_hash, avatar_key FROM users WHERE id=$1', [req.user!.id]);
    if (!(await verifyPassword(u.password_hash, b.password))) throw unauthorized('invalid_credentials', 'Password is wrong');
    const userId = req.user!.id;
    await ctx.services.beforeAccountDelete?.(userId);
    await tx(ctx.db, async (c) => {
      await audit(c, null, 'account.deleted', req.ip, { userId });
      await c.query('DELETE FROM users WHERE id=$1', [userId]); // cascades; messages keep sender_id NULL
    });
    if (u.avatar_key) await ctx.services.deleteUpload?.(u.avatar_key);
    ctx.hub.closeUser(userId);
    reply.clearCookie(COOKIE, { path: '/api/auth' });
    return { ok: true };
  });

  // ---- WebSocket ticket --------------------------------------------------
  app.post('/api/realtime/ticket', { preHandler: requireAuth }, async (req) => {
    const ticket = randomToken(24);
    await ctx.db.query(`DELETE FROM ws_tickets WHERE expires_at < now()`);
    await ctx.db.query(`INSERT INTO ws_tickets(ticket_hash, user_id, session_id, expires_at) VALUES ($1,$2,$3, now() + interval '30 seconds')`,
      [sha256(ticket), req.user!.id, req.user!.sessionId]);
    return { ticket, expiresIn: 30 };
  });
}
