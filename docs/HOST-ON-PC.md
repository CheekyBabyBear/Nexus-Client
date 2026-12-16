# Free setup: everything on your own PC

This runs the NEXUS server on your Windows gaming PC at no cost. Nothing uses your real name:
the public address is `https://nexus-client.<tailnet>.ts.net`, where the tailnet part is the random
name Tailscale assigns.

| Piece | Runs on | Cost |
| --- | --- | --- |
| Web app, API, PostgreSQL | Your PC (Docker Desktop), only on `127.0.0.1:8080` | Free |
| Public HTTPS address and certificate | Tailscale Funnel | Free |
| Voice (WebRTC, with TURN) | LiveKit Cloud free plan, **not** your PC | Free |
| Game streaming | Your PC (Sunshine, browser streamer, host agent) | Free |

## Before you start (one time, about 5 minutes)

1. **Tailscale account:** sign up at https://tailscale.com. Signing in with a GitHub or Microsoft account
   under any name is fine.
2. **LiveKit Cloud project:** sign up at https://cloud.livekit.io, create a project named `nexus-client`,
   then go to **Settings > Keys** and create a key. Keep the WebSocket URL, API key and API secret handy.
3. **Get the NEXUS code** onto the PC: on GitHub, use **Code > Download ZIP** and unzip it, for example
   to `C:\nexus-client`.

## Run the setup

Run this (it asks for administrator rights by itself):

```powershell
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\setup.ps1
```

It builds the host agent (installing Go if needed), then runs `installer\setup-server-pc.ps1`, which:
1. Installs or starts Docker Desktop. On a first install, restart Windows, open Docker Desktop once, then run the script again.
2. Installs Tailscale and names this PC `nexus-client`. A browser window asks you to sign in.
3. Asks for the LiveKit URL, key and secret.
4. Generates every secret and saves it in `deploy\.env.pc`, readable only by you and Administrators.
5. Builds and starts the server.
6. Publishes it with Tailscale Funnel. The first time, Tailscale may print a link to enable Funnel; click it and run the script again.
7. Asks for a pairing code so this same PC becomes the gaming host. It runs `install.ps1` with the
   gateway published on the same address under `/nexus` and `/stream`. Everything uses port 443, so it works on
   school and office Wi-Fi, and the stream uses WebSockets because those networks block UDP. It then pairs the
   streamer with Sunshine: type the PIN it shows into Sunshine's web UI (PIN tab).

Afterwards:
- In **LiveKit Cloud > Settings > Webhooks**, add `https://nexus-client.<tailnet>.ts.net/api/voice/webhook`.
- Share `https://nexus-client.<tailnet>.ts.net` with your friends. They create accounts there, and you give them
  access in **My PCs > Access**.
- If the streamer pairing was skipped, see [WINDOWS-HOST.md](WINDOWS-HOST.md#two-one-time-steps-at-the-pc).
- Test the stream from another device. On the PC itself, the streamed mouse and your real mouse fight each other.

## Add a friend's PC

A friend can lend their own Windows gaming PC to your NEXUS site. They don't need a server, a domain or port forwarding.

1. They sign up on your NEXUS site, open **My PCs > Add a PC** and name it.
2. In that PC's **Setup** tab they click **Download the one-click installer (Windows)** and double-click
   `nexus-client-add-pc.cmd` on the gaming PC. Your site's address is built into the file. If Windows says it
   protected the PC, they click **More info > Run anyway**, then **Yes** for administrator rights.
3. The installer (`installer/add-friend-pc.ps1`) downloads the host agent (the `nexus-client-host-agent`
   release, checked against its SHA-256, or builds it from source if that is missing), installs Apollo with a
   random login only the agent uses, and installs Tailscale.
4. They sign in to Tailscale once with their own free account. The PC is named `nexus-client-pc` there, and only
   the stream paths (`/nexus`, `/stream`) are published with Funnel. The first time, Tailscale prints a link to
   allow Funnel: they open it, allow it and press Enter.
5. When it asks for a pairing code, they click **Create pairing code** in **My PCs** and paste it. The rest
   (browser streamer, WebSocket streaming, start at sign-in, the streamer's PIN) happens by itself.

The friend owns that PC on NEXUS and decides who may play on it in **My PCs > Access**.
The host agent download is published by the `Host agent download` workflow on every push to master that touches `host-agent/`.

## Good to know

- Keep the PC on and signed in. Docker Desktop and Tailscale start at sign-in, and the server containers restart on their own.
- There is no email verification. Password reset emails need an email account to send from. The free
  way is a Gmail account made for NEXUS (everyone who resets a password sees it as the sender): turn on
  2-Step Verification, create an app password at https://myaccount.google.com/apppasswords, then run
  `powershell -ExecutionPolicy Bypass -File .\set-email.ps1` in your NEXUS folder. It saves the settings in
  `deploy\.env.pc`, restarts the server and tells you whether Gmail accepted the login. Until then, reset
  links only appear in the server log (`docker compose -f deploy\docker-compose.pc.yml --env-file deploy\.env.pc logs server`).
- Game video is WebRTC straight from your PC. On some networks (strict school or office Wi-Fi) it may need UDP
  port forwarding or a TURN server configured in the streamer. Voice is unaffected, because it uses LiveKit Cloud's TURN.
- Backups: `docker compose -f deploy\docker-compose.pc.yml --env-file deploy\.env.pc exec -T postgres pg_dump -U nexus nexus > backup.sql`
- The server and the game share the PC. The server is light (well under 1 GB RAM), but expect a little CPU while friends chat.
