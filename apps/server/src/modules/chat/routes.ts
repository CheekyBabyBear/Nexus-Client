import type { FastifyInstance } from 'fastify';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { forbidden, notFound } from '../../lib/errors.js';
import { one, many } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { readSingleFile } from '../uploads.js';
import { chatService, type MessageRow } from './service.js';
import { loadPublicUsers } from '../users/routes.js';

const TYPING_TTL_MS = 6000;

export async function chatRoutes(app: FastifyInstance, ctx: Ctx) {
  const chat = chatService(ctx);
  ctx.services.chat = chat;
  const { requireAuth, requireVerified } = makeGuards(ctx);
  const msgLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  app.get('/api/conversations', { preHandler: requireAuth }, async (req) => {
    const me = req.user!.id;
    const rows = await many<any>(ctx.db, `
      SELECT c.id, c.kind, c.dm_key, c.group_id, c.party_id, c.last_message_at, m.muted,
             g.name AS group_name, g.avatar_key AS group_avatar, p.name AS party_name, p.status AS party_status,
             (SELECT count(*) FROM messages x WHERE x.conversation_id=c.id AND x.id > m.last_read_message_id
                AND x.deleted_at IS NULL AND (x.sender_id IS NULL OR x.sender_id <> $1)
                AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id=$1 AND b.blocked_id=x.sender_id))::int AS unread,
             (SELECT row_to_json(l) FROM (SELECT * FROM messages y WHERE y.conversation_id=c.id ORDER BY y.id DESC LIMIT 1) l) AS last
        FROM conversation_members m JOIN conversations c ON c.id=m.conversation_id
        LEFT JOIN groups g ON g.id=c.group_id LEFT JOIN parties p ON p.id=c.party_id
       WHERE m.user_id=$1
       ORDER BY coalesce(c.last_message_at, c.created_at) DESC LIMIT 200`, [me]);
    const dmOthers = rows.filter(r => r.kind === 'dm').map(r => r.dm_key.split(':').find((x: string) => x !== me));
    const users = await loadPublicUsers(ctx, dmOthers);
    const presence = ctx.services.presenceForMany ? await ctx.services.presenceForMany(me, dmOthers) : new Map();
    const lasts = await chat.serialize(rows.filter(r => r.last).map(r => r.last as MessageRow), me);
    const lastById = new Map(lasts.map(l => [l.conversationId, l]));
    return {
      conversations: rows.map(r => {
        const other = r.kind === 'dm' ? r.dm_key.split(':').find((x: string) => x !== me) : null;
        return {
          id: r.id, kind: r.kind, unread: r.unread, muted: r.muted, lastMessageAt: r.last_message_at,
          lastMessage: lastById.get(r.id) ?? null,
          user: other ? { ...users.get(other), presence: presence.get(other) ?? { status: 'offline' } } : undefined,
          group: r.group_id ? { id: r.group_id, name: r.group_name, avatarUrl: ctx.services.uploads.url(r.group_avatar) } : undefined,
          party: r.party_id ? { id: r.party_id, name: r.party_name, status: r.party_status } : undefined,
        };
      }),
    };
  });

  app.post('/api/conversations/dm', { preHandler: requireVerified }, async (req) => {
    const b = parse(z.object({ userId: uuid }), req.body);
    const me = req.user!.id;
    const rel = ctx.services.relations;
    if (b.userId === me) throw forbidden('self_dm', "You can't message yourself");
    if (await rel.isBlockedEither(me, b.userId)) throw forbidden('blocked', "You can't message this user");
    if (!(await rel.areFriends(me, b.userId))) throw forbidden('not_friends', 'You can only message friends');
    return { conversationId: await chat.getOrCreateDm(me, b.userId) };
  });

  app.get('/api/conversations/:id/messages', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const q = parse(z.object({ before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
    const conv = await chat.requireMember(id, req.user!.id);
    const rows = await many<MessageRow>(ctx.db, `SELECT * FROM messages WHERE conversation_id=$1 AND ($2::bigint IS NULL OR id < $2)
      ORDER BY id DESC LIMIT $3`, [id, q.before ?? null, q.limit]);
    const messages = (await chat.serialize(rows, req.user!.id)).reverse();
    // read receipts: other members' last-read positions (only those who share receipts)
    const reads = await many<any>(ctx.db, `SELECT m.user_id, m.last_read_message_id FROM conversation_members m
      JOIN user_settings s ON s.user_id=m.user_id WHERE m.conversation_id=$1 AND m.user_id<>$2 AND s.read_receipts`, [id, req.user!.id]);
    const myReceipts = (await one<any>(ctx.db, 'SELECT read_receipts FROM user_settings WHERE user_id=$1', [req.user!.id]))?.read_receipts;
    return {
      messages, hasMore: rows.length === q.limit, lastReadMessageId: conv.last_read_message_id,
      readBy: myReceipts ? reads.map(r => ({ userId: r.user_id, messageId: r.last_read_message_id })) : [],
    };
  });

  app.post('/api/conversations/:id/messages', { preHandler: requireVerified, ...msgLimit }, async (req, reply) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ body: z.string().max(4000), clientId: z.string().max(64).optional() }), req.body);
    reply.code(201);
    return { message: await chat.send(id, req.user!.id, b) };
  });

  app.post('/api/conversations/:id/images', { preHandler: requireVerified, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const conv = await chat.requireMember(id, req.user!.id);
    await chat.assertCanSend(conv, req.user!.id);
    const buf = await readSingleFile(req, ctx.config.maxImageBytes);
    const image = await ctx.services.uploads.storeImage(buf, 'chat');
    reply.code(201);
    return { message: await chat.send(id, req.user!.id, { image }) };
  });

  app.delete('/api/messages/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params);
    const m = await one<any>(ctx.db, 'SELECT * FROM messages WHERE id=$1 AND deleted_at IS NULL', [id]);
    if (!m) throw notFound('message_not_found', 'Message not found');
    const conv = await chat.requireMember(m.conversation_id, req.user!.id);
    let allowed = m.sender_id === req.user!.id;
    if (!allowed && conv.kind === 'group') {
      const role = (await one<any>(ctx.db, 'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2', [conv.group_id, req.user!.id]))?.role;
      allowed = role === 'owner' || role === 'admin';
    }
    if (!allowed && conv.kind === 'party') {
      const role = (await one<any>(ctx.db, 'SELECT role FROM party_members WHERE party_id=$1 AND user_id=$2', [conv.party_id, req.user!.id]))?.role;
      allowed = role === 'owner' || role === 'admin';
    }
    if (!allowed) throw forbidden('cannot_delete', "You can't delete this message");
    await ctx.db.query('UPDATE messages SET deleted_at=now(), body=NULL WHERE id=$1', [id]);
    await ctx.services.uploads.remove(m.attachment_key);
    ctx.hub.toUsers(await chat.memberIds(m.conversation_id), { type: 'message.deleted', conversationId: m.conversation_id, messageId: id });
    return { ok: true };
  });

  async function markRead(convId: string, userId: string, messageId: number) {
    await chat.requireMember(convId, userId);
    const r = await one<any>(ctx.db, `UPDATE conversation_members SET last_read_message_id = GREATEST(last_read_message_id, $3)
      WHERE conversation_id=$1 AND user_id=$2 RETURNING last_read_message_id`, [convId, userId, messageId]);
    ctx.hub.toUsers([userId], { type: 'conversation.read', conversationId: convId, messageId: r.last_read_message_id });
    const shares = (await one<any>(ctx.db, 'SELECT read_receipts FROM user_settings WHERE user_id=$1', [userId]))?.read_receipts;
    if (shares) {
      const others = (await chat.memberIds(convId)).filter(x => x !== userId);
      const receivers = (await many<any>(ctx.db, `SELECT user_id FROM user_settings WHERE user_id = ANY($1) AND read_receipts`, [others])).map(r => r.user_id);
      ctx.hub.toUsers(receivers, { type: 'receipt', conversationId: convId, userId, messageId: r.last_read_message_id });
    }
    await ctx.services.markNotificationsRead?.(userId, { conversationId: convId });
    return r.last_read_message_id;
  }

  app.post('/api/conversations/:id/read', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ messageId: z.number().int().nonnegative() }), req.body);
    return { lastReadMessageId: await markRead(id, req.user!.id, b.messageId) };
  });

  app.patch('/api/conversations/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ muted: z.boolean() }), req.body);
    await chat.requireMember(id, req.user!.id);
    await ctx.db.query('UPDATE conversation_members SET muted=$3 WHERE conversation_id=$1 AND user_id=$2', [id, req.user!.id, b.muted]);
    return { ok: true };
  });

  // Signed, expiring URLs for chat images (only handed out to conversation members).
  app.get('/media/:key', async (req, reply) => {
    const { key } = req.params as { key: string };
    const q = req.query as { exp?: string; sig?: string };
    if (!/^chat_[A-Za-z0-9_-]{20,40}\.webp$/.test(key) || !q.sig || !chat.verifyMedia(key, Number(q.exp), q.sig)) throw notFound();
    const p = path.join(ctx.services.uploads.dir, key);
    try { await stat(p); } catch { throw notFound(); }
    reply.header('Content-Type', 'image/webp').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'").header('Cache-Control', 'private, max-age=3600');
    return reply.send(await readFile(p));
  });

  // ---- websocket events ----------------------------------------------------
  const typingSeen = new Map<string, number>();
  ctx.services.ws.set('message.send', async (conn: any, msg: any) => {
    const b = parse(z.object({ conversationId: uuid, body: z.string().max(4000), clientId: z.string().max(64).optional() }), msg);
    if (ctx.config.requireEmailVerification) {
      const v = await one<any>(ctx.db, 'SELECT email_verified_at FROM users WHERE id=$1', [conn.userId]);
      if (!v?.email_verified_at) throw forbidden('email_not_verified', 'Verify your email address first');
    }
    return chat.send(b.conversationId, conn.userId, b);
  });
  ctx.services.ws.set('typing', async (conn: any, msg: any) => {
    const b = parse(z.object({ conversationId: uuid, typing: z.boolean().default(true) }), msg);
    const k = `${conn.userId}:${b.conversationId}`;
    const now = Date.now();
    if (b.typing && (typingSeen.get(k) ?? 0) > now - 2000) return; // throttle
    typingSeen.set(k, now);
    if (typingSeen.size > 10000) typingSeen.clear();
    const conv = await chat.requireMember(b.conversationId, conn.userId);
    const others = (await chat.memberIds(conv.id)).filter(x => x !== conn.userId);
    const blocked: Set<string> = await ctx.services.relations.blockedAmong(conn.userId, others);
    ctx.hub.toUsers(others.filter(x => !blocked.has(x)), { type: 'typing', conversationId: conv.id, userId: conn.userId, typing: b.typing, ttlMs: TYPING_TTL_MS });
  });
  ctx.services.ws.set('message.read', async (conn: any, msg: any) => {
    const b = parse(z.object({ conversationId: uuid, messageId: z.number().int().nonnegative() }), msg);
    return { lastReadMessageId: await markRead(b.conversationId, conn.userId, b.messageId) };
  });
}
