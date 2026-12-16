import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startServer, register, connectWs, type Client } from './helpers.js';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { RecordingAgentBus } from '../src/modules/hosts/routes.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer({ queue: { ...config.queue, rejoinCooldownSec: 60, sweepIntervalMs: 100000000 } } as any);
  // Simulated agent: records commands; the real Go agent is exercised in e2e/agent.e2e.mjs.
  const online = env.server.ctx.services.agentOnlineCache as Set<string>;
  env.server.ctx.services.agentBus = new RecordingAgentBus((id) => online.has(id));
});
afterAll(async () => { await env.stop(); });

const svc = () => env.server.ctx.services;
const bus = () => svc().agentBus as { commands: Array<{ hostId: string; cmd: any }> };
const cmds = (hostId: string, type: string) => bus().commands.filter(c => c.hostId === hostId && c.cmd.type === type);

async function befriend(a: Client, b: Client) {
  const r = await a.req('POST', '/api/friends/requests', { username: b.username });
  await b.req('POST', `/api/friends/requests/${r.body.id}/accept`);
}

/** Owner with a host whose (simulated) agent is online, and friends with explicit access. */
async function setup(nFriends = 3) {
  const owner = await register(env.base);
  const friends: Client[] = [];
  const host = (await owner.req('POST', '/api/hosts', { name: 'Gaming PC' })).body.host;
  for (let i = 0; i < nFriends; i++) {
    const f = await register(env.base);
    await befriend(owner, f);
    expect((await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: f.id })).status).toBe(200);
    friends.push(f);
  }
  await agentOnline(host.id, true);
  return { owner, host, friends };
}
async function agentOnline(hostId: string, on: boolean) {
  if (on) svc().agentOnlineCache.add(hostId); else svc().agentOnlineCache.delete(hostId);
  await svc().queue.agentConnection(hostId, on);
}
const state = (c: Client, hostId: string) => c.req('GET', `/api/hosts/${hostId}/queue`).then(r => r.body);
async function startPlaying(c: Client, hostId: string) {
  const acc = await c.req('POST', `/api/hosts/${hostId}/queue/offer/accept`);
  expect(acc.status).toBe(200);
  await svc().queue.agentStarted(hostId, acc.body.leaseId, true);
  return acc.body.leaseId as string;
}
async function agentConfirmsStop(hostId: string, leaseId: string) {
  await svc().queue.agentStopped(hostId, leaseId, { streamStopped: true, inputRevoked: true, appClosed: true });
}
const liveLeases = async (hostId: string) => (await env.db.query(`SELECT * FROM host_leases WHERE host_id=$1 AND state <> 'ended'`, [hostId])).rows;

beforeEach(() => { bus().commands.length = 0; });

describe('host access', () => {
  it('friendship alone never grants access to the PC', async () => {
    const owner = await register(env.base);
    const friend = await register(env.base);
    await befriend(owner, friend);
    const host = (await owner.req('POST', '/api/hosts', { name: 'PC' })).body.host;
    await agentOnline(host.id, true);
    expect((await friend.req('GET', `/api/hosts/${host.id}/queue`)).status).toBe(404);
    expect((await friend.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(404);
    expect((await friend.req('GET', '/api/hosts')).body.hosts).toHaveLength(0);
  });

  it('only friends can be granted access, only by the owner; view-only users cannot queue', async () => {
    const { owner, host, friends } = await setup(1);
    const stranger = await register(env.base);
    expect((await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: stranger.id })).status).toBe(403);
    const other = await register(env.base);
    await befriend(friends[0], other);
    expect((await friends[0].req('POST', `/api/hosts/${host.id}/access`, { userId: other.id })).status).toBe(403);
    await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: friends[0].id, canInput: false });
    expect((await friends[0].req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).body.error).toBe('no_input_permission');
  });

  it('a view-and-run-only grant reaches the agent, and changing it mid-turn updates the running session', async () => {
    const { owner, host, friends: [A] } = await setup(1);
    await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: A.id, canChangeFiles: false });
    const g = (await owner.req('GET', `/api/hosts/${host.id}/access`)).body.grants[0];
    expect(g.canChangeFiles).toBe(false);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' });
    const lease = await startPlaying(A, host.id);
    expect(cmds(host.id, 'session.start')[0].cmd.permissions).toMatchObject({ input: true, files: false });
    // The owner lifts the restriction while A is playing: the lease and the agent both hear about it.
    expect((await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: A.id, canChangeFiles: true })).status).toBe(200);
    expect(cmds(host.id, 'session.permissions').at(-1)?.cmd).toMatchObject({ leaseId: lease, files: true });
    expect((await state(A, host.id)).me.lease.permissions.files).toBe(true);
    // A player can't change their own permissions.
    expect((await A.req('POST', `/api/hosts/${host.id}/access`, { userId: A.id, canChangeFiles: true })).status).toBe(403);
  });

  it('expired grants stop working', async () => {
    const { owner, host, friends } = await setup(1);
    await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: friends[0].id, expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect((await friends[0].req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(404);
  });
});

