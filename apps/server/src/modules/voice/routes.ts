import type { FastifyInstance } from 'fastify';
import { AccessToken, RoomServiceClient, WebhookReceiver, TrackSource } from 'livekit-server-sdk';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js';
import { one, many, tx, type Queryable } from '../../db.js';
import { makeGuards } from '../auth/tokens.js';
import { loadPublicUsers } from '../users/routes.js';

const roomRe = /^(group|party|dm):[0-9a-f-]{36}$/;
const RING_TTL_MS = 45_000;
const rank: Record<string, number> = { owner: 3, admin: 2, member: 1 };
const VOICE_INVITE_TTL_SEC = 15 * 60;

/** NEXUS room id ("group:<uuid>") ⇄ LiveKit room name ("group_<uuid>"). */
export const lkName = (room: string) => room.replace(':', '_');
export const fromLk = (name: string) => name.replace('_', ':');

/**
 * Voice chat runs on a dedicated LiveKit SFU (with its embedded TURN server).
 * This module never touches media: it authorizes joins by minting short-lived room tokens
 * after checking membership, tracks who is connected via LiveKit webhooks, and exposes
 * moderation. The Windows gaming host is not involved at all.
 */
export async function voiceRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const lk = ctx.config.livekit;
  const httpUrl = lk.url.replace(/^ws/, 'http');
  const rooms = new RoomServiceClient(httpUrl, lk.apiKey, lk.apiSecret);
  const receiver = new WebhookReceiver(lk.apiKey, lk.apiSecret);
  ctx.services.livekitRooms = rooms;

  // ---- private DM calls ("dm:<conversationId>") ------------------------------------
  // A DM call room holds exactly the two people in the conversation, and only while they are
  // still friends and neither has blocked the other. Groups/parties keep their own checks.
  async function dmPair(convId: string): Promise<[string, string] | null> {
    const c = await one<any>(ctx.db, `SELECT dm_key FROM conversations WHERE id=$1 AND kind='dm'`, [convId]);
    return c?.dm_key ? c.dm_key.split(':') as [string, string] : null;
  }
  async function dmCallAllowed(convId: string, userId: string) {
    const pair = await dmPair(convId);
    if (!pair || !pair.includes(userId)) return null;
    const other = pair.find(x => x !== userId)!;
    const rel = ctx.services.relations;
    if (await rel.isBlockedEither(userId, other) || !(await rel.areFriends(userId, other))) return null;
    return { pair, other };
  }
  const baseMember = ctx.services.roomMember;
  ctx.services.roomMember = async (room: string, userId: string) => {
    const [kind, id] = room.split(':');
    if (kind !== 'dm') return baseMember(room, userId);
    if (!/^[0-9a-f-]{36}$/.test(id ?? '')) return null;
    return (await dmCallAllowed(id, userId)) ? { kind: 'dm', id, role: 'member' } : null;
  };
  const baseMemberIds = ctx.services.roomMemberIds;
  ctx.services.roomMemberIds = async (room: string) => {
    const [kind, id] = room.split(':');
    if (kind !== 'dm') return baseMemberIds(room);
    return (await dmPair(id)) ?? [];
  };

  async function requireRoom(room: string, userId: string) {
    if (!roomRe.test(room)) throw badRequest('invalid_room', 'Invalid room');
    const m = await ctx.services.roomMember(room, userId);
    if (!m) throw notFound('room_not_found', 'Voice room not found');
    return m as { kind: string; id: string; role: string };
  }

  async function participants(room: string) {
    const rows = await many<any>(ctx.db, 'SELECT user_id, joined_at FROM voice_participants WHERE room=$1 ORDER BY joined_at', [room]);
    const users = await loadPublicUsers(ctx, rows.map(r => r.user_id));
    return rows.map(r => ({ ...users.get(r.user_id), joinedAt: r.joined_at }));
  }
  ctx.services.voiceRoomState = async (room: string) => ({ room, participants: await participants(room) });
  ctx.services.voiceRoomOf = async (userId: string) =>
    (await one<any>(ctx.db, 'SELECT room FROM voice_participants WHERE user_id=$1 ORDER BY joined_at DESC LIMIT 1', [userId]))?.room ?? null;

  async function broadcast(room: string) {
    const ids = await ctx.services.roomMemberIds(room);
    ctx.hub.toUsers(ids, { type: 'voice.room', room, participants: await participants(room) });
  }

  async function setParticipant(room: string, userId: string, joined: boolean) {
    if (joined) {
      // Being in one voice room at a time keeps presence honest; LiveKit allows more, the UI doesn't.
      await ctx.db.query('INSERT INTO voice_participants(room, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [room, userId]);
    } else {
      await ctx.db.query('DELETE FROM voice_participants WHERE room=$1 AND user_id=$2', [room, userId]);
    }
    await broadcast(room);
    await ctx.services.onVoiceChanged?.(userId);
  }

  // ---- token -------------------------------------------------------------------
  app.post('/api/voice/token', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const b = parse(z.object({ room: z.string().max(60) }), req.body);
    const m = await requireRoom(b.room, req.user!.id);
    const u = await one<any>(ctx.db, 'SELECT username, display_name, avatar_key FROM users WHERE id=$1', [req.user!.id]);
    const at = new AccessToken(lk.apiKey, lk.apiSecret, {
      identity: req.user!.id,
      name: u.display_name,
      ttl: lk.tokenTtlSec,
      metadata: JSON.stringify({ username: u.username, avatarUrl: ctx.services.uploads.url(u.avatar_key), role: m.role }),
    });
    at.addGrant({
      room: lkName(b.room), roomJoin: true,
      canPublish: true, canPublishSources: [TrackSource.MICROPHONE],
      canSubscribe: true, canPublishData: false, canUpdateOwnMetadata: false,
    });
    // People you blocked (or who blocked you) in the same room: tell the client so it can unsubscribe from them.
    const others = await ctx.services.roomMemberIds(b.room) as string[];
    const blocked = await ctx.services.relations.blockedAmong(req.user!.id, others.filter(o => o !== req.user!.id));
    return { url: lk.url, token: await at.toJwt(), room: b.room, livekitRoom: lkName(b.room), blockedIdentities: [...blocked] };
  });

  app.get('/api/voice/rooms/:room', { preHandler: requireAuth }, async (req) => {
    const { room } = req.params as { room: string };
    await requireRoom(room, req.user!.id);
    return { room, participants: await participants(room) };
  });

  // ---- moderation (owner/admin over lower roles) ------------------------------------
  async function moderate(room: string, actor: string, target: string) {
    const me = await requireRoom(room, actor);
    const them = await ctx.services.roomMember(room, target);
    if (!them) throw notFound('member_not_found', 'Not in this room');
    if (rank[me.role] < rank.admin || rank[them.role] >= rank[me.role]) throw forbidden('insufficient_role', 'You can only moderate members below your role');
  }

  app.post('/api/voice/rooms/:room/mute', { preHandler: requireAuth }, async (req) => {
    const { room } = req.params as { room: string };
    const b = parse(z.object({ userId: uuid }), req.body);
    await moderate(room, req.user!.id, b.userId);
    const p = await rooms.getParticipant(lkName(room), b.userId).catch(() => null);
    const mic = p?.tracks.find(t => t.source === TrackSource.MICROPHONE);
    if (!mic) throw notFound('not_in_voice', 'That user is not speaking in this room');
    await rooms.mutePublishedTrack(lkName(room), b.userId, mic.sid, true);
    ctx.hub.toUsers([b.userId], { type: 'voice.moderated', room, action: 'muted', by: req.user!.id });
    return { ok: true };
  });

  app.post('/api/voice/rooms/:room/remove', { preHandler: requireAuth }, async (req) => {
    const { room } = req.params as { room: string };
    const b = parse(z.object({ userId: uuid }), req.body);
    await moderate(room, req.user!.id, b.userId);
    await rooms.removeParticipant(lkName(room), b.userId).catch(() => {});
    await setParticipant(room, b.userId, false);
    ctx.hub.toUsers([b.userId], { type: 'voice.moderated', room, action: 'removed', by: req.user!.id });
    return { ok: true };
  });

  // ---- ringing for DM calls ----------------------------------------------------
  // Ringing is a realtime nudge only; joining still goes through /api/voice/token and its checks.
  const ringing = new Map<string, { from: string; to: string; at: number }>();
  async function requireDmCall(room: string, userId: string) {
    const m = await requireRoom(room, userId);
    if (m.kind !== 'dm') throw badRequest('not_a_call', 'Only direct-message calls ring');
    const ok = await dmCallAllowed(m.id, userId);
    if (!ok) throw notFound('room_not_found', 'Voice room not found');
    return ok;
  }
  app.post('/api/voice/calls/:room/ring', { preHandler: requireAuth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { room } = req.params as { room: string };
    const { other } = await requireDmCall(room, req.user!.id);
    ringing.set(room, { from: req.user!.id, to: other, at: Date.now() });
    const [caller] = await loadPublicUsers(ctx, [req.user!.id]).then(m => [...m.values()]);
    ctx.hub.toUsers([other], { type: 'call.ring', room, conversationId: room.slice(3), from: caller, expiresInMs: RING_TTL_MS });
    return { ok: true, ringingMs: RING_TTL_MS };
  });
  // The callee declines, or the caller cancels before it's picked up.
  app.post('/api/voice/calls/:room/end-ring', { preHandler: requireAuth }, async (req) => {
    const { room } = req.params as { room: string };
    const b = parse(z.object({ reason: z.enum(['declined', 'cancelled', 'missed']).default('declined') }), req.body ?? {});
    const { other } = await requireDmCall(room, req.user!.id);
    ringing.delete(room);
    ctx.hub.toUsers([other, req.user!.id], { type: 'call.ended_ring', room, by: req.user!.id, reason: b.reason });
    return { ok: true };
  });
  ctx.services.callRinging = (room: string) => {
    const r = ringing.get(room);
    if (r && Date.now() - r.at > RING_TTL_MS) { ringing.delete(room); return null; }
    return r ?? null;
  };

  // ---- voice invitations -------------------------------------------------------
  ctx.services.invitations.register('voice', {
    async accept(c: Queryable, i: any) {
      const [kind, id] = i.voice_room.split(':');
      if (kind === 'party') {
        const p = await one<any>(c, 'SELECT status FROM parties WHERE id=$1', [id]);
        if (p?.status !== 'open') throw badRequest('party_closed', 'This party has ended');
        // Accepting a party voice invite also joins the party.
        await c.query(`INSERT INTO party_members(party_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, i.to_id]);
        const conv = await one<any>(c, 'SELECT id FROM conversations WHERE party_id=$1', [id]);
        await ctx.services.chat.addMember(c, conv.id, i.to_id);
      } else if (!(await one(c, 'SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2', [id, i.to_id]))) {
        throw forbidden('not_member', 'Join the group first');
      }
      return { room: i.voice_room };
    },
    async afterAccept(i: any) {
      const [kind, id] = i.voice_room.split(':');
      ctx.hub.toUsers(await ctx.services.roomMemberIds(i.voice_room), { type: `${kind}.changed`, id });
    },
    async describe(i: any) {
      const [kind, id] = i.voice_room.split(':');
      const name = (await one<any>(ctx.db, `SELECT name FROM ${kind === 'group' ? 'groups' : 'parties'} WHERE id=$1`, [id]))?.name;
      return { title: `Join voice chat in ${name ?? kind}`, target: { type: 'voice', room: i.voice_room, name } };
    },
  });

  app.post('/api/voice/rooms/:room/invites', { preHandler: requireAuth, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { room } = req.params as { room: string };
    const b = parse(z.object({ userId: uuid }), req.body);
    const me = await requireRoom(room, req.user!.id);
    if (me.kind === 'dm') throw badRequest('private_call', 'Direct-message calls are just for the two of you');
    const targetMember = await ctx.services.roomMember(room, b.userId);
    if (me.kind === 'group' && !targetMember) throw forbidden('not_member', 'Invite them to the group first');
    if (!targetMember && !(await ctx.services.relations.areFriends(req.user!.id, b.userId))) throw forbidden('not_friends', 'You can only invite friends');
    const inv: any = await tx(ctx.db, (c) => ctx.services.invitations.create(c, { kind: 'voice', fromId: req.user!.id, toId: b.userId, voiceRoom: room, ttlSec: VOICE_INVITE_TTL_SEC }));
    await ctx.services.invitations.announce(inv, req.user!.username);
    reply.code(201);
    return { invitationId: inv.id };
  });

  // ---- LiveKit webhooks --------------------------------------------------------
  app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser(['application/webhook+json', 'application/json'], { parseAs: 'string' }, (_req, body, done) => done(null, body));
    scoped.post('/api/voice/webhook', async (req) => {
      let ev;
      try {
        ev = await receiver.receive(req.body as string, req.headers.authorization);
      } catch {
        throw unauthorized('invalid_webhook', 'Invalid webhook signature');
      }
      const room = ev.room?.name ? fromLk(ev.room.name) : null;
      const identity = ev.participant?.identity;
      if (!room || !roomRe.test(room)) return { ok: true };
      if (ev.event === 'participant_joined' && identity) {
        // Defence in depth: a valid token could outlive a removal by a few minutes.
        if (!(await ctx.services.roomMember(room, identity))) { await rooms.removeParticipant(ev.room!.name, identity).catch(() => {}); return { ok: true }; }
        await setParticipant(room, identity, true);
        if (room.startsWith('dm:') && ringing.get(room)?.to === identity) {
          const r = ringing.get(room)!; ringing.delete(room);
          ctx.hub.toUsers([r.from, r.to], { type: 'call.ended_ring', room, by: identity, reason: 'answered' });
        }
      } else if (ev.event === 'participant_left' && identity) {
        await setParticipant(room, identity, false);
      } else if (ev.event === 'room_finished') {
        const left = await many<any>(ctx.db, 'DELETE FROM voice_participants WHERE room=$1 RETURNING user_id', [room]);
        await broadcast(room);
        for (const l of left) await ctx.services.onVoiceChanged?.(l.user_id);
      }
      return { ok: true };
    });
  });

  // ---- membership hooks ----------------------------------------------------------
  const prevRemoved = ctx.services.onRoomMemberRemoved;
  ctx.services.onRoomMemberRemoved = async (room: string, userId: string) => {
    await prevRemoved?.(room, userId);
    await rooms.removeParticipant(lkName(room), userId).catch(() => {});
    if (await one(ctx.db, 'DELETE FROM voice_participants WHERE room=$1 AND user_id=$2 RETURNING 1', [room, userId])) {
      await broadcast(room);
      await ctx.services.onVoiceChanged?.(userId);
    }
  };
  const prevClosed = ctx.services.onRoomClosed;
  ctx.services.onRoomClosed = async (room: string) => {
    await prevClosed?.(room);
    await rooms.deleteRoom(lkName(room)).catch(() => {});
    const left = await many<any>(ctx.db, 'DELETE FROM voice_participants WHERE room=$1 RETURNING user_id', [room]);
    for (const l of left) await ctx.services.onVoiceChanged?.(l.user_id);
  };
  const prevBlocked = ctx.services.onBlocked;
  ctx.services.onBlocked = async (a: string, b: string) => {
    await prevBlocked?.(a, b);
    // Tell both clients so they stop subscribing to each other's audio immediately.
    ctx.hub.toUsers([a], { type: 'voice.block', userId: b });
    ctx.hub.toUsers([b], { type: 'voice.block', userId: a });
    await endDmCall(a, b);
  };

  /** Hang up a DM call between two users (after a block or unfriend). */
  async function endDmCall(a: string, b: string) {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const c = await one<any>(ctx.db, 'SELECT id FROM conversations WHERE dm_key=$1', [key]);
    if (!c) return;
    const room = `dm:${c.id}`;
    ringing.delete(room);
    await ctx.services.onRoomClosed(room);
    await broadcast(room);
  }
  const prevUnfriended = ctx.services.onUnfriended;
  ctx.services.onUnfriended = async (a: string, b: string) => { await prevUnfriended?.(a, b); await endDmCall(a, b); };

  // Periodic reconciliation with the SFU in case a webhook was missed.
  const reconcile = async () => {
    try {
      const live = await rooms.listRooms();
      const liveNames = new Set(live.map(r => fromLk(r.name)));
      const known = await many<any>(ctx.db, 'SELECT DISTINCT room FROM voice_participants');
      for (const k of known) if (!liveNames.has(k.room)) {
        const left = await many<any>(ctx.db, 'DELETE FROM voice_participants WHERE room=$1 RETURNING user_id', [k.room]);
        await broadcast(k.room);
        for (const l of left) await ctx.services.onVoiceChanged?.(l.user_id);
      }
      for (const r of live) {
        const room = fromLk(r.name);
        if (!roomRe.test(room)) continue;
        const ps = await rooms.listParticipants(r.name);
        const ids = new Set(ps.map(p => p.identity));
        const rows = await many<any>(ctx.db, 'SELECT user_id FROM voice_participants WHERE room=$1', [room]);
        let changed = false;
        for (const row of rows) if (!ids.has(row.user_id)) { await ctx.db.query('DELETE FROM voice_participants WHERE room=$1 AND user_id=$2', [room, row.user_id]); changed = true; }
        for (const id of ids) if (!rows.some(x => x.user_id === id) && await ctx.services.roomMember(room, id)) {
          await ctx.db.query('INSERT INTO voice_participants(room,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [room, id]); changed = true;
        }
        if (changed) await broadcast(room);
      }
    } catch { /* SFU unreachable; try again later */ }
  };
  if (!ctx.config.isTest) {
    const t = setInterval(reconcile, 60_000);
    ctx.services.onStop(() => clearInterval(t));
  }
  ctx.services.voiceReconcile = reconcile;
}
