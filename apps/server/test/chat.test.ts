import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import sharp from 'sharp';
import { startServer, register, connectWs, type Client } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

async function befriend(a: Client, b: Client) {
  const r = await a.req('POST', '/api/friends/requests', { username: b.username });
  await b.req('POST', `/api/friends/requests/${r.body.id}/accept`);
}
async function dm(a: Client, b: Client) {
  return (await a.req('POST', '/api/conversations/dm', { userId: b.id })).body.conversationId as string;
}

describe('private messages', () => {
  it('only friends can start a DM; history, unread counts and read receipts work', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    expect((await a.req('POST', '/api/conversations/dm', { userId: b.id })).status).toBe(403);
    await befriend(a, b);
    const conv = await dm(a, b);
    expect(await dm(b, a)).toBe(conv); // same conversation either way
    const bws = await connectWs(env.base, b);
    const sent = await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'gg 🎮 wp', clientId: 'c1' });
    expect(sent.status).toBe(201);
    const ev = await bws.waitFor(e => e.type === 'message.new');
    expect(ev.message.body).toBe('gg 🎮 wp');
    expect(ev.message.sender.username).toBe(a.username);
    // idempotent retry with the same clientId
    const retry = await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'gg 🎮 wp', clientId: 'c1' });
    expect(retry.body.message.id).toBe(sent.body.message.id);

    const list = await b.req('GET', '/api/conversations');
    const c = list.body.conversations.find((x: any) => x.id === conv);
    expect(c.unread).toBe(1);
    expect(c.user.username).toBe(a.username);
    expect(c.lastMessage.body).toBe('gg 🎮 wp');

    const aws = await connectWs(env.base, a);
    await b.req('POST', `/api/conversations/${conv}/read`, { messageId: sent.body.message.id });
    const receipt = await aws.waitFor(e => e.type === 'receipt');
    expect(receipt.userId).toBe(b.id);
    expect((await b.req('GET', '/api/conversations')).body.conversations.find((x: any) => x.id === conv).unread).toBe(0);
    const hist = await b.req('GET', `/api/conversations/${conv}/messages`);
    expect(hist.body.messages.map((m: any) => m.body)).toEqual(['gg 🎮 wp']);
    expect(hist.body.messages[0].createdAt).toBeTruthy();
    bws.close(); aws.close();
  });

  it('read receipts are not shared when disabled', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    await b.req('PATCH', '/api/me/settings', { readReceipts: false });
    const m = await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'hi' });
    await b.req('POST', `/api/conversations/${conv}/read`, { messageId: m.body.message.id });
    const hist = await a.req('GET', `/api/conversations/${conv}/messages`);
    expect(hist.body.readBy).toEqual([]);
  });

  it('typing indicators and sending over the websocket', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    const aws = await connectWs(env.base, a);
    const bws = await connectWs(env.base, b);
    await aws.send('typing', { conversationId: conv });
    const t = await bws.waitFor(e => e.type === 'typing');
    expect(t.userId).toBe(a.id);
    const ack = await aws.send('message.send', { conversationId: conv, body: 'via ws' });
    expect(ack.ok).toBe(true);
    expect((await bws.waitFor(e => e.type === 'message.new' && e.message.body === 'via ws')).message.sender.id).toBe(a.id);
    aws.close(); bws.close();
  });

  it('outsiders cannot read, post to or type in a conversation', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const eve = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'private' });
    expect((await eve.req('GET', `/api/conversations/${conv}/messages`)).status).toBe(404);
    expect((await eve.req('POST', `/api/conversations/${conv}/messages`, { body: 'hi' })).status).toBe(404);
    const ews = await connectWs(env.base, eve);
    expect((await ews.send('typing', { conversationId: conv })).ok).toBe(false);
    expect((await ews.send('message.send', { conversationId: conv, body: 'x' })).ok).toBe(false);
    ews.close();
  });

  it('blocking stops DMs in both directions', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    await a.req('POST', '/api/blocks', { userId: b.id });
    expect((await b.req('POST', `/api/conversations/${conv}/messages`, { body: 'hey' })).status).toBe(403);
    expect((await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'hey' })).status).toBe(403);
  });

  it('deletes own messages only', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    const m = await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'oops' });
    expect((await b.req('DELETE', `/api/messages/${m.body.message.id}`)).status).toBe(403);
    expect((await a.req('DELETE', `/api/messages/${m.body.message.id}`)).status).toBe(200);
    const hist = await b.req('GET', `/api/conversations/${conv}/messages`);
    expect(hist.body.messages[0]).toMatchObject({ deleted: true, body: null });
  });

  it('shares images through signed URLs only', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = await dm(a, b);
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#76b900' } }).png().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'x.png');
    const r = await fetch(`${env.base}/api/conversations/${conv}/images`, { method: 'POST', headers: { authorization: `Bearer ${a.token}` }, body: form });
    expect(r.status).toBe(201);
    const { message } = await r.json() as any;
    expect(message.kind).toBe('image');
    expect((await fetch(env.base + message.image.url)).status).toBe(200);
    const unsigned = message.image.url.split('?')[0];
    expect((await fetch(env.base + unsigned)).status).toBe(404);
    expect((await fetch(env.base + message.image.url.replace(/sig=[^&]+/, 'sig=forged'))).status).toBe(404);
  });
});

