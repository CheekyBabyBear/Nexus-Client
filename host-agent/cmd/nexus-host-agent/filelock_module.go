package main

import (
	"encoding/json"
	"log"
	"path/filepath"

	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/filelock"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
)

// fileLockModule locks the PC's personal folders to "view and run only" while a player whose
// access says so has the PC, and unlocks them as soon as their turn ends.
type fileLockModule struct {
	a *agent
	l *filelock.Locker
}

func newFileLockModule(a *agent, cfgPath string, dirs func() ([]string, []string)) *fileLockModule {
	state := filepath.Join(filepath.Dir(cfgPath), "filelock.json")
	m := &fileLockModule{a: a, l: filelock.New(filelock.NewACL(), state, dirs)}
	// Undo a lock left behind by a crash or power cut before anything else happens.
	if err := m.l.Restore(); err != nil {
		log.Printf("filelock: could not undo an earlier lock: %v", err)
	}
	return m
}

// beforeAllow locks the folders before a view-and-run-only player can reach the PC. A failure
// stops the session from starting (fail closed).
func (m *fileLockModule) beforeAllow(l session.Lease) error {
	return m.l.Set(l.Permissions.CanChangeFiles())
}

func (m *fileLockModule) onLease(l *session.Lease) {
	allowed := l == nil || l.Permissions.CanChangeFiles()
	if err := m.l.Set(allowed); err != nil {
		log.Printf("filelock: %v", err)
	}
	if l != nil {
		m.a.client.Send(map[string]any{"type": "files.state", "leaseId": l.LeaseID, "locked": m.l.Locked()})
	}
}

func (m *fileLockModule) handle(c control.Command) bool {
	if c.Type != "session.permissions" {
		return false
	}
	var p struct {
		LeaseID string `json:"leaseId"`
		Files   *bool  `json:"files"`
	}
	if json.Unmarshal(c.Raw, &p) == nil && p.Files != nil {
		m.a.mgr.SetFiles(p.LeaseID, *p.Files) // runs onLease through the session listeners
	}
	return true
}

func (m *fileLockModule) close() { _ = m.l.Restore() }
