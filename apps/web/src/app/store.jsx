import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { get, patch, post, refresh, onAuthChange, signOut as apiSignOut, forceSignedOut } from '../api/client.js';
import { realtime } from '../api/realtime.js';

const Ctx = createContext(null);
export const useNexus = () => useContext(Ctx);

export const THEMES = [
  { id: 'nexus', label: 'NEXUS Original', note: 'Violet · futuristic', color: '#9b7cff' },
  { id: 'geforce', label: 'GeForce NOW', note: 'Black · electric green', color: '#76b900' },
  { id: 'steam', label: 'Steam', note: 'Navy · ice blue', color: '#66c0f4' },
];
const THEME_KEY = 'nexus-theme';
export function applyTheme(t) {
  const id = THEMES.some(x => x.id === t) ? t : 'nexus';
  document.documentElement.dataset.theme = id;
  try { localStorage.setItem(THEME_KEY, id); } catch { /* private mode */ }
}
export function storedTheme() { try { return localStorage.getItem(THEME_KEY) || 'nexus'; } catch { return 'nexus'; } }

const IDLE_MS = 5 * 60 * 1000;

export function NexusProvider({ children }) {
  const [boot, setBoot] = useState('loading'); // loading | signedOut | signedIn
  const [me, setMe] = useState(null);
  const [settings, setSettings] = useState(null);
  const [myPresence, setMyPresence] = useState(null);
  const [friends, setFriends] = useState({ friends: [], incoming: [], outgoing: [] });
  const [conversations, setConversations] = useState([]);
  const [notifications, setNotifications] = useState({ list: [], unread: 0, hasMore: false });
  const [invitations, setInvitations] = useState({ incoming: [], outgoing: [] });
  const [groups, setGroups] = useState([]);
  const [parties, setParties] = useState([]);
  const [hosts, setHosts] = useState([]);
  const [wsState, setWsState] = useState('offline');
  const [toasts, setToasts] = useState([]);
  const [signOutReason, setSignOutReason] = useState(null);
  const openConversation = useRef(null);

  const toast = useCallback((text, kind = 'info', action) => {
    const id = Math.random().toString(36).slice(2);
    setToasts(t => [...t.slice(-3), { id, text, kind, action }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), kind === 'error' ? 7000 : 4500);
  }, []);
  const dismissToast = useCallback((id) => setToasts(t => t.filter(x => x.id !== id)), []);

  // ---- loaders ---------------------------------------------------------------------------
  const loadMe = useCallback(async () => {
    const r = await get('/api/me');
    setMe(r.user); setSettings(r.settings);
    applyTheme(r.settings?.theme);
    return r;
  }, []);
  const loadFriends = useCallback(async () => setFriends(await get('/api/friends')), []);
  const loadConversations = useCallback(async () => setConversations((await get('/api/conversations')).conversations), []);
  const loadNotifications = useCallback(async () => {
    const r = await get('/api/notifications?limit=30');
    setNotifications({ list: r.notifications, unread: r.unreadCount, hasMore: r.hasMore });
  }, []);
  const loadInvitations = useCallback(async () => setInvitations(await get('/api/invitations')), []);
  const loadGroups = useCallback(async () => {
    const [g, p] = await Promise.all([get('/api/groups'), get('/api/parties')]);
    setGroups(g.groups); setParties(p.parties);
  }, []);
  const loadHosts = useCallback(async () => setHosts((await get('/api/hosts')).hosts), []);
  const loadPresence = useCallback(async () => setMyPresence((await get('/api/presence/me')).presence), []);

  const loadAll = useCallback(async () => {
    await loadMe();
    await Promise.allSettled([loadFriends(), loadConversations(), loadNotifications(), loadInvitations(), loadGroups(), loadHosts(), loadPresence()]);
  }, [loadMe, loadFriends, loadConversations, loadNotifications, loadInvitations, loadGroups, loadHosts, loadPresence]);

  // ---- boot / auth ------------------------------------------------------------------------
  useEffect(() => {
    applyTheme(storedTheme());
    let alive = true;
    (async () => {
      const ok = await refresh().catch(() => false);
      if (!alive) return;
      if (!ok) { setBoot('signedOut'); return; }
      try { await loadAll(); setBoot('signedIn'); } catch { setBoot('signedOut'); }
    })();
    const off = onAuthChange(async (s) => {
      if (s.signedIn) {
        try { await loadAll(); setSignOutReason(null); setBoot('signedIn'); } catch { setBoot('signedOut'); }
      } else {
        realtime.stop();
        setSignOutReason(s.reason === 'signout' ? null : s.reason);
        setBoot('signedOut'); setMe(null);
      }
    });
    return () => { alive = false; off(); };
  }, [loadAll]);

  // ---- realtime ---------------------------------------------------------------------------
  useEffect(() => {
    if (boot !== 'signedIn') return;
    realtime.start();
    const offs = [
      realtime.on('state', setWsState),
      realtime.on('open', () => { loadConversations().catch(() => {}); loadNotifications().catch(() => {}); loadHosts().catch(() => {}); }),
      realtime.on('revoked', () => forceSignedOut('revoked')),
      realtime.on('friends.changed', () => { loadFriends().catch(() => {}); loadConversations().catch(() => {}); }),
      realtime.on('presence', ({ userId, presence }) => {
        setFriends(f => ({ ...f, friends: f.friends.map(x => x.id === userId ? { ...x, presence } : x) }));
        setConversations(cs => cs.map(c => c.user?.id === userId ? { ...c, user: { ...c.user, presence } } : c));
      }),
      realtime.on('presence.self', ({ presence }) => setMyPresence(presence)),
      realtime.on('message.new', ({ message }) => {
        setConversations(cs => {
          const i = cs.findIndex(c => c.id === message.conversationId);
          if (i < 0) { loadConversations().catch(() => {}); return cs; }
          const mine = message.sender?.id === me?.id;
          const open = openConversation.current === message.conversationId && !document.hidden;
          const c = { ...cs[i], lastMessage: message, lastMessageAt: message.createdAt, unread: mine || open ? cs[i].unread : cs[i].unread + 1 };
          return [c, ...cs.slice(0, i), ...cs.slice(i + 1)];
        });
      }),
      realtime.on('conversation.read', ({ conversationId }) => setConversations(cs => cs.map(c => c.id === conversationId ? { ...c, unread: 0 } : c))),
      realtime.on('notification.new', ({ notification, unreadCount, silent }) => {
        setNotifications(n => ({ ...n, list: [notification, ...n.list.filter(x => x.id !== notification.id)].slice(0, 100), unread: unreadCount }));
        if (!silent) browserNotify(notification);
        if (notification.kind === 'queue_offer' || notification.kind === 'host_access') loadHosts().catch(() => {});
      }),
      realtime.on('notification.sync', ({ unreadCount }) => { setNotifications(n => ({ ...n, unread: unreadCount })); loadNotifications().catch(() => {}); }),
      realtime.on('invitation.new', () => loadInvitations().catch(() => {})),
      realtime.on('invitation.removed', () => loadInvitations().catch(() => {})),
      realtime.on('invitation.responded', () => loadInvitations().catch(() => {})),
      realtime.on('group.changed', () => { loadGroups().catch(() => {}); loadConversations().catch(() => {}); }),
      realtime.on('party.changed', () => { loadGroups().catch(() => {}); loadConversations().catch(() => {}); }),
      realtime.on('voice.room', ({ room, participants }) => {
        const upd = (list) => list.map(g => g.voiceRoom === room ? { ...g, voice: { room, participants } } : g);
        setGroups(upd); setParties(upd);
      }),
      realtime.on('queue.changed', () => loadHosts().catch(() => {})),
      realtime.on('queue.offer', () => loadHosts().catch(() => {})),
      realtime.on('refetch', () => loadAll().catch(() => {})),
    ];
    return () => offs.forEach(f => f());
  }, [boot, me?.id, loadAll, loadConversations, loadFriends, loadNotifications, loadInvitations, loadGroups, loadHosts]);

  // ---- idle / away ------------------------------------------------------------------------
  useEffect(() => {
    if (boot !== 'signedIn') return;
    let idle = false, timer;
    const setIdle = (v) => { if (idle !== v) { idle = v; realtime.send('presence.idle', { idle: v }).catch(() => {}); } };
    const activity = () => { setIdle(false); clearTimeout(timer); timer = setTimeout(() => setIdle(true), IDLE_MS); };
    const evs = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    evs.forEach(e => window.addEventListener(e, activity, { passive: true }));
    activity();
    return () => { clearTimeout(timer); evs.forEach(e => window.removeEventListener(e, activity)); };
  }, [boot]);

  // ---- tab title badge --------------------------------------------------------------------
  const unreadMessages = conversations.reduce((n, c) => n + (c.muted ? 0 : c.unread), 0);
  useEffect(() => {
    const n = unreadMessages + notifications.unread;
    document.title = n ? `(${n}) NEXUS` : 'NEXUS';
  }, [unreadMessages, notifications.unread]);

  // ---- actions ----------------------------------------------------------------------------
  const updateSettings = useCallback(async (patchBody) => {
    setSettings(s => ({ ...s, ...patchBody }));
    if (patchBody.theme) applyTheme(patchBody.theme);
    try { const r = await patch('/api/me/settings', patchBody); setSettings(r.settings ?? r); }
    catch (e) { toast(e.message, 'error'); loadMe().catch(() => {}); }
  }, [toast, loadMe]);

  const setTheme = useCallback((t) => { applyTheme(t); if (boot === 'signedIn') updateSettings({ theme: t }); }, [boot, updateSettings]);

  const setStatus = useCallback(async (status) => {
    setMyPresence(p => ({ ...(p ?? {}), manualStatus: status }));
    await patch('/api/presence', { status });
  }, []);

  const signOut = useCallback(async () => { realtime.stop(); await apiSignOut(); }, []);

  const markConversationOpen = useCallback((id) => { openConversation.current = id; }, []);

  const value = useMemo(() => ({
    boot, me, setMe, settings, myPresence, friends, conversations, notifications, invitations, groups, parties, hosts,
    wsState, toasts, toast, dismissToast, signOutReason, unreadMessages,
    loadMe, loadFriends, loadConversations, loadNotifications, loadInvitations, loadGroups, loadHosts, loadAll,
    setNotifications, setConversations, updateSettings, setTheme, setStatus, signOut, markConversationOpen,
  }), [boot, me, settings, myPresence, friends, conversations, notifications, invitations, groups, parties, hosts, wsState, toasts, toast, dismissToast, signOutReason, unreadMessages,
    loadMe, loadFriends, loadConversations, loadNotifications, loadInvitations, loadGroups, loadHosts, loadAll, updateSettings, setTheme, setStatus, signOut, markConversationOpen]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// ---- browser notifications (only after the user granted permission) --------------------
export function notificationsPermission() { return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission; }
export async function requestNotifications() {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.requestPermission();
}
function browserNotify(n) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (!document.hidden && n.kind !== 'queue_offer') return; // the in-app center already shows it
  try {
    const note = new Notification(n.title, { body: n.body ?? '', tag: n.id, renotify: n.kind === 'queue_offer', requireInteraction: n.kind === 'queue_offer' });
    note.onclick = () => { window.focus(); location.hash = linkFor(n); note.close(); };
  } catch { /* some platforms need a service worker */ }
}

export function linkFor(n) {
  const r = n.ref ?? {};
  switch (n.kind) {
    case 'message': case 'group_message': return r.conversationId ? `#/messages/${r.conversationId}` : '#/messages';
    case 'friend_request': case 'friend_accepted': return '#/friends';
    case 'group_invite': case 'party_invite': case 'voice_invite': return '#/groups';
    case 'group_added': return r.groupId ? `#/groups/${r.groupId}` : '#/groups';
    case 'party_added': return r.partyId ? `#/groups/${r.partyId}` : '#/groups';
    case 'queue_invite': case 'session_invite': case 'queue_position': case 'queue_turn_soon': case 'queue_offer': case 'queue_expired': case 'session_ended': case 'host_access':
      return r.hostId ? `#/queue/${r.hostId}` : '#/queue';
    case 'security': return '#/settings';
    default: return '#/';
  }
}
