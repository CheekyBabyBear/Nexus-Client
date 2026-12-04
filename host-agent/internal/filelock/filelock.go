// Package filelock limits a Whole PC player to viewing and running files. While locked, a Deny rule
// for the INTERACTIVE group (everyone signed in at the screen, which includes the streamed session)
// on the personal folders blocks creating, editing, renaming and deleting files there, while
// opening, reading and running them still works. Apps keep working because their own data
// (AppData, ProgramData, game installs) is not touched, and the game-save folder under Documents
// gets an explicit Allow rule, which Windows checks before the inherited Deny.
//
// The locked folders are written to a state file before any change, so a crash or a power cut is
// undone the next time the agent starts.
package filelock

import (
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sync"
)

// ACL applies and removes the rules on one folder. The real one (Windows) uses icacls.
type ACL interface {
	Deny(dir string) error
	Allow(dir string) error
	ClearDeny(dir string) error  // removes only the Deny rule this package adds
	ClearAllow(dir string) error // removes only the Allow rule this package adds
}

type Locker struct {
	acl   ACL
	state string
	dirs  func() (locked, exempt []string)

	mu     sync.Mutex
	locked bool
}

type saved struct {
	Locked []string `json:"locked"`
	Exempt []string `json:"exempt"`
}

func New(acl ACL, stateFile string, dirs func() (locked, exempt []string)) *Locker {
	return &Locker{acl: acl, state: stateFile, dirs: dirs}
}

// Locked reports whether the folders are currently locked.
func (l *Locker) Locked() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.locked
}

// Set locks (allowed=false) or unlocks (allowed=true) the folders. Repeated calls are cheap.
func (l *Locker) Set(allowed bool) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if allowed {
		return l.unlockLocked()
	}
	if l.locked {
		return nil
	}
	locked, exempt := l.dirs()
	locked, exempt = existing(locked), existing(exempt)
	if len(locked) == 0 {
		return errors.New("filelock: none of the personal folders exist")
	}
	// Record first, so whatever happens next can be undone.
	if err := l.write(saved{Locked: locked, Exempt: exempt}); err != nil {
		return err
	}
	l.locked = true
	var errs []error
	for _, d := range exempt {
		if err := l.acl.Allow(d); err != nil {
			errs = append(errs, err)
		}
	}
	for _, d := range locked {
		if err := l.acl.Deny(d); err != nil {
			errs = append(errs, err)
		}
	}
	if len(errs) > 0 {
		log.Printf("filelock: some folders could not be locked: %v", errors.Join(errs...))
	}
	log.Printf("filelock: locked %d folder(s) to view and run only", len(locked))
	return errors.Join(errs...)
}

// Restore undoes a lock left behind by a previous run (crash or power cut).
func (l *Locker) Restore() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.unlockLocked()
}

func (l *Locker) unlockLocked() error {
	b, err := os.ReadFile(l.state)
	if errors.Is(err, os.ErrNotExist) {
		l.locked = false
		return nil
	}
	if err != nil {
		return err
	}
	var s saved
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	var errs []error
	for _, d := range s.Locked {
		if _, err := os.Stat(d); err == nil {
			if err := l.acl.ClearDeny(d); err != nil {
				errs = append(errs, err)
			}
		}
	}
	for _, d := range s.Exempt {
		if _, err := os.Stat(d); err == nil {
			if err := l.acl.ClearAllow(d); err != nil {
				errs = append(errs, err)
			}
		}
	}
	if len(errs) > 0 {
		return errors.Join(errs...) // keep the state file so the next try finishes the job
	}
	l.locked = false
	log.Printf("filelock: unlocked %d folder(s)", len(s.Locked))
	return os.Remove(l.state)
}

func (l *Locker) write(s saved) error {
	if err := os.MkdirAll(filepath.Dir(l.state), 0o700); err != nil {
		return err
	}
	b, _ := json.Marshal(s)
	tmp := l.state + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, l.state)
}

func existing(dirs []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, d := range dirs {
		if d == "" || seen[d] {
			continue
		}
		if st, err := os.Stat(d); err == nil && st.IsDir() {
			seen[d] = true
			out = append(out, d)
		}
	}
	return out
}

// ProfileDirs lists the personal folders under a profile (home) and under %PUBLIC%, and the
// game-save folder that stays writable.
func ProfileDirs(home string) (locked, exempt []string) {
	for _, base := range []string{home, os.Getenv("PUBLIC")} {
		if base == "" {
			continue
		}
		for _, d := range []string{"Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"} {
			locked = append(locked, filepath.Join(base, d))
		}
	}
	if home != "" {
		exempt = append(exempt, filepath.Join(home, "Documents", "My Games"))
	}
	return locked, exempt
}
