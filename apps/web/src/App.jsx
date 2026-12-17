import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  Command, Monitor, MonitorPlay, Users, MessageCircle, Headphones, ListOrdered, SlidersHorizontal, Server,
  Bell, ChevronDown, Check, X, LogOut, ShieldCheck, Circle, Rocket, Gamepad2,
} from 'lucide-react';
import { NexusProvider, useNexus, THEMES } from './app/store.jsx';
import { useRoute, go } from './app/router.js';
import { useLeaseHeartbeat } from './app/lease.js';
import { captureLaunch, clearLaunch, usePendingLaunch } from './app/figure.js';
import { Avatar, Spinner, Toasts } from './components/ui.jsx';
import { NotificationsPanel } from './components/Notifications.jsx';
import { VoiceProvider, VoiceDock, IncomingCall } from './voice/VoiceContext.jsx';
import { Login, Register, ForgotPassword, ResetPassword } from './pages/Auth.jsx';
import Overview from './pages/Overview.jsx';
import Friends from './pages/Friends.jsx';
import Messages from './pages/Messages.jsx';
import Groups from './pages/Groups.jsx';
import Queue from './pages/Queue.jsx';
import Settings from './pages/Settings.jsx';

const Stream = lazy(() => import('./pages/Stream.jsx'));
const MyPCs = lazy(() => import('./pages/MyPCs.jsx'));
const Games = lazy(() => import('./pages/Games.jsx'));

const NAV = [
  { id: 'overview', label: 'Overview', icon: Monitor },
  { id: 'games', label: 'Games', icon: Gamepad2 },
  { id: 'stream', label: 'Stream', icon: MonitorPlay },
  { id: 'friends', label: 'Friends', icon: Users },
  { id: 'messages', label: 'Messages', icon: MessageCircle },
  { id: 'groups', label: 'Groups & Voice', icon: Headphones },
  { id: 'queue', label: 'Queue', icon: ListOrdered },
  { id: 'pcs', label: 'My PCs', icon: Server },
  { id: 'settings', label: 'Settings', icon: SlidersHorizontal },
];
const STATUS = [
  { id: 'online', label: 'Online' }, { id: 'away', label: 'Away' }, { id: 'dnd', label: 'Do not disturb' }, { id: 'invisible', label: 'Invisible' },
];

export default function App() {
  return <NexusProvider><Root /></NexusProvider>;
}

function Root() {
  const n = useNexus();
  const route = useRoute();
  // A launch request from a Figure OS shortcut, kept until it has been carried out.
  useEffect(() => { captureLaunch(route.query); }, [route.query.launch, route.query.name]); // eslint-disable-line react-hooks/exhaustive-deps
  if (route.page === 'reset-password') return <ResetPassword token={route.query.token} />;
  if (n.boot === 'loading') return <div className="boot"><div className="brand-mark"><Command size={21} /></div><Spinner /></div>;
  if (n.boot === 'signedOut') {
    if (route.page === 'register') return <Register />;
    if (route.page === 'forgot-password') return <ForgotPassword />;
    return <Login reason={n.signOutReason} />;
  }
  return <VoiceProvider><Shell route={route} /></VoiceProvider>;
}

