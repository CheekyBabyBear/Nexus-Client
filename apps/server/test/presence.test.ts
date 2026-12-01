import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, register, connectWs, sleep, type Client } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

async function befriend(a: Client, b: Client) {
  const r = await a.req('POST', '/api/friends/requests', { username: b.username });
  await b.req('POST', `/api/friends/requests/${r.body.id}/accept`);
}
const friendStatus = async (viewer: Client, target: Client) =>
  (await viewer.req('GET', '/api/friends')).body.friends.find((f: any) => f.id === target.id)?.presence;

describe('presence', () => {
  it('goes online with a websocket, offline when it closes, and friends get pushed updates', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const bws = await connectWs(env.base, b);
    expect((await friendStatus(b, a)).status).toBe('offline');
    const aws = await connectWs(env.base, a);
    const ev = await bws.waitFor(e => e.type === 'presence' && e.userId === a.id && e.presence.status === 'online');
    expect(ev.presence.status).toBe('online');
    expect((await friendStatus(b, a)).status).toBe('online');
    aws.close();
    await bws.waitFor(e => e.type === 'presence' && e.userId === a.id && e.presence.status === 'offline');
    bws.close();
  });

  it('supports away, do not disturb, idle and invisible', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const aws = await connectWs(env.base, a);
    await sleep(100);
    await a.req('PATCH', '/api/presence', { status: 'dnd' });
    await sleep(50);
    expect((await friendStatus(b, a)).status).toBe('dnd');
    await a.req('PATCH', '/api/presence', { status: 'online' });
    await aws.send('presence.idle', { idle: true });
    expect((await friendStatus(b, a)).status).toBe('away');
    await a.req('PATCH', '/api/presence', { status: 'invisible' });
    expect((await friendStatus(b, a)).status).toBe('offline');
    expect((await a.req('GET', '/api/presence/me')).body.presence.manualStatus).toBe('invisible');
    aws.close();
  });

  it('hides presence from non-friends by default and from everyone when set to nobody', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const stranger = await register(env.base);
    await befriend(a, b);
    const aws = await connectWs(env.base, a);
    await sleep(100);
    expect((await stranger.req('GET', `/api/users/${a.username}`)).body.presence.status).toBe('offline');
    expect((await b.req('GET', `/api/users/${a.username}`)).body.presence.status).toBe('online');
    await a.req('PATCH', '/api/me/settings', { presenceVisibility: 'nobody' });
    expect((await friendStatus(b, a)).status).toBe('offline');
    await a.req('PATCH', '/api/me/settings', { presenceVisibility: 'everyone' });
    expect((await stranger.req('GET', `/api/users/${a.username}`)).body.presence.status).toBe('online');
    aws.close();
  });

  it('only shares activity (game, voice, queue) when the user opts in', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const aws = await connectWs(env.base, a);
    await sleep(100);
    const g = (await a.req('POST', '/api/groups', { name: 'v' })).body.group;
    await env.db.query('INSERT INTO voice_participants(room, user_id) VALUES ($1,$2)', [`group:${g.id}`, a.id]);
    expect((await friendStatus(b, a)).activities).toBeUndefined();
    await a.req('PATCH', '/api/me/settings', { shareActivity: true });
    expect((await friendStatus(b, a)).activities).toContain('in_voice');
    aws.close();
  });
});

describe('notifications', () => {
  it('creates notifications for friend requests, pushes them, counts unread and marks read', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const bws = await connectWs(env.base, b);
    await a.req('POST', '/api/friends/requests', { username: b.username });
    const ev = await bws.waitFor(e => e.type === 'notification.new');
    expect(ev.notification.kind).toBe('friend_request');
    expect(ev.notification.actor.id).toBe(a.id);
    expect(ev.unreadCount).toBe(1);
    const list = await b.req('GET', '/api/notifications');
    expect(list.body.unreadCount).toBe(1);
    expect((await b.req('POST', '/api/notifications/read', { all: true })).body.unreadCount).toBe(0);
    bws.close();
  });

  it('accepted requests notify the sender; cancelled requests retract the notification', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const r = await a.req('POST', '/api/friends/requests', { username: b.username });
    await a.req('DELETE', `/api/friends/requests/${r.body.id}`);
    expect((await b.req('GET', '/api/notifications')).body.unreadCount).toBe(0);
    const r2 = await a.req('POST', '/api/friends/requests', { username: b.username });
    await b.req('POST', `/api/friends/requests/${r2.body.id}/accept`);
    expect((await a.req('GET', '/api/notifications')).body.notifications[0].kind).toBe('friend_accepted');
  });

  it('collapses message notifications per conversation and clears them on read', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = (await a.req('POST', '/api/conversations/dm', { userId: b.id })).body.conversationId;
    let last;
    for (const t of ['one', 'two', 'three']) last = await a.req('POST', `/api/conversations/${conv}/messages`, { body: t });
    const n = (await b.req('GET', '/api/notifications?unread=true')).body.notifications.filter((x: any) => x.kind === 'message');
    expect(n).toHaveLength(1);
    expect(n[0].count).toBe(3);
    expect(n[0].body).toBe('three');
    await b.req('POST', `/api/conversations/${conv}/read`, { messageId: last!.body.message.id });
    expect((await b.req('GET', '/api/notifications?unread=true')).body.notifications.filter((x: any) => x.kind === 'message')).toHaveLength(0);
  });

  it('muted conversations do not notify; DND marks pushes as silent', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const conv = (await a.req('POST', '/api/conversations/dm', { userId: b.id })).body.conversationId;
    await b.req('PATCH', `/api/conversations/${conv}`, { muted: true });
    await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'shh' });
    expect((await b.req('GET', '/api/notifications?unread=true')).body.notifications.filter((x: any) => x.kind === 'message')).toHaveLength(0);
    await b.req('PATCH', `/api/conversations/${conv}`, { muted: false });
    await b.req('PATCH', '/api/presence', { status: 'dnd' });
    const bws = await connectWs(env.base, b);
    await a.req('POST', `/api/conversations/${conv}/messages`, { body: 'quiet please' });
    expect((await bws.waitFor(e => e.type === 'notification.new')).silent).toBe(true);
    bws.close();
  });

  it('being added to a group and security events create notifications', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    const g = (await a.req('POST', '/api/groups', { name: 'N' })).body.group;
    await a.req('POST', `/api/groups/${g.id}/members`, { userId: b.id });
    expect((await b.req('GET', '/api/notifications')).body.notifications.some((n: any) => n.kind === 'group_added')).toBe(true);
    await a.req('POST', '/api/auth/change-password', { currentPassword: 'correct horse battery', newPassword: 'a different password' });
    expect((await a.req('GET', '/api/notifications')).body.notifications.some((n: any) => n.kind === 'security')).toBe(true);
  });

  it('users only see their own notifications', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await a.req('POST', '/api/friends/requests', { username: b.username });
    const id = (await b.req('GET', '/api/notifications')).body.notifications[0].id;
    await a.req('POST', '/api/notifications/read', { ids: [id] });
    await a.req('DELETE', `/api/notifications/${id}`);
    expect((await b.req('GET', '/api/notifications')).body.unreadCount).toBe(1);
  });
});
