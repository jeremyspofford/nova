// Package hubclient is novad's side of the hub's device routes
// (core/hub/server.ts, contracts/ports/device-registry.port.ts): the
// one-time claim, then signed requests only. Nothing reusable crosses the
// network after the pairing code.
//
// Errors never include a request body (a claim body holds the pairing code)
// or a signature.
package hubclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
)

// Platform is the device's OS and architecture (GOOS / GOARCH).
type Platform struct {
	OS   string `json:"os"`
	Arch string `json:"arch"`
}

type ClaimRequest struct {
	Code      string   `json:"code"`
	PublicKey string   `json:"publicKey"`
	Name      string   `json:"name"`
	Platform  Platform `json:"platform"`
	Nonce     string   `json:"nonce"`
}

type HubIdentity struct {
	PublicKey   string `json:"publicKey"`
	Fingerprint string `json:"fingerprint"`
}

type ClaimResponse struct {
	PairingID    string      `json:"pairingId"`
	Fingerprint  string      `json:"fingerprint"`
	ExpiresAt    string      `json:"expiresAt"`
	Hub          HubIdentity `json:"hub"`
	HubSignature string      `json:"hubSignature"`
}

type PairingStatus struct {
	PairingID string `json:"pairingId"`
	State     string `json:"state"`
	DeviceID  string `json:"deviceId,omitempty"`
}

type Check struct {
	Name   string `json:"name"`
	Status string `json:"status"`
}

type Health struct {
	Status string  `json:"status"`
	Checks []Check `json:"checks"`
}

// Report is DeviceReport on the wire.
type Report struct {
	NovadVersion   string      `json:"novadVersion"`
	Platform       Platform    `json:"platform"`
	Health         Health      `json:"health"`
	Mesh           mesh.Status `json:"mesh"`
	UptimeSeconds  int64       `json:"uptimeSeconds"`
	ListenPort     int         `json:"listenPort,omitempty"`
	ReachablePeers []string    `json:"reachablePeers"`
}

type Peer struct {
	DeviceID    string       `json:"deviceId"`
	Name        string       `json:"name"`
	Presence    string       `json:"presence"`
	Fingerprint string       `json:"fingerprint"`
	Mesh        *mesh.Status `json:"mesh,omitempty"`
	ListenPort  int          `json:"listenPort,omitempty"`
}

type HeartbeatResponse struct {
	HeartbeatMs int    `json:"heartbeatMs"`
	Peers       []Peer `json:"peers"`
}

// HubError is a refusal from the hub: its HTTP status and the error's code and message.
type HubError struct {
	Status  int
	Code    string
	Message string
}

func (e *HubError) Error() string {
	return fmt.Sprintf("hub refused (%d %s): %s", e.Status, e.Code, e.Message)
}

// IsUnauthorized is true for a signed request the hub no longer accepts:
// the device was unpaired (or its key is unknown).
func IsUnauthorized(err error) bool {
	var he *HubError
	return errors.As(err, &he) && he.Status == http.StatusUnauthorized
}

// Client talks to one hub.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	Now     func() time.Time
}

func New(baseURL string) *Client {
	return &Client{BaseURL: strings.TrimRight(baseURL, "/"), HTTP: &http.Client{Timeout: 10 * time.Second}, Now: time.Now}
}

// Claim presents the pairing code and the device's public key. It checks the
// answer came from the hub the owner meant: the hub's key must match the
// pinned fingerprint and must have signed this claim.
func (c *Client) Claim(ctx context.Context, req ClaimRequest, pinnedHubFingerprint string) (*ClaimResponse, error) {
	var out ClaimResponse
	if err := c.do(ctx, http.MethodPost, "/api/device/claim", req, nil, "", &out); err != nil {
		return nil, err
	}
	pinned := identity.NormalizeFingerprint(pinnedHubFingerprint)
	got, err := identity.Fingerprint(out.Hub.PublicKey)
	if err != nil || got != pinned || identity.NormalizeFingerprint(out.Hub.Fingerprint) != pinned {
		return nil, errors.New("the hub that answered is not the one in the pairing command (its fingerprint differs); nothing was saved")
	}
	msg := identity.HubClaimMessage(out.PairingID, req.PublicKey, req.Nonce, out.Fingerprint)
	if !identity.VerifyHub(out.Hub.PublicKey, msg, out.HubSignature) {
		return nil, errors.New("the hub's signature on the claim does not check out; nothing was saved")
	}
	own, _ := identity.Fingerprint(req.PublicKey)
	if out.Fingerprint != own {
		return nil, errors.New("the hub received a different key than this machine sent; nothing was saved")
	}
	return &out, nil
}

// PairingStatus asks, signed with the claimed key, how the pairing stands.
func (c *Client) PairingStatus(ctx context.Context, key identity.Key, pairingID string) (*PairingStatus, error) {
	var out PairingStatus
	err := c.do(ctx, http.MethodGet, "/api/device/pairing", nil, &key, "pairing:"+pairingID, &out)
	return &out, err
}

// Heartbeat sends a report, signed, and gets the peers back.
func (c *Client) Heartbeat(ctx context.Context, key identity.Key, deviceID string, r Report) (*HeartbeatResponse, error) {
	var out HeartbeatResponse
	err := c.do(ctx, http.MethodPost, "/api/device/heartbeat", r, &key, "device:"+deviceID, &out)
	return &out, err
}

// Unpair asks the hub to forget this device.
func (c *Client) Unpair(ctx context.Context, key identity.Key, deviceID string) error {
	return c.do(ctx, http.MethodPost, "/api/device/unpair", nil, &key, "device:"+deviceID, nil)
}

func (c *Client) do(ctx context.Context, method, path string, body any, key *identity.Key, keyID string, out any) error {
	var raw []byte
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			return err
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("bad hub address: %w", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if key != nil {
		req.Header.Set("Authorization", key.AuthorizationHeader(keyID, method, path, raw, c.Now()))
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("hub unreachable at %s: %w", c.BaseURL, unwrapURLError(err))
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("reading the hub's answer: %w", err)
	}
	if res.StatusCode >= 300 {
		var e struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		msg := e.Error.Message
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return &HubError{Status: res.StatusCode, Code: e.Error.Code, Message: msg}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("the hub's answer is not what novad expects: %w", err)
	}
	return nil
}

// unwrapURLError drops net/url's "Post \"http://...\":" prefix, which repeats the address.
func unwrapURLError(err error) error {
	var ue interface{ Unwrap() error }
	if errors.As(err, &ue) {
		if inner := ue.Unwrap(); inner != nil {
			return inner
		}
	}
	return err
}
