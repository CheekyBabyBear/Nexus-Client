import type { FastifyInstance } from 'fastify';
import type { Server, IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify as edVerify, randomBytes, type KeyObject } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { parse, z, uuid } from '../../lib/validate.js';
import { badRequest, notFound, tooMany } from '../../lib/errors.js';
import { sha256 } from '../../lib/crypto.js';
import { one, many, tx } from '../../db.js';
import { audit } from '../../lib/audit.js';
import { makeGuards } from '../auth/tokens.js';
import type { AgentBus } from '../hosts/queue.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_TTL_MIN = 10;
const AGENT_MAX_MSG = 512 * 1024; // Steam libraries can be large

function newCode() {
  const b = randomBytes(8);
  const s = [...b].map(x => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const normCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Ed25519 key used to sign stream tickets that only the paired agent's gateway accepts. */
export function streamKeys(ctx: Ctx) {
  let priv: KeyObject;
  if (ctx.config.streamTicketPrivateKey) priv = createPrivateKey(ctx.config.streamTicketPrivateKey.replace(/\\n/g, '\n'));
  else {
    if (ctx.config.isProd) throw new Error('STREAM_TICKET_PRIVATE_KEY is required in production');
    priv = generateKeyPairSync('ed25519').privateKey; // dev/test: ephemeral
  }
  const pubRaw = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { privateKey: priv, publicKeyB64: Buffer.from(pubRaw).toString('base64') };
}

function edPublicKeyFromRaw(b64: string): KeyObject {
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32) throw badRequest('invalid_public_key', 'Invalid device key');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

interface AgentConn { ws: WebSocket; hostId: string; deviceId: string; }

/**
 * Host agent channel. The agent opens an OUTBOUND websocket to /agent (so the PC needs no inbound
 * port for control), proves possession of its paired Ed25519 key, then receives typed commands.
 * There is no command that runs arbitrary programs or shell input.
 */
export async function agentRoutes(app: FastifyInstance, ctx: Ctx) {
  const { requireAuth } = makeGuards(ctx);
  const keys = streamKeys(ctx);
  ctx.services.streamKeys = keys;
  const conns = new Map<string, AgentConn>(); // hostId -> conn
  const online: Set<string> = ctx.services.agentOnlineCache;
  const handlers = new Map<string, (c: AgentConn, msg: any) => Promise<void>>();
  ctx.services.agentHandlers = handlers;

  const bus: AgentBus = {
    send(hostId, cmd) {
      const c = conns.get(hostId);
      if (!c || c.ws.readyState !== 1) return false;
      c.ws.send(JSON.stringify(cmd));
      return true;
    },
  };
  ctx.services.agentBus = bus;

  // ---- pairing (owner side) ---------------------------------------------------------
  app.post('/api/hosts/:id/pairing', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    const code = newCode();
    await ctx.db.query(`UPDATE host_pairing_codes SET used_at=now() WHERE host_id=$1 AND used_at IS NULL`, [id]);
    await ctx.db.query(`INSERT INTO host_pairing_codes(host_id, code_hash, created_by, expires_at)
      VALUES ($1,$2,$3, now() + make_interval(mins => $4))`, [id, sha256(normCode(code)), req.user!.id, CODE_TTL_MIN]);
    await audit(ctx.db, req.user!.id, 'host.pairing_code_created', req.ip, { hostId: id });
    return { code, expiresInSec: CODE_TTL_MIN * 60, serverUrl: ctx.config.publicApiUrl ?? ctx.config.publicUrl };
  });

  app.get('/api/hosts/:id/devices', { preHandler: requireAuth }, async (req) => {
    const { id } = parse(z.object({ id: uuid }), req.params);
    await ctx.services.hostOwnerCheck(id, req.user!.id);
    const rows = await many<any>(ctx.db, `SELECT id, machine_name, agent_version, created_at, last_seen_at, host(last_ip) AS ip, revoked_at
      FROM host_devices WHERE host_id=$1 ORDER BY created_at DESC LIMIT 10`, [id]);
    return { devices: rows.map(r => ({ id: r.id, machineName: r.machine_name, agentVersion: r.agent_version, pairedAt: r.created_at, lastSeenAt: r.last_seen_at, ip: r.ip, revoked: !!r.revoked_at, connected: conns.get(id)?.deviceId === r.id })) };
  });

  app.delete('/api/hosts/:id/devices/:deviceId', { preHandler: requireAuth }, async (req) => {
    const p = parse(z.object({ id: uuid, deviceId: uuid }), req.params);
    await ctx.services.hostOwnerCheck(p.id, req.user!.id);
    await ctx.db.query(`UPDATE host_devices SET revoked_at=now() WHERE id=$1 AND host_id=$2 AND revoked_at IS NULL`, [p.deviceId, p.id]);
    const c = conns.get(p.id);
    if (c?.deviceId === p.deviceId) { c.ws.send(JSON.stringify({ type: 'host.unpaired' })); c.ws.close(4003, 'device revoked'); }
    await audit(ctx.db, req.user!.id, 'host.device_revoked', req.ip, { hostId: p.id, deviceId: p.deviceId });
    return { ok: true };
  });

  // ---- pairing (agent side) -----------------------------------------------------------
  app.post('/api/agent/pair', { config: { rateLimit: { max: ctx.config.isTest ? 1000 : 10, timeWindow: '1 minute' } } }, async (req) => {
    const b = parse(z.object({
      code: z.string().min(8).max(12), publicKey: z.string().min(40).max(64),
      machineName: z.string().max(80).optional(), agentVersion: z.string().max(40).optional(),
    }), req.body);
    edPublicKeyFromRaw(b.publicKey); // validate
    const result = await tx(ctx.db, async (c) => {
      const pc = await one<any>(c, `SELECT * FROM host_pairing_codes WHERE code_hash=$1 FOR UPDATE`, [sha256(normCode(b.code))]);
      if (!pc || pc.used_at || new Date(pc.expires_at) < new Date()) throw badRequest('invalid_code', 'That pairing code is invalid or expired. Create a new one in NEXUS.');
      await c.query('UPDATE host_pairing_codes SET used_at=now() WHERE id=$1', [pc.id]);
      // One paired PC per host record: pairing again replaces (and disconnects) the old device.
      const old = await many<any>(c, `UPDATE host_devices SET revoked_at=now() WHERE host_id=$1 AND revoked_at IS NULL RETURNING id`, [pc.host_id]);
      const d = await one<any>(c, `INSERT INTO host_devices(host_id, public_key, machine_name, agent_version, last_ip) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [pc.host_id, b.publicKey, b.machineName ?? null, b.agentVersion ?? null, req.ip]);
      await audit(c, pc.created_by, 'host.device_paired', req.ip, { hostId: pc.host_id, deviceId: d.id, machine: b.machineName });
      return { hostId: pc.host_id as string, deviceId: d.id as string, ownerId: pc.created_by as string, replaced: old.length };
    });
    const existing = conns.get(result.hostId);
    if (existing) existing.ws.close(4003, 'replaced by a newly paired device');
    const host = await one<any>(ctx.db, 'SELECT name FROM hosts WHERE id=$1', [result.hostId]);
    await ctx.services.notify?.(result.ownerId, { kind: 'security', title: `A PC was paired to ${host.name}`, body: b.machineName ?? 'Unknown machine', ref: { hostId: result.hostId } });
    return { hostId: result.hostId, deviceId: result.deviceId, hostName: host.name, streamTicketPublicKey: keys.publicKeyB64 };
  });

  // ---- agent websocket ------------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: AGENT_MAX_MSG });
  ctx.services.onListen = async (server: Server) => {
    server.on('upgrade', (req: IncomingMessage, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/agent') return;
      const deviceId = url.searchParams.get('device') ?? '';
      if (!/^[0-9a-f-]{36}$/.test(deviceId)) { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws) => onAgent(ws, deviceId, req.socket.remoteAddress ?? null));
    });
  };

  function onAgent(ws: WebSocket, deviceId: string, ip: string | null) {
    const nonce = randomBytes(32).toString('base64');
    let conn: AgentConn | null = null;
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 10_000);
    ws.send(JSON.stringify({ type: 'challenge', nonce, serverTime: Date.now() }));
    let alive = true;
    const ping = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 20_000);
    ws.on('pong', () => { alive = true; });

    ws.on('message', async (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      try {
        if (!conn) {
          if (msg.type !== 'auth' || typeof msg.signature !== 'string') { ws.close(4001, 'auth required'); return; }
          const d = await one<any>(ctx.db, 'SELECT * FROM host_devices WHERE id=$1 AND revoked_at IS NULL', [deviceId]);
          if (!d) { ws.close(4003, 'unknown or revoked device'); return; }
          const ok = edVerify(null, Buffer.from(`nexus-agent-auth:${deviceId}:${nonce}`), edPublicKeyFromRaw(d.public_key), Buffer.from(msg.signature, 'base64'));
          if (!ok) { ws.close(4001, 'bad signature'); return; }
          clearTimeout(authTimer);
          const prev = conns.get(d.host_id);
          if (prev && prev.ws !== ws) prev.ws.close(4004, 'superseded by a new connection');
          conn = { ws, hostId: d.host_id, deviceId };
          conns.set(d.host_id, conn);
          online.add(d.host_id);
          await ctx.db.query('UPDATE host_devices SET last_seen_at=now(), last_ip=$2, agent_version=coalesce($3, agent_version) WHERE id=$1', [deviceId, ip, msg.agentVersion ?? null]);
          ws.send(JSON.stringify({ type: 'welcome', hostId: d.host_id, streamTicketPublicKey: keys.publicKeyB64, config: await hostConfig(d.host_id) }));
          await ctx.services.queue.agentConnection(d.host_id, true, sanitizeInfo(msg.info));
          return;
        }
        await dispatch(conn, msg);
      } catch (err: any) {
        if (!err?.status) console.error('[agent] message error', msg?.type, err);
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', ref: msg?.type, error: err?.code ?? 'error' }));
      }
    });

    ws.on('close', async () => {
      clearTimeout(authTimer); clearInterval(ping);
      if (conn && conns.get(conn.hostId) === conn) {
        conns.delete(conn.hostId);
        online.delete(conn.hostId);
        try { await ctx.services.queue.agentConnection(conn.hostId, false); } catch { /* host deleted */ }
      }
    });
  }

  async function hostConfig(hostId: string) {
    const h = await one<any>(ctx.db, 'SELECT steam_enabled, desktop_enabled FROM hosts WHERE id=$1', [hostId]);
    const launcher = await ctx.services.launcherConfig?.(hostId);
    return { steamEnabled: h?.steam_enabled, desktopEnabled: h?.desktop_enabled, publicUrl: ctx.config.publicUrl, launcher };
  }

  async function dispatch(c: AgentConn, msg: any) {
    switch (msg.type) {
      case 'session.started': {
        const b = parse(z.object({ leaseId: uuid, ok: z.boolean(), error: z.string().max(300).optional() }), msg);
        await ctx.services.queue.agentStarted(c.hostId, b.leaseId, b.ok, b.error);
        return;
      }
      case 'session.stopped': {
        const b = parse(z.object({ leaseId: uuid, cleanup: z.record(z.string(), z.union([z.boolean(), z.string(), z.number()])).default({}) }), msg);
        await ctx.services.queue.agentStopped(c.hostId, b.leaseId, b.cleanup);
        return;
      }
      case 'status': {
        await ctx.db.query(`UPDATE hosts SET agent_info = agent_info || $2::jsonb, agent_last_seen_at=now() WHERE id=$1`, [c.hostId, JSON.stringify(sanitizeInfo(msg.info))]);
        ctx.hub.toTopic(`host:${c.hostId}`, { type: 'host.status', hostId: c.hostId });
        return;
      }
      default: {
        const h = handlers.get(msg.type);
        if (h) return h(c, msg);
      }
    }
  }

  ctx.services.onStop(() => { for (const c of conns.values()) c.ws.terminate(); wss.close(); });
}

/** Keep only known, bounded fields from agent-reported info. */
function sanitizeInfo(info: any) {
  if (!info || typeof info !== 'object') return {};
  const str = (v: any, n = 120) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const out: any = {
    agentVersion: str(info.agentVersion, 40), os: str(info.os), machineName: str(info.machineName, 80),
    sunshine: info.sunshine && typeof info.sunshine === 'object' ? { installed: !!info.sunshine.installed, running: !!info.sunshine.running, version: str(info.sunshine.version, 40) } : undefined,
    streamer: info.streamer && typeof info.streamer === 'object' ? { installed: !!info.streamer.installed, running: !!info.streamer.running, version: str(info.streamer.version, 40) } : undefined,
    steam: info.steam && typeof info.steam === 'object' ? { installed: !!info.steam.installed, running: !!info.steam.running } : undefined,
    gpus: Array.isArray(info.gpus) ? info.gpus.slice(0, 4).map((g: any) => ({ name: str(g?.name), vendor: str(g?.vendor, 20), encoders: Array.isArray(g?.encoders) ? g.encoders.slice(0, 6).map((e: any) => str(e, 20)) : [] })) : undefined,
    displays: Array.isArray(info.displays) ? info.displays.slice(0, 6).map((d: any) => ({ name: str(d?.name, 60), width: Number(d?.width) || 0, height: Number(d?.height) || 0, primary: !!d?.primary })) : undefined,
    gatewayUrl: typeof info.gatewayUrl === 'string' && /^https:\/\/[^\s]{3,200}$/.test(info.gatewayUrl) ? info.gatewayUrl : undefined,
    game: str(info.game),
    spectate: typeof info.spectate === 'boolean' ? info.spectate : undefined,
  };
  Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
  return out;
}
void tooMany; void notFound;
