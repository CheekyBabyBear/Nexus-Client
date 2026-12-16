import type pg from 'pg';
import type { Ctx } from '../../context.js';
import { one, many, tx } from '../../db.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { loadPublicUsers } from '../users/routes.js';

/**
 * Server-enforced single-player queue and host lease.
 *
 * Invariants (enforced by the database, not by the UI):
 *  - hosts.capacity is CHECK (= 1) and host_leases has a partial UNIQUE index on (host_id, slot)
 *    for live states, so two live leases for one host cannot exist.
 *  - queue_entries has a partial UNIQUE index so a user has at most one live entry per host.
 *  - Every mutation for a host runs in one transaction holding pg_advisory_xact_lock('host:<id>'),
 *    so offers, accepts, heartbeats, expiries and owner actions are serialized per host even
 *    across several server processes.
 *  - The next offer is only made after the previous lease is 'ended', which requires the host
 *    agent to confirm the stream was torn down and input revoked (or the agent to be offline, in
 *    which case it reconciles to the server's state before it can start anything).
 */

export type Mode = 'steam' | 'desktop';
type LeaseState = 'offered' | 'starting' | 'active' | 'grace' | 'ending' | 'ended';
const LIVE: LeaseState[] = ['offered', 'starting', 'active', 'grace', 'ending'];
const START_TIMEOUT_SEC = 45;

export interface AgentBus {
  /** Deliver a command to the host agent; returns false if the agent isn't connected. */
  send(hostId: string, cmd: { type: string; [k: string]: unknown }): boolean;
}

type After = () => unknown | Promise<unknown>;

