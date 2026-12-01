import React, { useEffect, useState } from 'react';
import { Headphones, Users, PartyPopper, Plus, Mic, MicOff, PhoneCall, PhoneOff, MessageCircle, UserPlus, Crown, Shield, MoreHorizontal, LogOut, Trash2, VolumeX, UserX } from 'lucide-react';
import { del, get, patch, post } from '../api/client.js';
import { useNexus } from '../app/store.jsx';
import { useVoice, userOf } from '../voice/VoiceContext.jsx';
import { Avatar, Button, Confirm, Empty, Field, Modal, Spinner, statusLabel } from '../components/ui.jsx';

const kindOf = (id, n) => n.groups.some(g => g.id === id) ? 'groups' : n.parties.some(p => p.id === id) ? 'parties' : null;

export default function Groups({ selected }) {
  const n = useNexus();
  const [create, setCreate] = useState(null);
  const sel = selected ?? n.groups[0]?.id ?? n.parties[0]?.id;
  const kind = sel ? kindOf(sel, n) : null;

  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><Headphones size={13} /> PARTY SPACE</div><h1>Hang out in <span>voice.</span></h1><p>Groups are your long-term crews. Parties are for tonight's session. Both have chat and voice, and voice keeps working while you wait for a PC.</p></div>
    <div className="groups-layout">
      <aside className="panel-card group-side">
        <div className="panel-title"><h3>Groups</h3><button className="icon-btn" aria-label="Create group" onClick={() => setCreate('group')}><Plus size={15} /></button></div>
        {n.groups.length === 0 && <p className="muted small">No groups yet.</p>}
        {n.groups.map(g => <a key={g.id} href={`#/groups/${g.id}`} className={`group-item ${g.id === sel ? 'selected' : ''}`}>
          <span className="avatar group-avatar">{g.avatarUrl ? <img className="avatar-img" src={g.avatarUrl} alt="" /> : <Users size={14} />}</span>
          <div><strong>{g.name}</strong><small>{g.voice?.participants?.length ? `${g.voice.participants.length} in voice` : `${g.memberCount ?? g.members?.length ?? ''} members`}</small></div>
        </a>)}
        <div className="panel-title mt"><h3>Parties</h3><button className="icon-btn" aria-label="Start a party" onClick={() => setCreate('party')}><Plus size={15} /></button></div>
        {n.parties.length === 0 && <p className="muted small">No open parties.</p>}
        {n.parties.map(p => <a key={p.id} href={`#/groups/${p.id}`} className={`group-item ${p.id === sel ? 'selected' : ''}`}>
          <span className="avatar group-avatar"><PartyPopper size={14} /></span>
          <div><strong>{p.name}</strong><small>{p.status === 'open' ? (p.voice?.participants?.length ? `${p.voice.participants.length} in voice` : `${p.members.length} members`) : 'Ended'}</small></div>
        </a>)}
      </aside>
      {sel && kind ? <RoomDetail key={sel} id={sel} kind={kind} /> : <div className="panel-card"><Empty icon={Headphones} title="Create a group or start a party">Add friends, then hop into voice together.</Empty></div>}
    </div>
    {create && <CreateModal kind={create} onClose={() => setCreate(null)} />}
  </section>;
}

function CreateModal({ kind, onClose }) {
  const n = useNexus();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      const r = await post(kind === 'group' ? '/api/groups' : '/api/parties', { name: name.trim() });
      await n.loadGroups(); onClose(); location.hash = `#/groups/${(r.group ?? r.party).id}`;
    } catch (x) { n.toast(x.message, 'error'); setBusy(false); }
  };
  return <Modal title={kind === 'group' ? 'Create a group' : 'Start a party'} onClose={onClose}>
    <form onSubmit={submit}><Field label="Name"><input value={name} onChange={e => setName(e.target.value)} required maxLength={50} /></Field>
      <div className="modal-actions"><Button kind="secondary" type="button" onClick={onClose}>Cancel</Button><Button busy={busy} type="submit">Create</Button></div></form>
  </Modal>;
}

