package stream

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/session"
	"github.com/CheekyBabyBear/idk/host-agent/internal/sunshine"
)

// Launcher prepares what the player sees (Steam Big Picture or the desktop) and closes it afterwards.
type Launcher interface {
	Prepare(ctx context.Context, mode string) error
	Stop(ctx context.Context) error
}

type Real struct {
	Sunshine    *sunshine.Client
	Supervisor  *Supervisor // optional
	StreamerURL string      // health check of the local browser streamer
	Launcher    Launcher    // optional (Steam mode, Phase 10)
}

func (r *Real) Prepare(ctx context.Context, l session.Lease) error {
	if _, err := r.Sunshine.Status(ctx); err != nil {
		return fmt.Errorf("Sunshine is not reachable: %w", err)
	}
	// View-only players get no keyboard or mouse; controller access is separate.
	if _, err := r.Sunshine.ApplyInput(ctx, sunshine.Input{Keyboard: l.Permissions.Input, Mouse: l.Permissions.Input, Controller: l.Permissions.Controller}); err != nil {
		return fmt.Errorf("could not apply input permissions: %w", err)
	}
	if r.Supervisor != nil && r.Supervisor.Exe != "" {
		if err := r.Supervisor.Ensure(); err != nil {
			return fmt.Errorf("could not start the browser streamer: %w", err)
		}
	}
	if err := waitHTTP(ctx, r.StreamerURL); err != nil {
		return fmt.Errorf("the browser streamer is not responding: %w", err)
	}
	if r.Launcher != nil {
		if err := r.Launcher.Prepare(ctx, l.Mode); err != nil {
			return err
		}
	}
	return nil
}

func (r *Real) Stop(ctx context.Context) session.Cleanup {
	c := session.Cleanup{InputRevoked: true} // the gateway has already dropped every browser connection
	if err := r.Sunshine.CloseApp(ctx); err == nil {
		c.AppClosed, c.StreamStopped = true, true
	} else {
		c.Detail = err.Error()
	}
	if r.Launcher != nil {
		if err := r.Launcher.Stop(ctx); err != nil && c.Detail == "" {
			c.Detail = err.Error()
		}
	}
	if r.Supervisor != nil && r.Supervisor.Exe != "" {
		// Hard guarantee: restarting the streamer ends any lingering WebRTC media.
		if r.Supervisor.Restart() {
			c.StreamStopped = true
		}
	}
	return c
}

func waitHTTP(ctx context.Context, url string) error {
	if url == "" {
		return nil
	}
	cl := &http.Client{Timeout: 3 * time.Second}
	var last error
	for i := 0; i < 20; i++ {
		req, _ := http.NewRequestWithContext(ctx, "GET", url, nil)
		res, err := cl.Do(req)
		if err == nil {
			res.Body.Close()
			if res.StatusCode < 500 {
				return nil
			}
			err = fmt.Errorf("HTTP %d", res.StatusCode)
		}
		last = err
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	return last
}
