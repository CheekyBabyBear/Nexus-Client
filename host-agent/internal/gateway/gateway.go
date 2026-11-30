// Package gateway is the only way a browser reaches the streamer on this PC. It is an HTTPS reverse
// proxy in front of moonlight-web-stream (which listens on 127.0.0.1 only) that:
//
//   - admits a browser only with a valid, unexpired, single-use stream ticket signed by the NEXUS
//     server for the CURRENT lease and its holder, then binds a random session cookie to that lease;
//   - strips any client-supplied identity header and injects the streamer's forwarded-user header;
//   - blocks all traffic while the lease is suspended (grace/paused) and drops every connection,
//     including upgraded WebSockets, the moment the lease is revoked.
package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"html"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/ticket"
)

const cookieName = "nexus_gw"

type Options struct {
	HostID          string
	TicketKey       func() ed25519.PublicKey
	Upstream        string // e.g. http://127.0.0.1:8080
	PathPrefix      string // streamer url_path_prefix, e.g. /stream
	LandingPath     string // page to open after a ticket is accepted, relative to PathPrefix
	ForwardedHeader string // e.g. X-Forwarded-User
	ForwardedUser   string
	SecureCookie    bool
	Now             func() time.Time
}

type gwSession struct {
	id     string
	lease  string
	preset string
	mode   string
	perms  ticket.Permissions
	conns  map[net.Conn]struct{}
}

type Gateway struct {
	opt   Options
	proxy *httputil.ReverseProxy

	mu        sync.Mutex
	lease     *session.Lease
	suspended bool
	sessions  map[string]*gwSession
	usedJti   map[string]int64 // jti -> exp
	allConns  map[net.Conn]struct{}

	upgrades  atomic.Int64
	lastReq   atomic.Int64
}

type connKey struct{}

func New(opt Options) (*Gateway, error) {
	if opt.Now == nil {
		opt.Now = time.Now
	}
	if opt.ForwardedHeader == "" {
		opt.ForwardedHeader = "X-Forwarded-User"
	}
	if opt.PathPrefix == "" {
		opt.PathPrefix = "/"
	}
	u, err := url.Parse(opt.Upstream)
	if err != nil || u.Host == "" {
		return nil, errors.New("gateway: invalid upstream URL")
	}
	if h := u.Hostname(); h != "127.0.0.1" && h != "localhost" && h != "::1" {
		return nil, errors.New("gateway: the streamer must listen on 127.0.0.1 so the gateway is the only way in")
	}
	g := &Gateway{opt: opt, sessions: map[string]*gwSession{}, usedJti: map[string]int64{}, allConns: map[net.Conn]struct{}{}}
	fh := http.CanonicalHeaderKey(opt.ForwardedHeader)
	g.proxy = &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(u)
			r.Out.Host = u.Host
			// Never trust identity or forwarding headers from the internet.
			for k := range r.Out.Header {
				lk := strings.ToLower(k)
				if lk == strings.ToLower(fh) || strings.HasPrefix(lk, "x-forwarded-") || lk == "forwarded" || lk == "x-real-ip" {
					r.Out.Header.Del(k)
				}
			}
			r.Out.Header.Set(fh, opt.ForwardedUser)
			stripCookie(r.Out)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("gateway: upstream error: %v", err)
			page(w, http.StatusBadGateway, "The streamer on this PC is not responding", "The host may be restarting. Go back to NEXUS and try again.")
		},
	}
	return g, nil
}

// ---- session.Gateway --------------------------------------------------------------------------

func (g *Gateway) Allow(l session.Lease) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.lease == nil || g.lease.LeaseID != l.LeaseID {
		g.closeAllLocked()
		g.sessions = map[string]*gwSession{}
	}
	cp := l
	g.lease = &cp
	g.suspended = false
}

func (g *Gateway) RevokeAll() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lease = nil
	g.suspended = false
	g.sessions = map[string]*gwSession{}
	return g.closeAllLocked()
}

func (g *Gateway) Suspend(on bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.suspended = on
	if on {
		g.closeAllLocked() // input stops immediately; the cookie stays valid for when the lease resumes
	}
}

func (g *Gateway) closeAllLocked() int {
	n := 0
	for c := range g.allConns {
		_ = c.Close()
		n++
	}
	g.allConns = map[net.Conn]struct{}{}
	for _, s := range g.sessions {
		s.conns = map[net.Conn]struct{}{}
	}
	return n
}

// Active reports whether the lease holder is currently connected through the gateway
// (an open upgraded connection or a request in the last 15 seconds).
func (g *Gateway) Active() bool {
	g.mu.Lock()
	ok := g.lease != nil && !g.suspended
	g.mu.Unlock()
	return ok && (g.upgrades.Load() > 0 || g.opt.Now().Unix()-g.lastReq.Load() < 15)
}

// ---- HTTP ------------------------------------------------------------------------------------

