//go:build windows

package filelock

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

// S-1-5-4 is the INTERACTIVE group. Using our own SID for the rules means Clear removes only them.
const interactive = "*S-1-5-4"

type icacls struct{}

func NewACL() ACL { return icacls{} }

func run(args ...string) error {
	cmd := exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "icacls.exe"), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("icacls %v: %v: %s", args, err, out)
	}
	return nil
}

// Deny: no new files or folders (WD, AD), no edits (WD, AD on files), no renames or deletes (DE, DC),
// no attribute changes (WA, WEA). Read and execute stay allowed. (OI)(CI) carries it to everything inside.
func (icacls) Deny(dir string) error {
	return run(dir, "/deny", interactive+":(OI)(CI)(WD,AD,WEA,WA,DE,DC)", "/Q")
}

// Allow: an explicit Modify rule wins over the inherited Deny (game saves under Documents\My Games).
func (icacls) Allow(dir string) error {
	return run(dir, "/grant", interactive+":(OI)(CI)M", "/Q")
}

func (icacls) ClearDeny(dir string) error  { return run(dir, "/remove:d", interactive, "/Q") }
func (icacls) ClearAllow(dir string) error { return run(dir, "/remove:g", interactive, "/Q") }

// DefaultDirs: the signed-in user's personal folders, and the public ones.
func DefaultDirs() (locked, exempt []string) {
	home := os.Getenv("USERPROFILE")
	pub := os.Getenv("PUBLIC")
	for _, base := range []string{home, pub} {
		if base == "" {
			continue
		}
		for _, d := range []string{"Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"} {
			locked = append(locked, filepath.Join(base, d))
		}
	}
	if od := os.Getenv("OneDrive"); od != "" {
		locked = append(locked, od)
	}
	if home != "" {
		exempt = append(exempt, filepath.Join(home, "Documents", "My Games"))
	}
	return locked, exempt
}
