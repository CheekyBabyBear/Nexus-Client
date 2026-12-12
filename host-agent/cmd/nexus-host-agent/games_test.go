package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
)

func TestGamesCommand(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "agent.json")
	exe := filepath.Join(dir, "Games", "Undertale", "UNDERTALE.exe")
	os.MkdirAll(filepath.Dir(exe), 0o755)
	os.WriteFile(exe, []byte("x"), 0o644)
	var out bytes.Buffer

	if err := gamesCmd(cfgPath, []string{"add", "Bad ID", exe}, &out); err == nil {
		t.Fatal("bad id accepted")
	}
	if err := gamesCmd(cfgPath, []string{"add", "nope", filepath.Join(dir, "x.exe")}, &out); err == nil {
		t.Fatal("missing file accepted")
	}
	if err := gamesCmd(cfgPath, []string{"add", "undertale", `"` + exe + `"`, "Under", "tale"}, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "launch=game:undertale") {
		t.Fatalf("out: %s", out.String())
	}

	// A config that can't be parsed is never overwritten.
	bad := filepath.Join(dir, "bad.json")
	os.WriteFile(bad, []byte("{not json"), 0o600)
	if err := gamesCmd(bad, []string{"add", "x", exe}, &out); err == nil {
		t.Fatal("overwrote an unreadable config")
	}
	if b, _ := os.ReadFile(bad); string(b) != "{not json" {
		t.Fatal("config changed")
	}

	// A save by the running agent (for example a new ticket key) keeps the list on disk.
	running := config.LoadOrDefault(cfgPath)
	if err := gamesCmd(cfgPath, []string{"add", "second", exe}, &out); err != nil {
		t.Fatal(err)
	}
	running.TicketPublicKey = "k"
	if err := running.Save(); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(cfgPath)
	if err != nil || len(c.Games) != 2 || c.Games[0].Name != "Under tale" || c.Games[0].Path != exe || c.TicketPublicKey != "k" {
		t.Fatalf("config: %v %+v", err, c)
	}

	out.Reset()
	if err := gamesCmd(cfgPath, []string{"list"}, &out); err != nil || !strings.Contains(out.String(), "undertale") {
		t.Fatalf("list: %v %s", err, out.String())
	}
	if err := gamesCmd(cfgPath, []string{"remove", "second"}, &out); err != nil {
		t.Fatal(err)
	}
	if err := gamesCmd(cfgPath, []string{"remove", "second"}, &out); err == nil {
		t.Fatal("removed twice")
	}
	if c, _ := config.Load(cfgPath); len(c.Games) != 1 {
		t.Fatalf("after remove: %+v", c.Games)
	}
}
