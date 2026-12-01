//go:build windows

package launcher

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
)

// appWindow opens the launcher as a borderless Edge (or Chrome) app window with its own profile,
// so it is a separate process the agent can close when the session ends.
type appWindow struct {
	mu  sync.Mutex
	cmd *exec.Cmd
}

func NewWindow() Window { return &appWindow{} }

func browser() string {
	for _, base := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if base == "" {
			continue
		}
		for _, p := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
			full := filepath.Join(base, p)
			if _, err := os.Stat(full); err == nil {
				return full
			}
		}
	}
	return ""
}

func (w *appWindow) Open(url string) error {
	w.Close()
	exe := browser()
	if exe == "" {
		return errors.New("launcher: Microsoft Edge or Chrome is needed to show the launcher")
	}
	profile := filepath.Join(os.Getenv("LOCALAPPDATA"), "NEXUS", "launcher-profile")
	_ = os.MkdirAll(profile, 0o700)
	cmd := exec.Command(exe, "--app="+url, "--user-data-dir="+profile, "--no-first-run", "--no-default-browser-check",
		"--disable-features=Translate", "--window-size=1000,680")
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	w.mu.Lock()
	w.cmd = cmd
	w.mu.Unlock()
	return nil
}

func (w *appWindow) Close() {
	w.mu.Lock()
	cmd := w.cmd
	w.cmd = nil
	w.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		return
	}
	kill := exec.Command("taskkill", "/PID", strconv.Itoa(cmd.Process.Pid), "/T", "/F")
	kill.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	if kill.Run() != nil {
		_ = cmd.Process.Kill()
	}
}