export function queueService(ctx: Ctx) {
  const cfg = ctx.config.queue;
  const agent = (): AgentBus => ctx.services.agentBus;

  async function withHost<T>(hostId: string, fn: (c: pg.PoolClient, host: any, after: After[]) => Promise<T>): Promise<T> {
    const after: After[] = [];
    const result = await tx(ctx.db, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`host:${hostId}`]);
      const host = await one<any>(c, 'SELECT * FROM hosts WHERE id=$1 FOR UPDATE', [hostId]);
      if (!host) throw notFound('host_not_found', 'Host not found');
      return fn(c, host, after);
    });
    for (const f of after) { try { await f(); } catch (err) { console.error('[queue] after-commit hook failed', err); } }
    return result;
  }

  const offerTimeout = (host: any) => host.offer_timeout_sec ?? cfg.offerTimeoutSec;
  const graceSec = (host: any) => host.grace_sec ?? cfg.graceSec;

  async function liveLease(c: pg.PoolClient, hostId: string) {
    return one<any>(c, `SELECT * FROM host_leases WHERE host_id=$1 AND state = ANY($2) FOR UPDATE`, [hostId, LIVE]);
  }

  /** Access check: owner, a live unexpired grant, or the PC's access level (friends / public). */
  async function access(c: pg.PoolClient | pg.Pool, host: any, userId: string) {
    if (host.owner_id === userId) return { owner: true, via: 'owner', canView: true, canInput: true, canController: true, canChangeFiles: true };
    const g = await one<any>(c, `SELECT * FROM host_access_grants WHERE host_id=$1 AND user_id=$2 AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())`, [host.id, userId]);
    if (g) return { owner: false, via: 'grant', canView: g.can_view, canInput: g.can_input, canController: g.can_controller, canChangeFiles: g.can_change_files !== false };
    // No grant: the PC's access level decides. Blocked people (either direction) never get in this way.
    const level = host.access_level ?? 'private';
    if (level === 'private') return null;
    const r = await one<any>(c, `SELECT
        EXISTS(SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)) AS blocked,
        EXISTS(SELECT 1 FROM friendships WHERE user_a=LEAST($1::uuid,$2::uuid) AND user_b=GREATEST($1::uuid,$2::uuid)) AS friend`, [host.owner_id, userId]);
    if (r.blocked) return null;
    if (level === 'friends' && !r.friend) return null;
    // Open access can play with keyboard, mouse and controllers, but never change files (give a grant for that).
    return { owner: false, via: level, canView: true, canInput: true, canController: true, canChangeFiles: false };
  }

  function changed(hostId: string, after: After[], users: string[] = []) {
    after.push(async () => {
      ctx.hub.toTopic(`host:${hostId}`, { type: 'queue.changed', hostId });
      if (users.length) ctx.hub.toUsers(users, { type: 'queue.changed', hostId });
      for (const u of users) ctx.services.presenceChanged?.(u);
    });
  }

  async function cooldown(c: pg.PoolClient, hostId: string, userId: string, reason: string) {
    if (cfg.rejoinCooldownSec <= 0) return;
    await c.query(`INSERT INTO queue_cooldowns(host_id, user_id, until, reason) VALUES ($1,$2, now() + make_interval(secs => $3), $4)
      ON CONFLICT (host_id, user_id) DO UPDATE SET until = EXCLUDED.until, reason = EXCLUDED.reason`, [hostId, userId, cfg.rejoinCooldownSec, reason]);
  }

  async function waitingIds(c: pg.PoolClient, hostId: string): Promise<string[]> {
    return (await many<any>(c, `SELECT user_id FROM queue_entries WHERE host_id=$1 AND status='waiting' ORDER BY id`, [hostId])).map(r => r.user_id);
  }

  /** Notify users whose position improved, and warn whoever is about to be next. */
  function positionNotices(hostId: string, hostName: string, before: string[], afterIds: string[], after: After[]) {
    after.push(async () => {
      for (let i = 0; i < afterIds.length; i++) {
        const u = afterIds[i];
        const prev = before.indexOf(u);
        const pos = i + 1;
        if (prev === -1 || prev + 1 === pos) continue;
        if (pos <= cfg.turnSoonPosition) {
          await ctx.services.notify?.(u, { kind: 'queue_turn_soon', title: `You're next for ${hostName}`, body: 'Your turn is coming up. Stay nearby.', ref: { hostId }, collapseKey: `queue:${hostId}` });
        } else {
          await ctx.services.notify?.(u, { kind: 'queue_position', title: `You're #${pos} in line for ${hostName}`, ref: { hostId }, collapseKey: `queue:${hostId}` });
        }
      }
    });
  }

  /**
   * Make the next offer if the slot is genuinely free. Must be called inside withHost.
   * A slot is free only when there is no lease in any live state (including 'ending').
   */
  async function advance(c: pg.PoolClient, host: any, after: After[]) {
    if (host.queue_paused || host.maintenance || !host.agent_connected) return;
    if (await liveLease(c, host.id)) return;
    const before = await waitingIds(c, host.id);
    const next = await one<any>(c, `SELECT * FROM queue_entries WHERE host_id=$1 AND status='waiting' ORDER BY id LIMIT 1 FOR UPDATE`, [host.id]);
    if (!next) return;
    const acc = await access(c, host, next.user_id);
    if (!acc || !acc.canInput) {
      // Access was revoked or expired while waiting: drop them and try the next person.
      await c.query(`UPDATE queue_entries SET status='removed', ended_at=now(), end_reason='no_access' WHERE id=$1`, [next.id]);
      changed(host.id, after, [next.user_id]);
      return advance(c, host, after);
    }
    const lease = await one<any>(c, `INSERT INTO host_leases(host_id, user_id, queue_entry_id, mode, state, permissions, offer_expires_at)
      VALUES ($1,$2,$3,$4,'offered',$5, now() + make_interval(secs => $6)) RETURNING *`,
      [host.id, next.user_id, next.id, next.mode, { view: acc.canView, input: acc.canInput, controller: acc.canController, files: acc.canChangeFiles }, offerTimeout(host)]);
    await c.query(`UPDATE queue_entries SET status='offered' WHERE id=$1`, [next.id]);
    changed(host.id, after, [next.user_id]);
    after.push(async () => {
      await ctx.services.notify?.(next.user_id, {
        kind: 'queue_offer', title: `It's your turn on ${host.name}!`,
        body: `Accept within ${offerTimeout(host)} seconds or the slot goes to the next person.`,
        ref: { hostId: host.id, leaseId: lease.id }, collapseKey: `queue:${host.id}`,
      });
      ctx.hub.toUsers([next.user_id], { type: 'queue.offer', hostId: host.id, leaseId: lease.id, expiresAt: lease.offer_expires_at, mode: next.mode });
    });
    positionNotices(host.id, host.name, before, (await waitingIds(c, host.id)), after);
  }

  /** Move a live lease to 'ending' and tell the agent to tear the session down. */
  async function beginEnd(c: pg.PoolClient, host: any, lease: any, reason: string, after: After[]) {
    if (lease.state === 'offered') {
      // Nothing was started on the host, so the slot can be released immediately.
      await c.query(`UPDATE host_leases SET state='ended', ended_at=now(), end_reason=$2 WHERE id=$1`, [lease.id, reason]);
      return finishEntry(c, host, lease, reason === 'declined' ? 'declined' : reason === 'offer_expired' ? 'expired' : 'removed', reason, after);
    }
    if (lease.state === 'ending') return;
    await c.query(`UPDATE host_leases SET state='ending', ending_since=now(), end_reason=coalesce(end_reason,$2) WHERE id=$1`, [lease.id, reason]);
    if (lease.user_id) after.push(() => ctx.services.setGame?.(lease.user_id, null)); // they are no longer playing
    const delivered = agent().send(host.id, { type: 'session.stop', leaseId: lease.id, reason });
    if (!delivered) {
      // Agent is offline, so no stream can be running. It will reconcile to "no lease" when it reconnects.
      await completeEnd(c, host, { ...lease, state: 'ending' }, { forced: true, agentOffline: true }, after);
      return;
    }
    changed(host.id, after, lease.user_id ? [lease.user_id] : []);
  }

  async function finishEntry(c: pg.PoolClient, host: any, lease: any, status: string, reason: string, after: After[]) {
    if (lease.queue_entry_id) await c.query(`UPDATE queue_entries SET status=$2, ended_at=now(), end_reason=$3 WHERE id=$1`, [lease.queue_entry_id, status, reason]);
    if (lease.user_id && (status === 'declined' || status === 'expired')) await cooldown(c, host.id, lease.user_id, status);
    changed(host.id, after, lease.user_id ? [lease.user_id] : []);
    if (status === 'expired' && lease.user_id) {
      after.push(() => ctx.services.notify?.(lease.user_id, { kind: 'queue_expired', title: `You missed your turn on ${host.name}`, body: 'The offer timed out and went to the next person. You can join the queue again.', ref: { hostId: host.id }, collapseKey: `queue:${host.id}` }));
    }
    await advance(c, host, after);
  }

  /** The agent confirmed teardown (or is offline): release the slot and offer it to the next person. */
  async function completeEnd(c: pg.PoolClient, host: any, lease: any, cleanup: object, after: After[]) {
    await c.query(`UPDATE host_leases SET state='ended', ended_at=now(), cleanup=$2 WHERE id=$1`, [lease.id, cleanup]);
    const reason = (await one<any>(c, 'SELECT end_reason FROM host_leases WHERE id=$1', [lease.id]))?.end_reason ?? 'ended';
    if (lease.user_id) {
      after.push(() => ctx.services.setGame?.(lease.user_id, null));
      after.push(() => ctx.services.notify?.(lease.user_id, { kind: 'session_ended', title: `Your session on ${host.name} ended`, body: humanReason(reason), ref: { hostId: host.id } }));
    }
    await finishEntry(c, host, lease, 'served', reason, after);
  }

  const svc = {
    withHost, access,

    async join(hostId: string, userId: string, mode: Mode) {
      return withHost(hostId, async (c, host, after) => {
        const acc = await access(c, host, userId);
        if (!acc) throw notFound('host_not_found', 'Host not found');
        if (!acc.canInput) throw forbidden('no_input_permission', 'Your access is view-only; spectating is not enabled on this host');
        if (host.maintenance) throw conflict('maintenance', 'This PC is in maintenance mode');
        if (mode === 'steam' && !host.steam_enabled) throw badRequest('mode_disabled', 'Steam Gaming Mode is disabled on this host');
        if (mode === 'desktop' && !host.desktop_enabled) throw badRequest('mode_disabled', 'Whole PC Mode is disabled on this host');
        const cd = await one<any>(c, 'SELECT until, reason FROM queue_cooldowns WHERE host_id=$1 AND user_id=$2 AND until > now()', [hostId, userId]);
        if (cd && !acc.owner) throw conflict('queue_cooldown', `You can rejoin the queue in ${Math.ceil((new Date(cd.until).getTime() - Date.now()) / 1000)} seconds`);
        try {
          await c.query(`INSERT INTO queue_entries(host_id, user_id, mode) VALUES ($1,$2,$3)`, [hostId, userId, mode]);
        } catch (e: any) {
          if (e?.code === '23505') throw conflict('already_queued', 'You are already in this queue');
          throw e;
        }
        changed(hostId, after, [userId]);
        await advance(c, host, after);
        return { ok: true };
      });
    },

    async leave(hostId: string, userId: string) {
      return withHost(hostId, async (c, host, after) => {
        const entry = await one<any>(c, `SELECT * FROM queue_entries WHERE host_id=$1 AND user_id=$2 AND status IN ('waiting','offered','playing') FOR UPDATE`, [hostId, userId]);
        if (!entry) throw notFound('not_queued', 'You are not in this queue');
        if (entry.status === 'waiting') {
          const before = await waitingIds(c, hostId);
          await c.query(`UPDATE queue_entries SET status='left', ended_at=now(), end_reason='left' WHERE id=$1`, [entry.id]);
          await cooldown(c, hostId, userId, 'left');
          changed(hostId, after, [userId]);
          positionNotices(hostId, host.name, before, await waitingIds(c, hostId), after);
          return { ok: true };
        }
        const lease = await liveLease(c, hostId);
        if (lease && lease.user_id === userId) await beginEnd(c, host, lease, entry.status === 'offered' ? 'declined' : 'player_left', after);
        return { ok: true };
      });
    },

    async accept(hostId: string, userId: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (!lease || lease.user_id !== userId || lease.state !== 'offered') throw conflict('no_offer', 'You do not have an open offer for this PC');
        if (new Date(lease.offer_expires_at) <= new Date()) {
          await beginEnd(c, host, lease, 'offer_expired', after);
          throw conflict('offer_expired', 'This offer has expired');
        }
        if (!host.agent_connected) throw conflict('host_offline', 'The PC is offline right now');
        // Re-check access at the moment of acceptance.
        const acc = await access(c, host, userId);
        if (!acc?.canInput) { await beginEnd(c, host, lease, 'access_revoked', after); throw forbidden('no_host_access', 'Your access to this PC was revoked'); }
        await c.query(`UPDATE host_leases SET state='starting', accepted_at=now() WHERE id=$1`, [lease.id]);
        await c.query(`UPDATE queue_entries SET status='playing' WHERE id=$1`, [lease.queue_entry_id]);
        after.push(() => agent().send(hostId, { type: 'session.start', leaseId: lease.id, userId, mode: lease.mode, permissions: lease.permissions }));
        changed(hostId, after, [userId]);
        return { leaseId: lease.id, state: 'starting' };
      });
    },

    async decline(hostId: string, userId: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (!lease || lease.user_id !== userId || lease.state !== 'offered') throw conflict('no_offer', 'You do not have an open offer for this PC');
        await beginEnd(c, host, lease, 'declined', after);
        return { ok: true };
      });
    },

    /** Called by the lease holder's browser every few seconds while the session is up. */
    async heartbeat(hostId: string, userId: string, leaseId: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await one<any>(c, `SELECT * FROM host_leases WHERE id=$1 AND host_id=$2 FOR UPDATE`, [leaseId, hostId]);
        if (!lease || lease.user_id !== userId) throw forbidden('not_lease_holder', 'You do not hold this session');
        if (!['starting', 'active', 'grace'].includes(lease.state)) throw conflict('lease_not_live', 'This session has ended', );
        await c.query(`UPDATE host_leases SET last_heartbeat_at=now(),
            expires_at = CASE WHEN state IN ('active','grace') THEN now() + make_interval(secs => $2) ELSE expires_at END,
            state = CASE WHEN state='grace' THEN 'active' ELSE state END, grace_until = CASE WHEN state='grace' THEN NULL ELSE grace_until END
          WHERE id=$1`, [leaseId, cfg.leaseTtlSec]);
        if (lease.state === 'grace') {
          after.push(() => agent().send(hostId, { type: 'session.resume', leaseId }));
          changed(hostId, after, [userId]);
        }
        return { state: lease.state === 'grace' ? 'active' : lease.state, ttlSec: cfg.leaseTtlSec };
      });
    },

    async endByPlayer(hostId: string, userId: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (!lease || lease.user_id !== userId) throw conflict('no_session', 'You are not playing on this PC');
        await beginEnd(c, host, lease, 'player_ended', after);
        return { ok: true };
      });
    },

    // ---- host-agent callbacks ---------------------------------------------------------
    async agentStarted(hostId: string, leaseId: string, ok: boolean, error?: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await one<any>(c, `SELECT * FROM host_leases WHERE id=$1 AND host_id=$2 FOR UPDATE`, [leaseId, hostId]);
        if (!lease || lease.state !== 'starting') {
          // Stale or unknown session: make sure the agent tears it down.
          after.push(() => agent().send(hostId, { type: 'session.stop', leaseId, reason: 'stale' }));
          return { ok: false };
        }
        if (!ok) {
          await c.query(`UPDATE host_leases SET end_reason=$2 WHERE id=$1`, [leaseId, `start_failed:${(error ?? 'unknown').slice(0, 100)}`]);
          await restoreToFront(c, lease);
          await beginEnd(c, host, lease, `start_failed`, after);
          return { ok: true };
        }
        await c.query(`UPDATE host_leases SET state='active', started_at=now(), last_heartbeat_at=now(),
          expires_at = now() + make_interval(secs => $2) WHERE id=$1`, [leaseId, cfg.leaseTtlSec]);
        changed(hostId, after, [lease.user_id]);
        return { ok: true };
      });
    },

    async agentStopped(hostId: string, leaseId: string, cleanup: Record<string, unknown>) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await one<any>(c, `SELECT * FROM host_leases WHERE id=$1 AND host_id=$2 FOR UPDATE`, [leaseId, hostId]);
        if (!lease || lease.state === 'ended') return { ok: true };
        if (lease.state !== 'ending') {
          // The session died on the host by itself (crash, Sunshine restart…).
          await c.query(`UPDATE host_leases SET end_reason=coalesce(end_reason,'host_stopped') WHERE id=$1`, [leaseId]);
        }
        if (cleanup.streamStopped === false || cleanup.inputRevoked === false) {
          // Never hand the PC to someone else unless the previous session is confirmed gone.
          await c.query(`UPDATE host_leases SET state='ending', ending_since=coalesce(ending_since, now()), cleanup=$2 WHERE id=$1`, [leaseId, cleanup]);
          await c.query(`UPDATE hosts SET needs_attention=$2 WHERE id=$1`, [hostId, 'The previous session could not be cleaned up. Check the PC.']);
          after.push(() => ctx.services.notify?.(host.owner_id, { kind: 'host_access', title: `${host.name} needs attention`, body: 'A session could not be cleaned up; the queue is held until it is.', ref: { hostId } }));
          changed(hostId, after);
          return { ok: false };
        }
        await completeEnd(c, host, lease, { ...cleanup, confirmed: true }, after);
        return { ok: true };
      });
    },

    async agentConnection(hostId: string, connected: boolean, info?: object) {
      return withHost(hostId, async (c, host, after) => {
        await c.query(`UPDATE hosts SET agent_connected=$2, agent_last_seen_at=now(), agent_info = CASE WHEN $3::jsonb IS NULL THEN agent_info ELSE $3::jsonb END WHERE id=$1`,
          [hostId, connected, info ? JSON.stringify(info) : null]);
        host.agent_connected = connected;
        const lease = await liveLease(c, hostId);
        if (connected) {
          // Reconcile: the agent must run exactly what the server says, nothing else.
          after.push(() => agent().send(hostId, {
            type: 'session.sync',
            lease: lease && ['starting', 'active', 'grace'].includes(lease.state)
              ? { leaseId: lease.id, userId: lease.user_id, mode: lease.mode, permissions: lease.permissions, state: lease.state }
              : null,
          }));
          if (lease?.state === 'ending') await completeEnd(c, host, lease, { forced: true, reconciledOnReconnect: true }, after);
          else await advance(c, host, after);
        } else if (lease?.state === 'offered') {
          // Keep the offer; accept() refuses while offline and the offer simply times out if it stays offline.
        }
        changed(hostId, after);
        return { ok: true };
      });
    },

    // ---- owner controls ---------------------------------------------------------------
    async setPaused(hostId: string, paused: boolean) {
      return withHost(hostId, async (c, host, after) => {
        await c.query('UPDATE hosts SET queue_paused=$2 WHERE id=$1', [hostId, paused]);
        host.queue_paused = paused;
        if (!paused) await advance(c, host, after);
        changed(hostId, after);
        return { ok: true };
      });
    },

    async setMaintenance(hostId: string, on: boolean) {
      return withHost(hostId, async (c, host, after) => {
        await c.query('UPDATE hosts SET maintenance=$2 WHERE id=$1', [hostId, on]);
        host.maintenance = on;
        if (on) {
          const lease = await liveLease(c, hostId);
          if (lease) {
            if (lease.state === 'offered') await restoreToFront(c, lease);
            await beginEnd(c, host, lease, 'maintenance', after);
          }
        } else await advance(c, host, after);
        changed(hostId, after);
        return { ok: true };
      });
    },

    async removeUser(hostId: string, userId: string, reason = 'removed_by_owner') {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (lease?.user_id === userId) await beginEnd(c, host, lease, reason, after);
        const r = await c.query(`UPDATE queue_entries SET status='removed', ended_at=now(), end_reason=$3
          WHERE host_id=$1 AND user_id=$2 AND status IN ('waiting','offered') RETURNING id`, [hostId, userId, reason]);
        if (r.rowCount) { changed(hostId, after, [userId]); await advance(c, host, after); }
        return { ok: true };
      });
    },

    async endActive(hostId: string, reason = 'ended_by_owner') {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (!lease) throw notFound('no_session', 'No active session');
        await beginEnd(c, host, lease, reason, after);
        return { ok: true };
      });
    },

    /** Owner override when an agent is online but cannot confirm cleanup. Use only after checking the PC. */
    async forceRelease(hostId: string) {
      return withHost(hostId, async (c, host, after) => {
        const lease = await liveLease(c, hostId);
        if (!lease || lease.state !== 'ending') throw conflict('nothing_to_release', 'There is no stuck session');
        await c.query('UPDATE hosts SET needs_attention=NULL WHERE id=$1', [hostId]);
        await completeEnd(c, host, lease, { forced: true, by: 'owner' }, after);
        return { ok: true };
      });
    },

    // ---- time-based transitions ---------------------------------------------------------
    async sweep() {
      const due = await many<any>(ctx.db, `SELECT DISTINCT host_id FROM host_leases WHERE
           (state='offered'  AND offer_expires_at < now())
        OR (state='starting' AND accepted_at < now() - make_interval(secs => $1))
        OR (state='active'   AND expires_at < now())
        OR (state='grace'    AND grace_until < now())
        OR (state='ending'   AND ending_since < now() - make_interval(secs => $2))`, [START_TIMEOUT_SEC, cfg.agentStopTimeoutSec]);
      const stuckQueues = await many<any>(ctx.db, `SELECT h.id AS host_id FROM hosts h WHERE h.agent_connected AND NOT h.queue_paused AND NOT h.maintenance
        AND EXISTS (SELECT 1 FROM queue_entries q WHERE q.host_id=h.id AND q.status='waiting')
        AND NOT EXISTS (SELECT 1 FROM host_leases l WHERE l.host_id=h.id AND l.state = ANY($1))`, [LIVE]);
      const ids = new Set([...due, ...stuckQueues].map(r => r.host_id));
      for (const hostId of ids) {
        await withHost(hostId, async (c, host, after) => {
          const lease = await liveLease(c, hostId);
          const now = Date.now();
          if (!lease) return advance(c, host, after);
          if (lease.state === 'offered' && new Date(lease.offer_expires_at).getTime() < now) {
            return beginEnd(c, host, lease, 'offer_expired', after);
          }
          if (lease.state === 'starting' && new Date(lease.accepted_at).getTime() < now - START_TIMEOUT_SEC * 1000) {
            await c.query(`UPDATE host_leases SET end_reason='start_timeout' WHERE id=$1`, [lease.id]);
            await restoreToFront(c, lease);
            return beginEnd(c, host, lease, 'start_timeout', after);
          }
          if (lease.state === 'active' && new Date(lease.expires_at).getTime() < now) {
            // Missed heartbeats: hold the slot for the grace period and block input meanwhile.
            await c.query(`UPDATE host_leases SET state='grace', grace_until = now() + make_interval(secs => $2) WHERE id=$1`, [lease.id, graceSec(host)]);
            after.push(() => agent().send(hostId, { type: 'session.suspend', leaseId: lease.id }));
            changed(hostId, after, [lease.user_id]);
            return;
          }
          if (lease.state === 'grace' && new Date(lease.grace_until).getTime() < now) {
            return beginEnd(c, host, lease, 'disconnected', after);
          }
          if (lease.state === 'ending' && new Date(lease.ending_since).getTime() < now - cfg.agentStopTimeoutSec * 1000) {
            if (!host.agent_connected) return completeEnd(c, host, lease, { forced: true, agentOffline: true }, after);
            // Agent is online but silent: re-send stop, keep the slot held, flag the owner.
            after.push(() => agent().send(hostId, { type: 'session.stop', leaseId: lease.id, reason: 'retry' }));
            if (!host.needs_attention) {
              await c.query('UPDATE hosts SET needs_attention=$2 WHERE id=$1', [hostId, 'The PC has not confirmed the last session ended.']);
              after.push(() => ctx.services.notify?.(host.owner_id, { kind: 'host_access', title: `${host.name} needs attention`, body: 'The PC has not confirmed the last session ended. The queue is held.', ref: { hostId } }));
            }
          }
        });
      }
    },

    // ---- read model ---------------------------------------------------------------------
    async state(hostId: string, viewerId: string) {
      const host = await one<any>(ctx.db, 'SELECT * FROM hosts WHERE id=$1', [hostId]);
      if (!host) throw notFound('host_not_found', 'Host not found');
      const acc = await access(ctx.db, host, viewerId);
      if (!acc) throw notFound('host_not_found', 'Host not found');
      const lease = await one<any>(ctx.db, `SELECT * FROM host_leases WHERE host_id=$1 AND state = ANY($2)`, [hostId, LIVE]);
      const waiting = await many<any>(ctx.db, `SELECT * FROM queue_entries WHERE host_id=$1 AND status='waiting' ORDER BY id`, [hostId]);
      // Who is watching the current player right now (reported by the PC's gateway).
      const watching: string[] = lease && ['active', 'grace'].includes(lease.state) ? ctx.services.watchers?.get(hostId, lease.id) ?? [] : [];
      const users = await loadPublicUsers(ctx, [...waiting.map(w => w.user_id), ...(lease?.user_id ? [lease.user_id] : []), ...watching, host.owner_id]);
      const stats = await one<any>(ctx.db, `SELECT count(*)::int AS n, avg(extract(epoch FROM ended_at - started_at))::float AS avg
        FROM (SELECT started_at, ended_at FROM host_leases WHERE host_id=$1 AND state='ended' AND started_at IS NOT NULL
              AND ended_at > now() - interval '30 days' ORDER BY ended_at DESC LIMIT 20) t`, [hostId]);
      const enoughData = stats.n >= 3 && stats.avg > 60;
      const myIndex = waiting.findIndex(w => w.user_id === viewerId);
      const cd = await one<any>(ctx.db, 'SELECT until FROM queue_cooldowns WHERE host_id=$1 AND user_id=$2 AND until > now()', [hostId, viewerId]);
      const estimateFor = (idx: number) => {
        if (!enoughData) return null;
        let remaining = 0;
        if (lease?.started_at) remaining = Math.max(stats.avg - (Date.now() - new Date(lease.started_at).getTime()) / 1000, stats.avg * 0.2);
        else if (lease) remaining = stats.avg;
        return Math.round((remaining + idx * stats.avg) / 60);
      };
      const isOwner = host.owner_id === viewerId;
      const myLease = lease && lease.user_id === viewerId ? lease : null;
      const spectateReady = !!host.agent_info?.spectate && !!host.agent_connected;
      const canWatch = !!lease && lease.state === 'active' && !myLease && host.allow_spectators && spectateReady && lease.allow_watchers && acc.canView;
      return {
        host: {
          id: host.id, name: host.name, capacity: host.capacity, online: host.agent_connected, paused: host.queue_paused,
          maintenance: host.maintenance, steamEnabled: host.steam_enabled, desktopEnabled: host.desktop_enabled,
          allowSpectators: host.allow_spectators, spectateReady, accessLevel: host.access_level ?? 'private', owner: users.get(host.owner_id) ?? null, needsAttention: isOwner ? host.needs_attention : undefined,
          offerTimeoutSec: offerTimeout(host), graceSec: graceSec(host), isOwner,
        },
        status: host.maintenance ? 'maintenance' : !host.agent_connected ? 'offline' : host.queue_paused ? 'paused'
          : lease ? (lease.state === 'offered' ? 'offering' : lease.state === 'ending' ? 'switching' : 'in_use') : 'available',
        activePlayer: lease && lease.state !== 'offered' ? {
          user: users.get(lease.user_id) ?? null, mode: lease.mode, state: lease.state, startedAt: lease.started_at,
          graceUntil: lease.state === 'grace' ? lease.grace_until : undefined,
          allowWatchers: lease.allow_watchers, canWatch,
          watchers: watching.map(u => users.get(u)).filter(Boolean),
        } : null,
        offer: lease?.state === 'offered' ? { user: users.get(lease.user_id) ?? null, expiresAt: lease.offer_expires_at, mode: lease.mode } : null,
        next: waiting[0] ? users.get(waiting[0].user_id) ?? null : null,
        waiting: waiting.map((w, i) => ({ position: i + 1, user: users.get(w.user_id) ?? null, mode: w.mode, joinedAt: w.joined_at })),
        me: {
          access: acc, position: myIndex >= 0 ? myIndex + 1 : null,
          estimatedWaitMinutes: myIndex >= 0 ? estimateFor(myIndex) : null,
          lease: myLease ? { id: myLease.id, state: myLease.state, mode: myLease.mode, offerExpiresAt: myLease.offer_expires_at, graceUntil: myLease.grace_until, permissions: myLease.permissions, allowWatchers: myLease.allow_watchers } : null,
          cooldownUntil: cd?.until ?? null,
        },
        estimateAvailable: enoughData,
      };
    },

    async activityOf(userId: string) {
      const q = await one<any>(ctx.db, `SELECT
        EXISTS(SELECT 1 FROM queue_entries WHERE user_id=$1 AND status IN ('waiting','offered')) AS queued,
        EXISTS(SELECT 1 FROM host_leases WHERE user_id=$1 AND state IN ('starting','active','grace')) AS streaming`, [userId]);
      return { queued: q.queued, streaming: q.streaming };
    },
  };

  async function restoreToFront(c: pg.PoolClient, lease: any) {
    // The host failed (not the player): put them back in line at their original position.
    if (!lease.queue_entry_id) return;
    await c.query(`UPDATE queue_entries SET status='waiting' WHERE id=$1`, [lease.queue_entry_id]);
    await c.query(`UPDATE host_leases SET queue_entry_id=NULL WHERE id=$1`, [lease.id]);
    lease.queue_entry_id = null;
  }

  return svc;
}

function humanReason(r: string) {
  const map: Record<string, string> = {
    player_ended: 'You ended the session.', player_left: 'You left the session.', ended_by_owner: 'The host owner ended the session.',
    removed_by_owner: 'The host owner removed you.', access_revoked: 'Your access was revoked.', disconnected: 'You were disconnected for too long.',
    maintenance: 'The PC went into maintenance mode.', host_stopped: 'The stream stopped on the PC.', start_failed: 'The PC could not start the session.',
    start_timeout: 'The PC did not start the session in time. You keep your place in line.',
  };
  return map[r] ?? 'The session ended.';
}

export type QueueService = ReturnType<typeof queueService>;
