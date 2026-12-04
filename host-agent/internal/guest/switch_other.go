//go:build !windows

package guest

import (
	"log"
	"time"
)

// TaskSwitcher on other systems only logs (development and the simulated agent).
type TaskSwitcher struct{ ResultFile string }

func (TaskSwitcher) Switch(target string, _ time.Duration) error {
	log.Printf("guest: switch to %s (simulated)", target)
	return nil
}
