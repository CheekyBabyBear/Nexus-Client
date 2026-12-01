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
	jar, _ := cookiejar.New(nil) // holds Apollo's login session cookie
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
