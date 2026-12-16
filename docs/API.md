# NEXUS API

Base URL: the NEXUS domain (`https://nexus.example.com`). All bodies are JSON unless noted.

## Conventions

- **Auth:** `Authorization: Bearer <accessToken>`. Access tokens are JWTs that live 10 minutes
  and are kept in memory by the web app. The refresh token is an `HttpOnly; Secure; SameSite=Strict`
  cookie scoped to `/api/auth`. `POST /api/auth/refresh` rotates it and returns a new access token.
  A reused (already rotated) refresh token revokes that session. A `409` from refresh means another tab
  rotated it first; retry once.
- **Errors:** `{ "error": "<code>", "message": "<human text>", "details"?: [...] }` with a matching HTTP
  status. Codes are stable strings, for example `validation_error`, `unauthorized`, `token_expired`,
  `forbidden`, `not_found`, `rate_limited`, `no_host_access`, `not_lease_holder`.
- **Validation:** every body, query and path parameter is checked with zod. Unknown fields are dropped.
- **Rate limits:** 600 requests per minute per IP overall, plus tighter per-route limits (auth 10/min,
  pairing 10/min, messages 60/min, stream tickets 10/min per lease, and others). A `429` carries `Retry-After`.
- **No email verification:** a new account can use everything straight away. Email is only used for password reset.

## Accounts and sessions

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/auth/register` | `{ username, email, password, displayName? }`. Password: at least 10 characters, Argon2id hashed. |
| POST | `/api/auth/login` | `{ login (username or email), password }` → `{ accessToken, user }` and the refresh cookie. |
| POST | `/api/auth/refresh` | Rotates the cookie → `{ accessToken }`. |
| POST | `/api/auth/logout` | Revokes the current session. |
| POST | `/api/auth/forgot-password` | `{ email }`. Always 200, so it does not reveal whether an account exists. |
| POST | `/api/auth/reset-password` | `{ token, password }`. Signs out every session. |
| POST | `/api/auth/change-password` | `{ currentPassword, newPassword }`. Signs out other sessions. |
| POST | `/api/auth/change-email` | `{ password, email }`. |
| GET | `/api/auth/sessions` | Signed-in devices (browser, IP, last seen, `current`). |
| DELETE | `/api/auth/sessions/:id` | Sign out one device. Its WebSockets close with code 4001. |
| POST | `/api/auth/sessions/revoke-others` | |
| DELETE | `/api/account` | `{ password, confirm: "DELETE" }`. Deletes the account and its data, and ends any PC session. |

## Profile, settings, presence

| Method | Path | Notes |
| --- | --- | --- |
| GET / PATCH | `/api/me` | Profile: `username`, `displayName`, `bio` (300 chars). |
| POST / DELETE | `/api/me/avatar` | multipart image. Magic bytes are checked, then the image is re-encoded to WebP and metadata stripped. |
| PATCH | `/api/me/settings` | Any of: `theme` (`nexus`, `geforce`, `steam`), `profileVisibility` and `presenceVisibility` (`everyone`, `friends`, `nobody`), `shareActivity`, `readReceipts`, `allowFriendRequests`, `performanceMode` (`eco`, `balanced`, `quality`), `streamResolution`, `streamFps`, `pushToTalk`. |
| GET | `/api/users?q=` | Search. Blocked users and private profiles are hidden. |
| GET | `/api/users/:username` | Public profile, filtered by privacy and blocks. |
| GET | `/api/presence/me`, PATCH `/api/presence` | `{ status: online, away, dnd, invisible }`. Idle is detected automatically. |

## Friends and blocks

| Method | Path |
| --- | --- |
| GET | `/api/friends` (friends with presence, plus incoming and outgoing requests) |
| POST | `/api/friends/requests` `{ username }` |
| POST | `/api/friends/requests/:id/accept`, `/reject`; DELETE `/api/friends/requests/:id` (cancel) |
| DELETE | `/api/friends/:userId` |
| GET / POST | `/api/blocks`, DELETE `/api/blocks/:userId`. A block removes friendship, pending requests, invitations and the PC access grants between the two users. |

## Chat

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/conversations` | DMs, group and party chats with unread counts. |
| POST | `/api/conversations/dm` | `{ userId }`. Respects blocks. |
| GET | `/api/conversations/:id/messages?before=&limit=` | Newest first. |
| POST | `/api/conversations/:id/messages` | `{ body, clientId? }`. `clientId` makes retries idempotent. |
| POST | `/api/conversations/:id/images` | multipart, 5 MB max, re-encoded. |
| POST | `/api/conversations/:id/read` | `{ messageId }`. |
| PATCH | `/api/conversations/:id` | `{ muted }`. |
| DELETE | `/api/messages/:id` | Author, or a group admin. |
| GET | `/uploads/:key`, `/media/:key` | Attachments are served only to members of the conversation. |

