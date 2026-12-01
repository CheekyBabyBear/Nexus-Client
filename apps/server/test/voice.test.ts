import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TokenVerifier, WebhookReceiver } from 'livekit-server-sdk';
import { startServer, register, http, connectWs, type Client } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

async function befriend(a: Client, b: Client) {
  const r = await a.req('POST', '/api/friends/requests', { username: b.username });
  await b.req('POST', `/api/friends/requests/${r.body.id}/accept`);
}

describe('voice authorization (the SFU itself is exercised by e2e/voice.e2e.mjs)', () => {
  it('mints a short-lived, room-scoped, audio-only token for members only', async () => {
    const a = await register(env.base);
    const eve = await register(env.base);
    const g = (await a.req('POST', '/api/groups', { name: 'Voice' })).body.group;
    const t = await a.req('POST', '/api/voice/token', { room: `group:${g.id}` });
    expect(t.status).toBe(200);
    const lk = env.server.ctx.config.livekit;
    const claims: any = await new TokenVerifier(lk.apiKey, lk.apiSecret).verify(t.body.token);
    expect(claims.sub).toBe(a.id);
    expect(claims.video).toMatchObject({ room: `group_${g.id}`, roomJoin: true, canPublishSources: ['microphone'], canPublishData: false });
    expect(claims.exp - claims.nbf).toBeLessThanOrEqual(lk.tokenTtlSec);
    expect((await eve.req('POST', '/api/voice/token', { room: `group:${g.id}` })).status).toBe(404);
    expect((await a.req('POST', '/api/voice/token', { room: 'host:whatever' })).status).toBe(400);
    expect((await a.req('GET', `/api/voice/rooms/group:${g.id}`)).body.participants).toEqual([]);
  });

  it('closed parties have no voice room', async () => {
    const a = await register(env.base);
    const p = (await a.req('POST', '/api/parties', { name: 'Short' })).body.party;
    expect((await a.req('POST', '/api/voice/token', { room: p.voiceRoom })).status).toBe(200);
    await a.req('POST', `/api/parties/${p.id}/close`);
    expect((await a.req('POST', '/api/voice/token', { room: p.voiceRoom })).status).toBe(404);
  });

  it('lists blocked identities so the client never plays their audio', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const c = await register(env.base);
    await befriend(a, b); await befriend(a, c);
    const g = (await a.req('POST', '/api/groups', { name: 'B and C' })).body.group;
    for (const u of [b, c]) {
      await a.req('POST', `/api/groups/${g.id}/members`, { userId: u.id });
    }
    await b.req('POST', '/api/blocks', { userId: c.id });
    expect((await b.req('POST', '/api/voice/token', { room: `group:${g.id}` })).body.blockedIdentities).toEqual([c.id]);
    expect((await c.req('POST', '/api/voice/token', { room: `group:${g.id}` })).body.blockedIdentities).toEqual([b.id]);
  });

  it('voice invitations to a party also add the friend to the party', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const stranger = await register(env.base);
    await befriend(a, b);
    const p = (await a.req('POST', '/api/parties', { name: 'Talk' })).body.party;
    expect((await a.req('POST', `/api/voice/rooms/${p.voiceRoom}/invites`, { userId: stranger.id })).status).toBe(403);
    const i = await a.req('POST', `/api/voice/rooms/${p.voiceRoom}/invites`, { userId: b.id });
    expect(i.status).toBe(201);
    const acc = await b.req('POST', `/api/invitations/${i.body.invitationId}/accept`);
    expect(acc.body.room).toBe(p.voiceRoom);
    expect((await b.req('POST', '/api/voice/token', { room: p.voiceRoom })).status).toBe(200);
  });

  it('moderation requires a higher role', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const g = (await a.req('POST', '/api/groups', { name: 'Mods' })).body.group;
    await a.req('POST', `/api/groups/${g.id}/members`, { userId: b.id });
    expect((await b.req('POST', `/api/voice/rooms/group:${g.id}/remove`, { userId: a.id })).status).toBe(403);
  });

  it('rejects unsigned or forged LiveKit webhooks', async () => {
    const body = JSON.stringify({ event: 'participant_joined', room: { name: 'group_x' }, participant: { identity: 'x' } });
    const r = await http(env.base, 'POST', '/api/voice/webhook', undefined, {});
    expect(r.status).toBe(401);
    const forged = await fetch(env.base + '/api/voice/webhook', { method: 'POST', headers: { 'content-type': 'application/webhook+json', authorization: 'Bearer nope' }, body });
    expect(forged.status).toBe(401);
    void WebhookReceiver;
  });

  it('private DM calls: only the two friends, rings the other one, ends on block', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const eve = await register(env.base);
    await befriend(a, b); await befriend(a, eve);
    const conv = (await a.req('POST', '/api/conversations/dm', { userId: b.id })).body;
    const convId = conv.conversationId;
    const room = `dm:${convId}`;
    const t = await a.req('POST', '/api/voice/token', { room });
    expect(t.status).toBe(200);
    const lk = env.server.ctx.config.livekit;
    const claims: any = await new TokenVerifier(lk.apiKey, lk.apiSecret).verify(t.body.token);
    expect(claims.video).toMatchObject({ room: `dm_${convId}`, canPublishSources: ['microphone'] });
    expect((await b.req('POST', '/api/voice/token', { room })).status).toBe(200);
    // A friend of one side is still not part of someone else's DM call.
    expect((await eve.req('POST', '/api/voice/token', { room })).status).toBe(404);
    expect((await eve.req('POST', `/api/voice/calls/${room}/ring`)).status).toBe(404);
    // Nobody can be invited into a private call.
    expect((await a.req('POST', `/api/voice/rooms/${room}/invites`, { userId: eve.id })).status).toBe(400);

    const bws = await connectWs(env.base, b);
    expect((await a.req('POST', `/api/voice/calls/${room}/ring`)).status).toBe(200);
    const ring = await bws.waitFor(e => e.type === 'call.ring');
    expect(ring).toMatchObject({ room, conversationId: convId, from: { id: a.id } });
    expect((await b.req('POST', `/api/voice/calls/${room}/end-ring`, { reason: 'declined' })).status).toBe(200);
    expect((await bws.waitFor(e => e.type === 'call.ended_ring')).reason).toBe('declined');
    bws.close();

    // Group rooms don't ring.
    const g = (await a.req('POST', '/api/groups', { name: 'G' })).body.group;
    expect((await a.req('POST', `/api/voice/calls/group:${g.id}/ring`)).status).toBe(400);

    await b.req('POST', '/api/blocks', { userId: a.id });
    expect((await a.req('POST', '/api/voice/token', { room })).status).toBe(404);
    expect((await b.req('POST', '/api/voice/token', { room })).status).toBe(404);
  });

  it('unfriending ends access to the DM call', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = (await a.req('POST', '/api/conversations/dm', { userId: b.id })).body;
    const room = `dm:${conv.conversationId}`;
    expect((await b.req('POST', '/api/voice/token', { room })).status).toBe(200);
    expect((await a.req('DELETE', `/api/friends/${b.id}`)).status).toBe(200);
    expect((await b.req('POST', '/api/voice/token', { room })).status).toBe(404);
  });
});
