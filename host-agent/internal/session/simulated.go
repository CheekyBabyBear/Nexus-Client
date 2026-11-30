package session

import (
	"context"
	"log"
	"sync"
)

// SimulatedStreamer streams nothing. It exists so the full server ⇄ agent protocol can be
// tested on machines without Sunshine (CI, Linux). It is only used with --simulate-streaming.
type SimulatedStreamer struct {
	mu      sync.Mutex
	Running string
	Starts  int
	Stops   int
	FailOn  string
}

func (s *SimulatedStreamer) Prepare(_ context.Context, l Lease) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.FailOn != "" && s.FailOn == l.Mode {
		return errSim
	}
	s.Running = l.LeaseID
	s.Starts++
	log.Printf("simulated streamer: start %s (%s)", l.LeaseID, l.Mode)
	return nil
}

func (s *SimulatedStreamer) Stop(context.Context) Cleanup {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Running != "" {
		s.Stops++
		log.Printf("simulated streamer: stop %s", s.Running)
	}
	s.Running = ""
	return Cleanup{StreamStopped: true, InputRevoked: true, AppClosed: true}
}

type simErr string

func (e simErr) Error() string { return string(e) }

const errSim = simErr("simulated start failure")

// NopGateway is used when no gateway is configured (simulation).
type NopGateway struct {
	mu      sync.Mutex
	Allowed string
	Susp    bool
}

func (g *NopGateway) Allow(l Lease)     { g.mu.Lock(); g.Allowed = l.LeaseID; g.mu.Unlock() }
func (g *NopGateway) RevokeAll() int    { g.mu.Lock(); g.Allowed = ""; g.mu.Unlock(); return 0 }
func (g *NopGateway) Suspend(on bool)   { g.mu.Lock(); g.Susp = on; g.mu.Unlock() }
