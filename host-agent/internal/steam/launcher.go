package steam

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// System is the OS-specific part (Windows: registry, steam.exe, process list).
type System interface {
	// OpenURI hands a fixed steam:// URI to steam.exe (no shell is involved).
	OpenURI(uri string) error
	// RunningAppID is Steam's own record of the game it is running (0 when none).
	RunningAppID() uint64
	// KillMatching terminates processes whose executable path satisfies match. Returns how many.
	KillMatching(match func(exePath string) bool) int
}

var ErrNotInLibrary = errors.New("that game is not installed on this PC")

// Launcher implements Steam Gaming Mode and Whole PC Mode for the session manager.
type Launcher struct {
	Root string
	Sys  System
	// Custom returns the games listed in the agent config, and Open starts one of them.
	Custom func() []Game
	Open   func(path string) error

	mu       sync.Mutex
	games    map[uint64]Game
	mode     string
	active   bool
	launched uint64
	lastSeen uint64
}

func NewLauncher(root string, sys System) *Launcher {
	l := &Launcher{Root: root, Sys: sys}
	l.Refresh()
	return l
}

// SetCustom adds the config's custom games to the library and rescans it.
func (l *Launcher) SetCustom(list func() []Game, open func(path string) error) {
	l.Custom, l.Open = list, open
	l.Refresh()
}

// Refresh rescans the library and returns it.
func (l *Launcher) Refresh() []Game {
	list := Library(l.Root)
	if l.Custom != nil {
		list = append(list, l.Custom()...)
	}
	m := make(map[uint64]Game, len(list))
	for _, g := range list {
		m[g.AppID] = g
	}
	l.mu.Lock()
	l.games = m
	l.mu.Unlock()
	return list
}

func (l *Launcher) game(id uint64) (Game, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	g, ok := l.games[id]
	return g, ok
}

func (l *Launcher) Prepare(ctx context.Context, mode string) error {
	l.mu.Lock()
	l.mode, l.active, l.launched = mode, true, 0
	l.mu.Unlock()
	if mode == "steam" {
		if l.Root == "" {
			return errors.New("Steam is not installed on this PC")
		}
		return l.Sys.OpenURI("steam://open/bigpicture")
	}
	return nil // Whole PC: the desktop as it is
}

// SwitchMode changes between Steam Big Picture and the desktop within the same lease.
func (l *Launcher) SwitchMode(mode string) error {
	l.mu.Lock()
	if !l.active {
		l.mu.Unlock()
		return errors.New("no active session")
	}
	l.mode = mode
	l.mu.Unlock()
	if mode == "steam" {
		return l.Sys.OpenURI("steam://open/bigpicture")
	}
	return l.Sys.OpenURI("steam://close/bigpicture")
}

// Launch starts a game from this PC's own library. Anything else is refused.
func (l *Launcher) Launch(appID uint64) (Game, error) {
	g, ok := l.game(appID)
	if !ok {
		l.Refresh() // maybe installed since the last scan
		if g, ok = l.game(appID); !ok {
			return Game{}, ErrNotInLibrary
		}
	}
	l.mu.Lock()
	if !l.active || l.mode != "steam" {
		l.mu.Unlock()
		return Game{}, errors.New("games can be launched in Steam Gaming Mode only")
	}
	l.launched = appID
	l.mu.Unlock()
	if g.Kind == "custom" {
		if l.Open == nil || g.Exe == "" {
			return Game{}, ErrNotInLibrary
		}
		return g, l.Open(g.Exe)
	}
	return g, l.Sys.OpenURI(fmt.Sprintf("steam://rungameid/%d", appID))
}

func (l *Launcher) ReturnToBigPicture() error {
	l.mu.Lock()
	ok := l.active && l.mode == "steam"
	l.mu.Unlock()
	if !ok {
		return errors.New("not in Steam Gaming Mode")
	}
	return l.Sys.OpenURI("steam://open/bigpicture")
}

// matcher returns a safe process matcher for a game, or nil when it cannot be identified safely.
func (l *Launcher) matcher(g Game) func(string) bool {
	switch g.Kind {
	case "steam":
		common := filepath.Join("steamapps", "common")
		dir := filepath.Clean(g.InstallDir)
		// Only inside steamapps/common/<game>, never the common folder or a drive root.
		if !strings.Contains(strings.ToLower(dir), strings.ToLower(common)+string(filepath.Separator)) || strings.EqualFold(filepath.Base(dir), "common") {
			return nil
		}
		prefix := strings.ToLower(dir) + string(filepath.Separator)
		return func(p string) bool { return strings.HasPrefix(strings.ToLower(filepath.Clean(p)), prefix) }
	case "custom":
		return customMatcher(g.InstallDir)
	}
	return nil
}

// Stop closes the running game (if it can be identified) and leaves Big Picture.
func (l *Launcher) Stop(ctx context.Context) error {
	l.mu.Lock()
	ids := []uint64{l.launched}
	l.active, l.launched = false, 0
	l.mu.Unlock()
	if id := l.Sys.RunningAppID(); id != 0 {
		ids = append(ids, id)
	}
	for _, id := range ids {
		if id == 0 {
			continue
		}
		g, ok := l.game(id)
		if !ok {
			continue
		}
		if m := l.matcher(g); m != nil {
			if n := l.Sys.KillMatching(m); n > 0 {
				log.Printf("steam: closed %s (%d processes)", g.Name, n)
			}
		}
	}
	_ = l.Sys.OpenURI("steam://close/bigpicture")
	return nil
}

// Watch reports game changes and returns to Big Picture when a game exits in Steam mode.
func (l *Launcher) Watch(ctx context.Context, every time.Duration, report func(appID uint64, name string)) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		id := l.Sys.RunningAppID()
		l.mu.Lock()
		prev := l.lastSeen
		l.lastSeen = id
		backToBP := prev != 0 && id == 0 && l.active && l.mode == "steam"
		l.mu.Unlock()
		if id == prev {
			continue
		}
		name := ""
		if g, ok := l.game(id); ok {
			name = g.Name
		}
		report(id, name)
		if backToBP {
			_ = l.Sys.OpenURI("steam://open/bigpicture")
		}
	}
}
