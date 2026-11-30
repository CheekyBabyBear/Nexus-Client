import { useEffect, useState } from 'react';

/** Tiny hash router: "#/messages/<id>?x=1" -> { page: 'messages', params: ['<id>'], query }. */
export function parseHash(h = location.hash) {
  const raw = h.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { page: parts[0] || 'overview', params: parts.slice(1), query: Object.fromEntries(new URLSearchParams(qs || '')) };
}
export function useRoute() {
  const [r, setR] = useState(parseHash);
  useEffect(() => {
    const on = () => setR(parseHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return r;
}
export const go = (path) => { location.hash = path.startsWith('#') ? path : `#/${path.replace(/^\//, '')}`; };
