//go:build windows

package sysinfo

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// ps runs a FIXED PowerShell snippet (never user input) and returns stdout.
func ps(script string) []byte {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, _ := cmd.Output()
	return out
}

func processRunning(name string) bool {
	cmd := exec.Command("tasklist.exe", "/FI", "IMAGENAME eq "+name, "/NH")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, _ := cmd.Output()
	return strings.Contains(strings.ToLower(string(out)), strings.ToLower(name))
}

func Detect(version string, steamPath string) Info {
	info := base(version)
	var gpus []struct{ Name string }
	b := ps(`Get-CimInstance Win32_VideoController | Select-Object Name | ConvertTo-Json -Compress`)
	if len(b) > 0 && b[0] == '{' {
		b = append(append([]byte{'['}, b...), ']')
	}
	_ = json.Unmarshal(b, &gpus)
	for _, g := range gpus {
		v, enc := VendorEncoders(g.Name)
		if strings.Contains(strings.ToLower(g.Name), "basic display") || strings.Contains(strings.ToLower(g.Name), "virtual") {
			continue
		}
		info.GPUs = append(info.GPUs, GPU{Name: g.Name, Vendor: v, Encoders: enc})
	}
	var screens []struct {
		DeviceName string
		Primary    bool
		Bounds     struct{ Width, Height int }
	}
	sb := ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | Select-Object DeviceName,Primary,Bounds | ConvertTo-Json -Compress -Depth 3`)
	if len(sb) > 0 && sb[0] == '{' {
		sb = append(append([]byte{'['}, sb...), ']')
	}
	_ = json.Unmarshal(sb, &screens)
	for _, s := range screens {
		info.Displays = append(info.Displays, Display{Name: s.DeviceName, Width: s.Bounds.Width, Height: s.Bounds.Height, Primary: s.Primary})
	}
	pf := os.Getenv("ProgramFiles")
	_, err := os.Stat(filepath.Join(pf, "Sunshine", "sunshine.exe"))
	if err != nil { // Apollo (a Sunshine fork) installs its sunshine.exe under Apollo
		_, err = os.Stat(filepath.Join(pf, "Apollo", "sunshine.exe"))
	}
	info.Sunshine = Component{Installed: err == nil, Running: processRunning("sunshine.exe")}
	info.Streamer = Component{Installed: true, Running: processRunning("web-server.exe")}
	if steamPath != "" {
		_, err := os.Stat(filepath.Join(steamPath, "steam.exe"))
		info.Steam = Component{Installed: err == nil, Running: processRunning("steam.exe")}
	}
	return info
}
