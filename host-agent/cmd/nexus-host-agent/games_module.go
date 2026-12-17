package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/steam"
)

// gamesModule lets the PC's owner add custom games from the NEXUS website. The website only names one
// of the apps this PC reported (by its opaque key) and a display name; the path is looked up here and
// never leaves the PC, the same as for the Whole PC launcher.
type gamesModule struct {
	a       *agent
	cat     *apps.Catalog
	cfgPath string
	lib     *steam.Launcher
}

var (
	appKeyPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)
	nonSlug       = regexp.MustCompile(`[^a-z0-9]+`)
)

// slugFor makes a custom game ID from its name (like "chiaki-ng"), unique among the config's games.
func slugFor(name string, taken func(string) bool) string {
	base := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if len(base) > 28 {
		base = strings.Trim(base[:28], "-")
	}
	if base == "" {
		base = "game"
	}
	id := base
	for i := 2; taken(id) && i < 1000; i++ {
		id = base + "-" + strconv.Itoa(i)
	}
	return id
}

func (m *gamesModule) handle(c control.Command) bool {
	if c.Type != "games.add" && c.Type != "games.remove" {
		return false
	}
	var p struct {
		Key   string `json:"key"`
		Name  string `json:"name"`
		AppID string `json:"appId"`
	}
	if json.Unmarshal(c.Raw, &p) != nil {
		return true
	}
	name, err := m.apply(c.Type, p.Key, p.Name, p.AppID)
	res := map[string]any{"type": "games.result", "command": c.Type, "ok": err == nil, "name": name}
	if err != nil {
		res["error"] = err.Error()
	} else {
		m.a.client.Send(map[string]any{"type": "steam.library", "games": m.lib.Refresh()})
	}
	m.a.client.Send(res)
	return true
}

func (m *gamesModule) apply(kind, key, name, appID string) (string, error) {
	cfg, err := config.Load(m.cfgPath)
	if err != nil {
		return name, errors.New("the PC could not read its NEXUS settings")
	}
	if kind == "games.remove" {
		id, err := strconv.ParseUint(appID, 10, 64)
		if err != nil {
			return "", errNoSuchGame
		}
		var removed string
		err = removeCustomGame(cfg, func(g config.Game) bool {
			if steam.CustomGameID(g.ID) == id {
				removed = g.Name
				return true
			}
			return false
		})
		return removed, err
	}
	if !appKeyPattern.MatchString(key) {
		return name, errors.New("pick an app from the list")
	}
	path, ok := m.cat.Resolve(key)
	if !ok {
		m.cat.Refresh() // the list may be newer than our last scan
		if path, ok = m.cat.Resolve(key); !ok {
			return name, errors.New("that app is no longer on this PC")
		}
	}
	if path, err = steam.CheckCustomPath(path); err != nil {
		return name, err
	}
	name = strings.TrimSpace(name)
	// Adding the same app again updates its name instead of listing it twice.
	id := ""
	for _, g := range cfg.Games {
		if strings.EqualFold(g.Path, path) {
			id = g.ID
		}
	}
	if id == "" {
		taken := map[string]bool{}
		for _, g := range cfg.Games {
			taken[g.ID] = true
		}
		id = slugFor(name, func(s string) bool { return taken[s] })
	}
	return name, saveCustomGame(cfg, id, path, name)
}
