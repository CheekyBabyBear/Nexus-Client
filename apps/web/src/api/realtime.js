// Realtime connection: single-use ticket, automatic reconnect with backoff, typed events, acks.
import { post } from './client.js';

const BASE = import.meta.env.VITE_API_URL ?? '';

export class Realtime extends EventTarget {
  constructor() {
    super();
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.stopped = true;
    this.attempt = 0;
    this.state = 'offline';
    this.topics = new Set();
  }

  start() { if (!this.stopped) return; this.stopped = false; this.connect(); }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close(1000);
    this.ws = null;
    this.setState('offline');
  }

  setState(s) { if (this.state !== s) { this.state = s; this.dispatchEvent(new CustomEvent('state', { detail: s })); } }

  async connect() {
    if (this.stopped) return;
    this.setState(this.attempt ? 'reconnecting' : 'connecting');
    let ticket;
    try { ticket = (await post('/api/realtime/ticket')).ticket; }
    catch (e) { if (e.status === 401) return this.stop(); return this.retry(); }
    if (this.stopped) return;
    const origin = BASE || location.origin;
    const url = origin.replace(/^http/, 'ws') + `/ws?ticket=${encodeURIComponent(ticket)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.setState('online');
      for (const t of this.topics) this.send(t.type, t.payload).catch(() => {});
      this.dispatchEvent(new CustomEvent('open'));
    };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'ack') {
        const p = this.pending.get(m.id);
        if (p) { this.pending.delete(m.id); m.ok ? p.resolve(m.data) : p.reject(Object.assign(new Error(m.message || m.error || 'error'), { code: m.error })); }
        return;
      }
      if (m.type === 'session.revoked') { this.stop(); }
      this.dispatchEvent(new CustomEvent('message', { detail: m }));
      this.dispatchEvent(new CustomEvent(m.type, { detail: m }));
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const p of this.pending.values()) p.reject(new Error('disconnected'));
      this.pending.clear();
      if (e.code === 4001) { this.stopped = true; this.setState('offline'); this.dispatchEvent(new CustomEvent('revoked')); return; }
      this.retry();
    };
  }

  retry() {
    if (this.stopped) return;
    this.setState('reconnecting');
    const delay = Math.min(30000, 500 * 2 ** this.attempt++) * (0.7 + Math.random() * 0.6);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  send(type, payload = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('offline'));
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ type, id, ...payload }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error('timeout')); }, timeoutMs);
    });
  }

  /** Re-sent on every reconnect (e.g. host.subscribe). */
  subscribe(type, payload) {
    const t = { type, payload, key: type + JSON.stringify(payload) };
    for (const x of this.topics) if (x.key === t.key) return () => {};
    this.topics.add(t);
    this.send(type, payload).catch(() => {});
    return () => { this.topics.delete(t); };
  }

  on(type, fn) {
    const h = (e) => fn(e.detail);
    this.addEventListener(type, h);
    return () => this.removeEventListener(type, h);
  }
}

export const realtime = new Realtime();
