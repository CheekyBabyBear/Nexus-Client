# NEXUS architecture

NEXUS is a social cloud-gaming platform for one Windows gaming PC (the *host*) and a circle
of friends who reach it from Chromebooks, laptops, tablets and phones through a browser.

This document is the Phase 1 output: what the original frontend contained, and the
architecture every later phase builds on.

## 1. What the original frontend contained

The ZIP was a single-file React 18/Vite prototype (`App.jsx`, ~130 lines; `styles.css`).

| Area | State in the ZIP |
| --- | --- |
| Themes | Three themes via `data-theme` on `<html>`: `nexus` (violet), `geforce` (green), `steam` (ice blue). CSS custom properties (`--bg`, `--panel`, `--accent`, `--accent-rgb`, …). Persisted in `localStorage`. **Kept as-is; IDs are stable.** |
| Navigation | Overview, Stream, Friends, Messages, Groups & Voice, Queue, Settings. Local `useState` page switch. |
| Data | Hard-coded friends, messages, queue positions. Connect button flips a local flag after 900 ms. |
| Fonts/weight | System font stack, a handful of CSS animations, `lucide-react` icons. |
| Dependencies | `latest` for every package (non-reproducible). |

Everything visual (layout classes, theme tokens, brand mark, copy tone) is preserved. All
demo data and fake handlers are replaced by real API calls and real-time events.

## 2. System overview

```
                         ┌──────────────────────────── Cloud / VPS ─────────────────────────────┐
 Chromebook / laptop     │                                                                        │
 ┌───────────────────┐   │  ┌──────────────┐   SQL   ┌────────────┐                               │
 │ NEXUS web app     │◄──┼─►│ nexus-server │◄──────►│ PostgreSQL │                                │
 │ (React, ~lean)    │ WS│  │ Node/Fastify │        └────────────┘                                │
 │                   │   │  │ REST + WS    │──webhook/API──┐                                       │
 │  voice (WebRTC) ──┼───┼──┼──────────────┼──────────────►│ LiveKit SFU (+ embedded TURN/TLS) │   │
 │                   │   │  └──────▲───────┘               └───────────────────────────────────┘   │
 └───────┬───────────┘   │         │ agent WS (outbound from host, device token)                   │
         │               └─────────┼──────────────────────────────────────────────────────────────┘
         │ stream (WebRTC video/audio/input, ticket-gated)
         ▼                         │
 ┌──────────────────────────── Windows gaming PC ───────────────────────────────┐
 │  nexus-host-agent (Go service)                                                 │
 │    • control channel to nexus-server  • stream gateway (auth reverse proxy)   │
 │    • Steam library / launch / process watch  • GPU/encoder detection          │
 │  moonlight-web-stream  ◄── Moonlight protocol ──►  Sunshine (NVENC/AMF/QSV)   │
 └────────────────────────────────────────────────────────────────────────────────┘
```

Three separately deployable pieces, as requested:

1. **Social backend** (`apps/server`): accounts, profiles, friends, blocking, chat, groups,
   parties, presence, notifications, voice-room authorization, the host queue and the host
   lease. Source of truth for every permission.
2. **Voice infrastructure**: a self-hosted **LiveKit** SFU with its embedded TURN server.
   Browsers send audio to LiveKit, never to the gaming PC. The backend only mints short-lived
   room tokens after checking membership, and listens to LiveKit webhooks.
3. **Windows host agent** (`host-agent`): a small Go service that pairs with an account,
   keeps an outbound authenticated WebSocket to the backend, and executes only a fixed set of
   typed commands (start/stop session, launch a *discovered* game, report status). It never
   accepts shell commands.

## 3. Key technology choices

| Concern | Choice | Why |
| --- | --- | --- |
| Backend | Node 22 + TypeScript, Fastify, `ws`, `pg` | Same language as the frontend, fast, mature. |
| Database | PostgreSQL 16, plain SQL migrations | Transactions, row locks, partial unique indexes and advisory locks give the queue real atomicity. |
| Passwords | Argon2id (`@node-rs/argon2`) | Current OWASP recommendation, prebuilt binaries. |
| Sessions | 10-minute JWT access token (memory only) + rotating opaque refresh token in an `HttpOnly; Secure; SameSite=Strict` cookie, stored hashed per session | Short-lived tokens, revocable sessions, a device list in Settings. Refresh-token reuse revokes the whole session family. |
| Real-time | One authenticated WebSocket per tab (`/ws`), ticket-based auth | Chat, typing, presence, notifications, queue events. |
| Voice | LiveKit SFU + TURN (UDP 3478, TLS 5349/443) | Production-grade, maintained, Opus, works on Chromebooks/mobile browsers, simulcast not needed for audio. |
| Streaming | Sunshine → moonlight-web-stream → browser (WebRTC; WebSocket+WebCodecs fallback) | Sunshine does hardware encoding; moonlight-web-stream is a real, maintained Moonlight client that re-streams to browsers over WebRTC. A native Moonlight client cannot run in a web page. |
| Host agent | Go, single static `.exe`, started at sign-in by a scheduled task (it must run in the interactive session so Big Picture and games open on the desktop Sunshine captures) | Tiny footprint on the gaming PC, no runtime to install, cross-compiles from CI. |
| Uploads | Images only, magic-byte check, re-encoded to WebP by `sharp`, size caps, random names | Strips metadata and neutralizes polyglot files. |

