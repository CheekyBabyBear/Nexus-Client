import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer, register, connectWs, type Client } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

async function befriend(a: Client, b: Client) {
  const r = await a.req('POST', '/api/friends/requests', { username: b.username });
  expect(r.status).toBe(201);
  expect((await b.req('POST', `/api/friends/requests/${r.body.id}/accept`)).status).toBe(200);
}

describe('friends', () => {
  it('searches by username prefix and hides yourself', async () => {
    const a = await register(env.base, 'searcher');
    await register(env.base, 'searchtarget');
    const r = await a.req('GET', '/api/users?search=search');
    expect(r.status).toBe(200);
    expect(r.body.users.map((u: any) => u.username)).toEqual(['searchtarget']);
    expect((await a.req('GET', '/api/users?search=a')).status).toBe(400);
    expect((await a.req("GET", "/api/users?search=%27%20OR%201%3D1")).status).toBe(400);
  });

  it('sends, lists, accepts requests and notifies in real time', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const bws = await connectWs(env.base, b);
    const sent = await a.req('POST', '/api/friends/requests', { username: b.username });
    expect(sent.status).toBe(201);
    await bws.waitFor(e => e.type === 'friends.changed');
    expect((await a.req('POST', '/api/friends/requests', { username: b.username })).body.error).toBe('request_exists');
    const bf = await b.req('GET', '/api/friends');
    expect(bf.body.incoming).toHaveLength(1);
    expect((await a.req('GET', '/api/friends')).body.outgoing).toHaveLength(1);
    // Only the recipient can accept.
    expect((await a.req('POST', `/api/friends/requests/${sent.body.id}/accept`)).status).toBe(404);
    expect((await b.req('POST', `/api/friends/requests/${sent.body.id}/accept`)).status).toBe(200);
    const af = await a.req('GET', '/api/friends');
    expect(af.body.friends.map((f: any) => f.username)).toEqual([b.username]);
    expect(af.body.outgoing).toHaveLength(0);
    bws.close();
  });

  it('crossing requests become a friendship', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await a.req('POST', '/api/friends/requests', { username: b.username });
    const r = await b.req('POST', '/api/friends/requests', { username: a.username });
    expect(r.body.status).toBe('accepted');
    expect((await a.req('GET', '/api/friends')).body.friends).toHaveLength(1);
  });

  it('rejects and cancels requests', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const r1 = await a.req('POST', '/api/friends/requests', { username: b.username });
    expect((await b.req('POST', `/api/friends/requests/${r1.body.id}/reject`)).status).toBe(200);
    expect((await b.req('GET', '/api/friends')).body.incoming).toHaveLength(0);
    const r2 = await a.req('POST', '/api/friends/requests', { username: b.username });
    expect((await b.req('DELETE', `/api/friends/requests/${r2.body.id}`)).status).toBe(404); // only sender can cancel
    expect((await a.req('DELETE', `/api/friends/requests/${r2.body.id}`)).status).toBe(200);
    expect((await b.req('GET', '/api/friends')).body.incoming).toHaveLength(0);
  });

  it('removes friends', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await befriend(a, b);
    expect((await b.req('DELETE', `/api/friends/${a.id}`)).status).toBe(200);
    expect((await a.req('GET', '/api/friends')).body.friends).toHaveLength(0);
  });

  it('friends can see a friends-only profile', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await a.req('PATCH', '/api/me', { bio: 'for friends' });
    expect((await b.req('GET', `/api/users/${a.username}`)).body.profileVisible).toBe(false);
    await befriend(a, b);
    const p = await b.req('GET', `/api/users/${a.username}`);
    expect(p.body.relation).toBe('friend');
    expect(p.body.bio).toBe('for friends');
  });

  it('respects allowFriendRequests=false', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    await b.req('PATCH', '/api/me/settings', { allowFriendRequests: false });
    expect((await a.req('POST', '/api/friends/requests', { username: b.username })).status).toBe(403);
  });
});

describe('blocking', () => {
  it('removes friendship, cancels requests, hides from search and prevents new requests', async () => {
    const a = await register(env.base, 'blocker1');
    const b = await register(env.base, 'blocked1');
    await befriend(a, b);
    const c = await register(env.base);
    await a.req('POST', '/api/friends/requests', { username: c.username });
    expect((await a.req('POST', '/api/blocks', { userId: b.id })).status).toBe(200);
    expect((await a.req('GET', '/api/friends')).body.friends).toHaveLength(0);
    expect((await b.req('GET', '/api/friends')).body.friends).toHaveLength(0);
    expect((await b.req('GET', '/api/users?search=blocker1')).body.users).toHaveLength(0);
    expect((await a.req('GET', '/api/users?search=blocked1')).body.users).toHaveLength(0);
    // The blocked user gets "not found" (no hint that they are blocked)
    const r = await b.req('POST', '/api/friends/requests', { username: a.username });
    expect(r.status).toBe(404);
    expect((await b.req('GET', `/api/users/${a.username}`)).status).toBe(404);
    expect((await a.req('GET', '/api/blocks')).body.blocked.map((u: any) => u.id)).toEqual([b.id]);
    expect((await a.req('DELETE', `/api/blocks/${b.id}`)).status).toBe(200);
    expect((await b.req('POST', '/api/friends/requests', { username: a.username })).status).toBe(201);
  });

  it('a pending request from a blocked user cannot be accepted', async () => {
    const a = await register(env.base);
    const b = await register(env.base);
    const r = await b.req('POST', '/api/friends/requests', { username: a.username });
    await a.req('POST', '/api/blocks', { userId: b.id });
    expect((await a.req('POST', `/api/friends/requests/${r.body.id}/accept`)).status).toBe(404);
  });

  it('friendship never grants host access', async () => {
    // Host access is modelled separately (host_access_grants, Phase 7). Friendship rows carry no permissions.
    const cols = (await env.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='friendships'`)).rows.map(r => r.column_name);
    expect(cols.sort()).toEqual(['created_at', 'user_a', 'user_b']);
  });
});
