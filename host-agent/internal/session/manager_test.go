package session

import (
	"encoding/json"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	mu     sync.Mutex
	events []map[string]any
}

func (r *recorder) report(v any) bool {
	b, _ := json.Marshal(v)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	r.mu.Lock()
	r.events = append(r.events, m)
	r.mu.Unlock()
	return true
}
func (r *recorder) find(typ, lease string) map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.events {
		if e["type"] == typ && e["leaseId"] == lease {
			return e
		}
	}
	return nil
}

func TestOnlyOneSessionAndOldOneIsTornDownFirst(t *testing.T) {
	s, g, r := &SimulatedStreamer{}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	m.Start(Lease{LeaseID: "a", UserID: "ua", Mode: "steam"})
	if s.Running != "a" || g.Allowed != "a" {
		t.Fatalf("expected a running, got %q/%q", s.Running, g.Allowed)
	}
	m.Start(Lease{LeaseID: "b", UserID: "ub", Mode: "desktop"})
	if s.Running != "b" || g.Allowed != "b" {
		t.Fatalf("expected b running, got %q", s.Running)
	}
	if e := r.find("session.stopped", "a"); e == nil {
		t.Fatal("old session a must be reported stopped before b starts")
	}
	if s.Stops != 1 {
		t.Fatalf("expected 1 stop, got %d", s.Stops)
	}
}

func TestStopRevokesGatewayAndReportsCleanup(t *testing.T) {
	s, g, r := &SimulatedStreamer{}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	m.Start(Lease{LeaseID: "a", Mode: "steam"})
	m.Stop("a", "ended")
	e := r.find("session.stopped", "a")
	if e == nil {
		t.Fatal("no stopped report")
	}
	c := e["cleanup"].(map[string]any)
	if c["streamStopped"] != true || c["inputRevoked"] != true {
		t.Fatalf("bad cleanup %v", c)
	}
	if g.Allowed != "" || m.Current() != nil {
		t.Fatal("gateway must not allow anything after stop")
	}
}

func TestSyncNilKillsLeftovers(t *testing.T) {
	s, g, r := &SimulatedStreamer{}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	m.Start(Lease{LeaseID: "a", Mode: "steam"})
	m.Sync(nil)
	if s.Running != "" || g.Allowed != "" {
		t.Fatal("sync(nil) must stop everything")
	}
	m.Sync(&Lease{LeaseID: "c", Mode: "desktop"})
	if s.Running != "c" {
		t.Fatal("sync(lease) must start it")
	}
}

func TestPrepareFailureReportsNotOK(t *testing.T) {
	s, g, r := &SimulatedStreamer{FailOn: "steam"}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	m.Start(Lease{LeaseID: "x", Mode: "steam"})
	e := r.find("session.started", "x")
	if e == nil || e["ok"] != false {
		t.Fatalf("expected ok=false, got %v", e)
	}
	if m.Current() != nil || g.Allowed != "" {
		t.Fatal("failed start must leave nothing allowed")
	}
}

func TestSuspendOnlyAffectsCurrentLease(t *testing.T) {
	s, g, r := &SimulatedStreamer{}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	m.Start(Lease{LeaseID: "a", Mode: "steam"})
	m.Suspend("other", true)
	if g.Susp {
		t.Fatal("suspend for another lease must be ignored")
	}
	m.Suspend("a", true)
	if !g.Susp {
		t.Fatal("expected suspended")
	}
	_ = time.Now()
}

func TestBeforeAllowFailureKeepsThePlayerOut(t *testing.T) {
	s, g, r := &SimulatedStreamer{}, &NopGateway{}, &recorder{}
	m := NewManager(s, g, r.report)
	no := false
	var seen []bool
	m.BeforeAllow(func(l Lease) error {
		if !l.Permissions.CanChangeFiles() {
			return errFake
		}
		return nil
	})
	m.OnChange(func(l *Lease) { seen = append(seen, l != nil) })
	m.Start(Lease{LeaseID: "x", Mode: "desktop", Permissions: Permissions{Input: true, Files: &no}})
	if e := r.find("session.started", "x"); e == nil || e["ok"] != false {
		t.Fatalf("expected ok=false, got %v", e)
	}
	if m.Current() != nil || g.Allowed != "" {
		t.Fatal("the gateway must not let the player in")
	}
	m.Start(Lease{LeaseID: "y", Mode: "desktop", Permissions: Permissions{Input: true}})
	if m.Current() == nil || g.Allowed != "y" {
		t.Fatal("a normal player starts")
	}
	m.SetFiles("y", false)
	if c := m.Current(); c.Permissions.CanChangeFiles() || len(seen) < 3 {
		t.Fatalf("SetFiles: %+v %v", c.Permissions, seen)
	}
	yes := true
	m.Sync(&Lease{LeaseID: "y", Mode: "desktop", Permissions: Permissions{Input: true, Files: &yes}})
	if c := m.Current(); !c.Permissions.CanChangeFiles() {
		t.Fatal("sync must pick up a permission change made while offline")
	}
}

var errFake = &fakeErr{}

type fakeErr struct{}

func (*fakeErr) Error() string { return "fake" }
