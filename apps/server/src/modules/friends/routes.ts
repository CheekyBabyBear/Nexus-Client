import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid, username } from '../../lib/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { publicUser, type Relation, loadPublicUsers } from '../users/routes.js';

const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);

export function relationsService(ctx: Ctx) {
  const svc = {
    async relation(viewer: string, target: string, q: Queryable = ctx.db): Promise<Relation> {
      if (viewer === target) return 'self';
      const r = await one<any>(q, `SELECT
          EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$1 AND blocked_id=$2) AS blocked,
          EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$2 AND blocked_id=$1) AS blocked_by,
          EXISTS(SELECT 1 FROM friendships WHERE user_a=LEAST($1::uuid,$2::uuid) AND user_b=GREATEST($1::uuid,$2::uuid)) AS friend`,
        [viewer, target]);
      if (r.blocked) return 'blocked';
      if (r.blocked_by) return 'blocked_by';
      return r.friend ? 'friend' : 'none';
    },
    async areFriends(a: string, b: string, q: Queryable = ctx.db) {
      const [x, y] = pair(a, b);
      return !!(await one(q, 'SELECT 1 FROM friendships WHERE user_a=$1 AND user_b=$2', [x, y]));
    },
    async isBlockedEither(a: string, b: string, q: Queryable = ctx.db) {
      return !!(await one(q, 'SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)', [a, b]));
    },
    /** IDs among `others` that are blocked by or have blocked `userId`. */
    async blockedAmong(userId: string, others: string[], q: Queryable = ctx.db): Promise<Set<string>> {
      if (!others.length) return new Set();
      const rows = await many<any>(q, `SELECT CASE WHEN blocker_id=$1 THEN blocked_id ELSE blocker_id END AS id FROM blocks
        WHERE (blocker_id=$1 AND blocked_id = ANY($2)) OR (blocked_id=$1 AND blocker_id = ANY($2))`, [userId, others]);
      return new Set(rows.map(r => r.id));
    },
    async friendIds(userId: string, q: Queryable = ctx.db): Promise<string[]> {
      const rows = await many<any>(q, `SELECT CASE WHEN user_a=$1 THEN user_b ELSE user_a END AS id FROM friendships WHERE user_a=$1 OR user_b=$1`, [userId]);
      return rows.map(r => r.id);
    },
  };
  return svc;
}

