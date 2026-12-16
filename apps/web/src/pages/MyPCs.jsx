import React, { useEffect, useState } from 'react';
import { Server, Plus, KeyRound, Monitor, Trash2, ShieldCheck, Copy, UserPlus, Lock, Users, Globe, History, Settings2, Unplug, Cpu, LayoutGrid, RefreshCw, ArrowUp, ArrowDown, X, Check, Download } from 'lucide-react';
import { del, get, patch, post, put } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus, THEMES } from '../app/store.jsx';
import { downloadFriendInstaller } from '../app/friendInstaller.js';
import { Avatar, Button, Confirm, Countdown, Empty, Field, Modal, Spinner, Toggle, timeAgo } from '../components/ui.jsx';

export default function MyPCs({ hostId }) {
  const n = useNexus();
  const owned = n.hosts.filter(h => h.host.isOwner);
  const [create, setCreate] = useState(false);
  const sel = hostId ?? owned[0]?.host.id;
  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Server size={13} /> YOUR HARDWARE</div><h1>My <span>PCs.</span></h1><p>Pair your Windows gaming PC, choose who may play on it, and control the queue. Each PC can be Private, Friends Only or Public.</p></div>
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
      <div className="tabs mt" role="tablist">{[['setup', 'Setup'], ['access', 'Access'], ['launcher', 'Launcher'], ['settings', 'Settings'], ['history', 'History']].map(([id, l]) =>
        <button key={id} role="tab" aria-selected={tab === id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>{l}</button>)}</div>
    </div>
    {tab === 'setup' && <Setup s={s} />}
    {tab === 'access' && <Access hostId={hostId} s={s} onSaved={setS} />}
    {tab === 'launcher' && <LauncherTab hostId={hostId} online={s.host.online} />}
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
        <li>On the gaming PC, download the one-click installer below and double-click it. It sets up Apollo, a free Tailscale address for the stream, and the agent. You sign in to Tailscale once with any free account.</li>
        <li>When it asks for a pairing code, create one below. It works once and expires in 10 minutes.</li>
        <li>Paste the code into the installer. That's it.</li>
      </ol>
      <div className="center"><Button kind="secondary" onClick={() => { try { downloadFriendInstaller(code?.serverUrl ?? window.location.origin); } catch (e) { n.toast(e.message, 'error'); } }}><Download size={14} /> Download the one-click installer (Windows)</Button></div>
      <p className="muted small">If Windows says it protected your PC, click More info, then Run anyway.</p>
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

export const ACCESS_LEVELS = [
  { id: 'private', label: 'Private', icon: Lock, hint: 'Only the friends you pick below can use this PC.' },
  { id: 'friends', label: 'Friends Only', icon: Users, hint: 'All your friends can use this PC.' },
  { id: 'public', label: 'Public', icon: Globe, hint: 'Anyone on NEXUS can use this PC.' },
];

function AccessLevel({ s, onSaved }) {
  const n = useNexus();
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const level = s.host.accessLevel ?? 'private';
  const set = async (id) => {
    if (id === level || busy) return;
    setBusy(id);
    try { onSaved(await patch(`/api/hosts/${s.host.id}`, { accessLevel: id })); n.loadHosts(); n.toast(`${s.host.name} is now ${ACCESS_LEVELS.find(l => l.id === id).label}`, 'good'); }
    catch (x) { n.toast(x.message, 'error'); } finally { setBusy(null); }
  };
  return <div className="panel-card">
    <div className="panel-title"><div><h3>Who can use this PC</h3><p>{ACCESS_LEVELS.find(l => l.id === level).hint}</p></div><ShieldCheck size={18} /></div>
    <div className="access-levels" role="radiogroup" aria-label="Who can use this PC">
      {ACCESS_LEVELS.map(l => <button key={l.id} type="button" role="radio" aria-checked={level === l.id} className={`access-level ${level === l.id ? 'active' : ''}`}
        disabled={!!busy} onClick={() => l.id === 'public' && level !== 'public' ? setConfirm(true) : set(l.id)}>
        <l.icon size={16} /><strong>{l.label}{l.id === 'private' && <em> (default)</em>}</strong><small>{l.hint}</small></button>)}
    </div>
    {level !== 'private' && <p className="muted small">People who get in through {level === 'public' ? 'Public' : 'Friends Only'} can play with keyboard, mouse and controllers, but can't create, edit or delete files. To give a friend more (or less), add them below: their own settings win. Blocked people never get in.</p>}
    {confirm && <Confirm title={`Make ${s.host.name} public?`} confirmLabel="Make public" onClose={() => setConfirm(false)} onConfirm={async () => { setConfirm(false); await set('public'); }}>Anyone with a NEXUS account will see this PC and can queue to play on it. They can't change your files. You can switch back at any time, and anyone who loses access is removed from the queue straight away.</Confirm>}
  </div>;
}

function Access({ hostId, s, onSaved }) {
  const n = useNexus();
  const [grants, setGrants] = useState(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const load = () => get(`/api/hosts/${hostId}/access`).then(r => setGrants(r.grants));
  useEffect(() => { load(); }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = (grants ?? []).filter(g => !g.expired);
  const level = s?.host.accessLevel ?? 'private';
  return <>{s && <AccessLevel s={s} onSaved={onSaved} />}<div className="panel-card">
    <div className="panel-title"><div><h3>{level === 'private' ? 'Selected friends' : 'Friends with their own settings'}</h3><p>{level === 'private' ? 'Only people listed here can queue for this PC. Being your friend is not enough.' : 'These friends use the settings you give them here instead of the default ones.'}</p></div><Button kind="secondary" onClick={() => setAdding(true)}><UserPlus size={13} /> Give access</Button></div>
    {!grants ? <Spinner /> : live.length === 0 ? <Empty icon={ShieldCheck} title="Nobody else has access" /> :
      live.map(g => <div className="person-row" key={g.user.id}><Avatar user={g.user} /><div className="grow"><strong>{g.user.displayName}</strong>
        <small>{[g.canInput ? 'Keyboard & mouse' : 'View only', g.canController ? 'Controller' : null, g.canChangeFiles === false ? 'View & run files only' : null].filter(Boolean).join(' · ')}{g.expiresAt ? ` · until ${new Date(g.expiresAt).toLocaleString()}` : ''}</small></div>
        <Button kind="secondary" onClick={() => setEditing(g)}>Edit</Button>
        <Button kind="secondary" onClick={() => setConfirm(g)}>Revoke</Button></div>)}
    {editing && <GrantModal hostId={hostId} existing={new Set()} edit={editing} onClose={() => { setEditing(null); load(); }} />}
    {adding && <GrantModal hostId={hostId} existing={new Set(live.map(g => g.user.id))} onClose={() => { setAdding(false); load(); }} />}
    {confirm && <Confirm title={`Revoke ${confirm.user.displayName}'s access?`} danger confirmLabel="Revoke" onClose={() => setConfirm(null)} onConfirm={async () => { await del(`/api/hosts/${hostId}/access/${confirm.user.id}`); await load(); n.toast('Access revoked', 'good'); }}>If they're playing, their session ends right away. They're also removed from the queue.</Confirm>}
  </div></>;
}

function GrantModal({ hostId, existing, edit, onClose }) {
  const n = useNexus();
  const [user, setUser] = useState(edit?.user ?? null);
  const [perm, setPerm] = useState(edit ? { canInput: edit.canInput, canController: edit.canController, canChangeFiles: edit.canChangeFiles !== false } : { canInput: true, canController: true, canChangeFiles: true });
  const [expires, setExpires] = useState(edit?.expiresAt ? new Date(new Date(edit.expiresAt).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
  const [busy, setBusy] = useState(false);
  const friends = n.friends.friends.filter(f => !existing.has(f.id));
  const save = async () => {
    setBusy(true);
    try { await post(`/api/hosts/${hostId}/access`, { userId: user.id, canView: true, ...perm, expiresAt: expires ? new Date(expires).toISOString() : null }); n.toast(edit ? `Updated ${user.displayName}'s access` : `${user.displayName} can now queue for this PC`, 'good'); onClose(); }
    catch (e) { n.toast(e.message, 'error'); setBusy(false); }
  };
  return <Modal title={edit ? 'Change access' : 'Give access'} onClose={onClose}>
    {!user ? (friends.length === 0 ? <Empty title="No friends to add">You can only give access to friends.</Empty> :
      friends.map(f => <button className="person-row person-pick" key={f.id} onClick={() => setUser(f)}><Avatar user={f} /><div className="grow"><strong>{f.displayName}</strong><small>@{f.username}</small></div></button>)) : <>
      <div className="person-row"><Avatar user={user} /><div className="grow"><strong>{user.displayName}</strong></div>{!edit && <button className="text-btn" onClick={() => setUser(null)}>Change</button>}</div>
      <Toggle label="Keyboard and mouse" hint="Off means view-only: they can't take a turn, but can watch when you allow watching" checked={perm.canInput} onChange={v => setPerm(p => ({ ...p, canInput: v }))} />
      <Toggle label="Controllers" checked={perm.canController} onChange={v => setPerm(p => ({ ...p, canController: v }))} />
      <Toggle label="Create, edit and delete files" hint="Off means they can open and run files but can't change them. Your Desktop, Documents, Downloads, Pictures, Music and Videos are locked during their turn. Game saves in Documents\My Games still work. If you set up the NEXUS Guest account, they play on that instead of your account." checked={perm.canChangeFiles} onChange={v => setPerm(p => ({ ...p, canChangeFiles: v }))} />
      <Field label="Access ends (optional)"><input type="datetime-local" value={expires} onChange={e => setExpires(e.target.value)} min={new Date(Date.now() + 60000).toISOString().slice(0, 16)} /></Field>
      <div className="modal-actions"><Button kind="secondary" onClick={onClose}>Cancel</Button><Button busy={busy} onClick={save}>{edit ? 'Save' : 'Give access'}</Button></div>
    </>}
  </Modal>;
}

const MAX_SHORTCUTS = 24;

function LauncherTab({ hostId, online }) {
  const n = useNexus();
  const [d, setD] = useState(null);
  const [f, setF] = useState(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const load = () => get(`/api/hosts/${hostId}/launcher`).then(r => { setD(r); setF(cur => cur ?? { enabled: r.enabled, theme: r.theme, shortcuts: r.shortcuts }); }, e => n.toast(e.message, 'error'));
  useEffect(() => { load(); return realtime.on('host.apps', m => { if (m.hostId === hostId) { setRefreshing(false); load(); } }); }, [hostId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d || !f) return <div className="panel-card"><Spinner /></div>;
  const names = new Map(d.apps.map(a => [a.key, a]));
  const chosen = f.shortcuts.filter(k => names.has(k));
  const picked = new Set(chosen);
  const needle = q.trim().toLowerCase();
  const list = d.apps.filter(a => !needle || a.name.toLowerCase().includes(needle) || (a.folder ?? '').toLowerCase().includes(needle));
  const set = (shortcuts) => setF({ ...f, shortcuts });
  const toggle = (k) => {
    if (picked.has(k)) return set(chosen.filter(x => x !== k));
    if (chosen.length >= MAX_SHORTCUTS) { n.toast(`Up to ${MAX_SHORTCUTS} shortcuts.`, 'error'); return; }
    set([...chosen, k]);
  };
  const move = (i, by) => { const a = [...chosen]; const j = i + by; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; set(a); };
  const refresh = async () => {
    try { const r = await post(`/api/hosts/${hostId}/launcher/refresh`); if (r.ok) { setRefreshing(true); setTimeout(() => setRefreshing(false), 15000); } else n.toast('The PC is offline.', 'error'); }
    catch (e) { n.toast(e.message, 'error'); }
  };
  const save = async () => {
    setBusy(true);
    try { const r = await put(`/api/hosts/${hostId}/launcher`, { ...f, shortcuts: chosen }); setF(r); n.toast(online ? 'Saved. The PC has the new launcher.' : 'Saved. The PC gets it when it comes online.', 'good'); }
    catch (e) { n.toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return <>
    <div className="panel-card">
      <div className="panel-title"><div><h3>Whole PC launcher</h3><p>When someone starts a Whole PC session, a window with these shortcuts opens on the PC. It closes when the session ends.</p></div><LayoutGrid size={18} /></div>
      <Toggle label="Open the launcher in Whole PC sessions" checked={f.enabled} onChange={v => setF({ ...f, enabled: v })} />
      {f.enabled && f.shortcuts.length === 0 && <p className="form-error" role="status">The launcher won't open until you pick at least one shortcut below and save.</p>}
      <div className="theme-cards" role="radiogroup" aria-label="Launcher theme">{THEMES.map(t =>
        <button key={t.id} type="button" role="radio" aria-checked={f.theme === t.id} className={`theme-card ${f.theme === t.id ? 'chosen' : ''}`} onClick={() => setF({ ...f, theme: t.id })}>
          <div className={`theme-preview ${t.id}`}><i /><i /><i /></div><strong>{t.label}</strong><small>{t.note}</small>
          {f.theme === t.id && <span className="theme-check"><Check size={12} /></span>}</button>)}</div>
    </div>
    <div className="panel-card">
      <div className="panel-title"><div><h3>Shortcuts in the launcher</h3><p>{chosen.length} of {MAX_SHORTCUTS}. They appear in this order.</p></div></div>
      {chosen.length === 0 ? <p className="muted small">None yet. Pick apps from the list below.</p> :
        <div className="launcher-picked">{chosen.map((k, i) => <div className="launcher-chip" key={k}>
          <span className="launcher-icon">{names.get(k).name.trim()[0]?.toUpperCase() ?? '?'}</span><strong>{names.get(k).name}</strong>
          <button className="icon-btn" aria-label={`Move ${names.get(k).name} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={13} /></button>
          <button className="icon-btn" aria-label={`Move ${names.get(k).name} down`} disabled={i === chosen.length - 1} onClick={() => move(i, 1)}><ArrowDown size={13} /></button>
          <button className="icon-btn" aria-label={`Remove ${names.get(k).name}`} onClick={() => toggle(k)}><X size={13} /></button></div>)}</div>}
      <div className="modal-actions"><Button busy={busy} onClick={save}>Save launcher</Button></div>
    </div>
    <div className="panel-card">
      <div className="panel-title"><div><h3>Apps on this PC</h3><p>Found in the PC's Start Menu and on its desktop{d.syncedAt ? `, checked ${timeAgo(d.syncedAt)}` : ''}.</p></div>
        <Button kind="secondary" busy={refreshing} onClick={refresh}><RefreshCw size={13} /> Refresh</Button></div>
      {d.apps.length === 0 ? <Empty icon={LayoutGrid} title="No apps found yet">{online ? 'Click Refresh to look again.' : 'The list appears once the PC is online.'}</Empty> : <>
        <div className="search-row"><input value={q} onChange={e => setQ(e.target.value)} placeholder="Search apps" aria-label="Search apps" /></div>
        <div className="launcher-apps">{list.map(a => <label className="launcher-app" key={a.key}>
          <input type="checkbox" checked={picked.has(a.key)} onChange={() => toggle(a.key)} />
          <span className="launcher-icon">{a.name.trim()[0]?.toUpperCase() ?? '?'}</span>
          <span className="grow"><strong>{a.name}</strong>{a.folder && <small>{a.folder}</small>}</span></label>)}</div>
      </>}
    </div>
  </>;
}

function HostSettings({ s, onSaved }) {
  const n = useNexus();
  const [f, setF] = useState({ name: s.host.name, steamEnabled: s.host.steamEnabled, desktopEnabled: s.host.desktopEnabled, offerTimeoutSec: s.host.offerTimeoutSec, graceSec: s.host.graceSec, allowSpectators: !!s.host.allowSpectators });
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
    <Toggle label="Let people watch" hint={s.host.spectateReady
      ? 'People with access can watch whoever is playing, view only. Each player can still turn it off for their own turn.'
      : 'This PC needs a one-time setup first (Apollo only): on the PC, run "nexus-host-agent spectate setup" as administrator.'}
      checked={f.allowSpectators} onChange={v => setF({ ...f, allowSpectators: v })} />
    <p className="muted small">One player at a time is always enforced. Spectators can only watch: Apollo ignores their keyboard, mouse and controllers.</p>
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
