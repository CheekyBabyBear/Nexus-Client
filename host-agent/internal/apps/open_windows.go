//go:build windows

package apps

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// DefaultRoots are the Start Menu and desktop folders for everyone and for the signed-in user.
func DefaultRoots() []string {
	var r []string
	add := func(base string, parts ...string) {
		if base != "" {
			r = append(r, filepath.Join(append([]string{base}, parts...)...))
		}
	}
	add(os.Getenv("ProgramData"), "Microsoft", "Windows", "Start Menu", "Programs")
	add(os.Getenv("APPDATA"), "Microsoft", "Windows", "Start Menu", "Programs")
	add(os.Getenv("PUBLIC"), "Desktop")
	add(os.Getenv("USERPROFILE"), "Desktop")
	return append(r, EnvRoots()...)
}

// Open starts a shortcut the way double-clicking it would (ShellExecute, no command shell).
func Open(path string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	dir, _ := windows.UTF16PtrFromString(filepath.Dir(path))
	return windows.ShellExecute(0, verb, file, nil, dir, windows.SW_SHOWNORMAL)
}
