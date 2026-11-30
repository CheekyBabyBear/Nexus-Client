import React, { useEffect, useState } from 'react';
import { Users, UserPlus, Search, MessageCircle, Check, X, Ban } from 'lucide-react';
import { del, get, post } from '../api/client.js';
import { useNexus } from '../app/store.jsx';
import { useRoute } from '../app/router.js';
import { Avatar, Button, Empty, statusLabel, timeAgo } from '../components/ui.jsx';
import { ProfileModal, openDm } from '../components/Profile.jsx';

export default function Friends() {
  const n = useNexus();
  const route = useRoute();
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);
  const [profile, setProfile] = useState(route.query.u || null);
  const [blocked, setBlocked] = useState(null);
  const [tab, setTab] = useState('all');

  useEffect(() => { if (route.query.u) setProfile(route.query.u); }, [route.query.u]);
  useEffect(() => {
    const s = q.trim();
    if (!/^[A-Za-z0-9_]{2,20}$/.test(s)) { setResults(null); return; }
    const ctl = new AbortController();
    const t = setTimeout(() => get(`/api/users?search=${encodeURIComponent(s)}`, { signal: ctl.signal }).then(r => setResults(r.users), () => {}), 250);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q]);
  useEffect(() => { if (tab === 'blocked') get('/api/blocks').then(r => setBlocked(r.blocked)); }, [tab]);

  const act = async (fn, msg) => { try { await fn(); if (msg) n.toast(msg, 'good'); await n.loadFriends(); if (results) setQ(x => x + ''); } catch (e) { n.toast(e.message, 'error'); } };
  const sendRequest = (u) => act(async () => { await post('/api/friends/requests', { username: u.username }); setResults(rs => rs?.map(x => x.id === u.id ? { ...x, request: 'outgoing' } : x)); }, `Friend request sent to ${u.displayName}`);
  const online = n.friends.friends.filter(f => f.presence?.status !== 'offline');
  const list = tab === 'online' ? online : n.friends.friends;

  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Users size={13} /> YOUR NETWORK</div><h1>Your <span>friends.</span></h1><p>Find people, manage requests and see who's around. Being friends never gives anyone access to your PC.</p></div>
    <div className="friends-layout">
      <div>
        <div className="panel-card">
          <div className="panel-title"><div><h3>Find friends</h3><p>Search by NEXUS username</p></div><UserPlus size={19} /></div>
          <div className="search-row"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Username" aria-label="Search users by username" maxLength={20} /></div>
          {results && <div className="people-list">
            {results.length === 0 && <p className="muted small">No one found.</p>}
            {results.map(u => <div className="person-row" key={u.id}>
              <button className="person-link" onClick={() => setProfile(u.username)}><Avatar user={u} /><div><strong>{u.displayName}</strong><small>@{u.username}</small></div></button>
              {u.relation === 'friend' ? <span className="chip">Friend</span> : u.request === 'outgoing' ? <span className="chip">Requested</span> :
                u.request === 'incoming' ? <span className="chip">Wants to be friends</span> : <Button kind="secondary" onClick={() => sendRequest(u)}><UserPlus size={13} /> Add</Button>}
            </div>)}
          </div>}
        </div>

        {(n.friends.incoming.length > 0 || n.friends.outgoing.length > 0) && <div className="panel-card">
          <div className="panel-title"><div><h3>Requests</h3><p>{n.friends.incoming.length} incoming · {n.friends.outgoing.length} sent</p></div></div>
          {n.friends.incoming.map(r => <div className="person-row" key={r.id}>
            <button className="person-link" onClick={() => setProfile(r.user.username)}><Avatar user={r.user} /><div><strong>{r.user.displayName}</strong><small>@{r.user.username} · {timeAgo(r.createdAt)}</small></div></button>
            <div className="row-actions">
              <button className="icon-btn ok" aria-label={`Accept ${r.user.displayName}`} onClick={() => act(() => post(`/api/friends/requests/${r.id}/accept`), `You and ${r.user.displayName} are now friends`)}><Check size={15} /></button>
              <button className="icon-btn" aria-label={`Decline ${r.user.displayName}`} onClick={() => act(() => post(`/api/friends/requests/${r.id}/reject`))}><X size={15} /></button>
            </div>
          </div>)}
          {n.friends.outgoing.map(r => <div className="person-row" key={r.id}>
            <button className="person-link" onClick={() => setProfile(r.user.username)}><Avatar user={r.user} /><div><strong>{r.user.displayName}</strong><small>Sent {timeAgo(r.createdAt)}</small></div></button>
            <Button kind="secondary" onClick={() => act(() => del(`/api/friends/requests/${r.id}`))}>Cancel</Button>
          </div>)}
        </div>}
      </div>

      <div className="panel-card">
        <div className="tabs" role="tablist">
          {[['all', `All (${n.friends.friends.length})`], ['online', `Online (${online.length})`], ['blocked', 'Blocked']].map(([id, label]) =>
            <button key={id} role="tab" aria-selected={tab === id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>{label}</button>)}
        </div>
        {tab !== 'blocked' && (list.length === 0 ? <Empty icon={Users} title={tab === 'online' ? 'Nobody online' : 'No friends yet'}>{tab === 'all' && 'Search for someone by username to send a request.'}</Empty> :
          list.map(f => <div className="person-row" key={f.id}>
            <button className="person-link" onClick={() => setProfile(f.username)}><Avatar user={f} presence={f.presence} /><div><strong>{f.displayName}</strong><small>{statusLabel(f.presence)}{f.presence?.status === 'offline' && f.presence.lastSeenAt ? ` · ${timeAgo(f.presence.lastSeenAt)}` : ''}</small></div></button>
            <button className="icon-btn" aria-label={`Message ${f.displayName}`} onClick={() => openDm(n, f.id)}><MessageCircle size={15} /></button>
          </div>))}
        {tab === 'blocked' && (blocked === null ? null : blocked.length === 0 ? <Empty icon={Ban} title="You haven't blocked anyone" /> :
          blocked.map(u => <div className="person-row" key={u.id}><Avatar user={u} /><div className="grow"><strong>{u.displayName}</strong><small>Blocked {timeAgo(u.blockedAt)}</small></div>
            <Button kind="secondary" onClick={() => act(async () => { await del(`/api/blocks/${u.id}`); setBlocked(b => b.filter(x => x.id !== u.id)); }, 'Unblocked')}>Unblock</Button></div>))}
      </div>
    </div>
    {profile && <ProfileModal username={profile} onClose={() => { setProfile(null); if (route.query.u) history.replaceState(null, '', '#/friends'); }} />}
  </section>;
}
