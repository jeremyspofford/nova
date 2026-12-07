// Package agent is novad's running loop: heartbeat to the hub with an honest
// report, learn the peers the hub introduces, probe them directly over the
// mesh, and answer a small local status endpoint.
//
// Honesty rules:
//   - The health sent is the worst of checks that actually ran (mesh, state
//     directory); never "healthy" without one.
//   - The local /health says whether the hub was reachable at the last try,
//     not whether it ever was, and why it refused when it did.
//   - The key is forgotten only when the hub, answering with the key pinned at
//     pairing, says it does not know this machine. A refusal for clock skew,
//     a replay, or any answer not signed by the hub keeps the key: novad
//     reports it (local "hub" check degraded, the clock offset), backs off
//     and retries.
//   - A peer counts as reachable only when its own novad, asked on a mesh
//     address with a fresh challenge, signed the answer with the device key
//     the hub introduced. Only mesh addresses are probed: tailnet ranges for
//     a Tailscale peer, loopback for the loopback-dev stand-in (and only when
//     this machine runs the stand-in too).
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
	"github.com/jeremyspofford/nova/apps/novad/internal/recovery"
	"github.com/jeremyspofford/nova/apps/novad/internal/seats"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
)

// ErrUnpaired means the hub, answering with its pinned key, says it no longer knows this device.
var ErrUnpaired = errors.New("the hub (answering with the key this machine paired with) no longer knows this machine: it was unpaired")

type Agent struct {
	Version  string
	StateDir string
	State    *state.State
	Key      identity.Key
	Hub      *hubclient.Client
	Mesh     mesh.Provider
	// Listen is the local status address (e.g. "127.0.0.1:7310"); "" for none.
	Listen string
	Log    func(format string, args ...any)
	// ProbeTimeout for one direct peer probe. Default 1.5 s.
	ProbeTimeout time.Duration
	// BackupStatus is the hub's backup status file (on the hub machine); the
	// recovery page (GET /recovery) shows it. "": the page says it was not told.
	BackupStatus string
	// Seats drives the seats in this machine's allow-list; nil: no seat driving.
	Seats *seats.Runner
	// pollSeats and postSeatEvents stand in for the hub's seat routes in tests.
	pollSeats      func(ctx context.Context, req seats.PollRequest, res *seats.PollResponse) error
	postSeatEvents func(ctx context.Context, req seats.EventsRequest, res *seats.EventsResponse) error

	started time.Time
	port    int

	mu           sync.Mutex
	hubReachable bool
	lastHubTry   time.Time
	// hubProblem says why the last heartbeat did not land when the hub
	// answered (refusal reason, unsigned answer); "" when it landed.
	hubProblem string
	// hubUnsigned: what answered last did not prove it is the paired hub.
	hubUnsigned   bool
	clockOffsetMs *int64
	lastMesh      mesh.Status
	lastHealth    hubclient.Health
	peers         []hubclient.Peer
	reachable     map[string]bool
}

// LocalHealth is what GET /health on novad's local port answers. No secrets,
// no content, no machine names: ids and statuses (anyone who can reach the
// port can read it; by default that is this machine only).
type LocalHealth struct {
	DeviceID     string            `json:"deviceId"`
	NovadVersion string            `json:"novadVersion"`
	Status       string            `json:"status"`
	Checks       []hubclient.Check `json:"checks"`
	// Hub is "not tried yet", "reachable", "unreachable" or "refused".
	Hub string `json:"hub"`
	// HubProblem says why, when the hub refused or its answer was not signed.
	HubProblem string `json:"hubProblem,omitempty"`
	// ClockOffsetMs is this machine's clock minus the hub's, when the hub told it.
	ClockOffsetMs *int64      `json:"clockOffsetMs,omitempty"`
	Mesh          mesh.Status `json:"mesh"`
	Peers         []LocalPeer `json:"peers"`
}

