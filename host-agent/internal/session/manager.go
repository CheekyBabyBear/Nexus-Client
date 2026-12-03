// Package session runs at most ONE interactive streaming session on this PC, exactly as the
// NEXUS server's lease dictates. Before a new session starts, the previous one is torn down and
// its input access revoked.
package session

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"time"
)

type Permissions struct {
	View       bool `json:"view"`
	Input      bool `json:"input"`
	Controller bool `json:"controller"`
	// Files is false when the owner limited this player to viewing and running files. Missing
	// (older servers) means allowed.
	Files *bool `json:"files,omitempty"`
}

// CanChangeFiles reports whether this player may create, edit or delete files.
func (p Permissions) CanChangeFiles() bool { return p.Files == nil || *p.Files }

type Lease struct {
	LeaseID     string      `json:"leaseId"`
	UserID      string      `json:"userId"`
	Mode        string      `json:"mode"` // "steam" | "desktop"
	Permissions Permissions `json:"permissions"`
	State       string      `json:"state,omitempty"`
}

// Cleanup is reported to the server; the server only offers the PC to the next person when
// StreamStopped and InputRevoked are both true.
type Cleanup struct {
	StreamStopped bool   `json:"streamStopped"`
	InputRevoked  bool   `json:"inputRevoked"`
	AppClosed     bool   `json:"appClosed"`
	GatewayClosed int    `json:"gatewayConnectionsClosed"`
	Detail        string `json:"detail,omitempty"`
}

// Streamer controls Sunshine / the browser streamer / Steam on this PC.
type Streamer interface {
	// Prepare readies the host for this lease (Sunshine up, input permissions applied, Steam Big Picture for steam mode).
	Prepare(ctx context.Context, l Lease) error
	// Stop ends any running stream and closes the streamed app. Must be idempotent.
	Stop(ctx context.Context) Cleanup
}

// Gateway is the authenticated reverse proxy in front of the browser streamer.
type Gateway interface {
	// Allow admits browser connections presenting a valid ticket for this lease (and only this lease).
	Allow(l Lease)
	// RevokeAll drops every proxied connection and forgets the lease. Returns the number of closed connections.
	RevokeAll() int
	// Suspend blocks (true) or re-allows (false) input/stream traffic during the grace period.
	Suspend(on bool)
}

type Reporter func(v any) bool

type Manager struct {
	mu       sync.Mutex
	current  *Lease
	streamer Streamer
	gateway  Gateway
	report   Reporter
	onChange []func(*Lease)
	beforeAllow []func(Lease) error
}

func NewManager(s Streamer, g Gateway, r Reporter) *Manager {
	return &Manager{streamer: s, gateway: g, report: r}
}

// OnChange registers a callback invoked (outside the lock) when the active lease changes.
// BeforeAllow adds a step that must succeed before the player's browser is let in (for example
// locking files). If one fails, the session does not start.
func (m *Manager) BeforeAllow(fn func(Lease) error) { m.beforeAllow = append(m.beforeAllow, fn) }

// OnChange adds a listener that runs when a session starts or ends.
func (m *Manager) OnChange(fn func(*Lease)) { m.onChange = append(m.onChange, fn) }

func (m *Manager) Current() *Lease {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.current == nil {
		return nil
	}
	c := *m.current
	return &c
}

// teardown stops the stream and revokes input. Caller holds m.mu.
func (m *Manager) teardownLocked(reason string) Cleanup {
	closed := m.gateway.RevokeAll() // no browser can reach the streamer any more
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c := m.streamer.Stop(ctx)
	c.GatewayClosed = closed
	c.InputRevoked = c.InputRevoked && true
	if m.current != nil {
		log.Printf("session: ended lease %s (%s): %+v", m.current.LeaseID, reason, c)
	}
	m.current = nil
	return c
}

