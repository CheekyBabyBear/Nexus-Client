//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
)

// The agent runs in the signed-in user's session (not as a service) so it can launch Steam Big Picture
// and games on the interactive desktop that Sunshine captures. A scheduled task starts it at logon.
const taskName = "NEXUS Host Agent"

func autostart(action, cfgPath string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	switch action {
	case "install":
		tr := fmt.Sprintf(`"%s" run --config "%s"`, exe, cfgPath)
		out, err := exec.Command("schtasks.exe", "/Create", "/F", "/TN", taskName, "/TR", tr, "/SC", "ONLOGON", "/RL", "HIGHEST", "/DELAY", "0000:15").CombinedOutput()
		if err != nil {
			return fmt.Errorf("schtasks: %v: %s", err, out)
		}
		fmt.Println("Autostart installed: the agent starts when you sign in to Windows.")
	case "remove":
		out, err := exec.Command("schtasks.exe", "/Delete", "/F", "/TN", taskName).CombinedOutput()
		if err != nil {
			return fmt.Errorf("schtasks: %v: %s", err, out)
		}
		fmt.Println("Autostart removed.")
	default:
		return fmt.Errorf("unknown action %q", action)
	}
	return nil
}
