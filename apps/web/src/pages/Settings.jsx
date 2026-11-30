import React, { useEffect, useState } from 'react';
import { Settings2, User, Lock, Eye, Bell, Headphones, Gauge, Palette, MonitorSmartphone, AlertTriangle, Check, Upload, Trash2 } from 'lucide-react';
import { del, get, patch, post, forceSignedOut } from '../api/client.js';
import { useNexus, THEMES, notificationsPermission, requestNotifications } from '../app/store.jsx';
import { useVoice } from '../voice/VoiceContext.jsx';
import { PRESETS, detectStreamSupport } from '../stream/quality.js';
import { Avatar, Button, Confirm, Field, Spinner, Toggle, timeAgo } from '../components/ui.jsx';

const SECTIONS = [
  ['profile', 'Profile', User], ['account', 'Account & security', Lock], ['privacy', 'Privacy', Eye], ['notifications', 'Notifications', Bell],
  ['voice', 'Voice', Headphones], ['performance', 'Performance', Gauge], ['appearance', 'Appearance', Palette], ['sessions', 'Signed-in devices', MonitorSmartphone], ['danger', 'Delete account', AlertTriangle],
];

export default function Settings({ section = 'profile' }) {
  const cur = SECTIONS.some(s => s[0] === section) ? section : 'profile';
  const C = { profile: Profile, account: Account, privacy: Privacy, notifications: Notifications, voice: Voice, performance: Performance, appearance: Appearance, sessions: Sessions, danger: Danger }[cur];
  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Settings2 size={13} /> PREFERENCES</div><h1>Make NEXUS <span>yours.</span></h1><p>Account, privacy, voice, performance and appearance.</p></div>
    <div className="settings-layout">
      <nav className="panel-card settings-nav" aria-label="Settings sections">{SECTIONS.map(([id, label, Icon]) => <a key={id} href={`#/settings/${id}`} className={`group-item ${cur === id ? 'selected' : ''}`} aria-current={cur === id ? 'page' : undefined}><Icon size={15} /><span>{label}</span></a>)}</nav>
      <div className="settings-card"><C /></div>
    </div>
  </section>;
}

function Profile() {
  const n = useNexus();
  const [f, setF] = useState({ displayName: n.me.displayName, username: n.me.username, bio: n.me.bio ?? '' });
  const [busy, setBusy] = useState(false);
  const [up, setUp] = useState(false);
  const save = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await patch('/api/me', { displayName: f.displayName.trim(), username: f.username.trim(), bio: f.bio.trim() || null }); await n.loadMe(); n.toast('Profile saved', 'good'); }
    catch (x) { n.toast(x.code === 'username_taken' ? 'That username is taken.' : x.message, 'error'); } finally { setBusy(false); }
  };
  const upload = async (file) => {
    if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    setUp(true);
    try { await post('/api/me/avatar', fd); await n.loadMe(); } catch (e) { n.toast(e.message, 'error'); } finally { setUp(false); }
  };
  return <form onSubmit={save}>
    <div className="settings-title"><div><h3>Profile</h3><p>What friends see.</p></div></div>
    <div className="avatar-edit"><Avatar user={n.me} size={64} />
      <label className="secondary-btn">{up ? <Spinner size={13} /> : <Upload size={13} />} Upload photo<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={e => upload(e.target.files[0])} /></label>
      {n.me.avatarUrl && <Button kind="secondary" type="button" onClick={() => del('/api/me/avatar').then(() => n.loadMe())}><Trash2 size={13} /> Remove</Button>}
    </div>
    <Field label="Display name"><input value={f.displayName} onChange={e => setF({ ...f, displayName: e.target.value })} required maxLength={32} /></Field>
    <Field label="Username" hint="3–20 letters, numbers or _"><input value={f.username} onChange={e => setF({ ...f, username: e.target.value })} required pattern="[A-Za-z0-9_]{3,20}" /></Field>
    <Field label="Bio"><textarea value={f.bio} onChange={e => setF({ ...f, bio: e.target.value })} maxLength={300} rows={3} /></Field>
    <div className="modal-actions"><Button busy={busy} type="submit">Save profile</Button></div>
  </form>;
}

