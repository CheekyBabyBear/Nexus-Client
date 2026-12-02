// Command nexus-launcher is the NEXUS Launcher: a small themed window of app shortcuts that the PC
// owner opens themselves (for example at the start of a Whole PC stream). It finds the apps in the
// Start Menu and on the desktop, lets the owner pick shortcuts and a theme inside the window, and
// keeps that choice in %APPDATA%\NEXUS\launcher.json. It needs no server and no account.
//
// The page is served only on 127.0.0.1 with a random per-run token, and it can only start
// shortcuts that this program found on this PC; no path or command line ever comes from the page.
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/apps"
)

//go:embed page.html
var page []byte

//go:embed page.js
var script []byte

const maxShortcuts = 24

var themes = map[string]bool{"nexus": true, "geforce": true, "steam": true}

type settings struct {
	Theme string   `json:"theme"`
	Keys  []string `json:"keys"`
}

type server struct {
	cat   *apps.Catalog
	open  func(string) error
	file  string
	token string
	host  string

	mu   sync.Mutex
	set  settings
	list []apps.App
}

func configPath() string {
	dir := os.Getenv("APPDATA")
	if dir == "" {
		dir, _ = os.UserConfigDir()
	}
	return filepath.Join(dir, "NEXUS", "launcher.json")
}

func (s *server) load() {
	s.set = settings{Theme: "nexus"}
	if b, err := os.ReadFile(s.file); err == nil {
		_ = json.Unmarshal(b, &s.set)
	}
	if !themes[s.set.Theme] {
		s.set.Theme = "nexus"
	}
}

func (s *server) save() error {
	if err := os.MkdirAll(filepath.Dir(s.file), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(s.set, "", "  ")
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.file)
}

func (s *server) refresh() {
	list := s.cat.Refresh()
	s.mu.Lock()
	s.list = list
	s.mu.Unlock()
}

type entry struct {
	Key    string `json:"key"`
	Name   string `json:"name"`
	Folder string `json:"folder,omitempty"`
}

func (s *server) state() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	byKey := map[string]apps.App{}
	all := make([]entry, 0, len(s.list))
	for _, a := range s.list {
		byKey[a.Key] = a
		all = append(all, entry{a.Key, a.Name, a.Folder})
	}
	chosen := []entry{}
	for _, k := range s.set.Keys {
		if a, ok := byKey[k]; ok {
			chosen = append(chosen, entry{a.Key, a.Name, a.Folder})
		}
	}
	return map[string]any{"theme": s.set.Theme, "shortcuts": chosen, "apps": all, "max": maxShortcuts}
}

func (s *server) authorized(r *http.Request) bool {
	t := r.Header.Get("X-Nexus-Token")
	return t != "" && subtle.ConstantTimeCompare([]byte(t), []byte(s.token)) == 1
}

func (s *server) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(page)
	})
	mux.HandleFunc("GET /app.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(script)
	})
	api := func(fn func(http.ResponseWriter, *http.Request)) func(http.ResponseWriter, *http.Request) {
		return func(w http.ResponseWriter, r *http.Request) {
			if !s.authorized(r) {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			fn(w, r)
		}
	}
	writeState := func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(s.state())
	}
	mux.HandleFunc("GET /state", api(func(w http.ResponseWriter, r *http.Request) { writeState(w) }))
	mux.HandleFunc("POST /refresh", api(func(w http.ResponseWriter, r *http.Request) { s.refresh(); writeState(w) }))
	mux.HandleFunc("POST /settings", api(func(w http.ResponseWriter, r *http.Request) {
		var b settings
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&b) != nil || !themes[b.Theme] {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		known := map[string]bool{}
		for _, a := range s.list {
			known[a.Key] = true
		}
		keys := []string{}
		seen := map[string]bool{}
		for _, k := range b.Keys {
			if known[k] && !seen[k] && len(keys) < maxShortcuts {
				seen[k] = true
				keys = append(keys, k)
			}
		}
		s.set = settings{Theme: b.Theme, Keys: keys}
		err := s.save()
		s.mu.Unlock()
		if err != nil {
			http.Error(w, "could not save", http.StatusInternalServerError)
			return
		}
		writeState(w)
	}))
	mux.HandleFunc("POST /launch", api(func(w http.ResponseWriter, r *http.Request) {
		var b struct {
			Key string `json:"key"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&b) != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		chosen := false
		for _, k := range s.set.Keys {
			chosen = chosen || k == b.Key
		}
		s.mu.Unlock()
		path, ok := s.cat.Resolve(b.Key)
		if !chosen || !ok {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		if err := s.open(path); err != nil {
			log.Printf("could not open %s: %v", b.Key, err)
			http.Error(w, "could not start that app", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.host { // DNS rebinding
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func newToken() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func main() {
	noWindow := flag.Bool("no-window", false, "only print the address (for testing)")
	cfg := flag.String("config", configPath(), "settings file")
	flag.Parse()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fatal(err)
	}
	s := &server{cat: apps.NewCatalog(apps.DefaultRoots()), open: apps.Open, file: *cfg, token: newToken(), host: ln.Addr().String()}
	s.load()
	s.refresh()
	srv := &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Print(err)
		}
	}()
	// The token goes in the fragment, so it never appears in a request line or a log.
	url := "http://" + s.host + "/#" + s.token

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if *noWindow {
		fmt.Println(url)
		<-ctx.Done()
	} else if err := openWindow(ctx, url); err != nil {
		fatal(err)
	}
	sh, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = srv.Shutdown(sh)
}
