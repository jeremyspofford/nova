// Package hubclient is novad's side of the hub's device routes
// (core/hub/server.ts, contracts/ports/device-registry.port.ts): the
// one-time claim, then signed requests only. Nothing reusable crosses the
// network after the pairing code.
//
// Errors never include a request body (a claim body holds the pairing code)
// or a signature.
//
// Hub answers to signed requests are signed with the hub key pinned at
// pairing (Nova-Hub-Signature). A 2xx answer without a good signature is not
// used (ErrUnsignedAnswer). A refusal says why (HubError.Reason); only a
// correctly signed "unknown-device" refusal means the hub no longer knows
// this machine (IsUnknownDevice). Anything else, signed or not, is never a
// reason to forget the key: over plain HTTP anyone on the path can forge a 401.
package hubclient

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	PublicKey   string       `json:"publicKey"`
	Mesh        *mesh.Status `json:"mesh,omitempty"`
	ListenPort  int          `json:"listenPort,omitempty"`
}

type HeartbeatResponse struct {
	HeartbeatMs int    `json:"heartbeatMs"`
	Peers       []Peer `json:"peers"`
}

// HubSignatureHeader carries the hub's signature over its answer.
const HubSignatureHeader = "Nova-Hub-Signature"

// ErrUnsignedAnswer: a 2xx answer to a signed request without a good hub
// signature. It is not used: it may not come from the paired hub.
var ErrUnsignedAnswer = errors.New("the hub's answer is not signed with the key this machine paired with; it was not used")

// HubError is a refusal from the hub: its HTTP status, the error's code and
// message, and for a refused signed request the machine-readable reason.
type HubError struct {
	Status  int
	Code    string
	Message string
	// Reason is DeviceAuthRefusal.reason ("unknown-device", "clock-skew",
	// "predates-restart", "replay", "bad-signature", "malformed", "unsigned"),
	// "unexplained" for a 401 without one, "" for other refusals.
	Reason string
	// HubTime is the hub's clock when it refused (zero if not given).
	HubTime time.Time
	// LocalTime is this machine's clock when the answer arrived.
	LocalTime time.Time
	// Signed: the answer carried a good signature by the pinned hub key.
	Signed bool
}

func (e *HubError) Error() string {
	if e.Reason == "" {
		return fmt.Sprintf("hub refused (%d %s): %s", e.Status, e.Code, e.Message)
	}
	return "the hub refused the request: " + e.Describe()
}

// ClockOffset is this machine's clock minus the hub's (positive: this machine is ahead).
func (e *HubError) ClockOffset() (time.Duration, bool) {
	if e.HubTime.IsZero() || e.LocalTime.IsZero() {
		return 0, false
	}
	return e.LocalTime.Sub(e.HubTime), true
}

// Describe says, in plain words, why the hub refused.
func (e *HubError) Describe() string {
	unsigned := ""
	if !e.Signed {
		unsigned = " (this answer is not signed by the paired hub, so it may not come from it)"
	}
	switch e.Reason {
	case "clock-skew":
		if off, ok := e.ClockOffset(); ok {
			dir := "ahead of"
			if off < 0 {
				dir, off = "behind", -off
			}
			return fmt.Sprintf("clock-skew: this machine's clock is %s %s the hub's; fix the clock (NTP)%s", off.Round(time.Second), dir, unsigned)
		}
		return "clock-skew: this machine's clock is too far from the hub's; fix the clock (NTP)" + unsigned
	case "predates-restart":
		return "predates-restart: the hub restarted and refuses requests stamped before that (this machine's clock may be behind the hub's); it clears as time passes" + unsigned
	case "unknown-device":
		if e.Signed {
			return "unknown-device: the hub, answering with its own key, says it does not know this machine"
		}
		return "unknown-device" + unsigned
	case "replay":
		return "replay: the hub saw this request already" + unsigned
	case "bad-signature":
		return "bad-signature: the hub could not verify this machine's signature" + unsigned
	case "unexplained":
		return fmt.Sprintf("hub-auth-failed: a 401 without a reason (%s)%s", e.Code, unsigned)
	default:
		return e.Reason + unsigned
	}
}

