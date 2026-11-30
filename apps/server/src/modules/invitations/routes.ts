import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { loadPublicUsers } from '../users/routes.js';

export type InvitationKind = 'group' | 'party' | 'voice' | 'queue' | 'session';
export interface InvitationHandler {
  /** Runs inside the accept transaction; throw to refuse. */
  accept(c: Queryable, inv: any): Promise<object | void>;
  /** Runs after commit (notifications, events). */
  afterAccept?(inv: any, result: any): Promise<void>;
  describe(inv: any): Promise<{ title: string; target?: object }>;
}

export function invitationsService(ctx: Ctx) {
  const handlers = new Map<InvitationKind, InvitationHandler>();
  const svc = {
    handlers,
    register(kind: InvitationKind, h: InvitationHandler) { handlers.set(kind, h); },

    async create(c: Queryable, input: {
      kind: InvitationKind; fromId: string; toId: string; groupId?: string; partyId?: string; hostId?: string;
      voiceRoom?: string; permissions?: object; ttlSec: number;
    }) {
      // Expire stale duplicates first so the partial unique index only covers live invites.
      await c.query(`UPDATE invitations SET status='expired' WHERE status='pending' AND expires_at < now() AND to_id=$1`, [input.toId]);
      try {
        return await one<any>(c, `INSERT INTO invitations(kind, from_id, to_id, group_id, party_id, host_id, voice_room, permissions, expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(secs => $9)) RETURNING *`,
          [input.kind, input.fromId, input.toId, input.groupId ?? null, input.partyId ?? null, input.hostId ?? null,
            input.voiceRoom ?? null, input.permissions ?? {}, input.ttlSec]);
      } catch (e: any) {
        if (e?.code === '23505') throw conflict('already_invited', 'Already invited');
        throw e;
      }
    },

    async serialize(rows: any[]) {
      const users = await loadPublicUsers(ctx, [...new Set(rows.map(r => r.from_id))]);
      return Promise.all(rows.map(async r => {
        const d = await handlers.get(r.kind)?.describe(r);
        return {
          id: r.id, kind: r.kind, from: users.get(r.from_id) ?? null, status: r.status, expiresAt: r.expires_at, createdAt: r.created_at,
          permissions: r.permissions, title: d?.title ?? r.kind, target: d?.target ?? null,
        };
      }));
    },

    /** Deliver an invitation in real time and as a notification. */
    async announce(inv: any, fromUsername: string) {
      const [out] = await svc.serialize([inv]);
      ctx.hub.toUsers([inv.to_id], { type: 'invitation.new', invitation: out });
      const kindMap: Record<string, string> = { group: 'group_invite', party: 'party_invite', voice: 'voice_invite', queue: 'queue_invite', session: 'session_invite' };
      await ctx.services.notify?.(inv.to_id, { kind: kindMap[inv.kind], title: `${fromUsername}: ${out.title}`, actorId: inv.from_id, ref: { invitationId: inv.id } });
    },

    async revoke(id: string, byUserId: string) {
      const inv = await one<any>(ctx.db, `UPDATE invitations SET status='revoked', responded_at=now()
        WHERE id=$1 AND from_id=$2 AND status='pending' RETURNING *`, [id, byUserId]);
      if (!inv) throw notFound('invitation_not_found', 'Invitation not found');
      ctx.hub.toUsers([inv.to_id], { type: 'invitation.removed', invitationId: id });
      await ctx.services.retractNotifications?.(inv.to_id, { invitationId: id });
      return inv;
    },
  };
  return svc;
}

export async function invitationsRoutes(app: FastifyInstance, ctx: Ctx) {
  const svc = invitationsService(ctx);
  ctx.services.invitations = svc;
  const { requireAuth } = makeGuards(ctx);

  app.get('/api/invitations', { preHandler: requireAuth }, async (req) => {
    const incoming = await many<any>(ctx.db, `SELECT * FROM invitations WHERE to_id=$1 AND status='pending' AND expires_at > now() ORDER BY created_at DESC`, [req.user!.id]);
    const outgoing = await many<any>(ctx.db, `SELECT * FROM invitations WHERE from_id=$1 AND status='pending' AND expires_at > now() ORDER BY created_at DESC LIMIT 100`, [req.user!.id]);
    return { incoming: await svc.serialize(incoming), outgoing: await svc.serialize(outgoing) };
  });

  app.post('/api/invitations/:id/accept', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const { inv, result } = await tx(ctx.db, async (c) => {
      const inv = await one<any>(c, `SELECT * FROM invitations WHERE id=$1 AND to_id=$2 FOR UPDATE`, [id, req.user!.id]);
      if (!inv) throw notFound('invitation_not_found', 'Invitation not found');
      if (inv.status !== 'pending') throw conflict('invitation_closed', 'This invitation is no longer open');
      if (new Date(inv.expires_at) <= new Date()) {
        await c.query(`UPDATE invitations SET status='expired' WHERE id=$1`, [id]);
        throw badRequest('invitation_expired', 'This invitation has expired');
      }
      if (await ctx.services.relations.isBlockedEither(inv.from_id, inv.to_id, c)) throw notFound('invitation_not_found', 'Invitation not found');
      const h = svc.handlers.get(inv.kind);
      if (!h) throw badRequest('unsupported_invitation');
      const result = await h.accept(c, inv);
      await c.query(`UPDATE invitations SET status='accepted', responded_at=now() WHERE id=$1`, [id]);
      return { inv, result };
    });
    await svc.handlers.get(inv.kind)?.afterAccept?.(inv, result);
    ctx.hub.toUsers([inv.from_id], { type: 'invitation.responded', invitationId: id, status: 'accepted' });
    await ctx.services.retractNotifications?.(req.user!.id, { invitationId: id });
    return { ok: true, ...(result ?? {}) };
  });

  app.post('/api/invitations/:id/decline', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const inv = await one<any>(ctx.db, `UPDATE invitations SET status='declined', responded_at=now()
      WHERE id=$1 AND to_id=$2 AND status='pending' RETURNING *`, [id, req.user!.id]);
    if (!inv) throw notFound('invitation_not_found', 'Invitation not found');
    ctx.hub.toUsers([inv.from_id], { type: 'invitation.responded', invitationId: id, status: 'declined' });
    await ctx.services.retractNotifications?.(req.user!.id, { invitationId: id });
    return { ok: true };
  });

  app.delete('/api/invitations/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await svc.revoke(id, req.user!.id);
    return { ok: true };
  });
}
