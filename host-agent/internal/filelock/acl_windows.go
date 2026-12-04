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

// S-1-3-4 is OWNER RIGHTS.
const ownerRights = "*S-1-3-4"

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
//
// The OWNER RIGHTS rule takes away the owner's built-in right to change the folder's permissions,
// so a standard account (the NEXUS Guest) can't remove the Deny from its own folders.
func (icacls) Deny(dir string) error {
	if err := run(dir, "/deny", interactive+":(OI)(CI)(WD,AD,WEA,WA,DE,DC)", "/Q"); err != nil {
		return err
	}
	return run(dir, "/grant", ownerRights+":(OI)(CI)RX", "/Q")
}

// Allow: an explicit Modify rule wins over the inherited Deny (game saves under Documents\My Games).
func (icacls) Allow(dir string) error {
	return run(dir, "/grant", interactive+":(OI)(CI)M", "/Q")
}

func (icacls) ClearDeny(dir string) error {
	if err := run(dir, "/remove:g", ownerRights, "/Q"); err != nil {
		return err
	}
	return run(dir, "/remove:d", interactive, "/Q")
}
func (icacls) ClearAllow(dir string) error { return run(dir, "/remove:g", interactive, "/Q") }

// DefaultDirs: the signed-in user's personal folders, OneDrive, and the public folders.
func DefaultDirs() (locked, exempt []string) {
	locked, exempt = ProfileDirs(os.Getenv("USERPROFILE"))
	if od := os.Getenv("OneDrive"); od != "" {
		locked = append(locked, od)
	}
	return locked, exempt
}