## Groups, parties, invitations, voice

| Method | Path | Notes |
| --- | --- | --- |
| GET / POST | `/api/groups` | Create: `{ name, description?, visibility }`. |
| GET / PATCH / DELETE | `/api/groups/:id` | |
| POST | `/api/groups/:id/avatar`, `/members {userId}`, `/leave`, `/transfer {userId}` | `/members` adds a friend straight in, no invite to accept. Friends only, never a blocked user, and members need `membersCanInvite`. |
| PATCH / DELETE | `/api/groups/:id/members/:userId` | Role (`owner`, `admin`, `member`) or remove. |
| GET / POST | `/api/parties` | Short-lived party with its own chat and voice; optional `hostId`. |
| GET | `/api/parties/:id`; POST `/close`, `/leave`, `/members {userId}`; PATCH / DELETE `/members/:userId` | Friends are added straight in. |
| GET | `/api/invitations` | Pending invitations (group, party, voice, queue, session). |
| POST | `/api/invitations/:id/accept`, `/decline`; DELETE `/api/invitations/:id` | |
| POST | `/api/voice/token` | `{ room }` → `{ url, token }` for LiveKit after a membership check. The token lasts 10 minutes and only grants that room. |
| GET | `/api/voice/rooms/:room` | Participants. |
| POST | `/api/voice/rooms/:room/invites`, `/mute`, `/remove` | Moderation is for owners and admins. Not for DM calls. |
| POST | `/api/voice/calls/dm:<conversationId>/ring`, `/end-ring {reason}` | Private DM call. The room is only for the two people in the DM, while they are friends and neither has blocked the other. Ringing sends `call.ring` to the other person; `end-ring` (declined, cancelled, missed) sends `call.ended_ring` to both. Blocking or unfriending hangs up. |
| POST | `/api/voice/webhook` | LiveKit only (signed). |

## Notifications

`GET /api/notifications?before=&limit=&unread=`, `POST /api/notifications/read { ids? | all }`,
`DELETE /api/notifications/:id`. New ones arrive over the WebSocket as `notification.new`.

