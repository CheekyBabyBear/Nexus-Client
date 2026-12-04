// Package guest moves a view-and-run-only player onto a separate, standard (non-admin) Windows
// account for their turn. The owner creates that account once with install-guest-account.ps1 and
// signs in to it once, so it has a session waiting. At the start of the turn the agent asks a
// fixed Windows task, which runs as SYSTEM, to connect the guest's session to the screen
// (tscon). The stream follows the screen, so the player sees the guest desktop, where they can't
// see the owner's files and, as a standard user, can't undo the folder lock. At the end of the
// turn the same kind of task puts the owner's session back.
//
// Nothing here takes a command, path or password from the network: the only inputs are the two
// fixed targets "guest" and "owner".
package guest

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Config is written by install-guest-account.ps1 (C:\ProgramData\NEXUS\guest.json).
type Config struct {
	User    string `json:"user"`    // the guest account's user name, e.g. NEXUSGuest
	Profile string `json:"profile"` // its profile folder, e.g. C:\Users\NEXUSGuest
}

// LoadConfig returns nil (and no error) when the guest account isn't set up.
func LoadConfig(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	b = bytes.TrimPrefix(b, []byte("\xef\xbb\xbf")) // Windows PowerShell writes a BOM
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("guest: %s: %w", path, err)
	}
	if c.User == "" || c.Profile == "" {
		return nil, fmt.Errorf("guest: %s is missing user or profile", path)
	}
	return &c, nil
}

// Switcher connects the guest's or the owner's session to the screen.
type Switcher interface {
	Switch(target string, timeout time.Duration) error // target is "guest" or "owner"
}

type Guest struct {
	cfg   *Config
	sw    Switcher
	state string // records that the screen is on the guest, so a crash is undone at the next start

	mu     sync.Mutex
	active bool
}

const switchTimeout = 25 * time.Second

func New(cfg *Config, sw Switcher, stateFile string) *Guest {
	return &Guest{cfg: cfg, sw: sw, state: stateFile}
}

func (g *Guest) Configured() bool { return g != nil && g.cfg != nil }

// Active reports whether the screen is (or may be) on the guest's session.
func (g *Guest) Active() bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active
}

// Profile is the guest's profile folder.
func (g *Guest) Profile() string { return g.cfg.Profile }

// Enter puts the guest's session on the screen. On failure it tries to put the owner back and
// returns the error, so the session doesn't start.
func (g *Guest) Enter() error {
	if !g.Configured() {
		return errors.New("guest: the guest account is not set up")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(g.state), 0o700); err != nil {
		return err
	}
	// Record first: if we crash mid-switch, the next start puts the owner back.
	if err := os.WriteFile(g.state, []byte(`{"active":true}`), 0o600); err != nil {
		return err
	}
	g.active = true
	if err := g.sw.Switch("guest", switchTimeout); err != nil {
		if lerr := g.leaveLocked(); lerr != nil {
			log.Printf("guest: could not switch back after a failed switch: %v", lerr)
		}
		return fmt.Errorf("could not switch to the guest account (is NEXUS Guest signed in?): %w", err)
	}
	log.Printf("guest: the screen is on the guest account")
	return nil
}

// Leave puts the owner's session back on the screen. It does nothing if the guest isn't active.
func (g *Guest) Leave() error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.leaveLocked()
}

// Restore undoes a switch left behind by a crash or power cut.
func (g *Guest) Restore() error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, err := os.Stat(g.state); err == nil {
		g.active = true
	}
	return g.leaveLocked()
}

func (g *Guest) leaveLocked() error {
	if !g.active {
		return nil
	}
	if err := g.sw.Switch("owner", switchTimeout); err != nil {
		return err // keep the state file so the next try finishes the job
	}
	g.active = false
	log.Printf("guest: the screen is back on the owner's account")
	if err := os.Remove(g.state); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
