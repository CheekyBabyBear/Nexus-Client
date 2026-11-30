import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import { parse, z, username, displayName } from '../../lib/validate.js';
import { conflict, notFound } from '../../lib/errors.js';
import { one, many } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { readSingleFile } from '../uploads.js';

export type Relation = 'self' | 'friend' | 'none' | 'blocked' | 'blocked_by';

export function publicUser(ctx: Ctx, u: any) {
  return { id: u.id, username: u.username, displayName: u.display_name, avatarUrl: ctx.services.uploads.url(u.avatar_key) };
}

export function canSee(vis: 'everyone' | 'friends' | 'nobody', rel: Relation) {
  if (rel === 'self') return true;
  if (rel === 'blocked' || rel === 'blocked_by') return false;
  if (vis === 'everyone') return true;
  if (vis === 'friends') return rel === 'friend';
  return false;
}

const settingsSchema = z.object({
  profileVisibility: z.enum(['everyone', 'friends', 'nobody']),
  presenceVisibility: z.enum(['everyone', 'friends', 'nobody']),
  shareActivity: z.boolean(),
  readReceipts: z.boolean(),
  allowFriendRequests: z.boolean(),
  theme: z.enum(['nexus', 'geforce', 'steam']),
  performanceMode: z.enum(['eco', 'balanced', 'quality']),
  streamResolution: z.enum(['480p', '720p', '1080p', '1440p', '4k']),
  streamFps: z.union([z.literal(30), z.literal(60), z.literal(120)]),
  pushToTalk: z.boolean(),
}).partial().strict();

const COLS: Record<string, string> = {
  profileVisibility: 'profile_visibility', presenceVisibility: 'presence_visibility', shareActivity: 'share_activity',
  readReceipts: 'read_receipts', allowFriendRequests: 'allow_friend_requests', theme: 'theme',
  performanceMode: 'performance_mode', streamResolution: 'stream_resolution', streamFps: 'stream_fps', pushToTalk: 'push_to_talk',
};

export function settingsOut(s: any) {
  return {
    profileVisibility: s.profile_visibility, presenceVisibility: s.presence_visibility, shareActivity: s.share_activity,
    readReceipts: s.read_receipts, allowFriendRequests: s.allow_friend_requests, theme: s.theme,
    performanceMode: s.performance_mode, streamResolution: s.stream_resolution, streamFps: s.stream_fps, pushToTalk: s.push_to_talk,
  };
}

