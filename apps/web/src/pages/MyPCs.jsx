import React, { useEffect, useState } from 'react';
import { Server, Plus, KeyRound, Monitor, Trash2, ShieldCheck, Copy, UserPlus, History, Settings2, Unplug, Cpu } from 'lucide-react';
import { del, get, patch, post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { Avatar, Button, Confirm, Countdown, Empty, Field, Modal, Spinner, Toggle, timeAgo } from '../components/ui.jsx';

export default function MyPCs({ hostId }) {
  const n = useNexus();
  const owned = n.hosts.filter(h => h.host.isOwner);
  const [create, setCreate] = useState(false);
  const sel = hostId ?? owned[0]?.host.id;
  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Server size={13} /> YOUR HARDWARE</div><h1>My <span>PCs.</span></h1><p>Pair your Windows gaming PC, choose who may play on it, and control the queue. Friends never get access unless you grant it here.</p></div>
    <div className="queue-layout">
      <aside className="panel-card host-list">
        <div className="panel-title"><h3>Your PCs</h3><button className="icon-btn" aria-label="Add a PC" onClick={() => setCreate(true)}><Plus size={15} /></button></div>
        {owned.length === 0 && <p className="muted small">No PCs yet.</p>}
        {owned.map(h => <a key={h.host.id} href={`#/pcs/${h.host.id}`} className={`group-item ${h.host.id === sel ? 'selected' : ''}`}>
          <span className="avatar group-avatar"><Monitor size={14} /></span><div><strong>{h.host.name}</strong><small>{h.host.online ? 'Agent online' : 'Agent offline'}</small></div></a>)}
      </aside>
      {sel ? <HostAdmin key={sel} hostId={sel} /> : <div className="panel-card"><Empty icon={Server} title="Add your gaming PC">Create a host, then install the NEXUS host agent on the PC and pair it with a one-time code.</Empty><div className="center"><Button onClick={() => setCreate(true)}><Plus size={14} /> Add a PC</Button></div></div>}
    </div>
    {create && <CreateHost onClose={() => setCreate(false)} />}
  </section>;
}

function CreateHost({ onClose }) {
  const n = useNexus();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try { const r = await post('/api/hosts', { name: name.trim() }); await n.loadHosts(); onClose(); location.hash = `#/pcs/${r.host.id}`; }
    catch (x) { n.toast(x.message, 'error'); setBusy(false); }
  };
  return <Modal title="Add a PC" onClose={onClose}><form onSubmit={submit}>
    <Field label="Name" hint="Shown to the friends you share it with"><input value={name} onChange={e => setName(e.target.value)} required maxLength={50} placeholder="Living room PC" /></Field>
    <div className="modal-actions"><Button kind="secondary" type="button" onClick={onClose}>Cancel</Button><Button busy={busy} type="submit">Create</Button></div>
  </form></Modal>;
}

