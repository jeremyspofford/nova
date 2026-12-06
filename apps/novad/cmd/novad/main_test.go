package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
	"github.com/jeremyspofford/nova/apps/novad/internal/state"
)

var authRE = regexp.MustCompile(`key="([^"]+)", ts="\d+", nonce="([^"]+)"`)

// answer is how the stub hub answers one signed request.
type answer struct {
	status int
	body   string
	sign   bool
}

// stubHub stands in for the hub: claims are answered the way the hub does
// (signed with its key); every signed request gets next(path, n).
type stubHub struct {
	key   identity.Key
	calls atomic.Int32
	next  func(path string, n int) answer
}

func (h *stubHub) serve(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/device/claim" {
			var req hubclient.ClaimRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			fp, _ := identity.Fingerprint(req.PublicKey)
			res := hubclient.ClaimResponse{PairingID: "pair-0123456789", Fingerprint: fp, ExpiresAt: time.Now().Add(time.Minute).UTC().Format(time.RFC3339),
				Hub: hubclient.HubIdentity{PublicKey: h.key.PublicKey(), Fingerprint: h.key.Fingerprint()}}
			res.HubSignature = h.key.Sign(identity.HubClaimMessage(res.PairingID, req.PublicKey, req.Nonce, fp))
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(res)
			return
		}
		m := authRE.FindStringSubmatch(r.Header.Get("Authorization"))
		if m == nil {
			w.WriteHeader(401)
			return
		}
		a := h.next(r.URL.Path, int(h.calls.Add(1)))
		if a.sign {
			sum := sha256.Sum256([]byte(a.body))
			w.Header().Set(hubclient.HubSignatureHeader, h.key.Sign(identity.HubAnswerMessage(m[1], m[2], a.status, hex.EncodeToString(sum[:]))))
		}
		w.WriteHeader(a.status)
		_, _ = w.Write([]byte(a.body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func refusal(reason string, hubTime time.Time) string {
	return `{"error":{"code":"permission-denied","message":"refused","retryable":false},"refusal":{"reason":"` + reason + `","hubTime":"` + hubTime.UTC().Format(time.RFC3339Nano) + `"}}`
}

const beatOK = `{"heartbeatMs":200,"peers":[]}`

// pairedState writes a paired state for hub, as novad pair would.
func pairedState(t *testing.T, hubURL string, hubKey identity.Key) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "state")
	k, _ := identity.NewKey()
	st := &state.State{KeySeed: k.Seed(), HubURL: hubURL, HubPublicKey: hubKey.PublicKey(), HubFingerprint: hubKey.Fingerprint(), Name: "test", PairingID: "pair-0123456789", DeviceID: "dev-0123456789"}
	if err := state.Save(dir, st); err != nil {
		t.Fatal(err)
	}
	return dir
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// runFor runs `novad run` against the stub for at most d.
func runFor(t *testing.T, dir string, d time.Duration) (int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	var out, errb syncBuf
	code := run(ctx, []string{"run", "--state-dir", dir, "--mesh", "off", "--listen", "off"}, strings.NewReader(""), &out, &errb)
	return code, errb.String()
}

func stateKept(t *testing.T, dir string) bool {
	t.Helper()
	_, err := os.Stat(filepath.Join(dir, state.FileName))
	return err == nil
}

func TestRunKeepsTheKeyOnClockSkewAndSaysSo(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer {
		return answer{401, refusal("clock-skew", time.Now().Add(-3*time.Minute)), true}
	}}
	srv := h.serve(t)
	dir := pairedState(t, srv.URL, hubKey)
	code, log := runFor(t, dir, 1500*time.Millisecond)
	if code != exitOK || !stateKept(t, dir) {
		t.Fatalf("exit %d, state kept %v\n%s", code, stateKept(t, dir), log)
	}
	if !strings.Contains(log, "clock-skew: this machine's clock is 3m0s ahead of the hub's") || !strings.Contains(log, "keeping this machine's key") {
		t.Fatalf("log does not say what happened:\n%s", log)
	}
	if h.calls.Load() < 2 {
		t.Fatal("novad did not retry")
	}
}

func TestRunKeepsTheKeyOnAnUnsignedUnknownDevice(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer { return answer{401, refusal("unknown-device", time.Now()), false} }}
	srv := h.serve(t)
	dir := pairedState(t, srv.URL, hubKey)
	code, log := runFor(t, dir, 1200*time.Millisecond)
	if code != exitOK || !stateKept(t, dir) {
		t.Fatalf("an unsigned 401 unpaired the machine: exit %d\n%s", code, log)
	}
	if !strings.Contains(log, "not signed by the paired hub") {
		t.Fatalf("log:\n%s", log)
	}
}

func TestRunKeepsTheKeyOnABare401(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer {
		return answer{401, `{"error":{"code":"permission-denied","message":"no"}}`, false}
	}}
	srv := h.serve(t)
	dir := pairedState(t, srv.URL, hubKey)
	code, log := runFor(t, dir, 1200*time.Millisecond)
	if code != exitOK || !stateKept(t, dir) || !strings.Contains(log, "hub-auth-failed") {
		t.Fatalf("exit %d\n%s", code, log)
	}
}