describe('per-PC access levels', () => {
  it('defaults to Private; Friends Only lets every friend play (no file changes) and unfriending removes them', async () => {
    const owner = await register(env.base);
    const friend = await register(env.base);
    const stranger = await register(env.base);
    await befriend(owner, friend);
    const host = (await owner.req('POST', '/api/hosts', { name: 'PC' })).body.host;
    await agentOnline(host.id, true);
    expect(host.accessLevel).toBe('private');
    expect((await friend.req('GET', `/api/hosts/${host.id}`)).status).toBe(404);
    // Only the owner can change it.
    expect((await friend.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'public' })).status).toBe(404);
    expect((await owner.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'everyone' })).status).toBe(400);
    expect((await owner.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'friends' })).body.host.accessLevel).toBe('friends');
    const seen = (await friend.req('GET', '/api/hosts')).body.hosts;
    expect(seen.map((h: any) => h.host.id)).toEqual([host.id]);
    expect(seen[0].me.access).toMatchObject({ via: 'friends', canInput: true, canChangeFiles: false });
    expect(seen[0].host.owner.id).toBe(owner.id);
    expect((await stranger.req('GET', `/api/hosts/${host.id}`)).status).toBe(404);
    expect((await stranger.req('GET', '/api/hosts')).body.hosts.map((h: any) => h.host.id)).not.toContain(host.id);
    expect((await friend.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
    expect((await owner.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
    // An explicit grant wins over the level (here: view only).
    await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: friend.id, canInput: false });
    expect((await friend.req('GET', `/api/hosts/${host.id}`)).body.me.access).toMatchObject({ via: 'grant', canInput: false });
    await owner.req('DELETE', `/api/hosts/${host.id}/access/${friend.id}`);
    expect((await friend.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
    expect((await state(owner, host.id)).waiting.map((w: any) => w.user.id)).toContain(friend.id);
    await owner.req('DELETE', `/api/friends/${friend.id}`);
    expect((await state(owner, host.id)).waiting.map((w: any) => w.user.id)).not.toContain(friend.id);
    expect((await friend.req('GET', `/api/hosts/${host.id}`)).status).toBe(404);
  });

  it('Public lets anyone play except blocked people; going back to Private removes them from the queue', async () => {
    const owner = await register(env.base);
    const anyone = await register(env.base);
    const blocked = await register(env.base);
    await owner.req('POST', '/api/blocks', { userId: blocked.id });
    const host = (await owner.req('POST', '/api/hosts', { name: 'Open PC' })).body.host;
    await agentOnline(host.id, true);
    try {
      await owner.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'public' });
      expect((await anyone.req('GET', '/api/hosts')).body.hosts.map((h: any) => h.host.id)).toContain(host.id);
      expect((await anyone.req('GET', `/api/hosts/${host.id}`)).body.me.access).toMatchObject({ via: 'public', canChangeFiles: false });
      expect((await blocked.req('GET', `/api/hosts/${host.id}`)).status).toBe(404);
      expect((await blocked.req('GET', '/api/hosts')).body.hosts.map((h: any) => h.host.id)).not.toContain(host.id);
      expect((await owner.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
      expect((await anyone.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
      await owner.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'private' });
      expect((await state(owner, host.id)).waiting.map((w: any) => w.user.id)).not.toContain(anyone.id);
      expect((await anyone.req('GET', `/api/hosts/${host.id}`)).status).toBe(404);
    } finally {
      // Other tests count the PCs a user can see; never leave a public PC behind.
      await owner.req('PATCH', `/api/hosts/${host.id}`, { accessLevel: 'private' });
    }
  });
});

