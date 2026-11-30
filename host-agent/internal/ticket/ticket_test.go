package ticket

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"
)

func Sign(priv ed25519.PrivateKey, c Claims) string {
	b, _ := json.Marshal(c)
	p := "v1." + base64.RawURLEncoding.EncodeToString(b)
	return p + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(p)))
}

func TestVerify(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	_, other, _ := ed25519.GenerateKey(nil)
	now := time.Now()
	good := Claims{V: 1, Host: "h1", Lease: "l1", User: "u1", Jti: "j", Iat: now.Unix(), Exp: now.Unix() + 60}
	if c, err := Verify(pub, Sign(priv, good), "h1", now); err != nil || c.Lease != "l1" {
		t.Fatalf("good ticket rejected: %v", err)
	}
	cases := map[string]struct {
		tok  string
		host string
		want error
	}{
		"other key":    {Sign(other, good), "h1", ErrSignature},
		"other host":   {Sign(priv, good), "h2", ErrHost},
		"garbage":      {"v1.abc", "h1", ErrMalformed},
		"wrong prefix": {"v2" + Sign(priv, good)[2:], "h1", ErrMalformed},
	}
	exp := good
	exp.Exp = now.Unix() - 1
	cases["expired"] = struct {
		tok  string
		host string
		want error
	}{Sign(priv, exp), "h1", ErrExpired}
	long := good
	long.Exp = now.Unix() + 3600
	cases["too long"] = struct {
		tok  string
		host string
		want error
	}{Sign(priv, long), "h1", ErrExpired}
	for name, tc := range cases {
		if _, err := Verify(pub, tc.tok, tc.host, now); err != tc.want {
			t.Errorf("%s: got %v want %v", name, err, tc.want)
		}
	}
	// Tampering with claims breaks the signature.
	tok := Sign(priv, good)
	evil := good
	evil.User = "attacker"
	b, _ := json.Marshal(evil)
	forged := "v1." + base64.RawURLEncoding.EncodeToString(b) + tok[len(tok)-87:]
	if _, err := Verify(pub, forged, "h1", now); err == nil {
		t.Fatal("forged ticket accepted")
	}
}
