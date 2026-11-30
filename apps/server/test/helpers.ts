import WebSocket from 'ws';
import { createPool, migrate } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';

export type Server = Awaited<ReturnType<typeof buildApp>>;

export async function freshDb() {
  const db = createPool();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db, () => {});
  return db;
}

export async function startServer(overrides: Partial<typeof config> = {}) {
  const db = await freshDb();
  const server = await buildApp({ db, config: { ...config, ...overrides } as any });
  const port = await server.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  return {
    server, db, base, port,
    async stop() { await server.close(); await db.end(); },
  };
}

export interface Client {
  id: string; username: string; token: string; cookie: string;
  req: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
}

export async function http(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, body: parsed, headers: res.headers };
}

function cookieFrom(h: Headers) {
  const sc = h.get('set-cookie') ?? '';
  const m = sc.match(/nexus_rt=([^;]*)/);
  return m ? `nexus_rt=${m[1]}` : '';
}

let n = 0;
export async function register(base: string, name?: string): Promise<Client> {
  const username = name ?? `user${Date.now().toString(36)}${n++}`;
  const r = await http(base, 'POST', '/api/auth/register', { email: `${username}@example.com`, username, password: 'correct horse battery' });
  if (r.status !== 201) throw new Error(`register failed ${r.status} ${JSON.stringify(r.body)}`);
  return makeClient(base, r.body.user.id, username, r.body.accessToken, cookieFrom(r.headers));
}

export function makeClient(base: string, id: string, username: string, token: string, cookie: string): Client {
  const c: Client = {
    id, username, token, cookie,
    req: (method, path, body) => http(base, method, path, body, { authorization: `Bearer ${c.token}`, cookie: c.cookie }),
  };
  return c;
}

export { cookieFrom };

export interface WsClient {
  ws: WebSocket; events: any[];
  send: (type: string, payload?: object) => Promise<any>;
  waitFor: (pred: (e: any) => boolean, ms?: number) => Promise<any>;
  close: () => void;
}

export async function connectWs(base: string, c: Client): Promise<WsClient> {
  const t = await c.req('POST', '/api/realtime/ticket');
  const ws = new WebSocket(base.replace('http', 'ws') + `/ws?ticket=${t.body.ticket}`);
  const events: any[] = [];
  const waiters: Array<{ pred: (e: any) => boolean; res: (e: any) => void }> = [];
  let seq = 0;
  ws.on('message', (d) => {
    const e = JSON.parse(d.toString());
    events.push(e);
    for (const w of [...waiters]) if (w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); w.res(e); }
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  const waitFor = (pred: (e: any) => boolean, ms = 3000) => new Promise<any>((res, rej) => {
    const found = events.find(pred);
    if (found) return res(found);
    const w = { pred, res };
    waiters.push(w);
    setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); rej(new Error('timeout waiting for ws event')); } }, ms);
  });
  await waitFor(e => e.type === 'hello');
  return {
    ws, events, waitFor,
    send: async (type, payload = {}) => {
      const id = ++seq;
      ws.send(JSON.stringify({ type, id, ...payload }));
      return waitFor(e => e.type === 'ack' && e.id === id);
    },
    close: () => ws.close(),
  };
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
