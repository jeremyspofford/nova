// Package recovery serves Nova's recovery page (#5a: "recovery page that
// works when Nova is down"; docs/plans/phase1-backup-restore.md). novad on
// the hub machine serves it at GET /recovery on its local status address, so
// it answers while the hub process is down or its data is gone.
//
// It reads the hub's backup status file (contracts/schemas/backup-status.schema.json,
// written by the hub after every backup, restore-proof and restore) and shows:
// whether the hub answers, a restore in progress or interrupted, the last
// backup, the last restore-proof (and whether it is overdue), the snapshots
// not proven yet, the snapshots kept, the next scheduled runs, the folders a
// restore replaced that are still kept, the last restore, and how to start
// or recover a restore. Read-only: a restore is started from the hub machine's shell
// (decision item D5). Ids, times, counts and codes only, the same exposure as
// novad's /health; no new auth (loopback or the tailnet, like the rest of the
// port). Plain semantic HTML with the design system's tokens and component
// styles inlined (copies of packages/design-system/src/styles/*.css, kept
// identical by tests/schemas/recovery-css.test.ts); no script, no external
// request.
package recovery

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata" // the schedule's time zone, on a machine without a zoneinfo database
)

//go:embed tokens.css
var tokensCSS string

//go:embed components.css
var componentsCSS string

// MaxStatusBytes bounds the status file read.
const MaxStatusBytes = 64 << 10

// Status is the backup status file (schemas/backup-status 1.0.0).
type Status struct {
	UpdatedAt      time.Time    `json:"updatedAt"`
	Engine         string       `json:"engine"`
	Schedule       Schedule     `json:"schedule"`
	NextBackupAt   *time.Time   `json:"nextBackupAt,omitempty"`
	NextProofAt    *time.Time   `json:"nextProofAt,omitempty"`
	Snapshots      int          `json:"snapshots"`
	LatestSnapshot *SnapshotRef `json:"latestSnapshot,omitempty"`
	LastBackup     *BackupRun   `json:"lastBackup,omitempty"`
	LastProof      *ProofRun    `json:"lastProof,omitempty"`
	LastRestore    *RestoreRun  `json:"lastRestore,omitempty"`
	// Since review 1 of #26.
	ProvenSnapshot    *ProvenSnapshot    `json:"provenSnapshot,omitempty"`
	UnprovenSnapshots *int               `json:"unprovenSnapshots,omitempty"`
	ProofStaleAt      *time.Time         `json:"proofStaleAt,omitempty"`
	ReplacedFolders   []ReplacedFolder   `json:"replacedFolders,omitempty"`
	RestoreInProgress *RestoreInProgress `json:"restoreInProgress,omitempty"`
}

type ProvenSnapshot struct {
	ID       string    `json:"id"`
	Time     time.Time `json:"time"`
	ProvenAt time.Time `json:"provenAt"`
}

type ReplacedFolder struct {
	Source string    `json:"source"`
	Since  time.Time `json:"since"`
}

type RestoreInProgress struct {
	StartedAt  time.Time `json:"startedAt"`
	SnapshotID string    `json:"snapshotId,omitempty"`
	PID        int       `json:"pid"`
}

type Schedule struct {
	BackupAt string `json:"backupAt"`
	ProofAt  string `json:"proofAt"`
	TimeZone string `json:"timeZone"`
}

type SnapshotRef struct {
	ID   string    `json:"id"`
	Time time.Time `json:"time"`
}

type BackupRun struct {
	StartedAt           time.Time `json:"startedAt"`
	FinishedAt          time.Time `json:"finishedAt"`
	Outcome             string    `json:"outcome"`
	Trigger             string    `json:"trigger"`
	SnapshotID          string    `json:"snapshotId,omitempty"`
	Code                string    `json:"code,omitempty"`
	Files               *int      `json:"files,omitempty"`
	Bytes               *int64    `json:"bytes,omitempty"`
	ChangedDuringBackup *int      `json:"changedDuringBackup,omitempty"`
	RemovedSnapshots    *int      `json:"removedSnapshots,omitempty"`
	Links               *int      `json:"links,omitempty"`
	HardLinks           *int      `json:"hardLinks,omitempty"`
}