function Account() {
  const n = useNexus();
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '' });
  const [em, setEm] = useState({ email: '', password: '' });
  const [busy, setBusy] = useState('');
  const run = async (k, fn) => { setBusy(k); try { await fn(); } catch (e) { n.toast(e.status === 401 || e.code === 'invalid_password' ? 'Your current password is wrong.' : e.message, 'error'); } finally { setBusy(''); } };
  return <>
    <div className="settings-title"><div><h3>Account & security</h3><p>Signed in as {n.me.email}{n.me.emailVerified ? ' (verified)' : ' (not verified)'}</p></div></div>
    {!n.me.emailVerified && <Button kind="secondary" onClick={() => run('v', async () => { await post('/api/auth/resend-verification'); n.toast('Verification email sent', 'good'); })} busy={busy === 'v'}>Resend verification email</Button>}
    <form className="settings-block" onSubmit={e => { e.preventDefault(); run('pw', async () => { const r = await post('/api/auth/change-password', pw); setPw({ currentPassword: '', newPassword: '' }); n.toast(`Password changed${r.signedOutSessions ? `. ${r.signedOutSessions} other device(s) signed out` : ''}`, 'good'); }); }}>
      <h4>Change password</h4>
      <Field label="Current password"><input type="password" value={pw.currentPassword} onChange={e => setPw({ ...pw, currentPassword: e.target.value })} autoComplete="current-password" required /></Field>
      <Field label="New password" hint="At least 10 characters. Other devices are signed out."><input type="password" value={pw.newPassword} onChange={e => setPw({ ...pw, newPassword: e.target.value })} autoComplete="new-password" minLength={10} required /></Field>
      <Button busy={busy === 'pw'} type="submit">Change password</Button>
    </form>
    <form className="settings-block" onSubmit={e => { e.preventDefault(); run('em', async () => { await post('/api/auth/change-email', em); setEm({ email: '', password: '' }); await n.loadMe(); n.toast('Email changed. Check your inbox to verify it.', 'good'); }); }}>
      <h4>Change email</h4>
      <Field label="New email"><input type="email" value={em.email} onChange={e => setEm({ ...em, email: e.target.value })} required /></Field>
      <Field label="Password"><input type="password" value={em.password} onChange={e => setEm({ ...em, password: e.target.value })} autoComplete="current-password" required /></Field>
      <Button busy={busy === 'em'} type="submit">Change email</Button>
    </form>
  </>;
}

function Privacy() {
  const n = useNexus();
  const s = n.settings;
  const vis = (k, label, hint) => <Field label={label} hint={hint}><select value={s[k]} onChange={e => n.updateSettings({ [k]: e.target.value })}>
    <option value="everyone">Everyone</option><option value="friends">Friends only</option><option value="nobody">Nobody</option></select></Field>;
  return <>
    <div className="settings-title"><div><h3>Privacy</h3><p>Changes apply immediately.</p></div></div>
    {vis('profileVisibility', 'Who can see your profile', 'Bio, groups and friend count')}
    {vis('presenceVisibility', 'Who can see when you are online', 'Nobody makes you appear offline to everyone')}
    <Toggle label="Share what I'm doing" hint="Show friends the game you're playing, that you're in voice or in a queue" checked={s.shareActivity} onChange={v => n.updateSettings({ shareActivity: v })} />
    <Toggle label="Read receipts" hint="Off: others don't see when you've read, and you don't see theirs" checked={s.readReceipts} onChange={v => n.updateSettings({ readReceipts: v })} />
    <Toggle label="Allow friend requests" checked={s.allowFriendRequests} onChange={v => n.updateSettings({ allowFriendRequests: v })} />
    <p className="muted small">Blocked people are managed on the <a href="#/friends">Friends</a> page.</p>
  </>;
}

