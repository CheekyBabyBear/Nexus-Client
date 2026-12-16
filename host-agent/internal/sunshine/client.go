// Package sunshine talks to the local Sunshine web API (https://localhost:47990 by default) using the
// Sunshine admin credentials stored only in the agent's local config. It is never reachable from the
// network through NEXUS, and only a fixed set of calls is implemented.
package sunshine

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"time"
)

type Client struct {
	base       string
	user, pass string
	http       *http.Client
}

// New only accepts a loopback URL: Sunshine uses a self-signed certificate, which is acceptable
// solely because the connection never leaves this machine.
func New(base, user, pass string) (*Client, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" {
		return nil, errors.New("sunshine: invalid URL")
	}
	if h := u.Hostname(); h != "localhost" && h != "127.0.0.1" && h != "::1" {
		return nil, errors.New("sunshine: the API URL must be on this PC (localhost)")
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec // loopback only, enforced above
	jar, _ := cookiejar.New(nil)                                                  // holds Apollo's login session cookie
	return &Client{base: u.String(), user: user, pass: pass, http: &http.Client{Transport: tr, Jar: jar, Timeout: 15 * time.Second}}, nil
}

// do sends Basic auth (Sunshine). Apollo, a Sunshine fork, ignores Basic auth and wants a session from
// POST /api/login, so on 401 it logs in once and retries.
func (c *Client) do(ctx context.Context, method, path string, body any, out any) error {
	err := c.do1(ctx, method, path, body, out)
	if errors.Is(err, errUnauthorized) && path != "/api/login" {
		if c.do1(ctx, "POST", "/api/login", map[string]string{"username": c.user, "password": c.pass}, nil) == nil {
			err = c.do1(ctx, method, path, body, out)
		}
	}
	return err
}

var errUnauthorized = errors.New("sunshine: wrong username or password in the agent config")