type ProofRun struct {
	StartedAt      time.Time `json:"startedAt"`
	FinishedAt     time.Time `json:"finishedAt"`
	Outcome        string    `json:"outcome"`
	SnapshotID     string    `json:"snapshotId,omitempty"`
	Code           string    `json:"code,omitempty"`
	CheckedFiles   *int      `json:"checkedFiles,omitempty"`
	Mismatched     *int      `json:"mismatched,omitempty"`
	Missing        *int      `json:"missing,omitempty"`
	SkippedChanged *int      `json:"skippedChanged,omitempty"`
	SchemaChecked  *int      `json:"schemaChecked,omitempty"`
}

type RestoreRun struct {
	At              time.Time `json:"at"`
	Outcome         string    `json:"outcome"`
	SnapshotID      string    `json:"snapshotId,omitempty"`
	Code            string    `json:"code,omitempty"`
	HiddenMemories  *int      `json:"hiddenMemories,omitempty"`
	DroppedMessages *int      `json:"droppedMessages,omitempty"`
	RemovedDevices  *int      `json:"removedDevices,omitempty"`
	Unverified      *int      `json:"unverified,omitempty"`
	// Snapshots newer than the one restored, whose deletion records were read; of those, the ones
	// that could not be read (restored anyway with --accept-unread-newer).
	NewerSnapshots       *int `json:"newerSnapshots,omitempty"`
	UnreadNewerSnapshots *int `json:"unreadNewerSnapshots,omitempty"`
	// What became of the hub config and the SOUL file the snapshot held: put-back, kept, same.
	HubConfig string `json:"hubConfig,omitempty"`
	SoulFile  string `json:"soulFile,omitempty"`
}

// ErrNoStatus means the status file does not exist.
var ErrNoStatus = errors.New("no backup status file")

var (
	identRe = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	snapRe  = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	clockRe = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
	tzRe    = regexp.MustCompile(`^[A-Za-z0-9_+/-]{1,64}$`)
)

// ReadStatus reads and checks the status file. It refuses unknown fields and
// values outside the schema's enums and patterns, so nothing but ids, times,
// counts and codes is ever shown.
func ReadStatus(file string) (*Status, error) {
	f, err := os.Open(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoStatus
	}
	if err != nil {
		return nil, fmt.Errorf("the backup status file cannot be read")
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, MaxStatusBytes+1))
	if err != nil || len(raw) > MaxStatusBytes {
		return nil, fmt.Errorf("the backup status file cannot be read")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var s Status
	if err := dec.Decode(&s); err != nil {
		return nil, fmt.Errorf("the backup status file is not in the format this novad knows")
	}
	if err := s.check(); err != nil {
		return nil, fmt.Errorf("the backup status file is not in the format this novad knows")
	}
	return &s, nil
}

func oneOf(v string, allowed ...string) bool {
	for _, a := range allowed {
		if v == a {
			return true
		}
	}
	return false
}

func (s *Status) check() error {
	bad := errors.New("invalid")
	if !oneOf(s.Engine, "ready", "missing") || !clockRe.MatchString(s.Schedule.BackupAt) || !clockRe.MatchString(s.Schedule.ProofAt) || !tzRe.MatchString(s.Schedule.TimeZone) || s.Snapshots < 0 {
		return bad
	}
	okSnap := func(id string) bool { return id == "" || snapRe.MatchString(id) }
	okCode := func(c string) bool { return c == "" || identRe.MatchString(c) }
	if s.LatestSnapshot != nil && !snapRe.MatchString(s.LatestSnapshot.ID) {
		return bad
	}
	if b := s.LastBackup; b != nil && (!oneOf(b.Outcome, "ok", "failed") || !oneOf(b.Trigger, "scheduled", "manual", "after-delete") || !okSnap(b.SnapshotID) || !okCode(b.Code)) {
		return bad
	}
	if p := s.LastProof; p != nil && (!oneOf(p.Outcome, "passed", "failed") || !okSnap(p.SnapshotID) || !okCode(p.Code)) {
		return bad
	}
	if r := s.LastRestore; r != nil && (!oneOf(r.Outcome, "ok", "failed") || !okSnap(r.SnapshotID) || !okCode(r.Code) || !oneOf(r.HubConfig, "", "put-back", "kept", "same") || !oneOf(r.SoulFile, "", "put-back", "kept", "same")) {
		return bad
	}
	if p := s.ProvenSnapshot; p != nil && !snapRe.MatchString(p.ID) {
		return bad
	}
	if s.UnprovenSnapshots != nil && *s.UnprovenSnapshots < 0 {
		return bad
	}
	if len(s.ReplacedFolders) > 1000 {
		return bad
	}
	for _, f := range s.ReplacedFolders {
		if !identRe.MatchString(f.Source) {
			return bad
		}
	}
	if r := s.RestoreInProgress; r != nil && (r.PID < 1 || !okSnap(r.SnapshotID)) {
		return bad
	}
	return nil
}

