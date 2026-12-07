package recovery

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"time"
)

// MaxStatusBytes bounds the status file read (the schema allows 1000 replaced
// folders, about 100 KB).
const MaxStatusBytes = 512 << 10

// Status is the backup status file (schemas/backup-status 1.1.0).
// TestStatusKnowsTheWholeSchema fails when the schema has a field this does not.
type Status struct {
	UpdatedAt         time.Time          `json:"updatedAt"`
	Engine            string             `json:"engine"`
	Schedule          Schedule           `json:"schedule"`
	NextBackupAt      *time.Time         `json:"nextBackupAt,omitempty"`
	NextProofAt       *time.Time         `json:"nextProofAt,omitempty"`
	Snapshots         *int               `json:"snapshots"`
	LatestSnapshot    *SnapshotRef       `json:"latestSnapshot,omitempty"`
	Repository        *Repository        `json:"repository,omitempty"`
	LastBackup        *BackupRun         `json:"lastBackup,omitempty"`
	LastProof         *ProofRun          `json:"lastProof,omitempty"`
	LastRestore       *RestoreRun        `json:"lastRestore,omitempty"`
	ProvenSnapshot    *ProvenSnapshot    `json:"provenSnapshot,omitempty"`
	UnprovenSnapshots *int               `json:"unprovenSnapshots,omitempty"`
	ProofStaleAt      *time.Time         `json:"proofStaleAt,omitempty"`
	ReplacedFolders   []ReplacedFolder   `json:"replacedFolders,omitempty"`
	Leftovers         []string           `json:"leftovers,omitempty"`
	RestoreInProgress *RestoreInProgress `json:"restoreInProgress,omitempty"`
	RestoreOnly       bool               `json:"restoreOnly,omitempty"`
	DataRestored      bool               `json:"dataRestored,omitempty"`
	StartedEmpty      *StartedEmpty      `json:"startedEmpty,omitempty"`

	// Newer: the file holds a field this novad does not know (a newer Nova
	// wrote it). The field is never shown, and nothing is shown as fine.
	Newer bool `json:"-"`
}

// StartedEmpty: the hub runs without its data; Newest is the newest backup of
// that. Over: the data is back, but the newest backups were made without it.
type StartedEmpty struct {
	At      time.Time    `json:"at"`
	Earlier *int         `json:"earlier,omitempty"`
	Newest  *SnapshotRef `json:"newest,omitempty"`
	Over    bool         `json:"over,omitempty"`
}

type Repository struct {
	State     string     `json:"state"`
	CheckedAt time.Time  `json:"checkedAt"`
	CreatedAt *time.Time `json:"createdAt,omitempty"`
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
	Files               int       `json:"files,omitempty"`
	Bytes               int64     `json:"bytes,omitempty"`
	ChangedDuringBackup int       `json:"changedDuringBackup,omitempty"`
	RemovedSnapshots    int       `json:"removedSnapshots,omitempty"`
	Links               int       `json:"links,omitempty"`
	HardLinks           int       `json:"hardLinks,omitempty"`
}

type ProofRun struct {
	StartedAt      time.Time `json:"startedAt"`
	FinishedAt     time.Time `json:"finishedAt"`
	Outcome        string    `json:"outcome"`
	SnapshotID     string    `json:"snapshotId,omitempty"`
	Code           string    `json:"code,omitempty"`
	CheckedFiles   int       `json:"checkedFiles,omitempty"`
	Mismatched     int       `json:"mismatched,omitempty"`
	Missing        int       `json:"missing,omitempty"`
	SkippedChanged int       `json:"skippedChanged,omitempty"`
	SchemaChecked  int       `json:"schemaChecked,omitempty"`
}

type RestoreRun struct {
	At                   time.Time `json:"at"`
	Outcome              string    `json:"outcome"`
	SnapshotID           string    `json:"snapshotId,omitempty"`
	Code                 string    `json:"code,omitempty"`
	HiddenMemories       int       `json:"hiddenMemories,omitempty"`
	DroppedMessages      int       `json:"droppedMessages,omitempty"`
	RemovedDevices       int       `json:"removedDevices,omitempty"`
	ReturnedMemories     int       `json:"returnedMemories,omitempty"`
	UnreadableDeletions  int       `json:"unreadableDeletions,omitempty"`
	UnreadFolders        []string  `json:"unreadFolders,omitempty"`
	Unverified           int       `json:"unverified,omitempty"`
	NewerSnapshots       int       `json:"newerSnapshots,omitempty"`
	UnreadNewerSnapshots int       `json:"unreadNewerSnapshots,omitempty"`
	HubConfig            string    `json:"hubConfig,omitempty"`
	SoulFile             string    `json:"soulFile,omitempty"`
}

// Why a status file says nothing. None of them carries a path or anything
// read from the file.
var (
	ErrNoStatus   = errors.New("there is no backup status file")
	ErrUnreadable = errors.New("the backup status file cannot be read")
	ErrTorn       = errors.New("the backup status file is damaged")
	ErrUnknown    = errors.New("the backup status file is not in a form this novad knows")
	ErrSlow       = errors.New("the disk with the backup status file does not answer")
)

var (
	identRe = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	snapRe  = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	clockRe = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
	tzRe    = regexp.MustCompile(`^[A-Za-z0-9_+/-]{1,64}$`)
)

