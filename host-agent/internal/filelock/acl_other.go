//go:build !windows

package filelock

import "log"

type logACL struct{}

// NewACL on other systems only logs (used for development and the simulated agent).
func NewACL() ACL { return logACL{} }

func (logACL) Deny(dir string) error  { log.Printf("filelock: deny %s (simulated)", dir); return nil }
func (logACL) Allow(dir string) error { log.Printf("filelock: allow %s (simulated)", dir); return nil }
func (logACL) ClearDeny(dir string) error {
	log.Printf("filelock: clear deny %s (simulated)", dir)
	return nil
}
func (logACL) ClearAllow(dir string) error {
	log.Printf("filelock: clear allow %s (simulated)", dir)
	return nil
}

func DefaultDirs() (locked, exempt []string) { return nil, nil }
