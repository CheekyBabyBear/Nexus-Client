package guest

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type fakeSwitch struct {
	calls []string
	fail  map[string]bool
}

func (f *fakeSwitch) Switch(t string, _ time.Duration) error {
	f.calls = append(f.calls, t)
	if f.fail[t] {
		return errors.New("no guest session")
	}
	return nil
}

func TestEnterLeaveAndCrashRestore(t *testing.T) {
	dir := t.TempDir()
	state := filepath.Join(dir, "guest-state.json")
	sw := &fakeSwitch{}
	g := New(&Config{User: "NEXUSGuest", Profile: `C:\Users\NEXUSGuest`}, sw, state)
	if err := g.Enter(); err != nil || !g.Active() {
		t.Fatalf("enter: %v", err)
	}
	if _, err := os.Stat(state); err != nil {
		t.Fatal("the switch must be recorded")
	}
	// Simulate a crash: a new Guest finds the state file and puts the owner back.
	sw2 := &fakeSwitch{}
	g2 := New(g.cfg, sw2, state)
	if err := g2.Restore(); err != nil || g2.Active() {
		t.Fatalf("restore: %v", err)
	}
	if len(sw2.calls) != 1 || sw2.calls[0] != "owner" {
		t.Fatalf("restore must switch to the owner: %v", sw2.calls)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("state file must be gone")
	}
	// Nothing to restore: no switch.
	if err := New(g.cfg, sw2, state).Restore(); err != nil || len(sw2.calls) != 1 {
		t.Fatal("restore without state must do nothing")
	}
}

func TestFailedEnterGoesBackToTheOwner(t *testing.T) {
	sw := &fakeSwitch{fail: map[string]bool{"guest": true}}
	g := New(&Config{User: "g", Profile: "p"}, sw, filepath.Join(t.TempDir(), "s.json"))
	if err := g.Enter(); err == nil {
		t.Fatal("a failed switch must fail the session")
	}
	if g.Active() || len(sw.calls) != 2 || sw.calls[1] != "owner" {
		t.Fatalf("expected a switch back to the owner: %v", sw.calls)
	}
}

func TestNotConfigured(t *testing.T) {
	c, err := LoadConfig(filepath.Join(t.TempDir(), "missing.json"))
	if c != nil || err != nil {
		t.Fatal("missing config means not set up")
	}
	f := filepath.Join(t.TempDir(), "guest.json")
	_ = os.WriteFile(f, []byte("\xef\xbb\xbf{\"user\":\"NEXUSGuest\",\"owner\":\"Gaming\",\"profile\":\"C:\\\\Users\\\\NEXUSGuest\"}"), 0o600)
	if c, err := LoadConfig(f); err != nil || c.User != "NEXUSGuest" || c.Profile != `C:\Users\NEXUSGuest` {
		t.Fatalf("config with BOM: %+v %v", c, err)
	}
	g := New(nil, &fakeSwitch{}, "x")
	if g.Configured() || g.Enter() == nil || g.Leave() != nil {
		t.Fatal("unconfigured guest must refuse to enter and ignore leave")
	}
}
