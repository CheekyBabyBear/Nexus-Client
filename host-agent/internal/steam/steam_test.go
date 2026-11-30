package steam

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func write(t *testing.T, p, s string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func manifest(id, name, dir string, flags int) string {
	return `"AppState"
{
	"appid"		"` + id + `"
	"name"		"` + name + `"
	"StateFlags"		"` + itoa(flags) + `"
	"installdir"		"` + dir + `"
	"SizeOnDisk"		"123456"
	"LastUpdated"		"1700000000"
	"UserConfig" { "language" "english" }
}`
}
func itoa(n int) string { return strings.TrimSpace(strings.Repeat(" ", 0) + string(rune('0'+n%10))) }

// shortcutsVDF builds a binary shortcuts.vdf like Steam writes.
func shortcutsVDF(entries []Shortcut) []byte {
	var b bytes.Buffer
	str := func(k, v string) { b.WriteByte(1); b.WriteString(k); b.WriteByte(0); b.WriteString(v); b.WriteByte(0) }
	u32 := func(k string, v uint32) {
		b.WriteByte(2)
		b.WriteString(k)
		b.WriteByte(0)
		binary.Write(&b, binary.LittleEndian, v)
	}
	b.WriteByte(0)
	b.WriteString("shortcuts")
	b.WriteByte(0)
	for i, e := range entries {
		b.WriteByte(0)
		b.WriteString(itoa(i))
		b.WriteByte(0)
		u32("appid", e.AppID)
		str("AppName", e.Name)
		str("Exe", `"`+e.Exe+`"`)
		str("StartDir", `"`+e.StartDir+`"`)
		h := uint32(0)
		if e.Hidden {
			h = 1
		}
		u32("IsHidden", h)
		b.WriteByte(0)
		b.WriteString("tags")
		b.WriteByte(0)
		b.WriteByte(8)
		b.WriteByte(8)
	}
	b.WriteByte(8)
	b.WriteByte(8)
	return b.Bytes()
}

func fixture(t *testing.T) (root, lib2 string) {
	root = t.TempDir()
	lib2 = t.TempDir()
	write(t, filepath.Join(root, "steamapps", "libraryfolders.vdf"), `"libraryfolders"
{
	"0" { "path" "`+strings.ReplaceAll(root, `\`, `\\`)+`" "apps" { "620" "1" } }
	"1" { "path" "`+strings.ReplaceAll(lib2, `\`, `\\`)+`" }
}`)
	write(t, filepath.Join(root, "steamapps", "appmanifest_620.acf"), manifest("620", "Portal 2", "Portal 2", 4))
	write(t, filepath.Join(root, "steamapps", "appmanifest_228980.acf"), manifest("228980", "Steamworks Common Redistributables", "Steamworks Shared", 4))
	write(t, filepath.Join(lib2, "steamapps", "appmanifest_570.acf"), manifest("570", "Dota 2", "dota 2 beta", 4))
	write(t, filepath.Join(lib2, "steamapps", "appmanifest_730.acf"), manifest("730", "Counter-Strike 2", "Counter-Strike Global Offensive", 2)) // still downloading
	write(t, filepath.Join(lib2, "steamapps", "appmanifest_1493710.acf"), manifest("1493710", "Proton Experimental", "Proton - Experimental", 4))
	os.MkdirAll(filepath.Join(root, "userdata", "12345", "config"), 0o755)
	os.WriteFile(filepath.Join(root, "userdata", "12345", "config", "shortcuts.vdf"), shortcutsVDF([]Shortcut{
		{AppID: 3000000001, Name: "Minecraft Launcher", Exe: `C:\Games\Minecraft\launcher.exe`, StartDir: `C:\Games\Minecraft\`},
		{AppID: 3000000002, Name: "Hidden Thing", Exe: `C:\x.exe`, StartDir: `C:\`, Hidden: true},
	}), 0o644)
	return
}

func TestLibrary(t *testing.T) {
	root, lib2 := fixture(t)
	if got := LibraryFolders(root); len(got) != 2 || got[1] != filepath.Clean(lib2) {
		t.Fatalf("folders: %v", got)
	}
	games := Library(root)
	var names []string
	for _, g := range games {
		names = append(names, g.Name)
	}
	if strings.Join(names, ",") != "Dota 2,Portal 2,Minecraft Launcher" {
		t.Fatalf("games: %v", names)
	}
	if games[2].AppID != ShortcutGameID(3000000001) || games[2].Kind != "shortcut" {
		t.Fatalf("shortcut: %+v", games[2])
	}
	if games[1].InstallDir != filepath.Join(root, "steamapps", "common", "Portal 2") || games[1].SizeBytes != 123456 {
		t.Fatalf("portal: %+v", games[1])
	}
}

func TestParseTextEdgeCases(t *testing.T) {
	kv, err := ParseText([]byte("// comment\n\"a\" { \"b\" \"x \\\"q\\\" y\" c d [$WIN32] }"))
	if err != nil || kv.Str("A", "B") != `x "q" y` || kv.Str("a", "c") != "d" {
		t.Fatalf("%v %+v", err, kv)
	}
	for _, bad := range []string{`"a" { "b" "c"`, `"a" "b" }`, `"a" "unterminated`, strings.Repeat(`"a" {`, 40)} {
		if _, err := ParseText([]byte(bad)); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if _, err := ParseShortcuts([]byte{0, 's', 0, 9}); err == nil {
		t.Error("bad binary accepted")
	}
}

type fakeSys struct {
	mu      sync.Mutex
	uris    []string
	running uint64
	procs   []string
	killed  []string
}

func (f *fakeSys) OpenURI(u string) error { f.mu.Lock(); f.uris = append(f.uris, u); f.mu.Unlock(); return nil }
func (f *fakeSys) RunningAppID() uint64   { f.mu.Lock(); defer f.mu.Unlock(); return f.running }
func (f *fakeSys) KillMatching(m func(string) bool) int {
	n := 0
	for _, p := range f.procs {
		if m(p) {
			f.killed = append(f.killed, p)
			n++
		}
	}
	return n
}

func TestLauncher(t *testing.T) {
	root, _ := fixture(t)
	sys := &fakeSys{}
	l := NewLauncher(root, sys)
	ctx := context.Background()
	if _, err := l.Launch(620); err == nil {
		t.Fatal("launch before session")
	}
	l.Prepare(ctx, "desktop")
	if _, err := l.Launch(620); err == nil {
		t.Fatal("launch in desktop mode")
	}
	l.Prepare(ctx, "steam")
	if _, err := l.Launch(999999); err != ErrNotInLibrary {
		t.Fatalf("unknown app: %v", err)
	}
	if _, err := l.Launch(730); err != ErrNotInLibrary { // not fully installed
		t.Fatalf("partial install: %v", err)
	}
	g, err := l.Launch(620)
	if err != nil || g.Name != "Portal 2" {
		t.Fatal(err)
	}
	if sys.uris[0] != "steam://open/bigpicture" || sys.uris[1] != "steam://rungameid/620" {
		t.Fatalf("uris: %v", sys.uris)
	}
	if _, err := l.Launch(ShortcutGameID(3000000001)); err != nil {
		t.Fatal(err)
	}
	if sys.uris[2] != "steam://rungameid/12884901890066571264" && !strings.HasPrefix(sys.uris[2], "steam://rungameid/") {
		t.Fatalf("shortcut uri %v", sys.uris[2])
	}

	// Stop closes only the game's own processes.
	sys.running = 620
	portal := filepath.Join(root, "steamapps", "common", "Portal 2", "portal2.exe")
	sys.procs = []string{portal, filepath.Join(root, "steamapps", "common", "Portal 2 Mods", "x.exe"), filepath.Join(root, "steam.exe"), `C:\Windows\explorer.exe`}
	l.Stop(ctx)
	if len(sys.killed) != 1 || sys.killed[0] != portal {
		t.Fatalf("killed: %v", sys.killed)
	}
	if sys.uris[len(sys.uris)-1] != "steam://close/bigpicture" {
		t.Fatal("big picture not closed")
	}
	if _, err := l.Launch(620); err == nil {
		t.Fatal("launch after stop")
	}
}

func TestWatchReportsGamesAndReturnsToBigPicture(t *testing.T) {
	root, _ := fixture(t)
	sys := &fakeSys{}
	l := NewLauncher(root, sys)
	l.Prepare(context.Background(), "steam")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var reports []string
	go l.Watch(ctx, 10*time.Millisecond, func(id uint64, name string) { mu.Lock(); reports = append(reports, name); mu.Unlock() })
	sys.mu.Lock()
	sys.running = 570
	sys.mu.Unlock()
	time.Sleep(50 * time.Millisecond)
	sys.mu.Lock()
	sys.running = 0
	sys.mu.Unlock()
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(reports) != 2 || reports[0] != "Dota 2" || reports[1] != "" {
		t.Fatalf("reports: %v", reports)
	}
	sys.mu.Lock()
	defer sys.mu.Unlock()
	if sys.uris[len(sys.uris)-1] != "steam://open/bigpicture" {
		t.Fatalf("did not return to Big Picture: %v", sys.uris)
	}
}
