import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z } from '../../lib/validate.js';
import { one } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { canSee, type Relation } from '../users/routes.js';

export type Status = 'online' | 'away' | 'dnd' | 'offline';
export type Activity = 'streaming' | 'in_game' | 'in_voice' | 'in_queue';
export interface Presence { status: Status; activities?: Activity[]; game?: string | null; lastSeenAt?: string | null }

/**
 * Presence = connection state (from live websockets) + manual status + activities
 * (voice, queue, streaming, game) that are only shown when the user shares activity.
 * Updates are coalesced per user and pushed to friends.
 */
export async function presenceRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const pending = new Map<string, NodeJS.Timeout>();
  const lastSent = new Map<string, string>();

  async function ensureRow(userId: string) {
    await ctx.db.query('INSERT INTO user_presence(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  }

  /** Full presence as the user themself sees it (no privacy filtering). */
  async function rawPresence(userId: string): Promise<Presence & { manual: string; shareActivity: boolean; visibility: string }> {
    const r = await one<any>(ctx.db, `SELECT p.manual_status, p.idle, p.game, p.last_seen_at, s.share_activity, s.presence_visibility
      FROM user_settings s LEFT JOIN user_presence p ON p.user_id=s.user_id WHERE s.user_id=$1`, [userId]);
    const online = ctx.hub.isOnline(userId);
    const manual = r?.manual_status ?? 'online';
    let status: Status = 'offline';
    if (online && manual !== 'invisible') status = manual === 'dnd' ? 'dnd' : (manual === 'away' || r?.idle) ? 'away' : 'online';
    const activities: Activity[] = [];
    if (online) {
      const act = ctx.services.activityOf ? await ctx.services.activityOf(userId) : {};
      if (act.streaming) activities.push('streaming');
      if (r?.game && act.streaming) activities.push('in_game');
      if (ctx.services.voiceRoomOf && await ctx.services.voiceRoomOf(userId)) activities.push('in_voice');
      if (act.queued) activities.push('in_queue');
    }
    return { status, activities, game: r?.game ?? null, lastSeenAt: r?.last_seen_at ?? null, manual, shareActivity: !!r?.share_activity, visibility: r?.presence_visibility ?? 'friends' };
  }

  function filtered(raw: Awaited<ReturnType<typeof rawPresence>>, rel: Relation): Presence {
    if (rel === 'self') return { status: raw.status, activities: raw.activities, game: raw.game };
    if (!canSee(raw.visibility as any, rel)) return { status: 'offline' };
    if (raw.status === 'offline') return { status: 'offline', lastSeenAt: rel === 'friend' ? raw.lastSeenAt : null };
    return raw.shareActivity ? { status: raw.status, activities: raw.activities, game: raw.activities?.includes('in_game') ? raw.game : null } : { status: raw.status };
  }

  ctx.services.presenceFor = async (viewer: string, target: string) => {
    const rel: Relation = await ctx.services.relation(viewer, target);
    return filtered(await rawPresence(target), rel);
  };
  ctx.services.presenceForMany = async (viewer: string, targets: string[]) => {
    const out = new Map<string, Presence>();
    for (const t of targets) out.set(t, await ctx.services.presenceFor(viewer, t));
    return out;
  };
  ctx.services.activityOf ??= async () => ({});

  /** Recompute and push a user's presence to their friends (debounced). */
  function changed(userId: string, delay = 300) {
    clearTimeout(pending.get(userId));
    pending.set(userId, setTimeout(() => { pending.delete(userId); void push(userId); }, delay));
  }
  async function push(userId: string) {
    try {
      const raw = await rawPresence(userId);
      const friends: string[] = await ctx.services.relations.friendIds(userId);
      ctx.hub.toUsers([userId], { type: 'presence.self', presence: { ...filtered(raw, 'self'), manualStatus: raw.manual } });
      for (const f of friends) {
        const p = filtered(raw, 'friend');
        const key = `${userId}:${f}`, s = JSON.stringify(p);
        if (lastSent.get(key) === s) continue;
        lastSent.set(key, s);
        ctx.hub.toUsers([f], { type: 'presence', userId, presence: p });
      }
      if (lastSent.size > 50000) lastSent.clear();
    } catch (err) {
      if (!(err as any)?.message?.includes('Cannot use a pool after calling end')) console.error('[presence] push failed', err);
    }
  }
  ctx.services.presenceChanged = changed;
  ctx.services.onVoiceChanged = async (userId: string) => changed(userId);
  const prevPrivacy = ctx.services.onPrivacyChanged;
  ctx.services.onPrivacyChanged = async (userId: string) => { await prevPrivacy?.(userId); changed(userId, 0); };
  const prevFriend = ctx.services.onFriendshipChanged;
  ctx.services.onFriendshipChanged = async (a: string, b: string) => {
    await prevFriend?.(a, b);
    lastSent.delete(`${a}:${b}`); lastSent.delete(`${b}:${a}`);
    for (const [x, y] of [[a, b], [b, a]]) ctx.hub.toUsers([y], { type: 'presence', userId: x, presence: await ctx.services.presenceFor(y, x) });
  };

  ctx.hub.onConnectionChange((userId, connected, remaining) => {
    if (connected && remaining === 1) {
      void ensureRow(userId).then(() => ctx.db.query('UPDATE user_presence SET idle=false WHERE user_id=$1', [userId])).then(() => changed(userId)).catch(() => {});
    } else if (!connected && remaining === 0) {
      // Small delay so a page refresh doesn't flash "offline" to friends.
      void ctx.db.query('UPDATE user_presence SET last_seen_at=now() WHERE user_id=$1', [userId]).catch(() => {});
      changed(userId, ctx.config.isTest ? 50 : 4000);
    }
  });

  app.get('/api/presence/me', { preHandler: requireAuth }, async (req) => {
    const raw = await rawPresence(req.user!.id);
    return { presence: { ...filtered(raw, 'self'), manualStatus: raw.manual } };
  });

  app.patch('/api/presence', { preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ status: z.enum(['online', 'away', 'dnd', 'invisible']) }), req.body);
    await ensureRow(req.user!.id);
    await ctx.db.query('UPDATE user_presence SET manual_status=$2, updated_at=now() WHERE user_id=$1', [req.user!.id, b.status]);
    changed(req.user!.id, 0);
    return { ok: true };
  });

  ctx.services.ws.set('presence.idle', async (conn: any, msg: any) => {
    const b = parse(z.object({ idle: z.boolean() }), msg);
    await ensureRow(conn.userId);
    await ctx.db.query('UPDATE user_presence SET idle=$2 WHERE user_id=$1', [conn.userId, b.idle]);
    changed(conn.userId);
  });

  /** The host agent reports the running game; only the lease holder's presence shows it. */
  ctx.services.setGame = async (userId: string, game: string | null) => {
    await ensureRow(userId);
    await ctx.db.query('UPDATE user_presence SET game=$2, updated_at=now() WHERE user_id=$1', [userId, game?.slice(0, 120) ?? null]);
    changed(userId);
  };

  ctx.services.onStop(() => { for (const t of pending.values()) clearTimeout(t); pending.clear(); });
}
