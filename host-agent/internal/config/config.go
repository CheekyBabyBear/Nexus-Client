// Package config stores the agent's settings and its private pairing key on the gaming PC.
package config

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

type Sunshine struct {
	// Local Sunshine web API (never exposed outside the PC).
	URL      string `json:"url"`
	Username string `json:"username"`
	Password string `json:"password"`
	// Path to sunshine.conf, used to apply per-session input permissions.
	ConfigFile string `json:"configFile,omitempty"`
}

type Streamer struct {
	// moonlight-web-stream web server, bound to 127.0.0.1 only.
	URL string `json:"url"`
	// Must match moonlight-web-stream's url_path_prefix.
	PathPrefix string `json:"pathPrefix"`
	// Username injected in the forwarded-user header (configure web_server.forwarded_header in moonlight-web-stream).
	ForwardedUser   string `json:"forwardedUser"`
	ForwardedHeader string `json:"forwardedHeader"`
	// Username the gateway injects for spectators. The streamer pairs it with Apollo as a separate,
	// view-only client ("nexus-host-agent spectate setup"), so a spectator can never send input.
	SpectatorUser string `json:"spectatorUser,omitempty"`
	// Page the browser lands on after the ticket is accepted (relative to PathPrefix).
	LandingPath string `json:"landingPath"`
	// Optional: the agent starts and supervises the streamer process itself, and restarts it after
	// every session so no WebRTC media can outlive a lease.
	Exe     string   `json:"exe,omitempty"`
	Args    []string `json:"args,omitempty"`
	WorkDir string   `json:"workDir,omitempty"`
}

// Spectator returns the streamer user for spectators (default "nexus-spectator").
func (s Streamer) Spectator() string {
	if s.SpectatorUser != "" {
		return s.SpectatorUser
	}
	return "nexus-spectator"
}

type Gateway struct {
	// Address the authenticated stream gateway listens on, e.g. ":8443".
	Listen string `json:"listen"`
	// Public https URL browsers use to reach the gateway (port-forward, tunnel or reverse proxy).
	PublicURL string `json:"publicUrl"`
	CertFile  string `json:"certFile,omitempty"`
	KeyFile   string `json:"keyFile,omitempty"`
	// Set when TLS is terminated by a tunnel/reverse proxy in front of the gateway.
	BehindTLSProxy bool `json:"behindTlsProxy,omitempty"`
}

type Steam struct {
	Path string `json:"path,omitempty"` // auto-detected when empty
}

// Game is a program on this PC that NEXUS can start by its ID (for example "undertale").
// Only the ID ever travels from a browser; the path stays in this file on the PC.
type Game struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Path string `json:"path"`
}

type Config struct {
	ServerURL       string   `json:"serverUrl"`
	HostID          string   `json:"hostId"`
	HostName        string   `json:"hostName"`
	DeviceID        string   `json:"deviceId"`
	PrivateKey      string   `json:"privateKey"`      // base64 Ed25519 private key (never sent anywhere)
	TicketPublicKey string   `json:"ticketPublicKey"` // server key that signs stream tickets
	Sunshine        Sunshine `json:"sunshine"`
	Streamer        Streamer `json:"streamer"`
	Gateway         Gateway  `json:"gateway"`
	Steam           Steam    `json:"steam"`
	Games           []Game   `json:"games,omitempty"`

	path     string
	gamesSet bool
}

// SetGames replaces the game list. Other saves keep the list that is on disk, so a running agent
// never undoes "nexus-host-agent games add".
func (c *Config) SetGames(g []Game) { c.Games, c.gamesSet = g, true }

func DefaultPath() string {
	if runtime.GOOS == "windows" {
		base := os.Getenv("ProgramData")
		if base == "" {
			base = `C:\ProgramData`
		}
		return filepath.Join(base, "NEXUS", "agent.json")
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = "."
	}
	return filepath.Join(dir, "nexus-agent", "agent.json")
}

func Defaults() *Config {
	return &Config{
		Sunshine: Sunshine{URL: "https://127.0.0.1:47990", Username: "nexus"},
		Streamer: Streamer{URL: "http://127.0.0.1:8080", PathPrefix: "/stream", ForwardedUser: "nexus-player", ForwardedHeader: "X-Forwarded-User", LandingPath: "/"},
		Gateway:  Gateway{Listen: ":8443"},
	}
}

func Load(path string) (*Config, error) {
	c := Defaults()
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, c); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	c.path = path
	return c, nil
}

func LoadOrDefault(path string) *Config {
	if c, err := Load(path); err == nil {
		return c
	}
	c := Defaults()
	c.path = path
	return c
}

// Save writes the config readable only by the current account. On Windows the installer also
// restricts the ACL of %ProgramData%\NEXUS to SYSTEM, Administrators and the signed-in owner.
func (c *Config) Save() error {
	if c.path == "" {
		c.path = DefaultPath()
	}
	if err := os.MkdirAll(filepath.Dir(c.path), 0o700); err != nil {
		return err
	}
	if !c.gamesSet {
		if disk, err := Load(c.path); err == nil {
			c.Games = disk.Games
		}
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	tmp := c.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, c.path)
}

func (c *Config) Path() string { return c.path }

func (c *Config) Paired() bool { return c.DeviceID != "" && c.PrivateKey != "" && c.ServerURL != "" }

// EnsureKey creates the device key pair on first use.
func (c *Config) EnsureKey() (ed25519.PublicKey, error) {
	if c.PrivateKey != "" {
		k, err := c.Key()
		if err != nil {
			return nil, err
		}
		return k.Public().(ed25519.PublicKey), nil
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	c.PrivateKey = base64.StdEncoding.EncodeToString(priv)
	return pub, nil
}

func (c *Config) Key() (ed25519.PrivateKey, error) {
	b, err := base64.StdEncoding.DecodeString(c.PrivateKey)
	if err != nil || len(b) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid device key in config; pair again")
	}
	return ed25519.PrivateKey(b), nil
}

func (c *Config) TicketKey() (ed25519.PublicKey, error) {
	b, err := base64.StdEncoding.DecodeString(c.TicketPublicKey)
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("missing stream ticket key; reconnect to the server")
	}
	return ed25519.PublicKey(b), nil
}
