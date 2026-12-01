# NEXUS

Social cloud gaming for a group of friends and one Windows gaming PC. Friends chat, form groups and
parties, talk in voice, and take turns playing the PC from any browser, including phones and Chromebooks.
Only one person plays at a time, and the server enforces it.

It can run entirely on the gaming PC for free, with no domain and no router port forwarding.

## Set it up (free, on your own PC)

You need a free [Tailscale](https://tailscale.com) account and a free [LiveKit Cloud](https://cloud.livekit.io)
project (for voice). Neither needs your real name.

1. On GitHub, use **Code > Download ZIP** and unzip it, for example to `C:\nexus-client`.
2. Run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\setup.ps1
   ```

That one script builds the host agent, installs Docker Desktop and Tailscale, starts the server, and
publishes it at `https://nexus-client.<your-tailnet>.ts.net`. Then it pairs the PC as the gaming host,
installing Sunshine and the browser streamer. It asks you for:
- the LiveKit URL, key and secret,
- a pairing code: open your NEXUS address, create an account, then go to **My PCs > Add a PC > Create pairing code**,
- your Sunshine login, and the PIN it shows, which you type into Sunshine's PIN tab.

It is safe to run again. After a first Docker install, restart Windows and run the same command again.
The details are in [docs/HOST-ON-PC.md](docs/HOST-ON-PC.md).

Afterwards, share your address with friends. They sign up there, and you give them access in
**My PCs > Access**. Being your friend is never enough on its own.

## What's in it

- **Accounts:** email verification, password reset, Argon2id passwords, and device sessions you can revoke.
- **Social:** profiles with privacy settings, friends and blocking, live presence, real-time DMs and group
  chat, groups and parties with roles, invitations, and a notification center.
- **Voice:** LiveKit (WebRTC) with TURN, on LiveKit Cloud or your own server, never on the gaming PC.
- **Playing:** a first-come queue per PC with offers, heartbeats, a grace period and owner controls.
  Single-use stream tickets. Eco, Balanced and Quality presets.
- **Two modes:** Steam mode (Big Picture and your real Steam library) and Whole PC mode (the desktop).
- **Whole PC launcher:** a window of app shortcuts opens on the PC during Whole PC sessions. You pick the
  apps and the theme in **My PCs > Launcher**.
- **Works on school Wi-Fi:** everything runs over HTTPS on port 443, and the stream can use WebSockets
  when the network blocks the faster WebRTC video.
- **Host:** a small Go agent with key-based pairing. It works with Sunshine or Apollo and
  moonlight-web-stream, and it has a Windows installer.
- **Themes:** NEXUS (violet), GeForce (green) and Steam (ice blue), saved to your account.

## Repository

```
setup.ps1      One-step setup on a Windows PC (server + gaming host)
apps/web       React 19 + Vite web app
apps/server    Fastify + PostgreSQL API, WebSockets, queue and lease engine
host-agent     Windows host agent (Go): sessions, stream gateway, Steam, launcher
installer      install.ps1 (gaming host), setup-server-pc.ps1 (server), Inno Setup installer
deploy         Docker Compose: Caddy, server, Postgres, LiveKit (VPS) and the PC variant
e2e            Browser and agent end-to-end tests
docs           Architecture, API, security, deployment, Windows host, testing
```

## Other ways to run it

- Server on a VPS with your own domain: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- A gaming PC separate from the server: [docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md)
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
cd host-agent && go test ./...
```

## Status

CI runs everything against real services: PostgreSQL, LiveKit, the real Go agent and two real browsers.
Streaming through Apollo and opening Steam have also been tested on a real gaming PC.
[docs/TESTING.md](docs/TESTING.md) lists the rest of the hardware checklist. Some games block remote play or input injection (anti-cheat, DRM), and NEXUS does not get around that.

## License

[MIT](LICENSE). Sunshine, Apollo, moonlight-web-stream, Tailscale and LiveKit are separate projects
under their own licenses, and they are downloaded at setup.