export async function usersRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const relation = async (viewer: string, target: string): Promise<Relation> =>
    viewer === target ? 'self' : (ctx.services.relation ? ctx.services.relation(viewer, target) : 'none');

  app.get('/api/me', { preHandler: requireAuth }, async (req) => {
    const u = await one<any>(ctx.db, `SELECT u.*, row_to_json(s.*) AS settings FROM users u
      JOIN user_settings s ON s.user_id = u.id WHERE u.id=$1`, [req.user!.id]);
    return {
      user: { ...publicUser(ctx, u), email: u.email, emailVerified: !!u.email_verified_at, bio: u.bio, isAdmin: u.is_admin, createdAt: u.created_at },
      settings: settingsOut(u.settings),
      requireEmailVerification: ctx.config.requireEmailVerification,
    };
  });

  app.patch('/api/me', { preHandler: requireAuth }, async (req) => {
    const b = parse(z.object({ username: username.optional(), displayName: displayName.optional(), bio: z.string().trim().max(300).nullable().optional() }).strict(), req.body);
    try {
      const u = await one<any>(ctx.db, `UPDATE users SET
          username = coalesce($2, username), display_name = coalesce($3, display_name),
          bio = CASE WHEN $4::boolean THEN nullif($5, '') ELSE bio END, updated_at = now()
        WHERE id=$1 RETURNING *`, [req.user!.id, b.username ?? null, b.displayName ?? null, b.bio !== undefined, b.bio ?? null]);
      await ctx.services.onProfileChanged?.(req.user!.id);
      return { user: { ...publicUser(ctx, u), bio: u.bio } };
    } catch (e: any) {
      if (e?.code === '23505') throw conflict('username_taken', 'That username is taken');
      throw e;
    }
  });

  app.patch('/api/me/settings', { preHandler: requireAuth }, async (req) => {
    const b = parse(settingsSchema, req.body);
    const keys = Object.keys(b);
    if (keys.length) {
      const sets = keys.map((k, i) => `${COLS[k]} = $${i + 2}`).join(', ');
      await ctx.db.query(`UPDATE user_settings SET ${sets}, updated_at = now() WHERE user_id=$1`, [req.user!.id, ...keys.map(k => (b as any)[k])]);
    }
    const s = await one<any>(ctx.db, 'SELECT * FROM user_settings WHERE user_id=$1', [req.user!.id]);
    if (['presenceVisibility', 'shareActivity'].some(k => k in b)) await ctx.services.onPrivacyChanged?.(req.user!.id);
    return { settings: settingsOut(s) };
  });

  app.post('/api/me/avatar', { preHandler: requireAuth }, async (req) => {
    const buf = await readSingleFile(req, ctx.config.maxImageBytes);
    const { key } = await ctx.services.uploads.storeImage(buf, 'avatar');
    const old = await one<any>(ctx.db, 'SELECT avatar_key FROM users WHERE id=$1', [req.user!.id]);
    await ctx.db.query('UPDATE users SET avatar_key=$2, updated_at=now() WHERE id=$1', [req.user!.id, key]);
    await ctx.services.uploads.remove(old?.avatar_key);
    await ctx.services.onProfileChanged?.(req.user!.id);
    return { avatarUrl: ctx.services.uploads.url(key) };
  });

  app.delete('/api/me/avatar', { preHandler: requireAuth }, async (req) => {
    const old = await one<any>(ctx.db, 'UPDATE users u SET avatar_key=NULL FROM users o WHERE u.id=o.id AND u.id=$1 RETURNING o.avatar_key', [req.user!.id]);
    await ctx.services.uploads.remove(old?.avatar_key);
    return { ok: true };
  });

  /** View a profile. What is returned depends on the owner's visibility settings. */
  app.get('/api/users/:username', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ username }), req.params);
    const u = await one<any>(ctx.db, `SELECT u.*, s.profile_visibility, s.presence_visibility, s.share_activity
      FROM users u JOIN user_settings s ON s.user_id=u.id WHERE u.username=$1`, [p.username]);
    if (!u) throw notFound('user_not_found', 'User not found');
    const rel = await relation(req.user!.id, u.id);
    if (rel === 'blocked_by') throw notFound('user_not_found', 'User not found');
    const full = canSee(u.profile_visibility, rel);
    const out: any = { ...publicUser(ctx, u), relation: rel, profileVisible: full };
    if (full) {
      out.bio = u.bio;
      out.memberSince = u.created_at;
      out.groups = ctx.services.publicGroupsOf ? await ctx.services.publicGroupsOf(u.id, req.user!.id) : [];
      out.friendCount = ctx.services.friendCount ? await ctx.services.friendCount(u.id) : 0;
    }
    out.presence = ctx.services.presenceFor ? await ctx.services.presenceFor(req.user!.id, u.id) : null;
    out.friendRequest = ctx.services.pendingRequestBetween ? await ctx.services.pendingRequestBetween(req.user!.id, u.id) : null;
    return out;
  });
}

export async function loadPublicUsers(ctx: Ctx, ids: string[]) {
  if (!ids.length) return new Map<string, any>();
  const rows = await many<any>(ctx.db, 'SELECT id, username, display_name, avatar_key FROM users WHERE id = ANY($1)', [ids]);
  return new Map(rows.map(r => [r.id, publicUser(ctx, r)]));
}
