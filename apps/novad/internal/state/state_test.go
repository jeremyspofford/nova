package state

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDefaultDirIsNotTheOlderDaemons(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "")
	t.Setenv("HOME", "/home/someone")
	if got := DefaultDir(); got != "/home/someone/.local/state/nova-novad" {
		t.Fatalf("default %s", got)
	}
	t.Setenv("XDG_STATE_HOME", "/x")
	if got := DefaultDir(); got != "/x/nova-novad" {
		t.Fatalf("xdg default %s", got)
	}
}

func TestCheckDirRefusesAnotherDaemonsIdentity(t *testing.T) {
	dir := t.TempDir()
	if err := CheckDir(dir); err != nil {
		t.Fatal(err)
	}
	if err := CheckDir(filepath.Join(dir, "missing")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "identity.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := CheckDir(dir)
	if err == nil || !strings.Contains(err.Error(), "another daemon") {
		t.Fatalf("got %v", err)
	}
}
