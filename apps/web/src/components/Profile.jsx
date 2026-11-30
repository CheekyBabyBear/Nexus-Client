import React, { useEffect, useState } from 'react';
import { MessageCircle, UserPlus, UserMinus, Ban, Calendar } from 'lucide-react';
import { del, get, post } from '../api/client.js';
import { useNexus } from '../app/store.jsx';
import { Avatar, Button, Confirm, Modal, Spinner, statusLabel } from './ui.jsx';

export async function openDm(n, userId) {
  try { const r = await post('/api/conversations/dm', { userId }); await n.loadConversations(); location.hash = `#/messages/${r.conversationId}`; }
  catch (e) { n.toast(e.message, 'error'); }
}

export function ProfileModal({ username, onClose }) {
  const n = useNexus();
  const [p, setP] = useState(null);
  const [err, setErr] = useState('');
  const [confirm, setConfirm] = useState(null);
  const load = () => get(`/api/users/${encodeURIComponent(username)}`).then(setP, e => setErr(e.status === 404 ? 'This profile is not available.' : e.message));
  useEffect(() => { load(); }, [username]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (fn, msg) => { try { await fn(); if (msg) n.toast(msg, 'good'); await Promise.all([load(), n.loadFriends()]); } catch (e) { n.toast(e.message, 'error'); } };

  return <Modal title="Profile" onClose={onClose}>
    {!p && !err && <Spinner />}
    {err && <p className="form-error">{err}</p>}
    {p && <div className="profile-card">
      <div className="profile-top"><Avatar user={p} size={64} presence={p.presence} /><div><h3>{p.displayName}</h3><span className="muted">@{p.username}</span>{p.presence && <small>{statusLabel(p.presence)}</small>}</div></div>
      {p.profileVisible ? <>
        {p.bio && <p className="profile-bio">{p.bio}</p>}
        <div className="profile-meta"><span><Calendar size={13} /> Member since {new Date(p.memberSince).toLocaleDateString()}</span>{p.friendCount != null && <span>{p.friendCount} friends</span>}</div>
        {p.groups?.length > 0 && <div className="chips">{p.groups.map(g => <span className="chip" key={g.id}>{g.name}</span>)}</div>}
      </> : <p className="muted">This profile is private.</p>}
      <div className="modal-actions wrap">
        {p.relation === 'friend' && <Button onClick={() => { onClose(); openDm(n, p.id); }}><MessageCircle size={14} /> Message</Button>}
        {p.relation === 'none' && !p.friendRequest && <Button onClick={() => act(() => post('/api/friends/requests', { username: p.username }), 'Friend request sent')}><UserPlus size={14} /> Add friend</Button>}
        {p.friendRequest?.direction === 'incoming' && <Button onClick={() => act(() => post(`/api/friends/requests/${p.friendRequest.id}/accept`), 'You are now friends')}>Accept request</Button>}
        {p.friendRequest?.direction === 'outgoing' && <Button kind="secondary" onClick={() => act(() => del(`/api/friends/requests/${p.friendRequest.id}`))}>Cancel request</Button>}
        {p.relation === 'friend' && <Button kind="secondary" onClick={() => setConfirm('unfriend')}><UserMinus size={14} /> Remove friend</Button>}
        {p.relation !== 'blocked' ? <Button kind="secondary" onClick={() => setConfirm('block')}><Ban size={14} /> Block</Button> :
          <Button kind="secondary" onClick={() => act(() => del(`/api/blocks/${p.id}`), 'Unblocked')}>Unblock</Button>}
      </div>
    </div>}
    {confirm === 'unfriend' && <Confirm title={`Remove ${p.displayName}?`} danger confirmLabel="Remove" onClose={() => setConfirm(null)} onConfirm={() => act(() => del(`/api/friends/${p.id}`), 'Friend removed')}>You can still see each other in shared groups. Direct messages will be closed.</Confirm>}
    {confirm === 'block' && <Confirm title={`Block ${p.displayName}?`} danger confirmLabel="Block" onClose={() => setConfirm(null)} onConfirm={() => act(() => post('/api/blocks', { userId: p.id }), 'Blocked')}>They won't be able to message you, invite you, send friend requests, or hear you in voice. Any PC access you gave them is revoked.</Confirm>}
  </Modal>;
}
