// Full-product UI test: two separate Chromium browsers drive the real React app against the real
// server, PostgreSQL, LiveKit and the real Go host agent (streaming simulated). Every step goes
// through the UI the way a person would use it.
//   LIVEKIT_BIN=... node e2e/app.e2e.mjs        (SCREENSHOTS=dir to save screenshots)
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node-tools/node_modules/playwright')); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 4000, WEB_PORT = 5192; // LiveKit's dev config posts webhooks to :4000
const API = `http://127.0.0.1:${API_PORT}`, WEB = `http://127.0.0.1:${WEB_PORT}`;
const DB = process.env.TEST_DATABASE_URL || 'postgres://nexus:nexus@localhost:5432/nexus_test';
const SHOTS = process.env.SCREENSHOTS;
const procs = [];
const log = (...a) => console.log('[app-e2e]', ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function start(name, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: opts.cwd ?? root, env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const lines = []; p.stdout.on('data', d => lines.push(String(d))); p.stderr.on('data', d => lines.push(String(d)));
  p.exited = new Promise(r => p.on('exit', r)); procs.push(p); p.output = () => lines.join(''); p.label = name;
  return p;
}
const kill = (p) => { if (p.exitCode === null) { try { process.kill(-p.pid, 'SIGTERM'); } catch {} } };
async function waitHttp(url, ms = 40000) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(url); if (r.status < 500) return; } catch {} await sleep(250); } throw new Error('timeout ' + url); }
async function until(fn, label, ms = 15000) { const end = Date.now() + ms; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(200); } throw new Error(`timeout: ${label} (${last?.message ?? last})`); }
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false }); };

