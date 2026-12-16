// Browser voice client for NEXUS group/party voice rooms.
// Media goes browser <-> LiveKit SFU (with TURN fallback). Nothing touches the gaming PC.
import {
  Room, RoomEvent, Track, ConnectionState, DisconnectReason, createLocalAudioTrack,
} from 'livekit-client';

const MIC_ERRORS = {
  NotAllowedError: { code: 'mic_denied', message: 'Microphone access was blocked. Allow it in your browser\'s site settings (the lock icon in the address bar), then try again. You can still listen.' },
  SecurityError: { code: 'mic_denied', message: 'Microphone access is blocked on this page. NEXUS must be opened over https.' },
  NotFoundError: { code: 'no_mic', message: 'No microphone was found. Plug one in or pick another device. You can still listen.' },
  OverconstrainedError: { code: 'no_mic', message: 'The selected microphone is not available. Pick another device.' },
  NotReadableError: { code: 'mic_busy', message: 'Your microphone is being used by another app or tab. Close it and try again.' },
  AbortError: { code: 'mic_busy', message: 'The microphone could not be started. Try again.' },
};

export function describeMicError(err) {
  return MIC_ERRORS[err?.name] ?? { code: 'mic_error', message: 'The microphone could not be started.' };
}

export function voiceSupported() {
  return typeof window !== 'undefined' && !!window.RTCPeerConnection && !!navigator.mediaDevices?.getUserMedia;
}

/**
 * Usage:
 *   const vc = new VoiceClient({ getToken: room => api.post('/api/voice/token', { room }) });
 *   vc.addEventListener('change', () => render(vc.state));
 *   await vc.join('party:<id>');
 */
export class VoiceClient extends EventTarget {
  constructor({ getToken, audioContainer } = {}) {
    super();
    this.getToken = getToken;
    this.audioContainer = audioContainer ?? document.body;
    this.room = null;
    this.roomId = null;
    this.localTrack = null;
    this.muted = false;
    this.deafened = false;
    this.pushToTalk = false;
    this.pttHeld = false;
    this.micError = null;
    this.status = 'idle'; // idle | connecting | connected | reconnecting | disconnected | error
    this.error = null;
    this.blocked = new Set();
    this.audioEls = new Map(); // trackSid -> HTMLAudioElement
    this.retries = 0;
    this.leaving = false;
    this.micDeviceId = undefined;
    this.speakerDeviceId = undefined;
    this.audioBlocked = false; // the browser refused to play voice audio until the user clicks
  }

  emit() { this.dispatchEvent(new Event('change')); }

  get state() {
    const room = this.room;
    const participants = [];
    if (room) {
      const lp = room.localParticipant;
      participants.push({
        identity: lp.identity, name: lp.name, isLocal: true, speaking: lp.isSpeaking && !this.effectiveMuted,
        muted: this.effectiveMuted, metadata: safeJson(lp.metadata), quality: lp.connectionQuality,
      });
      for (const p of room.remoteParticipants.values()) {
        const pub = p.getTrackPublication(Track.Source.Microphone);
        participants.push({
          identity: p.identity, name: p.name, isLocal: false, speaking: p.isSpeaking,
          muted: !pub || pub.isMuted, metadata: safeJson(p.metadata), quality: p.connectionQuality,
          blocked: this.blocked.has(p.identity),
        });
      }
    }
    return {
      status: this.status, room: this.roomId, error: this.error, micError: this.micError,
      muted: this.effectiveMuted, selfMuted: this.muted, deafened: this.deafened, pushToTalk: this.pushToTalk,
      audioBlocked: this.audioBlocked, participants,
    };
  }

  get effectiveMuted() {
    return this.muted || this.deafened || !this.localTrack || (this.pushToTalk && !this.pttHeld);
  }

  /** Ask for microphone access. Must be called from a user gesture (button click). */
  async createMic() {
    try {
      this.localTrack = await createLocalAudioTrack({
        deviceId: this.micDeviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      });
      this.micError = null;
    } catch (err) {
      this.localTrack = null;
      this.micError = describeMicError(err);
    }
  }

  async join(roomId, { micDeviceId } = {}) {
    if (!voiceSupported()) { this.status = 'error'; this.error = { code: 'unsupported', message: 'This browser does not support voice chat.' }; this.emit(); return; }
    if (this.room || this.retryTimer) await this.leave();
    this.leaving = false;
    this.retries = 0; // a fresh join always gets the full set of retries
    this.roomId = roomId;
    this.micDeviceId = micDeviceId ?? this.micDeviceId;
    this.status = 'connecting'; this.error = null; this.emit();
    await this.createMic(); // listen-only if this fails
    await this.connect();
  }

  /** True while we hold a microphone track that can still capture audio. */
  get micAlive() {
    return !!this.localTrack && this.localTrack.mediaStreamTrack?.readyState !== 'ended';
  }

