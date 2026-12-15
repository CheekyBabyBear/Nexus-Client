# NEXUS inside Figure OS

Figure OS can show NEXUS in one of its windows. Its shortcuts open a game or the Windows desktop on your PC,
so a game runs on the gaming PC and Figure OS only shows the stream.

## What changed in NEXUS

- **Framing:** the web app may be shown in a frame by the sites in `FIGURE_OS_ORIGINS`
  (default `https://cheekybabybear.github.io`). Every other site is still refused (`frame-ancestors`).
- **Sign-in inside the frame:** with `FIGURE_OS_ORIGINS` set, the refresh cookie is `SameSite=None; Partitioned`,
  so it works inside Figure OS but is kept apart from every other site. Sign-in requests from another site's page
  are refused. Safari blocks cookies in frames; there, open NEXUS in its own tab.
- **Launch requests:** Figure OS opens `https://<your NEXUS address>/#/?launch=...&name=...`:
  - `launch=steam:<Steam app id>` starts that game when your session is active, in Steam mode. Only a game that is
    in the PC's library starts, the same as pressing it in the Library.
  - `launch=game:<id>` starts a game you listed on the PC by ID (see below), in Steam mode.
  - `launch=desktop` asks for Whole PC mode (the Windows desktop).
  The request waits through signing in and the queue. A banner shows it, and it can be cancelled.
- The stream still opens in its own browser tab, as before.

## Games by ID

Any program on the PC can be given a short ID, so Figure OS can start it even when it isn't in Steam's
library. First update the agent on the gaming PC from your NEXUS folder (it also puts `nexus-host-agent`
on PATH):

```
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\update-agent.ps1
```

Then, in a new terminal opened as administrator:

```
nexus-host-agent games add undertale "E:\SteamGames\steamapps\common\Undertale\UNDERTALE.exe" Undertale
nexus-host-agent games add fnaf-sotm "E:\Steam_old\steamapps\common\FNAF_SOTM\FNAF_SOTM.exe" FNAF Secret of the Mimic
nexus-host-agent games list
nexus-host-agent games remove undertale
```

IDs use lowercase letters, digits and dashes (up to 32). The list is kept in the agent's config on the PC
and the path never leaves it: the server and the browser only see the ID. The game shows in the Library
after the next scan (Refresh in the Library, or restart the agent). Figure OS then opens it with
`#/?launch=game:undertale&name=Undertale`. At the end of the session, processes in the game's own folder
are closed, the same as for Steam games.

## Starting NEXUS from Figure OS

If you forget to start NEXUS on the PC, Figure OS can start it for you. Run this once on the gaming PC,
from your NEXUS folder (it asks for administrator rights by itself):

```
powershell -ExecutionPolicy Bypass -File C:\nexus-client\idk-master\remote-start.ps1
```

It shows a start key and copies it. In Figure OS, open any Nexus cloud app (or the **Start Nexus** app) and
press **Start PC**. Paste the key the first time; Figure OS remembers it on that device. When NEXUS is off,
Figure OS also offers to start it by itself.

How it works: a small helper, `nexus-starter.ps1`, runs at sign-in as the scheduled task
"NEXUS Remote Start". It listens only on `127.0.0.1:9445`, and Tailscale Funnel publishes it at
`https://<your NEXUS address>/nexus-start`, which keeps answering while Docker and the server are off.
`GET /nexus-start/status` says whether the server is up. `POST /nexus-start/start` with the header
`X-Nexus-Key` runs `start.ps1 -Quiet` once. That is all it can do. After 10 wrong keys in a minute it waits.

The PC has to be on and signed in (locking it is fine), as for NEXUS itself. Asleep or shut down, nothing
can reach it.

```
remote-start.ps1 -ShowKey    shows the key again
remote-start.ps1 -NewKey     makes a new key (paste it into Figure OS again)
remote-start.ps1 -Remove     turns it off
```

The log is `C:\ProgramData\NEXUS\remote-start.log`.

## Turning it on or off

It is on by default after you update (run `setup.ps1` again). To use another Figure OS address, or to turn it off,
put one line in `deploy/.env.pc` (or `deploy/.env` on a VPS) and run `start.ps1` again:

```
FIGURE_OS_ORIGINS=https://your-figure-os.example.com
FIGURE_OS_ORIGINS=
```

The second form (empty) turns framing off and puts the cookie back to `SameSite=Strict`.
