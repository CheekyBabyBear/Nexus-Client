//go:build !windows

package sysinfo

// Detect on non-Windows systems only reports basics; the host agent is meant to run on Windows.
func Detect(version string, steamPath string) Info {
	info := base(version)
	info.GPUs = []GPU{}
	info.Displays = []Display{}
	return info
}