describe('groups', () => {
  it('creates a group, invites a friend, chats, and enforces roles', async () => {
    const owner = await register(env.base);
    const friend = await register(env.base);
    const stranger = await register(env.base);
    await befriend(owner, friend);
    const g = (await owner.req('POST', '/api/groups', { name: 'Friday Night Squad' })).body.group;
    expect(g.myRole).toBe('owner');
    // can't invite non-friends
    expect((await owner.req('POST', `/api/groups/${g.id}/invites`, { userId: stranger.id })).status).toBe(403);
    const fws = await connectWs(env.base, friend);
    const i = await owner.req('POST', `/api/groups/${g.id}/invites`, { userId: friend.id });
    expect(i.status).toBe(201);
    const invEv = await fws.waitFor(e => e.type === 'invitation.new');
    expect(invEv.invitation.kind).toBe('group');
    expect((await friend.req('GET', '/api/invitations')).body.incoming).toHaveLength(1);
    // only the invitee can accept
    expect((await stranger.req('POST', `/api/invitations/${i.body.invitationId}/accept`)).status).toBe(404);
    expect((await friend.req('POST', `/api/invitations/${i.body.invitationId}/accept`)).status).toBe(200);
    expect((await friend.req('POST', `/api/invitations/${i.body.invitationId}/accept`)).status).toBe(409);

    const detail = (await friend.req('GET', `/api/groups/${g.id}`)).body.group;
    expect(detail.members.map((m: any) => m.role).sort()).toEqual(['member', 'owner']);
    expect((await stranger.req('GET', `/api/groups/${g.id}`)).status).toBe(404);

    await owner.req('POST', `/api/conversations/${g.conversationId}/messages`, { body: 'welcome!' });
    const ev = await fws.waitFor(e => e.type === 'message.new' && e.message.body === 'welcome!');
    expect(ev.message.conversationId).toBe(g.conversationId);
    expect((await stranger.req('GET', `/api/conversations/${g.conversationId}/messages`)).status).toBe(404);

    // member can't rename or kick; owner can promote; admin can't kick owner
    expect((await friend.req('PATCH', `/api/groups/${g.id}`, { name: 'Mine now' })).status).toBe(403);
    expect((await friend.req('DELETE', `/api/groups/${g.id}/members/${owner.id}`)).status).toBe(403);
    expect((await owner.req('PATCH', `/api/groups/${g.id}/members/${friend.id}`, { role: 'admin' })).status).toBe(200);
    expect((await friend.req('PATCH', `/api/groups/${g.id}`, { name: 'Renamed' })).status).toBe(200);
    expect((await friend.req('DELETE', `/api/groups/${g.id}/members/${owner.id}`)).status).toBe(403);
    // owner removes the admin → they lose access to the chat immediately
    expect((await owner.req('DELETE', `/api/groups/${g.id}/members/${friend.id}`)).status).toBe(200);
    expect((await friend.req('GET', `/api/conversations/${g.conversationId}/messages`)).status).toBe(404);
    fws.close();
  });

  it('ownership passes on when the owner leaves; the last member leaving deletes the group', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const g = (await a.req('POST', '/api/groups', { name: 'Crew' })).body.group;
    const i = await a.req('POST', `/api/groups/${g.id}/invites`, { userId: b.id });
    await b.req('POST', `/api/invitations/${i.body.invitationId}/accept`);
    expect((await a.req('POST', `/api/groups/${g.id}/leave`)).body.newOwner).toBe(b.id);
    expect((await b.req('GET', `/api/groups/${g.id}`)).body.group.myRole).toBe('owner');
    expect((await b.req('POST', `/api/groups/${g.id}/leave`)).body.emptied).toBe(true);
    expect((await env.db.query('SELECT 1 FROM groups WHERE id=$1', [g.id])).rowCount).toBe(0);
  });

  it('members can be blocked from inviting', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const c = await register(env.base);
    await befriend(a, b); await befriend(b, c);
    const g = (await a.req('POST', '/api/groups', { name: 'Strict' })).body.group;
    await a.req('PATCH', `/api/groups/${g.id}`, { membersCanInvite: false });
    const i = await a.req('POST', `/api/groups/${g.id}/invites`, { userId: b.id });
    await b.req('POST', `/api/invitations/${i.body.invitationId}/accept`);
    expect((await b.req('POST', `/api/groups/${g.id}/invites`, { userId: c.id })).status).toBe(403);
  });

  it('group messages from someone you blocked are hidden from you', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const c = await register(env.base);
    await befriend(a, b); await befriend(a, c);
    const g = (await a.req('POST', '/api/groups', { name: 'Mixed' })).body.group;
    for (const u of [b, c]) {
      const i = await a.req('POST', `/api/groups/${g.id}/invites`, { userId: u.id });
      await u.req('POST', `/api/invitations/${i.body.invitationId}/accept`);
    }
    await c.req('POST', '/api/blocks', { userId: b.id });
    await b.req('POST', `/api/conversations/${g.conversationId}/messages`, { body: 'from b' });
    const seenByC = (await c.req('GET', `/api/conversations/${g.conversationId}/messages`)).body.messages.find((m: any) => m.sender?.id === b.id);
    expect(seenByC).toMatchObject({ hiddenBecauseBlocked: true, body: null });
    const seenByA = (await a.req('GET', `/api/conversations/${g.conversationId}/messages`)).body.messages.find((m: any) => m.sender?.id === b.id);
    expect(seenByA.body).toBe('from b');
  });
});

