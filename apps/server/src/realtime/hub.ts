import type { WebSocket } from 'ws';
import type pg from 'pg';

export interface RtEvent { type: string; [k: string]: unknown }

export interface Conn {
  id: string;
  userId: string;
  sessionId: string;
  ws: WebSocket;
  subscriptions: Set<string>; // e.g. host:<id>
  alive: boolean;
}

type ConnListener = (userId: string, connected: boolean, remaining: number) => void;

/**
 * Tracks WebSocket connections per user and delivers events.
 * With `attachPg`, events are fanned out through PostgreSQL LISTEN/NOTIFY so several
 * server replicas can share load; without it, delivery is in-process.
 */
export class Hub {
  private byUser = new Map<string, Set<Conn>>();
  private byTopic = new Map<string, Set<Conn>>();
  private listeners: ConnListener[] = [];
  private pgPublish: ((payload: string) => Promise<void>) | null = null;
  readonly instanceId = Math.random().toString(36).slice(2);

  onConnectionChange(fn: ConnListener) { this.listeners.push(fn); }

  add(conn: Conn) {
    let set = this.byUser.get(conn.userId);
    if (!set) this.byUser.set(conn.userId, (set = new Set()));
    set.add(conn);
    for (const l of this.listeners) l(conn.userId, true, set.size);
  }

  remove(conn: Conn) {
    const set = this.byUser.get(conn.userId);
    if (set) {
      set.delete(conn);
      if (!set.size) this.byUser.delete(conn.userId);
    }
    for (const t of conn.subscriptions) this.byTopic.get(t)?.delete(conn);
    for (const l of this.listeners) l(conn.userId, false, set?.size ?? 0);
  }

  subscribe(conn: Conn, topic: string) {
    conn.subscriptions.add(topic);
    let set = this.byTopic.get(topic);
    if (!set) this.byTopic.set(topic, (set = new Set()));
    set.add(conn);
  }
  unsubscribe(conn: Conn, topic: string) {
    conn.subscriptions.delete(topic);
    this.byTopic.get(topic)?.delete(conn);
  }

  isOnline(userId: string) { return (this.byUser.get(userId)?.size ?? 0) > 0; }
  onlineUserIds() { return [...this.byUser.keys()]; }

  /** Send an event to every connection of the given users. */
  toUsers(userIds: Iterable<string>, ev: RtEvent) {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    this.deliver({ users: ids, ev });
  }
  toTopic(topic: string, ev: RtEvent) { this.deliver({ topic, ev }); }

  /** Close every socket that belongs to a session (used on sign-out / revoke). */
  closeSession(sessionId: string) { this.deliver({ closeSession: sessionId, ev: { type: 'session.revoked' } }); }
  closeUser(userId: string) { this.deliver({ closeUser: userId, ev: { type: 'session.revoked' } }); }

  private deliver(msg: Envelope) {
    if (this.pgPublish) {
      const payload = JSON.stringify({ ...msg, from: this.instanceId });
      if (payload.length < 7500) { this.pgPublish(payload).catch(err => console.error('[hub] notify failed', err)); return; }
      // Too big for NOTIFY: deliver locally and tell other replicas' clients to refetch.
      this.local(msg);
      this.pgPublish(JSON.stringify({ ...msg, ev: { type: 'refetch', reason: msg.ev.type }, from: this.instanceId, skipFrom: true }))
        .catch(() => {});
      return;
    }
    this.local(msg);
  }

  local(msg: Envelope) {
    const data = JSON.stringify(msg.ev);
    const send = (c: Conn) => { if (c.ws.readyState === 1) c.ws.send(data); };
    if (msg.users) for (const u of msg.users) this.byUser.get(u)?.forEach(send);
    if (msg.topic) this.byTopic.get(msg.topic)?.forEach(send);
    if (msg.closeSession || msg.closeUser) {
      for (const set of this.byUser.values()) for (const c of set) {
        if (c.sessionId === msg.closeSession || c.userId === msg.closeUser) { send(c); c.ws.close(4001, 'session revoked'); }
      }
    }
  }

  async attachPg(pool: pg.Pool) {
    const client = await pool.connect();
    await client.query('LISTEN nexus_rt');
    client.on('notification', (n) => {
      try {
        const msg = JSON.parse(n.payload!);
        if (msg.skipFrom && msg.from === this.instanceId) return;
        this.local(msg);
      } catch { /* ignore */ }
    });
    this.pgPublish = async (payload) => { await pool.query('SELECT pg_notify($1, $2)', ['nexus_rt', payload]); };
    return () => { client.release(); this.pgPublish = null; };
  }

  closeAll() {
    for (const set of this.byUser.values()) for (const c of set) c.ws.terminate();
    this.byUser.clear(); this.byTopic.clear();
  }
}

interface Envelope { users?: string[]; topic?: string; closeSession?: string; closeUser?: string; ev: RtEvent }