describe('single-player queue', () => {
  it('runs the full A → B handover with B queued, unable to start, then offered and accepted', async () => {
    const { host, friends: [A, B, C] } = await setup(3);
    // A requests access: slot is free → immediate offer.
    let s = await (await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).body;
    expect(s.me.lease.state).toBe('offered');
    const leaseA = await startPlaying(A, host.id);
    expect(cmds(host.id, 'session.start')).toHaveLength(1);
    expect(cmds(host.id, 'session.start')[0].cmd).toMatchObject({ leaseId: leaseA, userId: A.id, mode: 'steam' });
    s = await state(A, host.id);
    expect(s.status).toBe('in_use');
    expect(s.activePlayer.user.id).toBe(A.id);

    // B requests access: queued at #1, cannot start or hijack A's session.
    s = (await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' })).body;
    expect(s.me.position).toBe(1);
    expect(s.me.lease).toBeNull();
    expect((await B.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)).body.error).toBe('no_offer');
    expect((await B.req('POST', `/api/hosts/${host.id}/heartbeat`, { leaseId: leaseA })).status).toBe(403);
    expect((await B.req('POST', `/api/hosts/${host.id}/session/end`)).status).toBe(403);
    expect((await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' })).body.error).toBe('already_queued');
    expect(cmds(host.id, 'session.start')).toHaveLength(1);

    await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    s = await state(C, host.id);
    expect(s.waiting.map((w: any) => w.user.id)).toEqual([B.id, C.id]);
    expect(s.next.id).toBe(B.id);
    expect(s.me.position).toBe(2);

    // A finishes: the slot is NOT offered until the agent confirms teardown.
    const bws = await connectWs(env.base, B);
    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    expect(cmds(host.id, 'session.stop')[0].cmd.leaseId).toBe(leaseA);
    s = await state(B, host.id);
    expect(s.status).toBe('switching');
    expect(s.me.lease).toBeNull();
    await agentConfirmsStop(host.id, leaseA);

    // B receives the offer, accepts, and only then is the host told to start B's session.
    const offer = await bws.waitFor(e => e.type === 'queue.offer');
    expect(offer.hostId).toBe(host.id);
    s = await state(B, host.id);
    expect(s.me.lease.state).toBe('offered');
    expect(cmds(host.id, 'session.start')).toHaveLength(1);
    const leaseB = await startPlaying(B, host.id);
    expect(cmds(host.id, 'session.start')[1].cmd).toMatchObject({ leaseId: leaseB, userId: B.id, mode: 'desktop' });
    s = await state(C, host.id);
    expect(s.activePlayer.user.id).toBe(B.id);
    expect(s.me.position).toBe(1);
    expect((await env.db.query(`SELECT state FROM host_leases WHERE id=$1`, [leaseA])).rows[0].state).toBe('ended');
    expect(await liveLeases(host.id)).toHaveLength(1);
    const notes = (await B.req('GET', '/api/notifications')).body.notifications.map((n: any) => n.kind);
    expect(notes).toContain('queue_offer');
    bws.close();
  });

  it('declining or ignoring an offer moves to the next person and applies a re-join cooldown', async () => {
    const { host, friends: [A, B, C] } = await setup(3);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    await agentConfirmsStop(host.id, leaseA);
    expect((await state(B, host.id)).me.lease.state).toBe('offered');
    await B.req('POST', `/api/hosts/${host.id}/queue/offer/decline`);
    expect((await state(C, host.id)).me.lease.state).toBe('offered');
    expect((await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).body.error).toBe('queue_cooldown');

    // C ignores the offer: it expires on the next sweep.
    await env.db.query(`UPDATE host_leases SET offer_expires_at = now() - interval '1 second' WHERE host_id=$1 AND state='offered'`, [host.id]);
    await svc().queue.sweep();
    const sc = await state(C, host.id);
    expect(sc.me.lease).toBeNull();
    expect(sc.me.position).toBeNull();
    expect(sc.status).toBe('available');
    expect((await C.req('GET', '/api/notifications')).body.notifications.some((n: any) => n.kind === 'queue_expired')).toBe(true);
  });

  it('leaving and re-joining puts you at the back (no queue jumping)', async () => {
    const { host, friends: [A, B, C] } = await setup(3);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await B.req('DELETE', `/api/hosts/${host.id}/queue/me`);
    await env.db.query(`DELETE FROM queue_cooldowns WHERE user_id=$1`, [B.id]); // skip the wait for the test
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    expect((await state(A, host.id)).waiting.map((w: any) => w.user.id)).toEqual([C.id, B.id]);
  });

  it('only one of many simultaneous accept attempts succeeds', async () => {
    const { host, friends: [A, B, C] } = await setup(3);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    await agentConfirmsStop(host.id, leaseA);
    const attempts = await Promise.all([
      ...Array.from({ length: 10 }, () => B.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)),
      ...Array.from({ length: 10 }, () => C.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)),
      ...Array.from({ length: 5 }, () => A.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)),
    ]);
    const ok = attempts.filter(r => r.status === 200);
    expect(ok).toHaveLength(1);
    expect(attempts.filter(r => r.status === 409)).toHaveLength(24);
    expect(cmds(host.id, 'session.start')).toHaveLength(2);
    expect((await liveLeases(host.id)).map(l => l.user_id)).toEqual([B.id]);
  });

  it('simultaneous joins on an empty queue produce exactly one offer, in FIFO order', async () => {
    const { host, friends } = await setup(6);
    await Promise.all(friends.map(f => f.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })));
    const leases = await liveLeases(host.id);
    expect(leases).toHaveLength(1);
    const entries = (await env.db.query(`SELECT user_id, status FROM queue_entries WHERE host_id=$1 ORDER BY id`, [host.id])).rows;
    expect(entries[0].status).toBe('offered');
    expect(entries.slice(1).every(e => e.status === 'waiting')).toBe(true);
    expect(leases[0].user_id).toBe(entries[0].user_id);
  });

  it('the database itself rejects a second live lease for the same host', async () => {
    const { host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await expect(env.db.query(`INSERT INTO host_leases(host_id, user_id, mode, state) VALUES ($1,$2,'desktop','active')`, [host.id, B.id]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(env.db.query(`UPDATE hosts SET capacity=2 WHERE id=$1`, [host.id])).rejects.toMatchObject({ code: '23514' });
  });

  it('two server processes racing on the same host still produce one lease holder', async () => {
    const { host, friends: [A, B, C] } = await setup(3);
    const db2 = createPool();
    const second = await buildApp({ db: db2, config: { ...config, queue: { ...config.queue, sweepIntervalMs: 100000000 } } as any });
    second.ctx.services.agentOnlineCache.add(host.id);
    second.ctx.services.agentBus = new RecordingAgentBus(() => true);
    try {
      await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
      const leaseA = await startPlaying(A, host.id);
      await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
      await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
      await A.req('POST', `/api/hosts/${host.id}/session/end`);
      // Teardown confirmation arrives at both instances at once (e.g. a retried agent message).
      await Promise.all([
        agentConfirmsStop(host.id, leaseA),
        second.ctx.services.queue.agentStopped(host.id, leaseA, { streamStopped: true, inputRevoked: true }),
      ]);
      const results = await Promise.allSettled([
        svc().queue.accept(host.id, B.id), second.ctx.services.queue.accept(host.id, B.id),
        svc().queue.accept(host.id, C.id), second.ctx.services.queue.accept(host.id, C.id),
      ]);
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(await liveLeases(host.id)).toHaveLength(1);
    } finally { await second.close(); await db2.end(); }
  });
});

describe('heartbeats, grace period and disconnects', () => {
  it('holds the slot during the grace period, resumes on reconnect, and releases safely after it', async () => {
    const { host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' });
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    expect((await A.req('POST', `/api/hosts/${host.id}/heartbeat`, { leaseId: leaseA })).body.state).toBe('active');

    // A's network drops: heartbeats stop, the lease deadline passes.
    await env.db.query(`UPDATE host_leases SET expires_at = now() - interval '1 second' WHERE id=$1`, [leaseA]);
    await svc().queue.sweep();
    let s = await state(B, host.id);
    expect(s.activePlayer.state).toBe('grace');
    expect(s.me.lease).toBeNull(); // slot stays reserved for A
    expect(cmds(host.id, 'session.suspend')[0].cmd.leaseId).toBe(leaseA); // input blocked during grace

    // A comes back within the grace period.
    expect((await A.req('POST', `/api/hosts/${host.id}/heartbeat`, { leaseId: leaseA })).body.state).toBe('active');
    expect(cmds(host.id, 'session.resume')[0].cmd.leaseId).toBe(leaseA);

    // A drops again and never returns.
    await env.db.query(`UPDATE host_leases SET expires_at = now() - interval '1 second' WHERE id=$1`, [leaseA]);
    await svc().queue.sweep();
    await env.db.query(`UPDATE host_leases SET grace_until = now() - interval '1 second' WHERE id=$1`, [leaseA]);
    await svc().queue.sweep();
    expect(cmds(host.id, 'session.stop').at(-1)!.cmd).toMatchObject({ leaseId: leaseA, reason: 'disconnected' });
    expect((await state(B, host.id)).me.lease).toBeNull(); // not until cleanup is confirmed
    await agentConfirmsStop(host.id, leaseA);
    expect((await state(B, host.id)).me.lease.state).toBe('offered');
    expect((await A.req('POST', `/api/hosts/${host.id}/heartbeat`, { leaseId: leaseA })).status).toBe(409);
  });

  it('never hands over the PC if the agent reports the old stream could not be stopped', async () => {
    const { owner, host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    await svc().queue.agentStopped(host.id, leaseA, { streamStopped: false, inputRevoked: false });
    let s = await state(owner, host.id);
    expect(s.status).toBe('switching');
    expect(s.host.needsAttention).toBeTruthy();
    expect((await state(B, host.id)).me.lease).toBeNull();
    // Owner checks the PC, then force-releases.
    expect((await B.req('POST', `/api/hosts/${host.id}/session/force-release`)).status).toBe(403);
    expect((await owner.req('POST', `/api/hosts/${host.id}/session/force-release`)).status).toBe(200);
    expect((await state(B, host.id)).me.lease.state).toBe('offered');
  });

  it('if the agent is offline, the slot is released and the agent reconciles on reconnect', async () => {
    const { host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await agentOnline(host.id, false);
    expect((await state(B, host.id)).status).toBe('offline');
    await A.req('POST', `/api/hosts/${host.id}/session/end`); // can't reach agent → no stream can exist
    expect((await env.db.query(`SELECT state FROM host_leases WHERE id=$1`, [leaseA])).rows[0].state).toBe('ended');
    expect((await state(B, host.id)).me.lease).toBeNull(); // no offers while offline
    await agentOnline(host.id, true);
    const sync = cmds(host.id, 'session.sync').at(-1)!.cmd;
    expect(sync.lease).toBeNull(); // agent is told: run nothing (kills any stale stream)
    expect((await state(B, host.id)).me.lease.state).toBe('offered');
  });

  it('a host that fails to start the session puts the player back at the front', async () => {
    const { host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    const acc = await A.req('POST', `/api/hosts/${host.id}/queue/offer/accept`);
    await svc().queue.agentStarted(host.id, acc.body.leaseId, false, 'Sunshine not running');
    await agentConfirmsStop(host.id, acc.body.leaseId);
    const s = await state(A, host.id);
    expect(s.me.lease.state).toBe('offered'); // A again, not B
    expect(s.waiting.map((w: any) => w.user.id)).toEqual([B.id]);
  });

  it('a stale agent start report for an old lease is torn down', async () => {
    const { host } = await setup(0);
    await svc().queue.agentStarted(host.id, '00000000-0000-0000-0000-000000000000', true);
    expect(cmds(host.id, 'session.stop').at(-1)!.cmd.reason).toBe('stale');
  });
});

describe('owner controls', () => {
  it('pause, resume, remove, end, revoke and maintenance', async () => {
    const { owner, host, friends: [A, B, C] } = await setup(3);
    expect((await A.req('POST', `/api/hosts/${host.id}/queue/pause`)).status).toBe(403);
    await owner.req('POST', `/api/hosts/${host.id}/queue/pause`);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    expect((await state(A, host.id)).me).toMatchObject({ position: 1, lease: null });
    await owner.req('POST', `/api/hosts/${host.id}/queue/resume`);
    expect((await state(A, host.id)).me.lease.state).toBe('offered');
    const leaseA = await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });

    await owner.req('DELETE', `/api/hosts/${host.id}/queue/${C.id}`);
    expect((await state(owner, host.id)).waiting.map((w: any) => w.user.id)).toEqual([B.id]);

    await owner.req('POST', `/api/hosts/${host.id}/session/end`);
    expect(cmds(host.id, 'session.stop').at(-1)!.cmd).toMatchObject({ leaseId: leaseA, reason: 'ended_by_owner' });
    await agentConfirmsStop(host.id, leaseA);
    const leaseB = await startPlaying(B, host.id);

    // Revoking access mid-session ends it and removes them.
    await owner.req('DELETE', `/api/hosts/${host.id}/access/${B.id}`);
    expect(cmds(host.id, 'session.stop').at(-1)!.cmd).toMatchObject({ leaseId: leaseB, reason: 'access_revoked' });
    await agentConfirmsStop(host.id, leaseB);
    expect((await B.req('GET', `/api/hosts/${host.id}/queue`)).status).toBe(404);

    // Maintenance blocks joins and ends sessions.
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' }).catch(() => {});
    await env.db.query('DELETE FROM queue_cooldowns WHERE host_id=$1', [host.id]);
    await owner.req('POST', `/api/hosts/${host.id}/maintenance`, { on: true });
    expect((await state(owner, host.id)).status).toBe('maintenance');
    expect((await C.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).body.error).toBe('maintenance');
    const sessions = (await owner.req('GET', `/api/hosts/${host.id}/sessions`)).body.sessions;
    expect(sessions.length).toBeGreaterThanOrEqual(2);
    expect((await A.req('GET', `/api/hosts/${host.id}/sessions`)).status).toBe(403);
  });

  it('session invitations carry explicit permissions and put the friend in the queue', async () => {
    const owner = await register(env.base);
    const f = await register(env.base);
    const g = await register(env.base);
    await befriend(owner, f); await befriend(f, g);
    const host = (await owner.req('POST', '/api/hosts', { name: 'Invite PC' })).body.host;
    await agentOnline(host.id, true);
    // A friend without ownership can't invite others to play.
    expect((await f.req('POST', `/api/hosts/${host.id}/invites`, { userId: g.id, kind: 'session' })).status).toBe(404);
    const inv = await owner.req('POST', `/api/hosts/${host.id}/invites`, { userId: f.id, kind: 'session', mode: 'desktop', permissions: { view: true, input: true, controller: false }, expiresInSec: 600 });
    expect(inv.status).toBe(201);
    await f.req('POST', `/api/invitations/${inv.body.invitationId}/accept`);
    const s = await state(f, host.id);
    expect(s.me.access).toMatchObject({ canInput: true, canController: false });
    expect(s.me.lease.state).toBe('offered');
    expect(s.me.lease.permissions).toMatchObject({ input: true, controller: false });
    // Spectator-only invitations are refused (no spectators by default).
    expect((await owner.req('POST', `/api/hosts/${host.id}/invites`, { userId: f.id, kind: 'session', permissions: { view: true, input: false, controller: false } })).body.error).toBe('spectators_disabled');
  });

  it('blocking the owner removes access and queue entries', async () => {
    const { owner, host, friends: [A] } = await setup(1);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await A.req('POST', '/api/blocks', { userId: owner.id });
    expect((await A.req('GET', `/api/hosts/${host.id}/queue`)).status).toBe(404);
    expect(await liveLeases(host.id)).toHaveLength(0);
  });
});

describe('queue read model', () => {
  it('shows estimates only with enough real session history', async () => {
    const { host, friends: [A, B] } = await setup(2);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    expect((await state(B, host.id)).me.estimatedWaitMinutes).toBeNull();
    for (let i = 0; i < 3; i++) {
      await env.db.query(`INSERT INTO host_leases(host_id, user_id, mode, state, started_at, ended_at)
        VALUES ($1,$2,'steam','ended', now() - interval '50 minutes', now() - interval '20 minutes')`, [host.id, A.id]);
    }
    const s = await state(B, host.id);
    expect(s.estimateAvailable).toBe(true);
    expect(s.me.estimatedWaitMinutes).toBeGreaterThan(0);
  });

  it('pushes live updates to subscribers and lets waiting users keep chatting and using voice', async () => {
    const { host, friends: [A, B] } = await setup(2);
    const bws = await connectWs(env.base, B);
    const sub = await bws.send('host.subscribe', { hostId: host.id });
    expect(sub.ok).toBe(true);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    await bws.waitFor(e => e.type === 'queue.changed' && e.hostId === host.id);
    await startPlaying(A, host.id);
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' });
    // Waiting in the queue doesn't affect social features at all.
    await befriend(A, B);
    const conv = (await B.req('POST', '/api/conversations/dm', { userId: A.id })).body.conversationId;
    expect((await B.req('POST', `/api/conversations/${conv}/messages`, { body: 'waiting for you to finish :)' })).status).toBe(201);
    const p = (await B.req('POST', '/api/parties', { name: 'Queue party', hostId: host.id })).body.party;
    expect((await B.req('POST', '/api/voice/token', { room: p.voiceRoom })).status).toBe(200);
    // and outsiders can't subscribe to the host's queue
    const eve = await register(env.base);
    const ews = await connectWs(env.base, eve);
    expect((await ews.send('host.subscribe', { hostId: host.id })).ok).toBe(false);
    bws.close(); ews.close();
  });
});
