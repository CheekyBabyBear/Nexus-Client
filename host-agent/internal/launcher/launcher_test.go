package launcher

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
)

type fakeWin struct {
	mu     sync.Mutex
	opened []string
	closed int
}

func (f *fakeWin) Open(u string) error {
	f.mu.Lock()
	f.opened = append(f.opened, u)
	f.mu.Unlock()
	return nil
}
func (f *fakeWin) Close() { f.mu.Lock(); f.closed++; f.mu.Unlock() }

type rig struct {
	l      *Launcher
	win    *fakeWin
	mu     sync.Mutex
	opened []string
}

func newRig() *rig {
	r := &rig{win: &fakeWin{}}
	paths := map[string]string{"aaaaaaaaaaaaaaaa": `C:\Start\Discord.lnk`, "bbbbbbbbbbbbbbbb": `C:\Start\Spotify.lnk`, "cccccccccccccccc": `C:\Start\Other.lnk`}
	resolve := func(k string) (string, bool) { p, ok := paths[k]; return p, ok }
	open := func(p string) error { r.mu.Lock(); r.opened = append(r.opened, p); r.mu.Unlock(); return nil }
	r.l = New(resolve, open, r.win)
	r.l.SetConfig(Config{Enabled: true, Theme: "steam", Apps: []Entry{{"aaaaaaaaaaaaaaaa", "Discord"}, {"bbbbbbbbbbbbbbbb", "Spotify"}}})
	return r
}

func launch(t *testing.T, base, token, key string) int {
	t.Helper()
	req, _ := http.NewRequest("POST", base+"/launch", strings.NewReader(`{"key":"`+key+`"}`))
	req.Header.Set("X-Nexus-Token", token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

func TestShowServesThemedStateAndLaunchesOnlyChosenApps(t *testing.T) {
	r := newRig()
	defer r.l.Close()
	if err := r.l.Show(); err != nil {
		t.Fatal(err)
	}
	if len(r.win.opened) != 1 {
		t.Fatalf("window not opened: %v", r.win.opened)
	}
	u, _ := url.Parse(r.win.opened[0])
	if u.Hostname() != "127.0.0.1" {
		t.Fatalf("not loopback: %s", u)
	}
	base, token := "http://"+u.Host, u.Query().Get("t")

	res, err := http.Get(base + "/state?t=" + token)
	if err != nil {
		t.Fatal(err)
	}
	var s struct {
		Theme string  `json:"theme"`
		Apps  []Entry `json:"apps"`
	}
	_ = json.NewDecoder(res.Body).Decode(&s)
	res.Body.Close()
	if s.Theme != "steam" || len(s.Apps) != 2 || s.Apps[0].Name != "Discord" {
		t.Fatalf("state: %+v", s)
	}
	if res.Header.Get("Content-Security-Policy") == "" {
		t.Fatal("missing CSP")
	}

	if c := launch(t, base, token, "bbbbbbbbbbbbbbbb"); c != 204 {
		t.Fatalf("launch chosen app: %d", c)
	}
	if c := launch(t, base, token, "cccccccccccccccc"); c != 404 { // on the PC but not picked by the owner
		t.Fatalf("launch unpicked app: %d", c)
	}
	if c := launch(t, base, "wrong", "aaaaaaaaaaaaaaaa"); c != 403 {
		t.Fatalf("bad token: %d", c)
	}
	if len(r.opened) != 1 || r.opened[0] != `C:\Start\Spotify.lnk` {
		t.Fatalf("opened: %v", r.opened)
	}

	// Another host name (DNS rebinding) is refused even with the token.
	req, _ := http.NewRequest("GET", base+"/state?t="+token, nil)
	req.Host = "evil.example"
	res, _ = http.DefaultClient.Do(req)
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("foreign host: %d", res.StatusCode)
	}

	// After the session ends the old token is dead and the window is closed.
	r.l.Hide()
	if r.win.closed != 1 {
		t.Fatal("window not closed")
	}
	if c := launch(t, base, token, "aaaaaaaaaaaaaaaa"); c != 403 {
		t.Fatalf("launch after hide: %d", c)
	}
}

func TestShowDoesNothingWhenOffOrEmpty(t *testing.T) {
	r := newRig()
	defer r.l.Close()
	r.l.SetConfig(Config{Enabled: false, Theme: "nexus", Apps: []Entry{{"aaaaaaaaaaaaaaaa", "Discord"}}})
	_ = r.l.Show()
	r.l.SetConfig(Config{Enabled: true, Theme: "nexus"})
	_ = r.l.Show()
	if len(r.win.opened) != 0 || r.l.Active() {
		t.Fatal("launcher opened while off or empty")
	}
}

func TestTurningOffClosesAnOpenLauncher(t *testing.T) {
	r := newRig()
	defer r.l.Close()
	_ = r.l.Show()
	r.l.SetConfig(Config{Enabled: false, Theme: "pink"})
	if r.l.Active() || r.win.closed != 1 {
		t.Fatal("launcher still open after being turned off")
	}
	if r.l.Config().Theme != "nexus" {
		t.Fatal("unknown theme not replaced")
	}
}