function Shell({ route }) {
  const n = useNexus();
  const [mobileNav, setMobileNav] = useState(false);
  useLeaseHeartbeat();
  const page = NAV.some(x => x.id === route.page) ? route.page : 'overview';
  useEffect(() => { if (['login', 'register', 'forgot-password'].includes(route.page)) go('/'); }, [route.page]);
  useEffect(() => { setMobileNav(false); window.scrollTo?.(0, 0); }, [page]);
  const counts = { friends: n.friends.incoming.length, messages: n.unreadMessages, queue: n.hosts.filter(h => h.me?.lease?.state === 'offered').length };
  const live = n.hosts.some(h => ['starting', 'active', 'grace'].includes(h.me?.lease?.state));
  const label = NAV.find(x => x.id === page)?.label;

  const content = {
    overview: <Overview />, games: <Games hostId={route.params[0]} />, stream: <Stream hostId={route.params[0]} />, friends: <Friends />, messages: <Messages conversationId={route.params[0]} />,
    groups: <Groups selected={route.params[0]} />, queue: <Queue hostId={route.params[0]} />, pcs: <MyPCs hostId={route.params[0]} />, settings: <Settings section={route.params[0]} />,
  }[page];

  return <div className="app-shell">
    <a className="skip-link" href="#main">Skip to content</a>
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`} aria-label="Main navigation">
      <div className="brand"><div className="brand-mark"><Command size={21} strokeWidth={2.4} /></div><div><div className="brand-name">NEXUS</div><div className="brand-sub">SOCIAL CLOUD GAMING</div></div><button className="icon-btn mobile-close" onClick={() => setMobileNav(false)} aria-label="Close menu"><X size={18} /></button></div>
      <div className="workspace-label">YOUR SPACE</div>
      <nav className="nav-list">{NAV.map(({ id, label, icon: Icon }) => <a key={id} href={`#/${id === 'overview' ? '' : id}`} className={`nav-item ${page === id ? 'active' : ''}`} aria-current={page === id ? 'page' : undefined}>
        <Icon size={18} /><span>{label}</span>{counts[id] ? <span className="nav-count">{counts[id] > 99 ? '99+' : counts[id]}</span> : null}{id === 'stream' && live && <span className="nav-live-dot" />}
      </a>)}</nav>
      <div className="sidebar-bottom">
        <div className="secure-card"><div className="secure-icon"><ShieldCheck size={17} /></div><div><strong>One player per PC</strong><span>Friends never get PC access automatically</span></div></div>
        <ProfileMenu />
      </div>
    </aside>
    {mobileNav && <div className="nav-scrim" onClick={() => setMobileNav(false)} />}
    <main className="main-area" id="main">
      <header className="topbar">
        <button className="icon-btn mobile-menu" onClick={() => setMobileNav(true)} aria-label="Open menu"><Command size={19} /></button>
        <div className="breadcrumb"><span>NEXUS</span><span className="crumb-slash">/</span><strong>{label}</strong></div>
        <div className="top-actions">
          <ThemeMenu />
          <NotificationsBell />
        </div>
      </header>
      <FigureLaunchBanner page={page} />
      <Suspense fallback={<div className="content"><Spinner /></div>}>{content}</Suspense>
      <footer className="footer"><span>© 2026 NEXUS</span><span>SOCIAL CLOUD GAMING <i /> BUILT FOR YOUR DEVICES</span></footer>
    </main>
    <VoiceDock />
    <IncomingCall />
    <Toasts toasts={n.toasts} dismiss={n.dismissToast} />
  </div>;
}

function useOutside(open, setOpen) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const h = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const k = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', h); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('pointerdown', h); document.removeEventListener('keydown', k); };
  }, [open, setOpen]);
  return ref;
}

function ThemeMenu() {
  const n = useNexus();
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, setOpen);
  const theme = n.settings?.theme ?? document.documentElement.dataset.theme;
  const active = THEMES.find(t => t.id === theme) || THEMES[0];
  return <div className="theme-wrap" ref={ref}>
    <button className="theme-trigger" onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}><span className="theme-swatch" style={{ '--swatch': active.color }} /><span className="theme-trigger-label">{active.label}</span><ChevronDown size={14} /></button>
    {open && <div className="theme-menu" role="menu"><div className="theme-menu-title">APPEARANCE</div>
      {THEMES.map(t => <button key={t.id} role="menuitemradio" aria-checked={t.id === active.id} className={`theme-option ${t.id === active.id ? 'selected' : ''}`} onClick={() => { n.setTheme(t.id); setOpen(false); }}>
        <span className="theme-swatch" style={{ '--swatch': t.color }} /><span className="theme-option-copy"><strong>{t.label}</strong><small>{t.note}</small></span>{t.id === active.id && <Check size={14} />}
      </button>)}</div>}
  </div>;
}

