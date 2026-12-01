//go:build !windows

package launcher

import "log"

type logWindow struct{}

// NewWindow on other systems only logs; the real window exists on Windows.
func NewWindow() Window { return logWindow{} }

func (logWindow) Open(string) error { log.Printf("launcher: window opened (simulated)"); return nil }
func (logWindow) Close()            {}
