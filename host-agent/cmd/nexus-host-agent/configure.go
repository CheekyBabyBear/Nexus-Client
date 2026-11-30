package main

import (
	"bufio"
	"flag"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
)

// configure updates the local settings the installer (or the user) needs, without hand-editing JSON.
// Only flags that were given are changed. The Sunshine password is read from stdin
// (--sunshine-password-stdin) or the NEXUS_SUNSHINE_PASSWORD variable, never from the command line,
// so it does not show up in process listings.
func configure(cfgPath string, args []string) error {
	fs := flag.NewFlagSet("configure", flag.ContinueOnError)
	sunURL := fs.String("sunshine-url", "", "Sunshine web UI on this PC (loopback only)")
	sunUser := fs.String("sunshine-user", "", "Sunshine web UI username")
	sunPassStdin := fs.Bool("sunshine-password-stdin", false, "read the Sunshine password from stdin")
	sunConf := fs.String("sunshine-config", "", "path to sunshine.conf")
	strURL := fs.String("streamer-url", "", "browser streamer on this PC (loopback only)")
	strPrefix := fs.String("streamer-prefix", "", "browser streamer url_path_prefix")
	strExe := fs.String("streamer-exe", "", "browser streamer executable the agent supervises")
	strDir := fs.String("streamer-workdir", "", "browser streamer working directory")
	gwListen := fs.String("gateway-listen", "", "address the stream gateway listens on, e.g. :8443")
	gwURL := fs.String("public-url", "", "public https URL of the stream gateway")
	gwCert := fs.String("cert", "", "TLS certificate file for the gateway")
	gwKey := fs.String("key", "", "TLS key file for the gateway")
	gwProxy := fs.String("behind-tls-proxy", "", "true when a tunnel or reverse proxy terminates TLS")
	steam := fs.String("steam-path", "", "Steam install folder (auto-detected when empty)")
	show := fs.Bool("show", false, "print the current settings (secrets hidden)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg := config.LoadOrDefault(cfgPath)

	loop := func(name, v string) error {
		u, err := url.Parse(v)
		if err != nil || u.Host == "" {
			return fmt.Errorf("%s: not a URL", name)
		}
		h := u.Hostname()
		if ip := net.ParseIP(h); !(h == "localhost" || (ip != nil && ip.IsLoopback())) {
			return fmt.Errorf("%s must point at this PC (127.0.0.1); it is never exposed directly", name)
		}
		return nil
	}
	set := func(dst *string, v string) {
		if v != "" {
			*dst = v
		}
	}
	if *sunURL != "" {
		if err := loop("--sunshine-url", *sunURL); err != nil {
			return err
		}
	}
	if *strURL != "" {
		if err := loop("--streamer-url", *strURL); err != nil {
			return err
		}
	}
	if *gwURL != "" {
		if u, err := url.Parse(*gwURL); err != nil || u.Scheme != "https" || u.Host == "" {
			return fmt.Errorf("--public-url must be an https URL")
		}
	}
	set(&cfg.Sunshine.URL, *sunURL)
	set(&cfg.Sunshine.Username, *sunUser)
	set(&cfg.Sunshine.ConfigFile, *sunConf)
	if *sunPassStdin {
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil && line == "" {
			return fmt.Errorf("no password on stdin")
		}
		cfg.Sunshine.Password = strings.TrimRight(line, "\r\n")
	} else if p := os.Getenv("NEXUS_SUNSHINE_PASSWORD"); p != "" {
		cfg.Sunshine.Password = p
	}
	set(&cfg.Streamer.URL, *strURL)
	set(&cfg.Streamer.PathPrefix, *strPrefix)
	set(&cfg.Streamer.Exe, *strExe)
	set(&cfg.Streamer.WorkDir, *strDir)
	set(&cfg.Gateway.Listen, *gwListen)
	set(&cfg.Gateway.PublicURL, *gwURL)
	set(&cfg.Gateway.CertFile, *gwCert)
	set(&cfg.Gateway.KeyFile, *gwKey)
	switch *gwProxy {
	case "":
	case "true":
		cfg.Gateway.BehindTLSProxy = true
	case "false":
		cfg.Gateway.BehindTLSProxy = false
	default:
		return fmt.Errorf("--behind-tls-proxy must be true or false")
	}
	set(&cfg.Steam.Path, *steam)

	if *show {
		pw := "(not set)"
		if cfg.Sunshine.Password != "" {
			pw = "(set)"
		}
		fmt.Printf("config:        %s\npaired:        %v (host %q)\nsunshine:      %s user=%q password=%s\nstreamer:      %s%s exe=%q\ngateway:       listen=%s public=%s cert=%q behindTlsProxy=%v\nsteam:         %q\n",
			cfgPath, cfg.Paired(), cfg.HostName, cfg.Sunshine.URL, cfg.Sunshine.Username, pw,
			cfg.Streamer.URL, cfg.Streamer.PathPrefix, cfg.Streamer.Exe,
			cfg.Gateway.Listen, cfg.Gateway.PublicURL, cfg.Gateway.CertFile, cfg.Gateway.BehindTLSProxy, cfg.Steam.Path)
		if fs.NFlag() == 1 {
			return nil
		}
	}
	return cfg.Save()
}
