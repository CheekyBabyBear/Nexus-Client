import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { one, many } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { loadPublicUsers } from '../users/routes.js';

export type NotificationKind =
  | 'friend_request' | 'friend_accepted' | 'message' | 'group_message' | 'group_invite' | 'voice_invite'
  | 'party_invite' | 'queue_invite' | 'session_invite' | 'queue_position' | 'queue_turn_soon' | 'queue_offer'
  | 'queue_expired' | 'session_ended' | 'host_access' | 'security';

export interface NotifyInput {
  kind: NotificationKind | string; title: string; body?: string | null; actorId?: string | null;
  ref?: Record<string, unknown>; collapseKey?: string;
}

/** Kinds that should still pop up when the user is in Do Not Disturb. */
const URGENT = new Set(['queue_offer', 'security', 'session_ended']);

export async function notificationsRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);

  async function serialize(rows: any[]) {
    const users = await loadPublicUsers(ctx, [...new Set(rows.map(r => r.actor_id).filter(Boolean))]);
    return rows.map(r => ({
      id: r.id, kind: r.kind, title: r.title, body: r.body, ref: r.ref, count: r.count,
      actor: r.actor_id ? users.get(r.actor_id) ?? null : null, read: !!r.read_at, createdAt: r.created_at,
    }));
  }
  const unreadCount = async (userId: string) =>
    (await one<any>(ctx.db, 'SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL', [userId])).n as number;

  async function notify(userId: string, n: NotifyInput) {
    let row;
    if (n.collapseKey) {
      row = await one<any>(ctx.db, `INSERT INTO notifications(user_id, kind, title, body, actor_id, ref, collapse_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (user_id, collapse_key) WHERE read_at IS NULL AND collapse_key IS NOT NULL
        DO UPDATE SET kind=EXCLUDED.kind, ref=EXCLUDED.ref, title=EXCLUDED.title, body=EXCLUDED.body, actor_id=EXCLUDED.actor_id, count=notifications.count+1, created_at=now()
        RETURNING *`, [userId, n.kind, n.title.slice(0, 200), n.body?.slice(0, 500) ?? null, n.actorId ?? null, n.ref ?? {}, n.collapseKey]);
    } else {
      row = await one<any>(ctx.db, `INSERT INTO notifications(user_id, kind, title, body, actor_id, ref)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [userId, n.kind, n.title.slice(0, 200), n.body?.slice(0, 500) ?? null, n.actorId ?? null, n.ref ?? {}]);
    }
    const dnd = (await one<any>(ctx.db, 'SELECT manual_status FROM user_presence WHERE user_id=$1', [userId]))?.manual_status === 'dnd';
    const [out] = await serialize([row]);
    ctx.hub.toUsers([userId], { type: 'notification.new', notification: out, unreadCount: await unreadCount(userId), silent: dnd && !URGENT.has(n.kind) });
    return out;
  }

  ctx.services.notify = notify;
  ctx.services.notifyMany = async (ids: string[], n: NotifyInput) => { for (const id of ids) await notify(id, n); };
  ctx.services.retractNotifications = async (userId: string, ref: Record<string, string>) => {
    const [k, v] = Object.entries(ref)[0];
    const r = await ctx.db.query(`DELETE FROM notifications WHERE user_id=$1 AND read_at IS NULL AND ref->>$2 = $3`, [userId, k, v]);
    if (r.rowCount) ctx.hub.toUsers([userId], { type: 'notification.sync', unreadCount: await unreadCount(userId) });
  };
  ctx.services.markNotificationsRead = async (userId: string, ref: Record<string, string>) => {
    const [k, v] = Object.entries(ref)[0];
    const r = await ctx.db.query(`UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL AND ref->>$2 = $3`, [userId, k, v]);
    if (r.rowCount) ctx.hub.toUsers([userId], { type: 'notification.sync', unreadCount: await unreadCount(userId) });
  };

  app.get('/api/notifications', { preHandler: requireAuth }, async (req) => {
    const q = parse(z.object({ before: z.string().datetime({ offset: true }).optional(), limit: z.coerce.number().int().min(1).max(100).default(30), unread: z.enum(['true', 'false']).optional() }), req.query);
    const rows = await many<any>(ctx.db, `SELECT * FROM notifications WHERE user_id=$1 AND ($2::timestamptz IS NULL OR created_at < $2)
      AND ($4::boolean IS NOT TRUE OR read_at IS NULL) ORDER BY created_at DESC LIMIT $3`, [req.user!.id, q.before ?? null, q.limit, q.unread === 'true']);
    return { notifications: await serialize(rows), unreadCount: await unreadCount(req.user!.id), hasMore: rows.length === q.limit };
  });

  app.post('/api/notifications/read', { preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ ids: z.array(uuid).max(200).optional(), all: z.boolean().optional() }), req.body);
    if (b.all) await ctx.db.query('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL', [req.user!.id]);
    else if (b.ids?.length) await ctx.db.query('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND id = ANY($2) AND read_at IS NULL', [req.user!.id, b.ids]);
    const n = await unreadCount(req.user!.id);
    ctx.hub.toUsers([req.user!.id], { type: 'notification.sync', unreadCount: n });
    return { unreadCount: n };
  });

  app.delete('/api/notifications/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.db.query('DELETE FROM notifications WHERE id=$1 AND user_id=$2', [id, req.user!.id]);
    return { unreadCount: await unreadCount(req.user!.id) };
  });

  // Housekeeping: keep the last 90 days.
  if (!ctx.config.isTest) {
    const t = setInterval(() => { ctx.db.query(`DELETE FROM notifications WHERE created_at < now() - interval '90 days'`).catch(() => {}); }, 6 * 3600_000);
    ctx.services.onStop(() => clearInterval(t));
  }
}
