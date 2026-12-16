// nexus-host-agent runs on the Windows gaming PC. It pairs with a NEXUS host, keeps an outbound
// authenticated connection to the NEXUS server, and runs exactly the one session the server's lease
// allows. It never executes arbitrary commands from the network.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sysinfo"
)

var version = "0.1.0"

func usage() {
	fmt.Fprintf(os.Stderr, `NEXUS host agent %s

Usage:
  nexus-host-agent pair --server https://nexus.example.com --code ABCD-EFGH
  nexus-host-agent configure [--sunshine-user U --sunshine-password-stdin] [--public-url https://...] [--show]
  nexus-host-agent run [--simulate-streaming]
  nexus-host-agent detect
  nexus-host-agent games list|add ID PATH [NAME]|remove ID
  nexus-host-agent pin 1234        (installer: sends the streamer's pairing PIN to Sunshine/Apollo)
  nexus-host-agent spectate setup   (once, on Apollo: lets other players watch, view only)
  nexus-host-agent autostart install|remove
  nexus-host-agent version

Global flags:
  --config PATH   (default %s)
`, version, config.DefaultPath())
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	if cmd == "configure" {
		cfgPath := config.DefaultPath()
		args := os.Args[2:]
		for i := 0; i < len(args); i++ {
			if args[i] == "--config" && i+1 < len(args) {
				cfgPath = args[i+1]
				args = append(args[:i:i], args[i+2:]...)
				break
			} else if strings.HasPrefix(args[i], "--config=") {
				cfgPath = strings.TrimPrefix(args[i], "--config=")
				args = append(args[:i:i], args[i+1:]...)
				break
			}
		}
		if err := configure(cfgPath, args); err != nil {
			log.Fatal(err)
		}
		return
	}
	if cmd == "games" {
		cfgPath, args := config.DefaultPath(), os.Args[2:]
		if len(args) >= 2 && args[0] == "--config" {
			cfgPath, args = args[1], args[2:]
		}
		if err := gamesCmd(cfgPath, args, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	cfgPath := fs.String("config", config.DefaultPath(), "config file")
	server := fs.String("server", "", "NEXUS server URL (pair)")
	code := fs.String("code", "", "pairing code shown in NEXUS (pair)")
	simulate := fs.Bool("simulate-streaming", false, "test mode: run the protocol without Sunshine (streams nothing)")
	_ = fs.Parse(os.Args[2:])

	switch cmd {
	case "version":
		fmt.Println(version)
	case "pair":
		if *server == "" || *code == "" {
			log.Fatal("pair needs --server and --code")
		}
		cfg := config.LoadOrDefault(*cfgPath)
		if err := control.Pair(context.Background(), cfg, *server, *code, version); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("Paired with NEXUS host %q. Config saved to %s\n", cfg.HostName, cfg.Path())
	case "detect":
		cfg := config.LoadOrDefault(*cfgPath)
		b, _ := json.MarshalIndent(sysinfo.Detect(version, steamPath(cfg)), "", "  ")
		fmt.Println(string(b))
	case "run":
		cfg, err := config.Load(*cfgPath)
		if err != nil || !cfg.Paired() {
			log.Fatalf("not paired yet (%v). Run: nexus-host-agent pair --server URL --code CODE", err)
		}
		if err := run(cfg, *simulate); err != nil {
			log.Fatal(err)
		}
	case "pin":
		if err := submitPin(*cfgPath, fs.Arg(0), os.Stdout); err != nil {
			log.Fatal(err)
		}
	case "spectate":
		if fs.NArg() < 1 || fs.Arg(0) != "setup" {
			log.Fatal("spectate setup")
		}
		if err := spectateSetup(*cfgPath, os.Stdout); err != nil {
			log.Fatal(err)
		}
	case "autostart":
		if fs.NArg() < 1 {
			log.Fatal("autostart install|remove")
		}
		if err := autostart(fs.Arg(0), *cfgPath); err != nil {
			log.Fatal(err)
		}
	default:
		usage()
		os.Exit(2)
	}
}

func run(cfg *config.Config, simulate bool) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	a, err := newAgent(ctx, cfg, simulate)
	if err != nil {
		return err
	}
	defer a.close()
	err = a.client.Run(ctx)
	if err == control.ErrUnpaired {
		a.mgr.Sync(nil) // make sure nothing keeps streaming
		return fmt.Errorf("%v", err)
	}
	if ctx.Err() != nil {
		a.mgr.Sync(nil)
		return nil
	}
	return err
}

type agent struct {
	client *control.Client
	mgr    *session.Manager
	extras []func()
}

func (a *agent) close() {
	for _, f := range a.extras {
		f()
	}
}

// handler routes server commands to the session manager and feature modules.
type handler struct {
	a       *agent
	modules []func(control.Command) bool
	onConn  []func(control.Welcome)
}

func (h *handler) OnConnected(w control.Welcome) {
	for _, f := range h.onConn {
		f(w)
	}
}
func (h *handler) OnDisconnected() {}
func (h *handler) Handle(c control.Command) {
	if h.a.mgr.HandleCommand(c.Type, c.Raw) {
		return
	}
	for _, m := range h.modules {
		if m(c) {
			return
		}
	}
}
