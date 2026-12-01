package sunshine

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestApplyInputPreservesConfigAndRestarts(t *testing.T) {
	cfg := map[string]any{"status": true, "version": "2025.1", "platform": "windows", "sunshine_name": "PC", "keyboard": "enabled"}
	restarts, closes := 0, 0
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, _ := r.BasicAuth()
		if u != "admin" || p != "pw" {
			w.WriteHeader(401)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/config":
			json.NewEncoder(w).Encode(cfg)
		case "POST /api/config":
			var m map[string]any
			json.NewDecoder(r.Body).Decode(&m)
			if _, bad := m["version"]; bad {
				t.Error("read-only key written back")
			}
			for k, v := range m {
				cfg[k] = v
			}
		case "POST /api/restart":
			restarts++
		case "POST /api/apps/close":
			closes++
		}
	}))
	defer srv.Close()
	c, err := New(srv.URL, "admin", "pw")
	if err != nil {
		t.Fatal(err)
	}
	c.http = srv.Client()
	ctx := context.Background()
	if v, err := c.Status(ctx); err != nil || v != "2025.1" {
		t.Fatalf("status %v %v", v, err)
	}
	changed, err := c.ApplyInput(ctx, Input{Keyboard: false, Mouse: false, Controller: true})
	if err != nil || !changed || restarts != 1 {
		t.Fatalf("apply: %v %v restarts=%d", changed, err, restarts)
	}
	if cfg["keyboard"] != "disabled" || cfg["mouse"] != "disabled" || cfg["sunshine_name"] != "PC" {
		t.Fatalf("config: %v", cfg)
	}
	if changed, _ := c.ApplyInput(ctx, Input{Controller: true}); changed || restarts != 1 {
		t.Fatal("unchanged settings should not restart Sunshine")
	}
	if err := c.CloseApp(ctx); err != nil || closes != 1 {
		t.Fatal("close app")
	}
	bad, _ := New(srv.URL, "admin", "nope")
	bad.http = srv.Client()
	if _, err := bad.Status(ctx); err == nil {
		t.Fatal("wrong password accepted")
	}
	if _, err := New("https://10.0.0.2:47990", "a", "b"); err == nil {
		t.Fatal("remote sunshine URL accepted")
	}
}

func TestApolloSessionLogin(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/login" {
			var m map[string]string
			_ = json.NewDecoder(r.Body).Decode(&m)
			if m["username"] != "admin" || m["password"] != "pw" {
				w.WriteHeader(401)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "auth", Value: "ok", Path: "/"})
			return
		}
		if ck, err := r.Cookie("auth"); err != nil || ck.Value != "ok" {
			w.WriteHeader(401) // Apollo ignores Basic auth
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"version": "apollo"})
	}))
	defer srv.Close()
	c, _ := New("https://"+srv.Listener.Addr().String(), "admin", "pw")
	if v, err := c.Status(context.Background()); err != nil || v != "apollo" {
		t.Fatalf("got %q %v", v, err)
	}
	bad, _ := New("https://"+srv.Listener.Addr().String(), "admin", "nope")
	if _, err := bad.Status(context.Background()); err != errUnauthorized {
		t.Fatalf("want errUnauthorized, got %v", err)
	}
}
