//go:build windows

package guest

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

// TaskSwitcher runs one of two fixed scheduled tasks that install-guest-account.ps1 registers to
// run as SYSTEM ("\NEXUS\Switch to guest" and "\NEXUS\Switch to owner"). Only administrators can
// start them. Each writes its outcome to ResultFile, which only administrators and SYSTEM can write.
type TaskSwitcher struct{ ResultFile string }

type result struct {
	To    string  `json:"to"`
	OK    bool    `json:"ok"`
	Error string  `json:"error"`
	At    float64 `json:"at"` // unix seconds
}

var taskNames = map[string]string{"guest": `\NEXUS\Switch to guest`, "owner": `\NEXUS\Switch to owner`}

func (t TaskSwitcher) Switch(target string, timeout time.Duration) error {
	name, ok := taskNames[target]
	if !ok {
		return fmt.Errorf("guest: unknown target %q", target)
	}
	started := float64(time.Now().Add(-2*time.Second).UnixMilli()) / 1000
	cmd := exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "schtasks.exe"), "/Run", "/TN", name)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("schtasks /Run %s: %v: %s", name, err, out)
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(300 * time.Millisecond)
		b, err := os.ReadFile(t.ResultFile)
		if err != nil {
			continue
		}
		var r result
		if json.Unmarshal(b, &r) != nil || r.To != target || r.At < started {
			continue
		}
		if !r.OK {
			return fmt.Errorf("%s", r.Error)
		}
		time.Sleep(2 * time.Second) // let the streamer pick up the new screen
		return nil
	}
	return fmt.Errorf("timed out waiting for %s", name)
}
