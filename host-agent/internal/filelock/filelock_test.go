package filelock

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeACL struct{ log []string }

func (f *fakeACL) Deny(d string) error       { f.log = append(f.log, "deny "+filepath.Base(d)); return nil }
func (f *fakeACL) Allow(d string) error      { f.log = append(f.log, "allow "+filepath.Base(d)); return nil }
func (f *fakeACL) ClearDeny(d string) error  { f.log = append(f.log, "cleardeny "+filepath.Base(d)); return nil }
func (f *fakeACL) ClearAllow(d string) error { f.log = append(f.log, "clearallow "+filepath.Base(d)); return nil }

func TestLockUnlockAndRestore(t *testing.T) {
	home := t.TempDir()
	for _, d := range []string{"Desktop", "Documents/My Games"} {
		_ = os.MkdirAll(filepath.Join(home, d), 0o700)
	}
	dirs := func() ([]string, []string) {
		return []string{filepath.Join(home, "Desktop"), filepath.Join(home, "Documents"), filepath.Join(home, "Missing")},
			[]string{filepath.Join(home, "Documents", "My Games")}
	}
	state := filepath.Join(t.TempDir(), "filelock.json")
	acl := &fakeACL{}
	l := New(acl, state, dirs)

	if err := l.Set(true); err != nil || len(acl.log) != 0 {
		t.Fatalf("unlock with nothing locked: %v %v", err, acl.log)
	}
	if err := l.Set(false); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(acl.log, ","); got != "allow My Games,deny Desktop,deny Documents" {
		t.Fatalf("lock: %s", got) // missing folders are skipped; the exemption comes first
	}
	if _, err := os.Stat(state); err != nil {
		t.Fatal("state file must exist while locked")
	}
	acl.log = nil
	_ = l.Set(false) // already locked: no change
	if len(acl.log) != 0 {
		t.Fatalf("double lock: %v", acl.log)
	}

	// A new agent (after a crash) finds the state file and undoes the lock.
	acl2 := &fakeACL{}
	l2 := New(acl2, state, dirs)
	if err := l2.Restore(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(acl2.log, ","); got != "cleardeny Desktop,cleardeny Documents,clearallow My Games" {
		t.Fatalf("restore: %s", got)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatal("state file must be gone after unlocking")
	}
	if l2.Locked() {
		t.Fatal("still locked")
	}
}