func TestRunForgetsOnlyOnASignedUnknownDevice(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(_ string, n int) answer {
		if n == 1 {
			return answer{200, beatOK, true}
		}
		return answer{401, refusal("unknown-device", time.Now()), true}
	}}
	srv := h.serve(t)
	dir := pairedState(t, srv.URL, hubKey)
	code, log := runFor(t, dir, 5*time.Second)
	if code != exitUnpaired || stateKept(t, dir) {
		t.Fatalf("exit %d, state kept %v\n%s", code, stateKept(t, dir), log)
	}
	if !strings.Contains(log, "no longer knows this machine") {
		t.Fatalf("log:\n%s", log)
	}
}

func TestRunRefusesAnotherDaemonsStateDir(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "identity.json"), []byte(`{"old":"daemon"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, cmd := range []string{"run", "status", "unpair", "pair"} {
		var out, errb syncBuf
		args := []string{cmd, "--state-dir", dir}
		if cmd == "pair" {
			args = append(args, "--hub", "http://127.0.0.1:1", "--hub-fingerprint", strings.Repeat("0", 32))
		}
		if code := run(context.Background(), args, strings.NewReader(""), &out, &errb); code == exitOK {
			t.Fatalf("%s started in another daemon's state dir", cmd)
		}
		if !strings.Contains(errb.String(), "another daemon") {
			t.Fatalf("%s: %s", cmd, errb.String())
		}
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "identity.json")); string(b) != `{"old":"daemon"}` {
		t.Fatal("the other daemon's file was touched")
	}
}

// pairWith runs `novad pair` against the stub, typing a code.
func pairWith(t *testing.T, h *stubHub) (string, int, string, string) {
	t.Helper()
	srv := h.serve(t)
	dir := filepath.Join(t.TempDir(), "state")
	var out, errb syncBuf
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	code := run(ctx, []string{"pair", "--hub", srv.URL, "--hub-fingerprint", h.key.Fingerprint(), "--state-dir", dir, "--poll", "20ms", "--wait", "2s"},
		strings.NewReader("K7QM-3XWD\n"), &out, &errb)
	return dir, code, out.String(), errb.String()
}

func TestPairWaitsThroughClockSkewAndSaysWhy(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(_ string, n int) answer {
		if n <= 3 {
			return answer{401, refusal("clock-skew", time.Now().Add(5*time.Minute)), true}
		}
		return answer{200, `{"pairingId":"pair-0123456789","state":"confirmed","deviceId":"dev-0123456789"}`, true}
	}}
	dir, code, out, errs := pairWith(t, h)
	if code != exitOK || !strings.Contains(out, "Paired as dev-0123456789") {
		t.Fatalf("exit %d\n%s\n%s", code, out, errs)
	}
	if strings.Count(errs, "clock-skew") != 1 || !strings.Contains(errs, "5m0s behind the hub's") || !strings.Contains(errs, "the pairing is kept") {
		t.Fatalf("pair did not report the skew once:\n%s", errs)
	}
	if st, err := state.Load(dir); err != nil || st.DeviceID != "dev-0123456789" {
		t.Fatalf("state %v %v", st, err)
	}
}

func TestPairKeepsItsKeyOnAnUnsignedUnknownDevice(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer { return answer{401, refusal("unknown-device", time.Now()), false} }}
	dir, code, _, errs := pairWith(t, h)
	if code != exitFailed || !strings.Contains(errs, "did not arrive in time") {
		t.Fatalf("exit %d\n%s", code, errs)
	}
	if _, err := state.Load(dir); err != nil {
		t.Fatalf("the pending pairing was forgotten on an unsigned answer: %v", err)
	}
}

func TestPairForgetsOnASignedUnknownDevice(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer { return answer{401, refusal("unknown-device", time.Now()), true} }}
	dir, code, _, errs := pairWith(t, h)
	if code != exitFailed || !strings.Contains(errs, "no longer knows this pairing") {
		t.Fatalf("exit %d\n%s", code, errs)
	}
	if _, err := state.Load(dir); err != state.ErrNone {
		t.Fatalf("state not forgotten: %v", err)
	}
}

func TestPairIgnoresAnUnsignedConfirmation(t *testing.T) {
	hubKey, _ := identity.NewKey()
	h := &stubHub{key: hubKey, next: func(string, int) answer {
		return answer{200, `{"pairingId":"pair-0123456789","state":"confirmed","deviceId":"dev-spoofed00"}`, false}
	}}
	dir, code, _, errs := pairWith(t, h)
	if code != exitFailed || !strings.Contains(errs, "not signed") {
		t.Fatalf("exit %d\n%s", code, errs)
	}
	if st, _ := state.Load(dir); st == nil || st.DeviceID != "" {
		t.Fatalf("a spoofed device id was saved: %+v", st)
	}
}