func (c *Client) do1(ctx context.Context, method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, rd)
	if err != nil {
		return err
	}
	req.SetBasicAuth(c.user, c.pass)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("sunshine %s: %w", path, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode == 401 {
		return errUnauthorized
	}
	if res.StatusCode >= 300 {
		return fmt.Errorf("sunshine %s: HTTP %d", path, res.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

// Status checks that Sunshine is up and returns its version.
func (c *Client) Status(ctx context.Context) (version string, err error) {
	var m map[string]any
	if err := c.do(ctx, "GET", "/api/config", nil, &m); err != nil {
		return "", err
	}
	v, _ := m["version"].(string)
	return v, nil
}

// CloseApp ends whatever app Sunshine is streaming, which ends the stream.
func (c *Client) CloseApp(ctx context.Context) error {
	return c.do(ctx, "POST", "/api/apps/close", map[string]any{}, nil)
}

// Input permissions map to Sunshine's keyboard/mouse/controller settings.
type Input struct{ Keyboard, Mouse, Controller bool }

var readOnlyKeys = map[string]bool{"status": true, "platform": true, "version": true, "restart_supported": true}

// ApplyInput sets Sunshine's input settings and restarts Sunshine when they changed. Sunshine's
// POST /api/config replaces the whole config, so the current config is read and written back.
func (c *Client) ApplyInput(ctx context.Context, in Input) (changed bool, err error) {
	var cur map[string]any
	if err := c.do(ctx, "GET", "/api/config", nil, &cur); err != nil {
		return false, err
	}
	next := map[string]any{}
	for k, v := range cur {
		if !readOnlyKeys[k] {
			next[k] = v
		}
	}
	set := func(k string, on bool) {
		want := "disabled"
		if on {
			want = "enabled"
		}
		have, ok := next[k].(string)
		if !ok {
			have = "enabled" // Sunshine default
		}
		if have != want {
			next[k] = want
			changed = true
		}
	}
	set("keyboard", in.Keyboard)
	set("mouse", in.Mouse)
	set("controller", in.Controller)
	if !changed {
		return false, nil
	}
	if err := c.do(ctx, "POST", "/api/config", next, nil); err != nil {
		return false, err
	}
	// Restart so the new input settings take effect before the player connects.
	_ = c.do(ctx, "POST", "/api/restart", map[string]any{}, nil) // the connection drops while restarting
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(time.Second)
		if _, err := c.Status(ctx); err == nil {
			return true, nil
		}
	}
	return true, errors.New("sunshine did not come back after applying input settings")
}

// ---- Apollo client permissions (spectating) ------------------------------------------------

// Apollo permission bits (crypto::PERM in Apollo). A spectator client gets only View and List.
const (
	PermAllInputs     uint32 = 0x00001F00
	PermAllOperations uint32 = 0x001F0000
	PermList          uint32 = 0x01000000
	PermView          uint32 = 0x02000000
	PermLaunch        uint32 = 0x04000000
	PermSpectator            = PermView | PermList
)

// PairedClient is one Moonlight client paired with Apollo.
type PairedClient struct {
	Name                    string  `json:"name"`
	UUID                    string  `json:"uuid"`
	Perm                    *uint32 `json:"perm"` // missing on plain Sunshine
	DisplayMode             string  `json:"display_mode"`
	EnableLegacyOrdering    *bool   `json:"enable_legacy_ordering,omitempty"`
	AllowClientCommands     *bool   `json:"allow_client_commands,omitempty"`
	AlwaysUseVirtualDisplay *bool   `json:"always_use_virtual_display,omitempty"`
	Do                      []any   `json:"do,omitempty"`
	Undo                    []any   `json:"undo,omitempty"`
}

// ViewOnly reports whether the client can watch but not send any input, launch or close apps.
func (p PairedClient) ViewOnly() bool {
	return p.Perm != nil && *p.Perm&PermView != 0 && *p.Perm&(PermAllInputs|PermAllOperations|PermLaunch) == 0
}

// ErrNotApollo means the host has no per-client permissions (plain Sunshine), so a spectator
// could not be kept from sending input.
var ErrNotApollo = errors.New("spectating needs Apollo (plain Sunshine gives every paired client full control)")

// Clients lists the paired clients and their permissions (Apollo only).
func (c *Client) Clients(ctx context.Context) ([]PairedClient, error) {
	var out struct {
		Status     bool           `json:"status"`
		NamedCerts []PairedClient `json:"named_certs"`
	}
	if err := c.do(ctx, "GET", "/api/clients/list", nil, &out); err != nil {
		if errors.Is(err, errUnauthorized) {
			return nil, err
		}
		return nil, ErrNotApollo
	}
	return out.NamedCerts, nil
}

// MakeViewOnly sets a paired client's permissions to View and List, keeping its other settings.
func (c *Client) MakeViewOnly(ctx context.Context, p PairedClient) error {
	body := map[string]any{"uuid": p.UUID, "name": p.Name, "display_mode": p.DisplayMode, "perm": PermSpectator}
	if p.EnableLegacyOrdering != nil {
		body["enable_legacy_ordering"] = *p.EnableLegacyOrdering
	}
	if p.AllowClientCommands != nil {
		body["allow_client_commands"] = *p.AllowClientCommands
	}
	if p.AlwaysUseVirtualDisplay != nil {
		body["always_use_virtual_display"] = *p.AlwaysUseVirtualDisplay
	}
	if p.Do != nil {
		body["do"] = p.Do
	}
	if p.Undo != nil {
		body["undo"] = p.Undo
	}
	var out struct {
		Status bool `json:"status"`
	}
	if err := c.do(ctx, "POST", "/api/clients/update", body, &out); err != nil {
		return err
	}
	if !out.Status {
		return errors.New("apollo refused to update the client's permissions")
	}
	return nil
}

// SubmitPin completes a Moonlight pairing that is waiting for its PIN, naming the new client.
func (c *Client) SubmitPin(ctx context.Context, pin, name string) error {
	var out struct {
		Status any `json:"status"`
	}
	if err := c.do(ctx, "POST", "/api/pin", map[string]string{"pin": pin, "name": name}, &out); err != nil {
		return err
	}
	if out.Status == false || out.Status == "false" {
		return errors.New("apollo did not accept the PIN")
	}
	return nil
}
