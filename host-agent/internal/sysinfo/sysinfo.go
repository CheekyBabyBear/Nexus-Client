// Package sysinfo detects the GPU, likely hardware encoders, displays, Sunshine, the browser streamer and Steam.
package sysinfo

import (
	"os"
	"runtime"
	"strings"
)

type GPU struct {
	Name     string   `json:"name"`
	Vendor   string   `json:"vendor"`
	Encoders []string `json:"encoders"`
}

type Display struct {
	Name    string `json:"name"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary"`
}

type Component struct {
	Installed bool   `json:"installed"`
	Running   bool   `json:"running"`
	Version   string `json:"version,omitempty"`
}

type Info struct {
	AgentVersion string    `json:"agentVersion"`
	OS           string    `json:"os"`
	MachineName  string    `json:"machineName"`
	GPUs         []GPU     `json:"gpus"`
	Displays     []Display `json:"displays"`
	Sunshine     Component `json:"sunshine"`
	Streamer     Component `json:"streamer"`
	Steam        Component `json:"steam"`
	GatewayURL   string    `json:"gatewayUrl,omitempty"`
	Game         string    `json:"game,omitempty"`
	// Spectate is true when other players can watch this PC's stream (Apollo view-only pairing done).
	Spectate bool `json:"spectate"`
}

// VendorEncoders maps a GPU name to the hardware encoders Sunshine can usually use with it.
// This is a hint for the owner's dashboard; Sunshine's own log is authoritative.
func VendorEncoders(name string) (vendor string, enc []string) {
	n := strings.ToLower(name)
	switch {
	case strings.Contains(n, "nvidia") || strings.Contains(n, "geforce") || strings.Contains(n, "rtx") || strings.Contains(n, "quadro"):
		enc = []string{"nvenc-h264", "nvenc-hevc"}
		if strings.Contains(n, "rtx 40") || strings.Contains(n, "rtx 50") {
			enc = append(enc, "nvenc-av1")
		}
		return "nvidia", enc
	case strings.Contains(n, "amd") || strings.Contains(n, "radeon"):
		enc = []string{"amf-h264", "amf-hevc"}
		if strings.Contains(n, "rx 7") || strings.Contains(n, "rx 9") {
			enc = append(enc, "amf-av1")
		}
		return "amd", enc
	case strings.Contains(n, "intel"):
		enc = []string{"qsv-h264", "qsv-hevc"}
		if strings.Contains(n, "arc") {
			enc = append(enc, "qsv-av1")
		}
		return "intel", enc
	}
	return "unknown", []string{"software-h264"}
}

func base(version string) Info {
	h, _ := os.Hostname()
	return Info{AgentVersion: version, OS: runtime.GOOS + "/" + runtime.GOARCH, MachineName: h}
}
