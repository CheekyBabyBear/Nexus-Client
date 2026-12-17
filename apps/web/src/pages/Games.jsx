import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Gamepad2, Search, Play, ListOrdered, Monitor, RefreshCw, Server, Info } from 'lucide-react';
import { get, post } from '../api/client.js';
import { useNexus } from '../app/store.jsx';
import { go } from '../app/router.js';
import { requestLaunch } from '../app/figure.js';
import { hostStatusText } from './Queue.jsx';
import { Button, Empty, Modal, Spinner } from '../components/ui.jsx';

const LIVE = ['starting', 'active', 'grace'];

/**
 * Every game on every PC you can use, in one list. Picking a game takes you to that PC: it starts right
 * away when it is your turn, otherwise you join the queue and the game opens by itself when your turn starts.
 */
export default function Games() {
  const n = useNexus();
  const [libs, setLibs] = useState({});
  const [q, setQ] = useState('');
  const [pc, setPc] = useState('all');
  const [picked, setPicked] = useState(null);
  const [loading, setLoading] = useState(false);
  const hostKey = n.hosts.map(h => h.host.id).join(',');

  const load = useCallback(async () => {
    setLoading(true);
    const results = await Promise.allSettled(n.hosts.map(h => get(`/api/hosts/${h.host.id}/games`).then(r => [h.host.id, r])));
    setLibs(Object.fromEntries(results.filter(r => r.status === 'fulfilled').map(r => r.value)));
    setLoading(false);
  }, [hostKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => { n.loadHosts().catch(() => {}); }, [n.loadHosts]);

  // One card per game; a game installed on several PCs lists all of them.
  const games = useMemo(() => {
    const byName = new Map();
    for (const h of n.hosts) {
      for (const g of libs[h.host.id]?.games ?? []) {
        const key = g.kind === 'steam' ? `steam:${g.appId}` : `name:${g.name.trim().toLowerCase()}`;
        const e = byName.get(key) ?? { key, name: g.name, artwork: g.artwork, kind: g.kind, on: [] };
        e.on.push({ h, game: g });
        byName.set(key, e);
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }, [libs, n.hosts]);

  const needle = q.trim().toLowerCase();
  const shown = games.filter(g => (pc === 'all' || g.on.some(o => o.h.host.id === pc)) && (!needle || g.name.toLowerCase().includes(needle)));
  const playing = new Map(n.hosts.map(h => [h.host.id, libs[h.host.id]?.currentGame?.name]).filter(([, v]) => v));
  const loaded = n.hosts.every(h => libs[h.host.id]) || !loading;
  const ownsAny = n.hosts.some(h => h.host.isOwner);

  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Gamepad2 size={13} /> GAME LIST</div>
      <h1>Pick a <span>game.</span></h1>
      <p>Every game on the PCs you can play on. Pick one and NEXUS gets you a turn on that PC and opens the game when your turn starts.</p></div>
    {n.hosts.length === 0 ? <div className="panel-card"><Empty icon={Server} title="No PCs shared with you">Ask a friend who owns a PC to give you access, or add yours in <a href="#/pcs">My PCs</a>.</Empty></div> :
      <div className="panel-card">
        <div className="panel-title"><div><h3>Games</h3><p>{loaded ? `${games.length} game${games.length === 1 ? '' : 's'} on ${n.hosts.length} PC${n.hosts.length === 1 ? '' : 's'}` : 'Loading…'}</p></div>
          <Button kind="secondary" busy={loading} onClick={load}><RefreshCw size={13} /> Reload</Button></div>
        <div className="search-row"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search games" aria-label="Search games" /></div>
        {n.hosts.length > 1 && <div className="chips games-filter" role="radiogroup" aria-label="Show games on">
          {[{ id: 'all', name: 'All PCs' }, ...n.hosts.map(h => ({ id: h.host.id, name: h.host.name }))].map(x =>
            <button key={x.id} type="button" role="radio" aria-checked={pc === x.id} className={`chip ${pc === x.id ? 'chip-on' : ''}`} onClick={() => setPc(x.id)}>{x.name}</button>)}
        </div>}
        {playing.size > 0 && <div className="now-playing"><Gamepad2 size={14} /> {[...playing].map(([id, name]) => `${n.hosts.find(h => h.host.id === id)?.host.name}: ${name}`).join(' · ')}</div>}
        {!loaded ? <Spinner /> : games.length === 0 ? <Empty icon={Gamepad2} title="No games yet">The PCs report their installed Steam games, and games added to Steam, by themselves. If a PC was just set up or is offline, check back once it's online.</Empty> :
          shown.length === 0 ? <p className="muted small">No games match.</p> :
          <div className="game-grid">{shown.map(g => <button key={g.key} className="game-card" onClick={() => setPicked(g)} aria-label={`Play ${g.name}`}>
            {g.artwork ? <img src={g.artwork.portrait} alt="" loading="lazy" onError={e => { e.currentTarget.src = g.artwork.header; e.currentTarget.classList.add('wide'); }} /> : <span className="game-fallback"><Gamepad2 size={22} /><span className="game-initial">{g.name.trim()[0]?.toUpperCase()}</span></span>}
            {n.hosts.length > 1 && <span className="game-pcs">{g.on.length === 1 ? g.on[0].h.host.name : `${g.on.length} PCs`}</span>}
            <span className="game-name">{g.name}</span>
            <span className="game-play"><Play size={13} /></span>
          </button>)}</div>}
      </div>}
    {ownsAny && <div className="bottom-info"><div className="info-icon"><Info size={17} /></div><div><strong>Adding games that aren't on Steam</strong>
      <p>On your PC, add the program to Steam with "Add a Non-Steam Game" (this works for apps like chiaki-ng for PS4 Remote Play), or run <code>nexus-host-agent games add ID "path\to\game.exe" Name</code>. It shows up here once the PC reports its library.</p></div></div>}
    {picked && <PlayModal game={picked} onClose={() => setPicked(null)} />}
  </section>;
}

function PlayModal({ game, onClose }) {
  const n = useNexus();
  const [busy, setBusy] = useState('');
  // Keep each PC's live state from the store, so the buttons follow the queue while this is open.
  const rows = game.on.map(o => ({ ...o, h: n.hosts.find(h => h.host.id === o.h.host.id) ?? o.h }));

  const play = async ({ h, game: g }) => {
    const hostId = h.host.id;
    const lease = h.me?.lease;
    setBusy(hostId);
    try {
      requestLaunch({ kind: 'steam', appId: String(g.appId), name: g.name, hostId, source: 'games' });
      if (lease && LIVE.includes(lease.state)) { go(`stream/${hostId}`); onClose(); return; }
      if (!lease && !h.me?.position) {
        await post(`/api/hosts/${hostId}/queue`, { mode: 'steam' });
        await n.loadHosts();
      }
      go(`queue/${hostId}`);
      onClose();
    } catch (e) { n.toast(e.message, 'error'); }
    finally { setBusy(''); }
  };

  return <Modal title={`Play ${game.name}`} onClose={onClose}>
    <p className="muted small">{rows.length === 1 ? 'This game is on one PC.' : `This game is on ${rows.length} PCs. Pick where to play it.`}</p>
    <div className="games-pc-list">{rows.map(row => {
      const { h } = row;
      const lease = h.me?.lease;
      const live = lease && LIVE.includes(lease.state);
      const cooldown = h.me?.cooldownUntil && new Date(h.me.cooldownUntil) > new Date();
      const blocked = !h.host.steamEnabled ? "This PC doesn't offer Steam Gaming mode"
        : !(h.me?.access?.canInput || h.host.isOwner) ? "You can't play on this PC"
        : !live && !lease && !h.me?.position && (h.status === 'offline' || h.status === 'maintenance') ? (h.status === 'offline' ? 'This PC is offline' : 'This PC is under maintenance')
        : !live && !lease && !h.me?.position && cooldown ? 'You played here a moment ago. Try again shortly.' : null;
      const label = live ? 'Play now' : lease?.state === 'offered' ? "It's your turn" : h.me?.position ? `You're #${h.me.position} in line` : h.status === 'available' ? 'Play now' : 'Join queue';
      return <div className="games-pc-row" key={h.host.id}>
        <span className="avatar group-avatar"><Monitor size={14} /></span>
        <div className="grow"><strong>{h.host.name}</strong><small>{blocked ?? `${hostStatusText(h)}${h.waiting?.length ? ` · ${h.waiting.length} waiting` : ''}`}</small></div>
        <Button busy={busy === h.host.id} disabled={!!blocked || (!!busy && busy !== h.host.id)} onClick={() => play(row)}>
          {live || label === 'Play now' ? <Play size={14} /> : <ListOrdered size={14} />} {label}
        </Button>
      </div>;
    })}</div>
  </Modal>;
}
