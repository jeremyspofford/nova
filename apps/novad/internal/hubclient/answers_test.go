package hubclient

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/identity"
)

var authRE = regexp.MustCompile(`key="([^"]+)", ts="\d+", nonce="([^"]+)"`)

// stubHub answers every signed request with status and body; signWith (if
// set) signs the answer the way the hub does, over the request's own nonce
// unless nonceOverride is set.
type stubHub struct {
	status        int
	body          string
	signWith      *identity.Key
	nonceOverride string
}

func (s *stubHub) server(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m := authRE.FindStringSubmatch(r.Header.Get("Authorization"))
		if m == nil {
			http.Error(w, "unsigned", 400)
			return
		}
		nonce := m[2]
		if s.nonceOverride != "" {
			nonce = s.nonceOverride
		}
		if s.signWith != nil {
			sum := sha256.Sum256([]byte(s.body))
			w.Header().Set(HubSignatureHeader, s.signWith.Sign(identity.HubAnswerMessage(m[1], nonce, s.status, hex.EncodeToString(sum[:]))))
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(s.status)
		_, _ = w.Write([]byte(s.body))
	}))
}

func refusal(reason string, hubTime time.Time) string {
	return `{"error":{"code":"permission-denied","message":"refused","retryable":false},"refusal":{"reason":"` + reason + `","hubTime":"` + hubTime.UTC().Format(time.RFC3339Nano) + `"}}`
}

func beatErr(t *testing.T, s *stubHub, hubKey identity.Key) error {
	t.Helper()
	srv := s.server(t)
	defer srv.Close()
	dev, _ := identity.NewKey()
	_, err := New(srv.URL, hubKey.PublicKey()).Heartbeat(context.Background(), dev, "dev-0123456789", Report{})
	return err
}

func TestOnlyASignedUnknownDeviceMeansUnpaired(t *testing.T) {
	hubKey, _ := identity.NewKey()
	other, _ := identity.NewKey()
	now := time.Now()
	cases := []struct {
		name       string
		stub       stubHub
		unknown    bool
		wantReason string
		wantSigned bool
	}{
		{"signed unknown-device", stubHub{status: 401, body: refusal("unknown-device", now), signWith: &hubKey}, true, "unknown-device", true},
		{"unsigned unknown-device (forged on the path)", stubHub{status: 401, body: refusal("unknown-device", now)}, false, "unknown-device", false},
		{"unknown-device signed by another key", stubHub{status: 401, body: refusal("unknown-device", now), signWith: &other}, false, "unknown-device", false},
		{"unknown-device signature replayed from another request", stubHub{status: 401, body: refusal("unknown-device", now), signWith: &hubKey, nonceOverride: "CCCCCCCCCCCCCCCCCCCCCC"}, false, "unknown-device", false},
		{"signed clock-skew", stubHub{status: 401, body: refusal("clock-skew", now.Add(-5*time.Minute)), signWith: &hubKey}, false, "clock-skew", true},
		{"signed replay", stubHub{status: 401, body: refusal("replay", now), signWith: &hubKey}, false, "replay", true},
		{"bare 401 with no reason", stubHub{status: 401, body: `{"error":{"code":"permission-denied","message":"no"}}`}, false, "unexplained", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := beatErr(t, &c.stub, hubKey)
			var he *HubError
			if !errors.As(err, &he) {
				t.Fatalf("got %v", err)
			}
			if IsUnknownDevice(err) != c.unknown || he.Reason != c.wantReason || he.Signed != c.wantSigned {
				t.Fatalf("unknown=%v reason=%q signed=%v", IsUnknownDevice(err), he.Reason, he.Signed)
			}
		})
	}
}

func TestClockSkewReportsTheOffset(t *testing.T) {
	hubKey, _ := identity.NewKey()
	err := beatErr(t, &stubHub{status: 401, body: refusal("clock-skew", time.Now().Add(-5*time.Minute)), signWith: &hubKey}, hubKey)
	var he *HubError
	if !errors.As(err, &he) {
		t.Fatal(err)
	}
	off, ok := he.ClockOffset()
	if !ok || off < 4*time.Minute || off > 6*time.Minute {
		t.Fatalf("offset %v %v", off, ok)
	}
	if !strings.Contains(he.Error(), "clock-skew") || !strings.Contains(he.Error(), "ahead of the hub's") {
		t.Fatalf("message %q", he.Error())
	}
}

func TestA2xxAnswerMustBeSignedByThePinnedHub(t *testing.T) {
	hubKey, _ := identity.NewKey()
	other, _ := identity.NewKey()
	body := `{"heartbeatMs":1000,"peers":[{"deviceId":"dev-x","name":"x","presence":"offline","fingerprint":"0000-0000-0000-0000-0000-0000-0000-0000","publicKey":"11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"}]}`
	if err := beatErr(t, &stubHub{status: 200, body: body}, hubKey); !errors.Is(err, ErrUnsignedAnswer) {
		t.Fatalf("unsigned: %v", err)
	}
	if err := beatErr(t, &stubHub{status: 200, body: body, signWith: &other}, hubKey); !errors.Is(err, ErrUnsignedAnswer) {
		t.Fatalf("other key: %v", err)
	}
	if err := beatErr(t, &stubHub{status: 200, body: body, signWith: &hubKey}, hubKey); err != nil {
		t.Fatalf("signed: %v", err)
	}
}
