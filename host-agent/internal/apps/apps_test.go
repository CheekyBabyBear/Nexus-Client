package apps

import (
	"os"
	"path/filepath"
	"testing"
)

func touch(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestScanFindsShortcutsSkipsJunk(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	touch(t, filepath.Join(a, "Discord Inc", "Discord.lnk"))
	touch(t, filepath.Join(a, "Discord Inc", "Uninstall Discord.lnk"))
	touch(t, filepath.Join(a, "Spotify.lnk"))
	touch(t, filepath.Join(a, "notes.txt"))
	touch(t, filepath.Join(a, "Tools", "Read Me.url"))
	touch(t, filepath.Join(a, "1", "2", "3", "4", "5", "Deep.lnk"))
	touch(t, filepath.Join(b, "spotify.lnk")) // same name on the desktop: listed once
	touch(t, filepath.Join(b, "Epic Games.url"))

	got := Scan([]string{a, b, filepath.Join(a, "missing")})
	names := []string{}
	for _, x := range got {
		names = append(names, x.Name)
		if len(x.Key) != 16 {
			t.Fatalf("bad key %q", x.Key)
		}
	}
	want := []string{"Discord", "Epic Games", "Spotify"}
	if len(names) != len(want) {
		t.Fatalf("got %v want %v", names, want)
	}
	for i := range want {
		if names[i] != want[i] {
			t.Fatalf("got %v want %v", names, want)
		}
	}
	if got[0].Folder != "Discord Inc" || got[2].Folder != "" {
		t.Fatalf("folders: %+v", got)
	}
}

func TestCatalogResolve(t *testing.T) {
	d := t.TempDir()
	p := filepath.Join(d, "Game.lnk")
	touch(t, p)
	c := NewCatalog([]string{d})
	list := c.Refresh()
	if got, ok := c.Resolve(list[0].Key); !ok || got != p {
		t.Fatalf("resolve: %q %v", got, ok)
	}
	if _, ok := c.Resolve("0000000000000000"); ok {
		t.Fatal("unknown key resolved")
	}
	os.Remove(p)
	if _, ok := c.Resolve(list[0].Key); ok {
		t.Fatal("deleted shortcut resolved")
	}
}
