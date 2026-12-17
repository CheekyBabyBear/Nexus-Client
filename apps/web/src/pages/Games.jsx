import React, { useEffect, useMemo, useState } from 'react';
import { Gamepad2, Search, Play, ListOrdered, Monitor, RefreshCw, Server, Plus, X, Info } from 'lucide-react';
import { del, get, post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { go } from '../app/router.js';
import { requestLaunch } from '../app/figure.js';
import { hostStatusText } from './Queue.jsx';
import { Button, Confirm, Empty, Field, Modal, Spinner } from '../components/ui.jsx';

const LIVE = ['starting', 'active', 'grace'];

/**
 * The game list: pick a PC from the menu and see the games on it. Picking a game takes a turn on that
 * PC: it starts right away when it is your turn, otherwise you join the queue and the game opens by
 * itself when your turn starts. The PC's owner can add custom games from the apps the PC found.
 */
export default function Games({ hostId }) {
  const n = useNexus();
  useEffect(() => { n.loadHosts().catch(() => {}); }, [n.loadHosts]);
  const h = n.hosts.find(x => x.host.id === hostId) ?? n.hosts[0];

  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Gamepad2 size={13} /> GAME LIST</div>
      <h1>Pick a <span>game.</span></h1>
      <p>Choose a PC, then a game. NEXUS gets you a turn on that PC and opens the game when your turn starts.</p></div>
    {!h ? <div className="panel-card"><Empty icon={Server} title="No PCs shared with you">Ask a friend who owns a PC to give you access, or add yours in <a href="#/pcs">My PCs</a>.</Empty></div> :
      <PcGames key={h.host.id} h={h} />}
  </section>;
}

function PcMenu({ h }) {
  const n = useNexus();
  return <label className="pc-menu">
    <Monitor size={16} />
    <select value={h.host.id} onChange={e => go(`games/${e.target.value}`)} aria-label="Choose a PC">
      {n.hosts.map(x => <option key={x.host.id} value={x.host.id}>{x.host.name} · {hostStatusText(x).toLowerCase()}</option>)}
    </select>
  </label>;
}

function PcGames({ h }) {
  const n = useNexus();
  const hostId = h.host.id;
  const [data, setData] = useState(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const isOwner = h.host.isOwner;

  const load = () => get(`/api/hosts/${hostId}/games`).then(setData, e => { setData({ games: [] }); n.toast(e.message, 'error'); });
  useEffect(() => {
    load();
    const offs = [
      realtime.subscribe('host.subscribe', { hostId }),
      realtime.on('host.library', m => { if (m.hostId === hostId) load(); }),
      realtime.on('host.game', m => { if (m.hostId === hostId) setData(d => d && { ...d, currentGame: m.game }); }),
      realtime.on('games.result', m => {
        if (m.hostId !== hostId) return;
        if (!m.ok) n.toast(m.error ?? 'The PC could not do that', 'error');
        else n.toast(m.command === 'games.add' ? `Added ${m.name} to ${h.host.name}` : `Removed ${m.name || 'the game'}`, 'good');
        load();
      }),
    ];
    return () => { offs.forEach(f => f()); realtime.send('host.unsubscribe', { hostId }).catch(() => {}); };
  }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps

  const games = useMemo(() => (data?.games ?? []).filter(g => g.name.toLowerCase().includes(q.trim().toLowerCase())), [data, q]);
  const lease = h.me?.lease;
  const live = lease && LIVE.includes(lease.state);
  const cooldown = h.me?.cooldownUntil && new Date(h.me.cooldownUntil) > new Date();
  const waiting = !!lease || !!h.me?.position;
  const blocked = !h.host.steamEnabled ? "This PC doesn't offer Steam Gaming mode, so games can't be started from here."
    : !h.me?.access?.canInput ? "You can see this PC's games, but you can't play on it."
    : !waiting && h.status === 'offline' ? 'This PC is offline right now.'
    : !waiting && h.status === 'maintenance' ? 'This PC is under maintenance right now.'
    : !waiting && cooldown ? 'You just had a turn here. You can play again in a moment.' : null;
  const action = live ? 'Play now' : lease?.state === 'offered' ? "It's your turn" : h.me?.position ? `You're #${h.me.position} in line` : h.status === 'available' ? 'Play now' : 'Join queue';

  const play = async (g) => {
    setBusy(g.appId);
    try {
      requestLaunch({ kind: 'steam', appId: String(g.appId), name: g.name, hostId, source: 'games' });
      if (live) { go(`stream/${hostId}`); return; }
      if (!waiting) { await post(`/api/hosts/${hostId}/queue`, { mode: 'steam' }); await n.loadHosts(); }
      go(`queue/${hostId}`);
    } catch (e) { n.toast(e.message, 'error'); }
    finally { setBusy(null); }
  };

  return <>
    <div className="panel-card">
      <div className="panel-title games-head">
        <PcMenu h={h} />
        <div className="games-head-actions">
          {isOwner && <Button kind="secondary" onClick={() => setAdding(true)}><Plus size={13} /> Add custom game</Button>}
          <Button kind="secondary" onClick={load}><RefreshCw size={13} /> Reload</Button>
        </div>
      </div>
      <p className="muted small games-sub">{data ? `${data.games.length} game${data.games.length === 1 ? '' : 's'} on ${h.host.name}` : 'Loading…'}{!blocked && data ? ` · clicking a game: ${action.toLowerCase()}` : ''}{h.waiting?.length ? ` · ${h.waiting.length} waiting` : ''}</p>
      {blocked && <p className="form-error small" role="status">{blocked}</p>}
      {data?.currentGame && <div className="now-playing"><Gamepad2 size={14} /> Now running: <strong>{data.currentGame.name}</strong></div>}
      <div className="search-row"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search games" aria-label="Search games" /></div>
      {!data ? <Spinner /> : data.games.length === 0 ? <Empty icon={Gamepad2} title="No games on this PC yet">{isOwner ? 'The PC reports its Steam games by itself. Use "Add custom game" for anything else.' : "The PC reports its games by itself once it's online."}</Empty> :
        games.length === 0 ? <p className="muted small">No games match.</p> :
        <div className="game-grid">{games.map(g => <div className="game-cell" key={g.appId}>
          <button className="game-card" onClick={() => play(g)} disabled={!!blocked || !!busy} aria-label={`Play ${g.name}`}>
            {g.artwork ? <img src={g.artwork.portrait} alt="" loading="lazy" onError={e => { e.currentTarget.src = g.artwork.header; e.currentTarget.classList.add('wide'); }} /> : <span className="game-fallback"><Gamepad2 size={22} /><span className="game-initial">{g.name.trim()[0]?.toUpperCase()}</span></span>}
            {g.kind === 'custom' && <span className="game-pcs">Custom</span>}
            <span className="game-name">{g.name}</span>
            <span className="game-play">{busy === g.appId ? <Spinner size={13} /> : waiting && !live ? <ListOrdered size={13} /> : <Play size={13} />}</span>
          </button>
          {isOwner && g.kind === 'custom' && <button className="icon-btn game-remove" aria-label={`Remove ${g.name}`} onClick={() => setRemoving(g)}><X size={13} /></button>}
        </div>)}</div>}
    </div>
    {isOwner && <div className="bottom-info"><div className="info-icon"><Info size={17} /></div><div><strong>Custom games</strong>
      <p>Add any app from your PC's Start Menu or desktop, like chiaki-ng for PS4 Remote Play. If a program isn't listed, put a shortcut to it on the desktop, then click Refresh in the add window.</p></div></div>}
    {adding && <AddCustomGame h={h} onClose={() => setAdding(false)} />}
    {removing && <Confirm title={`Remove ${removing.name}?`} danger confirmLabel="Remove" onClose={() => setRemoving(null)}
      onConfirm={async () => { try { await del(`/api/hosts/${hostId}/custom-games/${removing.appId}`); } catch (e) { n.toast(e.message, 'error'); } }}>
      It comes off the game list on {h.host.name}. The program itself stays on the PC.</Confirm>}
  </>;
}

function AddCustomGame({ h, onClose }) {
  const n = useNexus();
  const hostId = h.host.id;
  const [list, setList] = useState(null);
  const [q, setQ] = useState('');
  const [pick, setPick] = useState(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const load = () => get(`/api/hosts/${hostId}/launcher`).then(r => setList(r.apps), e => { setList([]); n.toast(e.message, 'error'); });
  useEffect(() => { load(); return realtime.on('host.apps', m => { if (m.hostId === hostId) { setRefreshing(false); load(); } }); }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = async () => {
    try { const r = await post(`/api/hosts/${hostId}/launcher/refresh`); if (r.ok) { setRefreshing(true); setTimeout(() => setRefreshing(false), 15000); } else n.toast('The PC is offline.', 'error'); }
    catch (e) { n.toast(e.message, 'error'); }
  };
  const needle = q.trim().toLowerCase();
  const shown = (list ?? []).filter(a => !needle || a.name.toLowerCase().includes(needle) || (a.folder ?? '').toLowerCase().includes(needle));
  const add = async (e) => {
    e.preventDefault();
    if (!pick) return;
    setBusy(true);
    try { await post(`/api/hosts/${hostId}/custom-games`, { key: pick.key, name: name.trim() || pick.name }); n.toast('Sent to the PC…', 'good'); onClose(); }
    catch (x) { n.toast(x.message, 'error'); } finally { setBusy(false); }
  };
  return <Modal title={`Add a custom game to ${h.host.name}`} onClose={onClose} wide>
    <form onSubmit={add}>
      <p className="muted small">Pick a program the PC found in its Start Menu or on its desktop. Only the PC knows where the program is.</p>
      <div className="search-row"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search apps on this PC" aria-label="Search apps on this PC" />
        <Button type="button" kind="secondary" busy={refreshing} onClick={refresh}><RefreshCw size={13} /> Refresh</Button></div>
      {!list ? <Spinner /> : list.length === 0 ? <Empty icon={Gamepad2} title="No apps found yet">{h.status === 'offline' ? 'The list appears once the PC is online.' : 'Click Refresh to look again.'}</Empty> :
        <div className="launcher-apps add-game-apps" role="radiogroup" aria-label="Apps on this PC">{shown.map(a => <label className={`launcher-app ${pick?.key === a.key ? 'picked' : ''}`} key={a.key}>
          <input type="radio" name="custom-game-app" checked={pick?.key === a.key} onChange={() => { setPick(a); setName(a.name); }} />
          <span className="launcher-icon">{a.name.trim()[0]?.toUpperCase() ?? '?'}</span>
          <span className="grow"><strong>{a.name}</strong>{a.folder && <small>{a.folder}</small>}</span></label>)}</div>}
      {pick && <Field label="Name on the game list"><input value={name} maxLength={80} onChange={e => setName(e.target.value)} /></Field>}
      <div className="modal-actions"><Button type="button" kind="secondary" onClick={onClose}>Cancel</Button><Button type="submit" busy={busy} disabled={!pick}><Plus size={13} /> Add game</Button></div>
    </form>
  </Modal>;
}
