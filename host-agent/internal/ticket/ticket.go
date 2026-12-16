// Package ticket verifies the short-lived stream tickets the NEXUS server signs for the current
// lease holder. Format: "v1.<base64url(json claims)>.<base64url(ed25519 signature of "v1.<claims>")>".
package ticket

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type Permissions struct {
	View       bool `json:"view"`
	Input      bool `json:"input"`
	Controller bool `json:"controller"`
}

type Claims struct {
	V      int         `json:"v"`
	Host   string      `json:"host"`
	Lease  string      `json:"lease"`
	User   string      `json:"user"`
	Mode   string      `json:"mode"`
	Perms  Permissions `json:"perms"`
	Preset string      `json:"preset"`
	// Role is "watch" for a spectator ticket (view only, never counts as the player); empty means play.
	Role string `json:"role,omitempty"`
	Iat    int64       `json:"iat"`
	Exp    int64       `json:"exp"`
	Jti    string      `json:"jti"`
}

var (
	ErrMalformed = errors.New("malformed ticket")
	ErrSignature = errors.New("bad ticket signature")
	ErrExpired   = errors.New("ticket expired")
	ErrHost      = errors.New("ticket is for another host")
)

// MaxLifetime caps how long any ticket may be valid regardless of what it claims.
const MaxLifetime = 5 * time.Minute

func Verify(pub ed25519.PublicKey, tok, hostID string, now time.Time) (*Claims, error) {
	if len(pub) != ed25519.PublicKeySize || len(tok) > 4096 {
		return nil, ErrMalformed
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 || parts[0] != "v1" {
		return nil, ErrMalformed
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, ErrMalformed
	}
	if !ed25519.Verify(pub, []byte(parts[0]+"."+parts[1]), sig) {
		return nil, ErrSignature
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, ErrMalformed
	}
	var c Claims
	if err := json.Unmarshal(raw, &c); err != nil || c.V != 1 || c.Lease == "" || c.User == "" || c.Jti == "" {
		return nil, ErrMalformed
	}
	n := now.Unix()
	if c.Exp < n || c.Iat > n+30 || c.Exp-c.Iat > int64(MaxLifetime/time.Second) {
		return nil, ErrExpired
	}
	if c.Host != hostID {
		return nil, ErrHost
	}
	return &c, nil
}
