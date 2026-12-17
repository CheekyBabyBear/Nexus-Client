import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MonitorPlay, Gamepad2, Monitor, Play, ExternalLink, Search, LayoutGrid, LogOut, RefreshCw, Cpu, Info, Eye } from 'lucide-react';
import { get, post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { clearLaunch, usePendingLaunch } from '../app/figure.js';
import { PRESETS, detectStreamSupport, savedPreset, savePreset, streamSettings } from '../stream/quality.js';
import { Avatar, Button, Confirm, Countdown, Empty, Spinner, Toggle } from '../components/ui.jsx';

const LIVE = ['starting', 'active', 'grace'];

export default function Stream({ hostId }) {
  const n = useNexus();
  const mine = n.hosts.filter(h => LIVE.includes(h.me?.lease?.state));
  const h = (hostId && mine.find(x => x.host.id === hostId)) || mine[0];
  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow">{h?.me.lease.mode === 'desktop' ? <><Monitor size={13} /> WHOLE PC MODE</> : <><Gamepad2 size={13} /> STEAM GAMING MODE</>}</div>
      <h1>{h?.me.lease.mode === 'desktop' ? <>Stream the <span>desktop.</span></> : <>Your Steam <span>library.</span></>}</h1>
      <p>The stream opens in its own tab so chat and voice keep running here. Only the active player can connect.</p></div>
    {!h ? <div className="panel-card"><Empty icon={MonitorPlay} title="You're not playing right now">Join a queue on the <a href="#/queue">Queue</a> page. When it's your turn, accept the offer and come back here.</Empty></div> :
      <Session key={h.host.id} h={h} />}
  </section>;
}

function Session({ h }) {
  const n = useNexus();
  const lease = h.me.lease;
  const [support, setSupport] = useState(null);
  const [preset, setPreset] = useState(() => savedPreset() || n.settings?.performanceMode || null);
  const [opening, setOpening] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  useEffect(() => { detectStreamSupport().then(s => { setSupport(s); setPreset(p => p || s.recommended); }); }, []);
  const settings = support && preset ? streamSettings(preset, support) : null;

  const open = async () => {
    // Open the tab synchronously (popup blockers), then point it at the gateway once the ticket arrives.
    const win = window.open('about:blank', `nexus-stream-${h.host.id}`);
    setOpening(true);
    try {
      const t = await post(`/api/hosts/${h.host.id}/stream/ticket`, { leaseId: lease.id, preset });
      savePreset(preset);
      if (win) { win.opener = null; win.location.replace(t.connectUrl); } else location.assign(t.connectUrl);
    } catch (e) {
      win?.close();
      n.toast(e.code === 'gateway_unavailable' ? 'The PC has no stream gateway online yet. The owner needs to finish the host agent setup.' : e.message, 'error');
    } finally { setOpening(false); }
  };
  const switchMode = async (mode) => {
    setModeBusy(true);
    try { await post(`/api/hosts/${h.host.id}/session/mode`, { leaseId: lease.id, mode }); await n.loadHosts(); }
    catch (e) { n.toast(e.message, 'error'); } finally { setModeBusy(false); }
  };

  useFigureLaunch(h, switchMode);

  return <>
    <div className="stream-frame">
      <div className="stream-frame-top"><span className="stream-lights"><i /><i /><i /></span><span>{h.host.name.toUpperCase()}</span><span className={`mini-status ${lease.state === 'active' ? 'online' : 'connecting'}`}>{lease.state.toUpperCase()}</span></div>
      <div className="stream-placeholder">
        <div className="stream-placeholder-icon">{lease.mode === 'steam' ? <Gamepad2 size={34} /> : <MonitorPlay size={34} />}</div>
        {lease.state === 'starting' && <><h3>Getting the PC ready</h3><p>{lease.mode === 'steam' ? 'Opening Steam Big Picture…' : 'Preparing the desktop…'}</p><Spinner /></>}
        {lease.state === 'grace' && <><h3>Connection lost</h3><p>Your turn is held for <Countdown to={lease.graceUntil} />. Reconnect to keep playing.</p></>}
        {lease.state !== 'starting' && <>
          {lease.state === 'active' && <h3>Ready when you are</h3>}
          <div className="preset-row" role="radiogroup" aria-label="Stream quality">
            {Object.values(PRESETS).map(p => <button key={p.id} role="radio" aria-checked={preset === p.id} className={`choice ${preset === p.id ? 'selected' : ''}`} onClick={() => setPreset(p.id)}>
              <span><strong>{p.label}{support?.recommended === p.id ? ' · recommended' : ''}</strong><small>{p.height}p · {p.fps} FPS · {(p.bitrateKbps / 1000).toFixed(0)} Mbps</small></span></button>)}
          </div>
          {settings && <p className="muted small"><Cpu size={12} /> This device: {settings.width}×{settings.height}, {settings.codec.toUpperCase()}{support?.device.chromebook ? ' · Chromebook detected' : ''}{!support?.webrtc ? ' · WebRTC unavailable, the stream will use the WebSocket fallback' : ''}</p>}
          <Button busy={opening} onClick={open}><ExternalLink size={14} /> {lease.state === 'grace' ? 'Reconnect' : 'Open stream'}</Button>
        </>}
      </div>
    </div>
    <div className="stream-controls">
      {h.host.steamEnabled && h.host.desktopEnabled && <div className="seg" role="radiogroup" aria-label="Mode">
        <button role="radio" aria-checked={lease.mode === 'steam'} className={lease.mode === 'steam' ? 'active' : ''} disabled={modeBusy || lease.state !== 'active'} onClick={() => switchMode('steam')}><Gamepad2 size={13} /> Steam</button>
        <button role="radio" aria-checked={lease.mode === 'desktop'} className={lease.mode === 'desktop' ? 'active' : ''} disabled={modeBusy || lease.state !== 'active'} onClick={() => switchMode('desktop')}><Monitor size={13} /> Whole PC</button>
      </div>}
      <Button kind="secondary" onClick={() => setConfirm(true)}><LogOut size={13} /> End session</Button>
    </div>
    {h.host.allowSpectators && <Watchers h={h} />}
    {lease.mode === 'steam' && lease.state === 'active' && <Library h={h} />}
    <div className="bottom-info"><div className="info-icon"><Info size={17} /></div><div><strong>Tips</strong><p>Use Eco on Chromebooks and weak Wi-Fi. Some games block remote play or virtual controllers because of anti-cheat; that's up to each game. Closing the stream tab keeps your turn while the PC still sees you connected.</p></div></div>
    {confirm && <Confirm title="End your session?" danger confirmLabel="End session" onClose={() => setConfirm(false)} onConfirm={async () => { await post(`/api/hosts/${h.host.id}/session/end`); await n.loadHosts(); n.toast('Session ended', 'good'); }}>The game is closed and the PC goes to the next person in line.</Confirm>}
  </>;
}

// The player sees who is watching and can turn watching off for their turn.
function Watchers({ h }) {
  const n = useNexus();
  const lease = h.me.lease;
  const [busy, setBusy] = useState(false);
  const watchers = h.activePlayer?.watchers ?? [];
  const set = async (allow) => {
    setBusy(true);
    try { await post(`/api/hosts/${h.host.id}/session/watchers`, { leaseId: lease.id, allow }); await n.loadHosts(); n.toast(allow ? 'People can watch your stream' : 'Watching is off. Anyone watching was disconnected.', 'good'); }
    catch (e) { n.toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return <div className="panel-card">
    <div className="panel-title"><div><h3><Eye size={15} /> Watching</h3><p>{lease.allowWatchers === false ? 'Nobody can watch this session.' : watchers.length ? `${watchers.length} watching` : 'Nobody is watching right now.'}</p></div></div>
    {watchers.length > 0 && <div className="watchers-row">{watchers.map(u => <span key={u.id} className="watcher-chip"><Avatar user={u} size={20} /> {u.displayName}</span>)}</div>}
    <Toggle label="Let people watch my stream" hint={h.host.spectateReady ? 'People with access to this PC can watch, view only. They can never control it.' : 'This PC is not set up for watching yet.'}
      checked={lease.allowWatchers !== false} disabled={busy} onChange={set} />
  </div>;
}

function Library({ h }) {
  const n = useNexus();
  const [data, setData] = useState(null);
  const [q, setQ] = useState('');
  const [launching, setLaunching] = useState(null);
  const load = () => get(`/api/hosts/${h.host.id}/games`).then(setData, e => n.toast(e.message, 'error'));
  useEffect(() => {
    load();
    const offs = [
      realtime.on('host.library', m => { if (m.hostId === h.host.id) load(); }),
      realtime.on('host.game', m => { if (m.hostId === h.host.id) setData(d => d && { ...d, currentGame: m.game }); }),
      realtime.on('steam.result', m => { if (m.hostId !== h.host.id) return; setLaunching(null); if (!m.ok) n.toast(m.error ?? 'The PC could not do that', 'error'); else if (m.command === 'steam.launch') n.toast(`Launching ${m.name}…`, 'good'); }),
    ];
    return () => offs.forEach(f => f());
  }, [h.host.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const games = useMemo(() => (data?.games ?? []).filter(g => g.name.toLowerCase().includes(q.toLowerCase())), [data, q]);
  const launch = async (g) => {
    setLaunching(g.appId);
    try { await post(`/api/hosts/${h.host.id}/games/${g.appId}/launch`, { leaseId: h.me.lease.id }); }
    catch (e) { setLaunching(null); n.toast(e.message, 'error'); }
    setTimeout(() => setLaunching(x => x === g.appId ? null : x), 15000);
  };
  const bigPicture = () => post(`/api/hosts/${h.host.id}/steam/bigpicture`, { leaseId: h.me.lease.id }).catch(e => n.toast(e.message, 'error'));

  return <div className="panel-card">
    <div className="panel-title"><div><h3>Library on {h.host.name}</h3><p>{data ? `${data.games.length} installed${data.syncedAt ? ` · synced ${new Date(data.syncedAt).toLocaleTimeString()}` : ''}` : 'Loading…'}</p></div>
      <Button kind="secondary" onClick={bigPicture}><LayoutGrid size={13} /> Big Picture</Button></div>
    {data?.currentGame && <div className="now-playing"><Gamepad2 size={14} /> Now running: <strong>{data.currentGame.name}</strong></div>}
    <div className="search-row"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search games" aria-label="Search games" /></div>
    {!data ? <Spinner /> : data.games.length === 0 ? <Empty icon={RefreshCw} title="No games found on this PC">The PC reports its installed Steam games automatically. If Steam was just set up, give it a minute.</Empty> :
      <div className="game-grid">{games.map(g => <button key={g.appId} className="game-card" onClick={() => launch(g)} disabled={!!launching} aria-label={`Play ${g.name}`}>
        {g.artwork ? <img src={g.artwork.portrait} alt="" loading="lazy" onError={e => { e.currentTarget.src = g.artwork.header; e.currentTarget.classList.add('wide'); }} /> : <span className="game-fallback"><Gamepad2 size={22} /></span>}
        <span className="game-name">{g.name}</span>
        <span className="game-play">{launching === g.appId ? <Spinner size={13} /> : <Play size={13} />}</span>
      </button>)}</div>}
  </div>;
}

// Carries out a Figure OS shortcut's request once this session is active: switches to the mode it needs,
// then starts the Steam game (only one that is in this PC's library, like the Library buttons).
function useFigureLaunch(h, switchMode) {
  const n = useNexus();
  const launch = usePendingLaunch();
  const busy = useRef(false);
  const lease = h.me.lease;
  useEffect(() => {
    if (!launch || busy.current || lease.state !== 'active') return;
    if (launch.hostId && launch.hostId !== h.host.id) return; // picked for another PC on the Games tab
    const need = launch.kind === 'desktop' ? 'desktop' : 'steam';
    if (need === 'desktop' && !h.host.desktopEnabled) { clearLaunch(); n.toast('This PC does not offer Whole PC mode.', 'error'); return; }
    if (need === 'steam' && !h.host.steamEnabled) { clearLaunch(); n.toast('This PC does not offer Steam mode.', 'error'); return; }
    if (lease.mode !== need) { busy.current = true; Promise.resolve(switchMode(need)).finally(() => { busy.current = false; }); return; }
    if (launch.kind === 'desktop') { clearLaunch(); n.toast('Whole PC mode is ready. Open the stream to use Windows.', 'good'); return; }
    busy.current = true;
    (async () => {
      try {
        const lib = await get(`/api/hosts/${h.host.id}/games`);
        const game = (lib?.games ?? []).find(g => String(g.appId) === String(launch.appId));
        if (!game) {
          n.toast(launch.kind === 'custom'
            ? `${launch.name} isn't set up on ${h.host.name}. On that PC, run: nexus-host-agent games add ${launch.id} "path\\to\\game.exe"`
            : `${launch.name} isn't installed on ${h.host.name}.`, 'error');
          return;
        }
        await post(`/api/hosts/${h.host.id}/games/${game.appId}/launch`, { leaseId: lease.id });
        n.toast(`Launching ${game.name}… open the stream to play.`, 'good');
      } catch (e) { n.toast(e.message, 'error'); }
      finally { clearLaunch(); busy.current = false; }
    })();
  }, [launch, lease.state, lease.mode, lease.id, h.host.id]); // eslint-disable-line react-hooks/exhaustive-deps
}
