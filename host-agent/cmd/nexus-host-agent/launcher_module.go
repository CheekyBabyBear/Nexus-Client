package main

import (
	"context"
	"encoding/json"
	"log"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/launcher"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
)

// launcherModule keeps NEXUS up to date with the apps on this PC and shows the owner's launcher
// window while a Whole PC session runs.
type launcherModule struct {
	a   *agent
	cat *apps.Catalog
	l   *launcher.Launcher
}

func newLauncherModule(ctx context.Context, a *agent) *launcherModule {
	cat := apps.NewCatalog(apps.DefaultRoots())
	m := &launcherModule{a: a, cat: cat, l: launcher.New(cat.Resolve, apps.Open, launcher.NewWindow())}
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
				list := m.cat.Refresh()
				b, _ := json.Marshal(list)
				if string(b) != last {
					last = string(b)
					m.send(list)
				}
			}
		}
	}()
	return m
}

func (m *launcherModule) send(list []apps.App) {
	if list == nil {
		list = []apps.App{}
	}
	m.a.client.Send(map[string]any{"type": "apps.list", "apps": list})
}

func (m *launcherModule) setConfig(c launcher.Config) {
	m.l.SetConfig(c)
	c = m.l.Config()
	log.Printf("launcher: %d shortcuts, %s theme, enabled=%v", len(c.Apps), c.Theme, c.Enabled)
}

func (m *launcherModule) onConn(w control.Welcome) {
	if len(w.Config.Launcher) > 0 {
		var c launcher.Config
		if json.Unmarshal(w.Config.Launcher, &c) == nil {
			m.setConfig(c)
		}
	}
	go m.send(m.cat.Refresh())
	// After a reconnect, match the session that is running (if any).
	m.onLease(m.a.mgr.Current())
}

// onLease runs when a session starts or ends.
func (m *launcherModule) onLease(l *session.Lease) {
	if l != nil && l.Mode == "desktop" {
		m.show()
		return
	}
	m.l.Hide()
}

func (m *launcherModule) show() {
	if err := m.l.Show(); err != nil {
		log.Printf("launcher: %v", err)
	}
}

func (m *launcherModule) handle(c control.Command) bool {
	switch c.Type {
	case "launcher.config":
		var cfg launcher.Config
		if json.Unmarshal(c.Raw, &cfg) == nil {
			m.setConfig(cfg)
			if cur := m.a.mgr.Current(); cur != nil && cur.Mode == "desktop" && !m.l.Active() {
				m.show() // shortcuts were just added during a Whole PC session
			}
		}
		return true
	case "apps.refresh":
		go m.send(m.cat.Refresh())
		return true
	case "session.mode":
		// Switching modes within a turn: show the launcher for Whole PC, hide it for Steam.
		var p struct {
			LeaseID string `json:"leaseId"`
			Mode    string `json:"mode"`
		}
		if json.Unmarshal(c.Raw, &p) == nil {
			if cur := m.a.mgr.Current(); cur != nil && cur.LeaseID == p.LeaseID {
				if p.Mode == "desktop" {
					m.show()
				} else {
					m.l.Hide()
				}
			}
		}
		return false // Steam mode handling still runs
	}
	return false
}
