import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { audit } from '../../lib/audit.js';
import { makeGuards } from '../auth/tokens.js';
import { loadPublicUsers } from '../users/routes.js';
import { queueService, type AgentBus } from './queue.js';

/** Used until the real agent channel (Phase 8) registers itself; records commands for tests. */
export class RecordingAgentBus implements AgentBus {
  commands: Array<{ hostId: string; cmd: any }> = [];
  constructor(private online: (hostId: string) => boolean = () => false) {}
  send(hostId: string, cmd: any) { this.commands.push({ hostId, cmd }); return this.online(hostId); }
}

const modeSchema = z.enum(['steam', 'desktop']);

export async function hostsRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const q = queueService(ctx);
  ctx.services.queue = q;
  ctx.services.activityOf = q.activityOf;
  const onlineCache = new Set<string>();
  ctx.services.agentOnlineCache = onlineCache;
  ctx.services.agentBus ??= new RecordingAgentBus((id) => onlineCache.has(id));

  async function hostFor(hostId: string, userId: string) {
    const host = await one<any>(ctx.db, 'SELECT * FROM hosts WHERE id=$1', [hostId]);
    if (!host) throw notFound('host_not_found', 'Host not found');
    const acc = await q.access(ctx.db, host, userId);
    if (!acc) throw notFound('host_not_found', 'Host not found');
    return { host, acc };
  }
  async function ownerOf(hostId: string, userId: string) {
    const { host, acc } = await hostFor(hostId, userId);
    if (!acc.owner) throw forbidden('not_host_owner', 'Only the host owner can do that');
    return host;
  }
  /** After access narrows (level lowered, unfriended): anyone queued or playing without access is removed. */
  async function dropWithoutAccess(hostId: string) {
    const host = await one<any>(ctx.db, 'SELECT * FROM hosts WHERE id=$1', [hostId]);
    if (!host) return;
    const users = await many<any>(ctx.db, `SELECT user_id FROM queue_entries WHERE host_id=$1 AND status IN ('waiting','offered')
      UNION SELECT user_id FROM host_leases WHERE host_id=$1 AND state IN ('offered','starting','active','grace')`, [hostId]);
    for (const u of users) {
      if (u.user_id && !(await q.access(ctx.db, host, u.user_id))) await q.removeUser(hostId, u.user_id, 'access_revoked');
    }
  }
  ctx.services.hostVisibleTo = async (hostId: string, userId: string) => { try { await hostFor(hostId, userId); return true; } catch { return false; } };
  ctx.services.hostOwnerCheck = ownerOf;

  // ---- hosts ----------------------------------------------------------------------
  app.post('/api/hosts', { preHandler: requireAuth, config: { rateLimit: { max: ctx.config.isTest ? 1000 : 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(50) }), req.body);
    const count = await one<any>(ctx.db, 'SELECT count(*)::int AS n FROM hosts WHERE owner_id=$1', [req.user!.id]);
    if (count.n >= 5) throw badRequest('too_many_hosts', 'You can register up to 5 PCs');
    const h = await one<any>(ctx.db, 'INSERT INTO hosts(owner_id, name) VALUES ($1,$2) RETURNING id', [req.user!.id, b.name]);
    await audit(ctx.db, req.user!.id, 'host.created', req.ip, { hostId: h.id });
    reply.code(201);
    return { host: (await q.state(h.id, req.user!.id)).host };
  });

  app.get('/api/hosts', { preHandler: requireAuth }, async (req) => {
    // Own PCs, PCs shared directly, Friends Only PCs of friends, and Public PCs (never across a block).
    const rows = await many<any>(ctx.db, `SELECT h.id FROM hosts h WHERE h.owner_id=$1 OR EXISTS (SELECT 1 FROM host_access_grants g
      WHERE g.host_id=h.id AND g.user_id=$1 AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now()))
      OR (h.access_level <> 'private'
        AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id=h.owner_id AND b.blocked_id=$1) OR (b.blocker_id=$1 AND b.blocked_id=h.owner_id))
        AND (h.access_level = 'public' OR EXISTS (SELECT 1 FROM friendships f WHERE f.user_a=LEAST(h.owner_id,$1::uuid) AND f.user_b=GREATEST(h.owner_id,$1::uuid))))
      ORDER BY (h.owner_id=$1) DESC, h.created_at LIMIT 200`, [req.user!.id]);
    return { hosts: await Promise.all(rows.map(r => q.state(r.id, req.user!.id))) };
  });

  app.get('/api/hosts/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    return q.state(id, req.user!.id);
  });

  app.patch('/api/hosts/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({
      name: z.string().trim().min(1).max(50).optional(), steamEnabled: z.boolean().optional(), desktopEnabled: z.boolean().optional(),
      offerTimeoutSec: z.number().int().min(15).max(600).nullable().optional(), graceSec: z.number().int().min(10).max(900).nullable().optional(),
      allowSpectators: z.boolean().optional(), accessLevel: z.enum(['private', 'friends', 'public']).optional(),
    }).strict(), req.body);
    const before = await ownerOf(id, req.user!.id);
    await q.withHost(id, async (c) => {
      await c.query(`UPDATE hosts SET name=coalesce($2,name), steam_enabled=coalesce($3,steam_enabled), desktop_enabled=coalesce($4,desktop_enabled),
        offer_timeout_sec = CASE WHEN $5 THEN $6 ELSE offer_timeout_sec END, grace_sec = CASE WHEN $7 THEN $8 ELSE grace_sec END WHERE id=$1`,
      [id, b.name ?? null, b.steamEnabled ?? null, b.desktopEnabled ?? null, b.offerTimeoutSec !== undefined, b.offerTimeoutSec ?? null, b.graceSec !== undefined, b.graceSec ?? null]);
      if (b.allowSpectators !== undefined) await c.query('UPDATE hosts SET allow_spectators=$2 WHERE id=$1', [id, b.allowSpectators]);
      if (b.accessLevel !== undefined) await c.query('UPDATE hosts SET access_level=$2 WHERE id=$1', [id, b.accessLevel]);
    });
    if (b.accessLevel !== undefined && b.accessLevel !== before.access_level) {
      await audit(ctx.db, req.user!.id, 'host.access_level', req.ip, { hostId: id, from: before.access_level, to: b.accessLevel });
      await dropWithoutAccess(id);
      // Friends' PC lists change right away; everyone else picks it up on their next refresh.
      const friendIds: string[] = (await many<any>(ctx.db, `SELECT CASE WHEN user_a=$1 THEN user_b ELSE user_a END AS id FROM friendships WHERE user_a=$1 OR user_b=$1`, [req.user!.id])).map(r => r.id);
      if (friendIds.length) ctx.hub.toUsers(friendIds, { type: 'queue.changed', hostId: id });
    }
    // Watching turned off: anyone watching right now is disconnected at once.
    if (b.allowSpectators === false) ctx.services.agentBus?.send(id, { type: 'spectators.drop' });
    ctx.hub.toTopic(`host:${id}`, { type: 'queue.changed', hostId: id });
    return q.state(id, req.user!.id);
  });

  app.delete('/api/hosts/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id);
    try { await q.endActive(id, 'host_deleted'); } catch { /* no session */ }
    ctx.services.agentBus.send(id, { type: 'host.unpaired' });
    await ctx.db.query('DELETE FROM hosts WHERE id=$1', [id]);
    await audit(ctx.db, req.user!.id, 'host.deleted', req.ip, { hostId: id });
    return { ok: true };
  });

  // ---- explicit access grants (friendship alone grants nothing) ----------------------
  app.get('/api/hosts/:id/access', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id);
    const rows = await many<any>(ctx.db, `SELECT * FROM host_access_grants WHERE host_id=$1 AND revoked_at IS NULL ORDER BY created_at`, [id]);
    const users = await loadPublicUsers(ctx, rows.map(r => r.user_id));
    return { grants: rows.map(r => ({ user: users.get(r.user_id), canView: r.can_view, canInput: r.can_input, canController: r.can_controller, canChangeFiles: r.can_change_files, expiresAt: r.expires_at, createdAt: r.created_at, expired: r.expires_at && new Date(r.expires_at) < new Date() })) };
  });

  const grantSchema = z.object({
    userId: uuid, canView: z.boolean().default(true), canInput: z.boolean().default(true), canController: z.boolean().default(true),
    canChangeFiles: z.boolean().default(true),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  });
  async function grant(c: Queryable, hostId: string, ownerId: string, g: z.infer<typeof grantSchema>) {
    await c.query(`UPDATE host_access_grants SET revoked_at=now() WHERE host_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [hostId, g.userId]);
    await c.query(`INSERT INTO host_access_grants(host_id, user_id, can_view, can_input, can_controller, can_change_files, granted_by, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [hostId, g.userId, g.canView, g.canInput, g.canController, g.canChangeFiles, ownerId, g.expiresAt ?? null]);
    // If they're playing right now, the new file permission applies to this turn too (the agent
    // locks or unlocks the folders at once), not only to the next one.
    const live = await one<any>(c, `UPDATE host_leases SET permissions = permissions || jsonb_build_object('files', $3::boolean)
      WHERE host_id=$1 AND user_id=$2 AND state IN ('offered','starting','active','grace') RETURNING id, state`, [hostId, g.userId, g.canChangeFiles]);
    if (live && live.state !== 'offered') ctx.services.agentBus?.send(hostId, { type: 'session.permissions', leaseId: live.id, files: g.canChangeFiles });
  }

  app.post('/api/hosts/:id/access', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(grantSchema, req.body);
    const host = await ownerOf(id, req.user!.id);
    if (b.userId === host.owner_id) throw badRequest('owner_has_access', 'You already own this PC');
    if (!(await ctx.services.relations.areFriends(req.user!.id, b.userId))) throw forbidden('not_friends', 'You can only give PC access to friends');
    await grant(ctx.db, id, req.user!.id, b);
    await audit(ctx.db, req.user!.id, 'host.access_granted', req.ip, { hostId: id, userId: b.userId, input: b.canInput, controller: b.canController, files: b.canChangeFiles });
    await ctx.services.notify?.(b.userId, { kind: 'host_access', title: `${req.user!.username} gave you access to ${host.name}`, body: 'You can now join the queue for this PC.', actorId: req.user!.id, ref: { hostId: id } });
    return { ok: true };
  });

  app.delete('/api/hosts/:id/access/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    const host = await ownerOf(p.id, req.user!.id);
    await ctx.db.query(`UPDATE host_access_grants SET revoked_at=now() WHERE host_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [p.id, p.userId]);
    await q.removeUser(p.id, p.userId, 'access_revoked');
    await audit(ctx.db, req.user!.id, 'host.access_revoked', req.ip, { hostId: p.id, userId: p.userId });
    await ctx.services.notify?.(p.userId, { kind: 'host_access', title: `Your access to ${host.name} was removed`, ref: { hostId: p.id } });
    return { ok: true };
  });

  // ---- queue -------------------------------------------------------------------------
  app.get('/api/hosts/:id/queue', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    return q.state(id, req.user!.id);
  });
  app.post('/api/hosts/:id/queue', { preHandler: requireAuth, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ mode: modeSchema }), req.body);
    await q.join(id, req.user!.id, b.mode);
    return q.state(id, req.user!.id);
  });
  app.delete('/api/hosts/:id/queue/me', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await q.leave(id, req.user!.id);
    return q.state(id, req.user!.id);
  });
  app.post('/api/hosts/:id/queue/offer/accept', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const r = await q.accept(id, req.user!.id);
    return { ...r, ...(await q.state(id, req.user!.id)) };
  });
  app.post('/api/hosts/:id/queue/offer/decline', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await q.decline(id, req.user!.id);
    return q.state(id, req.user!.id);
  });
  app.post('/api/hosts/:id/heartbeat', { preHandler: requireAuth, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ leaseId: uuid }), req.body);
    return q.heartbeat(id, req.user!.id, b.leaseId);
  });
  app.post('/api/hosts/:id/session/end', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const { acc } = await hostFor(id, req.user!.id);
    const st = await q.state(id, req.user!.id);
    if (st.me.lease) await q.endByPlayer(id, req.user!.id);
    else if (acc.owner) await q.endActive(id, 'ended_by_owner');
    else throw forbidden('not_lease_holder', 'You are not playing on this PC');
    return q.state(id, req.user!.id);
  });

  // owner controls
  app.post('/api/hosts/:id/queue/pause', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id); await q.setPaused(id, true); return q.state(id, req.user!.id);
  });
  app.post('/api/hosts/:id/queue/resume', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id); await q.setPaused(id, false); return q.state(id, req.user!.id);
  });
  app.post('/api/hosts/:id/maintenance', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ on: z.boolean() }), req.body);
    await ownerOf(id, req.user!.id); await q.setMaintenance(id, b.on);
    await audit(ctx.db, req.user!.id, b.on ? 'host.maintenance_on' : 'host.maintenance_off', req.ip, { hostId: id });
    return q.state(id, req.user!.id);
  });
  app.delete('/api/hosts/:id/queue/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    await ownerOf(p.id, req.user!.id); await q.removeUser(p.id, p.userId); return q.state(p.id, req.user!.id);
  });
  app.post('/api/hosts/:id/session/force-release', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id); await q.forceRelease(id);
    await audit(ctx.db, req.user!.id, 'host.force_release', req.ip, { hostId: id });
    return q.state(id, req.user!.id);
  });
  app.get('/api/hosts/:id/sessions', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ownerOf(id, req.user!.id);
    const rows = await many<any>(ctx.db, `SELECT id, user_id, mode, state, created_at, accepted_at, started_at, ended_at, end_reason, cleanup
      FROM host_leases WHERE host_id=$1 ORDER BY created_at DESC LIMIT 50`, [id]);
    const users = await loadPublicUsers(ctx, rows.map(r => r.user_id).filter(Boolean));
    return { sessions: rows.map(r => ({ id: r.id, user: users.get(r.user_id) ?? null, mode: r.mode, state: r.state, offeredAt: r.created_at, acceptedAt: r.accepted_at, startedAt: r.started_at, endedAt: r.ended_at, endReason: r.end_reason, cleanup: r.cleanup })) };
  });

  // ---- queue & session invitations ---------------------------------------------------
  // "session": the owner invites a friend with explicit view/input/controller permissions; accepting
  // creates an access grant and puts them in the queue. "queue": a nudge to join (needs existing access).
  ctx.services.invitations.register('session', {
    async accept(c: Queryable, i: any) {
      const host = await one<any>(c, 'SELECT owner_id FROM hosts WHERE id=$1', [i.host_id]);
      if (!host || host.owner_id !== i.from_id) throw forbidden('not_host_owner', 'This invitation is no longer valid');
      await grant(c, i.host_id, i.from_id, {
        userId: i.to_id, canView: i.permissions.view !== false, canInput: i.permissions.input !== false,
        canController: i.permissions.controller !== false, canChangeFiles: i.permissions.files !== false, expiresAt: i.permissions.grantExpiresAt ?? null,
      });
      return { hostId: i.host_id, mode: i.permissions.mode ?? 'steam' };
    },
    async afterAccept(i: any, r: any) {
      try { await q.join(i.host_id, i.to_id, r.mode); } catch { /* already queued / cooldown: access still granted */ }
    },
    async describe(i: any) {
      const h = await one<any>(ctx.db, 'SELECT name FROM hosts WHERE id=$1', [i.host_id]);
      return { title: `Play on ${h?.name ?? 'a PC'}`, target: { type: 'host', id: i.host_id, name: h?.name } };
    },
  });
  ctx.services.invitations.register('queue', {
    async accept(c: Queryable, i: any) {
      const host = await one<any>(c, 'SELECT * FROM hosts WHERE id=$1', [i.host_id]);
      if (!host || !(await q.access(c as any, host, i.to_id))) throw forbidden('no_host_access', 'You need access from the host owner first');
      return { hostId: i.host_id, mode: i.permissions.mode ?? 'steam' };
    },
    async afterAccept(i: any, r: any) { await q.join(i.host_id, i.to_id, r.mode); },
    async describe(i: any) {
      const h = await one<any>(ctx.db, 'SELECT name FROM hosts WHERE id=$1', [i.host_id]);
      return { title: `Join the queue for ${h?.name ?? 'a PC'}`, target: { type: 'host', id: i.host_id, name: h?.name } };
    },
  });

  app.post('/api/hosts/:id/invites', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({
      userId: uuid, kind: z.enum(['session', 'queue']), mode: modeSchema.default('steam'),
      permissions: z.object({ view: z.boolean().default(true), input: z.boolean().default(true), controller: z.boolean().default(true), files: z.boolean().default(true) }).default({ view: true, input: true, controller: true, files: true }),
      expiresInSec: z.number().int().min(60).max(7 * 86400).default(3600),
      grantExpiresAt: z.string().datetime({ offset: true }).optional(),
    }), req.body);
    const { host, acc } = await hostFor(id, req.user!.id);
    if (b.kind === 'session' && !acc.owner) throw forbidden('not_host_owner', 'Only the host owner can invite someone to play');
    if (!(await ctx.services.relations.areFriends(req.user!.id, b.userId))) throw forbidden('not_friends', 'You can only invite friends');
    if (b.kind === 'queue' && !(await q.access(ctx.db, host, b.userId))) throw forbidden('no_host_access', 'They need access from the host owner first');
    if (!b.permissions.input && b.kind === 'session') throw badRequest('spectators_disabled', 'View-only (spectator) access is not enabled on this host');
    const inv: any = await tx(ctx.db, (c) => ctx.services.invitations.create(c, {
      kind: b.kind, fromId: req.user!.id, toId: b.userId, hostId: id, ttlSec: b.expiresInSec,
      permissions: { ...b.permissions, mode: b.mode, grantExpiresAt: b.grantExpiresAt },
    }));
    await ctx.services.invitations.announce(inv, req.user!.username);
    reply.code(201);
    return { invitationId: inv.id };
  });

  // ---- websocket: live queue updates and heartbeats ------------------------------------
  ctx.services.ws.set('host.subscribe', async (conn: any, msg: any) => {
    const b = parse(z.object({ hostId: uuid }), msg);
    await hostFor(b.hostId, conn.userId);
    ctx.hub.subscribe(conn, `host:${b.hostId}`);
    return q.state(b.hostId, conn.userId);
  });
  ctx.services.ws.set('host.unsubscribe', async (conn: any, msg: any) => {
    const b = parse(z.object({ hostId: uuid }), msg);
    ctx.hub.unsubscribe(conn, `host:${b.hostId}`);
  });
  ctx.services.ws.set('lease.heartbeat', async (conn: any, msg: any) => {
    const b = parse(z.object({ hostId: uuid, leaseId: uuid }), msg);
    return q.heartbeat(b.hostId, conn.userId, b.leaseId);
  });

  // When someone is blocked by the owner, their access goes too.
  const prevBlocked = ctx.services.onBlocked;
  ctx.services.onBlocked = async (a: string, b: string) => {
    await prevBlocked?.(a, b);
    const owned = await many<any>(ctx.db, `SELECT h.id FROM hosts h JOIN host_access_grants g ON g.host_id=h.id AND g.revoked_at IS NULL
      WHERE (h.owner_id=$1 AND g.user_id=$2) OR (h.owner_id=$2 AND g.user_id=$1)`, [a, b]);
    for (const h of owned) {
      await ctx.db.query(`UPDATE host_access_grants SET revoked_at=now() WHERE host_id=$1 AND user_id IN ($2,$3) AND revoked_at IS NULL`, [h.id, a, b]);
      await q.removeUser(h.id, a, 'access_revoked'); await q.removeUser(h.id, b, 'access_revoked');
    }
    // Friends Only / Public PCs of either person: the block alone takes access away.
    await dropFromOpenHosts(a, b);
  };
  const prevUnfriended = ctx.services.onUnfriended;
  ctx.services.onUnfriended = async (a: string, b: string) => { await prevUnfriended?.(a, b); await dropFromOpenHosts(a, b); };
  async function dropFromOpenHosts(a: string, b: string) {
    const open = await many<any>(ctx.db, `SELECT id FROM hosts WHERE owner_id IN ($1,$2) AND access_level <> 'private'`, [a, b]);
    for (const h of open) await dropWithoutAccess(h.id);
  }

  // Sweeper for offer expiry, heartbeat loss, grace periods and stuck teardowns.
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; running = true;
    try { await q.sweep(); } catch (err) { console.error('[queue] sweep failed', err); } finally { running = false; }
  }, ctx.config.queue.sweepIntervalMs);
  ctx.services.onStop(() => clearInterval(timer));
}
