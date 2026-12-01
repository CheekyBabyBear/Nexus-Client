import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MessageCircle, Send, ImagePlus, Smile, Trash2, BellOff, Bell, Users, PartyPopper, ArrowLeft, Check, CheckCheck, Phone, PhoneOff } from 'lucide-react';
import { del, get, patch, post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { useVoice } from '../voice/VoiceContext.jsx';
import { Avatar, Empty, Spinner, clock, statusLabel, timeAgo } from '../components/ui.jsx';

const EMOJI = ['😀', '😂', '😅', '😍', '😎', '🤔', '😮', '😢', '😡', '👍', '👎', '👏', '🙏', '🔥', '🎉', '💯', '❤️', '🎮', '🕹️', '🏆', '⏳', '✅', '❌', '👀'];

export function convTitle(c) { return c.kind === 'dm' ? c.user?.displayName ?? 'Direct message' : c.group?.name ?? c.party?.name ?? 'Chat'; }
function preview(c, meId) {
  const m = c.lastMessage;
  if (!m) return c.kind === 'dm' ? statusLabel(c.user?.presence) : 'No messages yet';
  if (m.deleted) return 'Message deleted';
  if (m.hiddenBecauseBlocked) return 'Hidden message';
  const who = m.kind === 'system' ? '' : m.sender?.id === meId ? 'You: ' : c.kind !== 'dm' ? `${m.sender?.displayName}: ` : '';
  return who + (m.body || (m.image ? '📷 Photo' : ''));
}

export default function Messages({ conversationId }) {
  const n = useNexus();
  const selected = n.conversations.find(c => c.id === conversationId);
  useEffect(() => { n.markConversationOpen(conversationId ?? null); return () => n.markConversationOpen(null); }, [conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  return <section className="content subpage">
    <div className="subpage-heading"><div className="eyebrow"><MessageCircle size={13} /> SOCIAL</div><h1>Chat with your <span>crew.</span></h1><p>Direct messages with friends, and chats for your groups and parties.</p></div>
    <div className={`chat-layout ${conversationId ? 'has-selection' : ''}`}>
      <aside className="chat-list panel-card" aria-label="Conversations">
        <div className="panel-title"><h3>Conversations</h3></div>
        {n.conversations.length === 0 && <Empty icon={MessageCircle} title="No conversations">Message a friend from the Friends page, or join a group.</Empty>}
        {n.conversations.map(c => <a key={c.id} href={`#/messages/${c.id}`} className={`chat-person ${c.id === conversationId ? 'selected' : ''}`}>
          {c.kind === 'dm' ? <Avatar user={c.user} presence={c.user?.presence} /> : <span className="avatar group-avatar">{c.kind === 'party' ? <PartyPopper size={14} /> : <Users size={14} />}</span>}
          <div><strong>{convTitle(c)}</strong><small>{preview(c, n.me?.id)}</small></div>
          {c.unread > 0 && <span className={`unread ${c.muted ? 'muted-badge' : ''}`}>{c.unread > 99 ? '99+' : c.unread}</span>}
        </a>)}
      </aside>
      {selected ? <ChatWindow key={selected.id} conv={selected} /> :
        <div className="panel-card chat-window chat-empty"><Empty icon={MessageCircle} title={conversationId ? 'Conversation not found' : 'Pick a conversation'} /></div>}
    </div>
  </section>;
}

function ChatWindow({ conv }) {
  const n = useNexus();
  const [msgs, setMsgs] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [readBy, setReadBy] = useState([]);
  const [text, setText] = useState('');
  const [typing, setTyping] = useState({});
  const [emoji, setEmoji] = useState(false);
  const [uploading, setUploading] = useState(false);
  const listRef = useRef(null);
  const stick = useRef(true);
  const lastTypingSent = useRef(0);
  const fileRef = useRef(null);
  const canSend = conv.kind !== 'party' || conv.party?.status === 'open';

  const load = useCallback(async () => {
    const r = await get(`/api/conversations/${conv.id}/messages?limit=50`);
    setMsgs(r.messages); setHasMore(r.hasMore); setReadBy(r.readBy);
  }, [conv.id]);
  useEffect(() => { load().catch(e => n.toast(e.message, 'error')); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  // Mark read when the newest message is visible.
  const newestId = msgs?.filter(m => !m.pending).at(-1)?.id;
  useEffect(() => {
    if (!newestId || document.hidden) return;
    post(`/api/conversations/${conv.id}/read`, { messageId: newestId }).catch(() => {});
    n.setConversations(cs => cs.map(c => c.id === conv.id ? { ...c, unread: 0 } : c));
  }, [newestId, conv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const vis = () => { if (!document.hidden && newestId) post(`/api/conversations/${conv.id}/read`, { messageId: newestId }).catch(() => {}); };
    document.addEventListener('visibilitychange', vis);
    return () => document.removeEventListener('visibilitychange', vis);
  }, [newestId, conv.id]);

  useEffect(() => {
    const offs = [
      realtime.on('message.new', ({ message }) => {
        if (message.conversationId !== conv.id) return;
        setMsgs(ms => {
          if (!ms) return ms;
          const i = ms.findIndex(m => (message.clientId && m.clientId === message.clientId) || m.id === message.id);
          if (i >= 0) { const c = ms.slice(); c[i] = message; return c; }
          return [...ms, message];
        });
        setTyping(t => { const c = { ...t }; delete c[message.sender?.id]; return c; });
      }),
      realtime.on('message.deleted', ({ conversationId, messageId }) => {
        if (conversationId === conv.id) setMsgs(ms => ms?.map(m => m.id === messageId ? { ...m, deleted: true, body: null, image: null } : m));
      }),
      realtime.on('typing', ({ conversationId, userId, typing: on, ttlMs }) => {
        if (conversationId !== conv.id) return;
        setTyping(t => { const c = { ...t }; if (on) c[userId] = Date.now() + (ttlMs ?? 6000); else delete c[userId]; return c; });
      }),
      realtime.on('receipt', ({ conversationId, userId, messageId }) => {
        if (conversationId === conv.id) setReadBy(rs => [...rs.filter(r => r.userId !== userId), { userId, messageId }]);
      }),
      realtime.on('open', () => load().catch(() => {})),
    ];
    const t = setInterval(() => setTyping(ty => { const now = Date.now(); const c = Object.fromEntries(Object.entries(ty).filter(([, exp]) => exp > now)); return Object.keys(c).length === Object.keys(ty).length ? ty : c; }), 1500);
    return () => { offs.forEach(f => f()); clearInterval(t); };
  }, [conv.id, load]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs]);
  const onScroll = async () => {
    const el = listRef.current;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (el.scrollTop < 40 && hasMore && msgs?.length) {
      setHasMore(false);
      const prevH = el.scrollHeight;
      const r = await get(`/api/conversations/${conv.id}/messages?limit=50&before=${msgs.find(m => !m.pending).id}`);
      setMsgs(ms => [...r.messages, ...ms]); setHasMore(r.hasMore);
      requestAnimationFrame(() => { el.scrollTop = el.scrollHeight - prevH; });
    }
  };

  const send = async (e) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body) return;
    const clientId = crypto.randomUUID?.() ?? String(Math.random()).slice(2);
    setText(''); setEmoji(false); stick.current = true;
    setMsgs(ms => [...(ms ?? []), { id: `p-${clientId}`, clientId, pending: true, body, sender: n.me, createdAt: new Date().toISOString(), kind: 'text' }]);
    realtime.send('typing', { conversationId: conv.id, typing: false }).catch(() => {});
    try {
      try { await realtime.send('message.send', { conversationId: conv.id, body, clientId }); }
      catch (err) { if (err.code) throw err; await post(`/api/conversations/${conv.id}/messages`, { body, clientId }).then(r => setMsgs(ms => ms.map(m => m.clientId === clientId ? r.message : m))); }
    } catch (err) {
      setMsgs(ms => ms.map(m => m.clientId === clientId ? { ...m, pending: false, failed: err.message } : m));
    }
  };
  const onType = (v) => {
    setText(v);
    const now = Date.now();
    if (v && now - lastTypingSent.current > 3000) { lastTypingSent.current = now; realtime.send('typing', { conversationId: conv.id, typing: true }).catch(() => {}); }
  };
  const upload = async (file) => {
    if (!file) return;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) { n.toast('Only PNG, JPEG, GIF or WebP images.', 'error'); return; }
    if (file.size > 5 * 1024 * 1024) { n.toast('Images must be 5 MB or smaller.', 'error'); return; }
    const fd = new FormData(); fd.append('file', file);
    setUploading(true); stick.current = true;
    try { await post(`/api/conversations/${conv.id}/images`, fd); } catch (e) { n.toast(e.message, 'error'); } finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const remove = async (m) => { try { await del(`/api/messages/${m.id}`); } catch (e) { n.toast(e.message, 'error'); } };
  const toggleMute = async () => { try { await patch(`/api/conversations/${conv.id}`, { muted: !conv.muted }); n.loadConversations(); } catch (e) { n.toast(e.message, 'error'); } };

  const typingNames = Object.keys(typing).map(id => conv.kind === 'dm' ? conv.user?.displayName : msgs?.find(m => m.sender?.id === id)?.sender?.displayName).filter(Boolean);
  const myLastId = useMemo(() => msgs?.filter(m => m.sender?.id === n.me?.id && !m.pending).at(-1)?.id, [msgs, n.me?.id]);
  const seen = myLastId && readBy.some(r => r.messageId >= myLastId);

  return <div className="panel-card chat-window">
    <div className="chat-header">
      <a href="#/messages" className="icon-btn chat-back" aria-label="Back to conversations"><ArrowLeft size={16} /></a>
      {conv.kind === 'dm' ? <Avatar user={conv.user} presence={conv.user?.presence} /> : <span className="avatar group-avatar"><Users size={14} /></span>}
      <div><strong>{convTitle(conv)}</strong><small>{conv.kind === 'dm' ? statusLabel(conv.user?.presence) : conv.kind === 'party' ? (conv.party?.status === 'open' ? 'Party chat' : 'Party ended') : 'Group chat'}</small></div>
      {conv.kind === 'dm' && <CallButton conv={conv} />}
      <button className="icon-btn" onClick={toggleMute} aria-label={conv.muted ? 'Unmute notifications' : 'Mute notifications'} title={conv.muted ? 'Unmute' : 'Mute'}>{conv.muted ? <BellOff size={15} /> : <Bell size={15} />}</button>
    </div>
    <div className="chat-messages" ref={listRef} onScroll={onScroll} aria-live="polite">
      {!msgs && <Spinner />}
      {msgs?.length === 0 && <p className="muted small center">Say hi 👋</p>}
      {msgs?.map((m, i) => {
        if (m.kind === 'system') return <div key={m.id} className="chat-system">{m.body} · {timeAgo(m.createdAt)}</div>;
        const mine = m.sender?.id === n.me?.id;
        const showName = !mine && conv.kind !== 'dm' && msgs[i - 1]?.sender?.id !== m.sender?.id;
        return <div key={m.id} className={`chat-bubble ${mine ? 'mine' : ''} ${m.failed ? 'failed' : ''}`}>
          {showName && <small className="chat-name">{m.sender?.displayName}</small>}
          {m.deleted ? <p className="muted"><em>Message deleted</em></p> : m.hiddenBecauseBlocked ? <p className="muted"><em>Hidden (blocked user)</em></p> : <>
            {m.body && <p>{m.body}</p>}
            {m.image && <a href={m.image.url} target="_blank" rel="noopener noreferrer"><img className="chat-image" src={m.image.url} alt="Shared image" width={m.image.width} height={m.image.height} loading="lazy" /></a>}
          </>}
          <small className="chat-meta">{m.pending ? 'Sending…' : m.failed ? `Not sent: ${m.failed}` : clock(m.createdAt)}
            {mine && m.id === myLastId && conv.kind === 'dm' && (seen ? <CheckCheck size={11} aria-label="Seen" /> : <Check size={11} aria-label="Sent" />)}
            {mine && !m.deleted && !m.pending && !m.failed && <button className="msg-del" onClick={() => remove(m)} aria-label="Delete message"><Trash2 size={11} /></button>}
          </small>
        </div>;
      })}
    </div>
    <div className="typing-line" aria-live="polite">{typingNames.length ? `${typingNames.join(', ')} ${typingNames.length > 1 ? 'are' : 'is'} typing…` : ''}</div>
    {canSend ? <form className="chat-compose" onSubmit={send}>
      <div className="emoji-wrap">
        <button type="button" className="icon-btn" onClick={() => setEmoji(e => !e)} aria-label="Emoji" aria-expanded={emoji}><Smile size={16} /></button>
        {emoji && <div className="emoji-pop">{EMOJI.map(x => <button type="button" key={x} onClick={() => setText(t => t + x)}>{x}</button>)}</div>}
      </div>
      <button type="button" className="icon-btn" onClick={() => fileRef.current?.click()} aria-label="Send an image" disabled={uploading}>{uploading ? <Spinner size={14} /> : <ImagePlus size={16} />}</button>
      <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={e => upload(e.target.files[0])} />
      <input value={text} onChange={e => onType(e.target.value)} placeholder="Write a message" maxLength={4000} aria-label="Message" onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) send(e); }} />
      <button className="primary-btn compact-btn" type="submit" disabled={!text.trim()} aria-label="Send"><Send size={14} /></button>
    </form> : <div className="chat-compose disabled">This party has ended. The chat is read-only.</div>}
  </div>;
}

/** Start (or hang up) a private voice call with the friend in this DM. */
function CallButton({ conv }) {
  const n = useNexus();
  const v = useVoice();
  const [busy, setBusy] = useState(false);
  const room = `dm:${conv.id}`;
  const inCall = v.state.room === room && !['idle', 'disconnected'].includes(v.state.status);
  const click = async () => {
    setBusy(true);
    try { if (inCall) await v.leave(); else await v.startCall(conv); }
    catch (e) { n.toast(e.message, 'error'); }
    finally { setBusy(false); }
  };
  return <button className={`icon-btn call-btn ${inCall ? 'in-call' : ''}`} onClick={click} disabled={busy}
    aria-label={inCall ? 'Hang up' : `Call ${conv.user?.displayName ?? ''}`.trim()} title={inCall ? 'Hang up' : 'Voice call'}>
    {inCall ? <PhoneOff size={15} /> : <Phone size={15} />}
  </button>;
}
