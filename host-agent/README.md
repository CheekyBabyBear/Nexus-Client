# NEXUS host agent

Runs on the Windows gaming PC. It pairs once with a NEXUS host using a one-time code, then keeps an
outbound, key-authenticated WebSocket to the NEXUS server. It only performs the fixed actions the
server's lease allows (start or stop the one active session). It never runs arbitrary commands
from the network, and Windows credentials never leave the PC.

```
nexus-host-agent pair --server https://nexus.example.com --code ABCD-EFGH
nexus-host-agent autostart install      # start at Windows sign-in (scheduled task)
nexus-host-agent run
nexus-host-agent detect                 # show detected GPU encoders, Sunshine, Steam, displays
```

- Config: `%ProgramData%\NEXUS\agent.json` (written with owner-only permissions). Holds the
  agent's Ed25519 private key; the server stores only the public key.
- Revoking the device in NEXUS (or pairing a new PC to the host) disconnects the agent and it exits.
- `--simulate-streaming` runs the protocol without Sunshine. It is used by `e2e/agent.e2e.mjs`.

Build: `go build ./cmd/nexus-host-agent` (Windows: `GOOS=windows GOARCH=amd64 go build ...`).
