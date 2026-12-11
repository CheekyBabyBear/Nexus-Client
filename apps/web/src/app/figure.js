import { useEffect, useState } from 'react';

// Figure OS opens NEXUS inside its own window with a launch request in the address, for example
//   #/?launch=steam:1174180&name=Red%20Dead%20Redemption%202   (a game from the PC's Steam library)
//   #/?launch=desktop&name=Windows                             (the whole Windows desktop)
// The request is kept for this tab until it has been carried out, so it survives signing in and
// waiting in the queue. It never runs anything the normal Library buttons couldn't.

const KEY = 'nexus.figureLaunch';
const MAX_AGE_MS = 3 * 60 * 60 * 1000;
const listeners = new Set();
const emit = () => listeners.forEach(fn => fn());

export function parseLaunch(query) {
  const raw = String(query?.launch ?? '').trim().toLowerCase();
  const name = String(query?.name ?? '').trim().slice(0, 80);
  if (raw === 'desktop' || raw === 'pc' || raw === 'windows') return { kind: 'desktop', name: name || 'Windows desktop' };
  const m = /^steam:([0-9]{1,20})$/.exec(raw);
  if (m) return { kind: 'steam', appId: m[1], name: name || `Steam app ${m[1]}` };
  return null;
}

export function captureLaunch(query) {
  const l = parseLaunch(query);
  if (!l) return null;
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...l, at: Date.now() })); } catch { /* storage blocked */ }
  emit();
  return l;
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