// ProbeAnswer is what GET /probe?challenge=<c> answers: the device id and its
// device key's signature over identity.PeerProbeMessage(deviceId, c).
type ProbeAnswer struct {
	DeviceID  string `json:"deviceId"`
	Challenge string `json:"challenge"`
	Signature string `json:"signature"`
}

type LocalPeer struct {
	DeviceID  string `json:"deviceId"`
	Presence  string `json:"presence"`
	Reachable bool   `json:"reachable"`
}

// Run serves the local endpoint and heartbeats until ctx ends (nil) or the
// device is unpaired (ErrUnpaired).
func (a *Agent) Run(ctx context.Context) error {
	a.started = time.Now()
	a.reachable = map[string]bool{}
	if a.ProbeTimeout == 0 {
		a.ProbeTimeout = 1500 * time.Millisecond
	}
	if a.Listen != "" {
		ln, err := net.Listen("tcp", a.Listen)
		if err != nil {
			return fmt.Errorf("local status endpoint: %w", err)
		}
		a.port = ln.Addr().(*net.TCPAddr).Port
		mux := http.NewServeMux()
		mux.HandleFunc("/health", a.serveHealth)
		mux.HandleFunc("/probe", a.serveProbe)
		mux.Handle("/recovery", &recovery.Page{StatusFile: a.BackupStatus, Hub: a.hubView, Names: a.meshNames})
		srv := recovery.NewServer(mux)
		go func() { _ = srv.Serve(ln) }()
		defer srv.Close()
		a.Log("local status on http://%s/health", ln.Addr())
	}
	if a.Seats != nil {
		seatCtx, stopSeats := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); a.runSeats(seatCtx) }()
		defer func() { stopSeats(); <-done }()
		a.Log("seats: driving %d seat(s) from this machine's seat list", len(a.Seats.Config.Seats))
	}
	wait := time.Duration(0)
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		next, err := a.beat(ctx)
		switch {
		case err == nil:
			failures = 0
			wait = next
		case errors.Is(err, ErrUnpaired):
			return err
		case ctx.Err() != nil:
			return nil
		default:
			failures++
			wait = backoff(failures)
			var he *hubclient.HubError
			switch {
			case errors.As(err, &he) && he.Reason != "":
				a.Log("%v; keeping this machine's key (retrying in %s)", err, wait)
			case errors.Is(err, hubclient.ErrUnsignedAnswer):
				a.Log("%v; keeping this machine's key (retrying in %s)", err, wait)
			default:
				a.Log("%v (retrying in %s)", err, wait)
			}
		}
	}
}

func backoff(n int) time.Duration {
	d := time.Second << min(n-1, 5)
	return min(d, 30*time.Second)
}

