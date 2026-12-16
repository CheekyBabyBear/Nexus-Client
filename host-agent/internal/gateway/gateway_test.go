package gateway

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/ticket"
)

func sign(priv ed25519.PrivateKey, c ticket.Claims) string {
	b, _ := json.Marshal(c)
	p := "v1." + base64.RawURLEncoding.EncodeToString(b)
	return p + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(p)))
}

type env struct {
	g     *Gateway
	url   string
	priv  ed25519.PrivateKey
	jti   int
	game  *atomic.Int64 // app the mock streamer reports as running
	ready *atomic.Bool  // spectator pairing ready
}

func setup(t *testing.T) *env {
	pub, priv, _ := ed25519.GenerateKey(nil)
	up := http.NewServeMux()
	up.HandleFunc("/stream/", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "user=%s cookie=%s xff=%s", r.Header.Get("X-Forwarded-User"), r.Header.Get("Cookie"), r.Header.Get("X-Forwarded-For"))
	})
	up.HandleFunc("/stream/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			typ, b, err := c.Read(context.Background())
			if err != nil {
				return
			}
			_ = c.Write(context.Background(), typ, b)
		}
	})
	game, ready := &atomic.Int64{}, &atomic.Bool{}
	game.Store(881448767)
	ready.Store(true)
	up.HandleFunc("/stream/api/hosts", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Forwarded-User") != "nexus-spectator" {
			fmt.Fprint(w, `{"hosts":[{"host_id":1,"owner":"ThisUser","paired":"Paired"}]}`+"\n")
			return
		}
		fmt.Fprint(w, `{"hosts":[{"host_id":3,"owner":"Global","paired":"NotPaired"},{"host_id":7,"owner":"ThisUser","paired":"Paired"}]}`+"\n"+`{"host_id":7}`+"\n")
	})
	up.HandleFunc("/stream/api/host", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Forwarded-User") != "nexus-spectator" || r.URL.Query().Get("host_id") != "7" {
			http.Error(w, "no", 404)
			return
		}
		fmt.Fprintf(w, `{"host":{"host_id":7,"current_game":%d}}`, game.Load())
	})
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	ups := &http.Server{Handler: up}
	go ups.Serve(l)
	t.Cleanup(func() { ups.Close() })
	g, err := New(Options{HostID: "h1", TicketKey: func() ed25519.PublicKey { return pub }, Upstream: "http://" + l.Addr().String(),
		PathPrefix: "/stream", LandingPath: "/", ForwardedUser: "nexus-player", ForwardedHeader: "X-Forwarded-User",
		SpectatorUser: "nexus-spectator", SpectateReady: ready.Load})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(nil)
	s := g.Server("")
	srv.Config = s
	srv.Start()
	t.Cleanup(srv.Close)
	return &env{g: g, url: srv.URL, priv: priv, game: game, ready: ready}
}

func (e *env) tok(lease, user string) string { return e.tokRole(lease, user, "") }

func (e *env) tokRole(lease, user, role string) string {
	e.jti++
	now := time.Now().Unix()
	return sign(e.priv, ticket.Claims{V: 1, Host: "h1", Lease: lease, User: user, Mode: "steam", Preset: "eco", Iat: now, Exp: now + 60, Jti: fmt.Sprint(e.jti), Role: role})
}

func client() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar}
}

func get(t *testing.T, c *http.Client, url string, hdr ...string) (int, string) {
	req, _ := http.NewRequest("GET", url, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	r, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return r.StatusCode, string(b)
}

func TestTicketAdmitsOnlyTheLeaseHolderOnce(t *testing.T) {
	e := setup(t)
	c := client()
	// No lease yet: nothing gets through.
	if st, _ := get(t, c, e.url+"/nexus/connect?t="+e.tok("l1", "u1")); st != 403 {
		t.Fatalf("connect without lease: %d", st)
	}
	e.g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	if st, _ := get(t, c, e.url+"/stream/x"); st != 401 {
		t.Fatalf("no cookie: %d", st)
	}
	// Ticket for a different user or lease is refused.
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+e.tok("l1", "u2")); st != 403 {
		t.Fatalf("other user: %d", st)
	}
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+e.tok("l0", "u1")); st != 403 {
		t.Fatalf("old lease: %d", st)
	}
	tk := e.tok("l1", "u1")
	st, body := get(t, c, e.url+"/nexus/connect?t="+tk, "X-Forwarded-User", "admin", "X-Forwarded-For", "6.6.6.6")
	if st != 200 || !strings.Contains(body, "user=nexus-player") {
		t.Fatalf("connect: %d %q", st, body)
	}
	if strings.Contains(body, "nexus_gw") || strings.Contains(body, "6.6.6.6") {
		t.Fatalf("gateway cookie or spoofed header leaked upstream: %q", body)
	}
	// Spoofed identity header is replaced.
	if _, body := get(t, c, e.url+"/stream/x", "X-Forwarded-User", "admin"); !strings.Contains(body, "user=nexus-player") {
		t.Fatalf("header not replaced: %q", body)
	}
	// Replay of the same ticket fails.
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+tk); st != 401 {
		t.Fatalf("replay: %d", st)
	}
	if !e.g.Active() {
		t.Fatal("expected active")
	}
}

