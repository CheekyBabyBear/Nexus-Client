// Package control maintains the agent's outbound, authenticated websocket to the NEXUS server.
package control

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
)

// Command is a message from the server. Only a fixed set of types is handled; anything else is ignored.
type Command struct {
	Type string          `json:"type"`
	Raw  json.RawMessage `json:"-"`
}

type Handler interface {
	// OnConnected is called after authentication with the server's welcome payload.
	OnConnected(welcome Welcome)
	// Handle processes one command. It must not block for long.
	Handle(cmd Command)
	// OnDisconnected is called when the connection drops.
	OnDisconnected()
}

type Welcome struct {
	HostID                string `json:"hostId"`
	StreamTicketPublicKey string `json:"streamTicketPublicKey"`
	Config                struct {
		SteamEnabled   bool            `json:"steamEnabled"`
		DesktopEnabled bool            `json:"desktopEnabled"`
		PublicURL      string          `json:"publicUrl"`
		Launcher       json.RawMessage `json:"launcher,omitempty"`
	} `json:"config"`
}

type Client struct {
	cfg     *config.Config
	version string
	info    func() any
	handler Handler

	mu   sync.Mutex
	conn *websocket.Conn
	// ErrUnpaired is returned by Run when the server revoked this device.
	Unpaired bool
}

var ErrUnpaired = errors.New("this PC was unpaired or replaced in NEXUS; run pairing again")

func New(cfg *config.Config, version string, info func() any, h Handler) *Client {
	return &Client{cfg: cfg, version: version, info: info, handler: h}
}

// Send delivers an event to the server (best-effort; dropped while disconnected).
func (c *Client) Send(v any) bool {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return false
	}
	b, _ := json.Marshal(v)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return conn.Write(ctx, websocket.MessageText, b) == nil
}

// Run connects and reconnects with backoff until ctx is cancelled or the device is unpaired.
func (c *Client) Run(ctx context.Context) error {
	backoff := time.Second
	for {
		start := time.Now()
		err := c.once(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, ErrUnpaired) {
			return err
		}
		if time.Since(start) > time.Minute {
			backoff = time.Second
		}
		wait := backoff + time.Duration(rand.Int64N(int64(backoff/2)+1))
		log.Printf("control: disconnected (%v); reconnecting in %s", err, wait.Round(time.Millisecond))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func wsURL(server, deviceID string) string {
	u := strings.TrimRight(server, "/")
	u = strings.Replace(u, "https://", "wss://", 1)
	u = strings.Replace(u, "http://", "ws://", 1)
	return u + "/agent?device=" + deviceID
}

func (c *Client) once(ctx context.Context) error {
	key, err := c.cfg.Key()
	if err != nil {
		return err
	}
	dctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	conn, _, err := websocket.Dial(dctx, wsURL(c.cfg.ServerURL, c.cfg.DeviceID), nil)
	cancel()
	if err != nil {
		return err
	}
	conn.SetReadLimit(1 << 20)
	defer conn.CloseNow()

	// 1) challenge → signed response
	var ch struct {
		Type  string `json:"type"`
		Nonce string `json:"nonce"`
	}
	if err := readJSON(ctx, conn, &ch); err != nil || ch.Type != "challenge" {
		return fmt.Errorf("expected challenge: %v", err)
	}
	sig := ed25519.Sign(key, []byte("nexus-agent-auth:"+c.cfg.DeviceID+":"+ch.Nonce))
	auth := map[string]any{"type": "auth", "signature": base64.StdEncoding.EncodeToString(sig), "agentVersion": c.version, "info": c.info()}
	b, _ := json.Marshal(auth)
	if err := conn.Write(ctx, websocket.MessageText, b); err != nil {
		return err
	}
	// 2) welcome
	_, data, err := conn.Read(ctx)
	if err != nil {
		if code := websocket.CloseStatus(err); code == 4003 {
			return ErrUnpaired
		}
		return err
	}
	var w Welcome
	var head struct{ Type string }
	_ = json.Unmarshal(data, &head)
	if head.Type != "welcome" {
		return fmt.Errorf("unexpected %q", head.Type)
	}
	_ = json.Unmarshal(data, &w)
	if w.StreamTicketPublicKey != "" && w.StreamTicketPublicKey != c.cfg.TicketPublicKey {
		c.cfg.TicketPublicKey = w.StreamTicketPublicKey
		_ = c.cfg.Save()
	}
	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.conn = nil
		c.mu.Unlock()
		c.handler.OnDisconnected()
	}()
	log.Printf("control: connected to %s as host %s", c.cfg.ServerURL, w.HostID)
	c.handler.OnConnected(w)

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			if code := websocket.CloseStatus(err); code == 4003 {
				return ErrUnpaired
			}
			return err
		}
		var cmd Command
		if json.Unmarshal(data, &cmd) != nil || cmd.Type == "" {
			continue
		}
		cmd.Raw = data
		if cmd.Type == "host.unpaired" {
			return ErrUnpaired
		}
		c.handler.Handle(cmd)
	}
}

func readJSON(ctx context.Context, conn *websocket.Conn, v any) error {
	rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_, data, err := conn.Read(rctx)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}