func (m *Manager) Start(l Lease) {
	m.mu.Lock()
	if m.current != nil && m.current.LeaseID == l.LeaseID {
		m.mu.Unlock()
		m.report(map[string]any{"type": "session.started", "leaseId": l.LeaseID, "ok": true})
		return
	}
	if m.current != nil {
		// Should never happen (the server holds one lease), but if it does, the old session goes first.
		old := m.current.LeaseID
		c := m.teardownLocked("superseded")
		m.report(map[string]any{"type": "session.stopped", "leaseId": old, "cleanup": c})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	err := m.streamer.Prepare(ctx, l)
	cancel()
	if err != nil {
		m.teardownLocked("prepare failed")
		m.mu.Unlock()
		log.Printf("session: could not start lease %s: %v", l.LeaseID, err)
		m.report(map[string]any{"type": "session.started", "leaseId": l.LeaseID, "ok": false, "error": err.Error()})
		return
	}
	for _, fn := range m.beforeAllow {
		if err := fn(l); err != nil {
			m.teardownLocked("could not apply permissions")
			m.mu.Unlock()
			m.changed() // listeners undo whatever was half applied
			log.Printf("session: could not apply permissions for lease %s: %v", l.LeaseID, err)
			m.report(map[string]any{"type": "session.started", "leaseId": l.LeaseID, "ok": false, "error": "could not apply this player's file permissions"})
			return
		}
	}
	cp := l
	m.current = &cp
	m.gateway.Allow(l)
	m.mu.Unlock()
	log.Printf("session: started lease %s for user %s (%s mode)", l.LeaseID, l.UserID, l.Mode)
	m.changed()
	m.report(map[string]any{"type": "session.started", "leaseId": l.LeaseID, "ok": true})
}

func (m *Manager) Stop(leaseID, reason string) {
	m.mu.Lock()
	var c Cleanup
	if m.current == nil || m.current.LeaseID == leaseID {
		c = m.teardownLocked(reason)
	} else {
		// Stop for a lease we aren't running: nothing of that lease can be live, confirm.
		c = Cleanup{StreamStopped: true, InputRevoked: true, AppClosed: true, Detail: "not running"}
	}
	m.mu.Unlock()
	m.changed()
	m.report(map[string]any{"type": "session.stopped", "leaseId": leaseID, "cleanup": c})
}

func (m *Manager) Suspend(leaseID string, on bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.current != nil && m.current.LeaseID == leaseID {
		m.gateway.Suspend(on)
	}
}

// Sync makes local state match the server's authoritative lease (after a reconnect or agent restart).
func (m *Manager) Sync(l *Lease) {
	m.mu.Lock()
	if l == nil {
		if m.current != nil {
			old := m.current.LeaseID
			c := m.teardownLocked("server has no lease")
			m.mu.Unlock()
			m.changed()
			m.report(map[string]any{"type": "session.stopped", "leaseId": old, "cleanup": c})
			return
		}
		// Also make sure nothing is left over from before an agent restart.
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		m.streamer.Stop(ctx)
		cancel()
		m.gateway.RevokeAll()
		m.mu.Unlock()
		return
	}
	if m.current != nil && m.current.LeaseID == l.LeaseID {
		// Same turn, but the owner may have changed the file permission while we were offline.
		differs := m.current.Permissions.CanChangeFiles() != l.Permissions.CanChangeFiles()
		m.mu.Unlock()
		if differs {
			m.SetFiles(l.LeaseID, l.Permissions.CanChangeFiles())
		}
		return
	}
	m.mu.Unlock()
	m.Start(*l)
}

func (m *Manager) changed() {
	cur := m.Current()
	for _, fn := range m.onChange {
		fn(cur)
	}
}

// SetFiles updates the file permission of the running lease (the owner changed it mid-turn) and
// tells the listeners. It does nothing for another lease.
func (m *Manager) SetFiles(leaseID string, allowed bool) {
	m.mu.Lock()
	if m.current == nil || m.current.LeaseID != leaseID {
		m.mu.Unlock()
		return
	}
	m.current.Permissions.Files = &allowed
	m.mu.Unlock()
	m.changed()
}

// HandleCommand decodes and executes a server command. Unknown commands are ignored.
func (m *Manager) HandleCommand(typ string, raw json.RawMessage) bool {
	switch typ {
	case "session.start":
		var l Lease
		if json.Unmarshal(raw, &l) == nil && l.LeaseID != "" {
			go m.Start(l)
		}
	case "session.stop":
		var p struct{ LeaseID, Reason string }
		if json.Unmarshal(raw, &p) == nil {
			go m.Stop(p.LeaseID, p.Reason)
		}
	case "session.suspend", "session.resume":
		var p struct{ LeaseID string }
		if json.Unmarshal(raw, &p) == nil {
			m.Suspend(p.LeaseID, typ == "session.suspend")
		}
	case "session.sync":
		var p struct{ Lease *Lease }
		if json.Unmarshal(raw, &p) == nil {
			go m.Sync(p.Lease)
		}
	default:
		return false
	}
	return true
}
