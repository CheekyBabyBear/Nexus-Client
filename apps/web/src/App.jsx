import React, { useEffect, useState } from 'react';
import {
  Activity, ArrowUpRight, Check, ChevronDown, CircleHelp, Command,
  Gamepad2, Gauge, HardDrive, Laptop, MessageCircle, Monitor, MonitorPlay,
  MoreHorizontal, Power, RefreshCw, Settings2, ShieldCheck, SlidersHorizontal,
  Sparkles, Store, Users, UserPlus, Headphones, Mic, MicOff, Volume2,
  VolumeX, Clock3, ListOrdered, Bell, Search, Send, Plus, X, Wifi
} from 'lucide-react';

const THEMES = [
  { id: 'nexus', label: 'NEXUS Original', note: 'Violet · futuristic', color: '#9b7cff' },
  { id: 'geforce', label: 'GeForce NOW', note: 'Black · electric green', color: '#76b900' },
  { id: 'steam', label: 'Steam', note: 'Navy · ice blue', color: '#66c0f4' },
];

const NAV = [
  { label: 'Overview', icon: Monitor },
  { label: 'Stream', icon: MonitorPlay },
  { label: 'Friends', icon: Users, count: '2' },
  { label: 'Messages', icon: MessageCircle, count: '3' },
  { label: 'Groups & Voice', icon: Headphones },
  { label: 'Queue', icon: ListOrdered },
  { label: 'Settings', icon: SlidersHorizontal },
];

const FRIENDS = [
  { name: 'PixelPilot', handle: '@pixelpilot', status: 'In NEXUS party', online: true, avatar: 'P' },
  { name: 'NovaByte', handle: '@novabyte', status: 'Online', online: true, avatar: 'N' },
  { name: 'GhostMode', handle: '@ghostmode', status: 'Offline', online: false, avatar: 'G' },
  { name: 'LunarFox', handle: '@lunarfox', status: 'Away', online: false, avatar: 'L' },
];

