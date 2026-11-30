import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { generateKeyPairSync, sign, createPublicKey } from 'node:crypto';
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
