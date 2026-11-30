import React, { useState } from 'react';
import { Bell, CheckCheck, Trash2, BellRing } from 'lucide-react';
import { del, get, post } from '../api/client.js';
import { useNexus, linkFor, notificationsPermission, requestNotifications } from '../app/store.jsx';
import { Avatar, Empty, timeAgo } from './ui.jsx';

export function NotificationsPanel({ onClose }) {
  const n = useNexus();
  const [perm, setPerm] = useState(notificationsPermission());
  const [loadingMore, setLoadingMore] = useState(false);
  const pendingInvite = (id) => n.invitations.incoming.find(i => i.id === id && i.status === 'pending');

  const open = async (x) => {
    if (!x.read) post('/api/notifications/read', { ids: [x.id] }).catch(() => {});
    onClose(); location.hash = linkFor(x);
  };
  const respond = async (invId, action) => {
    try {
      const r = await post(`/api/invitations/${invId}/${action}`);
      n.toast(action === 'accept' ? 'Invitation accepted' : 'Invitation declined', 'good');
      n.loadInvitations(); n.loadGroups(); n.loadHosts();
      if (action === 'accept' && r.room) location.hash = '#/groups';
    } catch (e) { n.toast(e.message, 'error'); }
  };
  const more = async () => {
    setLoadingMore(true);
    try {
      const last = n.notifications.list.at(-1);
      const r = await get(`/api/notifications?limit=30&before=${encodeURIComponent(last.createdAt)}`);
      n.setNotifications(s => ({ ...s, list: [...s.list, ...r.notifications], hasMore: r.hasMore }));
    } finally { setLoadingMore(false); }
  };

  return <div className="notif-panel" role="dialog" aria-label="Notifications">
    <div className="notif-head"><strong>Notifications</strong>
      <button className="text-btn" onClick={() => post('/api/notifications/read', { all: true }).then(() => n.loadNotifications())} disabled={!n.notifications.unread}><CheckCheck size={13} /> Mark all read</button>
    </div>
    {perm === 'default' && <button className="notif-perm" onClick={async () => setPerm(await requestNotifications())}><BellRing size={14} /> Get desktop alerts when it's your turn or someone messages you</button>}
    {perm === 'denied' && <p className="notif-perm muted">Desktop alerts are blocked in your browser settings.</p>}
    <div className="notif-list">
      {n.notifications.list.length === 0 && <Empty icon={Bell} title="You're all caught up" />}
      {n.notifications.list.map(x => {
        const inv = x.ref?.invitationId && pendingInvite(x.ref.invitationId);
        return <div key={x.id} className={`notif-item ${x.read ? '' : 'is-unread'}`}>
          <button className="notif-main" onClick={() => open(x)}>
            {x.actor ? <Avatar user={x.actor} size={28} /> : <span className="notif-icon"><Bell size={14} /></span>}
            <span className="notif-copy"><strong>{x.title}{x.count > 1 ? ` (${x.count})` : ''}</strong>{x.body && <small>{x.body}</small>}<em>{timeAgo(x.createdAt)}</em></span>
          </button>
          {inv && <div className="notif-actions">
            <button className="primary-btn compact-btn" onClick={() => respond(inv.id, 'accept')}>Accept</button>
            <button className="secondary-btn" onClick={() => respond(inv.id, 'decline')}>Decline</button>
          </div>}
          <button className="notif-del" aria-label="Delete notification" onClick={() => del(`/api/notifications/${x.id}`).then(() => n.loadNotifications())}><Trash2 size={12} /></button>
        </div>;
      })}
      {n.notifications.hasMore && <button className="text-btn notif-more" onClick={more} disabled={loadingMore}>Load older</button>}
    </div>
  </div>;
}
