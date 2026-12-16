package main

import (
	"bytes"
	"testing"
)

func TestSubmitPinSendsThePinAsNEXUS(t *testing.T) {
	cfgPath, ap, _ := spectateEnv(t, false)
	var out bytes.Buffer
	if err := submitPin(cfgPath, "4821", &out); err != nil {
		t.Fatalf("pin: %v", err)
	}
	if got := <-ap.pins; got != "4821" {
		t.Fatalf("pin sent = %q", got)
	}
	last := ap.clients[len(ap.clients)-1]
	if last["name"] != StreamerClientName {
		t.Fatalf("client name = %v", last["name"])
	}
}

func TestSubmitPinRejectsABadPin(t *testing.T) {
	cfgPath, _, _ := spectateEnv(t, false)
	for _, p := range []string{"", "12", "12345", "abcd"} {
		if err := submitPin(cfgPath, p, &bytes.Buffer{}); err == nil {
			t.Fatalf("pin %q accepted", p)
		}
	}
}