// Server returns an http.Server that tracks connections so they can be force-closed on revoke.
func (g *Gateway) Server(addr string) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           g,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 << 10,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, connKey{}, c)
		},
		ConnState: func(c net.Conn, st http.ConnState) {
			if st == http.StateClosed {
				g.mu.Lock()
				delete(g.allConns, c)
				for _, s := range g.sessions {
					delete(s.conns, c)
				}
				g.mu.Unlock()
			}
		},
	}
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	switch r.URL.Path {
	case "/nexus/health":
		h.Set("Content-Type", "application/json")
		h.Set("Access-Control-Allow-Origin", "*")
		_, _ = w.Write([]byte(`{"ok":true}`))
		return
	case "/nexus/connect":
		g.connect(w, r)
		return
	}
	s, status := g.authorize(r)
	if s == nil {
		switch status {
		case http.StatusLocked:
			page(w, status, "Stream paused", "Your session is on hold. Go back to NEXUS; it resumes automatically when you reconnect.")
		default:
			page(w, http.StatusUnauthorized, "Open this stream from NEXUS", "This link is not valid for the current session. Start or resume your session in NEXUS.")
		}
		return
	}
	if r.URL.Path == "/nexus/session" {
		h.Set("Content-Type", "application/json")
		h.Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{"mode": s.mode, "preset": s.preset, "permissions": s.perms})
		return
	}
	if !strings.HasPrefix(r.URL.Path, g.opt.PathPrefix) {
		http.NotFound(w, r)
		return
	}
	g.lastReq.Store(g.opt.Now().Unix())
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		g.upgrades.Add(1)
		defer g.upgrades.Add(-1)
	}
	g.proxy.ServeHTTP(w, r)
}

func (g *Gateway) connect(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	tok := r.URL.Query().Get("t")
	key := g.opt.TicketKey()
	c, err := ticket.Verify(key, tok, g.opt.HostID, g.opt.Now())
	if err != nil {
		log.Printf("gateway: rejected ticket from %s: %v", r.RemoteAddr, err)
		page(w, http.StatusUnauthorized, "This stream link has expired", "Stream links work once and only for a minute. Go back to NEXUS and press Play again.")
		return
	}
	g.mu.Lock()
	now := g.opt.Now().Unix()
	for j, exp := range g.usedJti {
		if exp < now {
			delete(g.usedJti, j)
		}
	}
	if _, used := g.usedJti[c.Jti]; used {
		g.mu.Unlock()
		page(w, http.StatusUnauthorized, "This stream link was already used", "Go back to NEXUS and press Play again.")
		return
	}
	if g.lease == nil || g.lease.LeaseID != c.Lease || g.lease.UserID != c.User {
		g.mu.Unlock()
		page(w, http.StatusForbidden, "It is not your turn on this PC", "Only the current player can connect. Check your place in the queue in NEXUS.")
		return
	}
	g.usedJti[c.Jti] = c.Exp
	id := randomID()
	g.sessions[id] = &gwSession{id: id, lease: c.Lease, preset: c.Preset, mode: c.Mode, perms: c.Perms, conns: map[net.Conn]struct{}{}}
	g.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: id, Path: "/", HttpOnly: true, Secure: g.opt.SecureCookie, SameSite: http.SameSiteLaxMode, MaxAge: 12 * 3600})
	dest := strings.TrimRight(g.opt.PathPrefix, "/") + "/" + strings.TrimLeft(g.opt.LandingPath, "/")
	q := url.Values{}
	if c.Preset != "" {
		q.Set("nexus_preset", c.Preset)
	}
	if len(q) > 0 {
		dest += "?" + q.Encode()
	}
	http.Redirect(w, r, dest, http.StatusSeeOther)
}

// authorize returns the gateway session for the request's cookie when it belongs to the live lease.
func (g *Gateway) authorize(r *http.Request) (*gwSession, int) {
	ck, err := r.Cookie(cookieName)
	if err != nil || len(ck.Value) != 43 {
		return nil, http.StatusUnauthorized
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	var s *gwSession
	for id, cand := range g.sessions { // constant-time compare against each live session id
		if subtle.ConstantTimeCompare([]byte(id), []byte(ck.Value)) == 1 {
			s = cand
		}
	}
	if s == nil || g.lease == nil || s.lease != g.lease.LeaseID {
		return nil, http.StatusUnauthorized
	}
	if g.suspended {
		return nil, http.StatusLocked
	}
	if c, ok := r.Context().Value(connKey{}).(net.Conn); ok {
		s.conns[c] = struct{}{}
		g.allConns[c] = struct{}{}
	}
	return s, http.StatusOK
}

func stripCookie(r *http.Request) {
	cs := r.Cookies()
	r.Header.Del("Cookie")
	for _, c := range cs {
		if c.Name != cookieName {
			r.AddCookie(c)
		}
	}
}

func randomID() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func page(w http.ResponseWriter, status int, title, body string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NEXUS</title>
<style>body{background:#0b0b12;color:#e8e8f0;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}main{max-width:420px}h1{font-size:20px;color:#a78bfa}</style>
<main><h1>` + html.EscapeString(title) + `</h1><p>` + html.EscapeString(body) + `</p></main>`))
}
