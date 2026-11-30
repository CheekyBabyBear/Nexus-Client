# NEXUS — Social Cloud Gaming frontend

A responsive React/Vite frontend prototype for NEXUS, a social cloud gaming and remote Windows PC platform.

## Included in this frontend update

- Three selectable themes: NEXUS Original, GeForce NOW-inspired, and Steam-inspired.
- Overview with Steam Gaming and Whole PC modes.
- Friends page with profile/status examples and a username-search entry point.
- Messages page with a local interactive chat preview.
- Groups & Voice page with a party-room preview, mute/deafen controls, and join/leave controls.
- Queue page showing a single active player slot and a waiting-list preview.
- Settings with Eco/Balanced/Quality client profiles and resolution/FPS preferences.
- Responsive layouts and system fonts to reduce client overhead on Chromebooks and low-end devices.

## Run locally

Requirements: Node.js 18+.

```bash
npm install
npm run dev
```

Build for production:

```bash
npm run build
npm run preview
```

## Important prototype limitations

This repository is still a frontend prototype. The chat messages, voice controls, queue positions, friend list, and connection state are local UI demonstrations. They are not connected to a real backend. The Connect button does not establish a real PC stream. Claude must replace these demonstrations with authenticated APIs and tested services; do not describe them as production functionality until tested.

## Required product architecture for Claude

### Accounts and social features

Implement real registration/login, email verification, password reset, secure sessions, profiles, friend requests, blocking, private conversations, group chats, presence, and notifications. Enforce authorization on every API and WebSocket event. A friendship must never grant PC access by itself.

### Voice chat

Implement group voice chat as a browser-based WebRTC feature, preferably using a dedicated SFU such as LiveKit or another maintained, production-suitable SFU. Use a TURN service for restrictive NAT/firewall situations. Voice media must flow between clients and the voice infrastructure, not through the Windows gaming PC, so voice does not consume the host's gaming CPU/GPU/encoder resources. Include room membership authorization, mute, deafen, device selection, push-to-talk if practical, speaking indicators, reconnect handling, and moderation/host controls. Request microphone permission only after a clear user action. Do not claim voice works until two separate clients can communicate successfully.

### Single-player host queue — critical resource protection

The default policy is **one active interactive streaming/gameplay session per Windows host PC**. This is a server-enforced capacity limit, not just a disabled frontend button.

- All users requesting interactive access to the same host enter one FIFO queue (or a clearly documented fair scheduling policy).
- Only the current queue lease holder may start/own the Steam or Whole PC interactive session and send keyboard, mouse, or controller input.
- Do not launch a second game, desktop capture pipeline, encoder, or independent host stream while the slot is occupied.
- Users waiting in the queue may continue using NEXUS chat, friends, group chat, and voice chat. Voice must be independent of the Windows host.
- Do not allow spectators by default. If spectator viewing is ever added, it must be an explicit host setting with a documented resource/bandwidth model and must reuse an existing stream rather than start another capture/encoder session.
- Enforce the slot atomically in the backend/database (transaction, distributed lock, or equivalent), not in React/localStorage.
- Represent ownership with a renewable lease/heartbeat and expiry. Handle crashes, browser closure, network loss, and stale sessions safely. Use a short configurable grace/reconnect window before releasing the slot.
- When the current user disconnects, ends the session, or the lease expires, cleanly stop the host session and release the lock before offering the slot to the next user.
- Send the next user an expiring offer/notification; require acceptance before launching/switching the host. If they do not accept in time, move to the next eligible user according to the documented policy.
- Prevent race conditions where two users accept simultaneously. The server must be the source of truth.
- Provide the host owner with a queue view, cancel/remove controls, a maintenance/paused state, and an emergency revoke/end-session control.
- Make it clear in the UI who is currently using the PC, who is next, and the user's queue position/estimated wait only when a defensible estimate exists.
- Keep queue state across page refreshes and reconnects by fetching it from the backend.

Suggested API concepts (adapt as needed):
- `GET /api/hosts/:hostId/queue`
- `POST /api/hosts/:hostId/queue` — request a slot
- `DELETE /api/hosts/:hostId/queue/me` — leave queue
- `POST /api/hosts/:hostId/queue/offer/accept`
- `POST /api/hosts/:hostId/queue/offer/decline`
- `POST /api/hosts/:hostId/session/end`
- `POST /api/hosts/:hostId/heartbeat`
- Real-time queue events over authenticated WebSockets.

### Streaming

Use Sunshine on the Windows host where appropriate, but select a genuinely browser-compatible streaming transport/client. Do not assume a native Moonlight app can be embedded in a webpage. The browser must negotiate a supported codec and resolution based on actual browser/decoder/network capabilities. Prioritize H.264 fallback and Eco mode for Chromebooks. The Windows PC does the game rendering and video encoding; client devices should only decode and send inputs.

### Steam and Whole PC modes

- Steam mode launches Big Picture, discovers the actual Steam library and supported non-Steam shortcuts, launches games through trusted host-side operations, keeps the same stream alive during Big Picture/game transitions, and returns to Big Picture after game exit.
- Whole PC mode streams the complete Windows desktop.
- Both modes share the same single-player host slot. Switching modes must not create concurrent host sessions.

### Security

Use short-lived tokens, secure device pairing, encrypted transport, strict authorization, rate limiting, CSRF/origin protections where applicable, safe uploads, and audited host-control operations. Never expose arbitrary shell commands or Sunshine/control ports publicly. Friends and group membership do not imply permission to view/control a PC.

## Frontend integration points

- `src/App.jsx`: page navigation, theme selection, demo friend/chat/voice/queue states, and connection preview.
- `src/styles.css`: theme tokens, responsive layouts, social/voice/queue styles.
- Keep theme IDs `nexus`, `geforce`, and `steam` stable.
- Replace local preview data and handlers with authenticated backend calls and real-time events.

## Definition of done

Do not mark NEXUS complete because the UI renders. Test with at least two separate user accounts and two separate client devices. Verify real chat, real group voice, friend permissions, queue contention, atomic single-host locking, lease expiry/reconnect, and that a second user cannot start another host session while the first user owns the slot. Also test real browser streaming and Steam transitions on a Chromebook/low-end client where available.
