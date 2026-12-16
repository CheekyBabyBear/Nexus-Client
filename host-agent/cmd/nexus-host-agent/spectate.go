package main

// Spectating: other NEXUS users can watch the current player's stream.
//
// A spectator reaches the streamer (moonlight-web-stream) as a separate user, whose own Moonlight
// pairing with Apollo has only the View and List permissions. Apollo itself then ignores any
// keyboard, mouse or controller input from it and refuses to launch or close apps, so watching
// can never turn into playing. Plain Sunshine has no per-client permissions, so spectating is only
// offered on Apollo.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/gateway"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sunshine"
)

// SpectatorClientName is the name of the spectator's Moonlight client in Apollo.
const SpectatorClientName = "NEXUS spectator"

// streamerAPI calls the local streamer as one of its users.
type streamerAPI struct {
	base string // e.g. http://127.0.0.1:8090/stream
	user string
	hdr  string
	http *http.Client
}

func newStreamerAPI(cfg *config.Config, user string) *streamerAPI {
	hdr := cfg.Streamer.ForwardedHeader
	if hdr == "" {
		hdr = "X-Forwarded-User"
	}
	// No client-wide timeout: pairing streams its answer for as long as Apollo takes. Every caller
	// passes a context with a deadline instead.
	return &streamerAPI{base: strings.TrimRight(cfg.Streamer.URL, "/") + strings.TrimRight(cfg.Streamer.PathPrefix, "/"), user: user, hdr: hdr,
		http: &http.Client{}}
}

// call sends a request and returns a reader over the answer's JSON lines (the streamer streams
// some answers as one JSON document per line).
func (s *streamerAPI) call(ctx context.Context, method, path string, body any) (*bufio.Reader, func(), error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = strings.NewReader(string(b))
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base+path, rd)
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set(s.hdr, s.user)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := s.http.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("streamer %s: %w", path, err)
	}
	if res.StatusCode != 200 {
		res.Body.Close()
		return nil, nil, fmt.Errorf("streamer %s: HTTP %d", path, res.StatusCode)
	}
	return bufio.NewReaderSize(io.LimitReader(res.Body, 4<<20), 64<<10), func() { res.Body.Close() }, nil
}

func readLine(r *bufio.Reader, out any) error {
	line, err := r.ReadBytes('\n')
	if len(line) == 0 && err != nil {
		return err
	}
	return json.Unmarshal(line, out)
}

type streamerHost struct {
	HostID uint32 `json:"host_id"`
	Owner  string `json:"owner"`
	Paired string `json:"paired"`
}

// ownHost returns the user's own host entry (not a global one), if any.
func (s *streamerAPI) ownHost(ctx context.Context) (*streamerHost, error) {
	r, done, err := s.call(ctx, "GET", "/api/hosts", nil)
	if err != nil {
		return nil, err
	}
	defer done()
	var out struct {
		Hosts []streamerHost `json:"hosts"`
	}
	if err := readLine(r, &out); err != nil {
		return nil, err
	}
	var pick *streamerHost
	for i, h := range out.Hosts {
		if h.Owner != "ThisUser" {
			continue
		}
		if pick == nil || (h.Paired == "Paired" && pick.Paired != "Paired") {
			pick = &out.Hosts[i]
		}
	}
	return pick, nil
}

// spectateReady checks that the spectator user is paired and that every Apollo client named for
// spectators is view-only, fixing the permissions of one that is not.
func spectateReady(ctx context.Context, cfg *config.Config, sun *sunshine.Client) (bool, error) {
	h, err := newStreamerAPI(cfg, cfg.Streamer.Spectator()).ownHost(ctx)
	if err != nil {
		return false, err
	}
	if h == nil || h.Paired != "Paired" {
		return false, nil
	}
	clients, err := sun.Clients(ctx)
	if err != nil {
		return false, err
	}
	found := false
	for _, c := range clients {
		if c.Name != SpectatorClientName {
			continue
		}
		if c.Perm == nil {
			return false, sunshine.ErrNotApollo
		}
		if !c.ViewOnly() {
			if err := sun.MakeViewOnly(ctx, c); err != nil {
				return false, fmt.Errorf("could not make %q view-only: %w", c.Name, err)
			}
			log.Printf("spectate: set %q back to view-only", c.Name)
		}
		found = true
	}
	return found, nil
}

