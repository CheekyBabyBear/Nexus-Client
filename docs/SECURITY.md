# NEXUS security model

NEXUS links a social app to a real Windows gaming PC, so the design starts from one rule:
**nothing that happens in the browser can do more on the PC than the current lease allows.**

## Trust boundaries

```
 Browser ──(HTTPS, JWT)──► NEXUS server ──(signed agent WebSocket, typed commands)──► host agent ──(127.0.0.1)──► Sunshine / streamer
    │                                                                                    ▲
    └──────────(HTTPS, one-time stream ticket)──────────► stream gateway (in the agent) ─┘
 Browser ──(WebRTC audio)──► LiveKit on the VPS         (voice never touches the gaming PC)
```

| Boundary | Control |
| --- | --- |
| Browser → server | 10-minute JWT access tokens held in memory, plus rotating refresh tokens in an `HttpOnly; Secure; SameSite=Strict` cookie, stored as hashes, one row per device. Reusing a rotated token revokes the session. Every route checks auth and membership on the server. |
| Browser → WebSocket | Single-use 30-second ticket from an authenticated POST. The Origin is checked. Message size is capped and each event type is validated. Revoked sessions close at once (code 4001). |
| Server → agent | The agent dials out. It authenticates by signing a server challenge with an Ed25519 key that never leaves the PC (the server stores only the public key). Commands are a fixed, typed set, and each is checked against the current lease on both sides. **There is no "run command" or shell message.** |
| Browser → PC stream | A 60-second, single-use, Ed25519-signed ticket bound to host, lease, user, mode and preset. The agent's gateway verifies it, checks it against the lease it currently holds, and sets an HttpOnly cookie. It proxies only to the loopback streamer, strips forwarding headers, and drops every connection (including WebSockets) when the lease ends. |
| Launcher on the PC | Served only on `127.0.0.1`, only during a Whole PC session, and only to requests with a per-session token (it checks the Host header against DNS rebinding). It starts only shortcuts the owner picked, and only ones the agent itself found on the PC, by an opaque key. No path or command ever comes from a browser. |
| Agent → Sunshine | Loopback only (the agent refuses non-loopback URLs). The installer sets `origin_web_ui_allowed = pc`. Sunshine's ports are never forwarded. |
| Voice | LiveKit on the VPS. Room tokens are minted only after a membership and block check, are scoped to one room, and last 10 minutes. Webhooks are signature-checked. |

## The one-player rule

Enforced only by the backend, never by React:

1. A per-host PostgreSQL advisory lock serializes every queue or lease change, across server replicas too.
2. A partial unique index allows at most one live lease (`offered`, `starting`, `active`, `grace`, `ending`) per host.
3. The next player is offered the PC only after the agent confirms the previous stream stopped,
   the streamer restarted and gateway connections closed.
4. The agent accepts `session.start` only for the lease the server currently reports, and on
   reconnect it reconciles to the server's state, stopping anything unexpected.

Spectators are off by default. The race tests in `apps/server/test/queue.test.ts` hammer accept, decline, timeout
and end concurrently against real PostgreSQL.

## Access rules

- **Friendship never grants PC access.** Queue join, offers, stream tickets and game launch all
  require an explicit, revocable, optionally expiring `host_access_grant` from the owner.
- Blocking someone removes friendship, pending requests and invitations, and revokes PC grants between you.
- The PC owner manages the queue but cannot open a stream into someone else's session (403).
- Input permissions (keyboard, mouse, controller) from the grant are applied to Sunshine for each session.
- **View and run files only** (`canChangeFiles: false` on a grant): the server puts `files: false` in
  the lease, and the host agent locks the personal folders (Desktop, Documents, Downloads, Pictures,
  Music, Videos for the user and Public, plus OneDrive) with a Windows deny rule for the interactive
  user covering create, write, append and delete, before the player's stream is let in. If the lock
  can't be applied, the session does not start. `Documents\My Games` stays writable for game saves.
  The lock is recorded in `filelock.json` next to the agent config and removed at the end of the turn,
  or at the next agent start after a crash. Limits: other drives are not locked (Steam libraries need
  write access), and a player who can run an elevated program on an administrator account could
  remove the rule. For a hard guarantee, set up the NEXUS Guest account (below).
- **NEXUS Guest account** (`install-guest-account.ps1`, optional): a standard Windows account that
  view-and-run-only players use instead of the owner's. At the start of their turn the agent starts
  the fixed SYSTEM task `\NEXUS\Switch to guest`, which connects the guest's signed-in session to
  the screen (`WTSConnectSession`), so the stream shows the guest desktop; `\NEXUS\Switch to owner`
  puts the owner back when the turn ends, or at the next agent start after a crash. The guest can't
  open the owner's profile, isn't an administrator, and the folder lock on its own folders carries an
  OWNER RIGHTS rule so it can't remove it. The account's password is chosen by the owner and never
  stored by NEXUS. If the guest isn't signed in (for example after a restart), the switch fails and
  the session doesn't start. Limits: Steam and the Whole PC launcher run in the owner's session, so
  the guest sees a plain desktop with apps installed for all users; other drives may still be
  writable by any signed-in user.
- Games can be launched only from the library the agent discovered on that PC, only by the
  current player, and only in Steam mode. Launches go through `steam.exe steam://rungameid/<id>`
  with no shell. At session end only processes under `steamapps/common/<game>` are closed.
- Games listed by ID (`nexus-host-agent games add`) are set up on the PC by its owner. The path stays
  in the agent's config; the server and browsers only see a number derived from the ID. The agent
  accepts only an existing, absolute `.exe` path, starts it with ShellExecute (no shell, no
  arguments), and at session end closes only processes inside that program's own folder (never a
  drive root or a shared folder such as `common`).

## Secrets

| Secret | Where it lives |
| --- | --- |
| User passwords | Argon2id hashes (`@node-rs/argon2`, OWASP parameters). Never logged. |
| JWT secret, LiveKit secret, Postgres password | Server environment (`deploy/.env`, not committed). |
| Stream-ticket signing key | Ed25519 PEM as a Docker secret (`STREAM_TICKET_PRIVATE_KEY_FILE`). Agents get only the public key. |
| Agent private key, Sunshine credentials | `%ProgramData%\NEXUS\agent.json`, readable only by SYSTEM and Administrators. Never sent to the server. |
| Windows account password | Never asked for, stored or transmitted. |

## Web hardening

- CSP: `script-src 'self'`, no inline scripts, `frame-ancestors 'none'`. Plus HSTS, `nosniff` and
  a strict Referrer-Policy (`deploy/Caddyfile`), and Helmet on the API.
- CORS is limited to `ALLOWED_ORIGINS` with credentials.
- Uploads: images only. Magic bytes are checked, then the image is re-encoded to WebP by `sharp` (this strips
  metadata and neutralizes polyglot files). Files get random names and are served only to members of the conversation.
- Rate limits: global per IP, plus per-route limits on auth, pairing, messages, invitations, tickets and launches.
- Pairing codes are single use, stored hashed, expire after 10 minutes, and a new one replaces the old.
- Audit log for registrations, logins, failed logins, refresh-token reuse, session revocations, password reset requests, account deletion, PC pairing and unpairing, access grants and force-releases.
- Browser notifications are requested only on a user click and shown only after permission is granted.

## Reporting

Open a private security advisory on the repository instead of a public issue.
