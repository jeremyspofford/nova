// Package mesh reads the machine's mesh client and reports it as
// MeshStatus (contracts/schemas/device.schema.json). Nova integrates the mesh
// (#3, Tailscale; Headscale as the coordination server), it never builds one:
// novad only asks the local client what it is doing.
//
// Providers:
//   - tailscale: runs `tailscale status --json` (read-only) and maps it.
//     Works the same whether the coordination server is Tailscale's or a
//     Headscale.
//   - loopback-dev: a development stand-in for tests and single-machine
//     trials. It names itself in every report ("provider": "loopback-dev")
//     and reports 127.0.0.1, so nobody mistakes it for a real mesh.
//   - off: the owner switched the mesh off for this machine.
package mesh

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/netip"
	"os/exec"
	"strings"
	"time"
)

// Status is MeshStatus on the wire.
type Status struct {
	Provider  string   `json:"provider"`
	State     string   `json:"state"`
	Addresses []string `json:"addresses"`
	DNSName   string   `json:"dnsName,omitempty"`
}

var (
	tailnetV4 = netip.MustParsePrefix("100.64.0.0/10")
	tailnetV6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

// IsTailnet reports whether a is in the ranges Tailscale and Headscale hand
// out by default.
func IsTailnet(a netip.Addr) bool { return tailnetV4.Contains(a) || tailnetV6.Contains(a) }

// Provider reads one kind of mesh client.
type Provider interface {
	Status(ctx context.Context) Status
}

// Tailscale reads the local Tailscale client.
type Tailscale struct {
	// Bin is the tailscale CLI, "tailscale" (looked up on PATH) by default.
	Bin string
	// Timeout for one status call. Default 5 s.
	Timeout time.Duration
}

type tsStatus struct {
	BackendState string `json:"BackendState"`
	Self         *struct {
		DNSName      string   `json:"DNSName"`
		TailscaleIPs []string `json:"TailscaleIPs"`
	} `json:"Self"`
}

// Status asks `tailscale status --json` and maps it. It never fails: a
// missing client is "not-installed", an unreadable one "error".
func (t Tailscale) Status(ctx context.Context) Status {
	bin := t.Bin
	if bin == "" {
		bin = "tailscale"
	}
	timeout := t.Timeout
	if timeout == 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	out := Status{Provider: "tailscale", Addresses: []string{}}
	cmd := exec.CommandContext(ctx, bin, "status", "--json")
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	runErr := cmd.Run()
	if runErr != nil && (errors.Is(runErr, exec.ErrNotFound) || errors.Is(runErr, fs.ErrNotExist)) {
		out.State = "not-installed"
		return out
	}
	// `tailscale status` exits non-zero when stopped or logged out, but still prints JSON.
	var st tsStatus
	if err := json.Unmarshal(stdout.Bytes(), &st); err != nil || st.BackendState == "" {
		out.State = "error"
		return out
	}
	out.State = mapBackendState(st.BackendState)
	if out.State == "running" && st.Self != nil {
		for _, ip := range st.Self.TailscaleIPs {
			if a, err := netip.ParseAddr(ip); err == nil && len(out.Addresses) < 8 {
				out.Addresses = append(out.Addresses, a.String())
			}
		}
		out.DNSName = cleanDNSName(st.Self.DNSName)
	}
	return out
}

func mapBackendState(s string) string {
	switch s {
	case "Running":
		return "running"
	case "NeedsLogin", "NeedsMachineAuth":
		return "needs-login"
	case "Stopped":
		return "stopped"
	case "Starting", "NoState":
		return "starting"
	default:
		return "error"
	}
}

// cleanDNSName drops the trailing dot and anything the schema would refuse.
func cleanDNSName(n string) string {
	n = strings.TrimSuffix(n, ".")
	if n == "" || len(n) > 253 {
		return ""
	}
	for _, r := range n {
		if !(r == '.' || r == '-' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return ""
		}
	}
	if strings.HasPrefix(n, "-") || strings.HasPrefix(n, ".") || strings.HasSuffix(n, "-") {
		return ""
	}
	return n
}

// LoopbackDev is the development stand-in: always running, at 127.0.0.1.
type LoopbackDev struct{}

func (LoopbackDev) Status(context.Context) Status {
	return Status{Provider: "loopback-dev", State: "running", Addresses: []string{"127.0.0.1"}}
}

// Off reports the mesh switched off.
type Off struct{}

func (Off) Status(context.Context) Status {
	return Status{Provider: "none", State: "off", Addresses: []string{}}
}

// Health of the mesh as a check status: running is healthy, switched off is
// healthy (the owner chose it), a client that is there but not connected is
// degraded, a missing or unreadable one unhealthy.
func Health(s Status) string {
	switch s.State {
	case "running", "off":
		return "healthy"
	case "needs-login", "stopped", "starting":
		return "degraded"
	default:
		return "unhealthy"
	}
}
