import { createHmac } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { safeEqual } from '../../lib/crypto.js';
import { loadPublicUsers } from '../users/routes.js';

export interface MessageRow {
  id: number; conversation_id: string; sender_id: string | null; kind: string; body: string | null;
  attachment_key: string | null; attachment_w: number | null; attachment_h: number | null;
  client_id: string | null; created_at: string; deleted_at: string | null;
}

const MEDIA_TTL_SEC = 3600;

export function chatService(ctx: Ctx) {
  const sign = (key: string, exp: number) => createHmac('sha256', ctx.config.jwtSecret).update(`media:${key}:${exp}`).digest('base64url');

  const svc = {
    mediaUrl(key: string) {
      const exp = Math.floor(Date.now() / 1000 / 600) * 600 + MEDIA_TTL_SEC; // bucketed so URLs stay cacheable
      return `/media/${key}?exp=${exp}&sig=${sign(key, exp)}`;
    },
    verifyMedia(key: string, exp: number, sig: string) {
      return exp > Date.now() / 1000 && safeEqual(sign(key, exp), sig);
    },

    /** Throws 404 unless the user is a member of the conversation. */
    async requireMember(convId: string, userId: string, q: Queryable = ctx.db) {
      const row = await one<any>(q, `SELECT c.*, m.last_read_message_id FROM conversations c
        JOIN conversation_members m ON m.conversation_id=c.id AND m.user_id=$2 WHERE c.id=$1`, [convId, userId]);
      if (!row) throw notFound('conversation_not_found', 'Conversation not found');
      return row;
    },

    async memberIds(convId: string, q: Queryable = ctx.db): Promise<string[]> {
      return (await many<any>(q, 'SELECT user_id FROM conversation_members WHERE conversation_id=$1', [convId])).map(r => r.user_id);
    },

    async addMember(q: Queryable, convId: string, userId: string) {
      // Joiners start with everything already "read" so they don't get a wall of unread history.
      await q.query(`INSERT INTO conversation_members(conversation_id, user_id, last_read_message_id)
        VALUES ($1,$2, coalesce((SELECT max(id) FROM messages WHERE conversation_id=$1), 0)) ON CONFLICT DO NOTHING`, [convId, userId]);
    },
    async removeMember(q: Queryable, convId: string, userId: string) {
      await q.query('DELETE FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [convId, userId]);
    },

    async getOrCreateDm(a: string, b: string) {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      return tx(ctx.db, async (c) => {
        let conv = await one<any>(c, 'SELECT id FROM conversations WHERE dm_key=$1', [key]);
        if (!conv) {
          conv = await one<any>(c, `INSERT INTO conversations(kind, dm_key) VALUES ('dm',$1)
            ON CONFLICT (dm_key) DO UPDATE SET dm_key=EXCLUDED.dm_key RETURNING id`, [key]);
        }
        await c.query(`INSERT INTO conversation_members(conversation_id, user_id) VALUES ($1,$2),($1,$3) ON CONFLICT DO NOTHING`, [conv.id, a, b]);
        return conv.id as string;
      });
    },

    async serialize(rows: MessageRow[], viewerId: string) {
      const users = await loadPublicUsers(ctx, [...new Set(rows.map(r => r.sender_id).filter(Boolean) as string[])]);
      const blocked: Set<string> = ctx.services.relations
        ? await ctx.services.relations.blockedAmong(viewerId, [...users.keys()]) : new Set();
      return rows.map(r => {
        const hidden = !!r.sender_id && blocked.has(r.sender_id) && r.sender_id !== viewerId;
        const deleted = !!r.deleted_at;
        return {
          id: r.id, conversationId: r.conversation_id, kind: r.kind, createdAt: r.created_at, clientId: r.client_id,
          sender: r.sender_id ? users.get(r.sender_id) ?? null : null,
          deleted, hiddenBecauseBlocked: hidden,
          body: deleted || hidden ? null : r.body,
          image: !deleted && !hidden && r.attachment_key ? { url: svc.mediaUrl(r.attachment_key), width: r.attachment_w, height: r.attachment_h } : null,
        };
      });
    },

    /** Checks whether `senderId` may post to the conversation right now. */
    async assertCanSend(conv: any, senderId: string, q: Queryable = ctx.db) {
      if (conv.kind === 'dm') {
        const other = conv.dm_key.split(':').find((id: string) => id !== senderId);
        const rel = ctx.services.relations;
        if (rel && await rel.isBlockedEither(senderId, other, q)) throw forbidden('blocked', "You can't message this user");
        if (rel && !(await rel.areFriends(senderId, other, q))) throw forbidden('not_friends', 'You can only message friends');
      }
      if (conv.kind === 'party') {
        const p = await one<any>(q, 'SELECT status FROM parties WHERE id=$1', [conv.party_id]);
        if (p?.status !== 'open') throw forbidden('party_closed', 'This party has ended');
      }
    },

    async send(convId: string, senderId: string, input: { body?: string | null; clientId?: string; image?: { key: string; width: number; height: number } }) {
      const body = input.body?.trim() || null;
      if (!body && !input.image) throw badRequest('empty_message', 'Message is empty');
      if (body && body.length > 4000) throw badRequest('message_too_long', 'Message is too long');
      const conv = await svc.requireMember(convId, senderId);
      await svc.assertCanSend(conv, senderId);
      let row: MessageRow | null = null;
      try {
        row = await one<MessageRow>(ctx.db, `INSERT INTO messages(conversation_id, sender_id, kind, body, attachment_key, attachment_w, attachment_h, client_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [convId, senderId, input.image ? 'image' : 'text', body, input.image?.key ?? null, input.image?.width ?? null, input.image?.height ?? null, input.clientId ?? null]);
      } catch (e: any) {
        if (e?.code === '23505' && input.clientId) { // idempotent retry
          row = await one<MessageRow>(ctx.db, 'SELECT * FROM messages WHERE conversation_id=$1 AND sender_id=$2 AND client_id=$3', [convId, senderId, input.clientId]);
          return (await svc.serialize([row!], senderId))[0];
        }
        throw e;
      }
      await ctx.db.query('UPDATE conversations SET last_message_at=now() WHERE id=$1', [convId]);
      await ctx.db.query('UPDATE conversation_members SET last_read_message_id=$3 WHERE conversation_id=$1 AND user_id=$2', [convId, senderId, row!.id]);
      await svc.fanOut(conv, row!, senderId);
      return (await svc.serialize([row!], senderId))[0];
    },

    /** Deliver a new message to members, skipping anyone who has blocked the sender. */
    async fanOut(conv: any, row: MessageRow, senderId: string) {
      const members = await svc.memberIds(conv.id);
      const others = members.filter(m => m !== senderId);
      const blocked: Set<string> = ctx.services.relations ? await ctx.services.relations.blockedAmong(senderId, others) : new Set();
      const recipients = others.filter(m => !blocked.has(m));
      const [msgForOthers] = await svc.serialize([row], recipients[0] ?? senderId);
      ctx.hub.toUsers([senderId], { type: 'message.new', message: (await svc.serialize([row], senderId))[0] });
      ctx.hub.toUsers(recipients, { type: 'message.new', message: msgForOthers });
      const muted = new Set((await many<any>(ctx.db, 'SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND muted', [conv.id])).map(r => r.user_id));
      const notifyIds = recipients.filter(id => !muted.has(id));
      if (notifyIds.length && ctx.services.notifyMany) {
        const sender = msgForOthers.sender;
        const title = conv.kind === 'dm' ? `${sender?.displayName ?? 'Someone'}` : `${sender?.displayName ?? 'Someone'} in ${await svc.title(conv)}`;
        await ctx.services.notifyMany(notifyIds, {
          kind: conv.kind === 'dm' ? 'message' : 'group_message', title,
          body: row.kind === 'image' ? 'Sent an image' : (row.body ?? '').slice(0, 140),
          actorId: senderId, ref: { conversationId: conv.id }, collapseKey: `conv:${conv.id}`,
        });
      }
    },

    async title(conv: any): Promise<string> {
      if (conv.kind === 'group') return (await one<any>(ctx.db, 'SELECT name FROM groups WHERE id=$1', [conv.group_id]))?.name ?? 'group';
      if (conv.kind === 'party') return (await one<any>(ctx.db, 'SELECT name FROM parties WHERE id=$1', [conv.party_id]))?.name ?? 'party';
      return 'Direct message';
    },

    async systemMessage(convId: string, body: string) {
      const row = await one<MessageRow>(ctx.db, `INSERT INTO messages(conversation_id, kind, body) VALUES ($1,'system',$2) RETURNING *`, [convId, body]);
      const members = await svc.memberIds(convId);
      const [m] = await svc.serialize([row!], members[0] ?? '');
      ctx.hub.toUsers(members, { type: 'message.new', message: m });
    },
  };
  return svc;
}

export type ChatService = ReturnType<typeof chatService>;
