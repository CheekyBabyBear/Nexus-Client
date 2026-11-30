package main

import (
	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/stream"
)

// newLauncher returns the Steam/desktop launcher (Phase 10). nil means desktop only, nothing to launch.
func newLauncher(cfg *config.Config, a *agent) stream.Launcher { return nil }
