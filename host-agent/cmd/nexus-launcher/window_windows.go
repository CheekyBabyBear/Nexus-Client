//go:build windows

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

func browser() string {
	for _, base := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if base == "" {
			continue
		}
		for _, p := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
			if full := filepath.Join(base, p); fileExists(full) {
				return full
			}
		}
	}
	return ""
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

// openWindow shows the launcher as an Edge (or Chrome) app window with its own profile and waits
// until it is closed. Its own profile keeps it a separate process, so closing it ends this program.
func openWindow(ctx context.Context, url string) error {
	exe := browser()
	if exe == "" {
		return errors.New("NEXUS Launcher needs Microsoft Edge or Google Chrome.")
	}
	profile := filepath.Join(os.Getenv("LOCALAPPDATA"), "NEXUS", "launcher-app-profile")
	_ = os.MkdirAll(profile, 0o700)
	cmd := exec.CommandContext(ctx, exe, "--app="+url, "--user-data-dir="+profile, "--no-first-run",
		"--no-default-browser-check", "--disable-features=Translate", "--window-size=1000,680")
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Wait()
	return nil
}

func fatal(err error) {
	text, _ := syscall.UTF16PtrFromString(err.Error())
	title, _ := syscall.UTF16PtrFromString("NEXUS Launcher")
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), 0x10)
	os.Exit(1)
}
