package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/CheekyBabyBear/idk/host-agent/internal/config"
)

// Pair exchanges a one-time code (shown in NEXUS by the host owner) for a device identity.
// The private key is generated here and never leaves this PC; only the public key is sent.
func Pair(ctx context.Context, cfg *config.Config, serverURL, code, version string) error {
	serverURL = strings.TrimRight(serverURL, "/")
	if !strings.HasPrefix(serverURL, "https://") && !strings.HasPrefix(serverURL, "http://localhost") && !strings.HasPrefix(serverURL, "http://127.0.0.1") {
		return fmt.Errorf("the server URL must use https:// (got %q)", serverURL)
	}
	cfg.PrivateKey = "" // new identity for every pairing
	pub, err := cfg.EnsureKey()
	if err != nil {
		return err
	}
	host, _ := os.Hostname()
	body, _ := json.Marshal(map[string]string{
		"code": code, "publicKey": base64.StdEncoding.EncodeToString(pub), "machineName": host, "agentVersion": version,
	})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/api/agent/pair", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 20 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("could not reach NEXUS at %s: %w", serverURL, err)
	}
	defer res.Body.Close()
	var out struct {
		HostID, DeviceID, HostName, StreamTicketPublicKey string
		Error, Message                                    string
	}
	_ = json.NewDecoder(res.Body).Decode(&out)
	if res.StatusCode != 200 {
		if out.Message != "" {
			return fmt.Errorf("pairing failed: %s", out.Message)
		}
		return fmt.Errorf("pairing failed: HTTP %d", res.StatusCode)
	}
	cfg.ServerURL, cfg.HostID, cfg.DeviceID, cfg.HostName, cfg.TicketPublicKey = serverURL, out.HostID, out.DeviceID, out.HostName, out.StreamTicketPublicKey
	return cfg.Save()
}
