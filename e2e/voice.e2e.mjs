// Two-browser voice test: two separate Chromium processes, two NEXUS accounts, one real LiveKit SFU.
// Verifies that each client actually receives the other's audio, plus mute, deafen, speaking
// indicators, moderation, reconnection and removal.
//
// Requirements: PostgreSQL (TEST_DATABASE_URL), a livekit-server binary (LIVEKIT_BIN), Playwright + Chromium.
//   node e2e/voice.e2e.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node-tools/node_modules/playwright')); }

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVEKIT_BIN = process.env.LIVEKIT_BIN || 'livekit-server';
const API_PORT = 4100, WEB_PORT = 5190;
const API = `http://127.0.0.1:${API_PORT}`, WEB = `http://127.0.0.1:${WEB_PORT}`;
const DB = process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const procs = [];
const log = (...a) => console.log('[voice-e2e]', ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function start(name, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const lines = [];
  p.stdout.on('data', d => lines.push(String(d)));
  p.stderr.on('data', d => lines.push(String(d)));
  p.on('exit', (c) => { if (c && !p.killedByUs) console.error(`[${name}] exited ${c}\n${lines.join('').slice(-3000)}`); });
  procs.push(p);
  p.output = () => lines.join('');
  return p;
}
async function waitHttp(url, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const r = await fetch(url); if (r.status < 500) return; } catch {} await sleep(250); }
  throw new Error('timeout waiting for ' + url);
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(250); }
  throw new Error(`timeout: ${label} (last=${JSON.stringify(last?.message ?? last)})`);
}
async function api(method, p, body, token) {
  const r = await fetch(API + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const b = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(b)}`);
  return b;
}

async function main() {
  // Fresh database
  const pg = require(path.join(root, 'node_modules/pg'));
  const c = new pg.Client(DB); await c.connect(); await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); await c.end();

  start('livekit', LIVEKIT_BIN, ['--config', 'infra/livekit/livekit.dev.yaml'], {});
  start('server', 'npx', ['tsx', 'apps/server/src/index.ts'], {
    env: {
      NODE_ENV: 'development', PORT: String(API_PORT), HOST: '127.0.0.1', DATABASE_URL: DB,
      ALLOWED_ORIGINS: WEB, PUBLIC_URL: WEB, LIVEKIT_URL: 'ws://127.0.0.1:7880',
      LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret-secret-secret-secret-secret-0123',
      RATE_LIMIT_AUTH_PER_MIN: '1000', UPLOAD_DIR: '/tmp/nexus-e2e-uploads',
    },
  });
  start('vite', 'npx', ['vite', '--port', String(WEB_PORT), '--host', '127.0.0.1', '--strictPort'], { cwd: path.join(root, 'apps/web') });
  await waitHttp('http://127.0.0.1:7880');
  await waitHttp(API + '/api/health');
  log('livekit + server up');

  // The dev LiveKit config sends webhooks to :4000; point a tiny forwarder there if our port differs.
  const http = await import('node:http');
  const fwd = http.createServer((req, res) => {
    const chunks = []; req.on('data', d => chunks.push(d)); req.on('end', async () => {
      try {
        const r = await fetch(API + req.url, { method: req.method, headers: { 'content-type': req.headers['content-type'] ?? 'application/webhook+json', authorization: req.headers.authorization ?? '' }, body: Buffer.concat(chunks) });
        res.writeHead(r.status); res.end(await r.text());
      } catch (e) { res.writeHead(502); res.end(String(e)); }
    });
  });
  await new Promise(r => fwd.listen(4000, '127.0.0.1', r));

  // Two accounts, friends, one group.
  const reg = async (u) => (await api('POST', '/api/auth/register', { email: `${u}@example.com`, username: u, password: 'correct horse battery' }));
  const A = await reg('voice_alice'), B = await reg('voice_bob');
  const fr = await api('POST', '/api/friends/requests', { username: 'voice_bob' }, A.accessToken);
  await api('POST', `/api/friends/requests/${fr.id}/accept`, null, B.accessToken);
  const g = (await api('POST', '/api/groups', { name: 'Voice Test Squad' }, A.accessToken)).group;
  await api('POST', `/api/groups/${g.id}/members`, { userId: B.user.id }, A.accessToken);
  const room = `group:${g.id}`;
  log('accounts + group ready', room);

  // An outsider must not get a token.
  const C = await reg('voice_eve');
  await assert.rejects(api('POST', '/api/voice/token', { room }, C.accessToken), /404/);

  await waitHttp(WEB + '/e2e/voice-harness.html');
  // Two separate browser processes = two independent clients, each with a fake microphone (a beeping tone).
  // A loud, speech-like tone (so the SFU's voice-activity detection marks the speaker as talking).
  const wav = writeToneWav('/tmp/nexus-voice-tone.wav');
  const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'];
  const browserA = await chromium.launch({ args });
  const browserB = await chromium.launch({ args });
  const pageA = await (await browserA.newContext({ permissions: ['microphone'] })).newPage();
  const pageB = await (await browserB.newContext({ permissions: ['microphone'] })).newPage();
  for (const [p, n] of [[pageA, 'A'], [pageB, 'B']]) p.on('console', m => { if (m.type() === 'error') console.log(`[browser ${n}]`, m.text()); });
  await pageA.goto(`${WEB}/e2e/voice-harness.html?api=${encodeURIComponent(API)}&token=${A.accessToken}`);
  await pageB.goto(`${WEB}/e2e/voice-harness.html?api=${encodeURIComponent(API)}&token=${B.accessToken}`);
  await pageA.waitForFunction(() => window.ready);
  await pageB.waitForFunction(() => window.ready);

  const st = (p) => p.evaluate(() => window.vc.state);
  const stats = (p) => p.evaluate(() => window.vc.inboundAudioStats());

  await pageA.evaluate((r) => window.vc.join(r), room);
  await pageB.evaluate((r) => window.vc.join(r), room);
  await until(async () => (await st(pageA)).status === 'connected' && (await st(pageB)).status === 'connected', 'both connected');
  await until(async () => (await st(pageA)).participants.length === 2 && (await st(pageB)).participants.length === 2, 'both see 2 participants');
  log('both clients connected and see each other');

  // 1) Real audio flows both ways: bytes and audio energy increase on each receiver.
  const e1A = await until(async () => { const s = await stats(pageA); return s[0]?.energy > 0 && s[0]; }, 'A receives B audio energy');
  const e1B = await until(async () => { const s = await stats(pageB); return s[0]?.energy > 0 && s[0]; }, 'B receives A audio energy');
  await sleep(1500);
  const e2A = (await stats(pageA))[0], e2B = (await stats(pageB))[0];
  assert.ok(e2A.bytes > e1A.bytes && e2A.energy > e1A.energy, 'A keeps receiving audio from B');
  assert.ok(e2B.bytes > e1B.bytes && e2B.energy > e1B.energy, 'B keeps receiving audio from A');
  assert.equal(e2A.identity, B.user.id); assert.equal(e2B.identity, A.user.id);
  log(`audio flowing: A<-B ${e2A.bytes}B energy ${e2A.energy.toFixed(4)}, B<-A ${e2B.bytes}B energy ${e2B.energy.toFixed(4)}`);

  // 2) Speaking indicator fires from the fake beep.
  await until(async () => (await st(pageA)).participants.some(p => !p.isLocal && p.speaking) || (await st(pageB)).participants.some(p => !p.isLocal && p.speaking), 'speaking indicator', 20000);
  log('speaking indicator observed');

  // 3) Backend sees both participants via LiveKit webhooks.
  await until(async () => (await api('GET', `/api/voice/rooms/${room}`, null, A.accessToken)).participants.length === 2, 'webhook participants = 2');
  log('server-side room membership updated via webhooks');

  // 4) Mute: B sees A as muted, and A's audio energy stops increasing at B.
  await pageA.evaluate(() => window.vc.setMuted(true));
  await until(async () => (await st(pageB)).participants.find(p => p.identity === A.user.id)?.muted, 'B sees A muted');
  await sleep(800);
  const m1 = (await stats(pageB))[0]; await sleep(1500); const m2 = (await stats(pageB))[0];
  assert.ok(m2.energy - m1.energy < 1e-6, `no audio energy from A while muted (delta ${m2.energy - m1.energy})`);
  await pageA.evaluate(() => window.vc.setMuted(false));
  await until(async () => !(await st(pageB)).participants.find(p => p.identity === A.user.id)?.muted, 'B sees A unmuted');
  await until(async () => { const a = (await stats(pageB))[0]; await sleep(700); const b = (await stats(pageB))[0]; return b.energy > a.energy; }, 'audio resumes after unmute');
  log('mute/unmute verified');

  // 5) Deafen: B's playback elements are muted and B's mic is muted too.
  await pageB.evaluate(() => window.vc.setDeafened(true));
  const deaf = await pageB.evaluate(() => ({ els: [...document.querySelectorAll('audio')].map(a => a.muted), state: window.vc.state }));
  assert.ok(deaf.els.length >= 1 && deaf.els.every(Boolean), 'all remote audio muted locally when deafened');
  assert.equal(deaf.state.muted, true);
  await until(async () => (await st(pageA)).participants.find(p => p.identity === B.user.id)?.muted, 'A sees B muted while deafened');
  await pageB.evaluate(() => window.vc.setDeafened(false));
  await until(async () => !(await st(pageA)).participants.find(p => p.identity === B.user.id)?.muted, 'B unmuted after undeafen');
  log('deafen/undeafen verified');

  // 6) Push-to-talk: muted until held.
  await pageA.evaluate(() => window.vc.setPushToTalk(true));
  await until(async () => (await st(pageB)).participants.find(p => p.identity === A.user.id)?.muted, 'PTT idle = muted');
  await pageA.evaluate(() => window.vc.setPttHeld(true));
  await until(async () => !(await st(pageB)).participants.find(p => p.identity === A.user.id)?.muted, 'PTT held = live');
  await pageA.evaluate(() => window.vc.setPushToTalk(false));
  log('push-to-talk verified');

  // 7) Reconnect after a signalling drop and after a full reconnect.
  await pageB.evaluate(() => window.vc.room.simulateScenario('signal-reconnect'));
  await until(async () => (await st(pageB)).status === 'connected' && (await st(pageB)).participants.length === 2, 'B back after signal reconnect');
  await pageB.evaluate(() => window.vc.room.simulateScenario('full-reconnect'));
  await until(async () => (await st(pageB)).status === 'connected' && (await st(pageB)).participants.length === 2, 'B back after full reconnect', 25000);
  await until(async () => { const a = (await stats(pageB))[0]; await sleep(700); const b = (await stats(pageB))[0]; return b && a && b.energy > a.energy; }, 'audio after reconnect');
  log('reconnection verified');

  // 7b) A dropped connection that LiveKit can't resume (laptop sleep, Wi-Fi switch). LiveKit stops our
  // mic when the room drops, so the client must start a fresh one when it rejoins, or the others
  // stop hearing us until the page is reloaded.
  const hears = (p, label) => until(async () => { const a = (await stats(p))[0]; await sleep(700); const b = (await stats(p))[0]; return b && a && b.bytes > a.bytes && b.energy > a.energy; }, label, 20000);
  await pageB.evaluate(() => window.vc.room.disconnect());
  await until(async () => (await st(pageB)).status === 'connected' && (await st(pageB)).participants.length === 2, 'B rejoined after a dropped connection', 25000);
  await hears(pageA, 'A hears B again after B rejoined');
  await hears(pageB, 'B hears A after B rejoined');
  log('mic and speakers recover after a dropped connection');

  // 7c) Leave and join again in the same page (no reload): audio must flow both ways again.
  await pageB.evaluate(() => window.vc.leave());
  await until(async () => (await st(pageA)).participants.length === 1, 'A alone after B left');
  await pageB.evaluate((r) => window.vc.join(r), room);
  await until(async () => (await st(pageB)).status === 'connected' && (await st(pageB)).participants.length === 2, 'B back after leave + join');
  await hears(pageA, 'A hears B after B rejoined without a reload');
  await hears(pageB, 'B hears A after rejoining without a reload');
  log('leave + join again without a reload verified');

  // 7d) The browser blocks voice playback (autoplay rules): the client reports it, and startAudio()
  // (called from the "Turn on sound" button or the next click) brings the sound back without a reload.
  await pageB.evaluate(() => { const r = window.vc.room; r.audioEnabled = false; r.emit('audioPlaybackChanged', false); });
  await until(async () => (await st(pageB)).audioBlocked === true, 'B told that sound is blocked');
  await pageB.evaluate(() => window.vc.startAudio());
  await until(async () => (await st(pageB)).audioBlocked === false, 'B sound turned back on');
  const els = await pageB.evaluate(() => [...document.querySelectorAll('audio')].map(a => ({ paused: a.paused, muted: a.muted, id: a.dataset.identity })));
  assert.ok(els.filter(a => a.id).length === 1 && els.filter(a => a.id).every(a => !a.paused && !a.muted), 'B audio elements playing: ' + JSON.stringify(els));
  await hears(pageB, 'B hears A after turning sound back on');
  log('blocked sound recovers with one click');

  // 8) Moderation: the owner server-mutes B; B (a member) cannot mute the owner.
  await assert.rejects(api('POST', `/api/voice/rooms/${room}/mute`, { userId: A.user.id }, B.accessToken), /403/);
  await api('POST', `/api/voice/rooms/${room}/mute`, { userId: B.user.id }, A.accessToken);
  await until(async () => (await st(pageA)).participants.find(p => p.identity === B.user.id)?.muted, 'B server-muted');
  log('host mute verified');

  // 9) Removing B from the group disconnects B from voice.
  await api('DELETE', `/api/groups/${g.id}/members/${B.user.id}`, null, A.accessToken);
  await until(async () => (await st(pageB)).error?.code === 'removed', 'B removed from voice');
  await until(async () => (await st(pageA)).participants.length === 1, 'A alone');
  await assert.rejects(api('POST', '/api/voice/token', { room }, B.accessToken), /404/);
  log('removal enforcement verified');

  await browserA.close(); await browserB.close();
  fwd.close();
  log('ALL VOICE CHECKS PASSED');
}

main().then(() => cleanup(0)).catch((e) => { console.error(e); for (const p of procs) console.error(p.spawnargs.join(' '), '\n', p.output().slice(-2000)); cleanup(1); });
function writeToneWav(file) {
  const rate = 48000, secs = 6, n = rate * secs;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    // syllable-like amplitude envelope at ~4 Hz over a 220 Hz voice with harmonics
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    const v = env * (0.6 * Math.sin(2 * Math.PI * 220 * t) + 0.25 * Math.sin(2 * Math.PI * 440 * t) + 0.1 * Math.sin(2 * Math.PI * 660 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 30000))), 44 + i * 2);
  }
  require('node:fs').writeFileSync(file, buf);
  return file;
}
function cleanup(code) { for (const p of procs) { p.killedByUs = true; try { process.kill(-p.pid, 'SIGTERM'); } catch {} } setTimeout(() => process.exit(code), 500); }