  async connect() {
    const attempt = this.connectAttempt = (this.connectAttempt ?? 0) + 1;
    let tok;
    try {
      tok = await this.getToken(this.roomId);
    } catch (err) {
      this.status = 'error';
      this.error = { code: err?.code ?? 'token_failed', message: err?.message ?? 'Could not join this voice room.' };
      this.emit(); return;
    }
    if (this.leaving || attempt !== this.connectAttempt) return; // left (or rejoined) while fetching the token
    (tok.blockedIdentities ?? []).forEach(id => this.blocked.add(id));
    const room = new Room({
      adaptiveStream: false, dynacast: false, // audio only
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      audioOutput: this.speakerDeviceId ? { deviceId: this.speakerDeviceId } : undefined,
      disconnectOnPageLeave: true,
    });
    this.room = room;
    // Events from a room we already replaced must not touch the current one (its audio elements, status).
    const live = (fn) => (...args) => { if (this.room === room) fn(...args); };
    const changed = live(() => this.emit());
    room
      .on(RoomEvent.ParticipantConnected, changed)
      .on(RoomEvent.ParticipantDisconnected, changed)
      .on(RoomEvent.ActiveSpeakersChanged, changed)
      .on(RoomEvent.TrackMuted, changed)
      .on(RoomEvent.TrackUnmuted, live((pub, p) => {
        // A moderator may have server-muted us; respect our local state for unmute decisions.
        if (p === room.localParticipant && this.effectiveMuted) pub.mute?.();
        changed();
      }))
      .on(RoomEvent.ConnectionQualityChanged, changed)
      .on(RoomEvent.TrackPublished, (pub, p) => { if (this.blocked.has(p.identity)) pub.setSubscribed(false); })
      .on(RoomEvent.TrackSubscribed, live((track, pub, p) => {
        if (track.kind !== Track.Kind.Audio) return;
        if (this.blocked.has(p.identity)) { pub.setSubscribed(false); return; }
        const el = track.attach();
        // A reconnect re-subscribes the same track: drop the player from before so they don't pile up.
        const old = this.audioEls.get(pub.trackSid);
        if (old && old !== el) old.remove();
        el.dataset.identity = p.identity;
        el.muted = this.deafened;
        this.audioContainer.appendChild(el);
        this.audioEls.set(pub.trackSid, el);
        if (this.speakerDeviceId && el.setSinkId) el.setSinkId(this.speakerDeviceId).catch(() => {});
        changed();
      }))
      .on(RoomEvent.TrackUnsubscribed, (track, pub) => {
        track.detach().forEach(el => el.remove());
        // LiveKit may have detached the track already (full reconnect), so remove our own player too.
        if (this.room === room) { this.audioEls.get(pub.trackSid)?.remove(); this.audioEls.delete(pub.trackSid); changed(); }
      })
      .on(RoomEvent.Reconnecting, live(() => { this.status = 'reconnecting'; changed(); }))
      .on(RoomEvent.Reconnected, live(() => { this.status = 'connected'; this.retries = 0; changed(); }))
      .on(RoomEvent.Disconnected, live((reason) => this.onDisconnected(reason)))
      .on(RoomEvent.MediaDevicesError, live((err) => { this.micError = describeMicError(err); changed(); }))
      // Browsers can refuse to play audio that starts without a click (autoplay rules). LiveKit reports
      // it here; until startAudio() runs from a click the call is silent, which used to look like
      // "voice only works after reloading the site".
      .on(RoomEvent.AudioPlaybackStatusChanged, live(() => { this.audioBlocked = !room.canPlaybackAudio; changed(); }));

    try {
      await room.connect(tok.url, tok.token, { autoSubscribe: true });
      if (this.room !== room) { await room.disconnect(); return; } // left while connecting
      // LiveKit stops our microphone when a room drops, so after a rejoin the old track is dead and
      // nobody would hear us until a page reload. Start a fresh one (no prompt: permission is already granted).
      if (this.localTrack && !this.micAlive) { this.localTrack = null; await this.createMic(); }
      if (this.localTrack) {
        await room.localParticipant.publishTrack(this.localTrack, { source: Track.Source.Microphone, dtx: true, red: true });
        if (this.effectiveMuted) await this.localTrack.mute();
      }
      this.status = 'connected'; this.retries = 0;
      this.startAudio(); // unlock playback while we may still have the click that started the join
      this.emit();
    } catch (err) {
      if (this.room !== room) return;
      this.room = null;
      room.disconnect().catch(() => {}); // don't leave a half-open room (and its audio) behind
      this.scheduleRetry(err);
    }
  }

