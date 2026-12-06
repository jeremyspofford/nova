// Package state keeps novad's pairing on disk: one JSON file in the state
// directory, readable by this user only (directory 0700, file 0600). It holds
// the device's private key seed, so it is never printed or logged.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// FileName is the state file inside the state directory.
const FileName = "novad-state.json"

// State is what novad remembers between runs.
type State struct {
	// KeySeed is the Ed25519 private key seed (base64url). Secret.
	KeySeed string `json:"keySeed"`
	// HubURL is where the hub answers, e.g. "http://hub.tailnet-1234.ts.net:7300".
	HubURL string `json:"hubUrl"`
	// HubPublicKey and HubFingerprint pin the hub novad paired with.
	HubPublicKey   string `json:"hubPublicKey"`
	HubFingerprint string `json:"hubFingerprint"`
	Name           string `json:"name"`
	// PairingID is set from the claim; DeviceID once the owner confirmed.
	PairingID string `json:"pairingId"`
	DeviceID  string `json:"deviceId,omitempty"`
}

// Paired reports whether the owner confirmed this machine.
func (s *State) Paired() bool { return s != nil && s.DeviceID != "" }

// ErrNone means there is no state file: this machine was never paired (or was unpaired).
var ErrNone = errors.New("this machine is not paired")

// Load reads the state, ErrNone when there is none.
func Load(dir string) (*State, error) {
	raw, err := os.ReadFile(filepath.Join(dir, FileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNone
	}
	if err != nil {
		return nil, err
	}
	var s State
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, fmt.Errorf("state file %s is damaged; run novad unpair --forget and pair again", filepath.Join(dir, FileName))
	}
	return &s, nil
}

// Save writes the state atomically, 0600, in a 0700 directory.
func Save(dir string, s *State) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".novad-state-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(raw, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, FileName))
}

// Forget removes the state (the key goes with it).
func Forget(dir string) error {
	err := os.Remove(filepath.Join(dir, FileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Writable checks the directory can still be written (a health check).
func Writable(dir string) bool {
	f, err := os.CreateTemp(dir, ".novad-probe-*")
	if err != nil {
		return false
	}
	name := f.Name()
	f.Close()
	return os.Remove(name) == nil
}

// DefaultDir is $XDG_STATE_HOME/nova-novad, else ~/.local/state/nova-novad.
// It is deliberately not under ~/.local/state/nova/, where an older daemon
// keeps its own identity.json.
func DefaultDir() string {
	if x := os.Getenv("XDG_STATE_HOME"); x != "" {
		return filepath.Join(x, "nova-novad")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", ".nova-novad")
	}
	return filepath.Join(home, ".local", "state", "nova-novad")
}

// ForeignFiles are files that mark a directory as another daemon's state.
var ForeignFiles = []string{"identity.json"}

// CheckDir refuses a state directory that holds another daemon's identity
// (e.g. an older novad's identity.json): novad must never read, overwrite or
// remove another program's key.
func CheckDir(dir string) error {
	for _, f := range ForeignFiles {
		if _, err := os.Stat(filepath.Join(dir, f)); err == nil {
			return fmt.Errorf("the state directory %s holds %s, which belongs to another daemon (an older novad?); choose another --state-dir", dir, f)
		}
	}
	return nil
}
