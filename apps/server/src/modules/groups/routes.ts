import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { readSingleFile } from '../uploads.js';
import { loadPublicUsers } from '../users/routes.js';

type Role = 'owner' | 'admin' | 'member';
const rank: Record<Role, number> = { owner: 3, admin: 2, member: 1 };

/**
 * Groups (persistent communities with chat + voice room) and parties (short-lived gaming
 * get-togethers with their own chat + voice room). They share role logic but are separate tables.
 */
export async function groupsRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const chat = ctx.services.chat;
  const inv = ctx.services.invitations;

  const T = {
    group: { table: 'groups', members: 'group_members', fk: 'group_id', conv: 'group_id', event: 'group.changed' },
    party: { table: 'parties', members: 'party_members', fk: 'party_id', conv: 'party_id', event: 'party.changed' },
  } as const;
  type Kind = keyof typeof T;

  async function roleOf(kind: Kind, id: string, userId: string, q: Queryable = ctx.db): Promise<Role | null> {
    const t = T[kind];
    return (await one<any>(q, `SELECT role FROM ${t.members} WHERE ${t.fk}=$1 AND user_id=$2`, [id, userId]))?.role ?? null;
  }
  async function requireRole(kind: Kind, id: string, userId: string, min: Role, q: Queryable = ctx.db) {
    const r = await roleOf(kind, id, userId, q);
    if (!r) throw notFound(`${kind}_not_found`, `${kind === 'group' ? 'Group' : 'Party'} not found`);
    if (rank[r] < rank[min]) throw forbidden('insufficient_role', 'You need a higher role to do that');
    return r;
  }
  async function memberIds(kind: Kind, id: string, q: Queryable = ctx.db): Promise<string[]> {
    const t = T[kind];
    return (await many<any>(q, `SELECT user_id FROM ${t.members} WHERE ${t.fk}=$1`, [id])).map(r => r.user_id);
  }
  async function convId(kind: Kind, id: string, q: Queryable = ctx.db): Promise<string> {
    return (await one<any>(q, `SELECT id FROM conversations WHERE ${T[kind].conv}=$1`, [id]))!.id;
  }
  async function emitChanged(kind: Kind, id: string, extra: string[] = []) {
    ctx.hub.toUsers([...(await memberIds(kind, id)), ...extra], { type: T[kind].event, id });
  }

  async function addMember(c: Queryable, kind: Kind, id: string, userId: string, role: Role = 'member') {
    const t = T[kind];
    await c.query(`INSERT INTO ${t.members}(${t.fk}, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, userId, role]);
    await chat.addMember(c, await convId(kind, id, c), userId);
  }

  /** Remove a member; hands ownership on if needed; closes/deletes an empty group or party. */
  async function removeMember(kind: Kind, id: string, userId: string) {
    const t = T[kind];
    const outcome = await tx(ctx.db, async (c) => {
      await c.query(`SELECT 1 FROM ${t.table} WHERE id=$1 FOR UPDATE`, [id]);
      const role = await roleOf(kind, id, userId, c);
      if (!role) throw notFound(`${kind}_not_found`);
      await c.query(`DELETE FROM ${t.members} WHERE ${t.fk}=$1 AND user_id=$2`, [id, userId]);
      await chat.removeMember(c, await convId(kind, id, c), userId);
      let newOwner: string | null = null;
      if (role === 'owner') {
        const next = await one<any>(c, `SELECT user_id FROM ${t.members} WHERE ${t.fk}=$1
          ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, joined_at LIMIT 1`, [id]);
        if (next) {
          await c.query(`UPDATE ${t.members} SET role='owner' WHERE ${t.fk}=$1 AND user_id=$2`, [id, next.user_id]);
          await c.query(`UPDATE ${t.table} SET owner_id=$2 WHERE id=$1`, [id, next.user_id]);
          newOwner = next.user_id;
        }
      }
      const left = await one<any>(c, `SELECT count(*)::int AS n FROM ${t.members} WHERE ${t.fk}=$1`, [id]);
      if (left.n === 0) {
        if (kind === 'group') await c.query('DELETE FROM groups WHERE id=$1', [id]);
        else await c.query(`UPDATE parties SET status='closed', closed_at=now() WHERE id=$1`, [id]);
        return { emptied: true, newOwner };
      }
      return { emptied: false, newOwner };
    });
    await ctx.services.onRoomMemberRemoved?.(`${kind}:${id}`, userId);
    ctx.hub.toUsers([userId], { type: T[kind].event, id, removed: true });
    if (!outcome.emptied) await emitChanged(kind, id);
    else await ctx.services.onRoomClosed?.(`${kind}:${id}`);
    return outcome;
  }

  /**
   * Add a friend straight into a group or party, no invitation step. Only friends can be added,
   * and never someone either side has blocked. They can leave at any time.
   */
  async function addFriend(kind: Kind, id: string, fromId: string, fromUsername: string, toId: string) {
    const rel = ctx.services.relations;
    if (fromId === toId) throw badRequest('already_member', 'Already a member');
    if (await rel.isBlockedEither(fromId, toId)) throw forbidden('not_friends', 'You can only add friends');
    if (!(await rel.areFriends(fromId, toId))) throw forbidden('not_friends', 'You can only add friends');
    const name = await tx(ctx.db, async (c) => {
      const row = await one<any>(c, `SELECT name${kind === 'party' ? ', status' : ''} FROM ${T[kind].table} WHERE id=$1 FOR UPDATE`, [id]);
      if (!row) throw notFound(`${kind}_not_found`);
      if (kind === 'party' && row.status !== 'open') throw badRequest('party_closed', 'This party has ended');
      if (await roleOf(kind, id, toId, c)) throw conflict('already_member', 'Already a member');
      await addMember(c, kind, id, toId);
      // Any old pending invite for the same room is now moot.
      await c.query(`UPDATE invitations SET status='revoked' WHERE status='pending' AND to_id=$1 AND ${T[kind].fk}=$2`, [toId, id]);
      return row.name as string;
    });
    await emitChanged(kind, id);
    const u = await one<any>(ctx.db, 'SELECT display_name FROM users WHERE id=$1', [toId]);
    await chat.systemMessage(await convId(kind, id), `${fromUsername} added ${u.display_name} to the ${kind}`);
    await ctx.services.notify?.(toId, {
      kind: kind === 'group' ? 'group_added' : 'party_added', title: `${fromUsername} added you to ${name}`,
      actorId: fromId, ref: kind === 'group' ? { groupId: id } : { partyId: id },
    });
  }

  async function detail(kind: Kind, id: string, viewer: string) {
    const t = T[kind];
    const row = await one<any>(ctx.db, `SELECT * FROM ${t.table} WHERE id=$1`, [id]);
    const members = await many<any>(ctx.db, `SELECT user_id, role, joined_at FROM ${t.members} WHERE ${t.fk}=$1 ORDER BY joined_at`, [id]);
    const users = await loadPublicUsers(ctx, members.map(m => m.user_id));
    const presence = ctx.services.presenceForMany ? await ctx.services.presenceForMany(viewer, members.map(m => m.user_id)) : new Map();
    const voice = ctx.services.voiceRoomState ? await ctx.services.voiceRoomState(`${kind}:${id}`) : null;
    return {
      id: row.id, name: row.name, kind,
      description: row.description ?? undefined,
      avatarUrl: kind === 'group' ? ctx.services.uploads.url(row.avatar_key) : undefined,
      membersCanInvite: kind === 'group' ? row.members_can_invite : true,
      status: row.status, groupId: row.group_id ?? undefined, hostId: row.host_id ?? undefined,
      createdAt: row.created_at, myRole: members.find(m => m.user_id === viewer)?.role,
      conversationId: await convId(kind, id),
      voiceRoom: `${kind}:${id}`, voice,
      members: members.map(m => ({ ...users.get(m.user_id), role: m.role, joinedAt: m.joined_at, presence: presence.get(m.user_id) ?? { status: 'offline' } })),
    };
  }

  // Invitation handlers (accept runs inside the invitation transaction).
  inv.register('group', {
    async accept(c: Queryable, i: any) {
      if (!(await one(c, 'SELECT 1 FROM groups WHERE id=$1 FOR UPDATE', [i.group_id]))) throw notFound('group_not_found', 'Group no longer exists');
      await addMember(c, 'group', i.group_id, i.to_id);
      return { groupId: i.group_id };
    },
    async afterAccept(i: any) {
      await emitChanged('group', i.group_id);
      const u = await one<any>(ctx.db, 'SELECT display_name FROM users WHERE id=$1', [i.to_id]);
      await chat.systemMessage(await convId('group', i.group_id), `${u.display_name} joined the group`);
    },
    async describe(i: any) {
      const g = await one<any>(ctx.db, 'SELECT name FROM groups WHERE id=$1', [i.group_id]);
      return { title: `Invite to join ${g?.name ?? 'a group'}`, target: { type: 'group', id: i.group_id, name: g?.name } };
    },
  });
  inv.register('party', {
    async accept(c: Queryable, i: any) {
      const p = await one<any>(c, 'SELECT status FROM parties WHERE id=$1 FOR UPDATE', [i.party_id]);
      if (!p || p.status !== 'open') throw badRequest('party_closed', 'This party has ended');
      await addMember(c, 'party', i.party_id, i.to_id);
      return { partyId: i.party_id };
    },
    async afterAccept(i: any) {
      await emitChanged('party', i.party_id);
      const u = await one<any>(ctx.db, 'SELECT display_name FROM users WHERE id=$1', [i.to_id]);
      await chat.systemMessage(await convId('party', i.party_id), `${u.display_name} joined the party`);
    },
    async describe(i: any) {
      const p = await one<any>(ctx.db, 'SELECT name FROM parties WHERE id=$1', [i.party_id]);
      return { title: `Join the gaming party ${p?.name ?? ''}`.trim(), target: { type: 'party', id: i.party_id, name: p?.name } };
    },
  });

  // Room access check used by voice (Phase 5).
  ctx.services.roomMember = async (room: string, userId: string) => {
    const [kind, id] = room.split(':');
    if ((kind !== 'group' && kind !== 'party') || !/^[0-9a-f-]{36}$/.test(id ?? '')) return null;
    if (kind === 'party') {
      const p = await one<any>(ctx.db, 'SELECT status FROM parties WHERE id=$1', [id]);
      if (p?.status !== 'open') return null;
    }
    const role = await roleOf(kind as Kind, id, userId);
    return role ? { kind, id, role } : null;
  };
  ctx.services.roomMemberIds = async (room: string) => {
    const [kind, id] = room.split(':');
    return (kind === 'group' || kind === 'party') ? memberIds(kind as Kind, id) : [];
  };
  ctx.services.publicGroupsOf = async (target: string, viewer: string) => {
    // Only groups the viewer shares with the target, so profiles don't leak group membership.
    const rows = await many<any>(ctx.db, `SELECT g.id, g.name, g.avatar_key FROM groups g
      JOIN group_members a ON a.group_id=g.id AND a.user_id=$1 JOIN group_members b ON b.group_id=g.id AND b.user_id=$2 ORDER BY g.name`, [target, viewer]);
    return rows.map(r => ({ id: r.id, name: r.name, avatarUrl: ctx.services.uploads.url(r.avatar_key) }));
  };

  // ---- groups -----------------------------------------------------------------
  app.get('/api/groups', { preHandler: requireAuth }, async (req) => {
    const rows = await many<any>(ctx.db, `SELECT g.*, m.role, (SELECT count(*)::int FROM group_members x WHERE x.group_id=g.id) AS member_count,
        (SELECT id FROM conversations c WHERE c.group_id=g.id) AS conversation_id
      FROM groups g JOIN group_members m ON m.group_id=g.id AND m.user_id=$1 ORDER BY g.name`, [req.user!.id]);
    const voice = ctx.services.voiceRoomState;
    return {
      groups: await Promise.all(rows.map(async r => ({
        id: r.id, name: r.name, description: r.description, avatarUrl: ctx.services.uploads.url(r.avatar_key), myRole: r.role,
        memberCount: r.member_count, conversationId: r.conversation_id, voiceRoom: `group:${r.id}`,
        voice: voice ? await voice(`group:${r.id}`) : null,
      }))),
    };
  });

  app.post('/api/groups', { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(50), description: z.string().trim().max(300).optional() }), req.body);
    const id = await tx(ctx.db, async (c) => {
      const g = await one<any>(c, 'INSERT INTO groups(name, description, owner_id) VALUES ($1,$2,$3) RETURNING id', [b.name, b.description || null, req.user!.id]);
      await c.query(`INSERT INTO conversations(kind, group_id) VALUES ('group',$1)`, [g.id]);
      await addMember(c, 'group', g.id, req.user!.id, 'owner');
      return g.id as string;
    });
    reply.code(201);
    return { group: await detail('group', id, req.user!.id) };
  });

  app.get('/api/groups/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await requireRole('group', id, req.user!.id, 'member');
    return { group: await detail('group', id, req.user!.id) };
  });

  app.patch('/api/groups/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ name: z.string().trim().min(1).max(50).optional(), description: z.string().trim().max(300).nullable().optional(), membersCanInvite: z.boolean().optional() }).strict(), req.body);
    await requireRole('group', id, req.user!.id, 'admin');
    await ctx.db.query(`UPDATE groups SET name=coalesce($2,name), description=CASE WHEN $3 THEN nullif($4,'') ELSE description END,
      members_can_invite=coalesce($5, members_can_invite) WHERE id=$1`, [id, b.name ?? null, b.description !== undefined, b.description ?? null, b.membersCanInvite ?? null]);
    await emitChanged('group', id);
    return { group: await detail('group', id, req.user!.id) };
  });

  app.post('/api/groups/:id/avatar', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await requireRole('group', id, req.user!.id, 'admin');
    const { key } = await ctx.services.uploads.storeImage(await readSingleFile(req, ctx.config.maxImageBytes), 'group');
    const old = await one<any>(ctx.db, 'SELECT avatar_key FROM groups WHERE id=$1', [id]);
    await ctx.db.query('UPDATE groups SET avatar_key=$2 WHERE id=$1', [id, key]);
    await ctx.services.uploads.remove(old?.avatar_key);
    await emitChanged('group', id);
    return { avatarUrl: ctx.services.uploads.url(key) };
  });

  app.post('/api/groups/:id/members', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ userId: uuid }), req.body);
    const role = await requireRole('group', id, req.user!.id, 'member');
    const g = await one<any>(ctx.db, 'SELECT members_can_invite FROM groups WHERE id=$1', [id]);
    if (role === 'member' && !g.members_can_invite) throw forbidden('insufficient_role', 'Only admins can add people to this group');
    await addFriend('group', id, req.user!.id, req.user!.username, b.userId);
    reply.code(201);
    return { ok: true };
  });

  app.patch('/api/groups/:id/members/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    const b = parse(z.object({ role: z.enum(['admin', 'member']) }), req.body);
    await requireRole('group', p.id, req.user!.id, 'owner');
    const r = await one(ctx.db, `UPDATE group_members SET role=$3 WHERE group_id=$1 AND user_id=$2 AND role<>'owner' RETURNING 1`, [p.id, p.userId, b.role]);
    if (!r) throw notFound('member_not_found', 'Member not found');
    await emitChanged('group', p.id);
    return { ok: true };
  });

  app.post('/api/groups/:id/transfer', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ userId: uuid }), req.body);
    await tx(ctx.db, async (c) => {
      await requireRole('group', id, req.user!.id, 'owner', c);
      if (!(await roleOf('group', id, b.userId, c))) throw notFound('member_not_found', 'Member not found');
      await c.query(`UPDATE group_members SET role='admin' WHERE group_id=$1 AND user_id=$2`, [id, req.user!.id]);
      await c.query(`UPDATE group_members SET role='owner' WHERE group_id=$1 AND user_id=$2`, [id, b.userId]);
      await c.query('UPDATE groups SET owner_id=$2 WHERE id=$1', [id, b.userId]);
    });
    await emitChanged('group', id);
    return { ok: true };
  });

  async function kick(kind: Kind, id: string, actor: string, target: string) {
    if (actor === target) throw badRequest('use_leave', 'Use leave instead');
    const mine = await requireRole(kind, id, actor, 'admin');
    const theirs = await roleOf(kind, id, target);
    if (!theirs) throw notFound('member_not_found', 'Member not found');
    if (rank[theirs] >= rank[mine]) throw forbidden('insufficient_role', 'You can only remove members below your role');
    await removeMember(kind, id, target);
  }

  app.delete('/api/groups/:id/members/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    await kick('group', p.id, req.user!.id, p.userId);
    return { ok: true };
  });
  app.post('/api/groups/:id/leave', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    return { ok: true, ...(await removeMember('group', id, req.user!.id)) };
  });
  app.delete('/api/groups/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await requireRole('group', id, req.user!.id, 'owner');
    const members = await memberIds('group', id);
    const old = await one<any>(ctx.db, 'DELETE FROM groups WHERE id=$1 RETURNING avatar_key', [id]);
    await ctx.services.uploads.remove(old?.avatar_key);
    await ctx.services.onRoomClosed?.(`group:${id}`);
    ctx.hub.toUsers(members, { type: 'group.changed', id, deleted: true });
    return { ok: true };
  });

  // ---- parties ----------------------------------------------------------------
  app.get('/api/parties', { preHandler: requireAuth }, async (req) => {
    const rows = await many<any>(ctx.db, `SELECT p.id FROM parties p JOIN party_members m ON m.party_id=p.id AND m.user_id=$1
      WHERE p.status='open' ORDER BY p.created_at DESC`, [req.user!.id]);
    return { parties: await Promise.all(rows.map(r => detail('party', r.id, req.user!.id))) };
  });

  app.post('/api/parties', { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(50), groupId: uuid.optional(), hostId: uuid.optional() }), req.body);
    if (b.groupId) await requireRole('group', b.groupId, req.user!.id, 'member');
    if (b.hostId && ctx.services.hostVisibleTo && !(await ctx.services.hostVisibleTo(b.hostId, req.user!.id))) throw notFound('host_not_found', 'Host not found');
    const id = await tx(ctx.db, async (c) => {
      const p = await one<any>(c, 'INSERT INTO parties(name, owner_id, group_id, host_id) VALUES ($1,$2,$3,$4) RETURNING id', [b.name, req.user!.id, b.groupId ?? null, b.hostId ?? null]);
      await c.query(`INSERT INTO conversations(kind, party_id) VALUES ('party',$1)`, [p.id]);
      await addMember(c, 'party', p.id, req.user!.id, 'owner');
      return p.id as string;
    });
    reply.code(201);
    return { party: await detail('party', id, req.user!.id) };
  });

  app.get('/api/parties/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await requireRole('party', id, req.user!.id, 'member');
    return { party: await detail('party', id, req.user!.id) };
  });

  app.post('/api/parties/:id/members', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ userId: uuid }), req.body);
    await requireRole('party', id, req.user!.id, 'member');
    await addFriend('party', id, req.user!.id, req.user!.username, b.userId);
    reply.code(201);
    return { ok: true };
  });

  app.patch('/api/parties/:id/members/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    const b = parse(z.object({ role: z.enum(['admin', 'member']) }), req.body);
    await requireRole('party', p.id, req.user!.id, 'owner');
    const r = await one(ctx.db, `UPDATE party_members SET role=$3 WHERE party_id=$1 AND user_id=$2 AND role<>'owner' RETURNING 1`, [p.id, p.userId, b.role]);
    if (!r) throw notFound('member_not_found', 'Member not found');
    await emitChanged('party', p.id);
    return { ok: true };
  });
  app.delete('/api/parties/:id/members/:userId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, userId: uuid }), req.params);
    await kick('party', p.id, req.user!.id, p.userId);
    return { ok: true };
  });
  app.post('/api/parties/:id/leave', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    return { ok: true, ...(await removeMember('party', id, req.user!.id)) };
  });
  app.post('/api/parties/:id/close', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await requireRole('party', id, req.user!.id, 'owner');
    await ctx.db.query(`UPDATE parties SET status='closed', closed_at=now() WHERE id=$1`, [id]);
    await ctx.db.query(`UPDATE invitations SET status='revoked' WHERE party_id=$1 AND status='pending'`, [id]);
    await ctx.services.onRoomClosed?.(`party:${id}`);
    await emitChanged('party', id);
    return { ok: true };
  });

  // When two users block each other, remove pending invites between them.
  const prevOnBlocked = ctx.services.onBlocked;
  ctx.services.onBlocked = async (a: string, b: string) => {
    await prevOnBlocked?.(a, b);
    await ctx.db.query(`UPDATE invitations SET status='revoked' WHERE status='pending' AND ((from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1))`, [a, b]);
  };

  // Before an account is deleted, hand over or dissolve groups it owns (groups.owner_id is RESTRICT).
  const prevBeforeDelete = ctx.services.beforeAccountDelete;
  ctx.services.beforeAccountDelete = async (userId: string) => {
    await prevBeforeDelete?.(userId);
    const owned = await many<any>(ctx.db, `SELECT group_id FROM group_members WHERE user_id=$1`, [userId]);
    for (const g of owned) await removeMember('group', g.group_id, userId);
    const parties = await many<any>(ctx.db, `SELECT party_id FROM party_members WHERE user_id=$1`, [userId]);
    for (const p of parties) await removeMember('party', p.party_id, userId);
  };
}
