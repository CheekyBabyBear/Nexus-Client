// Package gateway is the only way a browser reaches the streamer on this PC. It is an HTTPS reverse
// proxy in front of moonlight-web-stream (which listens on 127.0.0.1 only) that:
//
//   - admits a browser only with a valid, unexpired, single-use stream ticket signed by the NEXUS
//     server for the CURRENT lease and its holder, then binds a random session cookie to that lease;
//   - strips any client-supplied identity header and injects the streamer's forwarded-user header;
//   - blocks all traffic while the lease is suspended (grace/paused) and drops every connection,
//     including upgraded WebSockets, the moment the lease is revoked;
//   - also admits spectators with a "watch" ticket for the current lease: they reach the streamer as
//     a separate user (paired with Apollo as a view-only client), may only read and open the stream,
//     never keep the player's lease alive, and are dropped when the player turns watching off.
package gateway

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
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
	SpectatorUser   string      // streamer user for spectators; empty disables watching
	SpectateReady   func() bool // whether that user is paired as a view-only client (nil = no)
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

	watch    bool   // a spectator, not the player
	user     string // NEXUS user id from the ticket
	lastSeen int64
	upgrades int
}

type sessKey struct{}

type Gateway struct {
	opt   Options
	proxy *httputil.ReverseProxy

	mu        sync.Mutex
	lease     *session.Lease
	suspended bool
	noWatch   bool // the player turned watching off for this lease
	sessions  map[string]*gwSession
	usedJti   map[string]int64 // jti -> exp
	allConns  map[net.Conn]struct{}

	upgrades atomic.Int64
	lastReq  atomic.Int64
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
			user := opt.ForwardedUser
			if s, ok := r.In.Context().Value(sessKey{}).(*gwSession); ok && s.watch {
				user = opt.SpectatorUser
			}
			r.Out.Header.Set(fh, user)
			stripCookie(r.Out)
			prepareUpstream(r.Out)
		},
		ModifyResponse: tuneResponse,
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
		g.noWatch = false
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

// SetWatching lets spectators in (true) or drops them and keeps them out (false) for this lease.
func (g *Gateway) SetWatching(leaseID string, allowed bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.lease == nil || g.lease.LeaseID != leaseID {
		return
	}
	g.noWatch = !allowed
	if !allowed {
		g.dropWatchersLocked()
	}
}

// DropWatchers disconnects every spectator (for example when the owner turns watching off).
func (g *Gateway) DropWatchers() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.dropWatchersLocked()
}

func (g *Gateway) dropWatchersLocked() {
	for id, s := range g.sessions {
		if !s.watch {
			continue
		}
		for c := range s.conns {
			_ = c.Close()
			delete(g.allConns, c)
		}
		delete(g.sessions, id)
	}
}

// Watchers returns the NEXUS user ids of the spectators connected right now, sorted.
func (g *Gateway) Watchers() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.opt.Now().Unix()
	seen := map[string]bool{}
	out := []string{}
	if g.lease == nil || g.suspended {
		return out
	}
	for _, s := range g.sessions {
		if s.watch && !seen[s.user] && (s.upgrades > 0 || now-s.lastSeen < 20) {
			seen[s.user] = true
			out = append(out, s.user)
		}
	}
	sortStrings(out)
	return out
}

func sortStrings(a []string) {
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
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
// (an open upgraded connection or a request in the last 15 seconds). Spectators never count.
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
	upgrade := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
	if s.watch {
		if !g.watchAllowed(r) {
			page(w, http.StatusForbidden, "Spectators can only watch", "You are watching someone else's session, so this action is not available.")
			return
		}
		g.mu.Lock()
		s.lastSeen = g.opt.Now().Unix()
		if upgrade {
			s.upgrades++
		}
		g.mu.Unlock()
		if upgrade {
			defer func() { g.mu.Lock(); s.upgrades--; g.mu.Unlock() }()
		}
	} else {
		g.lastReq.Store(g.opt.Now().Unix())
		if upgrade {
			g.upgrades.Add(1)
			defer g.upgrades.Add(-1)
		}
	}
	g.proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), sessKey{}, s)))
}

