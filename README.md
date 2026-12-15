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

**Starting it:** `start.ps1` starts everything (Docker and the server, the public address, Sunshine or
Apollo, and the host agent) and tells you what's running. Run `startup.ps1` once to have that happen
by itself when you sign in to Windows; `startup.ps1 -Remove` turns it off. `setup.ps1` offers to do
this for you at the end.

```powershell
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\start.ps1     # start now
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\startup.ps1   # start at sign-in
```

Keep the PC signed in. Locking it is fine. The host agent runs in your session so it can open games.

**Starting it from Figure OS:** run `remote-start.ps1` once, and Figure OS gets a **Start PC** button that
starts NEXUS on days you forget. See [docs/FIGURE-OS.md](docs/FIGURE-OS.md#starting-nexus-from-figure-os).

**Updating:** download the latest code and run `setup.ps1` again. It keeps your secrets, database and
pairings. Press Enter at the pairing-code prompt to update only the server.

### How the PC is wired

| Piece | Where | Reachable from |
| --- | --- | --- |
| NEXUS web + API | Docker, `127.0.0.1:8080` | `https://<host>/` via Tailscale Funnel |
| Stream gateway (agent) | `127.0.0.1:9443` | `https://<host>/nexus` and `/stream` via Funnel |
| Browser streamer | `127.0.0.1:8090/stream` | only through the gateway, for the signed-in player |
| Sunshine / Apollo | `127.0.0.1`, web UI `https://localhost:47990` | this PC only |
| Voice | LiveKit Cloud | browsers directly |

### Troubleshooting

- **The mouse jumps back when testing on the gaming PC itself:** this is expected, because the stream
  controls the same mouse you are holding. Test from another device.
- **"It's your turn!" keeps coming back after Accept:** the agent couldn't start the session. Usually the
  Sunshine or Apollo login saved in the agent is wrong. Run `installer\install.ps1` again.
- **The stream page is white, or says it tried all transport types:** run `setup.ps1` again. It puts the
  streamer on `127.0.0.1:8090` and has it reach Sunshine on `127.0.0.1`.
- **Choppy on school Wi-Fi:** pick Eco or Balanced. WebSocket mode goes through Tailscale's relay, which
  adds some delay.

## What's in it

- **Accounts:** sign up and play straight away (no email verification), password reset, Argon2id passwords, and device sessions you can revoke.
- **Social:** profiles with privacy settings, friends and blocking, live presence, real-time DMs and group
  chat, groups and parties with roles (friends are added straight in, no invite), and a notification center.
- **Voice:** group and party voice, plus private 1-on-1 calls from a DM. LiveKit (WebRTC) with TURN, on LiveKit Cloud or your own server, never on the gaming PC.
- **Playing:** a first-come queue per PC with offers, heartbeats, a grace period and owner controls.
  Single-use stream tickets. Eco, Balanced and Quality presets.
- **Two modes:** Steam mode (Big Picture and your real Steam library) and Whole PC mode (the desktop).
- **Whole PC launcher:** a window of app shortcuts opens on the PC during Whole PC sessions. You pick the
  apps and the theme in **My PCs > Launcher**.
- **NEXUS Launcher app:** the same shortcut window as a normal app you open yourself from the desktop or
  Start Menu. Pick apps and a theme inside it with **Edit shortcuts**. `setup.ps1` installs it, or run
  `install-launcher.ps1`.
- **View and run files only:** turn off "Create, edit and delete files" when you give someone access, and
  your personal folders are locked during their turn. For a stronger version, run
  `install-guest-account.ps1` once: those players then play on a separate standard Windows account
  (NEXUS Guest) instead of yours. See docs/SECURITY.md.
- **Works on school Wi-Fi:** everything runs over HTTPS on port 443, and the stream can use WebSockets
  when the network blocks the faster WebRTC video.
- **Host:** a small Go agent with key-based pairing. It works with Sunshine or Apollo and
  moonlight-web-stream, and it has a Windows installer.
- **Figure OS:** Figure OS can show NEXUS in its own window and open a Steam game or the Windows desktop
  from a shortcut. See [docs/FIGURE-OS.md](docs/FIGURE-OS.md).
- **Themes:** NEXUS (violet), GeForce (green) and Steam (ice blue), saved to your account.

## Repository

```
setup.ps1      One-step setup on a Windows PC (server + gaming host)
start.ps1      Starts everything after setup; startup.ps1 runs it at sign-in
remote-start.ps1  Lets Figure OS start NEXUS (sets up nexus-starter.ps1)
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

Proprietary, all rights reserved. See [LICENSE](LICENSE). Nobody may copy, modify or share this code
without written permission from the owner. Sunshine, Apollo, moonlight-web-stream, Tailscale and LiveKit
are separate projects under their own licenses, and they are downloaded at setup.
