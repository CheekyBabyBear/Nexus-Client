# Setting up your Windows gaming PC

This turns your PC into a NEXUS host that friends can queue for and play from a browser,
one player at a time.

## What gets installed

| Piece | What it does | Reachable from |
| --- | --- | --- |
| **Sunshine** | Captures the screen and encodes video with your GPU (NVENC, AMF or Quick Sync), and receives input. | This PC only (`origin_web_ui_allowed = pc`) |
| **moonlight-web-stream** | A Moonlight client that runs on the PC and re-streams to browsers over WebRTC. A native Moonlight app cannot run inside a web page, so this is what makes browser play possible. | Web server on 127.0.0.1, behind the gateway. WebRTC media goes over UDP. |
| **nexus-host-agent** | Pairs with NEXUS, follows the queue, starts and stops the one allowed session, applies input permissions, reads the Steam library, and runs the authenticated stream gateway. | Gateway on :8443 (HTTPS, ticket only). Control channel is outbound only. |

Requirements: Windows 10 or 11 (64-bit), a GPU with a hardware encoder, Steam (for Steam mode),
administrator rights, and a NEXUS account with a PC created in **My PCs**.

## Option A: the installer

1. Download `NEXUS-Host-Setup-x.y.z.exe` (built by CI as the `NEXUS-Host-Setup` artifact).
2. In NEXUS, open **My PCs**, pick your PC (or **Add a PC**), then **Create pairing code**.
3. Run the installer. Enter the NEXUS address and the code, and choose how friends reach the PC
   (see [Reaching the PC](#reaching-the-pc)). A PowerShell window finishes the setup and asks for your
   Sunshine username and password.

## Option B: the script

```powershell
# elevated PowerShell, in a folder containing install.ps1 and nexus-host-agent.exe
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1 -Server https://nexus.example.com -Code ABCD-EFGH `
  -PublicUrl https://pc.example.net:8443 -CertFile C:\certs\pc.pem -KeyFile C:\certs\pc.key
```

Parameters: `-BehindTlsProxy` (tunnel instead of certificate files), `-GatewayPort 8443`,
`-StreamerZip <path>` (use a downloaded streamer build), `-StreamerPort 8090`, `-WebSocketOnly`, `-SkipSunshine`, `-SkipStreamer`, `-NoStart`.

The script:
- installs Sunshine with winget (`LizardByte.Sunshine`) and restricts its web UI to this PC;
- installs the latest moonlight-web-stream Windows release;
- copies the agent to `C:\Program Files\NEXUS`;
- stores your Sunshine credentials in `C:\ProgramData\NEXUS\agent.json` (readable only by SYSTEM and
  Administrators, never sent anywhere);
- pairs the agent and saves the gateway settings;
- adds one inbound firewall rule for the gateway port (agent program only) and one UDP rule for the streamer program;
- registers a scheduled task that starts the agent when you sign in, and starts it.

The agent runs in your signed-in session, not as a service, because Sunshine captures the
interactive desktop and Steam Big Picture and games must open there. Keep the PC signed in
(you can lock it; for unattended use, set Windows to sign in automatically).

## Two one-time steps at the PC

`install.ps1` does both of these. Only typing the PIN is up to you. Do them by hand only if it reports a problem.

1. **Lock the streamer to the gateway.** In the streamer's `server\config.json`, set `web_server.bind_address`
   to `127.0.0.1:8090`, `web_server.url_path_prefix` to `/stream`, and `web_server.forwarded_header` to
   `{ "username_header": "X-Forwarded-User", "auto_create_missing_user": true, "ignore_case": false }`.
   Keep port 8090: 8080 is taken by the NEXUS web app when the server runs on the same PC.
2. **Pair the streamer with Sunshine** (Moonlight's own pairing), as the user the gateway signs in as, so
   NEXUS sessions see the paired PC:
   ```powershell
   $h = @{ 'X-Forwarded-User' = 'nexus-player' }
   Invoke-RestMethod -Method Post http://127.0.0.1:8090/stream/api/host -Headers $h -ContentType application/json -Body '{"address":"127.0.0.1","http_port":null}'
   ```
   Then `POST /stream/api/pair` with `{"host_id": <id>}`. The first line of its reply is the PIN. Enter it in
   Sunshine's web UI (`https://localhost:47990`, PIN tab). Use `127.0.0.1`, not `localhost`: the streamer may
   resolve `localhost` to IPv6, which Sunshine refuses unless `address_family = both`.

**Apollo** (a Sunshine fork) works too. The installer uses it if it's already installed. Install Apollo with its
official installer from GitHub, not winget, since the winget package installs per user and fails in an admin shell.

**School or office Wi-Fi:** these networks often block UDP, which the fast WebRTC video needs. Pass
`-WebSocketOnly` so the stream uses WebSockets over HTTPS. It loads right away and works almost anywhere,
with a little more delay.

## Reaching the PC

Friends' browsers must reach the gateway over HTTPS:

- **Port forward:** forward TCP 8443 to this PC and use a certificate for a hostname that resolves to
  your home IP (dynamic DNS plus win-acme works). Pass `-PublicUrl https://pc.example.net:8443 -CertFile -KeyFile`.
- **Tunnel:** Cloudflare Tunnel, Tailscale Funnel or a reverse proxy terminating TLS and forwarding to
  `http://<this pc>:8443`. Pass `-PublicUrl https://... -BehindTlsProxy`.

Change it later without reinstalling:

```powershell
& "C:\Program Files\NEXUS\nexus-host-agent.exe" configure --public-url https://pc.example.net --behind-tls-proxy true
& "C:\Program Files\NEXUS\nexus-host-agent.exe" configure --show
schtasks /End /TN "NEXUS Host Agent"; schtasks /Run /TN "NEXUS Host Agent"
```

## Modes

- **Steam mode:** Big Picture opens when a session starts. The player picks a game from this PC's real Steam
  library in NEXUS and it launches through Steam. When they quit, Big Picture comes back. When the session
  ends, that game's processes are closed (unsaved progress can be lost) and Big Picture closes.
- **Whole PC mode:** the player sees the desktop. They can switch modes without losing their turn.
- **Launcher (Whole PC mode):** when a Whole PC session starts, a small window with shortcuts opens on the
  PC, in the NEXUS, GeForce or Steam theme. The owner picks the shortcuts and the theme in
  **My PCs > Launcher**, from the apps the agent finds in the Start Menu and on the desktop. The window
  closes when the session ends or the player switches to Steam mode. It needs Microsoft Edge or Chrome.

Some games refuse remote play, virtual controllers or input injection (anti-cheat, DRM, launchers
that need a sign-in). NEXUS does not bypass that.

## Spectating (letting people watch)

Other people with access to the PC can watch whoever is playing, view only. It needs **Apollo**
(plain Sunshine gives every paired client full control, so it can't keep a spectator's hands off).

1. Once, in an elevated PowerShell on the PC: `nexus-host-agent spectate setup`. It pairs a second
   streamer user (`nexus-spectator`) with Apollo as the client **NEXUS spectator** and gives it only
   the *View Streams* and *List Apps* permissions. Apollo then ignores its keyboard, mouse and
   controllers and refuses to launch or close apps. The agent checks this every minute and takes away
   any extra permission someone adds to that client in Apollo's web UI.
2. In NEXUS, My PCs, turn on **Let people watch**.

A **Watch** button then shows on the PC's queue page while someone is playing. The player sees who
is watching on the Play page and can turn watching off for their turn, which disconnects watchers
at once. Watchers never keep the player's turn alive, and the gateway only lets them read pages
and open the stream.

## Commands

```
nexus-host-agent pair --server URL --code CODE
nexus-host-agent configure [--show] [--sunshine-user U --sunshine-password-stdin] [--public-url https://...]
                           [--cert F --key F | --behind-tls-proxy true] [--gateway-listen :8443]
                           [--streamer-url http://127.0.0.1:8090 --streamer-prefix /stream --streamer-exe PATH] [--steam-path DIR]
nexus-host-agent detect          # GPU encoders, Sunshine, Steam, displays
nexus-host-agent run             # what the scheduled task runs
nexus-host-agent autostart install|remove
nexus-host-agent spectate setup  # once, on Apollo: lets people watch, view only
```

## Removing

Run `C:\Program Files\NEXUS\setup\uninstall.ps1` or uninstall **NEXUS Host** from Settings > Apps, then
unpair the PC in **My PCs**. Unpairing in NEXUS also disconnects the agent immediately.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| My PCs says the agent is offline | Is the scheduled task running? Run `nexus-host-agent run` in a terminal to see its log. The PC needs outbound HTTPS to the NEXUS domain. |
| "Stream gateway is not configured" | `configure --show`: `public` must be an https URL, with certificate files or `behindTlsProxy=true`. |
| Stream page opens but stays black | Streamer not paired with Sunshine (step 1), or UDP blocked: try another network, or configure TURN in the streamer. |
| Keyboard or mouse does nothing | The player's access grant may have input turned off. Sunshine credentials in the agent config must be right (`detect` reports Sunshine status). |
| Game won't launch | It must be fully installed in Steam on this PC. Click **Refresh library** in My PCs. |
