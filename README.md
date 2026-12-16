# NEXUS

**Play your gaming PC from any browser, together with your friends.**

NEXUS is a private website for you and your friends. You can chat, hang out in voice, and take turns
playing one Windows gaming PC from a phone, a Chromebook or any laptop. Only one person plays at a
time, and NEXUS keeps a fair queue so everyone gets a turn.

It runs on your own gaming PC for free. You don't need to rent a server, buy a domain, or open ports
on your router, and it works on school Wi-Fi.

---

## Contents

- [What you can do](#what-you-can-do)
- [Set it up](#set-it-up)
- [Everyday use](#everyday-use)
- [Choosing who can play](#choosing-who-can-play)
- [Letting people watch](#letting-people-watch)
- [Stream quality and delay](#stream-quality-and-delay)
- [If something goes wrong](#if-something-goes-wrong)
- [For developers](#for-developers)
- [License](#license)

---

## What you can do

### Play
- **Take turns on the PC.** Join the queue, and when it's your turn NEXUS asks if you're ready. Accept
  and the PC streams straight into your browser, with keyboard, mouse and controller.
- **Two ways to play.** *Steam mode* opens Steam Big Picture with your real games. *Whole PC mode* gives
  you the full Windows desktop.
- **Pick your quality.** Eco (for Chromebooks and weak laptops), Balanced, or Quality. The stream has
  been tuned for lower delay, so controls feel snappier.
- **Launcher.** In Whole PC mode a window of app shortcuts pops up. The owner picks the apps and the
  theme in **My PCs > Launcher**. There is also a NEXUS Launcher app you can open yourself from the
  Start Menu.

### Hang out
- **Friends and chat.** Add friends, block people, see who's online, and send direct messages or chat
  in groups.
- **Groups and parties.** Add friends straight in (no invite to accept), with roles for who can do what.
- **Voice.** Talk in group and party voice, or start a private 1-on-1 call from a DM. Calls ring the
  other person, and voice reconnects by itself if your connection drops for a moment.
- **Watch someone play.** If the owner allows it, people can watch the current player's stream. They
  can only watch, never control it.

### Stay in control (for the PC owner)
- **Private, Friends Only or Public.** Choose who can use each PC. It starts as Private.
- **Protect your files.** Turn off "Create, edit and delete files" for someone, and your personal
  folders are locked during their turn. You can also have guests play on a separate Windows account.
- **Queue controls.** Pause the queue, remove people from it, and set how long people get to accept their turn.

### Your account
- Sign up and play straight away. There is no email check.
- **Remember me** is on by default when you sign in. Turn it off on a shared computer, and you'll be
  signed out when the browser closes.
- See every device you're signed in on, and sign any of them out.
- Three themes: NEXUS (violet), GeForce (green) and Steam (ice blue).

---

## Set it up

You need two free accounts. Neither one needs your real name.
- [Tailscale](https://tailscale.com), which gives your PC a public web address.
- [LiveKit Cloud](https://cloud.livekit.io), which runs voice chat.

**Step 1.** On GitHub, click **Code > Download ZIP** and unzip it, for example to `C:\nexus-client`.

**Step 2.** Open PowerShell and run:

```powershell
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\setup.ps1
```

The script does the rest. It installs what's needed, starts the server, and puts your site online at
`https://nexus-client.<your-tailnet>.ts.net`. Along the way it asks you for:

1. Your LiveKit URL, key and secret.
2. A pairing code. Open your NEXUS address, create an account, then go to
   **My PCs > Add a PC > Create pairing code**.
3. Your Sunshine or Apollo login, and a PIN that you type into its PIN page.

If it installs Docker for the first time, restart Windows and run the same command again. Running it
twice is always safe. More detail is in [docs/HOST-ON-PC.md](docs/HOST-ON-PC.md).

**Step 3.** Send your address to your friends. They sign up there, and then you decide who can play
(see [Choosing who can play](#choosing-who-can-play)).

---

## Everyday use

| I want to... | Do this |
| --- | --- |
| Start NEXUS now | `powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\start.ps1` |
| Start it every time I sign in to Windows | Run `startup.ps1` once (`startup.ps1 -Remove` turns it off) |
| Start it from my phone when I forgot | Run `remote-start.ps1` once, then use the **Start PC** button in Figure OS ([how](docs/FIGURE-OS.md#starting-nexus-from-figure-os)) |
| Update to the newest version | Download the latest code and run `setup.ps1` again. Press Enter at the pairing-code prompt to only update the server. Your data and pairings are kept. |

Keep the PC signed in to Windows. Locking the screen is fine.

---

## Choosing who can play

In **My PCs**, under **Who can use this PC**, pick one:

| Setting | Who can play |
| --- | --- |
| **Private** (default) | Only the people you add by hand under **Access** |
| **Friends Only** | All your friends |
| **Public** | Anyone with a NEXUS account on your site |

People who get in through Friends Only or Public can play with keyboard, mouse and controllers, but
they can't create, edit or delete files. If you add someone by hand, your settings for them win.
Blocked people never get in.

---

## Letting people watch

Watching needs Apollo (plain Sunshine can't stop a watcher from taking control).

1. Once, in PowerShell as administrator on the PC, run `nexus-host-agent spectate setup`.
2. In **My PCs**, turn on **Let people watch**.

The player can still turn it off for their own turn with **Let people watch my stream**. Details are in
[docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md#spectating-letting-people-watch).

---

## Stream quality and delay

- **Eco**: 720p, for Chromebooks, older laptops and weak Wi-Fi.
- **Balanced**: 1080p, a good default.
- **Quality**: 1440p, for strong devices and fast connections.

On school Wi-Fi the stream may fall back to a slower route through Tailscale. If it feels laggy there,
pick Eco or Balanced.

---

## If something goes wrong

- **The mouse jumps around when I test on the gaming PC itself.** That's normal, because the stream
  controls the same mouse you're holding. Test from another device.
- **"It's your turn!" keeps coming back after I press Accept.** The PC couldn't start the stream,
  usually because the saved Sunshine or Apollo login is wrong. Run `installer\install.ps1` again.
- **The stream page is blank, or says it tried every connection type.** Run `setup.ps1` again.
- **It's choppy on school Wi-Fi.** Switch to Eco or Balanced.
- **A game won't let me play.** Some games block remote play with anti-cheat or DRM. NEXUS can't get
  around that.

---

## For developers

### How the pieces fit on the PC

| Piece | Runs at | Reached from |
| --- | --- | --- |
| NEXUS website and API | Docker, `127.0.0.1:8080` | `https://<host>/` through Tailscale Funnel |
| Stream gateway (host agent) | `127.0.0.1:9443` | `https://<host>/nexus` and `/stream` through Funnel |
| Browser streamer | `127.0.0.1:8090/stream` | Only through the gateway, for the signed-in player or watcher |
| Sunshine / Apollo | `127.0.0.1`, web UI `https://localhost:47990` | This PC only |
| Voice | LiveKit Cloud | Browsers directly |

### What's in the repository

```
setup.ps1         One-step setup on a Windows PC (server + gaming host)
start.ps1         Starts everything; startup.ps1 runs it at sign-in
remote-start.ps1  Lets Figure OS start NEXUS (sets up nexus-starter.ps1)
apps/web          Website (React 19 + Vite)
apps/server       API (Fastify + PostgreSQL), WebSockets, queue engine
host-agent        Windows host agent (Go): sessions, stream gateway, Steam, launcher
installer         install.ps1 (gaming host), setup-server-pc.ps1 (server), Inno Setup installer
deploy            Docker Compose files for a VPS and for the PC
e2e               Browser and agent end-to-end tests
docs              Detailed guides
```

### Run it locally

```bash
npm install
# Postgres on :5432 (user/password/db: nexus), then:
npm run dev:server   # API on :4000
npm run dev:web      # website on :5173
npm test             # server tests (needs TEST_DATABASE_URL)
cd host-agent && go test ./...
```

### More docs

- Hosting on your own PC: [docs/HOST-ON-PC.md](docs/HOST-ON-PC.md)
- Server on a VPS with your own domain: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Gaming PC separate from the server: [docs/WINDOWS-HOST.md](docs/WINDOWS-HOST.md)
- Figure OS: [docs/FIGURE-OS.md](docs/FIGURE-OS.md)
- How it all fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- API and live events: [docs/API.md](docs/API.md)
- Security: [docs/SECURITY.md](docs/SECURITY.md)
- Tests and the hardware checklist: [docs/TESTING.md](docs/TESTING.md)

### Status

CI tests everything against real services: PostgreSQL, LiveKit, the real Go agent and two real
browsers. Streaming through Apollo and opening Steam have been tested on a real gaming PC.

---

## License

Proprietary, all rights reserved. See [LICENSE](LICENSE). Nobody may copy, change or share this code
without written permission from the owner. Sunshine, Apollo, moonlight-web-stream, Tailscale and
LiveKit are separate projects under their own licenses, and are downloaded during setup.
