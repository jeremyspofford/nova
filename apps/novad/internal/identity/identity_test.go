package identity

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// The same vectors the TS contract suite checks (tests/fixtures/device-identity/vectors.json).
type vectors struct {
	SeedHex     string `json:"seedHex"`
	PublicKey   string `json:"publicKey"`
	Fingerprint string `json:"fingerprint"`
	Request     struct {
		Method, Path, KeyID, Ts, Nonce, Body, BodySha256Hex, Message, Signature string
	} `json:"request"`
	Claim struct {
		PairingID       string `json:"pairingId"`
		DevicePublicKey string `json:"devicePublicKey"`
		Nonce           string `json:"nonce"`
		Fingerprint     string `json:"fingerprint"`
		Message         string `json:"message"`
		Signature       string `json:"signature"`
	} `json:"claim"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "device-identity", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	// Go's json matches field names case-insensitively, so keyId -> KeyID needs a hand.
	var r map[string]map[string]string
	_ = json.Unmarshal(raw, &r)
	v.Request.KeyID = r["request"]["keyId"]
	return v
}

func TestVectors(t *testing.T) {
	v := loadVectors(t)
	seed, _ := hex.DecodeString(v.SeedHex)
	k := Key{Private: ed25519.NewKeyFromSeed(seed)}
	if k.PublicKey() != v.PublicKey {
		t.Fatalf("public key %s, want %s", k.PublicKey(), v.PublicKey)
	}
	if k.Fingerprint() != v.Fingerprint {
		t.Fatalf("fingerprint %s, want %s", k.Fingerprint(), v.Fingerprint)
	}
	q := v.Request
	if got := SignatureMessage(q.Method, q.Path, q.KeyID, q.Ts, q.Nonce, q.BodySha256Hex); got != q.Message {
		t.Fatalf("request message:\n%q\nwant\n%q", got, q.Message)
	}
	h := k.authorizationHeader(q.KeyID, q.Method, q.Path, []byte(q.Body), q.Ts, q.Nonce)
	if !strings.Contains(h, `sig="`+q.Signature+`"`) {
		t.Fatalf("header %s does not carry the vector signature", h)
	}
	c := v.Claim
	if got := HubClaimMessage(c.PairingID, c.DevicePublicKey, c.Nonce, c.Fingerprint); got != c.Message {
		t.Fatalf("claim message %q, want %q", got, c.Message)
	}
	if !VerifyHub(v.PublicKey, c.Message, c.Signature) {
		t.Fatal("vector claim signature does not verify")
	}
	if VerifyHub(v.PublicKey, c.Message+"x", c.Signature) {
		t.Fatal("a changed message verified")
	}
}

func TestHeaderShapeAndSeedRoundTrip(t *testing.T) {
	k, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	back, err := KeyFromSeed(k.Seed())
	if err != nil || back.PublicKey() != k.PublicKey() {
		t.Fatal("seed did not round-trip")
	}
	h := k.AuthorizationHeader("device:dev-abc", "post", "/api/device/heartbeat", []byte("{}"), time.Now())
	re := regexp.MustCompile(`^Nova-Device-Sig-V1 key="device:dev-abc", ts="\d+", nonce="[A-Za-z0-9_-]{22}", sig="[A-Za-z0-9_-]{86}"$`)
	if !re.MatchString(h) {
		t.Fatalf("header %q", h)
	}
	if _, err := KeyFromSeed("short"); err == nil {
		t.Fatal("a bad seed was accepted")
	}
}

func TestNormalizeFingerprint(t *testing.T) {
	want := "21fe-31df-a154-a261-626b-f854-046f-d227"
	for _, in := range []string{want, strings.ToUpper(want), "21FE 31DF A154 A261 626B F854 046F D227"} {
		if got := NormalizeFingerprint(in); got != want {
			t.Fatalf("%q -> %q", in, got)
		}
	}
	if NormalizeFingerprint("21fe") != "" {
		t.Fatal("short fingerprint accepted")
	}
}