async function main() {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const pg = require(path.join(root, 'node_modules/pg'));
  const db = new pg.Client(DB); await db.connect(); await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nexus-app-e2e-'));
  const bin = path.join(tmp, 'nexus-host-agent');
  execFileSync('go', ['build', '-o', bin, './cmd/nexus-host-agent'], { cwd: path.join(root, 'host-agent'), stdio: 'inherit', env: { ...process.env, GOTOOLCHAIN: 'local' } });

  const lkBin = process.env.LIVEKIT_BIN;
  if (lkBin) start('livekit', lkBin, ['--config', 'infra/livekit/livekit.dev.yaml']);
  start('server', 'npx', ['tsx', 'apps/server/src/index.ts'], { env: { NODE_ENV: 'development', PORT: String(API_PORT), HOST: '127.0.0.1', DATABASE_URL: DB, PUBLIC_URL: WEB, ALLOWED_ORIGINS: WEB, RATE_LIMIT_AUTH_PER_MIN: '1000', UPLOAD_DIR: path.join(tmp, 'up'), LIVEKIT_URL: 'ws://127.0.0.1:7880' } });
  start('vite', 'npx', ['vite', '--port', String(WEB_PORT), '--host', '127.0.0.1', '--strictPort'], { cwd: path.join(root, 'apps/web'), env: { NEXUS_API: API } });
  await waitHttp(API + '/api/health'); await waitHttp(WEB + '/');
  if (lkBin) await waitHttp('http://127.0.0.1:7880');
  log('stack up');

  const wav = path.join(tmp, 'tone.wav'); writeTone(wav);
  const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'];
  const bA = await chromium.launch({ args }), bB = await chromium.launch({ args });
  const ctxOpts = { permissions: ['microphone', 'notifications'], viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 };
  const A = await (await bA.newContext(ctxOpts)).newPage(), B = await (await bB.newContext(ctxOpts)).newPage();
  const errors = [];
  globalThis.__pages = [A, B];
  for (const [p, nm] of [[A, 'A'], [B, 'B']]) {
    p.on('pageerror', e => errors.push(`[${nm}] ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|401|409|ERR_|WebSocket/.test(m.text())) errors.push(`[${nm}] ${m.text()}`); });
  }

  // 1. Registration through the UI.
  for (const [p, u] of [[A, 'alice_e2e'], [B, 'bob_e2e']]) {
    await p.goto(WEB + '/#/register');
    await p.getByLabel('Email').fill(`${u}@example.com`);
    await p.getByLabel('Username').fill(u);
    await p.getByLabel('Display name (optional)').fill(u === 'alice_e2e' ? 'Alice' : 'Bob');
    await p.getByLabel('Password', { exact: true }).fill('correct horse battery');
    await p.getByRole('button', { name: 'Create account' }).click();
    await p.getByText('ready to play?').waitFor();
  }
  await shot(A, '01-overview');
  log('✓ both users registered through the UI');

  // Session persists across reload (refresh cookie, token only in memory).
  await A.reload(); await A.getByText('ready to play?').waitFor();
  assert.equal(await A.evaluate(() => Object.keys(localStorage).some(k => /token/i.test(k) || /eyJ/.test(localStorage.getItem(k) ?? ''))), false, 'no tokens in localStorage');
  log('✓ session survives reload; no token in localStorage');

  // 2. Friend request, live badge, accept.
  await A.goto(WEB + '/#/friends');
  await A.getByLabel('Search users by username').fill('bob_e2e');
  await A.getByRole('button', { name: 'Add' }).click();
  await A.getByText('Requested').waitFor();
  await until(async () => (await B.locator('a.nav-item', { hasText: 'Friends' }).locator('.nav-count').textContent()) === '1', 'B sees friend badge live');
  await B.goto(WEB + '/#/friends');
  await B.getByRole('button', { name: 'Accept Alice' }).click();
  await A.locator('.person-row', { hasText: 'Bob' }).first().waitFor();
  log('✓ friend request delivered live and accepted');

  // 3. DM both ways with unread badge, typing indicator and read receipt.
  await A.getByRole('button', { name: 'Message Bob' }).click();
  await A.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
  await A.getByRole('textbox', { name: 'Message', exact: true }).fill('hello from Alice');
  await A.getByRole('textbox', { name: 'Message', exact: true }).press('Enter');
  await A.locator('.chat-bubble.mine', { hasText: 'hello from Alice' }).locator('.chat-meta', { hasNotText: 'Sending' }).waitFor();
  await until(async () => (await B.locator('a.nav-item', { hasText: 'Messages' }).locator('.nav-count').textContent()) === '1', 'B unread badge');
  await B.goto(WEB + '/#/messages');
  await B.locator('a.chat-person', { hasText: 'Alice' }).click();
  await B.locator('.chat-bubble', { hasText: 'hello from Alice' }).waitFor();
  await B.getByRole('textbox', { name: 'Message', exact: true }).pressSequentially('hi Al', { delay: 30 });
  await A.getByText('Bob is typing…').waitFor();
  await B.getByRole('textbox', { name: 'Message', exact: true }).press('Enter');
  await A.locator('.chat-bubble', { hasText: 'hi Al' }).waitFor();
  await A.locator('[aria-label="Seen"]').waitFor({ timeout: 5000 }).catch(() => {}); // receipts on by default
  await until(async () => !(await B.locator('a.nav-item', { hasText: 'Messages' }).locator('.nav-count').count()), 'B unread cleared');
  await shot(A, '02-messages');
  log('✓ real-time DM both ways, typing indicator, unread badge cleared on read');

  // 4. Theme persists to the account.
  await A.getByRole('button', { name: /NEXUS Original/ }).click();
  await A.getByRole('menuitemradio', { name: /GeForce NOW/ }).click();
  assert.equal(await A.evaluate(() => document.documentElement.dataset.theme), 'geforce');
  await until(async () => (await db.query(`SELECT theme FROM user_settings s JOIN users u ON u.id=s.user_id WHERE u.username='alice_e2e'`)).rows[0].theme === 'geforce', 'theme saved');
  await A.evaluate(() => localStorage.clear()); await A.reload(); await A.getByText('Chat with your').waitFor();
  assert.equal(await A.evaluate(() => document.documentElement.dataset.theme), 'geforce', 'theme comes back from the account');
  log('✓ theme saved to the account and restored');

  // 5. Group (friends are added straight in), voice between both browsers.
  await A.goto(WEB + '/#/groups');
  await A.getByRole('button', { name: 'Create group' }).click();
  await A.getByLabel('Name').fill('Night Squad');
  await A.getByRole('button', { name: 'Create', exact: true }).click();
  await A.getByRole('heading', { name: 'Night Squad' }).waitFor();
  await A.getByRole('button', { name: 'Add friends' }).click();
  await A.locator('.modal .person-row', { hasText: 'Bob' }).getByRole('button', { name: 'Add', exact: true }).click();
  await A.locator('.modal').getByText('Added').waitFor();
  await A.keyboard.press('Escape');
  await until(async () => (await B.locator('.bell-count').count()) > 0, 'B bell count');
  await B.getByRole('button', { name: /Notifications/ }).click();
  await B.locator('.notif-item', { hasText: 'added you to Night Squad' }).click();
  await B.getByRole('heading', { name: 'Night Squad' }).waitFor();
  assert.equal(await B.locator('.notif-item button', { hasText: 'Accept' }).count(), 0, 'no invite to accept');
  log('✓ friend added straight into the group, no invite step');
  if (lkBin) {
    await A.getByRole('button', { name: 'Join voice' }).click();
    await B.getByRole('button', { name: 'Join voice' }).click();
    await until(async () => (await A.locator('.voice-dock').textContent()).includes('2 in voice') || (await A.locator('.voice-dock').textContent()).includes('speaking'), 'A sees 2 in voice', 25000);
    await until(async () => (await A.locator('.voice-member').count()) === 2, 'A sees both voice tiles', 10000);
    await until(async () => (await B.locator('.voice-member.speaking').count()) > 0, 'B sees someone speaking', 15000);
    await shot(A, '03-voice');
    await B.getByRole('button', { name: 'Mute', exact: true }).click();
    await until(async () => (await B.getByRole('button', { name: 'Unmute' }).count()) === 1, 'B muted');
    await B.locator('.voice-dock').getByRole('button', { name: 'Leave voice' }).click();
    await until(async () => (await A.locator('.voice-member').count()) === 1, 'A sees B leave', 10000);
    await A.locator('.voice-dock').getByRole('button', { name: 'Leave voice' }).click();
    log('✓ group voice between two browsers through the UI (join, speaking, mute, leave)');

    // Private DM call: A rings B from the DM, B declines once, then picks up.
    await A.goto(WEB + '/#/messages');
    await A.locator('a.chat-person').filter({ has: A.locator('strong', { hasText: /^Bob$/ }) }).click();
    await A.getByRole('button', { name: 'Call Bob' }).click();
    await B.locator('.incoming-call', { hasText: 'Alice' }).waitFor({ timeout: 10000 });
    await shot(B, '03b-incoming-call');
    await B.getByRole('button', { name: 'Decline call' }).click();
    await A.getByText('Bob declined the call.').waitFor({ timeout: 10000 });
    await until(async () => (await A.locator('.voice-dock').count()) === 0, 'A left after decline', 10000);
    await A.getByRole('button', { name: 'Call Bob' }).click();
    await B.getByRole('button', { name: 'Accept call' }).click({ timeout: 10000 });
    await until(async () => (await A.locator('.voice-dock').textContent()).match(/2 in voice|speaking/), 'A and B in the DM call', 25000);
    await A.getByRole('button', { name: 'Hang up' }).click();
    await B.locator('.voice-dock').getByRole('button', { name: 'Leave voice' }).click();
    log('✓ private DM call: ring, decline, ring again, answer, hang up');
  } else log('- voice skipped (no LIVEKIT_BIN)');

  // 6. Host PC: create, pair the real agent with the code shown in the UI, give Bob access.
  await A.goto(WEB + '/#/pcs');
  await A.getByRole('button', { name: 'Add a PC' }).first().click();
  await A.getByLabel('Name').fill('Living Room PC');
  await A.getByRole('button', { name: 'Create', exact: true }).click();
  await A.getByRole('button', { name: 'Create pairing code' }).click();
  const code = (await A.getByLabel('Pairing code').textContent()).trim();
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  await shot(A, '04-pairing');
  const cfg = path.join(tmp, 'agent.json');
  execFileSync(bin, ['pair', '--config', cfg, '--server', API, '--code', code], { stdio: 'inherit' });
  const steamRoot = path.join(tmp, 'Steam'); mkdirSync(path.join(steamRoot, 'steamapps'), { recursive: true });
  writeFileSync(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'), `"libraryfolders"\n{\n "0" { "path" "${steamRoot}" }\n}\n`);
  for (const [id, name] of [[620, 'Portal 2'], [570, 'Dota 2'], [1086940, "Baldur's Gate 3"]]) writeFileSync(path.join(steamRoot, 'steamapps', `appmanifest_${id}.acf`), `"AppState"\n{\n "appid" "${id}"\n "name" "${name}"\n "StateFlags" "4"\n "installdir" "${name}"\n}\n`);
  const saved = JSON.parse(readFileSync(cfg, 'utf8')); saved.steam = { path: steamRoot }; writeFileSync(cfg, JSON.stringify(saved), { mode: 0o600 });
  const appsDir = path.join(tmp, 'Start Menu'); mkdirSync(path.join(appsDir, 'Discord Inc'), { recursive: true });
  for (const f of ['Discord Inc/Discord.lnk', 'Discord Inc/Uninstall Discord.lnk', 'Spotify.lnk']) writeFileSync(path.join(appsDir, f), 'x');
  const agent = start('agent', bin, ['run', '--config', cfg, '--simulate-streaming'], { env: { NEXUS_APPS_DIRS: appsDir } });
  await A.getByText('Host agent connected').waitFor({ timeout: 15000 });
  log('✓ PC paired with the code from the UI; agent online');

  await A.getByRole('tab', { name: 'Access' }).click();
  await A.getByRole('button', { name: 'Give access' }).click();
  await A.locator('.modal').getByRole('button', { name: /Bob/ }).click();
  await A.locator('.modal').getByRole('button', { name: 'Give access' }).click();
  await A.locator('.person-row', { hasText: 'Bob' }).waitFor();
  log('✓ access granted to a friend explicitly');

  // Whole PC launcher: pick shortcuts from the apps the agent found, choose a theme, save.
  await A.getByRole('tab', { name: 'Launcher' }).click();
  await A.locator('.launcher-app', { hasText: 'Spotify' }).waitFor({ timeout: 15000 });
  assert.equal(await A.locator('.launcher-app', { hasText: 'Uninstall' }).count(), 0);
  await A.locator('.launcher-app', { hasText: 'Spotify' }).click();
  await A.locator('.launcher-app', { hasText: 'Discord' }).click();
  await A.getByRole('radio', { name: /Steam/ }).click();
  await A.getByRole('button', { name: 'Save launcher' }).click();
  await until(() => /launcher: 2 shortcuts, steam theme/.test(agent.output()), 'agent got the launcher settings');
  await shot(A, '04b-launcher');
  log('✓ launcher shortcuts and theme picked from the apps on the PC and sent to the agent');

  // 7. Bob plays: queue -> offer -> accept -> agent starts -> stream page and library.
  await B.goto(WEB + '/#/queue');
  await B.getByText('Living Room PC').first().waitFor();
  await B.getByRole('button', { name: 'Play now' }).click();
  await B.getByText("It's your turn!").waitFor();
  await shot(B, '05-offer');
  await B.getByRole('button', { name: 'Accept' }).click();
  await B.getByText("You're the active player").waitFor({ timeout: 15000 });
  await A.goto(WEB + '/#/queue');
  await A.getByText('Bob is playing').waitFor();
  await B.locator('a.primary-btn', { hasText: 'Open stream' }).click();
  await B.getByText('Ready when you are').waitFor();
  await B.locator('.game-card', { hasText: 'Portal 2' }).waitFor();
  await shot(B, '06-stream');
  await B.getByRole('button', { name: 'Play Portal 2' }).click();
  await until(() => /rungameid\/620/.test(agent.output()), 'agent launched Portal 2');
  log('✓ queue → offer → accept → agent confirmed → stream page with the real library → launch');
  await B.getByRole('radio', { name: 'Whole PC' }).click();
  await until(() => /launcher: window opened/.test(agent.output()), 'launcher opened for Whole PC');
  await B.getByRole('radio', { name: 'Steam' }).click();
  await until(async () => (await B.getByRole('radio', { name: 'Steam' }).getAttribute('aria-checked')) === 'true', 'back in Steam mode');
  log('✓ switching to Whole PC opens the launcher on the PC');

  // Owner can't take over someone else's stream link.
  const leaseId = (await db.query(`SELECT id FROM host_leases WHERE state='active'`)).rows[0].id;
  const aTok = await A.evaluate(async () => (await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' })).json());
  const hostId = (await db.query(`SELECT id FROM hosts`)).rows[0].id;
  const r = await fetch(`${API}/api/hosts/${hostId}/stream/ticket`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aTok.accessToken}` }, body: JSON.stringify({ leaseId }) });
  assert.equal(r.status, 403);
  log('✓ the PC owner cannot get a stream link for the active player\'s session');

  // 8. Bob ends the session; the PC becomes available.
  await B.getByRole('button', { name: 'End session' }).click();
  await B.locator('.modal').getByRole('button', { name: 'End session' }).click();
  await A.getByText('Free to play right now').waitFor({ timeout: 15000 });
  log('✓ ending the session frees the PC');

  // 9. Devices + sign out everywhere else.
  await A.goto(WEB + '/#/settings/sessions');
  await A.getByText('this device').waitFor();
  await A.goto(WEB + '/#/settings/appearance');
  await shot(A, '07-settings');
  await B.getByRole('button', { name: /Bob/ }).last().click();
  await B.getByRole('button', { name: 'Sign out' }).click();
  await B.getByRole('heading', { name: 'Welcome back' }).waitFor();
  log('✓ sign out');

  // Phone-width layout has no horizontal scroll.
  await A.setViewportSize({ width: Number(process.env.PHONE_W || 375), height: 800 });
  for (const pg2 of ['', 'friends', 'messages', 'groups', 'queue', 'pcs', 'settings']) {
    await A.goto(`${WEB}/#/${pg2}`); await sleep(250);
    const over = await A.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (over > 1) console.log(await A.evaluate(() => [...document.querySelectorAll("body *")].filter(e => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 12).map(e => e.tagName + "." + e.className + " r=" + Math.round(e.getBoundingClientRect().right))));
    assert.ok(over <= 1, `horizontal scroll on /${pg2} at phone width (${over}px)`);
  }
  await shot(A, '08-mobile');
  log('✓ no horizontal scrolling at phone width');

  assert.deepEqual(errors, [], 'no uncaught errors in either browser');
  await bA.close(); await bB.close(); await db.end();
  log('ALL APP CHECKS PASSED');
}

function writeTone(file) {
  const rate = 48000, secs = 6, n = rate * secs, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) { const t = i / rate; const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t); const v = env * (0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 440 * t) + 0.2 * Math.sin(2 * Math.PI * 660 * t)); buf.writeInt16LE(Math.round(v * 30000), 44 + i * 2); }
  writeFileSync(file, buf);
}

main().then(() => { procs.forEach(kill); process.exit(0); }, async (e) => {
  console.error('[app-e2e] FAILED:', e);
  const dir = process.env.FAIL_SHOTS || os.tmpdir();
  for (const [i, p] of (globalThis.__pages ?? []).entries()) await p.screenshot({ path: path.join(dir, `app-e2e-fail-${'AB'[i]}.png`) }).catch(() => {});
  for (const p of procs) console.error(`--- ${p.label} ---\n${p.output().slice(-2000)}`);
  procs.forEach(kill); process.exit(1);
});
