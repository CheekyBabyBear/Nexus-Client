//go:build !windows

package steam

import "errors"

// DetectRoot finds the Steam install (Windows only for now).
func DetectRoot(configured string) string { return configured }

type unsupported struct{}

func (unsupported) OpenURI(string) error                 { return errors.New("Steam control is only supported on Windows") }
func (unsupported) RunningAppID() uint64                 { return 0 }
func (unsupported) KillMatching(func(string) bool) int   { return 0 }

func NewSystem(root string) System { return unsupported{} }
