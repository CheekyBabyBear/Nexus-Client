// Games tab UI test: the real React app, server, PostgreSQL and Go host agent (streaming simulated).
// Pick a game from the list -> join that PC's queue -> accept the turn -> the game opens by itself.
//   node e2e/games.e2e.mjs        (SCREENSHOTS=dir to save screenshots)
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
const log = (...a) => console.log('[games-e2e]', ...a);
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
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nexus-games-e2e-'));
  const bin = path.join(tmp, 'nexus-host-agent');
  execFileSync('go', ['build', '-o', bin, './cmd/nexus-host-agent'], { cwd: path.join(root, 'host-agent'), stdio: 'inherit', env: { ...process.env, GOTOOLCHAIN: 'local' } });
  start('server', 'npx', ['tsx', 'apps/server/src/index.ts'], { env: { NODE_ENV: 'development', PORT: String(API_PORT), HOST: '127.0.0.1', DATABASE_URL: DB, PUBLIC_URL: WEB, ALLOWED_ORIGINS: WEB, RATE_LIMIT_AUTH_PER_MIN: '1000', UPLOAD_DIR: path.join(tmp, 'up') } });
  start('vite', 'npx', ['vite', '--port', String(WEB_PORT), '--host', '127.0.0.1', '--strictPort'], { cwd: path.join(root, 'apps/web'), env: { NEXUS_API: API } });
  await waitHttp(API + '/api/health'); await waitHttp(WEB + '/');
  log('stack up');

  const browser = await chromium.launch();
  const A = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 })).newPage();
  const errors = [];
  A.on('pageerror', e => errors.push(e.message));
  A.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|401|409|ERR_|WebSocket/.test(m.text())) errors.push(m.text()); });

  await A.goto(WEB + '/#/register');
  await A.getByLabel('Email').fill('alice_games@example.com');
  await A.getByLabel('Username').fill('alice_games');
  await A.getByLabel('Display name (optional)').fill('Alice');
  await A.getByLabel('Password', { exact: true }).fill('correct horse battery');
  await A.getByRole('button', { name: 'Create account' }).click();
  await A.getByText('ready to play?').waitFor();

  // No PCs yet: the tab says how to get one.
  await A.locator('a.nav-item', { hasText: 'Games' }).click();
  await A.getByText('No PCs shared with you').waitFor();
  log('✓ Games tab in the menu; empty state without PCs');

  // A PC with a Steam library.
  await A.goto(WEB + '/#/pcs');
  await A.getByRole('button', { name: 'Add a PC' }).first().click();
  await A.getByLabel('Name').fill('Living Room PC');
  await A.getByRole('button', { name: 'Create', exact: true }).click();
  await A.getByRole('button', { name: 'Create pairing code' }).click();
  const code = (await A.getByLabel('Pairing code').textContent()).trim();
  const cfg = path.join(tmp, 'agent.json');
  execFileSync(bin, ['pair', '--config', cfg, '--server', API, '--code', code], { stdio: 'inherit' });
  const steamRoot = path.join(tmp, 'Steam'); mkdirSync(path.join(steamRoot, 'steamapps'), { recursive: true });
  writeFileSync(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'), `"libraryfolders"\n{\n "0" { "path" "${steamRoot}" }\n}\n`);
  for (const [id, name] of [[620, 'Portal 2'], [570, 'Dota 2'], [1086940, "Baldur's Gate 3"]]) writeFileSync(path.join(steamRoot, 'steamapps', `appmanifest_${id}.acf`), `"AppState"\n{\n "appid" "${id}"\n "name" "${name}"\n "StateFlags" "4"\n "installdir" "${name}"\n}\n`);
  const saved = JSON.parse(readFileSync(cfg, 'utf8')); saved.steam = { path: steamRoot }; writeFileSync(cfg, JSON.stringify(saved), { mode: 0o600 });
  const agent = start('agent', bin, ['run', '--config', cfg, '--simulate-streaming']);
  await A.getByText('Host agent connected').waitFor({ timeout: 15000 });
  log('✓ PC paired; agent online');

  // The game list shows the PC's library, searchable.
  await A.goto(WEB + '/#/games');
  await until(async () => (await A.locator('.game-card').count()) === 3, 'three games listed');
  assert.deepEqual(await A.locator('.game-card .game-name').allTextContents(), ["Baldur's Gate 3", 'Dota 2', 'Portal 2']);
  await A.getByLabel('Search games').fill('port');
  await until(async () => (await A.locator('.game-card').count()) === 1, 'search narrows the list');
  await shot(A, 'games-01-list');
  log('✓ game list shows the PC library, sorted and searchable');

  // Pick a game: join the queue for that PC, accept, and the game opens by itself.
  await A.getByRole('button', { name: 'Play Portal 2' }).click();
  await A.locator('.games-pc-row', { hasText: 'Living Room PC' }).waitFor();
  await shot(A, 'games-02-pick-pc');
  await A.locator('.games-pc-row').getByRole('button', { name: 'Play now' }).click();
  await A.getByText('Up next: Portal 2 on Living Room PC').waitFor();
  await A.getByText("It's your turn!").waitFor({ timeout: 15000 });
  await shot(A, 'games-03-queue');
  await A.getByRole('button', { name: 'Accept' }).click();
  await until(() => /rungameid\/620/.test(agent.output()), 'agent launched Portal 2', 30000);
  await until(async () => /#\/stream/.test(A.url()), 'moved to the stream page');
  await until(async () => !(await A.getByText('Up next: Portal 2').count()), 'banner cleared after launch');
  await shot(A, 'games-04-launched');
  log('✓ game picked from the list → queue → accept → game launched on that PC');

  assert.deepEqual(errors, [], 'no page errors');
  await browser.close();
  log('ALL PASSED');
}

main().then(() => { procs.forEach(kill); process.exit(0); }, (e) => { console.error(e); for (const p of procs) console.error(`--- ${p.label} ---\n${p.output().slice(-3000)}`); procs.forEach(kill); process.exit(1); });
