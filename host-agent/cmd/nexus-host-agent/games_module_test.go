package main

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/steam"
)

func TestSlugFor(t *testing.T) {
	taken := map[string]bool{"chiaki-ng": true}
	for in, want := range map[string]string{"chiaki-ng": "chiaki-ng-2", "Baldur's Gate 3": "baldur-s-gate-3", "!!!": "game", "": "game"} {
		if got := slugFor(in, func(s string) bool { return taken[s] }); got != want || !steam.ValidCustomID(got) {
			t.Fatalf("slugFor(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestGamesModuleAddFromAppKeyAndRemove(t *testing.T) {
	dir := t.TempDir()
	menu := filepath.Join(dir, "Start Menu")
	lnk := filepath.Join(menu, "chiaki-ng", "chiaki-ng.lnk")
	if err := os.MkdirAll(filepath.Dir(lnk), 0o755); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(lnk, []byte("x"), 0o600)
	cfgPath := filepath.Join(dir, "agent.json")
	cfg := config.LoadOrDefault(cfgPath)
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	m := &gamesModule{cat: apps.NewCatalog([]string{menu}), cfgPath: cfgPath}

	if _, err := m.apply("games.add", "nothex", "x", ""); err == nil {
		t.Fatal("a bad key must be refused")
	}
	if _, err := m.apply("games.add", "0123456789abcdef", "x", ""); err == nil {
		t.Fatal("an unknown key must be refused")
	}
	key := apps.KeyFor(lnk)
	if _, err := m.apply("games.add", key, "PS4 Remote Play", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := m.apply("games.add", key, "PS4", ""); err != nil { // same app again: renamed, not doubled
		t.Fatal(err)
	}
	c, _ := config.Load(cfgPath)
	if len(c.Games) != 1 || c.Games[0].ID != "ps4-remote-play" || c.Games[0].Name != "PS4" || c.Games[0].Path != lnk {
		t.Fatalf("games %+v", c.Games)
	}
	g := steam.CustomGames([]steam.CustomSpec{{ID: c.Games[0].ID, Name: c.Games[0].Name, Path: c.Games[0].Path}})
	if len(g) != 1 || g[0].InstallDir != "" {
		t.Fatalf("shortcut game %+v", g)
	}
	if _, err := m.apply("games.remove", "", "", "123"); err == nil {
		t.Fatal("removing an unknown game must fail")
	}
	if name, err := m.apply("games.remove", "", "", itoa(steam.CustomGameID("ps4-remote-play"))); err != nil || name != "PS4" {
		t.Fatalf("remove: %q %v", name, err)
	}
	c, _ = config.Load(cfgPath)
	if len(c.Games) != 0 {
		t.Fatalf("still %+v", c.Games)
	}
}

func itoa(n uint64) string { return strconv.FormatUint(n, 10) }