func (a *Agent) beat(ctx context.Context) (time.Duration, error) {
	m := a.Mesh.Status(ctx)
	checks := []hubclient.Check{{Name: "mesh", Status: mesh.Health(m)}}
	if state.Writable(a.StateDir) {
		checks = append(checks, hubclient.Check{Name: "state-dir", Status: "healthy"})
	} else {
		checks = append(checks, hubclient.Check{Name: "state-dir", Status: "unhealthy"})
	}
	h := hubclient.Health{Status: worst(checks), Checks: checks}

	a.mu.Lock()
	reachable := make([]string, 0, len(a.reachable))
	for id, ok := range a.reachable {
		if ok {
			reachable = append(reachable, id)
		}
	}
	a.lastMesh, a.lastHealth = m, h
	a.mu.Unlock()
	sort.Strings(reachable)

	r := hubclient.Report{
		NovadVersion:   a.Version,
		Platform:       hubclient.Platform{OS: runtime.GOOS, Arch: runtime.GOARCH},
		Health:         h,
		Mesh:           m,
		UptimeSeconds:  int64(time.Since(a.started).Seconds()),
		ListenPort:     a.port,
		ReachablePeers: reachable,
	}
	res, err := a.Hub.Heartbeat(ctx, a.Key, a.State.DeviceID, r)
	var he *hubclient.HubError
	answered := err == nil || errors.As(err, &he) || errors.Is(err, hubclient.ErrUnsignedAnswer)
	if he != nil && !he.Signed && he.Status >= 502 && he.Status <= 504 {
		answered = false // a proxy in front of the hub, saying that the hub does not answer it
	}
	a.mu.Lock()
	a.lastHubTry = time.Now()
	a.hubReachable = answered
	a.hubProblem = ""
	a.hubUnsigned = errors.Is(err, hubclient.ErrUnsignedAnswer) || he != nil && !he.Signed
	if err != nil && answered {
		a.hubProblem = err.Error()
	}
	if he != nil {
		if off, ok := he.ClockOffset(); ok {
			ms := off.Milliseconds()
			a.clockOffsetMs = &ms
		}
	}
	a.mu.Unlock()
	if hubclient.IsUnknownDevice(err) {
		return 0, ErrUnpaired
	}
	if err != nil {
		return 0, err
	}
	a.mu.Lock()
	before := len(a.peers)
	a.peers = res.Peers
	a.mu.Unlock()
	if before != len(res.Peers) {
		a.Log("hub introduced %d peer(s)", len(res.Peers))
	}
	a.probe(ctx, m, res.Peers)
	return time.Duration(res.HeartbeatMs) * time.Millisecond, nil
}

// MeshAddress reports whether addr may be probed for a peer whose mesh is
// peerProvider, from a machine whose own mesh is ownProvider: a Tailscale
// peer's tailnet addresses (100.64.0.0/10, fd7a:115c:a1e0::/48, the ranges
// Tailscale and Headscale hand out by default); the loopback-dev stand-in's
// loopback address only when this machine runs the stand-in too. Nothing
// else: the hub's word is never enough to make novad probe the LAN or the
// internet.
func MeshAddress(ownProvider, peerProvider, addr string) bool {
	a, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	a = a.Unmap()
	switch peerProvider {
	case "tailscale":
		return mesh.IsTailnet(a)
	case "loopback-dev":
		return ownProvider == "loopback-dev" && a.IsLoopback()
	}
	return false
}

