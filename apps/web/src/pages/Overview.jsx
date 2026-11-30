import React from 'react';
import { Sparkles, Monitor, Gamepad2, Headphones, ListOrdered, ArrowUpRight, ShieldCheck, Server, Users, MonitorPlay, Mail } from 'lucide-react';
import { useNexus } from '../app/store.jsx';
import { Avatar, Countdown, Empty, statusLabel } from '../components/ui.jsx';
import { hostStatusText } from './Queue.jsx';

export default function Overview() {
  const n = useNexus();
  const online = n.friends.friends.filter(f => f.presence?.status && f.presence.status !== 'offline');
  const mine = n.hosts.find(h => ['starting', 'active', 'grace'].includes(h.me?.lease?.state));
  const offer = n.hosts.find(h => h.me?.lease?.state === 'offered');
  const pendingInv = n.invitations.incoming.filter(i => i.status === 'pending');

  return <section className="content">
    <div className="page-heading">
      <div><div className="eyebrow"><Sparkles size={13} /> YOUR SOCIAL CLOUD</div><h1>Hey {n.me?.displayName},<br /><span>ready to play?</span></h1><p>Stream a PC you have access to, meet your friends, and wait your turn together in voice.</p></div>
      <div className="heading-orb" aria-hidden="true"><div className="orb-ring ring-one" /><div className="orb-ring ring-two" /><div className="orb-core"><Monitor size={36} /></div></div>
    </div>

    {offer && <a className="offer-banner" href={`#/queue/${offer.host.id}`}>
      <Gamepad2 size={20} /><div><strong>It's your turn on {offer.host.name}!</strong><span>Accept within <Countdown to={offer.me.lease.offerExpiresAt} /> or it goes to the next person.</span></div><ArrowUpRight size={16} />
    </a>}
    {mine && <a className="offer-banner live" href={`#/stream/${mine.host.id}`}>
      <MonitorPlay size={20} /><div><strong>You're playing on {mine.host.name}</strong><span>{mine.me.lease.state === 'grace' ? 'Connection lost. Come back before the grace period ends.' : 'Open the stream'}</span></div><ArrowUpRight size={16} />
    </a>}

    <div className="section-heading"><div><h2>PCs you can play</h2><p>One player at a time on each PC. Everyone else waits in a fair queue.</p></div><a className="text-btn" href="#/queue">Open queue <ArrowUpRight size={15} /></a></div>
    {n.hosts.length === 0 ? <div className="panel-card"><Empty icon={Server} title="No PCs yet">A friend who owns a gaming PC can give you access, or add your own PC in <a href="#/pcs">My PCs</a>. Being friends never gives PC access by itself.</Empty></div> :
      <div className="host-grid">{n.hosts.map(h => <a key={h.host.id} className="host-tile" href={`#/queue/${h.host.id}`}>
        <div className="pc-ident"><div className="pc-icon"><Monitor size={19} /></div><div><strong>{h.host.name}</strong><span>{h.host.isOwner ? 'Your PC' : 'Shared with you'}</span></div></div>
        <span className={`status-pill ${h.status === 'available' ? 'online' : h.status === 'offline' ? '' : 'connecting'}`}><span className="status-dot" />{hostStatusText(h)}</span>
        <small className="muted">{h.waiting.length ? `${h.waiting.length} waiting` : 'No queue'}{h.me?.position ? ` · you're #${h.me.position}` : ''}</small>
      </a>)}</div>}

    <div className="section-heading"><div><h2>Your gaming circle</h2><p>{online.length ? `${online.length} friend${online.length > 1 ? 's' : ''} online` : 'Nobody online right now'}</p></div><a className="text-btn" href="#/friends">View friends <ArrowUpRight size={15} /></a></div>
    {n.friends.friends.length === 0 ? <div className="panel-card"><Empty icon={Users} title="Add your friends">Search by username on the <a href="#/friends">Friends</a> page.</Empty></div> :
      <div className="friend-strip">{[...online, ...n.friends.friends.filter(f => !online.includes(f))].slice(0, 6).map(f => <a className="friend-mini" key={f.id} href={`#/friends?u=${f.username}`}>
        <Avatar user={f} presence={f.presence} /><div><strong>{f.displayName}</strong><small>{statusLabel(f.presence)}</small></div>
      </a>)}</div>}

    {pendingInv.length > 0 && <>
      <div className="section-heading"><div><h2>Invitations</h2><p>Waiting for your answer</p></div></div>
      <div className="panel-card">{pendingInv.slice(0, 5).map(i => <div className="person-row" key={i.id}><Avatar user={i.from} /><div className="grow"><strong>{i.title}</strong><small>from {i.from.displayName}</small></div><Mail size={15} className="muted" /></div>)}
        <p className="muted small">Open the bell to accept or decline.</p></div>
    </>}

    <div className="social-cards">
      <a className="social-card" href="#/groups"><Headphones size={19} /><strong>Group voice</strong><span>Talk with your group while you wait or play. Voice runs on NEXUS servers, never on the gaming PC.</span></a>
      <a className="social-card" href="#/queue"><ListOrdered size={19} /><strong>Fair queue</strong><span>One active player per PC, first come first served, with a timed offer when it's your turn.</span></a>
    </div>
    <div className="bottom-info"><div className="info-icon"><ShieldCheck size={17} /></div><div><strong>Owners stay in control</strong><p>Friends can chat and join voice without any PC access. Only people the owner grants access can queue, and only the active player can control the PC.</p></div></div>
  </section>;
}