## PCs (hosts), queue and sessions

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET / POST | `/api/hosts` | any | Hosts you own, were granted, Friends Only hosts of your friends, and Public hosts (never across a block). |
| GET / PATCH / DELETE | `/api/hosts/:id` | owner (GET: anyone with access) | Settings: `name`, `steamEnabled`, `desktopEnabled`, `offerTimeoutSec` (15–600), `graceSec` (10–900), `accessLevel` (`private` default: only granted people; `friends`: every friend; `public`: any signed-in user). Level access plays with input and controllers but `canChangeFiles: false`; an explicit grant wins over the level. Lowering the level, unfriending or blocking removes anyone who lost access from the queue and ends their turn. Spectators are off by default. |
| POST | `/api/hosts/:id/pairing` | owner | Returns a one-time code (10 minutes). A new code replaces the old one. |
| GET / DELETE | `/api/hosts/:id/devices[/:deviceId]` | owner | Unpairing disconnects the agent at once. |
| GET / POST / DELETE | `/api/hosts/:id/access[/:userId]` | owner | Explicit grants: `{ userId, canView, canInput, canController, canChangeFiles, expiresAt? }`. POSTing again for the same user replaces the grant; if they're playing, a `canChangeFiles` change applies to the running turn at once. Friendship alone grants nothing while the PC is `private`. |
| GET | `/api/hosts/:id/queue` | access | Queue, current lease, your position. |
| POST | `/api/hosts/:id/queue` | access | Join (FIFO). A rejoin cooldown applies after you decline or let an offer expire. |
| DELETE | `/api/hosts/:id/queue/me` | | Leave. |
| POST | `/api/hosts/:id/queue/offer/accept`, `/decline` | offered user | Race-safe: per-host advisory lock plus a partial unique index. |
| POST | `/api/hosts/:id/heartbeat` | lease holder | `{ leaseId }` every 10 s (the WebSocket `lease.heartbeat` is preferred). |
| POST | `/api/hosts/:id/session/end` | holder or owner | |
| POST | `/api/hosts/:id/session/force-release` | owner | |
| POST | `/api/hosts/:id/queue/pause`, `/resume`, `/maintenance` | owner | |
| DELETE | `/api/hosts/:id/queue/:userId` | owner | Remove someone from the queue. |
| POST | `/api/hosts/:id/invites` | access | Invite a friend to the queue. They must already have access. |
| GET | `/api/hosts/:id/sessions` | owner | History. |
| POST | `/api/hosts/:id/stream/ticket` | lease holder | `{ leaseId, preset: eco, balanced or quality }` → `{ connectUrl, expiresAt }`. The ticket is signed with Ed25519, lasts 60 s, is single use, and is bound to host, lease and user. The owner gets 403 for someone else's lease. |
| POST | `/api/hosts/:id/watch/ticket` | anyone with view access, or the owner | `{ preset? }` → `{ connectUrl }`. A view-only "watch" ticket for the current lease. Needs the owner's `allowSpectators`, the PC's view-only spectator pairing (`agent_info.spectate`), an active lease that isn't yours, and the player's `allowWatchers`. It never renews the player's lease. |
| POST | `/api/hosts/:id/session/watchers` | lease holder | `{ leaseId, allow }`. Turns watching on or off for this turn; off disconnects current watchers. |
| POST | `/api/hosts/:id/session/mode` | holder | `{ leaseId, mode: steam or desktop }`. Both modes share the same lease. |
| GET | `/api/hosts/:id/games?q=` | access | The Steam library reported by the agent. Nothing is hardcoded. |
| POST | `/api/hosts/:id/games/refresh` | owner | |
| POST | `/api/hosts/:id/games/:appId/launch` | holder, Steam mode | Only an app in the reported library. |
| POST | `/api/hosts/:id/steam/bigpicture` | holder | |
| GET | `/api/hosts/:id/launcher` | owner | `{ enabled, theme, shortcuts: [key], apps: [{ key, name, folder }], syncedAt }`. Apps are what the agent found on the PC. |
| PUT | `/api/hosts/:id/launcher` | owner | `{ enabled, theme: nexus, geforce or steam, shortcuts: [key] }`, up to 24, each one an app the agent reported. |
| POST | `/api/hosts/:id/launcher/refresh` | owner | Asks the agent to look for apps again. |

## Realtime WebSocket

1. `POST /api/realtime/ticket` → `{ ticket }` (single use, 30 s).
2. Connect to `wss://<domain>/ws?ticket=<ticket>`. The Origin must be in `ALLOWED_ORIGINS`.

Client → server: `{ type, id, ...payload }`. The server answers each with
`{ type: "ack", id, ok, data? | error, message? }`.

| type | payload |
| --- | --- |
| `message.send` | `{ conversationId, body, clientId }` |
| `message.read` | `{ conversationId, messageId }` |
| `typing` | `{ conversationId }` |
| `presence.idle` | `{ idle: boolean }` |
| `host.subscribe` / `host.unsubscribe` | `{ hostId }` (needs access) |
| `lease.heartbeat` | `{ hostId, leaseId }` |

Server → client events: `message.new`, `message.deleted`, `conversation.read`, `typing`, `presence`,
`presence.self`, `friends.changed`, `notification.new`, `notification.sync`, `invitation.new`,
`invitation.responded`, `invitation.removed`, `group.changed`, `party.changed`, `voice.room`,
`voice.moderated`, `voice.block`, `queue.changed`, `queue.offer`, `host.status`, `host.game`,
`host.library`, `steam.result`, `refetch`, `session.revoked` (then close code 4001).

## Host agent protocol (Windows PC → server)

- `POST /api/agent/pair { code, publicKey (raw Ed25519, base64), machineName?, agentVersion? }` → `{ deviceId, hostId, hostName, streamTicketPublicKey }`.
- Then the agent connects to `wss://<domain>/agent?device=<id>`. The server sends a random challenge,
  the agent signs it with its private key, and the server verifies it against the stored public key.
- Server → agent commands are typed and lease checked: `session.start`, `session.stop`, `session.sync`,
  `session.suspend`, `session.resume`, `session.mode`, `steam.launch`, `steam.bigpicture`,
  `steam.refresh`, `launcher.config`, `apps.refresh`, `host.unpaired`. There is no command that runs arbitrary programs or shell.
- Agent → server: `info`, `session.started`, `session.stopped`, `lease.heartbeat`, `steam.library`,
  `steam.game`, `steam.result`, `apps.list`.
