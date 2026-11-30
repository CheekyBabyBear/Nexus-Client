import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Ctx } from '../context.js';
import type { Conn } from './hub.js';
import { sha256 } from '../lib/crypto.js';
import { one } from '../db.js';

export type WsHandler = (conn: Conn, msg: any) => Promise<unknown> | unknown;

const MAX_MSG_BYTES = 16 * 1024;
const MSGS_PER_10S = 60;

/**
 * Authenticated WebSocket endpoint at /ws?ticket=…
 * Clients first POST /api/realtime/ticket (with their access token) to get a 30 s single-use ticket.
 * Messages are JSON: { type, id?, ...payload }. Replies to messages with an id are { type:'ack', id, ok, data|error }.
 */
export function attachWebSocket(server: Server, ctx: Ctx, handlers: Map<string, WsHandler>) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG_BYTES });

  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/agent') return; // handled by the host-agent endpoint
      if (url.pathname !== '/ws') { socket.destroy(); return; }
      const origin = req.headers.origin;
      if (origin && !ctx.config.allowedOrigins.includes(origin) && ctx.config.isProd) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
      }
      const ticket = url.searchParams.get('ticket');
      if (!ticket) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      const row = await one<any>(ctx.db, `DELETE FROM ws_tickets t USING sessions s
         WHERE t.ticket_hash=$1 AND t.expires_at > now() AND s.id=t.session_id AND s.revoked_at IS NULL
         RETURNING t.user_id, t.session_id`, [sha256(ticket)]);
      if (!row) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, row.user_id, row.session_id));
    } catch (err) {
      console.error('[ws] upgrade error', err);
      socket.destroy();
    }
  });

  function onConnection(ws: WebSocket, userId: string, sessionId: string) {
    const conn: Conn = { id: randomUUID(), userId, sessionId, ws, subscriptions: new Set(), alive: true };
    ctx.hub.add(conn);
    let windowStart = Date.now(), count = 0;
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', async (raw) => {
      const now = Date.now();
      if (now - windowStart > 10_000) { windowStart = now; count = 0; }
      if (++count > MSGS_PER_10S) { ws.send(JSON.stringify({ type: 'error', error: 'rate_limited' })); return; }
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'ping') { ws.send(JSON.stringify({ type: 'pong', t: msg.t })); return; }
      const h = handlers.get(msg.type);
      const reply = (body: object) => { if (msg.id !== undefined && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ack', id: msg.id, ...body })); };
      if (!h) { reply({ ok: false, error: 'unknown_type' }); return; }
      try {
        const data = await h(conn, msg);
        reply({ ok: true, data: data ?? null });
      } catch (err: any) {
        reply({ ok: false, error: err?.code ?? 'error', message: err?.status ? err.message : 'Something went wrong' });
        if (!err?.status) console.error('[ws] handler error', msg.type, err);
      }
    });
    ws.on('close', () => ctx.hub.remove(conn));
    ws.send(JSON.stringify({ type: 'hello', userId, connId: conn.id }));
  }

  // Heartbeat: drop dead sockets so presence stays accurate.
  const pinger = setInterval(() => {
    wss.clients.forEach((ws: any) => {
      if (ws._nexusDead) { ws.terminate(); return; }
      ws._nexusDead = true;
      ws.ping();
      ws.once('pong', () => { ws._nexusDead = false; });
    });
  }, 25_000);
  return { wss, close: () => { clearInterval(pinger); wss.close(); } };
}
