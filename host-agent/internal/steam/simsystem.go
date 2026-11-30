package steam

import (
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
)

// SimSystem is used with --simulate-streaming: it logs the steam:// URIs it would open and reads
// the "running game" from a file, so the whole Steam flow can be tested without Windows.
type SimSystem struct {
	RunningFile string
	mu          sync.Mutex
	URIs        []string
}

func (s *SimSystem) OpenURI(u string) error {
	s.mu.Lock()
	s.URIs = append(s.URIs, u)
	s.mu.Unlock()
	log.Printf("simulated steam: open %s", u)
	return nil
}

func (s *SimSystem) RunningAppID() uint64 {
	if s.RunningFile == "" {
		return 0
	}
	b, err := os.ReadFile(s.RunningFile)
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
	return n
}

func (s *SimSystem) KillMatching(func(string) bool) int { return 0 }
