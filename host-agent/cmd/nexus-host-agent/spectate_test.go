package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sunshine"
)

// fakeApollo is Apollo's web API with clients and PIN pairing; fakeStreamer is moonlight-web-stream.
type fakeApollo struct {
	mu      sync.Mutex
	clients []map[string]any
	pins    chan string
	plain   bool // plain Sunshine: no perm field
	updates int
}

func (f *fakeApollo) handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/api/clients/list", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		out := []map[string]any{}
		for _, c := range f.clients {
			cp := map[string]any{}
			for k, v := range c {
				if k == "perm" && f.plain {
					continue
				}
				cp[k] = v
			}
			out = append(out, cp)
		}
		json.NewEncoder(w).Encode(map[string]any{"status": true, "named_certs": out})
	})
	m.HandleFunc("/api/clients/update", func(w http.ResponseWriter, r *http.Request) {
		var b map[string]any
		json.NewDecoder(r.Body).Decode(&b)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.updates++
		for _, c := range f.clients {
			if c["uuid"] == b["uuid"] {
				c["perm"] = b["perm"]
				if b["display_mode"] != c["display_mode"] {
					http.Error(w, "lost display mode", 400)
					return
				}
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"status": true})
	})
	m.HandleFunc("/api/pin", func(w http.ResponseWriter, r *http.Request) {
		var b map[string]string
		json.NewDecoder(r.Body).Decode(&b)
		f.mu.Lock()
		// Apollo gives a later client the default permissions (View and List)... unless someone changed them.
		f.clients = append(f.clients, map[string]any{"name": b["name"], "uuid": "spec-uuid", "perm": float64(0x071F1F00), "display_mode": "1920x1080x60"})
		f.mu.Unlock()
		f.pins <- b["pin"]
		json.NewEncoder(w).Encode(map[string]any{"status": true})
	})
	return m
}

type fakeStreamer struct {
	mu     sync.Mutex
	hosts  map[string][]map[string]any // by forwarded user
	apollo *fakeApollo
}

func (f *fakeStreamer) handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/stream/api/hosts", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		b, _ := json.Marshal(map[string]any{"hosts": f.hosts[r.Header.Get("X-Forwarded-User")]})
		fmt.Fprintf(w, "%s\n{\"host_id\":1}\n", b)
	})
	m.HandleFunc("/stream/api/host", func(w http.ResponseWriter, r *http.Request) {
		u := r.Header.Get("X-Forwarded-User")
		h := map[string]any{"host_id": float64(9), "owner": "ThisUser", "paired": "NotPaired"}
		f.mu.Lock()
		f.hosts[u] = append(f.hosts[u], h)
		f.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"host": h})
	})
	m.HandleFunc("/stream/api/pair", func(w http.ResponseWriter, r *http.Request) {
		u := r.Header.Get("X-Forwarded-User")
		fmt.Fprintln(w, `{"Pin":"4821"}`)
		w.(http.Flusher).Flush()
		if pin := <-f.apollo.pins; pin != "4821" {
			fmt.Fprintln(w, `"PairError"`)
			return
		}
		f.mu.Lock()
		for _, h := range f.hosts[u] {
			h["paired"] = "Paired"
		}
		f.mu.Unlock()
		fmt.Fprintln(w, `{"Paired":{"host_id":9}}`)
	})
	return m
}

func spectateEnv(t *testing.T, plain bool) (string, *fakeApollo, *fakeStreamer) {
	ap := &fakeApollo{pins: make(chan string, 1), plain: plain,
		clients: []map[string]any{{"name": "nexus-player", "uuid": "p-uuid", "perm": float64(0x071F1F00), "display_mode": ""}}}
	st := &fakeStreamer{apollo: ap, hosts: map[string][]map[string]any{
		"nexus-player": {{"host_id": float64(1), "owner": "ThisUser", "paired": "Paired"}},
	}}
	apS := httptest.NewTLSServer(ap.handler())
	stS := httptest.NewServer(st.handler())
	t.Cleanup(apS.Close)
	t.Cleanup(stS.Close)
	cfgPath := filepath.Join(t.TempDir(), "agent.json")
	cfg := config.LoadOrDefault(cfgPath)
	cfg.Sunshine.URL, cfg.Sunshine.Username, cfg.Sunshine.Password = apS.URL, "u", "p"
	cfg.Streamer.URL, cfg.Streamer.PathPrefix = stS.URL, "/stream"
	if err := cfg.Save(); err != nil {
		t.Fatal(err)
	}
	return cfgPath, ap, st
}

func TestSpectateSetupPairsAViewOnlyClient(t *testing.T) {
	cfgPath, ap, st := spectateEnv(t, false)
	cfg, _ := config.Load(cfgPath)
	sun, _ := sunshine.New(cfg.Sunshine.URL, "u", "p")
	if ok, _ := spectateReady(t.Context(), cfg, sun); ok {
		t.Fatal("ready before setup")
	}
	var out bytes.Buffer
	if err := spectateSetup(cfgPath, &out); err != nil {
		t.Fatalf("setup: %v\n%s", err, out.String())
	}
	if !strings.Contains(out.String(), "Spectating is ready") {
		t.Fatal(out.String())
	}
	// The spectator client ends up with View and List only; the player's client is untouched.
	for _, c := range ap.clients {
		perm := uint32(c["perm"].(float64))
		switch c["name"] {
		case SpectatorClientName:
			if perm != sunshine.PermSpectator {
				t.Fatalf("spectator perm %#x", perm)
			}
		case "nexus-player":
			if perm != 0x071F1F00 {
				t.Fatalf("player perm changed: %#x", perm)
			}
		}
	}
	if st.hosts["nexus-spectator"][0]["paired"] != "Paired" {
		t.Fatal("spectator host not paired")
	}
	if ok, err := spectateReady(t.Context(), cfg, sun); !ok || err != nil {
		t.Fatalf("ready after setup: %v %v", ok, err)
	}
	// Someone gives the spectator client input rights in Apollo: the agent takes them away again.
	ap.mu.Lock()
	ap.clients[1]["perm"] = float64(sunshine.PermSpectator | 0x1800)
	ap.mu.Unlock()
	if ok, err := spectateReady(t.Context(), cfg, sun); !ok || err != nil {
		t.Fatalf("ready after fixing perms: %v %v", ok, err)
	}
	if uint32(ap.clients[1]["perm"].(float64)) != sunshine.PermSpectator {
		t.Fatal("input permission not removed")
	}
	// Running setup again changes nothing.
	if err := spectateSetup(cfgPath, &out); err != nil {
		t.Fatal(err)
	}
	if len(ap.clients) != 2 {
		t.Fatalf("clients: %d", len(ap.clients))
	}
}

func TestSpectateSetupRefusesPlainSunshine(t *testing.T) {
	cfgPath, _, _ := spectateEnv(t, true)
	if err := spectateSetup(cfgPath, &bytes.Buffer{}); err != sunshine.ErrNotApollo {
		t.Fatalf("plain Sunshine: %v", err)
	}
}
