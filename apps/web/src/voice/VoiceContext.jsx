import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Headphones, HeadphoneOff, PhoneOff, Loader2, AlertTriangle } from 'lucide-react';
import { post } from '../api/client.js';
import { realtime } from '../api/realtime.js';
import { useNexus } from '../app/store.jsx';
import { Avatar } from '../components/ui.jsx';

// livekit-client is only downloaded when someone actually joins voice (keeps the first load light on Chromebooks).
const Ctx = createContext(null);
export const useVoice = () => useContext(Ctx);
const PREFS = 'nexus.voice';
const loadPrefs = () => { try { return JSON.parse(localStorage.getItem(PREFS) || '{}'); } catch { return {}; } };
const savePrefs = (p) => { try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* ignore */ } };

export function VoiceProvider({ children }) {
  const n = useNexus();
  const vcRef = useRef(null);
  const [state, setState] = useState({ status: 'idle', participants: [] });
  const [roomName, setRoomName] = useState('');
  const [prefs, setPrefsState] = useState(loadPrefs);
  const setPrefs = (p) => { const next = { ...prefs, ...p }; setPrefsState(next); savePrefs(next); };

  const client = useCallback(async () => {
    if (vcRef.current) return vcRef.current;
    const { VoiceClient } = await import('./VoiceClient.js');
    const vc = new VoiceClient({ getToken: (room) => post('/api/voice/token', { room }) });
    vc.addEventListener('change', () => setState(vc.state));
    vcRef.current = vc;
    return vc;
  }, []);

  const join = useCallback(async (room, name) => {
    const vc = await client();
    setRoomName(name || 'Voice');
    if (prefs.speaker) vc.speakerDeviceId = prefs.speaker;
    await vc.setPushToTalk(!!n.settings?.pushToTalk);
    await vc.join(room, { micDeviceId: prefs.mic });
    if (vc.state.micError) n.toast(vc.state.micError.message, 'error');
  }, [client, prefs.mic, prefs.speaker, n]);
  const leave = useCallback(async () => { await vcRef.current?.leave(); }, []);
  const toggleMute = useCallback(() => { const vc = vcRef.current; if (vc) vc.setMuted(!vc.muted); }, []);
  const toggleDeafen = useCallback(() => { const vc = vcRef.current; if (vc) vc.setDeafened(!vc.deafened); }, []);

  // Push-to-talk follows the account setting; hold the backquote key (`) to talk.
  useEffect(() => { vcRef.current?.setPushToTalk(!!n.settings?.pushToTalk); }, [n.settings?.pushToTalk]);
  useEffect(() => {
    if (!n.settings?.pushToTalk) return;
    const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) || e.target?.isContentEditable;
    const down = (e) => { if (e.code === 'Backquote' && !typing(e)) { e.preventDefault(); vcRef.current?.setPttHeld(true); } };
    const up = (e) => { if (e.code === 'Backquote') vcRef.current?.setPttHeld(false); };
    const blur = () => vcRef.current?.setPttHeld(false);
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  }, [n.settings?.pushToTalk]);

  useEffect(() => {
    const offs = [
      realtime.on('voice.moderated', ({ room, action }) => {
        if (vcRef.current?.roomId !== room) return;
        if (action === 'muted') { vcRef.current.setMuted(true); n.toast('A moderator muted you.', 'info'); }
        if (action === 'removed') { vcRef.current.leave(); n.toast('You were removed from the voice room.', 'info'); }
      }),
      realtime.on('voice.block', ({ userId }) => vcRef.current?.setBlocked(userId, true)),
    ];
    return () => offs.forEach(f => f());
  }, [n]);
  useEffect(() => () => { vcRef.current?.leave(); }, []);

  const selectMic = async (id) => { setPrefs({ mic: id }); await vcRef.current?.selectMic(id); };
  const selectSpeaker = async (id) => { setPrefs({ speaker: id }); await vcRef.current?.selectSpeaker(id); };
  const listDevices = async () => (await import('./VoiceClient.js')).VoiceClient.listDevices();

  return <Ctx.Provider value={{ state, roomName, join, leave, toggleMute, toggleDeafen, selectMic, selectSpeaker, listDevices, prefs }}>{children}</Ctx.Provider>;
}

/** Always-visible voice controls while connected, on every page. */
export function VoiceDock() {
  const v = useVoice();
  const n = useNexus();
  const s = v.state;
  if (!s.room || s.status === 'idle' || s.status === 'disconnected') return null;
  const speaking = s.participants.filter(p => p.speaking);
  return <div className="voice-dock" role="region" aria-label="Voice controls">
    <div className="voice-dock-info">
      <span className={`voice-dot ${s.status}`} />
      <div><strong>{v.roomName}</strong><small>
        {s.status === 'connecting' ? 'Connecting…' : s.status === 'reconnecting' ? 'Reconnecting…' : s.status === 'error' ? (s.error?.message ?? 'Voice error') :
          speaking.length ? `${speaking.map(p => nameOf(p, n)).join(', ')} speaking` : `${s.participants.length} in voice${s.pushToTalk ? ' · hold ` to talk' : ''}`}
      </small></div>
      {(s.status === 'connecting' || s.status === 'reconnecting') && <Loader2 size={14} className="spin" />}
      {s.micError && <AlertTriangle size={14} className="warn-ico" aria-label={s.micError.message} />}
    </div>
    <div className="voice-dock-avatars">{s.participants.slice(0, 6).map(p => <span key={p.identity} className={`dock-av ${p.speaking ? 'speaking' : ''}`} title={nameOf(p, n)}><Avatar user={userOf(p, n)} size={24} /></span>)}</div>
    <div className="voice-controls">
      <button className={`voice-control ${s.selfMuted ? 'off' : ''}`} onClick={v.toggleMute} disabled={!!s.micError} aria-pressed={s.selfMuted} aria-label={s.selfMuted ? 'Unmute' : 'Mute'}>{s.muted ? <MicOff size={16} /> : <Mic size={16} />}</button>
      <button className={`voice-control ${s.deafened ? 'off' : ''}`} onClick={v.toggleDeafen} aria-pressed={s.deafened} aria-label={s.deafened ? 'Undeafen' : 'Deafen'}>{s.deafened ? <HeadphoneOff size={16} /> : <Headphones size={16} />}</button>
      <button className="voice-control leave" onClick={v.leave} aria-label="Leave voice"><PhoneOff size={16} /></button>
    </div>
  </div>;
}

export function userOf(p, n) {
  const md = p.metadata ?? {};
  if (p.isLocal && n.me) return n.me;
  return { id: p.identity, displayName: p.name || md.username || 'Someone', username: md.username, avatarUrl: md.avatarUrl ?? null };
}
export const nameOf = (p, n) => userOf(p, n).displayName;