// Hub is what novad knows of the hub right now.
type Hub struct {
	// State: "answering", "not-answering", "refused", "not-tried" (novad has not
	// asked yet) or "not-checked" (novad recovery: not paired, does not ask).
	State   string
	LastTry time.Time
}

// Page serves GET /recovery.
type Page struct {
	// StatusFile is the hub's <backup stateDir>/backup-status.json; "" when this
	// machine was not told where it is.
	StatusFile string
	Hub        func() Hub
	Now        func() time.Time
	// PidAlive tells whether a restore's process still runs (default: a signal-0 probe on this machine).
	PidAlive func(pid int) bool
}

func (p *Page) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/recovery" || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	now := time.Now()
	if p.Now != nil {
		now = p.Now()
	}
	hub := Hub{State: "not-checked"}
	if p.Hub != nil {
		hub = p.Hub()
	}
	var st *Status
	var readErr error
	if p.StatusFile == "" {
		readErr = ErrNoStatus
	} else {
		st, readErr = ReadStatus(p.StatusFile)
	}
	var buf bytes.Buffer
	alive := pidAlive
	if p.PidAlive != nil {
		alive = p.PidAlive
	}
	if err := Render(&buf, ViewWith(st, readErr, p.StatusFile != "", hub, now, alive)); err != nil {
		http.Error(w, "the recovery page could not be drawn", http.StatusInternalServerError)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	_, _ = w.Write(buf.Bytes())
}

// Row is one line of a section: a label, a status dot and plain words.
type Row struct {
	Label  string
	Status string // live, attention, down, off
	Text   string
	Detail string
}

// PageView is everything the template shows.
type PageView struct {
	Notice        string
	NoticeTone    string // "critical" or ""
	Hub           []Row
	Backups       []Row
	UpdatedText   string
	TokensCSS     template.CSS
	ComponentsCSS template.CSS
}

// View turns the status into plain words (a restore's process is looked for on this machine).
func View(st *Status, readErr error, told bool, hub Hub, now time.Time) PageView {
	return ViewWith(st, readErr, told, hub, now, pidAlive)
}

// ViewWith is View with the restore process probe handed in.
func ViewWith(st *Status, readErr error, told bool, hub Hub, now time.Time, alive func(int) bool) PageView {
	v := PageView{TokensCSS: template.CSS(tokensCSS), ComponentsCSS: template.CSS(componentsCSS)}
	loc := time.Local
	if st != nil {
		if l, err := time.LoadLocation(st.Schedule.TimeZone); err == nil {
			loc = l
		}
	}
	at := func(t time.Time) string { return t.In(loc).Format("Mon 2 Jan, 15:04") }
	ago := func(t time.Time) string { return fmt.Sprintf("%s (%s)", at(t), since(now, t)) }

	switch hub.State {
	case "answering":
		v.Hub = []Row{{"Hub", "live", "Answering", "as of " + ago(hub.LastTry)}}
	case "not-answering":
		v.Hub = []Row{{"Hub", "down", "Not answering", "last asked " + ago(hub.LastTry)}}
	case "refused":
		v.Hub = []Row{{"Hub", "attention", "Answering, but refused this machine", "last asked " + ago(hub.LastTry)}}
	case "not-tried":
		v.Hub = []Row{{"Hub", "off", "Not asked yet", "novad asks every few seconds"}}
	default:
		v.Hub = []Row{{"Hub", "off", "Not checked", "this novad is in recovery mode and does not contact the hub"}}
	}

	switch {
	case errors.Is(readErr, ErrNoStatus) && !told:
		v.Notice = "This machine was not told where the hub's backup status is. Start novad with --backup-status <the hub's backup state folder>/backup-status.json."
		v.Backups = []Row{{"Backups", "off", "Unknown here", ""}}
	case errors.Is(readErr, ErrNoStatus):
		v.Notice = "There is no backup status here yet: backups are not set up on this hub, or have never run. Without a backup there is nothing to restore from."
		v.NoticeTone = "critical"
		v.Backups = []Row{{"Backups", "off", "None yet", ""}}
	case readErr != nil:
		v.Notice = "The backup status cannot be shown: " + readErr.Error() + "."
		v.NoticeTone = "critical"
		v.Backups = []Row{{"Backups", "off", "Unknown", ""}}
	default:
		v.Backups, v.Notice, v.NoticeTone = backupRows(st, now, at, ago)
		v.UpdatedText = "Status written by the hub " + ago(st.UpdatedAt) + "."
	}
	if v.Notice == "" && hub.State == "not-answering" {
		v.Notice = "The hub is not answering. If it does not come back, the steps below put its data back from the last backup."
		v.NoticeTone = "critical"
	}
	// A restore that started and has not finished says so first: nothing else matters until it is done or put back.
	if st != nil && st.RestoreInProgress != nil {
		r := st.RestoreInProgress
		if alive(r.PID) {
			v.Hub = append(v.Hub, Row{"Restore", "attention", "In progress", "since " + ago(r.StartedAt)})
			v.Notice, v.NoticeTone = "A restore is running (since "+at(r.StartedAt)+"). The hub starts again once it has finished.", ""
		} else {
			v.Hub = append(v.Hub, Row{"Restore", "down", "Interrupted", "started " + ago(r.StartedAt) + "; its process is gone"})
			v.Notice, v.NoticeTone = "A restore was interrupted (started "+at(r.StartedAt)+"). The hub does not start until what it moved is put back: on the hub machine, run npm run hub:restore -- --config <your hub config> --recover", "critical"
		}
	}
	return v
}