function NotificationsBell() {
  const n = useNexus();
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, setOpen);
  return <div className="theme-wrap" ref={ref}>
    <button className="icon-btn notification-btn" aria-label={`Notifications${n.notifications.unread ? `, ${n.notifications.unread} unread` : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
      <Bell size={17} />{n.notifications.unread > 0 && <span className="bell-count">{n.notifications.unread > 9 ? '9+' : n.notifications.unread}</span>}
    </button>
    {open && <NotificationsPanel onClose={() => setOpen(false)} />}
  </div>;
}

function ProfileMenu() {
  const n = useNexus();
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, setOpen);
  const status = n.myPresence?.manualStatus ?? 'online';
  return <div className="profile-wrap" ref={ref}>
    <button className="profile-row" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-haspopup="menu">
      <Avatar user={n.me} presence={{ status: status === 'invisible' ? 'offline' : status }} />
      <div className="profile-copy"><strong>{n.me?.displayName}</strong><span>{STATUS.find(s => s.id === status)?.label}</span></div><ChevronDown size={14} />
    </button>
    {open && <div className="profile-menu" role="menu">
      <div className="theme-menu-title">STATUS</div>
      {STATUS.map(s => <button key={s.id} role="menuitemradio" aria-checked={status === s.id} className={`theme-option ${status === s.id ? 'selected' : ''}`} onClick={() => { n.setStatus(s.id).catch(e => n.toast(e.message, 'error')); setOpen(false); }}>
        <Circle size={9} className={`st-ico st-${s.id}`} /><span className="theme-option-copy"><strong>{s.label}</strong></span>{status === s.id && <Check size={14} />}
      </button>)}
      <div className="settings-divider" />
      <a className="theme-option" href={`#/settings/profile`} onClick={() => setOpen(false)}><span className="theme-option-copy"><strong>Profile & account</strong></span></a>
      <button className="theme-option" onClick={() => n.signOut()}><LogOut size={14} /><span className="theme-option-copy"><strong>Sign out</strong></span></button>
    </div>}
  </div>;
}


// Shown while a Figure OS shortcut is waiting to open a game or the desktop.
function FigureLaunchBanner({ page }) {
  const n = useNexus();
  const launch = usePendingLaunch();
  const isLive = (h) => ['starting', 'active', 'grace'].includes(h.me?.lease?.state);
  // A game picked on the Games tab waits for its own PC; a Figure OS request takes whichever PC you get.
  const target = launch?.hostId ? n.hosts.find(h => h.host.id === launch.hostId) : null;
  const live = launch?.hostId ? (target && isLive(target) ? target : null) : n.hosts.find(isLive);
  useEffect(() => { if (launch && live && page !== 'stream') go(`stream/${live.host.id}`); }, [launch, live?.host.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!launch) return null;
  const what = launch.kind === 'desktop' ? 'the Windows desktop' : launch.name;
  const fromGames = launch.source === 'games';
  const queueHref = target ? `#/queue/${target.host.id}` : '#/queue';
  return <div className="figure-launch" role="status">
    {fromGames ? <Gamepad2 size={16} /> : <Rocket size={16} />}
    <div className="grow"><strong>{fromGames ? `Up next: ${what}${target ? ` on ${target.host.name}` : ''}` : `Figure OS wants to open ${what}`}</strong>
      <span>{live ? `It opens on ${live.host.name} as soon as your session is ready.` : fromGames ? 'It opens by itself when your turn starts. Accept the offer when it comes up.' : 'Take a turn on a PC and it opens by itself when your session starts.'}</span></div>
    {!live && page !== 'queue' && <a className="primary-btn" href={queueHref}>Go to queue</a>}
    <button className="icon-btn" onClick={clearLaunch} aria-label={fromGames ? `Don't open ${what}` : 'Cancel the Figure OS request'}><X size={15} /></button>
  </div>;
}