// watchAllowed limits spectators to reading pages and opening the stream: GET/HEAD (WebSocket
// streams are GETs) plus the WebRTC offer. Pairing, adding hosts, closing the game, accounts: no.
func (g *Gateway) watchAllowed(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	return r.Method == http.MethodPost && r.URL.Path == strings.TrimRight(g.opt.PathPrefix, "/")+"/api/host/stream/webrtc"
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
	if c.Role == "watch" {
		g.mu.Unlock()
		g.connectWatch(w, r, c)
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

// connectWatch admits a spectator: it finds the game being streamed and sends them straight to it.
func (g *Gateway) connectWatch(w http.ResponseWriter, r *http.Request, c *ticket.Claims) {
	if g.opt.SpectatorUser == "" || g.opt.SpectateReady == nil || !g.opt.SpectateReady() {
		page(w, http.StatusForbidden, "Watching is not set up on this PC", "The owner needs to run \"nexus-host-agent spectate setup\" on the PC once.")
		return
	}
	g.mu.Lock()
	ok := g.lease != nil && g.lease.LeaseID == c.Lease && !g.noWatch
	g.mu.Unlock()
	if !ok {
		page(w, http.StatusForbidden, "This session can't be watched", "The player finished, or turned watching off. Go back to NEXUS.")
		return
	}
	dest, err := g.watchLanding(r.Context())
	if err != nil {
		log.Printf("gateway: spectator landing: %v", err)
		page(w, http.StatusConflict, "Nothing to watch yet", "The game has not started on the PC yet. Go back to NEXUS and try again in a moment.")
		return
	}
	g.mu.Lock()
	if _, used := g.usedJti[c.Jti]; used || g.lease == nil || g.lease.LeaseID != c.Lease || g.noWatch {
		g.mu.Unlock()
		page(w, http.StatusUnauthorized, "This watch link is no longer valid", "Go back to NEXUS and press Watch again.")
		return
	}
	g.usedJti[c.Jti] = c.Exp
	id := randomID()
	g.sessions[id] = &gwSession{id: id, lease: c.Lease, preset: c.Preset, mode: c.Mode, conns: map[net.Conn]struct{}{},
		perms: ticket.Permissions{View: true}, watch: true, user: c.User, lastSeen: g.opt.Now().Unix()}
	g.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: id, Path: "/", HttpOnly: true, Secure: g.opt.SecureCookie, SameSite: http.SameSiteLaxMode, MaxAge: 12 * 3600})
	http.Redirect(w, r, dest, http.StatusSeeOther)
}

var errNothingRunning = errors.New("no game is running")

// watchLanding asks the streamer, as the spectator user, for its paired PC and the app running on
// it, and returns the page that joins that app's stream.
func (g *Gateway) watchLanding(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	base := strings.TrimRight(g.opt.Upstream, "/") + strings.TrimRight(g.opt.PathPrefix, "/")
	call := func(path string, out any) error {
		req, err := http.NewRequestWithContext(ctx, "GET", base+path, nil)
		if err != nil {
			return err
		}
		req.Header.Set(g.opt.ForwardedHeader, g.opt.SpectatorUser)
		res, err := http.DefaultTransport.RoundTrip(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("%s: HTTP %d", path, res.StatusCode)
		}
		// Some streamer answers are streamed as JSON lines; the first line is the full answer.
		line, err := bufio.NewReaderSize(io.LimitReader(res.Body, 1<<20), 64<<10).ReadBytes('\n')
		if err != nil && len(line) == 0 {
			return err
		}
		return json.Unmarshal(line, out)
	}
	var hosts struct {
		Hosts []struct {
			HostID uint32 `json:"host_id"`
			Owner  string `json:"owner"`
			Paired string `json:"paired"`
		} `json:"hosts"`
	}
	if err := call("/api/hosts", &hosts); err != nil {
		return "", err
	}
	var hostID uint32
	found := false
	for _, h := range hosts.Hosts {
		if h.Paired == "Paired" && h.Owner == "ThisUser" {
			hostID, found = h.HostID, true
			break
		}
	}
	if !found {
		return "", errors.New("the spectator user has no paired PC")
	}
	var detail struct {
		Host struct {
			CurrentGame uint32 `json:"current_game"`
		} `json:"host"`
	}
	if err := call(fmt.Sprintf("/api/host?host_id=%d", hostID), &detail); err != nil {
		return "", err
	}
	if detail.Host.CurrentGame == 0 {
		return "", errNothingRunning
	}
	return fmt.Sprintf("%s/stream.html?hostId=%d&appId=%d", strings.TrimRight(g.opt.PathPrefix, "/"), hostID, detail.Host.CurrentGame), nil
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