// probe asks each online peer's novad, on its mesh addresses, to sign a
// fresh challenge with its device key.
func (a *Agent) probe(ctx context.Context, own mesh.Status, peers []hubclient.Peer) {
	client := &http.Client{Timeout: a.ProbeTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	result := map[string]bool{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, p := range peers {
		if p.Presence != "online" || p.Mesh == nil || p.Mesh.State != "running" || p.ListenPort == 0 {
			continue
		}
		if fp, err := identity.Fingerprint(p.PublicKey); err != nil || fp != p.Fingerprint {
			continue
		}
		wg.Add(1)
		go func(p hubclient.Peer) {
			defer wg.Done()
			ok := false
			for _, addr := range p.Mesh.Addresses {
				if !MeshAddress(own.Provider, p.Mesh.Provider, addr) {
					continue
				}
				if ProbeOne(ctx, client, net.JoinHostPort(addr, strconv.Itoa(p.ListenPort)), p.DeviceID, p.PublicKey) {
					ok = true
					break
				}
			}
			mu.Lock()
			result[p.DeviceID] = ok
			mu.Unlock()
		}(p)
	}
	wg.Wait()
	a.mu.Lock()
	for id, ok := range result {
		if ok != a.reachable[id] {
			if ok {
				a.Log("peer %s reached directly over the mesh (it signed the challenge with its device key)", id)
			} else {
				a.Log("peer %s not reachable directly", id)
			}
		}
	}
	a.reachable = result
	a.mu.Unlock()
}

// ProbeOne asks hostPort's novad to sign a fresh challenge; true only when
// the answer names wantID and is signed with publicKey.
func ProbeOne(ctx context.Context, client *http.Client, hostPort, wantID, publicKey string) bool {
	challenge := identity.Nonce()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+hostPort+"/probe?challenge="+url.QueryEscape(challenge), nil)
	if err != nil {
		return false
	}
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var ans ProbeAnswer
	if res.StatusCode != http.StatusOK || json.NewDecoder(http.MaxBytesReader(nil, res.Body, 64<<10)).Decode(&ans) != nil {
		return false
	}
	return ans.DeviceID == wantID && ans.Challenge == challenge &&
		identity.Verify(publicKey, identity.PeerProbeMessage(wantID, challenge), ans.Signature)
}

// serveProbe signs a peer's challenge with this device's key. The challenge
// must be 22 base64url characters, so what is signed is always exactly a
// probe message and nothing else.
func (a *Agent) serveProbe(w http.ResponseWriter, r *http.Request) {
	c := r.URL.Query().Get("challenge")
	if r.Method != http.MethodGet || !identity.IsChallenge(c) {
		http.Error(w, "expected GET /probe?challenge=<22 base64url characters>", http.StatusBadRequest)
		return
	}
	id := a.State.DeviceID
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(ProbeAnswer{DeviceID: id, Challenge: c, Signature: a.Key.Sign(identity.PeerProbeMessage(id, c))})
}

// hubView is what the recovery page says about the hub: what the last heartbeat found.
func (a *Agent) hubView() recovery.Hub {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case a.lastHubTry.IsZero():
		return recovery.Hub{State: "not-tried"}
	case !a.hubReachable:
		return recovery.Hub{State: "not-answering", LastTry: a.lastHubTry}
	case a.hubUnsigned:
		return recovery.Hub{State: "not-the-hub", LastTry: a.lastHubTry}
	case a.hubProblem != "":
		return recovery.Hub{State: "refused", LastTry: a.lastHubTry}
	}
	return recovery.Hub{State: "answering", LastTry: a.lastHubTry}
}

// meshNames are the names this machine goes by on the mesh.
func (a *Agent) meshNames() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	name := a.lastMesh.DNSName
	short, _, _ := strings.Cut(name, ".")
	return []string{name, short}
}

func (a *Agent) serveHealth(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/health" || r.Method != http.MethodGet {
		http.NotFound(w, r)
		return
	}
	a.mu.Lock()
	hub, hubCheck := "not tried yet", "unknown"
	if !a.lastHubTry.IsZero() {
		switch {
		case !a.hubReachable:
			hub, hubCheck = "unreachable", "unhealthy"
		case a.hubProblem != "":
			hub, hubCheck = "refused", "degraded"
		default:
			hub, hubCheck = "reachable", "healthy"
		}
	}
	// The hub check is local: the hub cannot be told it refused us.
	checks := append(append([]hubclient.Check{}, a.lastHealth.Checks...), hubclient.Check{Name: "hub", Status: hubCheck})
	h := LocalHealth{
		DeviceID:      a.State.DeviceID,
		NovadVersion:  a.Version,
		Status:        worst(checks),
		Checks:        checks,
		Hub:           hub,
		HubProblem:    a.hubProblem,
		ClockOffsetMs: a.clockOffsetMs,
		Mesh:          a.lastMesh,
		Peers:         []LocalPeer{},
	}
	for _, p := range a.peers {
		h.Peers = append(h.Peers, LocalPeer{DeviceID: p.DeviceID, Presence: p.Presence, Reachable: a.reachable[p.DeviceID]})
	}
	a.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(h)
}

func worst(checks []hubclient.Check) string {
	rank := map[string]int{"healthy": 0, "unknown": 1, "degraded": 2, "unhealthy": 3}
	if len(checks) == 0 {
		return "unknown"
	}
	w := "healthy"
	for _, c := range checks {
		if rank[c.Status] > rank[w] {
			w = c.Status
		}
	}
	return w
}
