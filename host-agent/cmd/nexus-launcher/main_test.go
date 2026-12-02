package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
)

func newTestServer(t *testing.T) (*server, *httptest.Server, *[]string) {
	t.Helper()
	dir := t.TempDir()
	for _, f := range []string{"Discord.lnk", "Spotify.lnk", "Uninstall Discord.lnk"} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	opened := &[]string{}
	s := &server{cat: apps.NewCatalog([]string{dir}), open: func(p string) error { *opened = append(*opened, p); return nil },
		file: filepath.Join(t.TempDir(), "launcher.json"), token: "tok"}
	s.load()
	s.refresh()
	ts := httptest.NewServer(nil)
	s.host = ts.Listener.Addr().String()
	ts.Config.Handler = s.handler()
	t.Cleanup(ts.Close)
	return s, ts, opened
}

func call(t *testing.T, ts *httptest.Server, method, path, token string, body any) (*http.Response, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req, _ := http.NewRequest(method, ts.URL+path, &buf)
	if token != "" {
		req.Header.Set("X-Nexus-Token", token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res, out
}

func TestStandaloneLauncher(t *testing.T) {
	s, ts, opened := newTestServer(t)
	if r, _ := call(t, ts, "GET", "/state", "", nil); r.StatusCode != 403 {
		t.Fatalf("no token: %d", r.StatusCode)
	}
	if r, _ := call(t, ts, "GET", "/state", "wrong", nil); r.StatusCode != 403 {
		t.Fatalf("bad token: %d", r.StatusCode)
	}
	_, st := call(t, ts, "GET", "/state", "tok", nil)
	all := st["apps"].([]any)
	if len(all) != 2 { // the uninstaller is filtered out
		t.Fatalf("apps: %v", all)
	}
	discord := all[0].(map[string]any)["key"].(string)
	spotify := all[1].(map[string]any)["key"].(string)

	// Not chosen yet, so it can't be launched.
	if r, _ := call(t, ts, "POST", "/launch", "tok", map[string]string{"key": discord}); r.StatusCode != 404 {
		t.Fatalf("launch unchosen: %d", r.StatusCode)
	}
	// Unknown keys and duplicates are dropped; bad themes are refused.
	if r, _ := call(t, ts, "POST", "/settings", "tok", map[string]any{"theme": "pink", "keys": []string{discord}}); r.StatusCode != 400 {
		t.Fatalf("bad theme: %d", r.StatusCode)
	}
	_, st = call(t, ts, "POST", "/settings", "tok", map[string]any{"theme": "steam", "keys": []string{spotify, "deadbeefdeadbeef", spotify, discord}})
	if got := st["shortcuts"].([]any); len(got) != 2 || got[0].(map[string]any)["key"] != spotify || st["theme"] != "steam" {
		t.Fatalf("saved: %v", st)
	}
	if r, _ := call(t, ts, "POST", "/launch", "tok", map[string]string{"key": discord}); r.StatusCode != 204 || len(*opened) != 1 {
		t.Fatalf("launch: %d %v", r.StatusCode, *opened)
	}
	// Settings survive a restart.
	s2 := &server{file: s.file}
	s2.load()
	if s2.set.Theme != "steam" || len(s2.set.Keys) != 2 {
		t.Fatalf("reloaded: %+v", s2.set)
	}
	// Requests for another host name are refused (DNS rebinding).
	req, _ := http.NewRequest("GET", ts.URL+"/", nil)
	req.Host = "evil.example"
	if r, _ := http.DefaultClient.Do(req); r.StatusCode != 403 {
		t.Fatalf("host check: %d", r.StatusCode)
	}
}
