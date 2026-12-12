// Pure parsing for Figure OS launch requests (no React), so it can be tested with node --test.

/** Same number as CustomGameID in host-agent/internal/steam/custom.go (FNV-1a 64, marker 0x03000000). */
export function customGameId(id) {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(`nexus-game:${id}`)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  let hi = h & 0xffffffff00000000n;
  if (hi === 0n) hi = 1n << 63n;
  return (hi | 0x03000000n).toString();
}

export function parseLaunch(query) {
  const raw = String(query?.launch ?? '').trim().toLowerCase();
  const name = String(query?.name ?? '').trim().slice(0, 80);
  if (raw === 'desktop' || raw === 'pc' || raw === 'windows') return { kind: 'desktop', name: name || 'Windows desktop' };
  const m = /^steam:([0-9]{1,20})$/.exec(raw);
  if (m) return { kind: 'steam', appId: m[1], name: name || `Steam app ${m[1]}` };
  const c = /^game:([a-z0-9][a-z0-9-]{0,31})$/.exec(raw);
  if (c) return { kind: 'custom', id: c[1], appId: customGameId(c[1]), name: name || c[1] };
  return null;
}
