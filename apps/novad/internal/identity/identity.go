// Package identity holds novad's side of the device identity rules in
// contracts/ports/device-registry.port.ts: Ed25519 keys, fingerprints, the
// signed-request header, and the hub's claim signature. The TS hub implements
// the same rules; both are held to tests/fixtures/device-identity/vectors.json.
package identity

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Scheme is the Authorization scheme of a signed device request.
const Scheme = "Nova-Device-Sig-V1"

var b64 = base64.RawURLEncoding

// Key is a device's Ed25519 key pair. The private half never leaves the machine.
type Key struct {
	Private ed25519.PrivateKey
}

// NewKey makes a fresh key pair.
func NewKey() (Key, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return Key{}, err
	}
	return Key{Private: priv}, nil
}

// KeyFromSeed rebuilds a key from its 32-byte seed (base64url).
func KeyFromSeed(seedB64 string) (Key, error) {
	seed, err := b64.DecodeString(seedB64)
	if err != nil || len(seed) != ed25519.SeedSize {
		return Key{}, errors.New("stored key is not a 32-byte Ed25519 seed")
	}
	return Key{Private: ed25519.NewKeyFromSeed(seed)}, nil
}

// Seed is the private key's seed, base64url (what the state file keeps, 0600).
func (k Key) Seed() string { return b64.EncodeToString(k.Private.Seed()) }

// PublicKey is the raw public key, base64url without padding (43 characters).
func (k Key) PublicKey() string {
	return b64.EncodeToString(k.Private.Public().(ed25519.PublicKey))
}

// Fingerprint of this key's public half.
func (k Key) Fingerprint() string {
	fp, _ := Fingerprint(k.PublicKey())
	return fp
}

// Fingerprint of a raw Ed25519 public key (base64url): the first 16 bytes of
// SHA-256, lower-case hex in eight groups of four.
func Fingerprint(publicKeyB64 string) (string, error) {
	raw, err := b64.DecodeString(publicKeyB64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return "", errors.New("not an Ed25519 public key")
	}
	sum := sha256.Sum256(raw)
	h := hex.EncodeToString(sum[:16])
	groups := make([]string, 0, 8)
	for i := 0; i < len(h); i += 4 {
		groups = append(groups, h[i:i+4])
	}
	return strings.Join(groups, "-"), nil
}

// NormalizeFingerprint accepts "3F2A 91C0 ..." or "3f2a-91c0-..." and gives
// the canonical form, or "" when it is not 32 hex digits.
func NormalizeFingerprint(fp string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(fp) {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') {
			b.WriteRune(r)
		}
	}
	h := b.String()
	if len(h) != 32 {
		return ""
	}
	groups := make([]string, 0, 8)
	for i := 0; i < 32; i += 4 {
		groups = append(groups, h[i:i+4])
	}
	return strings.Join(groups, "-")
}

// SignatureMessage is the exact text a device signs for a request.
func SignatureMessage(method, path, keyID, ts, nonce, bodySHA256Hex string) string {
	return strings.Join([]string{"nova-device-sig-v1", strings.ToUpper(method), path, keyID, ts, nonce, bodySHA256Hex}, "\n")
}

// HubAnswerMessage is the exact text the hub signs for its answer to a
// signed device request (the Nova-Hub-Signature header): the request's key
// id and nonce, the HTTP status, and the hex SHA-256 of the answer's body.
func HubAnswerMessage(keyID, nonce string, status int, bodySHA256Hex string) string {
	return strings.Join([]string{"nova-hub-answer-v1", keyID, nonce, strconv.Itoa(status), bodySHA256Hex}, "\n")
}

// PeerProbeMessage is the exact text a device signs to answer a peer's probe challenge.
func PeerProbeMessage(deviceID, challenge string) string {
	return strings.Join([]string{"nova-peer-probe-v1", deviceID, challenge}, "\n")
}

// HubClaimMessage is the exact text the hub signs in a claim response.
func HubClaimMessage(pairingID, devicePublicKey, nonce, fingerprint string) string {
	return strings.Join([]string{"nova-hub-claim-v1", pairingID, devicePublicKey, nonce, fingerprint}, "\n")
}

// Nonce is 16 random bytes, base64url (22 characters).
func Nonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err) // the system's random source is gone; nothing safe to do
	}
	return b64.EncodeToString(b)
}

// AuthorizationHeader signs a request: keyID is "device:<id>" or "pairing:<id>".
// It returns the header and the nonce in it (the hub's answer is signed over
// that nonce).
func (k Key) AuthorizationHeader(keyID, method, path string, body []byte, now time.Time) (header, nonce string) {
	nonce = Nonce()
	return k.authorizationHeader(keyID, method, path, body, strconv.FormatInt(now.UnixMilli(), 10), nonce), nonce
}

// Sign signs a message with the device key; base64url.
func (k Key) Sign(message string) string {
	return b64.EncodeToString(ed25519.Sign(k.Private, []byte(message)))
}

// IsChallenge reports whether s has the shape of a probe challenge (22 base64url characters).
func IsChallenge(s string) bool {
	if len(s) != 22 {
		return false
	}
	_, err := b64.DecodeString(s)
	return err == nil
}

func (k Key) authorizationHeader(keyID, method, path string, body []byte, ts, nonce string) string {
	sum := sha256.Sum256(body)
	msg := SignatureMessage(method, path, keyID, ts, nonce, hex.EncodeToString(sum[:]))
	sig := b64.EncodeToString(ed25519.Sign(k.Private, []byte(msg)))
	return fmt.Sprintf(`%s key="%s", ts="%s", nonce="%s", sig="%s"`, Scheme, keyID, ts, nonce, sig)
}

// VerifyHub checks a hub's signature over a message with its public key.
func VerifyHub(hubPublicKeyB64, message, signatureB64 string) bool {
	return Verify(hubPublicKeyB64, message, signatureB64)
}

// Verify checks an Ed25519 signature (base64url) over message by a public key (base64url).
func Verify(publicKeyB64, message, signatureB64 string) bool {
	pub, err := b64.DecodeString(publicKeyB64)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return false
	}
	sig, err := b64.DecodeString(signatureB64)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(pub), []byte(message), sig)
}