func TestRevokeDropsWebSocketAndCookie(t *testing.T) {
	e := setup(t)
	c := client()
	e.g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	get(t, c, e.url+"/nexus/connect?t="+e.tok("l1", "u1"))
	ctx := context.Background()
	ws, _, err := websocket.Dial(ctx, strings.Replace(e.url, "http", "ws", 1)+"/stream/ws", &websocket.DialOptions{HTTPClient: c})
	if err != nil {
		t.Fatal(err)
	}
	_ = ws.Write(ctx, websocket.MessageText, []byte("hi"))
	if _, b, err := ws.Read(ctx); err != nil || string(b) != "hi" {
		t.Fatalf("echo: %v %q", err, b)
	}
	if e.g.upgrades.Load() != 1 {
		t.Fatal("upgrade not tracked")
	}
	if n := e.g.RevokeAll(); n < 1 {
		t.Fatalf("revoke closed %d", n)
	}
	rctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if _, _, err := ws.Read(rctx); err == nil {
		t.Fatal("websocket survived revoke")
	}
	if st, _ := get(t, c, e.url+"/stream/x"); st != 401 {
		t.Fatalf("cookie survived revoke: %d", st)
	}
	// A new lease for someone else: the old cookie stays dead.
	e.g.Allow(session.Lease{LeaseID: "l2", UserID: "u2"})
	if st, _ := get(t, c, e.url+"/stream/x"); st != 401 {
		t.Fatalf("old cookie works for new lease: %d", st)
	}
}

func TestSuspendBlocksThenResumes(t *testing.T) {
	e := setup(t)
	c := client()
	e.g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	get(t, c, e.url+"/nexus/connect?t="+e.tok("l1", "u1"))
	e.g.Suspend(true)
	if st, _ := get(t, c, e.url+"/stream/x"); st != 423 {
		t.Fatalf("suspended: %d", st)
	}
	if e.g.Active() {
		t.Fatal("active while suspended")
	}
	e.g.Suspend(false)
	if st, _ := get(t, c, e.url+"/stream/x"); st != 200 {
		t.Fatalf("resumed: %d", st)
	}
}

func TestUpstreamMustBeLoopback(t *testing.T) {
	if _, err := New(Options{Upstream: "http://192.168.1.5:8080"}); err == nil {
		t.Fatal("non-loopback upstream accepted")
	}
}

func do(t *testing.T, c *http.Client, method, url string) int {
	req, _ := http.NewRequest(method, url, strings.NewReader("{}"))
	r, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	return r.StatusCode
}

func TestSpectatorWatchesAsTheViewOnlyUser(t *testing.T) {
	e := setup(t)
	e.g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	// A watch ticket for another lease is refused.
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+e.tokRole("l0", "u2", "watch")); st != 403 {
		t.Fatalf("old lease: %d", st)
	}
	// Nothing running on the PC yet: a clear page, and the ticket is not used up.
	e.game.Store(0)
	tk := e.tokRole("l1", "u2", "watch")
	if st, body := get(t, client(), e.url+"/nexus/connect?t="+tk); st != 409 || !strings.Contains(body, "Nothing to watch") {
		t.Fatalf("nothing running: %d %q", st, body)
	}
	e.game.Store(881448767)
	w := client()
	w.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if q := req.URL.Query(); req.URL.Path != "/stream/stream.html" || q.Get("hostId") != "7" || q.Get("appId") != "881448767" {
			t.Fatalf("landing: %s", req.URL)
		}
		return nil
	}
	st, body := get(t, w, e.url+"/nexus/connect?t="+tk, "X-Forwarded-User", "nexus-player")
	if st != 200 || !strings.Contains(body, "user=nexus-spectator") {
		t.Fatalf("watch connect: %d %q", st, body)
	}
	// The spectator can never act as the player, even by sending the header.
	if _, body := get(t, w, e.url+"/stream/x", "X-Forwarded-User", "nexus-player"); !strings.Contains(body, "user=nexus-spectator") {
		t.Fatalf("spectator header: %q", body)
	}
	// Only reading and opening the stream: no pairing, closing the game, or adding hosts.
	for _, p := range []string{"/stream/api/pair", "/stream/api/host/cancel", "/stream/api/host"} {
		if st := do(t, w, "POST", e.url+p); st != 403 {
			t.Fatalf("spectator POST %s: %d", p, st)
		}
	}
	if st := do(t, w, "POST", e.url+"/stream/api/host/stream/webrtc"); st != 200 {
		t.Fatalf("spectator webrtc offer: %d", st)
	}
	// Spectators never keep the player's lease alive, but are listed as watchers.
	if e.g.Active() {
		t.Fatal("spectator counted as the player")
	}
	if ws := e.g.Watchers(); len(ws) != 1 || ws[0] != "u2" {
		t.Fatalf("watchers: %v", ws)
	}
	// The player turns watching off: the spectator is dropped and can't come back.
	e.g.SetWatching("l1", false)
	if st, _ := get(t, w, e.url+"/stream/x"); st != 401 {
		t.Fatalf("spectator after watching off: %d", st)
	}
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+e.tokRole("l1", "u3", "watch")); st != 403 {
		t.Fatalf("new spectator after watching off: %d", st)
	}
	if len(e.g.Watchers()) != 0 {
		t.Fatal("watchers left")
	}
	e.g.SetWatching("l1", true)
	if st, _ := get(t, client(), e.url+"/nexus/connect?t="+e.tokRole("l1", "u3", "watch")); st != 200 {
		t.Fatalf("spectator after watching on: %d", st)
	}
	// A new lease resets everything.
	e.g.Allow(session.Lease{LeaseID: "l2", UserID: "u3"})
	if len(e.g.Watchers()) != 0 {
		t.Fatal("watchers survived a new lease")
	}
}

func TestSpectatingNeedsTheViewOnlyPairing(t *testing.T) {
	e := setup(t)
	e.ready.Store(false)
	e.g.Allow(session.Lease{LeaseID: "l1", UserID: "u1"})
	if st, body := get(t, client(), e.url+"/nexus/connect?t="+e.tokRole("l1", "u2", "watch")); st != 403 || !strings.Contains(body, "not set up") {
		t.Fatalf("not ready: %d %q", st, body)
	}
}