  onDisconnected(reason) {
    if (this.leaving) return;
    this.audioEls.forEach(el => el.remove()); this.audioEls.clear();
    this.room = null;
    this.audioBlocked = false;
    if (reason === DisconnectReason.PARTICIPANT_REMOVED || reason === DisconnectReason.ROOM_DELETED) {
      this.status = 'disconnected';
      this.error = { code: 'removed', message: reason === DisconnectReason.ROOM_DELETED ? 'This voice room was closed.' : 'You were removed from this voice room.' };
      this.stopMic(); this.emit(); return;
    }
    if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
      this.status = 'disconnected';
      this.error = { code: 'duplicate', message: 'You joined this voice room from another tab or device.' };
      this.stopMic(); this.emit(); return;
    }
    // LiveKit already tried to resume; do a full rejoin with a fresh token and backoff.
    this.scheduleRetry();
  }

  scheduleRetry(err) {
    if (this.leaving) return;
    if (this.retries >= 6) {
      this.status = 'error';
      this.error = { code: 'connect_failed', message: 'Could not reach the voice server. Check your connection and try again.', detail: String(err?.message ?? '') };
      this.emit(); return;
    }
    const delay = Math.min(15000, 1000 * 2 ** this.retries++);
    this.status = 'reconnecting'; this.emit();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; if (!this.leaving) this.connect(); }, delay);
  }

  stopMic() { this.localTrack?.stop(); this.localTrack = null; }

  async leave() {
    this.leaving = true;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    this.connectAttempt = (this.connectAttempt ?? 0) + 1; // cancel a connect that is still fetching its token
    const room = this.room;
    this.room = null;
    await room?.disconnect(true);
    this.audioEls.forEach(el => el.remove()); this.audioEls.clear();
    this.stopMic();
    this.status = 'idle'; this.roomId = null; this.error = null; this.audioBlocked = false;
    this.emit();
  }

  async applyMicState() {
    if (!this.localTrack) return;
    if (this.effectiveMuted) await this.localTrack.mute(); else await this.localTrack.unmute();
    this.emit();
  }

  /** Unblock voice playback. Call it from a click or key press when state.audioBlocked is true. */
  async startAudio() {
    const room = this.room;
    if (!room) return;
    try { await room.startAudio(); } catch { /* still blocked: wait for the next click */ }
    if (this.room === room) {
      for (const el of this.audioEls.values()) { el.muted = this.deafened; el.play?.().catch(() => {}); }
      this.audioBlocked = !room.canPlaybackAudio;
      this.emit();
    }
  }

  async setMuted(muted) {
    if (!muted && !this.micAlive && this.room) {
      if (this.localTrack) { await this.room.localParticipant.unpublishTrack(this.localTrack).catch(() => {}); this.localTrack = null; }
      await this.createMic();
      if (this.localTrack) await this.room.localParticipant.publishTrack(this.localTrack, { source: Track.Source.Microphone, dtx: true, red: true });
    }
    this.muted = muted;
    await this.applyMicState();
  }

  /** Deafen silences everyone for you and also mutes your mic (so you can't talk while unable to hear). */
  async setDeafened(deafened) {
    this.deafened = deafened;
    this.audioEls.forEach(el => { el.muted = deafened; });
    await this.applyMicState();
  }

  async setPushToTalk(enabled) { this.pushToTalk = enabled; this.pttHeld = false; await this.applyMicState(); }
  async setPttHeld(held) { if (this.pttHeld === held) return; this.pttHeld = held; await this.applyMicState(); }

  /** Stop/resume receiving a user's audio (used for blocks). */
  setBlocked(identity, blocked) {
    if (blocked) this.blocked.add(identity); else this.blocked.delete(identity);
    const p = this.room?.remoteParticipants.get(identity);
    p?.getTrackPublication(Track.Source.Microphone)?.setSubscribed(!blocked);
    this.emit();
  }

  static async listDevices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      inputs: devices.filter(d => d.kind === 'audioinput'),
      outputs: devices.filter(d => d.kind === 'audiooutput'),
      canSelectOutput: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
    };
  }

  async selectMic(deviceId) {
    this.micDeviceId = deviceId;
    if (this.room && this.localTrack) await this.room.switchActiveDevice('audioinput', deviceId);
    this.emit();
  }

  async selectSpeaker(deviceId) {
    this.speakerDeviceId = deviceId;
    for (const el of this.audioEls.values()) if (el.setSinkId) await el.setSinkId(deviceId).catch(() => {});
    if (this.room) await this.room.switchActiveDevice('audiooutput', deviceId).catch(() => {});
    this.emit();
  }

  /** Rough receive stats for tests and the connection indicator. */
  async inboundAudioStats() {
    const out = [];
    if (!this.room) return out;
    for (const p of this.room.remoteParticipants.values()) {
      const pub = p.getTrackPublication(Track.Source.Microphone);
      const t = pub?.track;
      if (!t) continue;
      const report = await t.getRTCStatsReport?.();
      let bytes = 0, level = 0, energy = 0;
      report?.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') { bytes = s.bytesReceived; level = s.audioLevel ?? 0; energy = s.totalAudioEnergy ?? 0; } });
      out.push({ identity: p.identity, bytes, level, energy, muted: pub.isMuted });
    }
    return out;
  }
}

function safeJson(s) { try { return s ? JSON.parse(s) : {}; } catch { return {}; } }