function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem('nexus-theme') || 'nexus');
  const [page, setPage] = useState('Overview');
  const [connection, setConnection] = useState('offline');
  const [mode, setMode] = useState(() => localStorage.getItem('nexus-mode') || 'steam');
  const [quality, setQuality] = useState('720p');
  const [fps, setFps] = useState('30 FPS');
  const [profile, setProfile] = useState('Eco');
  const [themeMenu, setThemeMenu] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const [voiceJoined, setVoiceJoined] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [queueJoined, setQueueJoined] = useState(false);
  const [queuePosition, setQueuePosition] = useState(3);
  const [message, setMessage] = useState('');
  const [messages, setMessages] = useState([
    { from: 'PixelPilot', text: 'Anyone up for a game later?', time: '12:42' },
    { from: 'You', text: 'Yep, I will join the queue.', time: '12:44' },
    { from: 'NovaByte', text: 'I can hop in voice while we wait.', time: '12:45' },
  ]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('nexus-theme', theme);
  }, [theme]);
  useEffect(() => { localStorage.setItem('nexus-mode', mode); }, [mode]);
  const activeTheme = THEMES.find(t => t.id === theme) || THEMES[0];

  const connect = () => {
    if (connection === 'online') { setConnection('offline'); return; }
    setConnection('connecting');
    // UI prototype only. Replace with authenticated backend session + host queue API.
    window.setTimeout(() => setConnection('online'), 900);
  };
  const sendMessage = (e) => {
    e.preventDefault();
    if (!message.trim()) return;
    setMessages(prev => [...prev, { from: 'You', text: message.trim(), time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }]);
    setMessage('');
  };
  const joinQueue = () => { setQueueJoined(v => !v); setQueuePosition(3); };

  const renderOverview = () => <section className="content">
    <div className="page-heading">
      <div><div className="eyebrow"><Sparkles size={13}/> YOUR SOCIAL CLOUD</div><h1>Play together.<br/><span>From anywhere.</span></h1><p>Stream your PC, meet your friends, and join the next gaming session.</p></div>
      <div className="heading-orb"><div className="orb-ring ring-one"/><div className="orb-ring ring-two"/><div className="orb-core"><Monitor size={36}/></div></div>
    </div>
    <div className="section-heading mode-heading"><div><h2>Choose your experience</h2><p>Pick what you want to stream from your PC</p></div></div>
    <div className="mode-grid">
      <button className={`mode-card ${mode === 'steam' ? 'mode-selected' : ''}`} onClick={() => setMode('steam')}><div className="mode-card-top"><div className="mode-icon steam-mode-icon"><Gamepad2 size={22}/></div><span className="mode-radio">{mode === 'steam' && <Check size={13}/>}</span></div><strong>Steam Gaming</strong><span className="mode-description">Launch Steam Big Picture, browse your live library, and jump into a game.</span><span className="mode-foot"><Store size={13}/> STEAM LIBRARY</span></button>
      <button className={`mode-card ${mode === 'pc' ? 'mode-selected' : ''}`} onClick={() => setMode('pc')}><div className="mode-card-top"><div className="mode-icon pc-mode-icon"><Monitor size={22}/></div><span className="mode-radio">{mode === 'pc' && <Check size={13}/>}</span></div><strong>Whole PC</strong><span className="mode-description">Stream your complete Windows desktop, apps, files, browser, and games.</span><span className="mode-foot"><Monitor size={13}/> FULL DESKTOP</span></button>
    </div>
    <section className="pc-card"><div className="pc-card-top"><div className="pc-ident"><div className="pc-icon"><Monitor size={21}/></div><div><strong>My Gaming PC</strong><span>{mode === 'steam' ? 'Steam Big Picture · Sunshine host' : 'Windows desktop · Sunshine host'}</span></div></div><div className={`status-pill ${connection}`}><span className="status-dot"/>{connection === 'online' ? 'ONLINE' : connection === 'connecting' ? 'CONNECTING' : 'OFFLINE'}</div></div>
      <div className="pc-visual"><div className="visual-grid"/><div className="desktop-preview"><div className="preview-top"><span/><span/><span/></div><div className="preview-content"><div className="preview-sidebar"><i/><i/><i/><i/></div><div className="preview-main"><div className="preview-line long"/><div className="preview-line short"/><div className="preview-panels"><i/><i/><i/></div></div></div></div><div className="visual-caption"><span className="visual-caption-icon"><Laptop size={15}/></span><span>{connection === 'online' ? 'Session active' : 'Your PC is waiting for connection'}</span></div></div>
      <div className="pc-card-bottom"><div className="connection-copy"><span className="connection-label">HOST ACCESS</span><strong>{connection === 'online' ? 'Host session established (prototype state)' : connection === 'connecting' ? 'Requesting host access…' : 'One active player slot · queue enabled'}</strong></div><button className={`primary-btn ${connection === 'online' ? 'disconnect-btn' : ''}`} onClick={connect} disabled={connection === 'connecting'}>{connection === 'online' ? <><Power size={17}/> Disconnect</> : connection === 'connecting' ? <><RefreshCw size={17} className="spin"/> Connecting</> : <><Power size={17}/> {mode === 'steam' ? 'Launch Steam Gaming' : 'Connect to Whole PC'}</>}</button></div><div className="demo-note">Prototype UI · real host sessions and queue enforcement must be implemented by the backend.</div>
    </section>
    <div className="section-heading"><div><h2>Your gaming circle</h2><p>Friends online and ready to connect</p></div><button className="text-btn" onClick={() => setPage('Friends')}>View friends <ArrowUpRight size={15}/></button></div>
    <div className="friend-strip">{FRIENDS.slice(0,3).map(f => <div className="friend-mini" key={f.handle}><div className={`avatar friend-avatar ${f.online?'online':''}`}>{f.avatar}</div><div><strong>{f.name}</strong><small>{f.status}</small></div><span className={`presence-dot ${f.online?'online':''}`}/></div>)}</div>
    <div className="social-cards"><button className="social-card" onClick={() => setPage('Groups & Voice')}><Headphones size={19}/><strong>Party voice chat</strong><span>Talk with your group while you wait or play.</span></button><button className="social-card" onClick={() => setPage('Queue')}><ListOrdered size={19}/><strong>Host queue</strong><span>One player at a time keeps your PC workload controlled.</span></button><button className="social-card" onClick={() => setPage('Messages')}><MessageCircle size={19}/><strong>Group messages</strong><span>Keep the conversation going between sessions.</span></button></div>
    <div className="bottom-info"><div className="info-icon"><ShieldCheck size={17}/></div><div><strong>Host access stays under your control</strong><p>Friends can chat and join voice without receiving PC access. Only the active queue holder can control the host unless you explicitly change the policy.</p></div></div>
  </section>;

  const renderStream = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow">{mode === 'steam' ? <><Gamepad2 size={13}/> STEAM GAMING MODE</> : <><MonitorPlay size={13}/> WHOLE PC MODE</>}</div><h1>{mode === 'steam' ? <>Your Steam <span>library.</span></> : <>Stream your <span>desktop.</span></>}</h1><p>Only the active host-session player can control the PC. Friends can still join party voice chat.</p></div>
    <div className="stream-frame"><div className="stream-frame-top"><span className="stream-lights"><i/><i/><i/></span><span>MY GAMING PC</span><span className={`mini-status ${connection}`}>{connection.toUpperCase()}</span></div><div className="stream-placeholder"><div className="stream-placeholder-icon">{mode === 'steam' ? <Gamepad2 size={34}/> : <MonitorPlay size={34}/>}</div><h3>{connection === 'online' ? 'Waiting for real video transport' : 'Your stream will appear here'}</h3><p>Connect the authenticated browser player to the Windows host. This preview is not a live stream.</p><button className="primary-btn" onClick={connect}><Power size={16}/>{connection === 'online' ? 'Disconnect' : 'Connect to host'}</button></div><div className="stream-controls"><span><Activity size={15}/> {mode === 'steam' ? 'Steam / game stream' : 'Desktop stream'}</span><span><Wifi size={15}/> Adaptive quality · {profile}</span><button className="icon-btn" title="Fullscreen"><Monitor size={16}/></button></div></div>
    <div className="bottom-info"><div className="info-icon"><ListOrdered size={17}/></div><div><strong>Queue protected host access</strong><p>When another user owns the active player slot, the connect action should place you in the waitlist instead of starting a second host stream.</p></div></div>
  </section>;

  const renderFriends = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow"><Users size={13}/> YOUR NETWORK</div><h1>Your <span>friends.</span></h1><p>Find people, manage requests, and see who's around.</p></div><div className="panel-card"><div className="panel-title"><div><h3>Find friends</h3><p>Search by NEXUS username</p></div><UserPlus size={19}/></div><div className="search-row"><Search size={17}/><input aria-label="Search username" placeholder="Search username…"/><button className="primary-btn compact-btn"><UserPlus size={15}/> Search</button></div></div><div className="panel-card"><div className="panel-title"><div><h3>Friends</h3><p>2 online · 4 total</p></div><span className="online-label">● 2 ONLINE</span></div><div className="people-list">{FRIENDS.map(f=><div className="person-row" key={f.handle}><div className={`avatar friend-avatar ${f.online?'online':''}`}>{f.avatar}</div><div className="person-copy"><strong>{f.name}</strong><small>{f.handle} · {f.status}</small></div><button className="secondary-btn" onClick={()=>setPage('Messages')}><MessageCircle size={14}/> Message</button></div>)}</div></div><div className="panel-card"><div className="panel-title"><div><h3>Friend requests</h3><p>Requests will appear here</p></div><span className="count-chip">2 pending</span></div><div className="empty-inline">Connect the friends API to load real incoming and outgoing requests.</div></div></section>;

  const renderMessages = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow"><MessageCircle size={13}/> SOCIAL</div><h1>Chat with your <span>crew.</span></h1><p>Private conversations and group chats in one place.</p></div><div className="chat-layout"><aside className="chat-list panel-card"><div className="panel-title"><h3>Conversations</h3><button className="icon-btn"><Plus size={16}/></button></div><div className="chat-person selected"><div className="avatar friend-avatar online">P</div><div><strong>PixelPilot</strong><small>Anyone up for a game later?</small></div><span className="unread">2</span></div><div className="chat-person"><div className="avatar friend-avatar online">N</div><div><strong>NovaByte</strong><small>Let's use voice chat</small></div></div><div className="chat-person"><div className="avatar group-avatar">GG</div><div><strong>Friday Night Squad</strong><small>Group · 4 members</small></div></div></aside><div className="chat-window panel-card"><div className="chat-header"><div className="avatar friend-avatar online">P</div><div><strong>PixelPilot</strong><small>Online</small></div><button className="icon-btn" onClick={()=>setPage('Groups & Voice')}><Headphones size={16}/></button></div><div className="chat-messages">{messages.map((m,i)=><div className={`chat-bubble ${m.from==='You'?'mine':''}`} key={i}><small>{m.from} · {m.time}</small><p>{m.text}</p></div>)}</div><form className="chat-compose" onSubmit={sendMessage}><input value={message} onChange={e=>setMessage(e.target.value)} placeholder="Write a message…" aria-label="Message"/><button className="primary-btn compact-btn" type="submit"><Send size={15}/></button></form><div className="prototype-hint">Local preview only · Claude must connect persistent, authorized real-time messaging.</div></div></div></section>;

  const renderGroups = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow"><Headphones size={13}/> PARTY SPACE</div><h1>Hang out in <span>voice.</span></h1><p>Join a party voice room to talk while gaming or waiting for your PC slot.</p></div><div className="voice-layout"><div className="panel-card voice-room"><div className="voice-room-banner"><div className="voice-room-icon"><Headphones size={25}/></div><div><span className="eyebrow">GROUP VOICE CHANNEL</span><h2>Friday Night Squad</h2><p>4 members · 2 currently connected</p></div><span className="live-chip">VOICE ROOM</span></div><div className="voice-members">{['You','PixelPilot','NovaByte','GhostMode'].map((n,i)=><div className="voice-member" key={n}><div className={`avatar friend-avatar ${i<3?'online':''}`}>{n[0]}</div><div><strong>{n}</strong><small>{i===0?(muted?'Muted':'You'):i===1?'Speaking recently':i===2?'Connected':'Not connected'}</small></div><span className="voice-level">{i===1?'•••':''}</span></div>)}</div><div className="voice-controls"><button className={`voice-control ${muted?'toggled':''}`} onClick={()=>setMuted(v=>!v)}>{muted?<MicOff size={17}/>:<Mic size={17}/>}<span>{muted?'Unmute':'Mute'}</span></button><button className={`voice-control ${deafened?'toggled':''}`} onClick={()=>setDeafened(v=>!v)}>{deafened?<VolumeX size={17}/>:<Volume2 size={17}/>}<span>{deafened?'Undeafen':'Deafen'}</span></button><button className={`primary-btn ${voiceJoined?'disconnect-btn':''}`} onClick={()=>setVoiceJoined(v=>!v)}>{voiceJoined?'Leave voice':'Join voice chat'}</button></div><div className="prototype-hint">Voice controls are UI previews. Real voice requires WebRTC audio, signaling, TURN support and preferably an SFU; voice should not run through the gaming PC.</div></div><div className="panel-card group-side"><div className="panel-title"><div><h3>Your groups</h3><p>Chats and gaming parties</p></div><button className="icon-btn"><Plus size={16}/></button></div><div className="group-item selected"><div className="group-avatar">FG</div><div><strong>Friday Night Squad</strong><small>4 members · voice room</small></div></div><div className="group-item"><div className="group-avatar blue">RL</div><div><strong>Rocket League Crew</strong><small>6 members · group chat</small></div></div><button className="secondary-btn full-btn"><Plus size={14}/> Create group</button></div></div></section>;

  const renderQueue = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow"><ListOrdered size={13}/> FAIR HOST ACCESS</div><h1>Gaming <span>queue.</span></h1><p>Your PC has one active player slot. Friends can wait in line while voice chat stays available.</p></div><div className="queue-status-card"><div className="queue-status-top"><div><span className="eyebrow">MY GAMING PC · PLAYER SLOT</span><h2>One player at a time</h2><p>Prevents multiple game streams from competing for CPU, GPU, memory and encoder resources.</p></div><span className="slot-badge free">SLOT AVAILABLE</span></div><div className="slot-visual"><div className="slot-icon"><Gamepad2 size={24}/></div><div><strong>Active player slot</strong><small>{queueJoined?'You are waiting for your turn.':'No active player in this prototype view.'}</small></div></div><div className="queue-actions"><button className="primary-btn" onClick={joinQueue}>{queueJoined?'Leave queue':'Join player queue'}</button><button className="secondary-btn" onClick={()=>setPage('Groups & Voice')}><Headphones size={15}/> Join party voice</button></div></div><div className="panel-card"><div className="panel-title"><div><h3>Waiting list</h3><p>First in, first served · host-controlled priority rules</p></div><span className="count-chip">{queueJoined?'3 people':'2 people'}</span></div><div className="queue-list"><div className="queue-entry active-entry"><span className="queue-number">1</span><div className="avatar friend-avatar online">P</div><div className="person-copy"><strong>PixelPilot</strong><small>Waiting for host slot</small></div><span className="queue-state">Next up</span></div><div className="queue-entry"><span className="queue-number">2</span><div className="avatar friend-avatar online">N</div><div className="person-copy"><strong>NovaByte</strong><small>In party voice</small></div><span className="queue-state">Waiting</span></div>{queueJoined&&<div className="queue-entry you-entry"><span className="queue-number">3</span><div className="avatar">Y</div><div className="person-copy"><strong>You</strong><small>Your place is reserved in this local preview</small></div><span className="queue-state">Your turn later</span></div>}</div></div><div className="bottom-info"><div className="info-icon"><ShieldCheck size={17}/></div><div><strong>Queue enforcement belongs on the server</strong><p>Backend must use an atomic host lock/lease so only one active gameplay session can own the PC. A disconnect timeout releases the slot safely; the next user receives an expiring offer and must accept before the host switches users.</p></div></div></section>;

  const renderSettings = () => <section className="content subpage"><div className="subpage-heading"><div className="eyebrow"><Settings2 size={13}/> PREFERENCES</div><h1>Make NEXUS <span>yours.</span></h1><p>Account, privacy, voice, performance and appearance settings.</p></div><div className="settings-card"><div className="settings-title"><div><h3>Client performance</h3><p>Recommended profile for Chromebook and low-end devices</p></div><Gauge size={19}/></div><div className="choice-grid">{['Eco','Balanced','Quality'].map(v=><button key={v} className={`choice ${profile===v?'chosen':''}`} onClick={()=>setProfile(v)}>{v}{profile===v&&<Check size={14}/>}</button>)}</div><div className="settings-divider"/><div className="settings-title"><div><h3>Video quality</h3><p>Preferred resolution for new sessions</p></div><MonitorPlay size={19}/></div><div className="choice-grid">{['480p','720p','1080p','1440p','4K'].map(v=><button key={v} className={`choice ${quality===v?'chosen':''}`} onClick={()=>setQuality(v)}>{v}{quality===v&&<Check size={14}/>}</button>)}</div><div className="settings-divider"/><div className="settings-title"><div><h3>Frame rate</h3><p>Target frames per second</p></div><Gauge size={19}/></div><div className="choice-grid">{['30 FPS','60 FPS','120 FPS'].map(v=><button key={v} className={`choice ${fps===v?'chosen':''}`} onClick={()=>setFps(v)}>{v}{fps===v&&<Check size={14}/>}</button>)}</div></div><div className="settings-card"><div className="settings-title"><div><h3>Appearance</h3><p>Choose a NEXUS theme</p></div><Sparkles size={19}/></div><div className="theme-cards">{THEMES.map(t=><button key={t.id} className={`theme-card ${theme===t.id?'chosen':''}`} onClick={()=>setTheme(t.id)}><span className={`theme-preview ${t.id}`}><i/><i/><i/></span><strong>{t.label}</strong><small>{t.note}</small>{theme===t.id&&<span className="theme-check"><Check size={13}/></span>}</button>)}</div></div><div className="panel-card"><div className="panel-title"><div><h3>Account & privacy</h3><p>These controls will be backed by your NEXUS account.</p></div><ShieldCheck size={19}/></div><div className="settings-row"><span>Online status visibility</span><strong>Friends only</strong></div><div className="settings-row"><span>Game activity sharing</span><strong>Off until enabled</strong></div><div className="settings-row"><span>Host access from friends</span><strong>Explicit approval required</strong></div><div className="settings-row"><span>Host player slots</span><strong>1 concurrent player</strong></div></div></section>;

  const pageContent = {
    Overview: renderOverview, Stream: renderStream, Friends: renderFriends,
    Messages: renderMessages, 'Groups & Voice': renderGroups, Queue: renderQueue, Settings: renderSettings
  };

  return <div className="app-shell">
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Command size={21} strokeWidth={2.4}/></div><div><div className="brand-name">NEXUS</div><div className="brand-sub">SOCIAL CLOUD GAMING</div></div><button className="icon-btn mobile-close" onClick={()=>setMobileNav(false)} aria-label="Close menu"><X size={18}/></button></div>
      <div className="workspace-label">YOUR SPACE</div><nav className="nav-list">{NAV.map(({label,icon:Icon,count})=><button key={label} className={`nav-item ${page===label?'active':''}`} onClick={()=>{setPage(label);setMobileNav(false);}}><Icon size={18}/><span>{label}</span>{count&&<span className="nav-count">{count}</span>}{label==='Stream'&&<span className="nav-live-dot"/>}</button>)}</nav>
      <div className="sidebar-bottom"><div className="secure-card"><div className="secure-icon"><ShieldCheck size={17}/></div><div><strong>One player slot</strong><span>Queue protects your PC</span></div></div><button className="nav-item muted" onClick={()=>setPage('Settings')}><CircleHelp size={18}/><span>Help & settings</span></button><div className="profile-row"><div className="avatar">Y</div><div className="profile-copy"><strong>Your profile</strong><span>Signed-in preview</span></div><MoreHorizontal size={18}/></div></div>
    </aside>
    <main className="main-area"><header className="topbar"><button className="icon-btn mobile-menu" onClick={()=>setMobileNav(true)} aria-label="Open menu"><Command size={19}/></button><div className="breadcrumb"><span>NEXUS</span><span className="crumb-slash">/</span><strong>{page}</strong></div><div className="top-actions"><button className="icon-btn notification-btn" aria-label="Notifications" onClick={()=>setPage('Friends')}><Bell size={17}/></button><div className="theme-wrap"><button className="theme-trigger" onClick={()=>setThemeMenu(!themeMenu)} aria-expanded={themeMenu}><span className="theme-swatch" style={{'--swatch':activeTheme.color}}/><span className="theme-trigger-label">{activeTheme.label}</span><ChevronDown size={15}/></button>{themeMenu&&<div className="theme-menu"><div className="theme-menu-title">APPEARANCE</div>{THEMES.map(t=><button key={t.id} className={`theme-option ${theme===t.id?'selected':''}`} onClick={()=>{setTheme(t.id);setThemeMenu(false);}}><span className="theme-swatch" style={{'--swatch':t.color}}/><span className="theme-option-copy"><strong>{t.label}</strong><small>{t.note}</small></span>{theme===t.id&&<Check size={16}/>}</button>)}</div>}</div></div></header>
      {pageContent[page]()}
      <footer className="footer"><span>© 2026 NEXUS</span><span>SOCIAL CLOUD GAMING <i/> BUILT FOR YOUR DEVICES</span></footer>
    </main>
  </div>;
}

export default App;
