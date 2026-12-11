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
  - `launch=desktop` asks for Whole PC mode (the Windows desktop).
  The request waits through signing in and the queue. A banner shows it, and it can be cancelled.
- The stream still opens in its own browser tab, as before.

## Turning it on or off

It is on by default after you update (run `setup.ps1` again). To use another Figure OS address, or to turn it off,
put one line in `deploy/.env.pc` (or `deploy/.env` on a VPS) and run `start.ps1` again:

```
FIGURE_OS_ORIGINS=https://your-figure-os.example.com
FIGURE_OS_ORIGINS=
```

The second form (empty) turns framing off and puts the cookie back to `SameSite=Strict`.