func backupRows(st *Status, now time.Time, at, ago func(time.Time) string) ([]Row, string, string) {
	var rows []Row
	notice, tone := "", ""
	if st.Engine == "missing" {
		notice, tone = "Backups are set up, but no backup engine is installed, so nothing is being backed up.", "critical"
	}
	switch b := st.LastBackup; {
	case b == nil:
		rows = append(rows, Row{"Last backup", "off", "None yet", ""})
	case b.Outcome == "failed":
		rows = append(rows, Row{"Last backup", "down", "Failed " + ago(b.FinishedAt), "reason: " + b.Code})
		if notice == "" {
			notice, tone = "The last backup failed ("+b.Code+"). The backups listed below are older.", "critical"
		}
	default:
		detail := ""
		if b.Files != nil {
			detail = plural(*b.Files, "file", "files")
			if b.Bytes != nil {
				detail += ", " + size(*b.Bytes)
			}
		}
		if b.HardLinks != nil && *b.HardLinks > 0 {
			if detail != "" {
				detail += "; "
			}
			detail += plural(*b.HardLinks, "hard-linked file", "hard-linked files") + ": a restore brings each name back as its own copy"
		}
		status := "live"
		if now.Sub(b.FinishedAt) > 26*time.Hour {
			status = "attention"
			if notice == "" {
				notice, tone = "The last backup is more than a day old.", "critical"
			}
		}
		rows = append(rows, Row{"Last backup", status, ago(b.FinishedAt), detail})
		if b.Links != nil && *b.Links > 0 {
			rows = append(rows, Row{"Links", "attention", plural(*b.Links, "symbolic link", "symbolic links") + " in the backed-up folders", "a restore refuses a backup that holds one: replace each with the file it points at"})
			if notice == "" {
				notice, tone = "The backed-up folders hold "+plural(*b.Links, "symbolic link", "symbolic links")+"; a restore refuses a backup that holds one.", "critical"
			}
		}
	}
	switch p := st.LastProof; {
	case p == nil:
		rows = append(rows, Row{"Restore-proof", "off", "Not run yet", "a test restore of the newest backup, checked file by file"})
	case p.Outcome == "passed" && st.ProofStaleAt != nil && now.After(*st.ProofStaleAt):
		since := "the first backup"
		if st.ProvenSnapshot != nil {
			since = ago(st.ProvenSnapshot.ProvenAt)
		}
		rows = append(rows, Row{"Restore-proof", "attention", "Overdue: no restore-proof has passed since " + since, "it should run every night; two missed nights make it overdue"})
		if notice == "" {
			notice, tone = "The restore-proof is overdue: for two days nothing has shown that the newest backup restores.", "critical"
		}
	case p.Outcome == "passed":
		n := 0
		if p.CheckedFiles != nil {
			n = *p.CheckedFiles
		}
		rows = append(rows, Row{"Restore-proof", "live", "Passed " + ago(p.FinishedAt), "all " + plural(n, "file", "files") + " came back exactly as they were"})
	default:
		bad := 0
		if p.Mismatched != nil {
			bad += *p.Mismatched
		}
		if p.Missing != nil {
			bad += *p.Missing
		}
		detail := "it could not run (" + p.Code + ")"
		switch p.Code {
		case "mismatch":
			detail = plural(bad, "file", "files") + " did not come back as they were"
		case "symbolic-link":
			detail = "the newest backup holds a symbolic link, which a restore refuses: replace each link in the backed-up folders with the file it points at, then back up again"
		case "special-file":
			detail = "the newest backup holds a special file (a pipe, socket or device), which a restore refuses: remove it from the backed-up folders, then back up again"
		}
		rows = append(rows, Row{"Restore-proof", "down", "Failed " + ago(p.FinishedAt), detail})
		if notice == "" {
			notice, tone = "The last restore-proof failed: the newest backup did not restore cleanly. An older one may.", "critical"
		}
	}
	if p := st.LastProof; p == nil && st.ProofStaleAt != nil && now.After(*st.ProofStaleAt) && notice == "" {
		notice, tone = "No restore-proof has passed since the first backup, two days ago or more.", "critical"
	}
	if u := st.UnprovenSnapshots; u != nil && *u > 0 && st.ProvenSnapshot != nil {
		rows = append(rows, Row{"Not proven", "off", plural(*u, "newer backup", "newer backups") + " not proven yet", "the next restore-proof checks the newest"})
	}
	kept := plural(st.Snapshots, "backup", "backups")
	keptDetail := ""
	if st.LatestSnapshot != nil {
		keptDetail = "newest " + at(st.LatestSnapshot.Time)
	}
	rows = append(rows, Row{"Kept", map[bool]string{true: "live", false: "off"}[st.Snapshots > 0], kept, keptDetail})
	next := ""
	if st.NextBackupAt != nil {
		next = "backup " + at(*st.NextBackupAt)
	}
	if st.NextProofAt != nil {
		if next != "" {
			next += ", "
		}
		next += "restore-proof " + at(*st.NextProofAt)
	}
	if next == "" {
		next = "nightly at " + st.Schedule.BackupAt + ", restore-proof at " + st.Schedule.ProofAt
	}
	rows = append(rows, Row{"Next", "off", next, st.Schedule.TimeZone})
	if f := st.ReplacedFolders; len(f) > 0 {
		oldest := f[0].Since
		for _, x := range f {
			if x.Since.Before(oldest) {
				oldest = x.Since
			}
		}
		rows = append(rows, Row{"Replaced", "attention", plural(len(f), "folder", "folders") + " replaced by a restore are kept",
			"oldest since " + ago(oldest) + "; deleting a memory or a message does not reach them. Once you are sure, remove them: npm run hub:restore -- --config <your hub config> --remove-replaced"})
	}
	if r := st.LastRestore; r != nil {
		switch {
		case r.Outcome == "ok":
			parts := []string{}
			status := "live"
			newer, unread := 0, 0
			if r.NewerSnapshots != nil {
				newer = *r.NewerSnapshots
			}
			if r.UnreadNewerSnapshots != nil {
				unread = *r.UnreadNewerSnapshots
			}
			if unread > 0 {
				// Not every newer backup was read: no promise that a deletion stays deleted.
				status = "attention"
				parts = append(parts, fmt.Sprintf("%d of %s could not be read (--accept-unread-newer): anything deleted or unpaired that only %s recorded may have come back; check, and delete or unpair it again", unread, plural(newer, "newer backup", "newer backups"), map[bool]string{true: "it", false: "they"}[unread == 1]))
				if r.HiddenMemories != nil && *r.HiddenMemories > 0 {
					parts = append(parts, plural(*r.HiddenMemories, "memory", "memories")+" deleted since left hidden")
				}
				if r.DroppedMessages != nil && *r.DroppedMessages > 0 {
					parts = append(parts, plural(*r.DroppedMessages, "message", "messages")+" deleted since left out")
				}
				if r.RemovedDevices != nil && *r.RemovedDevices > 0 {
					parts = append(parts, plural(*r.RemovedDevices, "machine", "machines")+" unpaired since left out")
				}
			} else {
				if newer > 0 {
					parts = append(parts, "deletions read from all "+plural(newer, "newer backup", "newer backups"))
				}
				if r.HiddenMemories != nil && *r.HiddenMemories > 0 {
					parts = append(parts, plural(*r.HiddenMemories, "memory deleted since stays", "memories deleted since stay")+" deleted")
				}
				if r.DroppedMessages != nil && *r.DroppedMessages > 0 {
					parts = append(parts, plural(*r.DroppedMessages, "message deleted since was", "messages deleted since were")+" left out")
				}
				if r.RemovedDevices != nil && *r.RemovedDevices > 0 {
					parts = append(parts, plural(*r.RemovedDevices, "machine unpaired since stays", "machines unpaired since stay")+" unpaired")
				}
			}
			for _, f := range []struct{ what, state string }{{"hub config", r.HubConfig}, {"SOUL file", r.SoulFile}} {
				switch f.state {
				case "put-back":
					parts = append(parts, "the "+f.what+" from that backup was put back (yours kept beside it)")
				case "kept":
					parts = append(parts, "the "+f.what+" from that backup was not put back: it is in the backup state folder (restored/) to compare")
				}
			}
			if r.Unverified != nil && *r.Unverified > 0 {
				parts = append(parts, plural(*r.Unverified, "file", "files")+" restored unchecked (--accept-unverified)")
			} else if r.Code == "unverified-manifest" {
				parts = append(parts, "restored unchecked: that backup carried no list of its files (--accept-unverified)")
			}
			rows = append(rows, Row{"Last restore", status, "Done " + ago(r.At), strings.Join(parts, "; ")})
		case r.Code == "interrupted":
			rows = append(rows, Row{"Last restore", "attention", "Interrupted, then put back as it was", ago(r.At)})
		case r.Code == "newer-unread":
			rows = append(rows, Row{"Last restore", "down", "Refused " + ago(r.At), "a newer backup could not be read, so something deleted could come back; nothing was changed. To restore anyway, knowing that: --accept-unread-newer"})
		default:
			rows = append(rows, Row{"Last restore", "down", "Failed " + ago(r.At), "reason: " + r.Code + "; nothing was changed"})
		}
	}
	return rows, notice, tone
}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func size(b int64) string {
	switch {
	case b >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(b)/(1<<30))
	case b >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(b)/(1<<20))
	case b >= 1<<10:
		return fmt.Sprintf("%.0f KB", float64(b)/(1<<10))
	}
	return fmt.Sprintf("%d bytes", b)
}

