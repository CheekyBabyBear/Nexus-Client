import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { one, many, tx } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';

const appId = z.string().regex(/^[0-9]{1,20}$/);
const MAX_GAMES = 3000;

/** Steam artwork from Valve's public CDN (Steam games only; shortcuts have none we can serve). */
export function artwork(kind: string, id: string) {
  if (kind !== 'steam') return null;
  const base = `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}`;
  return { portrait: `${base}/library_600x900.jpg`, header: `${base}/header.jpg`, hero: `${base}/library_hero.jpg` };
}

/**
 * Steam Gaming Mode: the library comes from the PC's own Steam install, and only the current lease
 * holder can launch a game from it, only in Steam mode. Whole PC Mode shares the same lease/lock.
 */
export async function steamRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);

  async function hostAccess(hostId: string, userId: string) {
    const host = await one<any>(ctx.db, 'SELECT * FROM hosts WHERE id=$1', [hostId]);
    if (!host) throw notFound();
    if (host.owner_id === userId) return host;
    // Same rule as the queue: a grant, or the PC's Friends Only / Public level.
    if (!(await ctx.services.queue.access(ctx.db, host, userId))) throw notFound(); // hide hosts you can't use
    return host;
  }
  async function holderLease(hostId: string, userId: string, leaseId: string) {
    const lease = await one<any>(ctx.db, `SELECT * FROM host_leases WHERE id=$1 AND host_id=$2`, [leaseId, hostId]);
    if (!lease || lease.user_id !== userId) throw forbidden('not_lease_holder', 'You do not hold this session');
    if (lease.state !== 'active') throw conflict('session_not_active', 'Your session is not active');
    return lease;
  }
  const send = (hostId: string, cmd: any) => {
    if (!ctx.services.agentBus.send(hostId, cmd)) throw conflict('agent_offline', 'The PC is offline');
  };

  app.get('/api/hosts/:id/games', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const q = parse(z.object({ q: z.string().max(80).optional() }), req.query);
    const host = await hostAccess(id, req.user!.id);
    const rows = await many<any>(ctx.db, `SELECT * FROM steam_games WHERE host_id=$1 AND ($2::text IS NULL OR lower(name) LIKE '%' || lower($2) || '%')
      ORDER BY lower(name) LIMIT ${MAX_GAMES}`, [id, q.q?.replace(/[%_\\]/g, '') || null]);
    return {
      games: rows.map(r => ({ appId: r.app_id, kind: r.kind, name: r.name, sizeBytes: r.size_bytes ? Number(r.size_bytes) : null, lastUpdated: r.last_updated, artwork: artwork(r.kind, r.app_id) })),
      syncedAt: host.library_synced_at, currentGame: host.current_game ?? null, steamEnabled: host.steam_enabled,
    };
  });

  app.post('/api/hosts/:id/games/refresh', { preHandler: requireAuth, config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    send(id, { type: 'steam.refresh' });
    return { ok: true };
  });

  app.post('/api/hosts/:id/games/:appId/launch', { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const p = parse(z.object({ id: uuid, appId }), req.params);
    const b = parse(z.object({ leaseId: uuid }), req.body);
    const lease = await holderLease(p.id, req.user!.id, b.leaseId);
    if (lease.mode !== 'steam') throw badRequest('wrong_mode', 'Switch to Steam Gaming Mode to launch games');
    const game = await one<any>(ctx.db, 'SELECT * FROM steam_games WHERE host_id=$1 AND app_id=$2', [p.id, p.appId]);
    if (!game) throw notFound('game_not_found', 'That game is not installed on this PC');
    send(p.id, { type: 'steam.launch', leaseId: lease.id, appId: game.app_id });
    return { ok: true, game: { appId: game.app_id, name: game.name } };
  });

  // Custom games, added by the PC's owner from the apps the PC reported (by key, never by path).
  app.post('/api/hosts/:id/custom-games', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ key: z.string().regex(/^[0-9a-f]{16}$/), name: z.string().trim().min(1).max(80) }).strict(), req.body);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    send(id, { type: 'games.add', key: b.key, name: b.name.replace(/[\u0000-\u001f]/g, '') });
    return { ok: true };
  });

  app.delete('/api/hosts/:id/custom-games/:appId', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const p = parse(z.object({ id: uuid, appId }), req.params);
    await ctx.services.hostOwnerCheck(p.id, req.user!.id);
    const game = await one<any>(ctx.db, `SELECT app_id FROM steam_games WHERE host_id=$1 AND app_id=$2 AND kind='custom'`, [p.id, p.appId]);
    if (!game) throw notFound('game_not_found', 'That custom game is not on this PC');
    send(p.id, { type: 'games.remove', appId: game.app_id });
    return { ok: true };
  });

  app.post('/api/hosts/:id/steam/bigpicture', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ leaseId: uuid }), req.body);
    const lease = await holderLease(id, req.user!.id, b.leaseId);
    if (lease.mode !== 'steam') throw badRequest('wrong_mode', 'Not in Steam Gaming Mode');
    send(id, { type: 'steam.bigpicture', leaseId: lease.id });
    return { ok: true };
  });

  // Switch between Steam Gaming Mode and Whole PC Mode without giving up the turn (same lease, same lock).
  app.post('/api/hosts/:id/session/mode', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ leaseId: uuid, mode: z.enum(['steam', 'desktop']) }), req.body);
    const host = await hostAccess(id, req.user!.id);
    const lease = await holderLease(id, req.user!.id, b.leaseId);
    if (b.mode === 'steam' && !host.steam_enabled) throw badRequest('mode_disabled', 'Steam Gaming Mode is disabled on this host');
    if (b.mode === 'desktop' && !host.desktop_enabled) throw badRequest('mode_disabled', 'Whole PC Mode is disabled on this host');
    if (lease.mode === b.mode) return { mode: b.mode };
    const r = await ctx.db.query(`UPDATE host_leases SET mode=$2 WHERE id=$1 AND state='active' RETURNING id`, [lease.id, b.mode]);
    if (!r.rowCount) throw conflict('session_not_active', 'Your session is not active');
    send(id, { type: 'session.mode', leaseId: lease.id, mode: b.mode });
    ctx.hub.toTopic(`host:${id}`, { type: 'queue.changed', hostId: id });
    return { mode: b.mode };
  });

  // ---- agent messages ------------------------------------------------------------------
  const gameSchema = z.object({ appId, kind: z.enum(['steam', 'shortcut', 'custom']), name: z.string().min(1).max(200), sizeBytes: z.number().int().nonnegative().max(2 ** 50).optional(), lastUpdated: z.number().int().nonnegative().optional() });

  ctx.services.agentHandlers.set('steam.library', async (c: { hostId: string }, msg: any) => {
    const raw: unknown[] = Array.isArray(msg.games) ? msg.games.slice(0, MAX_GAMES) : [];
    const games = raw.map(g => gameSchema.safeParse(g)).filter(r => r.success).map(r => r.data!);
    await tx(ctx.db, async (cl) => {
      await cl.query('DELETE FROM steam_games WHERE host_id=$1', [c.hostId]);
      if (games.length) {
        await cl.query(`INSERT INTO steam_games(host_id, app_id, kind, name, size_bytes, last_updated)
          SELECT $1, x.app_id, x.kind, x.name, x.size_bytes, CASE WHEN x.lu > 0 THEN to_timestamp(x.lu) END
          FROM unnest($2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[]) AS x(app_id, kind, name, size_bytes, lu)
          ON CONFLICT DO NOTHING`,
        [c.hostId, games.map(g => g.appId), games.map(g => g.kind), games.map(g => g.name.replace(/[\u0000-\u001f]/g, '')), games.map(g => g.sizeBytes ?? null), games.map(g => g.lastUpdated ?? 0)]);
      }
      await cl.query('UPDATE hosts SET library_synced_at=now() WHERE id=$1', [c.hostId]);
    });
    ctx.hub.toTopic(`host:${c.hostId}`, { type: 'host.library', hostId: c.hostId, count: games.length });
  });

  ctx.services.agentHandlers.set('steam.game', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ leaseId: z.string().max(40).optional(), appId: z.string().regex(/^[0-9]{1,20}$/), name: z.string().max(200).default('') }), msg);
    const playing = b.appId !== '0';
    let name = b.name;
    if (playing && !name) name = (await one<any>(ctx.db, 'SELECT name FROM steam_games WHERE host_id=$1 AND app_id=$2', [c.hostId, b.appId]))?.name ?? 'a game';
    await ctx.db.query('UPDATE hosts SET current_game=$2 WHERE id=$1', [c.hostId, playing ? JSON.stringify({ appId: b.appId, name, since: new Date().toISOString() }) : null]);
    // Only the current lease holder's presence shows the game (their own sharing settings still apply).
    const lease = await one<any>(ctx.db, `SELECT user_id FROM host_leases WHERE host_id=$1 AND state IN ('active','grace')`, [c.hostId]);
    if (lease?.user_id) await ctx.services.setGame?.(lease.user_id, playing ? name : null);
    ctx.hub.toTopic(`host:${c.hostId}`, { type: 'host.game', hostId: c.hostId, game: playing ? { appId: b.appId, name } : null });
  });

  ctx.services.agentHandlers.set('steam.result', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ leaseId: z.string().max(40), command: z.string().max(40), ok: z.boolean(), error: z.string().max(300).optional(), name: z.string().max(200).optional(), mode: z.string().max(10).optional() }), msg);
    const lease = await one<any>(ctx.db, `SELECT user_id FROM host_leases WHERE id::text=$1 AND host_id=$2`, [b.leaseId, c.hostId]);
    if (lease?.user_id) ctx.hub.toUsers([lease.user_id], { type: 'steam.result', hostId: c.hostId, command: b.command, ok: b.ok, error: b.error, name: b.name, mode: b.mode });
  });

  ctx.services.agentHandlers.set('games.result', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ command: z.enum(['games.add', 'games.remove']), ok: z.boolean(), error: z.string().max(300).optional(), name: z.string().max(200).optional() }), msg);
    const host = await one<any>(ctx.db, 'SELECT owner_id FROM hosts WHERE id=$1', [c.hostId]);
    if (host) ctx.hub.toUsers([host.owner_id], { type: 'games.result', hostId: c.hostId, command: b.command, ok: b.ok, error: b.error, name: b.name });
  });
}
