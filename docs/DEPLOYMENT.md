# Deploying NEXUS

NEXUS has two sides:

- **Cloud (a small VPS):** the web app, API, PostgreSQL and LiveKit voice with TURN. It runs with
  Docker Compose from `deploy/`.
- **Your Windows gaming PC:** Sunshine, the browser streamer and the NEXUS host agent. See
  [WINDOWS-HOST.md](WINDOWS-HOST.md).

Voice runs on the VPS. The gaming PC only ever carries the game stream of the one active player.

## 1. VPS requirements

- Linux with Docker Engine 24+ and the Compose plugin. 2 vCPU and 2 GB RAM is plenty for a friend group.
- A public IPv4 address. Open these ports:

| Port | Protocol | For |
| --- | --- | --- |
| 80, 443 | TCP | Web, API, WebSockets, LiveKit signalling (Caddy, automatic HTTPS) |
| 443 | UDP | HTTP/3 |
| 3478 | UDP | TURN (voice behind strict NAT) |
| 5349 | TCP | TURN over TLS (school and corporate networks) |
| 7881 | TCP | WebRTC over TCP fallback |
| 50000–50200 | UDP | Voice media |

- Three DNS A records pointing at the VPS: `nexus.example.com`, `voice.nexus.example.com`, `turn.nexus.example.com`.

## 2. Configure

```bash
git clone https://github.com/CheekyBabyBear/idk nexus && cd nexus
cp deploy/.env.example deploy/.env
# Fill in the domains, ACME_EMAIL and SMTP_URL, and generate the secrets:
for k in POSTGRES_PASSWORD JWT_SECRET LIVEKIT_SECRET; do sed -i "s|^$k=.*|$k=$(openssl rand -base64 36 | tr -d '/+=')|" deploy/.env; done
openssl genpkey -algorithm ed25519 -out deploy/secrets/stream_ticket_key.pem
chmod 600 deploy/.env deploy/secrets/stream_ticket_key.pem
```

Email: `SMTP_URL` is required in production for verification and password reset. Any SMTP
provider works, for example `smtps://user:pass@smtp.provider.com:465`.

## 3. Start

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.yml logs -f server
```

Migrations run on server start (set `MIGRATE_ON_START=false` to run them yourself with
`npm run migrate -w apps/server`). Open `https://nexus.example.com` and create your account.

What runs:

| Service | Image | Notes |
| --- | --- | --- |
| `caddy` | built from `deploy/Dockerfile.web` | Serves the built SPA, proxies `/api`, `/ws`, `/agent`, `/uploads` and `/media` to the server, and proxies the voice domain to LiveKit. Gets Let's Encrypt certificates, including the TURN domain's. |
| `server` | built from `deploy/Dockerfile.server` | Node 22. Not published to the host; only Caddy reaches it. |
| `postgres` | `postgres:16` | Data in the `pgdata` volume. |
| `livekit` | `livekit/livekit-server:v1.9.1` | SFU plus embedded TURN (UDP 3478, TLS 5349). Uses Caddy's certificate for the TURN domain. |

TURN certificate renewals: LiveKit reads the certificate at start. Add a weekly
`docker compose -f deploy/docker-compose.yml restart livekit` (cron) so renewed certificates are picked up.

## 4. Backups and updates

```bash
# backup
docker compose -f deploy/docker-compose.yml exec -T postgres pg_dump -U nexus nexus | gzip > nexus-$(date +%F).sql.gz
docker run --rm -v nexus_uploads:/u -v "$PWD":/b alpine tar czf /b/uploads-$(date +%F).tgz -C /u .
# update
git pull && docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

## 5. Exposing the gaming PC's stream gateway

Browsers connect to the agent's gateway on the PC over HTTPS (default port 8443). The gateway only
accepts a valid one-time ticket for the current lease. Pick one option:

1. **Port forward and a certificate.** Forward TCP 8443 on your router to the PC. Get a certificate for a
   hostname that points at your home IP (for example a dynamic-DNS name plus Let's Encrypt via `win-acme`).
   Pass `-PublicUrl https://pc.example.net:8443 -CertFile ... -KeyFile ...` to the installer.
2. **A TLS tunnel** (Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy on another machine) that forwards
   to `http://<pc>:8443`. Pass `-PublicUrl https://pc.example.net -BehindTlsProxy`.

The video itself is WebRTC from the browser streamer. It needs UDP reachability to the PC (the installer
allows the streamer program through the Windows firewall), or a TURN server configured in the streamer for
networks that block UDP. You can reuse the LiveKit TURN above if you give the streamer TURN credentials;
see the streamer's README. None of Sunshine's own ports (47984–48010) need to be forwarded.

## 6. Development

```bash
npm install
docker run -d --name nexus-pg -e POSTGRES_USER=nexus -e POSTGRES_PASSWORD=nexus -e POSTGRES_DB=nexus -p 5432:5432 postgres:16
livekit-server --config infra/livekit/livekit.dev.yaml &      # optional, for voice
npm run dev:server     # http://localhost:4000
npm run dev:web        # http://localhost:5173 (proxies /api and /ws to :4000)
cd host-agent && go run ./cmd/nexus-host-agent pair --server http://localhost:4000 --code XXXX-XXXX
go run ./cmd/nexus-host-agent run --simulate-streaming
```

## Environment reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | local dev DB | PostgreSQL connection string |
| `PUBLIC_URL` | `http://localhost:5173` | Used in emails and pairing instructions |
| `PUBLIC_API_URL` | `PUBLIC_URL` | URL the host agent should use, if different |
| `ALLOWED_ORIGINS` | `http://localhost:5173` | Comma-separated. CORS and WebSocket Origin check. |
| `JWT_SECRET` | required in production | 48+ random bytes |
| `ACCESS_TOKEN_TTL_SEC` / `REFRESH_TOKEN_TTL_DAYS` | 600 / 30 | |
| `COOKIE_SECURE` / `REQUIRE_EMAIL_VERIFICATION` | true in production | |
| `SMTP_URL`, `MAIL_FROM` | | Without SMTP, emails are logged (dev only) |
| `UPLOAD_DIR`, `MAX_IMAGE_BYTES` | `./uploads-data`, 5 MB | |
| `RATE_LIMIT_GLOBAL_PER_MIN`, `RATE_LIMIT_AUTH_PER_MIN` | 600, 10 | |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_TOKEN_TTL_SEC` | dev values | |
| `QUEUE_OFFER_TIMEOUT_SEC`, `LEASE_TTL_SEC`, `LEASE_GRACE_SEC`, `QUEUE_REJOIN_COOLDOWN_SEC`, `AGENT_STOP_TIMEOUT_SEC` | 60, 30, 90, 120, 20 | Queue timings. Owners can override offer and grace per PC. |
| `STREAM_TICKET_PRIVATE_KEY` or `STREAM_TICKET_PRIVATE_KEY_FILE` | required in production | Ed25519 PKCS8 PEM |
| `STREAM_TICKET_TTL_SEC` | 60 | |
| `REALTIME_PG_FANOUT` | false | `true` when running more than one server replica (events go through Postgres LISTEN/NOTIFY) |
| `MIGRATE_ON_START` | true | |
