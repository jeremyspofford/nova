package recovery

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestWritePages writes the page in each designed state to
// $NOVA_RECOVERY_PAGES_DIR for the screenshot gate (skipped otherwise):
// the same Render the handler serves, with a fixed clock and real-looking data.
func TestWritePages(t *testing.T) {
	dir := os.Getenv("NOVA_RECOVERY_PAGES_DIR")
	if dir == "" {
		t.Skip("NOVA_RECOVERY_PAGES_DIR not set")
	}
	at := time.Date(2026, 12, 6, 13, 4, 0, 0, time.UTC)
	status := func(text string) *Status {
		f := write(t, text)
		s, err := ReadStatus(f)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	failedProof := strings.Replace(goodStatus, `"outcome": "passed"`, `"outcome": "failed", "code": "mismatch"`, 1)
	failedProof = strings.Replace(failedProof, `"mismatched": 0, "missing": 0`, `"mismatched": 2, "missing": 1`, 1)
	restored := strings.Replace(goodStatus, `"lastProof"`, `"lastRestore": { "at": "2026-12-06T12:41:00Z", "outcome": "ok", "snapshotId": "3f9a1c0e5b7d2a4f", "hiddenMemories": 1, "droppedMessages": 0 }, "lastProof"`, 1)
	pages := map[string]PageView{
		"hub-up":       View(status(goodStatus), nil, true, Hub{State: "answering", LastTry: at.Add(-9 * time.Second)}, at),
		"hub-down":     View(status(goodStatus), nil, true, Hub{State: "not-answering", LastTry: at.Add(-40 * time.Second)}, at),
		"proof-failed": View(status(failedProof), nil, true, Hub{State: "answering", LastTry: at.Add(-9 * time.Second)}, at),
		"restored":     View(status(restored), nil, true, Hub{State: "not-tried"}, at),
		"no-status":    View(nil, ErrNoStatus, true, Hub{State: "not-checked"}, at),
	}
	for name, v := range pages {
		var b bytes.Buffer
		if err := Render(&b, v); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name+".html"), b.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}
