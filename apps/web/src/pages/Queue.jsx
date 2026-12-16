import React, { useEffect, useState } from 'react';
import { ListOrdered, Monitor, Gamepad2, Clock3, Play, LogOut, Pause, PlayCircle, Wrench, UserX, Power, AlertTriangle, Send, Server, Eye } from 'lucide-react';
import { del, get, post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { pendingLaunch } from '../app/figure.js';
import { watchStream } from '../stream/watch.js';
import { Avatar, Button, Confirm, Countdown, Empty, Modal, Spinner, timeAgo } from '../components/ui.jsx';

export function hostStatusText(h) {
  return { available: 'AVAILABLE', offline: 'OFFLINE', paused: 'QUEUE PAUSED', maintenance: 'MAINTENANCE', offering: 'OFFERING TURN', switching: 'SWITCHING PLAYER', in_use: 'IN USE' }[h.status] ?? h.status?.toUpperCase();
}
const modeLabel = (m) => m === 'steam' ? 'Steam Gaming' : 'Whole PC';

export default function Queue({ hostId }) {
  const n = useNexus();
  useEffect(() => { n.loadHosts().catch(() => {}); }, [n.loadHosts]);
  const sel = hostId ?? n.hosts[0]?.host.id;
  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><ListOrdered size={13} /> FAIR HOST ACCESS</div><h1>Gaming <span>queue.</span></h1><p>Each PC has one active player. Everyone else waits in line, first come first served, and keeps chat and voice while they wait.</p></div>
    {n.hosts.length === 0 ? <div className="panel-card"><Empty icon={Server} title="No PCs shared with you">Ask a friend who owns a PC to give you access, or add yours in <a href="#/pcs">My PCs</a>.</Empty></div> :
      <div className="queue-layout">
        <aside className="panel-card host-list" aria-label="PCs">{n.hosts.map(h => <a key={h.host.id} href={`#/queue/${h.host.id}`} className={`group-item ${h.host.id === sel ? 'selected' : ''}`}>
          <span className="avatar group-avatar"><Monitor size={14} /></span><div><strong>{h.host.name}</strong><small>{h.host.isOwner ? '' : `${hostSource(h)} · `}{hostStatusText(h)}{h.waiting.length ? ` · ${h.waiting.length} waiting` : ''}</small></div>
          {h.me?.lease?.state === 'offered' && <span className="unread">!</span>}
        </a>)}</aside>
        {sel && <HostQueue key={sel} hostId={sel} />}
      </div>}
  </section>;
}

export function HostQueue({ hostId }) {
  const n = useNexus();
  const summary = n.hosts.find(h => h.host.id === hostId);
  const [s, setS] = useState(summary ?? null);
  const [mode, setMode] = useState(() => {
    // A Figure OS shortcut picks the mode it needs, when this PC offers it.
    const want = pendingLaunch()?.kind === 'desktop' ? 'desktop' : pendingLaunch()?.kind === 'steam' ? 'steam' : null;
    if (want === 'desktop' && summary?.host.desktopEnabled !== false) return 'desktop';
    if (want === 'steam' && summary?.host.steamEnabled !== false) return 'steam';
    return summary?.host.steamEnabled === false ? 'desktop' : 'steam';
  });
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState(null);
  const [invite, setInvite] = useState(false);

  const load = () => get(`/api/hosts/${hostId}`).then(setS, e => { if (e.status === 404) setS(null); });
  useEffect(() => { load(); const off = realtime.subscribe('host.subscribe', { hostId }); const off2 = realtime.on('queue.changed', (m) => { if (m.hostId === hostId) load(); }); const off3 = realtime.on('host.status', (m) => { if (m.hostId === hostId) load(); });
    return () => { off(); off2(); off3(); realtime.send('host.unsubscribe', { hostId }).catch(() => {}); };
  }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (summary) setS(x => x && x.host.id === summary.host.id ? { ...x, ...summary } : x); }, [summary]);

  if (!s) return <div className="panel-card"><Spinner /></div>;
  const me = s.me ?? {};
  const lease = me.lease;
  const isOwner = s.host.isOwner;
  const act = async (label, fn, okMsg) => {
    setBusy(label);
    try { const r = await fn(); if (r?.host) setS(r); else await load(); n.loadHosts(); if (okMsg) n.toast(okMsg, 'good'); return r; }
    catch (e) { n.toast(e.code === 'cooldown' ? e.message : e.message, 'error'); }
    finally { setBusy(''); }
  };
  const base = `/api/hosts/${hostId}`;
  const canQueue = me.access?.canInput && !lease && !me.position;
  const cooldown = me.cooldownUntil && new Date(me.cooldownUntil) > new Date();

  return <div className="host-queue">
    <div className="queue-status-card">
      <div className="queue-status-top">
        <div><span className="connection-label">{s.host.name.toUpperCase()}</span><h2 className="queue-headline">{headline(s)}</h2></div>
        <span className={`status-pill ${s.status === 'available' ? 'online' : s.status === 'offline' ? '' : 'connecting'}`}><span className="status-dot" />{hostStatusText(s)}</span>
      </div>
      {s.host.needsAttention && <p className="form-error small"><AlertTriangle size={13} /> {s.host.needsAttention}</p>}

      {lease?.state === 'offered' && <div className="offer-box" role="alert">
        <Gamepad2 size={22} /><div className="grow"><strong>It's your turn!</strong><span>{modeLabel(lease.mode)} · accept within <Countdown to={lease.offerExpiresAt} onDone={load} /></span></div>
        <Button busy={busy === 'accept'} onClick={() => act('accept', () => post(`${base}/queue/offer/accept`), 'Starting your session…')}><Play size={14} /> Accept</Button>
        <Button kind="secondary" busy={busy === 'decline'} onClick={() => act('decline', () => post(`${base}/queue/offer/decline`))}>Decline</Button>
      </div>}
      {lease && ['starting', 'active', 'grace'].includes(lease.state) && <div className="offer-box live">
        <Monitor size={22} /><div className="grow"><strong>{lease.state === 'starting' ? 'Getting the PC ready…' : lease.state === 'grace' ? 'Connection lost' : "You're the active player"}</strong>
          <span>{lease.state === 'grace' ? <>Your spot is held for <Countdown to={lease.graceUntil} /></> : modeLabel(lease.mode)}</span></div>
        <a className={`primary-btn ${lease.state === 'starting' ? 'disabled' : ''}`} href={`#/stream/${hostId}`}><Play size={14} /> Open stream</a>
        <Button kind="secondary" onClick={() => setConfirm('end')}><LogOut size={14} /> End session</Button>
      </div>}

      {me.position && <div className="queue-me">
        <div className="queue-number">#{me.position}</div>
        <div className="grow"><strong>You're in line</strong><span className="muted">{me.position === 1 ? "You're next" : `${me.position - 1} ahead of you`}{me.estimatedWaitMinutes != null ? ` · about ${me.estimatedWaitMinutes} min` : ''}</span></div>
        <Button kind="secondary" busy={busy === 'leave'} onClick={() => act('leave', () => del(`${base}/queue/me`), 'Left the queue')}>Leave queue</Button>
      </div>}

      {canQueue && <div className="join-box">
        <div className="choice-grid">
          {s.host.steamEnabled && <button className={`choice ${mode === 'steam' ? 'selected' : ''}`} onClick={() => setMode('steam')} aria-pressed={mode === 'steam'}><Gamepad2 size={16} /><span><strong>Steam Gaming</strong><small>Big Picture and your Steam library</small></span></button>}
          {s.host.desktopEnabled && <button className={`choice ${mode === 'desktop' ? 'selected' : ''}`} onClick={() => setMode('desktop')} aria-pressed={mode === 'desktop'}><Monitor size={16} /><span><strong>Whole PC</strong><small>The full Windows desktop</small></span></button>}
        </div>
        <Button busy={busy === 'join'} disabled={s.status === 'offline' || s.status === 'maintenance' || cooldown} onClick={() => act('join', () => post(`${base}/queue`, { mode }), s.status === 'available' ? null : 'You joined the queue')}>
          <ListOrdered size={14} /> {s.status === 'available' ? 'Play now' : 'Join queue'}
        </Button>
        {cooldown && <p className="muted small">You can rejoin in <Countdown to={me.cooldownUntil} onDone={load} /> (prevents queue hopping).</p>}
        {s.status === 'offline' && <p className="muted small">The PC is offline. You can queue when its agent is running.</p>}
      </div>}
      {!me.access?.canInput && !isOwner && <p className="muted small">You have view-only access to this PC and can't take a turn.</p>}
    </div>

    <div className="panel-card">
      <div className="panel-title"><div><h3>Now playing</h3></div></div>
      {s.activePlayer ? <div className="person-row"><Avatar user={s.activePlayer.user} /><div className="grow"><strong>{s.activePlayer.user?.displayName ?? 'Someone'}</strong><small>{modeLabel(s.activePlayer.mode)} · {s.activePlayer.state === 'grace' ? 'reconnecting' : s.activePlayer.startedAt ? `since ${timeAgo(s.activePlayer.startedAt)}` : s.activePlayer.state}</small></div>
        {s.activePlayer.canWatch && <Button busy={busy === 'watch'} onClick={async () => { setBusy('watch'); await watchStream(hostId, n.toast); setBusy(null); }}><Eye size={13} /> Watch</Button>}
        {isOwner && <Button kind="secondary" onClick={() => setConfirm('endActive')}><Power size={13} /> End</Button>}</div> :
        s.offer ? <div className="person-row"><Avatar user={s.offer.user} /><div className="grow"><strong>{s.offer.user?.displayName}</strong><small>Deciding · <Countdown to={s.offer.expiresAt} /></small></div></div> :
          <p className="muted small">Nobody is playing.</p>}
      {s.activePlayer && <WatchInfo s={s} />}
      <div className="panel-title mt"><div><h3>Waiting</h3><p>{s.waiting.length} in line</p></div>
        <Button kind="secondary" onClick={() => setInvite(true)}><Send size={13} /> Invite</Button></div>
      {s.waiting.length === 0 ? <p className="muted small">No one is waiting.</p> : <div className="queue-list">{s.waiting.map(w => <div key={w.user?.id ?? w.position} className={`queue-entry ${w.user?.id === n.me.id ? 'you-entry' : ''}`}>
        <span className="queue-number">{w.position}</span><Avatar user={w.user} size={26} /><div className="grow"><strong>{w.user?.displayName}{w.user?.id === n.me.id ? ' (you)' : ''}</strong><small>{modeLabel(w.mode)} · joined {timeAgo(w.joinedAt)}</small></div>
        {isOwner && w.user && <button className="icon-btn" aria-label={`Remove ${w.user.displayName} from queue`} onClick={() => setConfirm({ remove: w.user })}><UserX size={14} /></button>}
      </div>)}</div>}
    </div>

    {isOwner && <div className="panel-card">
      <div className="panel-title"><div><h3>Owner controls</h3><p>Only you can see these.</p></div><a className="text-btn" href={`#/pcs/${hostId}`}>Manage PC</a></div>
      <div className="row-actions wrap">
        {s.host.paused ? <Button kind="secondary" onClick={() => act('resume', () => post(`${base}/queue/resume`), 'Queue resumed')}><PlayCircle size={13} /> Resume queue</Button> :
          <Button kind="secondary" onClick={() => act('pause', () => post(`${base}/queue/pause`), 'Queue paused')}><Pause size={13} /> Pause queue</Button>}
        <Button kind="secondary" onClick={() => act('maint', () => post(`${base}/maintenance`, { on: !s.host.maintenance }), s.host.maintenance ? 'Maintenance off' : 'Maintenance on')}><Wrench size={13} /> {s.host.maintenance ? 'End maintenance' : 'Maintenance mode'}</Button>
        {s.status === 'switching' && <Button kind="secondary" onClick={() => setConfirm('force')}><AlertTriangle size={13} /> Force release</Button>}
      </div>
    </div>}

    {confirm === 'end' && <Confirm title="End your session?" danger confirmLabel="End session" onClose={() => setConfirm(null)} onConfirm={() => act('end', () => post(`${base}/session/end`), 'Session ended')}>The game is closed and the PC goes to the next person in line.</Confirm>}
    {confirm === 'endActive' && <Confirm title={`End ${s.activePlayer?.user?.displayName}'s session?`} danger confirmLabel="End session" onClose={() => setConfirm(null)} onConfirm={() => act('endActive', () => post(`${base}/session/end`), 'Session ended')}>Their stream stops right away and the next person is offered the PC.</Confirm>}
    {confirm === 'force' && <Confirm title="Force release the PC?" danger confirmLabel="Force release" onClose={() => setConfirm(null)} onConfirm={() => act('force', () => post(`${base}/session/force-release`), 'Released')}>Use this only if the PC is stuck. NEXUS has not received confirmation that the last session closed. Make sure nobody is still connected.</Confirm>}
    {confirm?.remove && <Confirm title={`Remove ${confirm.remove.displayName} from the queue?`} confirmLabel="Remove" onClose={() => setConfirm(null)} onConfirm={() => act('remove', () => del(`${base}/queue/${confirm.remove.id}`), 'Removed')}>They can join again later.</Confirm>}
    {invite && <HostInviteModal host={s.host} onClose={() => setInvite(false)} />}
  </div>;
}

// Who's watching, or why you can't watch (only when the owner allows watching).
function WatchInfo({ s }) {
  const a = s.activePlayer;
  const watchers = a.watchers ?? [];
  if (!s.host.allowSpectators) return null;
  const mine = !!s.me.lease;
  const why = a.canWatch || mine ? null : !s.host.spectateReady ? 'Watching is not set up on this PC yet.'
    : a.allowWatchers === false ? 'The player turned watching off.' : a.state !== 'active' ? 'You can watch once the stream is running.'
      : !s.me.access?.canView ? "You don't have permission to view this PC." : null;
  return <div className="watchers-row">
    <Eye size={13} />
    {watchers.length ? <><span className="watcher-avatars">{watchers.slice(0, 5).map(u => <Avatar key={u.id} user={u} size={20} />)}</span>
      <small>{watchers.length === 1 ? `${watchers[0].displayName} is watching` : `${watchers.length} watching`}</small></> : <small className="muted">Nobody is watching</small>}
    {why && <small className="muted"> · {why}</small>}
  </div>;
}

function headline(s) {
  if (s.status === 'available') return 'Free to play right now';
  if (s.status === 'offline') return 'PC is offline';
  if (s.status === 'maintenance') return 'Under maintenance';
  if (s.status === 'paused') return 'Queue is paused by the owner';
  if (s.status === 'switching') return 'Switching to the next player…';
  if (s.status === 'offering') return 'Offering the next turn';
  return `${s.activePlayer?.user?.displayName ?? 'Someone'} is playing`;
}

function HostInviteModal({ host, onClose }) {
  const n = useNexus();
  const [sent, setSent] = useState(new Set());
  const [kind, setKind] = useState(host.isOwner ? 'session' : 'queue');
  const invite = async (f) => {
    try { await post(`/api/hosts/${host.id}/invites`, { userId: f.id, kind }); setSent(s => new Set(s).add(f.id)); }
    catch (e) { n.toast(e.code === 'no_host_access' ? `${f.displayName} needs access from the owner first.` : e.message, 'error'); }
  };
  return <Modal title={`Invite to ${host.name}`} onClose={onClose}>
    {host.isOwner && <div className="choice-grid">
      <button className={`choice ${kind === 'session' ? 'selected' : ''}`} onClick={() => setKind('session')}><span><strong>Invite to play</strong><small>Gives them access and puts them in the queue</small></span></button>
      <button className={`choice ${kind === 'queue' ? 'selected' : ''}`} onClick={() => setKind('queue')}><span><strong>Nudge to queue</strong><small>Only for friends who already have access</small></span></button>
    </div>}
    {!host.isOwner && <p className="muted small">You can nudge friends who already have access to this PC. Only the owner can give access.</p>}
    {n.friends.friends.length === 0 ? <Empty title="No friends yet" /> : n.friends.friends.map(f => <div className="person-row" key={f.id}><Avatar user={f} presence={f.presence} /><div className="grow"><strong>{f.displayName}</strong></div>
      {sent.has(f.id) ? <span className="chip">Invited</span> : <Button kind="secondary" onClick={() => invite(f)}>Invite</Button>}</div>)}
  </Modal>;
}

/** Where a PC in your list comes from: yours, shared with you, a friend's open PC, or a public PC. */
export function hostSource(h) {
  if (h.host.isOwner) return 'Your PC';
  const who = h.host.owner?.displayName;
  if (h.me?.access?.via === 'public') return who ? `Public · ${who}` : 'Public PC';
  if (h.me?.access?.via === 'friends') return who ? `${who}'s PC · all friends` : 'Open to friends';
  return who ? `Shared by ${who}` : 'Shared with you';
}
