package steam

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"
)

func TestCustomGameID(t *testing.T) {
	a, b := CustomGameID("undertale"), CustomGameID("fnaf-sotm")
	if a == b || a&0xFFFFFFFF != 0x03000000 || a>>32 == 0 {
		t.Fatalf("ids %d %d", a, b)
	}
	if CustomGameID("undertale") != a {
		t.Fatal("not stable")
	}
	// Must match customGameId() in apps/web/src/app/figure.js.
	if got := fmt.Sprint(a); got != "14092234924580929536" {
		t.Fatalf("undertale id changed: %s", got)
	}
	for _, id := range []string{"undertale", "fnaf-sotm", "a", "rdr2"} {
		if !ValidCustomID(id) {
			t.Fatalf("%s should be valid", id)
		}
	}
	for _, id := range []string{"", "-x", "Undertale", "a b", "../x", "x_y", "abcdefghijklmnopqrstuvwxyz0123456789"} {
		if ValidCustomID(id) {
			t.Fatalf("%q should be invalid", id)
		}
	}
}

func TestCustomGamesSkipsBadEntries(t *testing.T) {
	root := t.TempDir()
	ut := filepath.Join(root, "Games", "Undertale", "UNDERTALE.exe")
	write(t, ut, "x")
	txt := filepath.Join(root, "Games", "Notes", "readme.txt")
	write(t, txt, "x")
	got := CustomGames([]CustomSpec{
		{ID: "undertale", Name: "Undertale", Path: `"` + ut + `"`},
		{ID: "undertale", Name: "Twice", Path: ut},       // duplicate ID
		{ID: "Bad ID", Path: ut},                         // invalid ID
		{ID: "notes", Path: txt},                         // not a program
		{ID: "gone", Path: filepath.Join(root, "x.exe")}, // missing
		{ID: "relative", Path: "x.exe"},                  // not a full path
		{ID: "noname", Path: ut},
	})
	if len(got) != 2 || got[0].Name != "Undertale" || got[0].Kind != "custom" || got[0].Exe != ut || got[1].Name != "UNDERTALE" {
		t.Fatalf("got %+v", got)
	}
}

func TestLaunchCustomGame(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	ut := filepath.Join(root, "SteamGames", "steamapps", "common", "Undertale", "UNDERTALE.exe")
	write(t, ut, "x")
	sys := &fakeSys{}
	l := NewLauncher(root, sys)
	var opened []string
	l.SetCustom(func() []Game { return CustomGames([]CustomSpec{{ID: "undertale", Name: "Undertale", Path: ut}}) },
		func(p string) error { opened = append(opened, p); return nil })

	id := CustomGameID("undertale")
	if _, err := l.Launch(id); err == nil {
		t.Fatal("launched with no session")
	}
	l.Prepare(ctx, "steam")
	g, err := l.Launch(id)
	if err != nil || g.Name != "Undertale" || len(opened) != 1 || opened[0] != ut {
		t.Fatalf("launch: %v %+v %v", err, g, opened)
	}
	for _, u := range sys.uris {
		if u != "steam://open/bigpicture" {
			t.Fatalf("custom game went through Steam: %v", sys.uris)
		}
	}

	// Ending the session closes only processes in the game's own folder.
	other := filepath.Join(root, "SteamGames", "steamapps", "common", "Other", "other.exe")
	sys.procs = []string{ut, other, `C:\Windows\explorer.exe`}
	l.Stop(ctx)
	if len(sys.killed) != 1 || sys.killed[0] != ut {
		t.Fatalf("killed: %v", sys.killed)
	}
}

func TestCustomMatcherRefusesBroadFolders(t *testing.T) {
	for _, dir := range []string{`/`, `/Games`, `/data/Games`, `/data/steamapps/common`, `/x/Program Files`} {
		if customMatcher(filepath.FromSlash(dir)) != nil {
			t.Fatalf("%s should not be closed as a game folder", dir)
		}
	}
	if customMatcher(filepath.FromSlash(`/data/Games/Undertale`)) == nil {
		t.Fatal("game folder refused")
	}
}
