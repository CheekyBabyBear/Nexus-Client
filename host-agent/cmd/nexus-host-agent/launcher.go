package main

import (
	"context"
	"encoding/json"
	"log"
	"path/filepath"
	"strconv"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/steam"
	"github.com/CheekyBabyBear/idk/host-agent/internal/stream"
)

// newSteam sets up Steam Gaming Mode. Returns nil when Steam is not installed (Whole PC only).
func newSteam(cfg *config.Config, simulate bool) *steam.Launcher {
	root := steam.DetectRoot(cfg.Steam.Path)
	var sys steam.System
	if simulate {
		if root == "" {
			return nil
		}
		sys = &steam.SimSystem{RunningFile: filepath.Join(root, "nexus-sim-running")}
	} else {
		if root == "" {
			log.Printf("steam: not found; Steam Gaming Mode unavailable")
			return nil
		}
		sys = steam.NewSystem(root)
	}
	cfg.Steam.Path = root
	l := steam.NewLauncher(root, sys)
	open := apps.Open
	if simulate {
		open = func(p string) error { log.Printf("sim: open %s", p); return nil }
	}
	path := cfg.Path()
	l.SetCustom(func() []steam.Game { return customGames(path) }, open)
	return l
}

// customGames re-reads the games listed in the config, so "nexus-host-agent games add" takes effect
// at the next library scan without restarting the agent.
func customGames(path string) []steam.Game {
	c, err := config.Load(path)
	if err != nil {
		return nil
	}
	specs := make([]steam.CustomSpec, 0, len(c.Games))
	for _, g := range c.Games {
		specs = append(specs, steam.CustomSpec{ID: g.ID, Name: g.Name, Path: g.Path})
	}
	return steam.CustomGames(specs)
}

// simWithLauncher is the simulated streamer plus the (simulated) Steam launcher.
type simWithLauncher struct {
	*session.SimulatedStreamer
	l stream.Launcher
}

func (s *simWithLauncher) Prepare(ctx context.Context, l session.Lease) error {
	if err := s.SimulatedStreamer.Prepare(ctx, l); err != nil {
		return err
	}
	return s.l.Prepare(ctx, l.Mode)
}

func (s *simWithLauncher) Stop(ctx context.Context) session.Cleanup {
	c := s.SimulatedStreamer.Stop(ctx)
	_ = s.l.Stop(ctx)
	return c
}

// steamModule handles the Steam commands. Every command must name the lease this PC is running.
func steamModule(ctx context.Context, a *agent, l *steam.Launcher) (func(control.Command) bool, func(control.Welcome)) {
	sendLibrary := func(games []steam.Game) {
		if len(games) > 3000 {
			games = games[:3000]
		}
		a.client.Send(map[string]any{"type": "steam.library", "games": games})
	}
	go func() {
		// Rescan periodically; only send when the set changed.
		last := ""
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				g := l.Refresh()
				b, _ := json.Marshal(g)
				if string(b) != last {
					last = string(b)
					sendLibrary(g)
				}
			}
		}
	}()
	go l.Watch(ctx, 3*time.Second, func(id uint64, name string) {
		lease := ""
		if c := a.mgr.Current(); c != nil {
			lease = c.LeaseID
		}
		a.client.Send(map[string]any{"type": "steam.game", "leaseId": lease, "appId": strconv.FormatUint(id, 10), "name": name})
	})

	current := func(leaseID string) bool { c := a.mgr.Current(); return c != nil && c.LeaseID == leaseID }
	result := func(cmd string, leaseID string, err error, extra map[string]any) {
		m := map[string]any{"type": "steam.result", "command": cmd, "leaseId": leaseID, "ok": err == nil}
		if err != nil {
			m["error"] = err.Error()
		}
		for k, v := range extra {
			m[k] = v
		}
		a.client.Send(m)
	}
	handle := func(c control.Command) bool {
		var p struct {
			LeaseID string `json:"leaseId"`
			AppID   string `json:"appId"`
			Mode    string `json:"mode"`
		}
		switch c.Type {
		case "steam.launch", "steam.bigpicture", "session.mode", "steam.refresh":
		default:
			return false
		}
		if json.Unmarshal(c.Raw, &p) != nil {
			return true
		}
		if c.Type == "steam.refresh" {
			sendLibrary(l.Refresh())
			return true
		}
		if !current(p.LeaseID) {
			result(c.Type, p.LeaseID, errNotCurrent, nil)
			return true
		}
		switch c.Type {
		case "steam.launch":
			id, err := strconv.ParseUint(p.AppID, 10, 64)
			if err != nil {
				result(c.Type, p.LeaseID, steam.ErrNotInLibrary, nil)
				return true
			}
			g, err := l.Launch(id)
			result(c.Type, p.LeaseID, err, map[string]any{"appId": p.AppID, "name": g.Name})
		case "steam.bigpicture":
			result(c.Type, p.LeaseID, l.ReturnToBigPicture(), nil)
		case "session.mode":
			if p.Mode != "steam" && p.Mode != "desktop" {
				return true
			}
			result(c.Type, p.LeaseID, l.SwitchMode(p.Mode), map[string]any{"mode": p.Mode})
		}
		return true
	}
	onConn := func(control.Welcome) { go sendLibrary(l.Refresh()) }
	return handle, onConn
}

type agentErr string

func (e agentErr) Error() string { return string(e) }

const errNotCurrent = agentErr("that session is not running on this PC")

