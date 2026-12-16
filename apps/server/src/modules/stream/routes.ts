import type { FastifyInstance } from 'fastify';
import { randomUUID, sign as edSign } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { conflict, forbidden, notFound, tooMany } from '../../lib/errors.js';
import { one } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';

export const PRESETS = ['eco', 'balanced', 'quality'] as const;

/** Signs a v1 stream ticket: "v1.<b64url(claims)>.<b64url(ed25519(\"v1.<claims>\"))>". */
export function signTicket(ctx: Ctx, claims: Record<string, unknown>) {
  const payload = 'v1.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = edSign(null, Buffer.from(payload), ctx.services.streamKeys.privateKey).toString('base64url');
  return `${payload}.${sig}`;
}

/**
 * Stream tickets: the only credential a browser can use to reach a Windows host's gateway. Issued
 * only to the user holding the host's live lease, bound to that lease, single use, ~60 s.
 */
export async function streamRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);

  app.post('/api/hosts/:id/stream/ticket', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ leaseId: uuid, preset: z.enum(PRESETS).default('balanced') }), req.body);
    const userId = req.user!.id;
    // Asking for a ticket means the player is here: this also renews the lease (and ends a grace period).
    await ctx.services.queue.heartbeat(id, userId, b.leaseId);
    const lease = await one<any>(ctx.db, `SELECT l.*, h.agent_info, h.agent_connected FROM host_leases l JOIN hosts h ON h.id=l.host_id
      WHERE l.id=$1 AND l.host_id=$2`, [b.leaseId, id]);
    if (!lease || lease.user_id !== userId) throw forbidden('not_lease_holder', 'You do not hold this session');
    if (!['active', 'grace'].includes(lease.state)) throw conflict('session_not_ready', 'The PC is still getting ready. Try again in a moment.');
    const gatewayUrl: string | undefined = lease.agent_info?.gatewayUrl;
    if (!lease.agent_connected || !gatewayUrl) throw conflict('gateway_unavailable', 'This PC has no stream gateway online. Ask the owner to check the NEXUS host agent.');
    const recent = await one<any>(ctx.db, `SELECT count(*)::int n FROM stream_tickets WHERE lease_id=$1 AND issued_at > now() - interval '1 minute'`, [lease.id]);
    if (recent.n >= 10) throw tooMany('ticket_rate_limited', 'Too many stream links requested. Wait a moment.');

    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.min(ctx.config.streamTicketTtlSec, 300);
    const jti = randomUUID();
    const p = lease.permissions ?? {};
    const claims = {
      v: 1, host: id, lease: lease.id, user: userId, mode: lease.mode, preset: b.preset,
      perms: { view: true, input: p.input !== false, controller: p.controller !== false },
      iat: now, exp: now + ttl, jti,
    };
    await ctx.db.query(`INSERT INTO stream_tickets(jti, host_id, lease_id, user_id, preset, ip, expires_at) VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7))`,
      [jti, id, lease.id, userId, b.preset, req.ip, claims.exp]);
    const ticket = signTicket(ctx, claims);
    return { gatewayUrl, connectUrl: `${gatewayUrl}/nexus/connect?t=${encodeURIComponent(ticket)}`, expiresInSec: ttl, preset: b.preset, mode: lease.mode };
  });

  // ---- spectating ----------------------------------------------------------------------------
  // Anyone with access to the PC (and the owner) may watch the current player, view only, when the
  // owner allows spectators, the PC has its view-only spectator pairing, and the player hasn't
  // turned watching off. The ticket is for the current lease and never renews it.
  app.post('/api/hosts/:id/watch/ticket', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ preset: z.enum(PRESETS).default('balanced') }), req.body ?? {});
    const userId = req.user!.id;
    const host = await one<any>(ctx.db, 'SELECT * FROM hosts WHERE id=$1', [id]);
    const acc = host && await ctx.services.queue.access(ctx.db, host, userId);
    if (!host || !acc) throw notFound('host_not_found', 'Host not found');
    if (!acc.canView) throw forbidden('no_view_permission', 'You do not have permission to view this PC');
    if (!host.allow_spectators) throw forbidden('spectators_disabled', 'The owner has not turned on watching for this PC');
    if (!host.agent_connected || !host.agent_info?.spectate) throw conflict('spectate_unavailable', 'This PC is not set up for watching yet. The owner needs to run "nexus-host-agent spectate setup" on it.');
    const gatewayUrl: string | undefined = host.agent_info?.gatewayUrl;
    if (!gatewayUrl) throw conflict('gateway_unavailable', 'This PC has no stream gateway online.');
    const lease = await one<any>(ctx.db, `SELECT * FROM host_leases WHERE host_id=$1 AND state IN ('starting','active','grace')`, [id]);
    if (!lease) throw conflict('nobody_playing', 'Nobody is playing on this PC right now.');
    if (lease.user_id === userId) throw conflict('own_session', 'This is your own session. Open it from the Play page.');
    if (lease.state !== 'active') throw conflict('session_not_ready', 'The player is not streaming right now. Try again in a moment.');
    if (!lease.allow_watchers) throw forbidden('watching_off', 'The player turned watching off for this session.');
    const recent = await one<any>(ctx.db, `SELECT count(*)::int n FROM stream_tickets WHERE lease_id=$1 AND user_id=$2 AND issued_at > now() - interval '1 minute'`, [lease.id, userId]);
    if (recent.n >= 6) throw tooMany('ticket_rate_limited', 'Too many watch links requested. Wait a moment.');

    const now = Math.floor(Date.now() / 1000);
    const ttl = Math.min(ctx.config.streamTicketTtlSec, 300);
    const jti = randomUUID();
    const claims = {
      v: 1, host: id, lease: lease.id, user: userId, mode: lease.mode, preset: b.preset, role: 'watch',
      perms: { view: true, input: false, controller: false },
      iat: now, exp: now + ttl, jti,
    };
    await ctx.db.query(`INSERT INTO stream_tickets(jti, host_id, lease_id, user_id, preset, ip, expires_at, kind) VALUES ($1,$2,$3,$4,$5,$6, to_timestamp($7), 'watch')`,
      [jti, id, lease.id, userId, b.preset, req.ip, claims.exp]);
    return { gatewayUrl, connectUrl: `${gatewayUrl}/nexus/connect?t=${encodeURIComponent(signTicket(ctx, claims))}`, expiresInSec: ttl, mode: lease.mode };
  });

  // The player turns watching on or off for their own turn; off disconnects current watchers.
  app.post('/api/hosts/:id/session/watchers', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ leaseId: uuid, allow: z.boolean() }), req.body);
    const lease = await one<any>(ctx.db, `UPDATE host_leases SET allow_watchers=$4 WHERE id=$1 AND host_id=$2 AND user_id=$3
      AND state IN ('starting','active','grace') RETURNING id`, [b.leaseId, id, req.user!.id, b.allow]);
    if (!lease) throw forbidden('not_lease_holder', 'You do not hold this session');
    ctx.services.agentBus?.send(id, { type: 'spectators.set', leaseId: lease.id, allowed: b.allow });
    if (!b.allow) watchers.delete(id);
    ctx.hub.toTopic(`host:${id}`, { type: 'queue.changed', hostId: id });
    return { ok: true, allowWatchers: b.allow };
  });

  // Who is watching, as the PC's gateway sees it. Kept in memory: it is live state only.
  const watchers = new Map<string, { leaseId: string; users: string[] }>();
  ctx.services.watchers = {
    get: (hostId: string, leaseId: string) => { const w = watchers.get(hostId); return w && w.leaseId === leaseId ? w.users : []; },
  };
  ctx.services.agentHandlers.set('spectators.update', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ leaseId: uuid, users: z.array(uuid).max(50) }), msg);
    const lease = await one<any>(ctx.db, `SELECT id, user_id FROM host_leases WHERE id=$1 AND host_id=$2 AND state IN ('starting','active','grace')`, [b.leaseId, c.hostId]);
    if (!lease) { watchers.delete(c.hostId); return; }
    const prev = watchers.get(c.hostId);
    const users = [...new Set(b.users)].sort();
    if (prev && prev.leaseId === b.leaseId && prev.users.join() === users.join()) return;
    watchers.set(c.hostId, { leaseId: b.leaseId, users });
    ctx.hub.toTopic(`host:${c.hostId}`, { type: 'queue.changed', hostId: c.hostId });
    if (lease.user_id) ctx.hub.toUsers([lease.user_id], { type: 'queue.changed', hostId: c.hostId }); // the player, on the Play page
  });

  // The agent vouches for a lease while the player is connected through its gateway.
  ctx.services.agentHandlers.set('lease.heartbeat', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ leaseId: uuid }), msg);
    const lease = await one<any>(ctx.db, `SELECT user_id, state FROM host_leases WHERE id=$1 AND host_id=$2`, [b.leaseId, c.hostId]);
    if (!lease?.user_id || !['active'].includes(lease.state)) return; // never revives a grace/ended lease on its own
    await ctx.services.queue.heartbeat(c.hostId, lease.user_id, b.leaseId);
  });
}
