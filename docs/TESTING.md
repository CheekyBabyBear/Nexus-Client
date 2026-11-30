# Testing NEXUS

## Automated (runs in CI on every push)

| Suite | Command | What it proves |
| --- | --- | --- |
| Server | `npm test` (needs Postgres; `TEST_DATABASE_URL`) | 90 tests: auth and sessions, refresh reuse, privacy, friends and blocks, chat, groups and parties, invitations, notifications, voice tokens and webhooks, uploads, the queue and lease (including concurrent accept, decline, timeout and end races against real PostgreSQL), agent pairing and auth, stream tickets, Steam mode. |
| Web unit | `node --test apps/web/src/stream/quality.test.mjs` | Eco, Balanced and Quality presets, codec choice and H.264 fallback, low-end detection. |
| Web build | `npm run build -w apps/web` | Production bundle (voice loaded lazily). |
| Voice e2e | `node e2e/voice.e2e.mjs` | Two headless browsers talk through a real LiveKit server. |
| Host agent | `cd host-agent && go test ./...`, plus `go vet` for Linux and Windows | Ticket verification, gateway access control and revocation (including hijacked WebSockets), Sunshine client, VDF parsing and the Steam library, launcher rules, `configure` validation. |
| Agent e2e | `node e2e/agent.e2e.mjs` | The real Go agent against the real server: pairing, key auth, lease handover, a TLS gateway with single-use tickets, Steam library and launch with a fixture library. |
| App e2e | `LIVEKIT_BIN=... node e2e/app.e2e.mjs` | Two real browsers through the UI only: sign-up, reload persistence, friends, live DMs, theme sync, group invites from the notification center, voice, PC pairing, access grant, queue, offer, stream page, library launch, owner 403 on tickets, end session, sign out, phone layout, no console errors. `SCREENSHOTS=dir` saves screenshots. |
| Deploy | CI `deploy` job | Docker images build, compose resolves, Caddyfile validates. |
| Windows | CI `windows-installer` job | Agent builds and tests on Windows, the PowerShell scripts parse, `configure` and `detect` run, and the Inno Setup installer builds. |

Re-running one area: `npx vitest run test/queue.test.ts` (in `apps/server`), `go test ./internal/gateway/`.

## On your hardware (cannot be automated here)

Work through this once after installing on the gaming PC. Write down anything that fails, with the
agent's log (`nexus-host-agent run` in a terminal).

### Host setup
- [ ] `nexus-host-agent detect` lists your GPU encoder (NVENC, AMF or QSV), Sunshine running, Steam and its library folders.
- [ ] My PCs shows "Host agent connected" within about 10 seconds of signing in to Windows.
- [ ] Sunshine's web UI is not reachable from another device on your LAN (`https://<pc-ip>:47990` fails).
- [ ] `https://<public-url>/nexus/health` answers from outside your network (phone on mobile data).
- [ ] Opening `https://<public-url>/stream/` directly, without a ticket, is refused.

### Queue and one-player rule
- [ ] A friend without an access grant cannot see or join the PC, even though you are friends.
- [ ] Two friends queue. Only the first gets the offer. The second sees their position.
- [ ] The first player declines or lets the offer expire, and the second gets it.
- [ ] While someone plays, nobody else (including you, the owner) can open the stream.
- [ ] Closing the player's tab: after the grace period the session ends and the next person is offered the PC.
- [ ] Force-release from My PCs ends the stream within a few seconds.

### Streaming
- [ ] Chromebook: Eco mode is suggested and plays smoothly, and H.264 is used.
- [ ] Laptop: Balanced and Quality look right. Check resolution, frame rate and latency (the streamer's stats).
- [ ] Keyboard, mouse and an Xbox or PlayStation controller work when allowed, and do nothing when the grant turns them off.
- [ ] A school or corporate network: the stream still connects (TURN), or you note that it does not.
- [ ] Audio from the game plays in the browser.

### Steam mode
- [ ] Session start opens Big Picture on the PC.
- [ ] The NEXUS library matches the installed games (no tools or redistributables), including non-Steam shortcuts.
- [ ] Launching a game from NEXUS starts it, and presence shows "Playing <game>" to friends.
- [ ] Quitting the game returns to Big Picture.
- [ ] Switching to Whole PC mode shows the desktop and keeps your turn.
- [ ] Ending the session closes the game and Big Picture.
- [ ] A game with anti-cheat: note whether it allows remote play.

### Voice
- [ ] Voice keeps working while the PC is streaming, and the PC's network usage does not include voice.
- [ ] Push-to-talk (the ` key), mute, deafen and device switching work in Chrome on a Chromebook.

### Accounts on real email
- [ ] Verification and password-reset emails arrive, and their links work on your domain.
- [ ] Signing out a device in Settings > Sessions signs it out immediately.
