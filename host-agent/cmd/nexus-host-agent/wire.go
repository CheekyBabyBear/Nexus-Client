package main

import (
	"context"
	"errors"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/control"
	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sysinfo"
)

func steamPath(cfg *config.Config) string { return cfg.Steam.Path }

func newAgent(ctx context.Context, cfg *config.Config, simulate bool) (*agent, error) {
	a := &agent{}
	h := &handler{a: a}
	var streamer session.Streamer
	var gw session.Gateway
	if simulate {
		streamer, gw = &session.SimulatedStreamer{}, &session.NopGateway{}
	} else {
		return nil, errors.New("real streaming is wired up in the streaming module")
	}
	info := func() any { return sysinfo.Detect(version, steamPath(cfg)) }
	a.client = control.New(cfg, version, info, h)
	a.mgr = session.NewManager(streamer, gw, a.client.Send)
	_ = ctx
	return a, nil
}