// IsUnknownDevice is true only for a refusal, signed by the pinned hub key,
// saying the hub does not know this key: the device was unpaired or the
// pairing ended. It is the only refusal that justifies forgetting the key.
func IsUnknownDevice(err error) bool {
	var he *HubError
	return errors.As(err, &he) && he.Status == http.StatusUnauthorized && he.Reason == "unknown-device" && he.Signed
}

// Client talks to one hub.
type Client struct {
	BaseURL string
	// HubPublicKey is the hub key pinned at pairing (base64url); answers to
	// signed requests must be signed with it. Claim sets it.
	HubPublicKey string
	HTTP         *http.Client
	// PollHTTP is used for the seat poll, which the hub holds open (up to ~20 s).
	PollHTTP *http.Client
	Now      func() time.Time
}

// noRedirects: a hub answer is never followed elsewhere (a 307 would resend a signed body to another host).
func noRedirects(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func New(baseURL, hubPublicKey string) *Client {
	return &Client{
		BaseURL:      strings.TrimRight(baseURL, "/"),
		HubPublicKey: hubPublicKey,
		HTTP:         &http.Client{Timeout: 10 * time.Second, CheckRedirect: noRedirects},
		PollHTTP:     &http.Client{Timeout: 75 * time.Second, CheckRedirect: noRedirects},
		Now:          time.Now,
	}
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
	c.HubPublicKey = out.Hub.PublicKey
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

// SeatPoll sends what this machine offers and runs, and gets the hub's
// commands back (contracts/schemas/seat-drive.schema.json). The hub holds the
// poll open while it has nothing to send.
func (c *Client) SeatPoll(ctx context.Context, key identity.Key, deviceID string, req any, out any) error {
	return c.doWith(ctx, c.PollHTTP, http.MethodPost, "/api/device/seats/poll", req, &key, "device:"+deviceID, out)
}

// SeatEvents posts turn events and gets back the turns to stop.
func (c *Client) SeatEvents(ctx context.Context, key identity.Key, deviceID string, req any, out any) error {
	return c.do(ctx, http.MethodPost, "/api/device/seats/events", req, &key, "device:"+deviceID, out)
}

func (c *Client) do(ctx context.Context, method, path string, body any, key *identity.Key, keyID string, out any) error {
	return c.doWith(ctx, c.HTTP, method, path, body, key, keyID, out)
}

func (c *Client) doWith(ctx context.Context, client *http.Client, method, path string, body any, key *identity.Key, keyID string, out any) error {
	if client == nil {
		client = c.HTTP
	}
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
	nonce := ""
	if key != nil {
		var header string
		header, nonce = key.AuthorizationHeader(keyID, method, path, raw, c.Now())
		req.Header.Set("Authorization", header)
	}
	res, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("hub unreachable at %s: %w", c.BaseURL, unwrapURLError(err))
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("reading the hub's answer: %w", err)
	}
	signed := false
	if key != nil && c.HubPublicKey != "" {
		sum := sha256.Sum256(data)
		msg := identity.HubAnswerMessage(keyID, nonce, res.StatusCode, hex.EncodeToString(sum[:]))
		signed = identity.VerifyHub(c.HubPublicKey, msg, res.Header.Get(HubSignatureHeader))
	}
	if res.StatusCode >= 300 {
		var e struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
			Refusal struct {
				Reason  string `json:"reason"`
				HubTime string `json:"hubTime"`
			} `json:"refusal"`
		}
		_ = json.Unmarshal(data, &e)
		msg := e.Error.Message
		if len(msg) > 300 {
			msg = msg[:300]
		}
		he := &HubError{Status: res.StatusCode, Code: e.Error.Code, Message: msg, Signed: signed, LocalTime: c.Now()}
		if validReason(e.Refusal.Reason) {
			he.Reason = e.Refusal.Reason
		} else if res.StatusCode == http.StatusUnauthorized {
			he.Reason = "unexplained"
		}
		if t, err := time.Parse(time.RFC3339Nano, e.Refusal.HubTime); err == nil {
			he.HubTime = t
		}
		return he
	}
	if key != nil && !signed {
		return ErrUnsignedAnswer
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("the hub's answer is not what novad expects: %w", err)
	}
	return nil
}

func validReason(r string) bool {
	switch r {
	case "unsigned", "malformed", "unknown-device", "clock-skew", "predates-restart", "replay", "bad-signature":
		return true
	}
	return false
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
