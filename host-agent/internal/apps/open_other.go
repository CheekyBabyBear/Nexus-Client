//go:build !windows

package apps

import "errors"

func DefaultRoots() []string { return EnvRoots() }

// Open is only implemented on Windows; elsewhere the agent runs simulated.
func Open(path string) error { return errors.New("opening apps is only supported on Windows") }
