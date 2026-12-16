import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { generateKeyPairSync, sign, createPublicKey, verify as require_verify_raw } from 'node:crypto';
const require_verify = (data: Buffer, key: any, sig: Buffer) => require_verify_raw(null, data, key, sig);
import WebSocket from 'ws';
import { startServer, register, sleep, type Client } from './helpers.js';

let env: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { env = await startServer(); });
afterAll(async () => { await env.stop(); });

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  return { privateKey, raw };
}

async function hostWithCode(owner?: Client) {
  owner ??= await register(env.base);
  const host = (await owner.req('POST', '/api/hosts', { name: 'Gaming PC' })).body.host;
  const pc = await owner.req('POST', `/api/hosts/${host.id}/pairing`);
  expect(pc.status).toBe(200);
  expect(pc.body.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  return { owner, host, code: pc.body.code as string };
}
const pair = (code: string, publicKey: string) =>
  fetch(`${env.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, publicKey, machineName: 'TEST-PC', agentVersion: 't' }) })
    .then(async r => ({ status: r.status, body: await r.json() as any }));

interface FakeAgent { ws: WebSocket; msgs: any[]; closed: Promise<{ code: number; reason: string }>; next(type: string, ms?: number): Promise<any>; send(m: any): void }
function connect(deviceId: string, privateKey: any, opts: { badSig?: boolean } = {}): FakeAgent {
  const ws = new WebSocket(`${env.base.replace('http', 'ws')}/agent?device=${deviceId}`);
  const msgs: any[] = [];
  const waiters: Array<{ type: string; res: (m: any) => void }> = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'challenge') {
      const data = Buffer.from(`nexus-agent-auth:${deviceId}:${opts.badSig ? 'wrong' : m.nonce}`);
      ws.send(JSON.stringify({ type: 'auth', signature: sign(null, data, privateKey).toString('base64'), agentVersion: 't', info: { os: 'test', sunshine: { installed: true, running: true } } }));
      return;
    }
    msgs.push(m);
    const i = waiters.findIndex(w => w.type === m.type);
    if (i >= 0) waiters.splice(i, 1)[0].res(m);
  });
  const closed = new Promise<{ code: number; reason: string }>(r => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
  return {
    ws, msgs, closed,
    next(type, ms = 3000) {
      const have = msgs.find(m => m.type === type);
      if (have) { msgs.splice(msgs.indexOf(have), 1); return Promise.resolve(have); }
      return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`timeout waiting for ${type}`)), ms); waiters.push({ type, res: (m) => { clearTimeout(t); msgs.splice(msgs.indexOf(m), 1); res(m); } }); });
    },
    send(m) { ws.send(JSON.stringify(m)); },
  };
}

describe('host agent pairing', () => {
  it('pairs once with a one-time code and stores only the public key', async () => {
    const { host, code } = await hostWithCode();
    const k = keypair();
    const r = await pair(code.toLowerCase().replace('-', ''), k.raw); // tolerant of case and dash
    expect(r.status).toBe(200);
    expect(r.body.hostId).toBe(host.id);
    expect(createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(r.body.streamTicketPublicKey, 'base64')]), format: 'der', type: 'spki' }).asymmetricKeyType).toBe('ed25519');
    const row = (await env.db.query('SELECT * FROM host_devices WHERE id=$1', [r.body.deviceId])).rows[0];
    expect(row.public_key).toBe(k.raw);
    const codes = (await env.db.query('SELECT * FROM host_pairing_codes WHERE host_id=$1', [host.id])).rows;
    expect(codes.every((c: any) => !String(c.code_hash).includes(code))).toBe(true);
    // Reuse fails
    expect((await pair(code, keypair().raw)).status).toBe(400);
  });

  it('rejects expired codes, and only the owner can create codes or list devices', async () => {
    const { owner, host, code } = await hostWithCode();
    await env.db.query(`UPDATE host_pairing_codes SET expires_at = now() - interval '1 second' WHERE host_id=$1`, [host.id]);
    expect((await pair(code, keypair().raw)).body.error).toBe('invalid_code');
    const other = await register(env.base);
    expect((await other.req('POST', `/api/hosts/${host.id}/pairing`)).status).toBe(404);
    expect((await other.req('GET', `/api/hosts/${host.id}/devices`)).status).toBe(404);
    expect((await owner.req('GET', `/api/hosts/${host.id}/devices`)).status).toBe(200);
  });

  it('a new code invalidates the previous one', async () => {
    const { owner, host, code } = await hostWithCode();
    await owner.req('POST', `/api/hosts/${host.id}/pairing`);
    expect((await pair(code, keypair().raw)).status).toBe(400);
  });
});

describe('agent connection', () => {
  async function paired() {
    const { owner, host, code } = await hostWithCode();
    const k = keypair();
    const r = await pair(code, k.raw);
    return { owner, host, k, deviceId: r.body.deviceId as string };
  }

  it('authenticates with a signed challenge and marks the host online', async () => {
    const { owner, host, k, deviceId } = await paired();
    const a = connect(deviceId, k.privateKey);
    const w = await a.next('welcome');
    expect(w.hostId).toBe(host.id);
    await sleep(100);
    expect((await owner.req('GET', `/api/hosts/${host.id}/queue`)).body.status).not.toBe('offline');
    const devs = (await owner.req('GET', `/api/hosts/${host.id}/devices`)).body.devices;
    expect(devs[0].connected).toBe(true);
    a.ws.close();
    await a.closed; await sleep(100);
    expect((await owner.req('GET', `/api/hosts/${host.id}/queue`)).body.status).toBe('offline');
  });

  it('rejects a bad signature, an unknown device and a different key', async () => {
    const { k, deviceId } = await paired();
    expect((await connect(deviceId, k.privateKey, { badSig: true }).closed).code).toBe(4001);
    expect((await connect(deviceId, keypair().privateKey).closed).code).toBe(4001);
    expect((await connect('00000000-0000-4000-8000-000000000000', k.privateKey).closed).code).toBe(4003);
  });

  it('revoking the device disconnects the agent and blocks reconnecting', async () => {
    const { owner, host, k, deviceId } = await paired();
    const a = connect(deviceId, k.privateKey);
    await a.next('welcome');
    expect((await owner.req('DELETE', `/api/hosts/${host.id}/devices/${deviceId}`)).status).toBe(200);
    expect((await a.closed).code).toBe(4003);
    expect((await connect(deviceId, k.privateKey).closed).code).toBe(4003);
  });

  it('re-pairing replaces the old device', async () => {
    const { owner, host, k, deviceId } = await paired();
    const a = connect(deviceId, k.privateKey);
    await a.next('welcome');
    const code = (await owner.req('POST', `/api/hosts/${host.id}/pairing`)).body.code;
    const k2 = keypair();
    const r2 = await pair(code, k2.raw);
    expect((await a.closed).code).toBe(4003);
    const b = connect(r2.body.deviceId, k2.privateKey);
    await b.next('welcome');
    b.ws.close();
  });

  it('drives the lease: session.start → started → active, end → stop → cleanup → next offer', async () => {
    const { owner, host, k, deviceId } = await paired();
    const A = await register(env.base), B = await register(env.base);
    for (const f of [A, B]) {
      const r = await owner.req('POST', '/api/friends/requests', { username: f.username });
      await f.req('POST', `/api/friends/requests/${r.body.id}/accept`);
      await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: f.id });
    }
    const agent = connect(deviceId, k.privateKey);
    await agent.next('welcome');
    await sleep(50);
    expect((await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' })).status).toBe(200);
    expect((await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' })).status).toBe(200);
    const acc = await A.req('POST', `/api/hosts/${host.id}/queue/offer/accept`);
    expect(acc.status).toBe(200);
    const start = await agent.next('session.start');
    expect(start).toMatchObject({ leaseId: acc.body.leaseId, userId: A.id, mode: 'steam' });
    agent.send({ type: 'session.started', leaseId: start.leaseId, ok: true });
    await sleep(100);
    let s = (await B.req('GET', `/api/hosts/${host.id}/queue`)).body;
    expect(s.activePlayer.user.id).toBe(A.id);
    expect(s.activePlayer.state).toBe('active');

    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    const stop = await agent.next('session.stop');
    expect(stop.leaseId).toBe(start.leaseId);
    await sleep(50);
    expect((await B.req('GET', `/api/hosts/${host.id}/queue`)).body.me.lease).toBeNull(); // waits for cleanup
    agent.send({ type: 'session.stopped', leaseId: stop.leaseId, cleanup: { streamStopped: true, inputRevoked: true, appClosed: true } });
    await sleep(100);
    s = (await B.req('GET', `/api/hosts/${host.id}/queue`)).body;
    expect(s.me.lease.state).toBe('offered');
    agent.ws.close();
  });

  it('ignores malformed agent messages and caps reported info', async () => {
    const { host, k, deviceId } = await paired();
    const a = connect(deviceId, k.privateKey);
    await a.next('welcome');
    a.send({ type: 'session.started', leaseId: 'nope', ok: true });
    expect((await a.next('error')).error).toBe('validation_error');
    a.send({ type: 'status', info: { os: 'x'.repeat(5000), evil: '<script>', gpus: [{ name: 'RTX', vendor: 'nvidia', encoders: ['h264'] }] } });
    // The status update is applied asynchronously; wait for it instead of a fixed sleep (slow CI runners).
    let info: any;
    for (let i = 0; i < 50; i++) {
      info = (await env.db.query('SELECT agent_info FROM hosts WHERE id=$1', [host.id])).rows[0].agent_info;
      if (info?.os?.length === 120) break;
      await sleep(50);
    }
    expect(info.os.length).toBe(120);
    expect(info.evil).toBeUndefined();
    a.ws.close();
  });
});

describe('stream tickets', () => {
  async function playing() {
    const { owner, host, code } = await hostWithCode();
    const k = keypair();
    const r = await pair(code, k.raw);
    const A = await register(env.base), B = await register(env.base);
    for (const f of [A, B]) {
      const fr = await owner.req('POST', '/api/friends/requests', { username: f.username });
      await f.req('POST', `/api/friends/requests/${fr.body.id}/accept`);
      await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: f.id, canController: false });
    }
    const agent = connect(r.body.deviceId, k.privateKey);
    await agent.next('welcome');
    await sleep(50);
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' });
    await B.req('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' });
    const leaseId = (await A.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)).body.leaseId as string;
    const start = await agent.next('session.start');
    return { owner, host, A, B, agent, leaseId, start, streamKey: r.body.streamTicketPublicKey as string };
  }
  const verifyTicket = (tok: string, keyB64: string) => {
    const [v, p, s] = tok.split('.');
    const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(keyB64, 'base64')]), format: 'der', type: 'spki' });
    return { ok: require_verify(Buffer.from(`${v}.${p}`), pub, Buffer.from(s, 'base64url')), claims: JSON.parse(Buffer.from(p, 'base64url').toString()) };
  };

  it('is issued only to the active lease holder, only when the gateway is online, and is signed for that lease', async () => {
    const { owner, host, A, B, agent, leaseId, start, streamKey } = await playing();
    const ask = (c: Client, preset = 'eco') => c.req('POST', `/api/hosts/${host.id}/stream/ticket`, { leaseId, preset });
    expect((await ask(A)).body.error).toBe('session_not_ready'); // agent has not confirmed start yet
    agent.send({ type: 'session.started', leaseId: start.leaseId, ok: true });
    await sleep(100);
    expect((await ask(A)).body.error).toBe('gateway_unavailable'); // agent reported no gateway URL
    agent.send({ type: 'status', info: { gatewayUrl: 'https://pc.example.net:8443' } });
    await sleep(100);
    expect((await ask(B)).status).toBe(403);
    expect((await ask(owner)).status).toBe(403); // owning the PC does not let you hijack someone's session
    const r = await ask(A);
    expect(r.status).toBe(200);
    expect(r.body.connectUrl.startsWith('https://pc.example.net:8443/nexus/connect?t=v1.')).toBe(true);
    const tok = decodeURIComponent(r.body.connectUrl.split('t=')[1]);
    const v = verifyTicket(tok, streamKey);
    expect(v.ok).toBe(true);
    expect(v.claims).toMatchObject({ v: 1, host: host.id, lease: leaseId, user: A.id, mode: 'desktop', preset: 'eco', perms: { view: true, input: true, controller: false } });
    expect(v.claims.exp - v.claims.iat).toBeLessThanOrEqual(60);
    expect((await env.db.query('SELECT count(*)::int n FROM stream_tickets WHERE lease_id=$1', [leaseId])).rows[0].n).toBe(1);
    expect((await A.req('POST', `/api/hosts/${host.id}/stream/ticket`, { leaseId, preset: 'ultra' })).status).toBe(400);
    agent.ws.close();
  });

  it('the agent keeps the lease alive while the player is connected, but cannot revive a lapsed one', async () => {
    const { host, A, agent, leaseId, start } = await playing();
    agent.send({ type: 'session.started', leaseId: start.leaseId, ok: true });
    await sleep(100);
    await env.db.query(`UPDATE host_leases SET expires_at = now() + interval '2 seconds' WHERE id=$1`, [leaseId]);
    agent.send({ type: 'lease.heartbeat', leaseId });
    await sleep(100);
    const exp = (await env.db.query('SELECT expires_at FROM host_leases WHERE id=$1', [leaseId])).rows[0].expires_at;
    expect(new Date(exp).getTime() - Date.now()).toBeGreaterThan(10_000);
    await env.db.query(`UPDATE host_leases SET state='grace', grace_until=now() + interval '60 seconds' WHERE id=$1`, [leaseId]);
    agent.send({ type: 'lease.heartbeat', leaseId });
    await sleep(100);
    expect((await env.db.query('SELECT state FROM host_leases WHERE id=$1', [leaseId])).rows[0].state).toBe('grace');
    // The player coming back (asking for a ticket) does end the grace period.
    agent.send({ type: 'status', info: { gatewayUrl: 'https://pc.example.net' } });
    await sleep(100);
    expect((await A.req('POST', `/api/hosts/${host.id}/stream/ticket`, { leaseId })).status).toBe(200);
    expect((await env.db.query('SELECT state FROM host_leases WHERE id=$1', [leaseId])).rows[0].state).toBe('active');
    expect(await agent.next('session.resume')).toMatchObject({ leaseId });
    agent.ws.close();
  });

  it('lets others with access watch the current player, view only, when the owner and the player allow it', async () => {
    const { owner, host, A, B, agent, leaseId, start, streamKey } = await playing();
    const stranger = await register(env.base);
    const watch = (c: Client) => c.req('POST', `/api/hosts/${host.id}/watch/ticket`, { preset: 'eco' });
    agent.send({ type: 'session.started', leaseId: start.leaseId, ok: true });
    agent.send({ type: 'status', info: { gatewayUrl: 'https://pc.example.net' } });
    await sleep(100);
    expect((await watch(B)).body.error).toBe('spectators_disabled'); // off by default
    expect((await owner.req('PATCH', `/api/hosts/${host.id}`, { allowSpectators: true })).status).toBe(200);
    expect((await watch(B)).body.error).toBe('spectate_unavailable'); // the PC has no view-only pairing yet
    let st = (await B.req('GET', `/api/hosts/${host.id}`)).body;
    expect(st.host).toMatchObject({ allowSpectators: true, spectateReady: false });
    expect(st.activePlayer.canWatch).toBe(false);
    agent.send({ type: 'status', info: { spectate: true } });
    await sleep(100);
    st = (await B.req('GET', `/api/hosts/${host.id}`)).body;
    expect(st.activePlayer).toMatchObject({ canWatch: true, allowWatchers: true, watchers: [] });
    expect((await A.req('GET', `/api/hosts/${host.id}`)).body.activePlayer.canWatch).toBe(false); // not your own session
    expect((await watch(stranger)).status).toBe(404);
    expect((await watch(A)).body.error).toBe('own_session');
    // Someone with access, and the owner, can watch. The ticket is a view-only watch ticket for this lease.
    for (const c of [B, owner]) {
      const r = await watch(c);
      expect(r.status).toBe(200);
      const v = verifyTicket(decodeURIComponent(r.body.connectUrl.split('t=')[1]), streamKey);
      expect(v.ok).toBe(true);
      expect(v.claims).toMatchObject({ host: host.id, lease: leaseId, user: c.id, role: 'watch', perms: { view: true, input: false, controller: false } });
    }
    expect((await env.db.query(`SELECT count(*)::int n FROM stream_tickets WHERE lease_id=$1 AND kind='watch'`, [leaseId])).rows[0].n).toBe(2);
    // A watch ticket never renews the player's lease.
    const before = (await env.db.query('SELECT expires_at FROM host_leases WHERE id=$1', [leaseId])).rows[0].expires_at;
    await watch(B);
    expect((await env.db.query('SELECT expires_at FROM host_leases WHERE id=$1', [leaseId])).rows[0].expires_at).toEqual(before);
    // The PC reports who is watching; the player sees them.
    agent.send({ type: 'spectators.update', leaseId, users: [B.id, B.id] });
    await sleep(100);
    const mine = (await A.req('GET', `/api/hosts/${host.id}`)).body;
    expect(mine.activePlayer.watchers.map((u: any) => u.id)).toEqual([B.id]);
    expect(mine.me.lease.allowWatchers).toBe(true);
    // Only the player can turn watching off; doing so tells the PC to drop watchers.
    expect((await B.req('POST', `/api/hosts/${host.id}/session/watchers`, { leaseId, allow: false })).status).toBe(403);
    expect((await A.req('POST', `/api/hosts/${host.id}/session/watchers`, { leaseId, allow: false })).body.allowWatchers).toBe(false);
    expect(await agent.next('spectators.set')).toMatchObject({ leaseId, allowed: false });
    expect((await watch(B)).body.error).toBe('watching_off');
    expect((await B.req('GET', `/api/hosts/${host.id}`)).body.activePlayer).toMatchObject({ canWatch: false, watchers: [] });
    await A.req('POST', `/api/hosts/${host.id}/session/watchers`, { leaseId, allow: true });
    expect((await watch(B)).status).toBe(200);
    // The owner turning spectators off drops everyone watching.
    await owner.req('PATCH', `/api/hosts/${host.id}`, { allowSpectators: false });
    expect(await agent.next('spectators.drop')).toBeTruthy();
    expect((await watch(B)).body.error).toBe('spectators_disabled');
    agent.ws.close();
  });
});

describe('steam mode', () => {
  async function setupPlaying(mode: 'steam' | 'desktop' = 'steam') {
    const { owner, host, code } = await hostWithCode();
    const k = keypair();
    const r = await pair(code, k.raw);
    const A = await register(env.base), C = await register(env.base);
    for (const f of [A, C]) {
      const fr = await owner.req('POST', '/api/friends/requests', { username: f.username });
      await f.req('POST', `/api/friends/requests/${fr.body.id}/accept`);
      await owner.req('POST', `/api/hosts/${host.id}/access`, { userId: f.id });
    }
    const agent = connect(r.body.deviceId, k.privateKey);
    await agent.next('welcome');
    await sleep(50);
    agent.send({ type: 'steam.library', games: [
      { appId: '620', kind: 'steam', name: 'Portal 2', sizeBytes: 123, lastUpdated: 1700000000 },
      { appId: '12884901890066571264', kind: 'shortcut', name: 'Minecraft Launcher' },
      { appId: '14092234924580929536', kind: 'custom', name: 'Undertale' },
      { appId: '2', kind: 'unknown', name: 'not a kind' },
      { appId: 'rm -rf', kind: 'steam', name: 'evil' },
      { appId: '1', kind: 'steam', name: 'x'.repeat(500) },
    ] });
    await A.req('POST', `/api/hosts/${host.id}/queue`, { mode });
    const leaseId = (await A.req('POST', `/api/hosts/${host.id}/queue/offer/accept`)).body.leaseId as string;
    const start = await agent.next('session.start');
    agent.send({ type: 'session.started', leaseId: start.leaseId, ok: true });
    await sleep(100);
    return { owner, host, A, C, agent, leaseId };
  }

  it('syncs the library from the agent, validates it, and shows it only to users with access', async () => {
    const { host, A, agent } = await setupPlaying();
    const g = await A.req('GET', `/api/hosts/${host.id}/games`);
    expect(g.status).toBe(200);
    expect(g.body.games.map((x: any) => x.name)).toEqual(['Minecraft Launcher', 'Portal 2', 'Undertale']);
    expect(g.body.games[2]).toMatchObject({ kind: 'custom', appId: '14092234924580929536', artwork: null });
    expect(g.body.games[1].artwork.portrait).toContain('/steam/apps/620/');
    expect(g.body.games[0].artwork).toBeNull();
    expect(g.body.games[0].appId).toBe('12884901890066571264'); // 64-bit ids survive as strings
    expect((await A.req('GET', `/api/hosts/${host.id}/games?q=port`)).body.games).toHaveLength(1);
    const stranger = await register(env.base);
    expect((await stranger.req('GET', `/api/hosts/${host.id}/games`)).status).toBe(404);
    agent.ws.close();
  });

  it('only the lease holder can launch, only games from the library, only in Steam mode', async () => {
    const { owner, host, A, C, agent, leaseId } = await setupPlaying();
    expect((await C.req('POST', `/api/hosts/${host.id}/games/620/launch`, { leaseId })).status).toBe(403);
    expect((await owner.req('POST', `/api/hosts/${host.id}/games/620/launch`, { leaseId })).status).toBe(403);
    expect((await A.req('POST', `/api/hosts/${host.id}/games/999/launch`, { leaseId })).status).toBe(404);
    expect((await A.req('POST', `/api/hosts/${host.id}/games/620;calc/launch`, { leaseId })).status).toBe(400);
    const r = await A.req('POST', `/api/hosts/${host.id}/games/620/launch`, { leaseId });
    expect(r.status).toBe(200);
    expect(await agent.next('steam.launch')).toMatchObject({ leaseId, appId: '620' });

    // Game reported by the agent shows in the holder's presence and on the host.
    agent.send({ type: 'steam.game', leaseId, appId: '620', name: 'Portal 2' });
    await sleep(150);
    expect((await env.db.query('SELECT game FROM user_presence WHERE user_id=$1', [A.id])).rows[0].game).toBe('Portal 2');
    expect((await A.req('GET', `/api/hosts/${host.id}/games`)).body.currentGame.name).toBe('Portal 2');

    expect((await A.req('POST', `/api/hosts/${host.id}/steam/bigpicture`, { leaseId })).status).toBe(200);
    expect(await agent.next('steam.bigpicture')).toMatchObject({ leaseId });

    // Switch to Whole PC within the same turn: launches are refused there.
    expect((await C.req('POST', `/api/hosts/${host.id}/session/mode`, { leaseId, mode: 'desktop' })).status).toBe(403);
    expect((await A.req('POST', `/api/hosts/${host.id}/session/mode`, { leaseId, mode: 'desktop' })).body.mode).toBe('desktop');
    expect(await agent.next('session.mode')).toMatchObject({ leaseId, mode: 'desktop' });
    expect((await A.req('POST', `/api/hosts/${host.id}/games/620/launch`, { leaseId })).body.error).toBe('wrong_mode');
    expect((await env.db.query(`SELECT count(*)::int n FROM host_leases WHERE host_id=$1 AND state <> 'ended'`, [host.id])).rows[0].n).toBe(1);

    // Owner disables Whole PC: switching to it is refused.
    await env.db.query('UPDATE hosts SET steam_enabled=false WHERE id=$1', [host.id]);
    expect((await A.req('POST', `/api/hosts/${host.id}/session/mode`, { leaseId, mode: 'steam' })).body.error).toBe('mode_disabled');

    // Ending the session clears the game from presence.
    await A.req('POST', `/api/hosts/${host.id}/session/end`);
    await sleep(100);
    expect((await env.db.query('SELECT game FROM user_presence WHERE user_id=$1', [A.id])).rows[0].game).toBeNull();
    agent.ws.close();
  });
});

describe('whole PC launcher', () => {
  const K = (n: number) => n.toString(16).padStart(16, '0');
  async function setup() {
    const { owner, host, code } = await hostWithCode();
    const k = keypair();
    const r = await pair(code, k.raw);
    const agent = connect(r.body.deviceId, k.privateKey);
    const w = await agent.next('welcome');
    expect(w.config.launcher).toMatchObject({ enabled: true, theme: 'nexus', apps: [] });
    agent.send({ type: 'apps.list', apps: [
      { key: K(1), name: 'Discord', folder: 'Discord Inc' },
      { key: K(2), name: 'Spotify' },
      { key: 'C:\\Windows\\cmd.exe', name: 'evil' },
      { key: K(3), name: 'x'.repeat(500) },
    ] });
    await agent.next('launcher.config');
    return { owner, host, agent };
  }

  it('lists only valid apps the agent found, and only to the owner', async () => {
    const { owner, host, agent } = await setup();
    const g = await owner.req('GET', `/api/hosts/${host.id}/launcher`);
    expect(g.status).toBe(200);
    expect(g.body.apps.map((a: any) => a.name)).toEqual(['Discord', 'Spotify']);
    expect(g.body).toMatchObject({ enabled: true, theme: 'nexus', shortcuts: [] });
    const other = await register(env.base);
    expect((await other.req('GET', `/api/hosts/${host.id}/launcher`)).status).toBe(404);
    expect((await other.req('PUT', `/api/hosts/${host.id}/launcher`, { enabled: true, theme: 'steam', shortcuts: [] })).status).toBe(404);
    agent.ws.close();
  });

  it('saves shortcuts and theme, pushes them to the agent, and refuses anything not on the PC', async () => {
    const { owner, host, agent } = await setup();
    const bad = await owner.req('PUT', `/api/hosts/${host.id}/launcher`, { enabled: true, theme: 'steam', shortcuts: [K(9)] });
    expect(bad.body.error).toBe('unknown_app');
    expect((await owner.req('PUT', `/api/hosts/${host.id}/launcher`, { enabled: true, theme: 'steam', shortcuts: ['notepad.exe'] })).status).toBe(400);
    expect((await owner.req('PUT', `/api/hosts/${host.id}/launcher`, { enabled: true, theme: 'pink', shortcuts: [] })).status).toBe(400);
    const ok = await owner.req('PUT', `/api/hosts/${host.id}/launcher`, { enabled: true, theme: 'geforce', shortcuts: [K(2), K(1)] });
    expect(ok.status).toBe(200);
    expect(await agent.next('launcher.config')).toMatchObject({ enabled: true, theme: 'geforce', apps: [{ key: K(2), name: 'Spotify' }, { key: K(1), name: 'Discord' }] });

    // An app that disappears from the PC drops out of the launcher.
    agent.send({ type: 'apps.list', apps: [{ key: K(1), name: 'Discord' }] });
    expect((await agent.next('launcher.config')).apps).toEqual([{ key: K(1), name: 'Discord' }]);
    expect((await owner.req('GET', `/api/hosts/${host.id}/launcher`)).body.shortcuts).toEqual([K(1)]);

    expect((await owner.req('POST', `/api/hosts/${host.id}/launcher/refresh`)).body.ok).toBe(true);
    await agent.next('apps.refresh');
    agent.ws.close();
  });
});
