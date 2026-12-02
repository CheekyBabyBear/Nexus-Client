// Package launcher shows a small themed window of app shortcuts on the PC while a Whole PC
// session runs. The page is served only on 127.0.0.1, only while a session is active, and only
// to requests carrying the per-session token. It can only start the shortcuts the PC owner picked
// in NEXUS, which the agent itself found on this PC.
package launcher

import (
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"sync"
	"time"
)

type Entry struct {
	Key  string `json:"key"`
	Name string `json:"name"`
}

type Config struct {
	Enabled bool    `json:"enabled"`
	Theme   string  `json:"theme"`
	Apps    []Entry `json:"apps"`
}

// Window opens and closes the launcher window on the PC's screen.
type Window interface {
	Open(url string) error
	Close()
}

var themes = map[string]bool{"nexus": true, "geforce": true, "steam": true}

//go:embed page.html
var page []byte

//go:embed page.js
var script []byte

type Launcher struct {
	resolve func(key string) (string, bool)
	open    func(path string) error
	win     Window

	mu     sync.Mutex
	cfg    Config
	ln     net.Listener
	srv    *http.Server
	token  string
	active bool
}

func New(resolve func(string) (string, bool), open func(string) error, win Window) *Launcher {
	return &Launcher{resolve: resolve, open: open, win: win, cfg: Config{Enabled: true, Theme: "nexus"}}
}

// SetConfig applies the owner's settings. An open launcher picks up changes on its next refresh,
// and closes if it was turned off or emptied.
func (l *Launcher) SetConfig(c Config) {
	if !themes[c.Theme] {
		c.Theme = "nexus"
	}
	if len(c.Apps) > 24 {
		c.Apps = c.Apps[:24]
	}
	l.mu.Lock()
	l.cfg = c
	hide := l.active && (!c.Enabled || len(c.Apps) == 0)
	l.mu.Unlock()
	if hide {
		l.Hide()
	}
}

func (l *Launcher) Config() Config {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cfg
}

// Active reports whether the launcher is showing for a session.
func (l *Launcher) Active() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active
}

// Show opens the launcher for a new Whole PC session. It does nothing when the owner turned it off
// or picked no shortcuts.
func (l *Launcher) Show() error {
	l.mu.Lock()
	if !l.cfg.Enabled || len(l.cfg.Apps) == 0 {
		enabled, n := l.cfg.Enabled, len(l.cfg.Apps)
		l.mu.Unlock()
		log.Printf("launcher: not opening (enabled=%v, %d shortcuts); pick shortcuts in My PCs > Launcher", enabled, n)
		return nil
	}
	if err := l.listenLocked(); err != nil {
		l.mu.Unlock()
		return err
	}
	if l.active {
		l.mu.Unlock()
		return nil
	}
	l.token = newToken()
	l.active = true
	url := l.urlLocked()
	l.mu.Unlock()
	if err := l.win.Open(url); err != nil {
		l.mu.Lock()
		l.active = false // let the next session try again
		l.mu.Unlock()
		return err
	}
	return nil
}

// Hide closes the window and invalidates the token. Safe to call at any time.
func (l *Launcher) Hide() {
	l.mu.Lock()
	was := l.active
	l.active = false
	l.token = newToken()
	l.mu.Unlock()
	if was {
		l.win.Close()
	}
}

// URL is the address the window opens (empty when not showing).
func (l *Launcher) URL() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.active {
		return ""
	}
	return l.urlLocked()
}

func (l *Launcher) Close() {
	l.Hide()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.srv != nil {
		_ = l.srv.Close()
		l.srv, l.ln = nil, nil
	}
}

func (l *Launcher) urlLocked() string {
	return "http://" + l.ln.Addr().String() + "/?t=" + l.token
}

func (l *Launcher) listenLocked() error {
	if l.ln != nil {
		return nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	l.ln = ln
	srv := &http.Server{Handler: l.handler(), ReadHeaderTimeout: 5 * time.Second}
	l.srv = srv
	go func() { // srv, not l.srv: Close may clear l.srv before this goroutine runs
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("launcher: %v", err)
		}
	}()
	return nil
}

func newToken() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (l *Launcher) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(page)
	})
	mux.HandleFunc("GET /app.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(script)
	})
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, r *http.Request) {
		if !l.authorized(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		c := l.Config()
		if c.Apps == nil {
			c.Apps = []Entry{}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"theme": c.Theme, "apps": c.Apps})
	})
	mux.HandleFunc("POST /launch", func(w http.ResponseWriter, r *http.Request) {
		if !l.authorized(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var b struct {
			Key string `json:"key"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&b) != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		chosen := false
		for _, e := range l.Config().Apps {
			if e.Key == b.Key {
				chosen = true
				break
			}
		}
		path, ok := l.resolve(b.Key)
		if !chosen || !ok {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		if err := l.open(path); err != nil {
			log.Printf("launcher: could not open %s: %v", b.Key, err)
			http.Error(w, "could not start that app", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	return l.guard(mux)
}

// guard rejects requests for other host names (DNS rebinding) and sets strict page headers.
func (l *Launcher) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.mu.Lock()
		want := ""
		if l.ln != nil {
			want = l.ln.Addr().String()
		}
		l.mu.Unlock()
		if r.Host != want {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (l *Launcher) authorized(r *http.Request) bool {
	t := r.Header.Get("X-Nexus-Token")
	if t == "" {
		t = r.URL.Query().Get("t")
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active && t != "" && subtle.ConstantTimeCompare([]byte(t), []byte(l.token)) == 1
}
