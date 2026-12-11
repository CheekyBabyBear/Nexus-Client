# NEXUS host agent

Runs on the Windows gaming PC. It pairs once with a NEXUS host using a one-time code, then keeps an
outbound, key-authenticated WebSocket to the NEXUS server. It only performs the fixed actions the
server's lease allows (start or stop the one active session). It never runs arbitrary commands
from the network, and Windows credentials never leave the PC.

```
nexus-host-agent pair --server https://nexus.example.com --code ABCD-EFGH
nexus-host-agent configure --show       # Sunshine, streamer and gateway settings (see docs/WINDOWS-HOST.md)
nexus-host-agent autostart install      # start at Windows sign-in (scheduled task)
nexus-host-agent run
nexus-host-agent detect                 # show detected GPU encoders, Sunshine, Steam, displays
nexus-host-agent games add ID PATH [NAME]   # a program NEXUS can start by ID (launch=game:ID)
nexus-host-agent games list|remove ID
```

- Config: `%ProgramData%\NEXUS\agent.json` (written with owner-only permissions). Holds the
  agent's Ed25519 private key; the server stores only the public key.
- Revoking the device in NEXUS (or pairing a new PC to the host) disconnects the agent and it exits.
- `--simulate-streaming` runs the protocol without Sunshine. It is used by `e2e/agent.e2e.mjs`.

Update an installed agent from a newer copy of NEXUS: run `update-agent.ps1` in the NEXUS folder. It
rebuilds the agent, replaces `C:\Program Files\NEXUS\nexus-host-agent.exe`, adds that folder to PATH and
restarts the agent. `games` commands need a terminal opened as administrator, because the config folder
is limited to administrators.

Build: `go build ./cmd/nexus-host-agent` (Windows: `GOOS=windows GOARCH=amd64 go build ...`).

## Steam Gaming Mode and Whole PC Mode

- The library is read from this PC's Steam install: every library folder in `libraryfolders.vdf`,
  fully installed apps from `appmanifest_*.acf` (tools and runtimes skipped), and non-Steam
  shortcuts from `userdata/*/config/shortcuts.vdf`. Nothing is hardcoded. Install paths stay on the PC.
- Only the current player, in Steam mode, can launch a game, and only one from that library.
  Games start through `steam.exe steam://rungameid/<id>` (no shell). Big Picture opens at the start of a
  Steam session, comes back when a game exits, and closes when the session ends.
- When a session ends, the running Steam game's processes (inside `steamapps/common/<game>`) are closed.
  Unsaved progress can be lost, as when quitting a game abruptly. Non-Steam shortcuts are not force-closed.
- The running game comes from Steam's `RunningAppID` and is shown in the player's presence.
- Whole PC Mode streams the desktop. The player can switch between the two modes without losing their turn.
- Some games refuse to run under remote play or virtual input (anti-cheat, DRM, launchers that need a
  sign-in). That is up to each game; NEXUS does not try to bypass it.
