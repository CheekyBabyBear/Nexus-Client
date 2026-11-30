import { useEffect } from 'react';
import { post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from './store.jsx';

const LIVE = ['starting', 'active', 'grace'];

/**
 * Keeps the player's lease alive while NEXUS is open. (While streaming, the PC's agent also vouches
 * for the lease, so closing this tab during a stream does not end the session.)
 */
export function useLeaseHeartbeat() {
  const n = useNexus();
  const live = n.hosts.filter(h => LIVE.includes(h.me?.lease?.state)).map(h => [h.host.id, h.me.lease.id]);
  const key = live.map(x => x.join(':')).join(',');
  useEffect(() => {
    if (!live.length) return;
    let stopped = false;
    const beat = async () => {
      for (const [hostId, leaseId] of live) {
        try { await realtime.send('lease.heartbeat', { hostId, leaseId }); }
        catch (e) {
          if (e.code) { if (!stopped) n.loadHosts().catch(() => {}); continue; } // lease ended
          await post(`/api/hosts/${hostId}/heartbeat`, { leaseId }).catch(() => n.loadHosts().catch(() => {}));
        }
      }
    };
    beat();
    const t = setInterval(beat, 10_000);
    const vis = () => { if (!document.hidden) beat(); };
    document.addEventListener('visibilitychange', vis);
    return () => { stopped = true; clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}
