package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sunshine"
)

// StreamerClientName is the name the browser streamer gets in Sunshine/Apollo's paired clients list.
const StreamerClientName = "NEXUS"

var pinPattern = regexp.MustCompile(`^[0-9]{4}$`)

// submitPin finishes the streamer's Moonlight pairing for the installer by sending its PIN to the
// local Sunshine/Apollo with the credentials in the agent config, so nobody has to type it in the web UI.
// The pairing request may reach Sunshine a moment after the PIN is shown, so it retries briefly.
func submitPin(cfgPath, pin string, out io.Writer) error {
	if !pinPattern.MatchString(pin) {
		return errors.New("pin: expected a 4-digit PIN")
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return err
	}
	sun, err := sunshine.New(cfg.Sunshine.URL, cfg.Sunshine.Username, cfg.Sunshine.Password)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for {
		err = sun.SubmitPin(ctx, pin, StreamerClientName)
		if err == nil {
			fmt.Fprintln(out, "PIN accepted.")
			return nil
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(2 * time.Second):
		}
	}
}
