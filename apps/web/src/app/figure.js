import { useEffect, useState } from 'react';
import { parseLaunch } from './launch.js';

// Figure OS opens NEXUS inside its own window with a launch request in the address, for example
//   #/?launch=steam:1174180&name=Red%20Dead%20Redemption%202   (a game from the PC's Steam library)
//   #/?launch=game:undertale&name=Undertale                    (a game the PC's owner listed by ID with
//                                                               "nexus-host-agent games add"; its path stays on the PC)
//   #/?launch=desktop&name=Windows                             (the whole Windows desktop)
// The request is kept for this tab until it has been carried out, so it survives signing in and
// waiting in the queue. It never runs anything the normal Library buttons couldn't.

const KEY = 'nexus.figureLaunch';
const MAX_AGE_MS = 3 * 60 * 60 * 1000;
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn());

export { customGameId, parseLaunch } from './launch.js';

export function captureLaunch(query) {
  const l = parseLaunch(query);
  if (!l) return null;
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...l, at: Date.now() })); } catch { /* storage blocked */ }
  emit();
  return l;
}

/**
 * A launch picked on the Games tab: the game, and the PC it should open on. Same rules as a Figure OS
 * request (only a game in that PC's library, only in Steam mode), but tied to one PC.
 */
export function requestLaunch({ kind, appId, name, hostId, source }) {
  try { sessionStorage.setItem(KEY, JSON.stringify({ kind, appId, name: String(name ?? '').slice(0, 80), hostId, source, at: Date.now() })); } catch { /* storage blocked */ }
  emit();
}

export function pendingLaunch() {
  try {
    const l = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    if (!l || !l.kind || Date.now() - (l.at || 0) > MAX_AGE_MS) return null;
    return l;
  } catch { return null; }
}

export function clearLaunch() {
  try { sessionStorage.removeItem(KEY); } catch { /* storage blocked */ }
  emit();
}

export function usePendingLaunch() {
  const [l, setL] = useState(pendingLaunch);
  useEffect(() => { const fn = () => setL(pendingLaunch()); listeners.add(fn); return () => listeners.delete(fn); }, []);
  return l;
}

/** True when NEXUS is shown inside another page's window (Figure OS). */
export const inFrame = (() => { try { return window.self !== window.top; } catch { return true; } })();
