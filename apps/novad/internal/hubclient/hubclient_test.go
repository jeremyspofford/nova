package hubclient

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
)

// fakeHub answers a claim the way the hub does, with knobs to misbehave.
func fakeHub(t *testing.T, hubKey identity.Key, tamper func(*ClaimResponse)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/device/claim" || r.Header.Get("Content-Type") != "application/json" {
			http.Error(w, "unexpected", 400)
			return
		}
		var req ClaimRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		fp, _ := identity.Fingerprint(req.PublicKey)
		res := ClaimResponse{PairingID: "pair-0123456789", Fingerprint: fp, ExpiresAt: "2026-12-06T12:10:00Z",
			Hub: HubIdentity{PublicKey: hubKey.PublicKey(), Fingerprint: hubKey.Fingerprint()}}
		msg := identity.HubClaimMessage(res.PairingID, req.PublicKey, req.Nonce, fp)
		res.HubSignature = base64.RawURLEncoding.EncodeToString(ed25519.Sign(hubKey.Private, []byte(msg)))
		if tamper != nil {
			tamper(&res)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(res)
	}))
}

func claimReq(t *testing.T) ClaimRequest {
	k, _ := identity.NewKey()
	return ClaimRequest{Code: "K7QM-3XWD", PublicKey: k.PublicKey(), Name: "test", Platform: Platform{"linux", "amd64"}, Nonce: identity.Nonce()}
}

func TestClaimChecksTheHub(t *testing.T) {
	hubKey, _ := identity.NewKey()
	other, _ := identity.NewKey()
	cases := []struct {
		name   string
		pin    string
		tamper func(*ClaimResponse)
		want   string
	}{
		{"good", hubKey.Fingerprint(), nil, ""},
		{"pin given in capitals and spaces", strings.ToUpper(strings.ReplaceAll(hubKey.Fingerprint(), "-", " ")), nil, ""},
		{"another hub", other.Fingerprint(), nil, "not the one in the pairing command"},
		{"key swapped, fingerprint kept", hubKey.Fingerprint(), func(r *ClaimResponse) { r.Hub.PublicKey = other.PublicKey() }, "not the one"},
		{"bad signature", hubKey.Fingerprint(), func(r *ClaimResponse) { r.HubSignature = strings.Repeat("A", 86) }, "signature"},
		{"hub got another key", hubKey.Fingerprint(), func(r *ClaimResponse) { r.Fingerprint = other.Fingerprint() }, "signature"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := fakeHub(t, hubKey, c.tamper)
			defer srv.Close()
			req := claimReq(t)
			_, err := New(srv.URL, "").Claim(context.Background(), req, c.pin)
			if c.want == "" && err != nil {
				t.Fatalf("unexpected: %v", err)
			}
			if c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)) {
				t.Fatalf("got %v, want %q", err, c.want)
			}
			if err != nil && strings.Contains(err.Error(), req.Code) {
				t.Fatal("an error quoted the pairing code")
			}
		})
	}
}

func TestRefusalIsAHubErrorWithoutTheBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"error":{"code":"permission-denied","message":"that pairing code is not valid"}}`))
	}))
	defer srv.Close()
	req := claimReq(t)
	_, err := New(srv.URL, "").Claim(context.Background(), req, strings.Repeat("0", 32))
	var he *HubError
	if err == nil || !errorsAs(err, &he) || he.Status != 403 || he.Code != "permission-denied" {
		t.Fatalf("got %v", err)
	}
	if strings.Contains(err.Error(), req.Code) {
		t.Fatal("the error quoted the code")
	}
	if IsUnknownDevice(err) {
		t.Fatal("403 is not unknown-device")
	}
}

func errorsAs(err error, target **HubError) bool {
	he, ok := err.(*HubError)
	if ok {
		*target = he
	}
	return ok
}