func since(now, t time.Time) string {
	d := now.Sub(t)
	switch {
	case d < 0:
		return "just now"
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return plural(int(d.Minutes()), "minute", "minutes") + " ago"
	case d < 48*time.Hour:
		return plural(int(d.Hours()), "hour", "hours") + " ago"
	}
	return plural(int(d.Hours()/24), "day", "days") + " ago"
}

var page = template.Must(template.New("recovery").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="refresh" content="60">
<meta name="color-scheme" content="light dark">
<title>Nova recovery</title>
<style>{{.TokensCSS}}</style>
<style>{{.ComponentsCSS}}</style>
<style>
  /* Page layout only; every colour, size and space is a design-system token. */
  body { display: flex; flex-direction: column; }
  .recovery-rows { margin: 0; display: grid; grid-template-columns: minmax(120px, max-content) 1fr; border-top: 1px solid var(--nova-color-border); }
  .recovery-rows dt, .recovery-rows dd { margin: 0; padding: var(--nova-space-3) 0; border-bottom: 1px solid var(--nova-color-border); }
  .recovery-rows dt { color: var(--nova-color-text-muted); padding-right: var(--nova-space-4); }
  .recovery-rows dd .nova-status-text { color: var(--nova-color-text); }
  .recovery-rows dd .nova-status-text[data-status="down"] { color: var(--nova-color-critical); }
  .recovery-detail { display: block; color: var(--nova-color-text-muted); font-size: var(--nova-text-sm-size); line-height: var(--nova-text-sm-line); padding-left: calc(8px + var(--nova-space-1-5)); }
  .recovery-steps { margin: 0; padding-left: var(--nova-space-5); display: flex; flex-direction: column; gap: var(--nova-space-3); }
  .recovery-steps code, .recovery-note code { font-family: var(--nova-font-mono); font-size: var(--nova-text-sm-size); }
  .recovery-steps pre { margin: var(--nova-space-1-5) 0 0; padding: var(--nova-space-2) var(--nova-space-3); background: var(--nova-color-surface); border: 1px solid var(--nova-color-border); border-radius: var(--nova-radius-md); overflow-x: auto; white-space: pre; }
  .recovery-note { margin: var(--nova-space-4) 0 0; color: var(--nova-color-text-muted); }
  .recovery-updated { margin: 0; color: var(--nova-color-text-muted); font-size: var(--nova-text-sm-size); line-height: var(--nova-text-sm-line); }
  @media (max-width: 760px) {
    .recovery-rows { grid-template-columns: 1fr; }
    .recovery-rows dt { padding-bottom: 0; border-bottom: 0; font-size: var(--nova-text-sm-size); }
    .recovery-rows dd { padding-top: var(--nova-space-0-5); }
  }
</style>
</head>
<body>
<header class="nova-header">
  <div class="nova-header-row">
    <div class="nova-header-text">
      <h1 class="nova-header-title">Recovery</h1>
      <div class="nova-header-meta">Backups and restore for Nova. This page works when the hub does not.</div>
    </div>
  </div>
</header>
{{if .Notice}}<div class="nova-notice" role="status"{{if .NoticeTone}} data-tone="{{.NoticeTone}}"{{end}}><span class="nova-notice-text">{{.Notice}}</span></div>{{end}}
<main class="nova-page">
  <div class="nova-page-column" data-width="reading">
    <section class="nova-section" aria-label="Hub">
      <h2 class="nova-section-title"><span>Hub</span></h2>
      <dl class="recovery-rows">{{range .Hub}}
        <dt>{{.Label}}</dt>
        <dd><span class="nova-status-text" data-status="{{.Status}}"><span class="nova-dot" data-status="{{.Status}}" aria-hidden="true"></span>{{.Text}}</span>{{if .Detail}}<span class="recovery-detail">{{.Detail}}</span>{{end}}</dd>{{end}}
      </dl>
    </section>
    <section class="nova-section" aria-label="Backups">
      <h2 class="nova-section-title"><span>Backups</span></h2>
      <dl class="recovery-rows">{{range .Backups}}
        <dt>{{.Label}}</dt>
        <dd><span class="nova-status-text" data-status="{{.Status}}"><span class="nova-dot" data-status="{{.Status}}" aria-hidden="true"></span>{{.Text}}</span>{{if .Detail}}<span class="recovery-detail">{{.Detail}}</span>{{end}}</dd>{{end}}
      </dl>
    </section>
    <section class="nova-section" aria-label="Start a restore">
      <h2 class="nova-section-title"><span>Start a restore</span><span class="nova-section-meta">on the hub machine</span></h2>
      <ol class="recovery-steps">
        <li>Stop the hub, if it is still running.</li>
        <li>See the backups you can go back to:
          <pre><code>npm run hub:restore -- --config &lt;your hub config&gt; --list</code></pre></li>
        <li>Restore the newest one, and type <code>restore</code> when asked:
          <pre><code>npm run hub:restore -- --config &lt;your hub config&gt;</code></pre>
          For an older one, add <code>--snapshot &lt;id&gt;</code>.</li>
        <li>If the backup's hub config or SOUL file differs from yours, type <code>put back</code> to put it in place (yours is kept beside it), or press Enter to keep yours.</li>
        <li>Start the hub again. Your machines reconnect by themselves.</li>
      </ol>
      <p class="recovery-note">Deletions and unpairings made after a backup are carried over: a restore reads the deletion records of every newer backup and stops if one cannot be read (<code>--accept-unread-newer</code> goes on anyway and says what may come back). The data a restore replaces is kept beside it, named <code>&lt;folder&gt;.replaced-&lt;time&gt;</code>; deleting does not reach it, so remove it once you are sure: <code>--remove-replaced</code>.</p>
      <p class="recovery-note">If a restore was interrupted, the hub does not start until it is put back: <code>--recover</code>. Files the hub rewrites as it runs are checked by their format; if a memory or message file differs from the backup's own list, <code>--accept-unverified</code> restores it anyway.</p>
    </section>
    {{if .UpdatedText}}<p class="recovery-updated">{{.UpdatedText}} This page refreshes every minute.</p>{{end}}
  </div>
</main>
</body>
</html>
`))

// Render writes the page.
func Render(w io.Writer, v PageView) error {
	return page.Execute(w, v)
}
