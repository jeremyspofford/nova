package mesh

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// fakeTailscale writes a script that prints `out` and exits with `code`,
// standing in for the tailscale CLI. The outputs below follow the shape of
// `tailscale status --json` (BackendState, Self.DNSName, Self.TailscaleIPs).
func fakeTailscale(t *testing.T, out string, code int) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "out.json"), []byte(out), 0o600); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "tailscale")
	script := "#!/bin/sh\n[ \"$1 $2\" = \"status --json\" ] || exit 64\ncat " + filepath.Join(dir, "out.json") + "\nexit " + string(rune('0'+code)) + "\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestTailscaleStates(t *testing.T) {
	running := `{"Version":"1.90.0","BackendState":"Running","Self":{"HostName":"dell","DNSName":"dell.tailnet-1234.ts.net.","TailscaleIPs":["100.101.102.103","fd7a:115c:a1e0::1"]},"Peer":{}}`
	cases := []struct {
		name string
		out  string
		code int
		want Status
	}{
		{"running", running, 0, Status{"tailscale", "running", []string{"100.101.102.103", "fd7a:115c:a1e0::1"}, "dell.tailnet-1234.ts.net"}},
		{"needs login", `{"BackendState":"NeedsLogin","Self":{"TailscaleIPs":[]}}`, 1, Status{"tailscale", "needs-login", []string{}, ""}},
		{"machine auth", `{"BackendState":"NeedsMachineAuth"}`, 1, Status{"tailscale", "needs-login", []string{}, ""}},
		{"stopped", `{"BackendState":"Stopped","Self":{"TailscaleIPs":["100.1.2.3"]}}`, 1, Status{"tailscale", "stopped", []string{}, ""}},
		{"starting", `{"BackendState":"Starting"}`, 0, Status{"tailscale", "starting", []string{}, ""}},
		{"daemon down", `failed to connect to local tailscaled`, 1, Status{"tailscale", "error", []string{}, ""}},
		{"garbage ips", `{"BackendState":"Running","Self":{"DNSName":"bad name!","TailscaleIPs":["not-an-ip","100.64.0.1"]}}`, 0, Status{"tailscale", "running", []string{"100.64.0.1"}, ""}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := Tailscale{Bin: fakeTailscale(t, c.out, c.code)}.Status(context.Background())
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("got %+v\nwant %+v", got, c.want)
			}
		})
	}
}

func TestTailscaleNotInstalled(t *testing.T) {
	got := Tailscale{Bin: filepath.Join(t.TempDir(), "no-such-tailscale")}.Status(context.Background())
	if got.State != "not-installed" || Health(got) != "unhealthy" {
		t.Fatalf("got %+v", got)
	}
	got = Tailscale{Bin: "nova-test-no-such-binary-on-path"}.Status(context.Background())
	if got.State != "not-installed" {
		t.Fatalf("PATH lookup: got %+v", got)
	}
}

func TestStandInsNameThemselves(t *testing.T) {
	if s := (LoopbackDev{}).Status(context.Background()); s.Provider != "loopback-dev" || s.State != "running" {
		t.Fatalf("%+v", s)
	}
	if s := (Off{}).Status(context.Background()); s.Provider != "none" || s.State != "off" || Health(s) != "healthy" {
		t.Fatalf("%+v", s)
	}
	if Health(Status{State: "needs-login"}) != "degraded" {
		t.Fatal("needs-login should be degraded")
	}
}
