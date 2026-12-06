// Package agent is novad's running loop: heartbeat to the hub with an honest
// report, learn the peers the hub introduces, probe them directly over the
// mesh, and answer a small local status endpoint.
//
// Honesty rules:
//   - The health sent is the worst of checks that actually ran (mesh, state
//     directory); never "healthy" without one.
//   - The local /health says whether the hub was reachable at the last try,
//     not whether it ever was.
//   - A peer counts as reachable only when its own novad answered on its mesh
//     address with its own device id.
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"runtime"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
)

// ErrUnpaired means the hub no longer accepts this device's key.
var ErrUnpaired = errors.New("the hub no longer knows this machine: it was unpaired")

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

	started time.Time
	port    int

	mu           sync.Mutex
	hubReachable bool
	lastHubTry   time.Time
	lastMesh     mesh.Status
	lastHealth   hubclient.Health
	peers        []hubclient.Peer
	reachable    map[string]bool
}

// LocalHealth is what GET /health on novad's local port answers. No secrets,
// no content, no machine names: ids and statuses (anyone who can reach the
// port can read it; by default that is this machine only).
type LocalHealth struct {
	DeviceID     string            `json:"deviceId"`
	NovadVersion string            `json:"novadVersion"`
	Status       string            `json:"status"`
	Checks       []hubclient.Check `json:"checks"`
	Hub          string            `json:"hub"`
	Mesh         mesh.Status       `json:"mesh"`
	Peers        []LocalPeer       `json:"peers"`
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
		srv := &http.Server{Handler: http.HandlerFunc(a.serveHealth), ReadHeaderTimeout: 5 * time.Second}
		go func() { _ = srv.Serve(ln) }()
		defer srv.Close()
		a.Log("local status on http://%s/health", ln.Addr())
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
			a.Log("%v (retrying in %s)", err, wait)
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
	a.mu.Lock()
	a.lastHubTry = time.Now()
	a.hubReachable = err == nil
	a.mu.Unlock()
	if hubclient.IsUnauthorized(err) {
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
	a.probe(ctx, res.Peers)
	return time.Duration(res.HeartbeatMs) * time.Millisecond, nil
}

// probe asks each online peer's novad, on its mesh addresses, who it is.
func (a *Agent) probe(ctx context.Context, peers []hubclient.Peer) {
	client := &http.Client{Timeout: a.ProbeTimeout}
	result := map[string]bool{}
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, p := range peers {
		if p.Presence != "online" || p.Mesh == nil || p.ListenPort == 0 {
			continue
		}
		wg.Add(1)
		go func(p hubclient.Peer) {
			defer wg.Done()
			ok := false
			for _, addr := range p.Mesh.Addresses {
				if probeOne(ctx, client, net.JoinHostPort(addr, strconv.Itoa(p.ListenPort)), p.DeviceID) {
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
				a.Log("peer %s reached directly over the mesh", id)
			} else {
				a.Log("peer %s not reachable directly", id)
			}
		}
	}
	a.reachable = result
	a.mu.Unlock()
}

func probeOne(ctx context.Context, client *http.Client, hostPort, wantID string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+hostPort+"/health", nil)
	if err != nil {
		return false
	}
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var h LocalHealth
	if res.StatusCode != http.StatusOK || json.NewDecoder(http.MaxBytesReader(nil, res.Body, 64<<10)).Decode(&h) != nil {
		return false
	}
	return h.DeviceID == wantID
}

func (a *Agent) serveHealth(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/health" || r.Method != http.MethodGet {
		http.NotFound(w, r)
		return
	}
	a.mu.Lock()
	hub := "not tried yet"
	if !a.lastHubTry.IsZero() {
		hub = "unreachable"
		if a.hubReachable {
			hub = "reachable"
		}
	}
	h := LocalHealth{
		DeviceID:     a.State.DeviceID,
		NovadVersion: a.Version,
		Status:       a.lastHealth.Status,
		Checks:       a.lastHealth.Checks,
		Hub:          hub,
		Mesh:         a.lastMesh,
		Peers:        []LocalPeer{},
	}
	if h.Status == "" {
		h.Status = "unknown"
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