## 4. The one-player host rule

The backend enforces **one interactive session per host** with three layers:

1. **Per-host advisory lock** (`pg_advisory_xact_lock(hashtext(host_id))`) around every queue
   or lease mutation, so mutations on one host are serialized even across server replicas.
2. **A partial unique index**: `host_leases(host_id, slot) WHERE state IN
   ('offered','starting','active','grace','ending')`, with `slot < hosts.capacity` and
   capacity 1 by default. Two live leases for slot 0 are impossible at the database level.
3. **Agent-side guard**: the agent accepts a `session.start` only for the lease ID the
   backend currently reports, tears down any other stream first, and on reconnect reconciles
   to the backend's state (killing anything unexpected).

Lease life-cycle:

```
 waiting ─(slot free, FIFO head)─► offered ──accept──► starting ──agent ack──► active
    ▲                                 │ decline/timeout                          │ heartbeat lost
    │                                 ▼                                          ▼
 (re-join at back,               next in queue                                 grace ──reconnect──► active
  cooldown applies)                                                              │ grace expired / end / revoke
                                                                                 ▼
                                                     ended ◄──agent confirms cleanup── ending
```

The next offer is only made once the previous lease reaches `ended`, which requires the
agent to confirm that the stream is stopped, the Sunshine app is closed, and stream-gateway
connections are dropped (or the agent to be offline, in which case no stream can exist and
the host is unavailable anyway; on reconnect it reconciles before anything else).

## 5. Data model (high level)

`users`, `user_settings`, `sessions` (refresh tokens), `email_tokens`, `audit_log`,
`friend_requests`, `friendships`, `blocks`, `conversations` (dm / group / party),
`conversation_members` (role, last_read), `messages`, `message_attachments`, `groups`,
`group_members`, `parties`, `party_members`, `invitations` (party / group / voice / queue /
session), `voice_participants`, `notifications`, `hosts`, `host_devices` (pairing),
`host_access_grants` (view / input / controller, expiry), `queue_entries`, `host_leases`,
`stream_sessions`, `steam_games`. See `apps/server/migrations/`.

Groups own a persistent group chat and a voice room. Parties are short-lived gaming
gatherings: they have their own chat and voice room and can be linked to a host queue, but
they are distinct from groups (a party can be spun up from a group or from friends).

## 6. Security model (summary; see SECURITY.md)

* Friendship grants chat and invitations only. **PC access requires an explicit
  `host_access_grant` from the host owner.** Queue join, session start and stream tickets all
  check it.
* Every REST route and every WebSocket event checks authentication and the relevant
  membership (conversation, group, party, host).
* Blocks are enforced in search, requests, DMs, group invites and voice tokens.
* The browser never talks to Sunshine or the agent's control API. It gets a 60-second,
  single-use, lease-bound stream ticket that only the agent's gateway accepts.

## 7. Client performance (Chromebooks and low-end devices)

System fonts, no web fonts. Route-level code splitting (voice and streaming bundles load only
when used). One shared WebSocket. Presence updates are coalesced. Eco / Balanced / Quality
modes map to resolution, frame rate and bitrate caps, and the stream page probes
`MediaCapabilities.decodingInfo` for H.264/HEVC/AV1 hardware decoding, falling back to H.264.
`prefers-reduced-motion` and the Eco mode disable decorative animation.

## 8. What can and cannot be verified in CI

Verified automatically in this repository: backend API, authorization, queue/lease race tests
against real PostgreSQL, WebSocket events, two-browser voice through a real LiveKit server,
frontend build, host-agent unit tests (VDF parsing, ticket validation, gateway access
control, state reconciliation) and a Windows cross-compile.

Needs the real Windows PC: Sunshine encoding, moonlight-web-stream video, Steam Big Picture
launching and transitions, controller input, and Chromebook streaming quality. `docs/TESTING.md`
has the hardware test checklist.
