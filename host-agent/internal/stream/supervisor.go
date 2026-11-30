// Package stream implements the real session.Streamer: Sunshine (capture/encode) plus the browser
// streamer (moonlight-web-stream), optionally supervised by the agent.
package stream

import (
	"errors"
	"log"
	"os/exec"
	"sync"
	"time"
)

// Supervisor keeps one streamer process running and can hard-restart it, which guarantees that
// no WebRTC peer connection from a previous session survives.
type Supervisor struct {
	Exe     string
	Args    []string
	WorkDir string

	mu      sync.Mutex
	cmd     *exec.Cmd
	done    chan struct{}
	stopped bool
}

func (s *Supervisor) startLocked() error {
	cmd := exec.Command(s.Exe, s.Args...)
	cmd.Dir = s.WorkDir
	hideWindow(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan struct{})
	s.cmd, s.done = cmd, done
	go func() {
		err := cmd.Wait()
		close(done)
		s.mu.Lock()
		again := !s.stopped && s.cmd == cmd
		s.mu.Unlock()
		if again {
			log.Printf("stream: streamer exited (%v); restarting in 2s", err)
			time.Sleep(2 * time.Second)
			s.mu.Lock()
			if !s.stopped && s.cmd == cmd {
				if err := s.startLocked(); err != nil {
					log.Printf("stream: restart failed: %v", err)
				}
			}
			s.mu.Unlock()
		}
	}()
	return nil
}

// Ensure starts the process if it is not running.
func (s *Supervisor) Ensure() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Exe == "" {
		return errors.New("no streamer executable configured")
	}
	s.stopped = false
	if s.cmd != nil {
		select {
		case <-s.done:
		default:
			return nil
		}
	}
	return s.startLocked()
}

func (s *Supervisor) killLocked() bool {
	if s.cmd == nil {
		return true
	}
	cmd, done := s.cmd, s.done
	s.cmd = nil
	_ = cmd.Process.Kill()
	select {
	case <-done:
		return true
	case <-time.After(10 * time.Second):
		return false
	}
}

// Restart kills the streamer (ending every peer connection) and starts it again. Returns whether
// the old process is confirmed gone.
func (s *Supervisor) Restart() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	ok := s.killLocked()
	if !s.stopped {
		if err := s.startLocked(); err != nil {
			log.Printf("stream: restart failed: %v", err)
		}
	}
	return ok
}

func (s *Supervisor) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	s.killLocked()
}
