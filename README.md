# NEXUS

Social cloud gaming for a group of friends and one Windows gaming PC. Friends chat, form groups
and parties, talk in voice, and take turns playing the PC from any browser, including Chromebooks.
Only one person plays at a time, and the server enforces it.

- **Accounts:** email verification, password reset, Argon2id, device sessions you can revoke.
- **Social:** profiles with privacy, friends and blocking, live presence, real-time DMs and group chat,
  groups and parties with roles, invitations, and a notification center.
- **Voice:** LiveKit (WebRTC) with TURN, on your server, never on the gaming PC.
- **Playing:** a FIFO queue per PC with offers, heartbeats, a grace period and owner controls. Single-use
  stream tickets. Eco, Balanced and Quality modes with codec detection and H.264 fallback. Steam mode
  (Big Picture and your real library) and Whole PC mode.
- **Host:** a small Go agent with key-based pairing, Sunshine and moonlight-web-stream, a Windows installer.
- **Themes:** NEXUS (violet), GeForce (green) and Steam (ice blue), saved to your account.

```
apps/web       React 19 + Vite web app
apps/server    Fastify + PostgreSQL API, WebSockets, queue/lease engine
host-agent     Windows host agent (Go)
installer      install.ps1 + Inno Setup installer for the gaming PC
deploy         Docker Compose: Caddy, server, Postgres, LiveKit
e2e            Browser and agent end-to-end tests
docs           Architecture, API, security, deployment, Windows host, testing
```

## Start here

- Free, all on your own PC: [docs/HOST-ON-PC.md](docs/HOST-ON-PC.md)
- Run the cloud side on a VPS: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Set up the gaming PC: [docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md)
- How it fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- API and realtime events: [docs/API.md](docs/API.md)
- Security model: [docs/SECURITY.md](docs/SECURITY.md)
- Tests and the hardware checklist: [docs/TESTING.md](docs/TESTING.md)

## Local development

```bash
npm install
# Postgres on :5432 (user/password/db: nexus), then:
npm run dev:server   # :4000
npm run dev:web      # :5173
npm test             # server tests (TEST_DATABASE_URL)
```

## Status

Everything in CI runs against real services: PostgreSQL, LiveKit, the real Go agent and two real
browsers. Encoding with Sunshine, moonlight-web-stream video, Steam on Windows and reaching the
PC from the internet need the actual gaming PC. [docs/TESTING.md](docs/TESTING.md) lists what to check there.