function HostAdmin({ hostId }) {
  const n = useNexus();
  const [s, setS] = useState(null);
  const [tab, setTab] = useState('setup');
  const load = () => get(`/api/hosts/${hostId}`).then(setS, e => n.toast(e.message, 'error'));
  useEffect(() => { load(); const off = realtime.subscribe('host.subscribe', { hostId }); const o2 = realtime.on('host.status', m => { if (m.hostId === hostId) load(); }); const o3 = realtime.on('queue.changed', m => { if (m.hostId === hostId) load(); }); return () => { off(); o2(); o3(); }; }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <div className="panel-card"><Spinner /></div>;
  return <div>
    <div className="panel-card">
      <div className="pc-card-top"><div className="pc-ident"><div className="pc-icon"><Monitor size={21} /></div><div><strong>{s.host.name}</strong><span>{s.host.online ? 'Host agent connected' : 'Host agent offline'}</span></div></div>
        <span className={`status-pill ${s.host.online ? 'online' : ''}`}><span className="status-dot" />{s.host.online ? 'ONLINE' : 'OFFLINE'}</span></div>
      <div className="tabs mt" role="tablist">{[['setup', 'Setup'], ['access', 'Access'], ['settings', 'Settings'], ['history', 'History']].map(([id, l]) =>
        <button key={id} role="tab" aria-selected={tab === id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>{l}</button>)}</div>
    </div>
    {tab === 'setup' && <Setup s={s} />}
    {tab === 'access' && <Access hostId={hostId} />}
    {tab === 'settings' && <HostSettings s={s} onSaved={setS} />}
    {tab === 'history' && <HistoryTab hostId={hostId} />}
  </div>;
}

function Setup({ s }) {
  const n = useNexus();
  const [code, setCode] = useState(null);
  const [devices, setDevices] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const id = s.host.id;
  const loadDevices = () => get(`/api/hosts/${id}/devices`).then(r => setDevices(r.devices));
  useEffect(() => { loadDevices(); }, [id, s.host.online]); // eslint-disable-line react-hooks/exhaustive-deps
  const newCode = async () => { try { setCode({ ...(await post(`/api/hosts/${id}/pairing`)), at: Date.now() }); } catch (e) { n.toast(e.message, 'error'); } };
  const copy = (t) => navigator.clipboard?.writeText(t).then(() => n.toast('Copied', 'good'));
  const cmd = code ? `nexus-host-agent pair --server ${code.serverUrl} --code ${code.code}` : '';
  const active = devices?.find(d => !d.revoked);
  return <>
    <div className="panel-card">
      <div className="panel-title"><div><h3>Pair the host agent</h3><p>The agent runs on the Windows PC, connects out to NEXUS, and only does what the queue allows.</p></div><KeyRound size={18} /></div>
      <ol className="steps">
        <li>On the gaming PC, run the NEXUS installer (installs Sunshine, the browser streamer and the agent).</li>
        <li>Create a one-time pairing code below. It works once and expires in 10 minutes.</li>
        <li>Enter the code in the installer, or run the command in PowerShell.</li>
      </ol>
      {code ? <div className="pair-code">
        <div className="code-big" aria-label="Pairing code">{code.code}</div>
        <small className="muted">Expires in <Countdown to={new Date(code.at + code.expiresInSec * 1000)} onDone={() => setCode(null)} /></small>
        <div className="cmd"><code>{cmd}</code><button className="icon-btn" onClick={() => copy(cmd)} aria-label="Copy command"><Copy size={14} /></button></div>
        {active && <p className="muted small">Pairing a new PC replaces and disconnects {active.machineName ?? 'the current one'}.</p>}
      </div> : <Button onClick={newCode}><KeyRound size={14} /> Create pairing code</Button>}
    </div>
    <div className="panel-card">
      <div className="panel-title"><div><h3>Paired device</h3><p>Only its public key is stored on NEXUS.</p></div></div>
      {!devices ? <Spinner /> : !active ? <p className="muted small">No PC paired yet.</p> :
        <div className="person-row"><span className="avatar group-avatar"><Cpu size={14} /></span><div className="grow"><strong>{active.machineName ?? 'Windows PC'}</strong><small>Agent {active.agentVersion ?? '?'} · paired {timeAgo(active.pairedAt)} · {active.connected ? 'connected now' : active.lastSeenAt ? `last seen ${timeAgo(active.lastSeenAt)}` : 'never connected'}</small></div>
          <Button kind="secondary" onClick={() => setConfirm(active)}><Unplug size={13} /> Unpair</Button></div>}
    </div>
    {confirm && <Confirm title="Unpair this PC?" danger confirmLabel="Unpair" onClose={() => setConfirm(null)} onConfirm={async () => { await del(`/api/hosts/${id}/devices/${confirm.id}`); await loadDevices(); n.toast('Unpaired. The agent on that PC stopped.', 'good'); }}>The agent disconnects immediately and any running session stops. You can pair again with a new code.</Confirm>}
  </>;
}

function Access({ hostId }) {
  const n = useNexus();
  const [grants, setGrants] = useState(null);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const load = () => get(`/api/hosts/${hostId}/access`).then(r => setGrants(r.grants));
  useEffect(() => { load(); }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = (grants ?? []).filter(g => !g.expired);
  return <div className="panel-card">
    <div className="panel-title"><div><h3>Who can play</h3><p>Only people listed here can queue for this PC. Being your friend is not enough.</p></div><Button kind="secondary" onClick={() => setAdding(true)}><UserPlus size={13} /> Give access</Button></div>
    {!grants ? <Spinner /> : live.length === 0 ? <Empty icon={ShieldCheck} title="Nobody else has access" /> :
      live.map(g => <div className="person-row" key={g.user.id}><Avatar user={g.user} /><div className="grow"><strong>{g.user.displayName}</strong>
        <small>{[g.canInput ? 'Keyboard & mouse' : 'View only', g.canController ? 'Controller' : null].filter(Boolean).join(' · ')}{g.expiresAt ? ` · until ${new Date(g.expiresAt).toLocaleString()}` : ''}</small></div>
        <Button kind="secondary" onClick={() => setConfirm(g)}>Revoke</Button></div>)}
    {adding && <GrantModal hostId={hostId} existing={new Set(live.map(g => g.user.id))} onClose={() => { setAdding(false); load(); }} />}
    {confirm && <Confirm title={`Revoke ${confirm.user.displayName}'s access?`} danger confirmLabel="Revoke" onClose={() => setConfirm(null)} onConfirm={async () => { await del(`/api/hosts/${hostId}/access/${confirm.user.id}`); await load(); n.toast('Access revoked', 'good'); }}>If they're playing, their session ends right away. They're also removed from the queue.</Confirm>}
  </div>;
}

function GrantModal({ hostId, existing, onClose }) {
  const n = useNexus();
  const [user, setUser] = useState(null);
  const [perm, setPerm] = useState({ canInput: true, canController: true });
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const friends = n.friends.friends.filter(f => !existing.has(f.id));
  const save = async () => {
    setBusy(true);
    try { await post(`/api/hosts/${hostId}/access`, { userId: user.id, canView: true, ...perm, expiresAt: expires ? new Date(expires).toISOString() : null }); n.toast(`${user.displayName} can now queue for this PC`, 'good'); onClose(); }
    catch (e) { n.toast(e.message, 'error'); setBusy(false); }
  };
  return <Modal title="Give access" onClose={onClose}>
    {!user ? (friends.length === 0 ? <Empty title="No friends to add">You can only give access to friends.</Empty> :
      friends.map(f => <button className="person-row person-pick" key={f.id} onClick={() => setUser(f)}><Avatar user={f} /><div className="grow"><strong>{f.displayName}</strong><small>@{f.username}</small></div></button>)) : <>
      <div className="person-row"><Avatar user={user} /><div className="grow"><strong>{user.displayName}</strong></div><button className="text-btn" onClick={() => setUser(null)}>Change</button></div>
      <Toggle label="Keyboard and mouse" hint="Off means view-only, which can't take a turn (spectators are disabled)" checked={perm.canInput} onChange={v => setPerm(p => ({ ...p, canInput: v }))} />
      <Toggle label="Controllers" checked={perm.canController} onChange={v => setPerm(p => ({ ...p, canController: v }))} />
      <Field label="Access ends (optional)"><input type="datetime-local" value={expires} onChange={e => setExpires(e.target.value)} min={new Date(Date.now() + 60000).toISOString().slice(0, 16)} /></Field>
      <div className="modal-actions"><Button kind="secondary" onClick={onClose}>Cancel</Button><Button busy={busy} onClick={save}>Give access</Button></div>
    </>}
  </Modal>;
}

function HostSettings({ s, onSaved }) {
  const n = useNexus();
  const [f, setF] = useState({ name: s.host.name, steamEnabled: s.host.steamEnabled, desktopEnabled: s.host.desktopEnabled, offerTimeoutSec: s.host.offerTimeoutSec, graceSec: s.host.graceSec });
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    if (!f.steamEnabled && !f.desktopEnabled) { n.toast('Keep at least one mode enabled.', 'error'); return; }
    setBusy(true);
    try { onSaved(await patch(`/api/hosts/${s.host.id}`, { ...f, name: f.name.trim(), offerTimeoutSec: Number(f.offerTimeoutSec), graceSec: Number(f.graceSec) })); n.loadHosts(); n.toast('Saved', 'good'); }
    catch (x) { n.toast(x.message, 'error'); } finally { setBusy(false); }
  };
  return <form className="panel-card" onSubmit={save}>
    <div className="panel-title"><div><h3>PC settings</h3></div><Settings2 size={18} /></div>
    <Field label="Name"><input value={f.name} onChange={e => setF({ ...f, name: e.target.value })} required maxLength={50} /></Field>
    <Toggle label="Steam Gaming Mode" hint="Big Picture and the Steam library" checked={f.steamEnabled} onChange={v => setF({ ...f, steamEnabled: v })} />
    <Toggle label="Whole PC Mode" hint="The full Windows desktop" checked={f.desktopEnabled} onChange={v => setF({ ...f, desktopEnabled: v })} />
    <div className="field-row">
      <Field label="Time to accept a turn (seconds)"><input type="number" min={15} max={600} value={f.offerTimeoutSec} onChange={e => setF({ ...f, offerTimeoutSec: e.target.value })} /></Field>
      <Field label="Reconnect grace period (seconds)"><input type="number" min={10} max={900} value={f.graceSec} onChange={e => setF({ ...f, graceSec: e.target.value })} /></Field>
    </div>
    <p className="muted small">One player at a time is always enforced, and spectators are off.</p>
    <div className="modal-actions"><Button kind="secondary" type="button" onClick={() => setConfirm(true)}><Trash2 size={13} /> Delete PC</Button><Button busy={busy} type="submit">Save</Button></div>
    {confirm && <Confirm title={`Delete ${s.host.name}?`} danger confirmLabel="Delete" onClose={() => setConfirm(false)} onConfirm={async () => { await del(`/api/hosts/${s.host.id}`); await n.loadHosts(); location.hash = '#/pcs'; }}>The queue, access list and history are removed and the agent is unpaired. This cannot be undone.</Confirm>}
  </form>;
}

function HistoryTab({ hostId }) {
  const [rows, setRows] = useState(null);
  useEffect(() => { get(`/api/hosts/${hostId}/sessions`).then(r => setRows(r.sessions)); }, [hostId]);
  return <div className="panel-card">
    <div className="panel-title"><div><h3>Recent sessions</h3></div><History size={18} /></div>
    {!rows ? <Spinner /> : rows.length === 0 ? <p className="muted small">No sessions yet.</p> : rows.map(r => <div className="person-row" key={r.id}><Avatar user={r.user} size={26} />
      <div className="grow"><strong>{r.user?.displayName ?? 'Deleted user'}</strong><small>{r.mode === 'steam' ? 'Steam' : 'Whole PC'} · {r.startedAt ? new Date(r.startedAt).toLocaleString() : 'not started'}{r.endedAt && r.startedAt ? ` · ${Math.max(1, Math.round((new Date(r.endedAt) - new Date(r.startedAt)) / 60000))} min` : ''} · {r.state === 'ended' ? (r.endReason ?? 'ended').replace(/_/g, ' ') : r.state}</small></div></div>)}
  </div>;
}
