//go:build windows

package steam

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// DetectRoot returns the Steam install folder from the configured path or the registry.
func DetectRoot(configured string) string {
	if configured != "" {
		return configured
	}
	if k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Valve\Steam`, registry.QUERY_VALUE); err == nil {
		defer k.Close()
		if p, _, err := k.GetStringValue("SteamPath"); err == nil && p != "" {
			p = filepath.Clean(strings.ReplaceAll(p, "/", `\`))
			if _, err := os.Stat(filepath.Join(p, "steam.exe")); err == nil {
				return p
			}
		}
	}
	for _, p := range []string{`C:\Program Files (x86)\Steam`, `C:\Program Files\Steam`} {
		if _, err := os.Stat(filepath.Join(p, "steam.exe")); err == nil {
			return p
		}
	}
	return ""
}

type winSystem struct{ exe string }

func NewSystem(root string) System { return &winSystem{exe: filepath.Join(root, "steam.exe")} }

func (s *winSystem) OpenURI(uri string) error {
	// Only fixed steam:// URIs built by this package reach here; steam.exe forwards them to the running client.
	if !strings.HasPrefix(uri, "steam://") || strings.ContainsAny(uri, " \"&|<>^") {
		return syscall.EINVAL
	}
	cmd := exec.Command(s.exe, uri)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

func (s *winSystem) RunningAppID() uint64 {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Valve\Steam`, registry.QUERY_VALUE)
	if err != nil {
		return 0
	}
	defer k.Close()
	v, _, err := k.GetIntegerValue("RunningAppID")
	if err != nil {
		return 0
	}
	return v
}

func (s *winSystem) KillMatching(match func(string) bool) int {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(snap)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	n := 0
	self := uint32(os.Getpid())
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if e.ProcessID == 0 || e.ProcessID == self {
			continue
		}
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, e.ProcessID)
		if err != nil {
			continue
		}
		buf := make([]uint16, windows.MAX_LONG_PATH)
		size := uint32(len(buf))
		if windows.QueryFullProcessImageName(h, 0, &buf[0], &size) == nil && match(windows.UTF16ToString(buf[:size])) {
			if windows.TerminateProcess(h, 1) == nil {
				n++
			}
		}
		windows.CloseHandle(h)
	}
	return n
}
