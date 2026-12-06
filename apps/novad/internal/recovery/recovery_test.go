package recovery

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const goodStatus = `{
  "updatedAt": "2026-12-06T08:31:00Z",
  "engine": "ready",
  "schedule": { "backupAt": "03:00", "proofAt": "03:30", "timeZone": "America/New_York" },
  "nextBackupAt": "2026-12-07T08:00:00Z",
  "nextProofAt": "2026-12-07T08:30:00Z",
  "snapshots": 14,
  "latestSnapshot": { "id": "3f9a1c0e5b7d2a4f", "time": "2026-12-06T08:00:04Z" },
  "lastBackup": { "startedAt": "2026-12-06T08:00:00Z", "finishedAt": "2026-12-06T08:00:09Z", "outcome": "ok", "trigger": "scheduled",
                  "snapshotId": "3f9a1c0e5b7d2a4f", "files": 412, "bytes": 2202010, "changedDuringBackup": 1, "removedSnapshots": 1 },
  "lastProof": { "startedAt": "2026-12-06T08:30:00Z", "finishedAt": "2026-12-06T08:30:05Z", "outcome": "passed", "snapshotId": "3f9a1c0e5b7d2a4f",
                 "checkedFiles": 411, "mismatched": 0, "missing": 0, "skippedChanged": 1 }
}`

func write(t *testing.T, text string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "backup-status.json")
	if err := os.WriteFile(f, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return f
}

func get(t *testing.T, p *Page) (*httptest.ResponseRecorder, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/recovery", nil))
	return rec, rec.Body.String()
}

var now = func() time.Time { return time.Date(2026, 12, 6, 13, 0, 0, 0, time.UTC) }

func TestHealthyBackupsInPlainWords(t *testing.T) {
	rec, body := get(t, &Page{StatusFile: write(t, goodStatus), Hub: func() Hub { return Hub{State: "answering", LastTry: now().Add(-10 * time.Second)} }, Now: now})
	if rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	for _, want := range []string{
		"Answering",
		"Sun 6 Dec, 03:00 (4 hours ago)", // in the schedule's time zone
		"412 files, 2.1 MB",
		"Passed Sun 6 Dec, 03:30 (4 hours ago)",
		"all 411 files came back exactly as they were",
		"14 backups",
		"backup Mon 7 Dec, 03:00, restore-proof Mon 7 Dec, 03:30",
		"npm run hub:restore -- --config &lt;your hub config&gt; --list",
		"Anything you deleted after a backup stays deleted.",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("page lacks %q", want)
		}
	}
	if strings.Contains(body, `class="nova-notice"`) {
		t.Error("a healthy page shows a notice")
	}
	if !strings.Contains(body, "--nova-color-canvas") || !strings.Contains(body, ".nova-status-text") {
		t.Error("the design system's tokens and component styles are not inlined")
	}
	h := rec.Header()
	if !strings.HasPrefix(h.Get("Content-Security-Policy"), "default-src 'none'") || h.Get("Cache-Control") != "no-store" || h.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("headers: %v", h)
	}
	if strings.Contains(body, "<script") || strings.Contains(body, "http://") || strings.Contains(body, "https://") {
		t.Error("the page loads or runs something")
	}
}

func TestHubDownIsSaidFirst(t *testing.T) {
	_, body := get(t, &Page{StatusFile: write(t, goodStatus), Hub: func() Hub { return Hub{State: "not-answering", LastTry: now().Add(-2 * time.Minute)} }, Now: now})
	if !strings.Contains(body, `data-tone="critical"`) || !strings.Contains(body, "The hub is not answering. If it does not come back, the steps below put its data back from the last backup.") {
		t.Error("hub down is not said")
	}
	if !strings.Contains(body, "Not answering") || !strings.Contains(body, "last asked Sun 6 Dec, 07:58 (2 minutes ago)") {
		t.Error("hub row")
	}
}

func TestFailuresAreSaid(t *testing.T) {
	failed := strings.Replace(goodStatus, `"outcome": "passed"`, `"outcome": "failed", "code": "mismatch"`, 1)
	failed = strings.Replace(failed, `"mismatched": 0, "missing": 0`, `"mismatched": 2, "missing": 1`, 1)
	_, body := get(t, &Page{StatusFile: write(t, failed), Now: now})
	for _, want := range []string{"3 files did not come back as they were", "The last restore-proof failed", "Not checked"} {
		if !strings.Contains(body, want) {
			t.Errorf("page lacks %q", want)
		}
	}
	missing := strings.Replace(goodStatus, `"engine": "ready"`, `"engine": "missing"`, 1)
	_, body = get(t, &Page{StatusFile: write(t, missing), Now: now})
	if !strings.Contains(body, "no backup engine is installed, so nothing is being backed up") {
		t.Error("engine missing is not said")
	}
	stale := func() time.Time { return now().Add(48 * time.Hour) }
	_, body = get(t, &Page{StatusFile: write(t, goodStatus), Now: stale})
	if !strings.Contains(body, "The last backup is more than a day old.") {
		t.Error("a stale backup is not said")
	}
}

func TestNoStatusAndBadStatus(t *testing.T) {
	_, body := get(t, &Page{Now: now})
	if !strings.Contains(body, "This machine was not told where the hub") {
		t.Error("not told")
	}
	_, body = get(t, &Page{StatusFile: filepath.Join(t.TempDir(), "none.json"), Now: now})
	if !strings.Contains(body, "There is no backup status here yet") {
		t.Error("no status file")
	}
	// A field the schema does not have (it could carry a path or text) is refused, not shown.
	leaky := strings.Replace(goodStatus, `"engine": "ready",`, `"engine": "ready", "repository": "/mnt/secret-place",`, 1)
	_, body = get(t, &Page{StatusFile: write(t, leaky), Now: now})
	if strings.Contains(body, "secret-place") || !strings.Contains(body, "not in the format this novad knows") {
		t.Error("an unknown field was shown or not refused")
	}
	badCode := strings.Replace(goodStatus, `"trigger": "scheduled"`, `"trigger": "scheduled", "code": "<b>my PIN 1234</b>"`, 1)
	_, body = get(t, &Page{StatusFile: write(t, badCode), Now: now})
	if strings.Contains(body, "1234") {
		t.Error("a code outside the identifier pattern was shown")
	}
}

func TestOnlyGetRecovery(t *testing.T) {
	p := &Page{Now: now}
	for _, r := range []*http.Request{httptest.NewRequest(http.MethodPost, "/recovery", nil), httptest.NewRequest(http.MethodGet, "/recovery/x", nil)} {
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, r)
		if rec.Code != 404 {
			t.Errorf("%s %s: %d", r.Method, r.URL.Path, rec.Code)
		}
	}
}