describe('parties', () => {
  it('creates a party, invites, declines, chats, and closes', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const c = await register(env.base);
    await befriend(a, b); await befriend(a, c);
    const p = (await a.req('POST', '/api/parties', { name: 'Rocket League tonight' })).body.party;
    expect(p.voiceRoom).toBe(`party:${p.id}`);
    const ib = await a.req('POST', `/api/parties/${p.id}/invites`, { userId: b.id });
    const ic = await a.req('POST', `/api/parties/${p.id}/invites`, { userId: c.id });
    expect((await b.req('POST', `/api/invitations/${ib.body.invitationId}/accept`)).body.partyId).toBe(p.id);
    expect((await c.req('POST', `/api/invitations/${ic.body.invitationId}/decline`)).status).toBe(200);
    const d = (await b.req('GET', `/api/parties/${p.id}`)).body.party;
    expect(d.members.map((m: any) => m.username).sort()).toEqual([a.username, b.username].sort());
    expect((await c.req('GET', `/api/parties/${p.id}`)).status).toBe(404);
    await b.req('POST', `/api/conversations/${p.conversationId}/messages`, { body: 'ready?' });
    expect((await b.req('POST', `/api/parties/${p.id}/close`)).status).toBe(403);
    expect((await a.req('POST', `/api/parties/${p.id}/close`)).status).toBe(200);
    expect((await b.req('POST', `/api/conversations/${p.conversationId}/messages`, { body: 'hello?' })).status).toBe(403);
    expect((await b.req('GET', '/api/parties')).body.parties).toHaveLength(0);
  });

  it('invitations expire', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const p = (await a.req('POST', '/api/parties', { name: 'Late' })).body.party;
    const i = await a.req('POST', `/api/parties/${p.id}/invites`, { userId: b.id });
    await env.db.query(`UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id=$1`, [i.body.invitationId]);
    expect((await b.req('POST', `/api/invitations/${i.body.invitationId}/accept`)).body.error).toBe('invitation_expired');
  });

  it('account deletion hands over groups and keeps messages as from a deleted user', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const g = (await a.req('POST', '/api/groups', { name: 'Legacy' })).body.group;
    const i = await a.req('POST', `/api/groups/${g.id}/invites`, { userId: b.id });
    await b.req('POST', `/api/invitations/${i.body.invitationId}/accept`);
    await a.req('POST', `/api/conversations/${g.conversationId}/messages`, { body: 'bye' });
    expect((await a.req('DELETE', '/api/account', { password: 'correct horse battery', confirm: 'DELETE' })).status).toBe(200);
    expect((await b.req('GET', `/api/groups/${g.id}`)).body.group.myRole).toBe('owner');
    const msgs = (await b.req('GET', `/api/conversations/${g.conversationId}/messages`)).body.messages;
    expect(msgs.find((m: any) => m.body === 'bye').sender).toBeNull();
  });
});
