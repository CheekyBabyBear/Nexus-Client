package main

import (
	"path/filepath"
	"testing"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
)

func TestConfigure(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.json")
	for _, bad := range [][]string{
		{"--sunshine-url", "https://192.168.1.5:47990"},
		{"--streamer-url", "http://example.com:8080"},
		{"--public-url", "http://pc.example.net"},
		{"--behind-tls-proxy", "yes"},
	} {
		if err := configure(p, bad); err == nil {
			t.Fatalf("%v accepted", bad)
		}
	}
	t.Setenv("NEXUS_SUNSHINE_PASSWORD", "s3cret")
	if err := configure(p, []string{"--sunshine-user", "nexus", "--public-url", "https://pc.example.net:8443", "--cert", "c.pem", "--key", "k.pem"}); err != nil {
		t.Fatal(err)
	}
	c, err := config.Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if c.Sunshine.Password != "s3cret" || c.Gateway.PublicURL != "https://pc.example.net:8443" || c.Gateway.CertFile != "c.pem" || c.Streamer.URL != "http://127.0.0.1:8080" {
		t.Fatalf("unexpected config %+v", c)
	}
}
