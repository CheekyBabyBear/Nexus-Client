//go:build !windows

package main

import "errors"

func autostart(action, cfgPath string) error {
	return errors.New("autostart is only supported on Windows (use your init system elsewhere)")
}