// spectateSetup pairs the spectator user with Apollo as a view-only client (run once on the PC).
func spectateSetup(cfgPath string, out io.Writer) error {
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return err
	}
	sun, err := sunshine.New(cfg.Sunshine.URL, cfg.Sunshine.Username, cfg.Sunshine.Password)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	clients, err := sun.Clients(ctx)
	if err != nil {
		return err
	}
	apollo := false
	for _, c := range clients {
		apollo = apollo || c.Perm != nil
	}
	if !apollo {
		return sunshine.ErrNotApollo
	}
	st := newStreamerAPI(cfg, cfg.Streamer.Spectator())
	h, err := st.ownHost(ctx)
	if err != nil {
		return fmt.Errorf("the streamer is not answering (is the NEXUS host agent running?): %w", err)
	}
	if h == nil {
		r, done, err := st.call(ctx, "POST", "/api/host", map[string]any{"address": "127.0.0.1", "http_port": nil})
		if err != nil {
			return err
		}
		var added struct {
			Host streamerHost `json:"host"`
		}
		err = readLine(r, &added)
		done()
		if err != nil {
			return err
		}
		h = &added.Host
		fmt.Fprintf(out, "Added this PC for the spectator user (streamer host %d).\n", h.HostID)
	}
	if h.Paired != "Paired" {
		r, done, err := st.call(ctx, "POST", "/api/pair", map[string]any{"host_id": h.HostID})
		if err != nil {
			return err
		}
		defer done()
		var first map[string]string
		if err := readLine(r, &first); err != nil || first["Pin"] == "" {
			return fmt.Errorf("the streamer did not return a pairing PIN (%v)", err)
		}
		fmt.Fprintf(out, "Pairing with Apollo (PIN %s, sent automatically)...\n", first["Pin"])
		// The streamer may still be starting its pairing request to Apollo: keep offering the PIN for up to 20 s.
		var pinErr error
		for i := 0; i < 20; i++ {
			if pinErr = sun.SubmitPin(ctx, first["Pin"], SpectatorClientName); pinErr == nil {
				break
			}
			time.Sleep(time.Second)
		}
		if pinErr != nil {
			return pinErr
		}
		var second json.RawMessage
		err = readLine(r, &second)
		if err != nil || !strings.Contains(string(second), "Paired") {
			detail := strings.TrimSpace(string(second))
			if detail == "" && err != nil {
				detail = err.Error()
			}
			return fmt.Errorf("pairing did not finish (%s). Run the command again; if it keeps failing, open Apollo's web UI, Clients, delete %q and retry", detail, SpectatorClientName)
		}
		fmt.Fprintln(out, "Paired the spectator user with Apollo.")
	}
	ok, err := spectateReady(ctx, cfg, sun)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("Apollo has no client named %q. Open Apollo's web UI, Clients, and check the spectator pairing", SpectatorClientName)
	}
	fmt.Fprintf(out, "Spectating is ready: %q can only watch (no keyboard, mouse, controller, launching or closing apps).\n", SpectatorClientName)
	fmt.Fprintln(out, "The running agent picks this up within a minute. Turn on \"Let people watch\" for this PC in NEXUS, My PCs.")
	return nil
}

// spectateModule keeps the server told whether this PC can be watched and who is watching, and
// applies the player's and owner's watching switches to the gateway.
type spectateModule struct {
	a     *agent
	gw    *gateway.Gateway
	cfg   *config.Config
	sun   *sunshine.Client
	ready atomic.Bool

	mu       sync.Mutex
	lastSent string
}

func (m *spectateModule) handle(c control.Command) bool {
	switch c.Type {
	case "spectators.set":
		var p struct {
			LeaseID string `json:"leaseId"`
			Allowed bool   `json:"allowed"`
		}
		if json.Unmarshal(c.Raw, &p) == nil && m.gw != nil {
			m.gw.SetWatching(p.LeaseID, p.Allowed)
			m.report(true)
		}
		return true
	case "spectators.drop":
		if m.gw != nil {
			m.gw.DropWatchers()
			m.report(true)
		}
		return true
	}
	return false
}

func (m *spectateModule) onConn(control.Welcome) {
	m.mu.Lock()
	m.lastSent = ""
	m.mu.Unlock()
	m.report(true)
}

// check re-reads whether spectating is ready and tells the server when that changes.
func (m *spectateModule) check(ctx context.Context) {
	if m.sun == nil || m.gw == nil {
		return
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	ok, err := spectateReady(cctx, m.cfg, m.sun)
	cancel()
	if err != nil && !errors.Is(err, context.Canceled) {
		ok = false
	}
	if m.ready.Swap(ok) != ok {
		log.Printf("spectate: ready=%v (%v)", ok, err)
		m.a.client.Send(map[string]any{"type": "status", "info": map[string]any{"spectate": ok}})
	}
}

// report sends the current spectators when they changed (or always, with force).
func (m *spectateModule) report(force bool) {
	if m.gw == nil {
		return
	}
	l := m.a.mgr.Current()
	if l == nil {
		return
	}
	users := m.gw.Watchers()
	key := l.LeaseID + "|" + strings.Join(users, ",")
	m.mu.Lock()
	same := key == m.lastSent
	m.lastSent = key
	m.mu.Unlock()
	if same && !force {
		return
	}
	m.a.client.Send(map[string]any{"type": "spectators.update", "leaseId": l.LeaseID, "users": users})
}

func (m *spectateModule) loop(ctx context.Context) {
	m.check(ctx)
	checkT := time.NewTicker(time.Minute)
	reportT := time.NewTicker(5 * time.Second)
	defer checkT.Stop()
	defer reportT.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-checkT.C:
			m.check(ctx)
		case <-reportT.C:
			m.report(false)
		}
	}
}