function Notifications() {
  const [perm, setPerm] = useState(notificationsPermission());
  return <>
    <div className="settings-title"><div><h3>Notifications</h3><p>The bell always shows everything. Desktop alerts are optional.</p></div></div>
    {perm === 'unsupported' && <p className="muted">This browser doesn't support desktop notifications.</p>}
    {perm === 'default' && <Button onClick={async () => setPerm(await requestNotifications())}><Bell size={14} /> Turn on desktop alerts</Button>}
    {perm === 'granted' && <p className="form-ok"><Check size={14} /> Desktop alerts are on. You'll get one when it's your turn on a PC, and for messages while NEXUS is in the background.</p>}
    {perm === 'denied' && <p className="muted">Desktop alerts are blocked. Allow them in your browser's site settings (the lock icon in the address bar).</p>}
    <p className="muted small">In Do Not Disturb, alerts stay quiet except for your turn in a queue and security notices. Mute a chat from its header.</p>
  </>;
}

function Voice() {
  const n = useNexus();
  const v = useVoice();
  const [devices, setDevices] = useState(null);
  const [err, setErr] = useState('');
  const load = () => v.listDevices().then(setDevices, () => setErr('Could not list audio devices.'));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const askMic = async () => { try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); load(); } catch { setErr('Microphone access was blocked. Allow it in your browser settings to choose a device.'); } };
  const named = devices?.inputs?.some(d => d.label);
  return <>
    <div className="settings-title"><div><h3>Voice</h3><p>Voice runs on NEXUS's voice servers, never on anyone's gaming PC.</p></div></div>
    <Toggle label="Push to talk" hint="Hold the ` key (left of 1) to talk" checked={n.settings.pushToTalk} onChange={val => n.updateSettings({ pushToTalk: val })} />
    {err && <p className="form-error small">{err}</p>}
    {devices && !named && <Button kind="secondary" onClick={askMic}>Allow microphone to pick devices</Button>}
    {devices && <>
      <Field label="Microphone"><select value={v.prefs.mic ?? ''} onChange={e => v.selectMic(e.target.value || undefined)}><option value="">System default</option>{devices.inputs.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Microphone'}</option>)}</select></Field>
      {devices.canSelectOutput && devices.outputs.length > 0 && <Field label="Speakers"><select value={v.prefs.speaker ?? ''} onChange={e => v.selectSpeaker(e.target.value || undefined)}><option value="">System default</option>{devices.outputs.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Speakers'}</option>)}</select></Field>}
    </>}
  </>;
}

function Performance() {
  const n = useNexus();
  const [sup, setSup] = useState(null);
  useEffect(() => { detectStreamSupport().then(setSup); }, []);
  return <>
    <div className="settings-title"><div><h3>Performance</h3><p>Default stream quality. You can change it each time you open a stream.</p></div></div>
    <div className="choice-grid three">{Object.values(PRESETS).map(p => <button key={p.id} className={`choice ${n.settings.performanceMode === p.id ? 'selected' : ''}`} onClick={() => n.updateSettings({ performanceMode: p.id })} aria-pressed={n.settings.performanceMode === p.id}>
      <span><strong>{p.label}{sup?.recommended === p.id ? ' · recommended' : ''}</strong><small>{p.height}p · {p.fps} FPS · {(p.bitrateKbps / 1000).toFixed(0)} Mbps</small></span></button>)}</div>
    {sup ? <div className="codec-table">
      <h4>This device</h4>
      <p className="muted small">{sup.device.chromebook ? 'Chromebook · ' : ''}{sup.device.cores} CPU threads{sup.device.mem ? ` · ~${sup.device.mem} GB memory` : ''}</p>
      {['h264', 'hevc', 'av1'].map(c => <div className="person-row" key={c}><strong className="codec-name">{c.toUpperCase()}</strong><small className="grow">{sup.codecs[c].supported ? `${sup.codecs[c].hardware ? 'Hardware' : 'Software'} decode${sup.codecs[c].smooth1080 ? ', smooth at 1080p' : ''}` : 'Not supported'}</small>{sup.codecs[c].supported ? <Check size={14} /> : null}</div>)}
      <p className="muted small">H.264 always works. HEVC and AV1 are used only when your device decodes them in hardware.</p>
    </div> : <Spinner />}
    <Toggle label="Reduce motion" hint="Follows your system setting automatically" checked={matchMedia('(prefers-reduced-motion: reduce)').matches} onChange={() => {}} disabled />
  </>;
}

function Appearance() {
  const n = useNexus();
  return <>
    <div className="settings-title"><div><h3>Appearance</h3><p>Saved to your account, so it follows you to every device.</p></div></div>
    <div className="theme-cards">{THEMES.map(t => <button key={t.id} className={`theme-card ${n.settings.theme === t.id ? 'selected' : ''}`} onClick={() => n.setTheme(t.id)} aria-pressed={n.settings.theme === t.id}>
      <span className="theme-preview" data-preview={t.id} style={{ '--swatch': t.color }} /><strong>{t.label}</strong><small>{t.note}</small>{n.settings.theme === t.id && <span className="theme-check"><Check size={12} /></span>}
    </button>)}</div>
  </>;
}

function Sessions() {
  const n = useNexus();
  const [rows, setRows] = useState(null);
  const load = () => get('/api/auth/sessions').then(r => setRows(r.sessions));
  useEffect(() => { load(); }, []);
  const device = (ua = '') => /CrOS/.test(ua) ? 'Chromebook' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Unknown device';
  const browser = (ua = '') => /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return <>
    <div className="settings-title"><div><h3>Signed-in devices</h3><p>Sign out anything you don't recognise.</p></div>
      <Button kind="secondary" onClick={async () => { const r = await post('/api/auth/sessions/revoke-others'); n.toast(`Signed out ${r.count} other device(s)`, 'good'); load(); }}>Sign out all others</Button></div>
    {!rows ? <Spinner /> : rows.map(s => <div className="person-row" key={s.id}><MonitorSmartphone size={18} /><div className="grow"><strong>{device(s.userAgent)} {browser(s.userAgent)}{s.current ? ' · this device' : ''}</strong><small>{s.ip ?? 'unknown IP'} · active {timeAgo(s.lastUsedAt)} · signed in {new Date(s.createdAt).toLocaleDateString()}</small></div>
      {!s.current && <Button kind="secondary" onClick={async () => { await del(`/api/auth/sessions/${s.id}`); load(); }}>Sign out</Button>}</div>)}
  </>;
}

function Danger() {
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const n = useNexus();
  return <>
    <div className="settings-title"><div><h3>Delete account</h3><p>Permanently deletes your account, friends, messages you sent, groups you own (or hands them over), and any PCs you own.</p></div></div>
    <Field label="Password"><input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></Field>
    <Field label="Type DELETE to confirm"><input value={confirmText} onChange={e => setConfirmText(e.target.value)} /></Field>
    <Button kind="danger" disabled={!password || confirmText !== 'DELETE'} onClick={() => setConfirm(true)}>Delete my account</Button>
    {confirm && <Confirm title="Delete your account forever?" danger confirmLabel="Delete account" onClose={() => setConfirm(false)} onConfirm={async () => {
      try { await del('/api/account', { password, confirm: 'DELETE' }); forceSignedOut('deleted'); location.hash = '#/login'; }
      catch (e) { n.toast(e.status === 401 || e.code === 'invalid_password' ? 'Wrong password.' : e.message, 'error'); throw e; }
    }}>This cannot be undone.</Confirm>}
  </>;
}
