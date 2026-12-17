package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/filelock"
	"github.com/CheekyBabyBear/idk/host-agent/internal/gateway"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/steam"
	"github.com/CheekyBabyBear/idk/host-agent/internal/stream"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sunshine"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sysinfo"
)

func steamPath(cfg *config.Config) string { return cfg.Steam.Path }

// gatewayConfigured is true when the browser can reach the gateway over HTTPS.
func gatewayConfigured(cfg *config.Config) bool {
	g := cfg.Gateway
	return g.Listen != "" && strings.HasPrefix(g.PublicURL, "https://") && (g.BehindTLSProxy || (g.CertFile != "" && g.KeyFile != ""))
}

func newAgent(ctx context.Context, cfg *config.Config, simulate bool) (*agent, error) {
	a := &agent{}
	h := &handler{a: a}

	// The server key that signs stream tickets: from pairing, refreshed from each authenticated welcome.
	var keyMu sync.Mutex
	ticketKey, _ := cfg.TicketKey()
	getKey := func() ed25519.PublicKey { keyMu.Lock(); defer keyMu.Unlock(); return ticketKey }
	h.onConn = append(h.onConn, func(w control.Welcome) {
		if b, err := base64.StdEncoding.DecodeString(w.StreamTicketPublicKey); err == nil && len(b) == ed25519.PublicKeySize {
			keyMu.Lock()
			ticketKey = ed25519.PublicKey(b)
			keyMu.Unlock()
			if cfg.TicketPublicKey != w.StreamTicketPublicKey {
				cfg.TicketPublicKey = w.StreamTicketPublicKey
				_ = cfg.Save()
			}
		}
	})

	sm := &spectateModule{a: a, cfg: cfg}
	var gw session.Gateway = &session.NopGateway{}
	var realGw *gateway.Gateway
	if gatewayConfigured(cfg) {
		g, err := gateway.New(gateway.Options{
			HostID: cfg.HostID, TicketKey: getKey, Upstream: cfg.Streamer.URL, PathPrefix: cfg.Streamer.PathPrefix,
			LandingPath: cfg.Streamer.LandingPath, ForwardedHeader: cfg.Streamer.ForwardedHeader, ForwardedUser: cfg.Streamer.ForwardedUser,
			SpectatorUser: cfg.Streamer.Spectator(), SpectateReady: sm.ready.Load,
			SecureCookie: true,
		})
		if err != nil {
			return nil, err
		}
		realGw, gw = g, g
		srv := g.Server(cfg.Gateway.Listen)
		go func() {
			var err error
			if cfg.Gateway.CertFile != "" {
				err = srv.ListenAndServeTLS(cfg.Gateway.CertFile, cfg.Gateway.KeyFile)
			} else {
				err = srv.ListenAndServe() // TLS terminated by the configured tunnel/proxy
			}
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("gateway: %v", err)
			}
		}()
		a.extras = append(a.extras, func() { _ = srv.Close() })
		log.Printf("gateway: listening on %s, public URL %s", cfg.Gateway.Listen, cfg.Gateway.PublicURL)
	} else if !simulate {
		return nil, errors.New("the stream gateway is not configured: set gateway.listen, gateway.publicUrl (https) and a certificate or behindTlsProxy")
	}

	steamL := newSteam(cfg, simulate)
	var streamer session.Streamer
	if simulate {
		if steamL != nil {
			streamer = &simWithLauncher{SimulatedStreamer: &session.SimulatedStreamer{}, l: steamL}
		} else {
			streamer = &session.SimulatedStreamer{}
		}
	} else {
		sun, err := sunshine.New(cfg.Sunshine.URL, cfg.Sunshine.Username, cfg.Sunshine.Password)
		if err != nil {
			return nil, err
		}
		sm.sun = sun
		real := &stream.Real{Sunshine: sun, StreamerURL: cfg.Streamer.URL}
		if cfg.Streamer.Exe != "" {
			sup := &stream.Supervisor{Exe: cfg.Streamer.Exe, Args: cfg.Streamer.Args, WorkDir: cfg.Streamer.WorkDir}
			// A streamer left over from a killed agent holds the port and would make ours exit in a loop.
			if n := steam.NewSystem("").KillMatching(func(p string) bool { return strings.EqualFold(p, cfg.Streamer.Exe) }); n > 0 {
				log.Printf("stream: stopped %d leftover streamer process(es)", n)
				time.Sleep(time.Second)
			}
			if err := sup.Ensure(); err != nil {
				return nil, err
			}
			real.Supervisor = sup
			a.extras = append(a.extras, sup.Close)
		}
		if steamL != nil {
			real.Launcher = steamL
		}
		streamer = real
	}

	info := func() any {
		i := sysinfo.Detect(version, steamPath(cfg))
		if realGw != nil {
			i.GatewayURL = strings.TrimRight(cfg.Gateway.PublicURL, "/")
		}
		i.Spectate = sm.ready.Load()
		return i
	}
	a.client = control.New(cfg, version, info, h)
	a.mgr = session.NewManager(streamer, gw, a.client.Send)
	if steamL != nil {
		mod, onConn := steamModule(ctx, a, steamL)
		h.modules = append(h.modules, mod)
		h.onConn = append(h.onConn, onConn)
	}
	// Spectators: readiness, who is watching, and the watching switches.
	sm.gw = realGw
	h.modules = append(h.modules, sm.handle)
	h.onConn = append(h.onConn, sm.onConn)
	go sm.loop(ctx)

	// The launcher module goes first: it only looks at session.mode and lets Steam handle it too.
	lm := newLauncherModule(ctx, a)
	h.modules = append([]func(control.Command) bool{lm.handle}, h.modules...)
	h.onConn = append(h.onConn, lm.onConn)
	a.mgr.OnChange(lm.onLease)
	a.extras = append(a.extras, lm.l.Close)
	if steamL != nil {
		gm := &gamesModule{a: a, cat: lm.cat, cfgPath: cfg.Path(), lib: steamL}
		h.modules = append(h.modules, gm.handle)
	}

	// View-and-run-only players: lock the personal folders during their turn.
	dirs := filelock.DefaultDirs
	if simulate {
		dirs = func() ([]string, []string) { return filepath.SplitList(os.Getenv("NEXUS_LOCK_DIRS")), nil }
	}
	// With the guest account set up, they also play on NEXUS Guest instead of the owner's account.
	gm := newGuestModule(cfg.Path())
	fm := newFileLockModule(a, cfg.Path(), gm.dirs(dirs))
	h.modules = append([]func(control.Command) bool{fm.handle}, h.modules...)
	a.mgr.BeforeAllow(gm.beforeAllow)
	a.mgr.BeforeAllow(fm.beforeAllow)
	a.mgr.OnChange(fm.onLease)
	a.mgr.OnChange(gm.onLease)
	a.extras = append(a.extras, fm.close, gm.close)

	// While the player is connected through the gateway, the PC itself vouches for the lease, so a
	// closed NEXUS tab does not end a live stream.
	if realGw != nil {
		go func() {
			t := time.NewTicker(10 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					if l := a.mgr.Current(); l != nil && realGw.Active() {
						a.client.Send(map[string]any{"type": "lease.heartbeat", "leaseId": l.LeaseID})
					}
				}
			}
		}()
	}
	return a, nil
}
