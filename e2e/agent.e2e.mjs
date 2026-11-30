// Host agent integration test: the real Go agent binary against the real NEXUS server and PostgreSQL.
// Verifies pairing with a one-time code, Ed25519 challenge auth, the queue/lease handover through the
// agent (session.start → started → active, end → stop → cleanup confirmed → next offer), agent loss
// handling, and device revocation stopping the agent.
//
// Streaming itself runs in --simulate-streaming mode here (no Sunshine on Linux CI). Requirements:
// PostgreSQL (TEST_DATABASE_URL) and Go.   node e2e/agent.e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 4101, API = `http://127.0.0.1:${API_PORT}`;
const DB = process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const procs = [];
const log = (...a) => console.log('[agent-e2e]', ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function start(name, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const lines = [];
  p.stdout.on('data', d => lines.push(String(d)));
  p.stderr.on('data', d => lines.push(String(d)));
  p.exited = new Promise(r => p.on('exit', (code) => r(code)));
  procs.push(p);
  p.output = () => lines.join('');
  return p;
}
function kill(p) { if (p.exitCode === null) { p.killedByUs = true; try { process.kill(-p.pid, 'SIGTERM'); } catch {} } }
async function waitHttp(url, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const r = await fetch(url); if (r.status < 500) return; } catch {} await sleep(250); }
  throw new Error('timeout waiting for ' + url);
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(200); }
  throw new Error(`timeout: ${label} (last=${JSON.stringify(last?.message ?? last)})`);
}
async function api(method, p, body, token) {
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const b = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(b)}`);
  return b;
}

async function main() {
  const pg = require(path.join(root, 'node_modules/pg'));
  const db = new pg.Client(DB); await db.connect(); await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nexus-agent-e2e-'));
  const bin = path.join(tmp, 'nexus-host-agent');
  execFileSync('go', ['build', '-o', bin, './cmd/nexus-host-agent'], { cwd: path.join(root, 'host-agent'), stdio: 'inherit', env: { ...process.env, GOTOOLCHAIN: 'local' } });
  log('agent built');

  const server = start('server', 'npx', ['tsx', 'apps/server/src/index.ts'], {
    env: { NODE_ENV: 'development', PORT: String(API_PORT), HOST: '127.0.0.1', DATABASE_URL: DB, PUBLIC_URL: API, ALLOWED_ORIGINS: API,
      RATE_LIMIT_AUTH_PER_MIN: '1000', UPLOAD_DIR: path.join(tmp, 'uploads'), QUEUE_SWEEP_INTERVAL_MS: '250', LEASE_GRACE_SEC: '2' },
  });
  await waitHttp(API + '/api/health');
  log('server up');

  const reg = async (u) => api('POST', '/api/auth/register', { email: `${u}@example.com`, username: u, password: 'correct horse battery' });
  const O = await reg('agent_owner'), A = await reg('agent_alice'), B = await reg('agent_bob');
  const host = (await api('POST', '/api/hosts', { name: 'Living Room PC' }, O.accessToken)).host;
  for (const f of [A, B]) {
    const fr = await api('POST', '/api/friends/requests', { username: f.user.username }, O.accessToken);
    await api('POST', `/api/friends/requests/${fr.id}/accept`, null, f.accessToken);
    await api('POST', `/api/hosts/${host.id}/access`, { userId: f.user.id }, O.accessToken);
  }
  const qs = (c) => api('GET', `/api/hosts/${host.id}/queue`, null, c.accessToken);

  // 1. Pairing with the one-time code.
  const { code } = await api('POST', `/api/hosts/${host.id}/pairing`, null, O.accessToken);
  const cfg = path.join(tmp, 'agent.json');
  execFileSync(bin, ['pair', '--config', cfg, '--server', API, '--code', code], { stdio: 'inherit' });
  const saved = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(saved.hostId, host.id);
  assert.equal(statSync(cfg).mode & 0o077, 0, 'config must not be readable by others');
  const dev = (await db.query('SELECT * FROM host_devices WHERE host_id=$1', [host.id])).rows[0];
  assert.ok(dev && !JSON.stringify(dev).includes(saved.privateKey), 'server stores only the public key');
  assert.throws(() => execFileSync(bin, ['pair', '--config', path.join(tmp, 'x.json'), '--server', API, '--code', code], { stdio: 'pipe' }), 'a code works once');
  log('✓ paired; code is single-use; only the public key is on the server');

  // 2. Run the agent; the host goes online.
  assert.equal((await qs(A)).status, 'offline');
  let agent = start('agent', bin, ['run', '--config', cfg, '--simulate-streaming']);
  await until(async () => (await qs(A)).status !== 'offline', 'host online');
  const devs = (await api('GET', `/api/hosts/${host.id}/devices`, null, O.accessToken)).devices;
  assert.equal(devs[0].connected, true);
  log('✓ agent authenticated with its key; host online');

  // 3. A queues and plays; B waits.
  await api('POST', `/api/hosts/${host.id}/queue`, { mode: 'steam' }, A.accessToken);
  await api('POST', `/api/hosts/${host.id}/queue`, { mode: 'desktop' }, B.accessToken);
  await api('POST', `/api/hosts/${host.id}/queue/offer/accept`, null, A.accessToken);
  let s = await until(async () => { const s = await qs(B); return s.activePlayer?.state === 'active' && s; }, 'A active via agent');
  assert.equal(s.activePlayer.user.id, A.user.id);
  assert.equal(s.me.lease, null);
  assert.equal(s.me.position, 1);
  log('✓ agent confirmed session.start; A is the one active player, B waits at position 1');

  // 4. A ends; the next offer only comes after the agent confirms cleanup.
  await api('POST', `/api/hosts/${host.id}/session/end`, null, A.accessToken);
  s = await until(async () => { const s = await qs(B); return s.me.lease?.state === 'offered' && s; }, 'B offered after cleanup');
  const ended = (await db.query(`SELECT state, cleanup FROM host_leases WHERE user_id=$1 AND host_id=$2`, [A.user.id, host.id])).rows[0];
  assert.equal(ended.state, 'ended');
  assert.equal(ended.cleanup.streamStopped, true);
  log('✓ session.stop → agent reported cleanup → B offered');

  // 5. B plays; the agent dies; the lease goes to grace and is released when the agent does not return.
  await api('POST', `/api/hosts/${host.id}/queue/offer/accept`, null, B.accessToken);
  await until(async () => (await qs(B)).activePlayer?.user.id === B.user.id && (await qs(B)).activePlayer.state === 'active', 'B active');
  kill(agent); await agent.exited;
  await until(async () => (await qs(B)).status === 'offline', 'host offline after agent loss');
  log('✓ agent loss detected; host offline');

  // Restart: the agent reconnects and the server reconciles (no orphaned lease keeps the PC locked).
  agent = start('agent', bin, ['run', '--config', cfg, '--simulate-streaming']);
  await until(async () => (await qs(B)).status !== 'offline', 'host back online');
  const live = (await db.query(`SELECT count(*)::int n FROM host_leases WHERE host_id=$1 AND state NOT IN ('ended')`, [host.id])).rows[0].n;
  assert.ok(live <= 1, 'never more than one live lease');
  log('✓ agent reconnected; at most one live lease');

  // 6. Revoking the device makes the agent stop for good.
  await api('DELETE', `/api/hosts/${host.id}/devices/${dev.id}`, null, O.accessToken);
  const code2 = await Promise.race([agent.exited, sleep(10000).then(() => 'still running')]);
  assert.notEqual(code2, 'still running', 'agent must exit when its device is revoked');
  assert.notEqual(code2, 0);
  assert.match(agent.output(), /unpaired|revoked/i);
  await until(async () => (await qs(B)).status === 'offline', 'host offline after revoke');
  const again = start('agent', bin, ['run', '--config', cfg, '--simulate-streaming']);
  const code3 = await Promise.race([again.exited, sleep(10000).then(() => 'still running')]);
  assert.notEqual(code3, 'still running', 'a revoked device cannot reconnect');
  log('✓ revoked device disconnected and cannot reconnect');

  await db.end();
  log('ALL AGENT CHECKS PASSED');
  void server;
}

main().then(() => { procs.forEach(kill); process.exit(0); }, (e) => {
  console.error('[agent-e2e] FAILED:', e);
  for (const p of procs) console.error(`--- ${p.spawnargs.slice(0, 3).join(' ')} ---\n${p.output().slice(-2500)}`);
  procs.forEach(kill); process.exit(1);
});