function RoomDetail({ id, kind }) {
  const n = useNexus();
  const voice = useVoice();
  const [room, setRoom] = useState(null);
  const [invite, setInvite] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const base = `/api/${kind}/${id}`;
  const load = () => get(base).then(r => setRoom(r.group ?? r.party), e => n.toast(e.message, 'error'));
  const listItem = (kind === 'groups' ? n.groups : n.parties).find(x => x.id === id);
  useEffect(() => { load(); }, [id, listItem?.voice?.participants?.length, listItem?.memberCount]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!room) return <div className="panel-card"><Spinner /></div>;

  const isAdmin = room.myRole === 'owner' || room.myRole === 'admin';
  const canInvite = isAdmin || room.membersCanInvite;
  const open = kind === 'groups' || room.status === 'open';
  const inThisRoom = voice.state.room === room.voiceRoom && ['connecting', 'connected', 'reconnecting'].includes(voice.state.status);
  const serverParticipants = room.voice?.participants ?? [];
  const live = inThisRoom ? voice.state.participants : null;

  const act = async (fn, msg) => { try { await fn(); if (msg) n.toast(msg, 'good'); await Promise.all([load(), n.loadGroups()]); } catch (e) { n.toast(e.message, 'error'); } };
  const memberMenu = (m) => {
    const out = [];
    if (room.myRole === 'owner' && m.role !== 'owner') {
      out.push(m.role === 'admin' ? ['Make member', () => act(() => patch(`${base}/members/${m.id}`, { role: 'member' }))] : ['Make admin', () => act(() => patch(`${base}/members/${m.id}`, { role: 'admin' }))]);
      if (kind === 'groups') out.push(['Transfer ownership', () => setConfirm({ type: 'transfer', m })]);
    }
    if (isAdmin && m.role !== 'owner' && m.id !== n.me.id && (room.myRole === 'owner' || m.role === 'member')) out.push(['Remove from ' + (kind === 'groups' ? 'group' : 'party'), () => setConfirm({ type: 'kick', m })]);
    return out;
  };

  return <div className="room-detail">
    <div className="panel-card voice-room">
      <div className="voice-room-banner">
        <div className="voice-room-icon">{kind === 'groups' ? <Users size={20} /> : <PartyPopper size={20} />}</div>
        <div className="grow"><h3>{room.name}</h3><p className="muted small">{kind === 'groups' ? 'Group' : room.status === 'open' ? 'Party' : 'Party ended'} · you are {room.myRole}</p></div>
        <a className="secondary-btn" href={`#/messages/${room.conversationId}`}><MessageCircle size={13} /> Chat</a>
      </div>
      <div className="voice-section">
        <div className="panel-title"><div><h3>Voice</h3><p>{(live ?? serverParticipants).length} connected</p></div>
          {open && (inThisRoom ? <Button kind="danger" onClick={voice.leave}><PhoneOff size={14} /> Leave voice</Button> :
            <Button onClick={() => voice.join(room.voiceRoom, room.name)}><PhoneCall size={14} /> Join voice</Button>)}
        </div>
        <div className="voice-members">
          {(live ?? serverParticipants).length === 0 && <p className="muted small">Nobody is in voice. Jump in, others get a heads-up in the group.</p>}
          {live ? live.map(p => <VoiceMember key={p.identity} p={p} user={userOf(p, n)} canModerate={isAdmin && !p.isLocal} room={room.voiceRoom} />) :
            serverParticipants.map(p => <div key={p.userId ?? p.id} className="voice-member"><Avatar user={p.user ?? p} size={34} /><strong>{(p.user ?? p).displayName}</strong>{p.muted && <MicOff size={12} />}</div>)}
        </div>
        {inThisRoom && voice.state.micError && <p className="form-error small">{voice.state.micError.message}</p>}
      </div>
    </div>

    <div className="panel-card">
      <div className="panel-title"><div><h3>Members</h3><p>{room.members.length}</p></div>{open && canInvite && <Button kind="secondary" onClick={() => setInvite(true)}><UserPlus size={13} /> Add friends</Button>}</div>
      {room.members.map(m => <div className="person-row" key={m.id}>
        <Avatar user={m} presence={m.presence} /><div className="grow"><strong>{m.displayName} {m.role === 'owner' ? <Crown size={11} className="role-ico" aria-label="Owner" /> : m.role === 'admin' ? <Shield size={11} className="role-ico" aria-label="Admin" /> : null}</strong><small>{statusLabel(m.presence)}</small></div>
        <RowMenu items={memberMenu(m)} label={`Actions for ${m.displayName}`} />
      </div>)}
      <div className="settings-divider" />
      <div className="row-actions">
        {kind === 'groups' && room.myRole === 'owner' && <Button kind="secondary" onClick={() => setConfirm({ type: 'delete' })}><Trash2 size={13} /> Delete group</Button>}
        {kind === 'parties' && room.myRole === 'owner' && room.status === 'open' && <Button kind="secondary" onClick={() => setConfirm({ type: 'close' })}>End party</Button>}
        {!(kind === 'groups' && room.myRole === 'owner' && room.members.length === 1) && <Button kind="secondary" onClick={() => setConfirm({ type: 'leave' })}><LogOut size={13} /> Leave</Button>}
      </div>
    </div>

    {invite && <AddFriendsModal room={room} kind={kind} onClose={() => setInvite(false)} />}
    {confirm?.type === 'kick' && <Confirm title={`Remove ${confirm.m.displayName}?`} danger confirmLabel="Remove" onClose={() => setConfirm(null)} onConfirm={() => act(() => del(`${base}/members/${confirm.m.id}`), 'Removed')}>They lose access to the chat and voice room.</Confirm>}
    {confirm?.type === 'transfer' && <Confirm title={`Make ${confirm.m.displayName} the owner?`} confirmLabel="Transfer" onClose={() => setConfirm(null)} onConfirm={() => act(() => post(`${base}/transfer`, { userId: confirm.m.id }), 'Ownership transferred')}>You will become an admin.</Confirm>}
    {confirm?.type === 'leave' && <Confirm title={`Leave ${room.name}?`} danger confirmLabel="Leave" onClose={() => setConfirm(null)} onConfirm={async () => { if (inThisRoom) await voice.leave(); await act(() => post(`${base}/leave`)); location.hash = '#/groups'; }}>{room.myRole === 'owner' ? 'Ownership passes to the longest-standing admin or member.' : 'A friend can add you back later.'}</Confirm>}
    {confirm?.type === 'delete' && <Confirm title={`Delete ${room.name}?`} danger confirmLabel="Delete" onClose={() => setConfirm(null)} onConfirm={async () => { await act(() => del(base), 'Group deleted'); location.hash = '#/groups'; }}>The chat history and voice room are removed for everyone. This cannot be undone.</Confirm>}
    {confirm?.type === 'close' && <Confirm title="End this party?" confirmLabel="End party" onClose={() => setConfirm(null)} onConfirm={() => act(() => post(`${base}/close`), 'Party ended')}>Everyone is disconnected from voice and the chat becomes read-only.</Confirm>}
  </div>;
}

