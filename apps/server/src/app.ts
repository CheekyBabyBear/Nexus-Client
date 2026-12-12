import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import type pg from 'pg';
import { config as defaultConfig, type Config } from './config.js';
import type { Ctx } from './context.js';
import { HttpError } from './lib/errors.js';
import { createMailer, type Mailer } from './lib/mailer.js';
import { Hub } from './realtime/hub.js';
import { attachWebSocket, type WsHandler } from './realtime/ws.js';
import { authRoutes } from './modules/auth/routes.js';
import { usersRoutes } from './modules/users/routes.js';
import { uploadsRoutes, uploadsService } from './modules/uploads.js';
import { modules } from './modules/index.js';

export interface BuildOpts { db: pg.Pool; config?: Config; mailer?: Mailer; logger?: boolean }

export async function buildApp(opts: BuildOpts) {
  const config = opts.config ?? defaultConfig;
  const app: FastifyInstance = Fastify({
    logger: opts.logger ?? (!config.isTest && { level: 'info' }),
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });
  const ctx: Ctx = { db: opts.db, config, mailer: opts.mailer ?? createMailer(), hub: new Hub(), services: {} };
  const wsHandlers = new Map<string, WsHandler>();
  ctx.services.ws = wsHandlers;
  ctx.services.uploads = uploadsService(ctx);
  const timers: Array<() => void> = [];
  ctx.services.onStop = (fn: () => void) => timers.push(fn);

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cors, { origin: config.allowedOrigins, credentials: true });
  await app.register(cookie);
  // With Figure OS embedding on, the sign-in cookie is SameSite=None, so sign-in actions only accept
  // requests that come from NEXUS's own page (the browser always sends Origin on cross-site POSTs).
  if (config.embedOrigins.length > 0) {
    const own = new Set([...config.allowedOrigins, new URL(config.publicUrl).origin]);
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
      if (!req.url.startsWith('/api/auth')) return;
      const origin = req.headers.origin;
      if (origin && !own.has(origin)) return reply.code(403).send({ error: 'forbidden', message: 'Request from another site' });
    });
  }
  await app.register(multipart, { limits: { fileSize: config.maxImageBytes, files: 1, fields: 5 } });
  // Per-route limits are set where routes are declared. Tests opt out via RATE_LIMIT_DISABLED (except the auth suite).
  await app.register(rateLimit, { max: config.rateLimit.globalPerMinute, timeWindow: '1 minute', allowList: () => process.env.RATE_LIMIT_DISABLED === 'true' });

  // Accept an empty body with a JSON content type (common for action endpoints like /accept).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const s = String(body ?? '').trim();
    if (!s) return done(null, {});
    try { done(null, JSON.parse(s)); } catch (e) { (e as any).statusCode = 400; done(e as Error, undefined); }
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err.statusCode === 429) return reply.code(429).send({ error: 'rate_limited', message: 'Too many requests, slow down' });
    if (err.validation || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err instanceof SyntaxError) {
      return reply.code(400).send({ error: 'bad_request', message: 'Malformed request' });
    }
    if (err.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'file_too_large', message: 'File is too large' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong' });
  });

  app.get('/api/health', async () => {
    await ctx.db.query('SELECT 1');
    return { ok: true };
  });

  await authRoutes(app, ctx);
  await usersRoutes(app, ctx);
  await uploadsRoutes(app, ctx);
  for (const m of modules) await m(app, ctx);

  let wsClose: (() => void) | null = null;
  let pgDetach: (() => void) | null = null;
  return {
    app, ctx,
    async listen(port = config.port, host = config.host) {
      await app.listen({ port, host });
      const ws = attachWebSocket(app.server, ctx, wsHandlers);
      wsClose = ws.close;
      if (process.env.REALTIME_PG_FANOUT === 'true') pgDetach = await ctx.hub.attachPg(ctx.db);
      await ctx.services.onListen?.(app.server);
      const addr = app.server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async close() {
      timers.forEach(t => t());
      ctx.hub.closeAll();
      wsClose?.();
      pgDetach?.();
      await app.close();
    },
  };
}