export async function friendsRoutes(app: FastifyInstance, ctx: Ctx) {
  const rel = relationsService(ctx);
  ctx.services.relations = rel;
  ctx.services.relation = rel.relation;
  ctx.services.friendCount = async (id: string) => (await rel.friendIds(id)).length;
  ctx.services.pendingRequestBetween = async (viewer: string, other: string) => {
    const r = await one<any>(ctx.db, `SELECT id, from_id FROM friend_requests WHERE status='pending'
      AND ((from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1))`, [viewer, other]);
    return r ? { id: r.id, direction: r.from_id === viewer ? 'outgoing' : 'incoming' } : null;
  };
  const { requireAuth } = makeGuards(ctx);
  const changed = (...ids: string[]) => ctx.hub.toUsers(ids, { type: 'friends.changed' });

  async function makeFriends(c: Queryable, a: string, b: string) {
    const [x, y] = pair(a, b);
    await c.query('INSERT INTO friendships(user_a, user_b) VALUES ($1,$2) ON CONFLICT DO NOTHING', [x, y]);
  }

  // ---- search ---------------------------------------------------------------
  app.get('/api/users', { preHandler: requireAuth }, async (req) => {
    const q = parse(z.object({ search: z.string().trim().min(2).max(20).regex(/^[A-Za-z0-9_]+$/) }), req.query);
    const me = req.user!.id;
    const rows = await many<any>(ctx.db, `
      SELECT u.id, u.username, u.display_name, u.avatar_key,
             EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST(u.id,$1::uuid) AND f.user_b=GREATEST(u.id,$1::uuid)) AS friend,
             (SELECT CASE WHEN fr.from_id=$1 THEN 'outgoing' ELSE 'incoming' END FROM friend_requests fr
               WHERE fr.status='pending' AND ((fr.from_id=$1 AND fr.to_id=u.id) OR (fr.from_id=u.id AND fr.to_id=$1))) AS request
        FROM users u
       WHERE u.username ILIKE $2 || '%' AND u.id <> $1
         AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
       ORDER BY (lower(u.username) = lower($2)) DESC, length(u.username), u.username
       LIMIT 20`, [me, q.search.replace(/_/g, '\\_')]);
    return { users: rows.map(r => ({ ...publicUser(ctx, r), relation: r.friend ? 'friend' : 'none', request: r.request })) };
  });

  // ---- overview -------------------------------------------------------------
  app.get('/api/friends', { preHandler: requireAuth }, async (req) => {
    const me = req.user!.id;
    const ids = await rel.friendIds(me);
    const users = await loadPublicUsers(ctx, ids);
    const presence = ctx.services.presenceForMany ? await ctx.services.presenceForMany(me, ids) : new Map();
    const friends = ids.map(id => ({ ...users.get(id), presence: presence.get(id) ?? { status: 'offline' } }));
    const incoming = await many<any>(ctx.db, `SELECT fr.id, fr.created_at, u.id AS uid, u.username, u.display_name, u.avatar_key
      FROM friend_requests fr JOIN users u ON u.id=fr.from_id WHERE fr.to_id=$1 AND fr.status='pending' ORDER BY fr.created_at DESC`, [me]);
    const outgoing = await many<any>(ctx.db, `SELECT fr.id, fr.created_at, u.id AS uid, u.username, u.display_name, u.avatar_key
      FROM friend_requests fr JOIN users u ON u.id=fr.to_id WHERE fr.from_id=$1 AND fr.status='pending' ORDER BY fr.created_at DESC`, [me]);
    const mapReq = (r: any) => ({ id: r.id, createdAt: r.created_at, user: publicUser(ctx, { ...r, id: r.uid }) });
    const online = (s: string) => s && s !== 'offline';
    friends.sort((a: any, b: any) => Number(online(b.presence.status)) - Number(online(a.presence.status)) || a.username.localeCompare(b.username));
    return { friends, incoming: incoming.map(mapReq), outgoing: outgoing.map(mapReq) };
  });

  // ---- requests -------------------------------------------------------------
  app.post('/api/friends/requests', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const b = parse(z.object({ username }), req.body);
    const me = req.user!.id;
    const target = await one<any>(ctx.db, `SELECT u.id, s.allow_friend_requests FROM users u JOIN user_settings s ON s.user_id=u.id WHERE u.username=$1`, [b.username]);
    if (!target) throw notFound('user_not_found', 'User not found');
    if (target.id === me) throw badRequest('self_request', "You can't add yourself");
    const result = await tx(ctx.db, async (c) => {
      // Serialize on the pair so two crossing requests can't both be created.
      const [x, y] = pair(me, target.id);
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fr:${x}:${y}`]);
      if (await rel.isBlockedEither(me, target.id, c)) throw notFound('user_not_found', 'User not found');
      if (await rel.areFriends(me, target.id, c)) throw conflict('already_friends', 'You are already friends');
      const reverse = await one<any>(c, `SELECT id FROM friend_requests WHERE from_id=$1 AND to_id=$2 AND status='pending' FOR UPDATE`, [target.id, me]);
      if (reverse) {
        await c.query(`UPDATE friend_requests SET status='accepted', responded_at=now() WHERE id=$1`, [reverse.id]);
        await makeFriends(c, me, target.id);
        return { status: 'accepted' as const, id: reverse.id };
      }
      if (!target.allow_friend_requests) throw forbidden('requests_disabled', 'This user is not accepting friend requests');
      const existing = await one<any>(c, `SELECT id FROM friend_requests WHERE from_id=$1 AND to_id=$2 AND status='pending'`, [me, target.id]);
      if (existing) throw conflict('request_exists', 'Request already sent');
      const row = await one<any>(c, `INSERT INTO friend_requests(from_id, to_id) VALUES ($1,$2) RETURNING id`, [me, target.id]);
      return { status: 'pending' as const, id: row.id };
    });
    changed(me, target.id);
    if (result.status === 'pending') {
      await ctx.services.notify?.(target.id, { kind: 'friend_request', title: `${req.user!.username} sent you a friend request`, actorId: me, ref: { requestId: result.id } });
    } else {
      await ctx.services.notify?.(target.id, { kind: 'friend_accepted', title: `${req.user!.username} accepted your friend request`, actorId: me });
      await ctx.services.onFriendshipChanged?.(me, target.id);
    }
    reply.code(result.status === 'pending' ? 201 : 200);
    return result;
  });

  async function respond(reqId: string, me: string, action: 'accept' | 'reject' | 'cancel') {
    return tx(ctx.db, async (c) => {
      const fr = await one<any>(c, `SELECT * FROM friend_requests WHERE id=$1 AND status='pending' FOR UPDATE`, [reqId]);
      if (!fr) throw notFound('request_not_found', 'Request not found');
      if (action === 'cancel' ? fr.from_id !== me : fr.to_id !== me) throw notFound('request_not_found', 'Request not found');
      const status = action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'cancelled';
      if (action === 'accept') {
        if (await rel.isBlockedEither(fr.from_id, fr.to_id, c)) throw forbidden();
        await makeFriends(c, fr.from_id, fr.to_id);
      }
      await c.query('UPDATE friend_requests SET status=$2, responded_at=now() WHERE id=$1', [reqId, status]);
      return fr;
    });
  }

  app.post('/api/friends/requests/:id/accept', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const fr = await respond(id, req.user!.id, 'accept');
    changed(fr.from_id, fr.to_id);
    await ctx.services.notify?.(fr.from_id, { kind: 'friend_accepted', title: `${req.user!.username} accepted your friend request`, actorId: req.user!.id });
    await ctx.services.onFriendshipChanged?.(fr.from_id, fr.to_id);
    return { ok: true };
  });
  app.post('/api/friends/requests/:id/reject', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const fr = await respond(id, req.user!.id, 'reject');
    changed(fr.from_id, fr.to_id); // the sender just sees it disappear; no notification
    return { ok: true };
  });
  app.delete('/api/friends/requests/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const fr = await respond(id, req.user!.id, 'cancel');
    changed(fr.from_id, fr.to_id);
    await ctx.services.retractNotifications?.(fr.to_id, { requestId: id });
    return { ok: true };
  });

  app.delete('/api/friends/:userId', { preHandler: requireAuth }, async (req) => {
    const { userId } = parse(z.object({ userId: uuid }), req.params);
    const [x, y] = pair(req.user!.id, userId);
    const r = await ctx.db.query('DELETE FROM friendships WHERE user_a=$1 AND user_b=$2', [x, y]);
    if (!r.rowCount) throw notFound('not_friends', 'Not friends');
    changed(req.user!.id, userId);
    await ctx.services.onFriendshipChanged?.(req.user!.id, userId);
    await ctx.services.onUnfriended?.(req.user!.id, userId);
    return { ok: true };
  });

  // ---- blocking -------------------------------------------------------------
  app.get('/api/blocks', { preHandler: requireAuth }, async (req) => {
    const rows = await many<any>(ctx.db, `SELECT u.id, u.username, u.display_name, u.avatar_key, b.created_at FROM blocks b
      JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=$1 ORDER BY b.created_at DESC`, [req.user!.id]);
    return { blocked: rows.map(r => ({ ...publicUser(ctx, r), blockedAt: r.created_at })) };
  });

  app.post('/api/blocks', { preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ userId: uuid }), req.body);
    const me = req.user!.id;
    if (b.userId === me) throw badRequest('self_block', "You can't block yourself");
    if (!(await one(ctx.db, 'SELECT 1 FROM users WHERE id=$1', [b.userId]))) throw notFound('user_not_found', 'User not found');
    await tx(ctx.db, async (c) => {
      await c.query('INSERT INTO blocks(blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me, b.userId]);
      const [x, y] = pair(me, b.userId);
      await c.query('DELETE FROM friendships WHERE user_a=$1 AND user_b=$2', [x, y]);
      await c.query(`UPDATE friend_requests SET status='cancelled', responded_at=now() WHERE status='pending'
        AND ((from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1))`, [me, b.userId]);
    });
    changed(me, b.userId);
    await ctx.services.onBlocked?.(me, b.userId);
    await ctx.services.onFriendshipChanged?.(me, b.userId);
    return { ok: true };
  });

  app.delete('/api/blocks/:userId', { preHandler: requireAuth }, async (req) => {
    const { userId } = parse(z.object({ userId: uuid }), req.params);
    await ctx.db.query('DELETE FROM blocks WHERE blocker_id=$1 AND blocked_id=$2', [req.user!.id, userId]);
    changed(req.user!.id);
    return { ok: true };
  });
}