function VoiceMember({ p, user, canModerate, room }) {
  const n = useNexus();
  const items = canModerate ? [
    ['Mute for everyone', () => post(`/api/voice/rooms/${encodeURIComponent(room)}/mute`, { userId: p.identity }).then(() => n.toast('Muted', 'good'), e => n.toast(e.message, 'error'))],
    ['Remove from voice', () => post(`/api/voice/rooms/${encodeURIComponent(room)}/remove`, { userId: p.identity }).then(() => n.toast('Removed from voice', 'good'), e => n.toast(e.message, 'error'))],
  ] : [];
  return <div className={`voice-member ${p.speaking ? 'speaking' : ''}`}>
    <Avatar user={user} size={34} /><strong>{user.displayName}{p.isLocal ? ' (you)' : ''}</strong>
    <span className="voice-icons">{p.muted ? <MicOff size={12} aria-label="Muted" /> : <Mic size={12} aria-label="Unmuted" />}{p.blocked && <VolumeX size={12} aria-label="Blocked" />}</span>
    {items.length > 0 && <RowMenu items={items} label={`Moderate ${user.displayName}`} />}
  </div>;
}

export function RowMenu({ items, label }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return <div className="row-menu">
    <button className="icon-btn" aria-label={label} aria-expanded={open} onClick={() => setOpen(o => !o)} onBlur={() => setTimeout(() => setOpen(false), 150)}><MoreHorizontal size={15} /></button>
    {open && <div className="row-menu-pop" role="menu">{items.map(([t, fn]) => <button key={t} role="menuitem" onMouseDown={e => e.preventDefault()} onClick={() => { setOpen(false); fn(); }}>{t}</button>)}</div>}
  </div>;
}

/** Friends are added straight in, no invite to accept. They can leave whenever they like. */
function AddFriendsModal({ room, kind, onClose }) {
  const n = useNexus();
  const [added, setAdded] = useState(new Set());
  const memberIds = new Set(room.members.map(m => m.id));
  const candidates = n.friends.friends.filter(f => !memberIds.has(f.id) || added.has(f.id));
  const add = async (f) => {
    try { await post(`/api/${kind}/${room.id}/members`, { userId: f.id }); setAdded(s => new Set(s).add(f.id)); }
    catch (e) { n.toast(e.message, 'error'); }
  };
  return <Modal title={`Add friends to ${room.name}`} onClose={onClose}>
    {candidates.length === 0 ? <Empty icon={UserX} title="No friends to add">Everyone you're friends with is already here.</Empty> :
      candidates.map(f => <div className="person-row" key={f.id}><Avatar user={f} presence={f.presence} /><div className="grow"><strong>{f.displayName}</strong><small>@{f.username}</small></div>
        {added.has(f.id) ? <span className="chip">Added</span> : <Button kind="secondary" onClick={() => add(f)}>Add</Button>}</div>)}
  </Modal>;
}
