# NEXUS

Social cloud gaming for a group of friends and one Windows gaming PC. Friends chat, form groups
and parties, talk in voice, and take turns playing the PC from any browser, including Chromebooks
and phones. Only one person plays at a time, and the server enforces it.

- **Accounts:** email verification, password reset, Argon2id, device sessions you can revoke.
- **Social:** profiles with privacy, friends and blocking, live presence, real-time DMs and group chat,
  groups and parties with roles, invitations, and a notification center.
- **Voice:** LiveKit (WebRTC) with TURN, on your server or LiveKit Cloud, never on the gaming PC.
- **Playing:** a FIFO queue per PC with offers, heartbeats, a grace period and owner controls. Single-use
  stream tickets. Eco, Balanced and Quality modes with codec detection and H.264 fallback. Steam mode
  (Big Picture and your real library) and Whole PC mode with a themed launcher window on the PC.
- **Works on school Wi-Fi:** the stream can run as WebSockets over HTTPS on port 443, so it needs no
  UDP and no router port forwarding.
- **Host:** a small Go agent with key-based pairing, Sunshine or Apollo, and moonlight-web-stream.
- **Themes:** NEXUS (violet), GeForce (green) and Steam (ice blue), saved to your account.

```
setup.ps1      One-command setup and update for a Windows PC (server + gaming host)
start.ps1      Starts everything after a reboot (no admin)
startup.ps1    Adds start.ps1 to Windows Startup apps (-Remove to undo)
apps/web       React 19 + Vite web app
apps/server    Fastify + PostgreSQL API, WebSockets, queue/lease engine
host-agent     Windows host agent (Go)
installer      setup-server-pc.ps1, install.ps1 (gaming host), uninstall.ps1, Inno Setup script
deploy         Docker Compose: Caddy, server, Postgres, LiveKit
e2e            Browser and agent end-to-end tests
docs           Architecture, API, security, deployment, Windows host, testing
```

## Quick start: everything on one Windows PC (free)

This runs the server and the gaming host on the same PC and publishes it at
`https://<name>.<your-tailnet>.ts.net` with Tailscale Funnel. No domain and no port forwarding.

You need: Windows 10/11 (64-bit), an NVIDIA/AMD/Intel GPU, a free [Tailscale](https://tailscale.com)
account and a free [LiveKit Cloud](https://cloud.livekit.io) project.

1. Download or clone this repository, for example to `C:\nexus`.
2. Open **Terminal (Admin)** (right-click Start), then run:

   ```powershell
   cd C:\nexus
   powershell -ExecutionPolicy Bypass -File .\setup.ps1
   ```

3. Follow the prompts. The script stops only for things that need you:
   - signing in to Tailscale and turning on Funnel (one click on the link it prints),
   - pasting your LiveKit URL, API key and secret,
   - creating your NEXUS account on the new site and a pairing code (**My PCs > Add a PC > Create pairing code**),
   - typing your Sunshine (or Apollo) web UI login,
   - entering the PIN it shows in Sunshine's web UI (`https://localhost:47990` > **PIN**).

It installs and configures, in order: Docker Desktop, Tailscale, the NEXUS server containers, Go
(to build the agent), Sunshine (or uses Apollo if it is installed), the moonlight-web-stream browser
streamer, and the NEXUS host agent, which starts hidden at sign-in.

**Starting it:** after a reboot, run `start.ps1` (no admin needed). It starts Docker Desktop, the
server, the public address and the host agent, whichever are not running yet:

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

**Start automatically at sign-in:** run `startup.ps1` once. It adds NEXUS to your Windows Startup apps
(Settings > Apps > Startup), running `start.ps1` hidden. `startup.ps1 -Remove` turns it off.

**Updating:** pull the latest code and run `setup.ps1` again. It keeps your secrets, database and
pairings. Press Enter at the pairing-code prompt to update only the server, or give a new code to
reinstall the host agent too.

**Server only, or a separate gaming PC:** `setup.ps1 -SkipHostPairing` sets up just the server. On a
different gaming PC, run `installer\install.ps1` (see [docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md)).

### How the PC is wired

| Piece | Where | Reachable from |
| --- | --- | --- |
| NEXUS web + API | Docker, `127.0.0.1:8080` | `https://<host>/` via Funnel |
| Stream gateway (agent) | `127.0.0.1:9443` | `https://<host>/nexus` and `/stream` via Funnel |
| Browser streamer | `127.0.0.1:8090/stream` | the gateway only (signed-in player) |
| Sunshine / Apollo | `127.0.0.1:47984-48010`, web UI `:47990` | this PC only |
| Voice | LiveKit Cloud | browsers directly |

### Troubleshooting

- **Mouse jumps back when testing on the gaming PC itself:** expected. The stream controls the same
  mouse you are holding. Test from another device.
- **"It's your turn!" keeps coming back after Accept:** the agent could not start the session. Check the
  Sunshine/Apollo login saved in the agent (rerun `installer\install.ps1`).
- **Stream page white or "tried all transport types":** rerun `setup.ps1`. It moves the streamer to
  `127.0.0.1:8090` and makes it use `127.0.0.1` for Sunshine/Apollo.
- **Choppy on school Wi-Fi:** choose Eco or Balanced. WebSocket mode goes through Tailscale's relay,
  which adds some delay.

## Docs

- Free, all on your own PC: [docs/HOST-ON-PC.md](docs/HOST-ON-PC.md)
- Run the cloud side on a VPS: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Set up a gaming PC: [docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md)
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
cd host-agent && go test ./...   # agent tests
```

## Status

Everything in CI runs against real services: PostgreSQL, LiveKit, the real Go agent and two real
browsers. On real hardware, the full path (Tailscale Funnel, agent gateway, moonlight-web-stream in
WebSocket mode, Apollo, NVENC) has streamed video on a Windows 11 PC. [docs/TESTING.md](docs/TESTING.md)
lists what to check on yours.

## License

[MIT](LICENSE)
