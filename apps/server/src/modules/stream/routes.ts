import type { FastifyInstance } from 'fastify';
import { randomUUID, sign as edSign } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { conflict, forbidden, tooMany } from '../../lib/errors.js';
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

  // The agent vouches for a lease while the player is connected through its gateway.
  ctx.services.agentHandlers.set('lease.heartbeat', async (c: { hostId: string }, msg: any) => {
    const b = parse(z.object({ leaseId: uuid }), msg);
    const lease = await one<any>(ctx.db, `SELECT user_id, state FROM host_leases WHERE id=$1 AND host_id=$2`, [b.leaseId, c.hostId]);
    if (!lease?.user_id || !['active'].includes(lease.state)) return; // never revives a grace/ended lease on its own
    await ctx.services.queue.heartbeat(c.hostId, lease.user_id, b.leaseId);
  });
}
