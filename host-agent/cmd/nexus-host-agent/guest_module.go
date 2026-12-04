package main

import (
	"log"
	"path/filepath"

	"github.com/CheekyBabyBear/idk/host-agent/internal/filelock"
	"github.com/CheekyBabyBear/idk/host-agent/internal/guest"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
)

// guestModule puts view-and-run-only players on the NEXUS Guest Windows account for their turn,
// when the owner has set it up (install-guest-account.ps1). Without it, they play on the owner's
// account with the owner's personal folders locked.
type guestModule struct{ g *guest.Guest }

func newGuestModule(cfgPath string) *guestModule {
	dir := filepath.Dir(cfgPath)
	cfg, err := guest.LoadConfig(filepath.Join(dir, "guest.json"))
	if err != nil {
		log.Printf("guest: %v (guest account disabled)", err)
	}
	m := &guestModule{g: guest.New(cfg, guest.TaskSwitcher{ResultFile: filepath.Join(dir, "switch-result.json")}, filepath.Join(dir, "guest-state.json"))}
	if err := m.g.Restore(); err != nil {
		log.Printf("guest: could not switch back to the owner after an earlier run: %v", err)
	}
	if m.g.Configured() {
		log.Printf("guest: view-and-run-only players will use the guest account")
	}
	return m
}

// beforeAllow runs before the folder lock, so the lock lands on the guest's folders.
func (m *guestModule) beforeAllow(l session.Lease) error {
	if !m.g.Configured() || l.Permissions.CanChangeFiles() {
		return m.g.Leave()
	}
	return m.g.Enter()
}

func (m *guestModule) onLease(l *session.Lease) {
	if l != nil {
		return // a mid-turn change only moves the folder lock; the account switch applies next turn
	}
	if err := m.g.Leave(); err != nil {
		log.Printf("guest: %v", err)
	}
}

// dirs are the folders to lock: the guest's while the screen is on the guest, else the owner's.
func (m *guestModule) dirs(owner func() ([]string, []string)) func() ([]string, []string) {
	return func() ([]string, []string) {
		if m.g.Active() {
			return filelock.ProfileDirs(m.g.Profile())
		}
		return owner()
	}
}

func (m *guestModule) close() { _ = m.g.Leave() }
