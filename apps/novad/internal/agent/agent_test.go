package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/mesh"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
)

func TestOnlyMeshAddressesAreProbed(t *testing.T) {
	cases := []struct {
		own, peer, addr string
		want            bool
	}{
		{"tailscale", "tailscale", "100.101.102.103", true},
		{"tailscale", "tailscale", "fd7a:115c:a1e0::7", true},
		{"tailscale", "tailscale", "192.168.1.10", false},
		{"tailscale", "tailscale", "127.0.0.1", false},
		{"tailscale", "tailscale", "8.8.8.8", false},
		{"tailscale", "tailscale", "169.254.169.254", false},
		{"tailscale", "tailscale", "not-an-ip", false},
		{"loopback-dev", "loopback-dev", "127.0.0.1", true},
		{"tailscale", "loopback-dev", "127.0.0.1", false},
		{"loopback-dev", "loopback-dev", "10.0.0.1", false},
		{"tailscale", "none", "100.64.0.1", false},
		{"tailscale", "something-else", "100.64.0.1", false},
	}
	for _, c := range cases {
		if got := MeshAddress(c.own, c.peer, c.addr); got != c.want {
			t.Errorf("MeshAddress(%s, %s, %s) = %v", c.own, c.peer, c.addr, got)
		}
	}
}

// peerNovad serves /probe as a real novad does, with key k and device id id.
func peerNovad(t *testing.T, k identity.Key, id string) *httptest.Server {
	t.Helper()
	a := &Agent{State: &state.State{DeviceID: id}, Key: k}
	srv := httptest.NewServer(http.HandlerFunc(a.serveProbe))
	t.Cleanup(srv.Close)
	return srv
}

func TestAPeerIsReachableOnlyWhenItSignsTheChallengeWithItsKey(t *testing.T) {
	k, _ := identity.NewKey()
	other, _ := identity.NewKey()
	srv := peerNovad(t, k, "dev-aaaaaaaaaa")
	host := strings.TrimPrefix(srv.URL, "http://")
	ctx := context.Background()
	if !ProbeOne(ctx, srv.Client(), host, "dev-aaaaaaaaaa", k.PublicKey()) {
		t.Fatal("the right peer was not recognized")
	}
	if ProbeOne(ctx, srv.Client(), host, "dev-aaaaaaaaaa", other.PublicKey()) {
		t.Fatal("a machine without the introduced key counted as the peer")
	}
	if ProbeOne(ctx, srv.Client(), host, "dev-bbbbbbbbbb", k.PublicKey()) {
		t.Fatal("another device id counted")
	}
	// A machine that only repeats an old answer (or claims the id without the key) is not the peer.
	replayer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := "AAAAAAAAAAAAAAAAAAAAAA"
		_ = json.NewEncoder(w).Encode(ProbeAnswer{DeviceID: "dev-aaaaaaaaaa", Challenge: c, Signature: k.Sign(identity.PeerProbeMessage("dev-aaaaaaaaaa", c))})
	}))
	defer replayer.Close()
	if ProbeOne(ctx, replayer.Client(), strings.TrimPrefix(replayer.URL, "http://"), "dev-aaaaaaaaaa", k.PublicKey()) {
		t.Fatal("a replayed answer counted")
	}
}

func TestProbeEndpointSignsOnlyAChallengeShapedValue(t *testing.T) {
	k, _ := identity.NewKey()
	srv := peerNovad(t, k, "dev-aaaaaaaaaa")
	for _, c := range []string{"", "short", "nova-device-sig-v1%0APOST", strings.Repeat("A", 23)} {
		res, err := http.Get(srv.URL + "/probe?challenge=" + c)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("challenge %q: %d", c, res.StatusCode)
		}
	}
}

type noMesh struct{}

func (noMesh) Status(context.Context) mesh.Status { return mesh.Status{} }

// A proxy in front of the hub (tailscale serve) that cannot reach it is not another program in its place.
func TestAProxyThatCannotReachTheHub(t *testing.T) {
	k, _ := identity.NewKey()
	for code, want := range map[int]string{502: "not-answering", 503: "not-answering", 504: "not-answering", 404: "not-the-hub", 200: "not-the-hub"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(code) }))
		a := &Agent{StateDir: t.TempDir(), State: &state.State{DeviceID: "dev-aaaaaaaaaa"}, Key: k, Hub: hubclient.New(srv.URL, k.PublicKey()), Mesh: noMesh{}, Log: func(string, ...any) {}}
		_, _ = a.beat(context.Background())
		srv.Close()
		if got := a.hubView().State; got != want {
			t.Errorf("%d: %s, want %s", code, got, want)
		}
	}
}