var errTooLarge = errors.New("too large")

// readSmall reads a plain file of at most max bytes. A pipe, a device or a
// folder in its place is refused, not waited for.
func readSmall(file string, max int64) ([]byte, error) {
	f, err := os.OpenFile(file, os.O_RDONLY|openFlags, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		return nil, errors.New("not a plain file")
	}
	raw, err := io.ReadAll(io.LimitReader(f, max+1))
	if err == nil && int64(len(raw)) > max {
		return nil, errTooLarge
	}
	return raw, err
}

// ReadStatus reads and checks the status file. Every value outside the
// schema's enums and patterns refuses it, so nothing but ids, times, counts
// and codes is ever shown. A field this novad does not know is ignored and
// makes it Newer.
func ReadStatus(file string) (*Status, error) {
	raw, err := readSmall(file, MaxStatusBytes)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return nil, ErrNoStatus
	case errors.Is(err, errTooLarge):
		return nil, ErrUnknown
	case err != nil:
		return nil, ErrUnreadable
	case !json.Valid(raw):
		return nil, ErrTorn
	}
	var s Status
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&s) != nil {
		s = Status{}
		if json.Unmarshal(raw, &s) != nil {
			return nil, ErrUnknown
		}
		s.Newer = true
	}
	if !s.ok() {
		return nil, ErrUnknown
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

func anyNegative(ns ...int) bool {
	for _, n := range ns {
		if n < 0 {
			return true
		}
	}
	return false
}

func anyZero(ts ...time.Time) bool {
	for _, t := range ts {
		if t.IsZero() {
			return true
		}
	}
	return false
}

func (s *Status) ok() bool {
	snap := func(id string) bool { return id == "" || snapRe.MatchString(id) }
	ident := func(c string) bool { return len(c) <= 64 && identRe.MatchString(c) }
	code := func(c string) bool { return c == "" || ident(c) }
	if anyZero(s.UpdatedAt) || !oneOf(s.Engine, "ready", "missing") || s.Snapshots == nil || *s.Snapshots < 0 ||
		!clockRe.MatchString(s.Schedule.BackupAt) || !clockRe.MatchString(s.Schedule.ProofAt) || !tzRe.MatchString(s.Schedule.TimeZone) {
		return false
	}
	if l := s.LatestSnapshot; l != nil && (!snapRe.MatchString(l.ID) || anyZero(l.Time)) {
		return false
	}
	if r := s.Repository; r != nil && (!oneOf(r.State, "ready", "missing", "unreachable", "wrong-key", "damaged", "changed", "older") || anyZero(r.CheckedAt)) {
		return false
	}
	if b := s.LastBackup; b != nil && (!oneOf(b.Outcome, "ok", "failed") || !oneOf(b.Trigger, "scheduled", "manual", "after-delete") || !snap(b.SnapshotID) || !code(b.Code) ||
		anyZero(b.StartedAt, b.FinishedAt) || b.Bytes < 0 || anyNegative(b.Files, b.ChangedDuringBackup, b.RemovedSnapshots, b.Links, b.HardLinks)) {
		return false
	}
	if p := s.LastProof; p != nil && (!oneOf(p.Outcome, "passed", "failed") || !snap(p.SnapshotID) || !code(p.Code) ||
		anyZero(p.StartedAt, p.FinishedAt) || anyNegative(p.CheckedFiles, p.Mismatched, p.Missing, p.SkippedChanged, p.SchemaChecked)) {
		return false
	}
	if r := s.LastRestore; r != nil {
		file := func(v string) bool { return oneOf(v, "", "put-back", "kept", "same") }
		if !oneOf(r.Outcome, "ok", "failed") || !snap(r.SnapshotID) || !code(r.Code) || anyZero(r.At) || !file(r.HubConfig) || !file(r.SoulFile) || len(r.UnreadFolders) > 16 ||
			anyNegative(r.HiddenMemories, r.DroppedMessages, r.RemovedDevices, r.ReturnedMemories, r.UnreadableDeletions, r.Unverified, r.NewerSnapshots, r.UnreadNewerSnapshots) {
			return false
		}
		for _, f := range r.UnreadFolders {
			if !ident(f) {
				return false
			}
		}
	}
	if p := s.ProvenSnapshot; p != nil && (!snapRe.MatchString(p.ID) || anyZero(p.Time, p.ProvenAt)) {
		return false
	}
	if s.UnprovenSnapshots != nil && *s.UnprovenSnapshots < 0 || len(s.ReplacedFolders) > 1000 || len(s.Leftovers) > 16 {
		return false
	}
	for _, f := range s.ReplacedFolders {
		if !ident(f.Source) || anyZero(f.Since) {
			return false
		}
	}
	for _, l := range s.Leftovers {
		if !ident(l) {
			return false
		}
	}
	if r := s.RestoreInProgress; r != nil && (r.PID < 1 || !snap(r.SnapshotID) || anyZero(r.StartedAt)) {
		return false
	}
	if e := s.StartedEmpty; e != nil && (anyZero(e.At) || e.Earlier != nil && *e.Earlier < 0 || e.Newest != nil && (!snapRe.MatchString(e.Newest.ID) || anyZero(e.Newest.Time))) {
		return false
	}
	return true
}
