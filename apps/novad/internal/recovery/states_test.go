package recovery

import (
	"bytes"
	"encoding/json"
	"errors"
	"html"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Every state the page has: what novad knows, and what the page must and must
// not say. The screenshots (docs/plans/screenshots/recovery-page/) are of
// the same states (TestWritePages).

var testNow = time.Date(2026, 12, 6, 13, 4, 0, 0, time.UTC)

const day = 24 * time.Hour

func ts(ago time.Duration) string { return testNow.Add(-ago).Format(time.RFC3339) }

type obj = map[string]any

// healthy is a hub that backed up and proved it this morning and saved its status a few minutes ago.
func healthy() obj {
	return obj{
		"updatedAt": ts(6 * time.Minute), "engine": "ready", "snapshots": 14, "unprovenSnapshots": 0,
		"schedule":       obj{"backupAt": "03:00", "proofAt": "03:30", "timeZone": "America/New_York"},
		"nextBackupAt":   "2026-12-07T08:00:00Z",
		"nextProofAt":    "2026-12-07T08:30:00Z",
		"latestSnapshot": obj{"id": "3f9a1c0e5b7d2a4f", "time": "2026-12-06T08:00:04Z"},
		"repository":     obj{"state": "ready", "checkedAt": ts(6 * time.Minute)},
		"lastBackup": obj{"startedAt": "2026-12-06T08:00:00Z", "finishedAt": "2026-12-06T08:00:09Z", "outcome": "ok", "trigger": "scheduled",
			"snapshotId": "3f9a1c0e5b7d2a4f", "files": 412, "bytes": 2202010, "changedDuringBackup": 1, "removedSnapshots": 1},
		"lastProof":      obj{"startedAt": "2026-12-06T08:30:00Z", "finishedAt": "2026-12-06T08:30:05Z", "outcome": "passed", "snapshotId": "3f9a1c0e5b7d2a4f", "checkedFiles": 411, "mismatched": 0, "missing": 0},
		"provenSnapshot": obj{"id": "3f9a1c0e5b7d2a4f", "time": "2026-12-06T08:00:04Z", "provenAt": "2026-12-06T08:30:05Z"},
		"proofStaleAt":   "2026-12-08T08:30:05Z",
	}
}

func with(change func(o obj)) obj {
	o := healthy()
	change(o)
	return o
}

func restored(r obj) obj {
	r["at"] = ts(23 * time.Minute)
	if r["snapshotId"] == nil {
		r["snapshotId"] = "3f9a1c0e5b7d2a4f"
	}
	return with(func(o obj) { o["lastRestore"] = r })
}

func repo(state string) obj {
	return with(func(o obj) { o["repository"] = obj{"state": state, "checkedAt": ts(time.Minute)} })
}

var (
	up         = Hub{State: "answering", LastTry: testNow.Add(-9 * time.Second)}
	down       = Hub{State: "not-answering", LastTry: testNow.Add(-20 * time.Second)}
	notChecked = Hub{State: "not-checked"}

	hubRuns    = Folder{Lock: "hub", Alive: "yes", PID: 4242, Since: testNow.Add(-6 * day)}
	nothing    = Folder{Lock: "free"}
	hubDied    = Folder{Lock: "hub", Alive: "dead", Since: testNow.Add(-6 * day)}
	elsewhere  = Folder{Lock: "hub", Alive: "unknown", Since: testNow.Add(-6 * day)}
	unreadable = Folder{Lock: "unreadable"}
)

type state struct {
	name   string
	status obj
	raw    string // instead of status
	err    error  // instead of either
	told   string // "no": novad was not told where the file is
	hub    Hub
	folder Folder
	later  time.Duration // the page is read this much later
	shot   bool

	says  []string
	never []string
}

const calm = "NO NOTICE" // in says: the page shows no notice at all

func states() []state {
	startIt := "start it the way you usually do"
	restoreOnly := func(change func(o obj)) obj {
		o := obj{"updatedAt": ts(time.Minute), "engine": "ready", "snapshots": 0, "restoreOnly": true, "schedule": healthy()["schedule"]}
		change(o)
		return o
	}
	lost := func(change func(o obj)) obj {
		return with(func(o obj) {
			o["startedEmpty"] = obj{"at": ts(3 * time.Hour), "earlier": 12, "newest": obj{"id": "77aa10", "time": ts(10 * time.Hour)}}
			change(o)
		})
	}
	other := Hub{State: "not-the-hub", LastTry: testNow}
	dataBack := func(o obj) {
		o["startedEmpty"] = obj{"at": ts(3 * time.Hour), "earlier": 12, "newest": obj{"id": "77aa10", "time": ts(10 * time.Hour)}, "over": true}
	}
	same := func(o obj) {}
	noneYet := func(o obj) { o["lastRestore"] = obj{"at": ts(time.Minute), "outcome": "failed", "code": "unavailable"} }
	lostSays := []string{"The hub started without its data on Sun 6 Dec, 05:04 (3 hours ago), and 12 backups from before are there", restoreCmd + " --snapshot 77aa10", "No backup is removed meanwhile", "Restore the newest from before"}
	lostNever := []string{calm, startIt, "Restore the newest, and"}
	return []state{
		// --- the hub
		{name: "hub-up", shot: true, status: healthy(), hub: up, folder: hubRuns,
			says: []string{calm, "Answering", "Sun 6 Dec, 03:00 (5 hours ago)", "412 files, 2.1 MB.", "Passed Sun 6 Dec, 03:30 (4 hours ago)", "411 files came back as they were.", "14 backups", "Backup Mon 7 Dec, 03:00, test restore Mon 7 Dec, 03:30", restoreCmd + " --list", `data-status="live"`}},
		{name: "hub-down", shot: true, status: healthy(), hub: down, folder: hubDied,
			says:  []string{"Not running", "The hub is not running. First check that the disk with its data is connected.", "it would start empty", startIt, "None until the hub runs again", "As the hub last wrote it, Sun 6 Dec, 07:58 (6 minutes ago)"},
			never: []string{`data-status="live"`, "Backup Mon 7 Dec", "--clear-lock"}},
		{name: "hub-down-days", shot: true, status: healthy(), hub: Hub{State: "not-answering", LastTry: testNow.Add(4*day - 20*time.Second)}, folder: hubDied, later: 4 * day,
			says:  []string{"Not running", "The last backup is from Sun 6 Dec, 03:00 (4 days ago). Anything newer is not backed up.", "Overdue: last passed Sun 6 Dec, 03:30 (4 days ago)"},
			never: []string{`data-status="live"`, "Backup Mon 7 Dec", calm}},
		{name: "hub-down-recovery-mode", status: healthy(), hub: notChecked, folder: nothing, says: []string{"Not running", startIt}, never: []string{"Not checked", `data-status="live"`}},
		{name: "hub-up-recovery-mode", status: healthy(), hub: notChecked, folder: hubRuns, says: []string{calm, "Running", "Whether it answers was not checked."}},
		{name: "hub-starting", shot: true, status: healthy(), hub: down, folder: Folder{Lock: "hub", Alive: "yes", Since: testNow.Add(-25 * time.Second)}, says: []string{"Starting", "The hub is starting."}, never: []string{startIt, "critical\""}},
		{name: "hub-hung", shot: true, status: healthy(), hub: down, folder: hubRuns, says: []string{"Running, but not answering", "start it again the way you usually do", "kill -9 4242", "Do not restore a backup for this"}, never: []string{"Not running", `data-status="live"`}},
		{name: "hub-just-stopped", status: healthy(), hub: up, folder: nothing, says: []string{"Just stopped"}, never: []string{`data-status="live"`, ">Answering<"}},
		{name: "hub-refuses", status: healthy(), hub: Hub{State: "refused", LastTry: testNow}, folder: hubRuns, says: []string{"Answering, but it refuses this machine"}, never: []string{startIt}},
		{name: "not-the-hub", status: healthy(), hub: Hub{State: "not-the-hub", LastTry: testNow}, folder: nothing, says: []string{"Not running", "Something else answers at its address", startIt}, never: []string{`data-status="live"`}},
		{name: "not-the-hub-unseen", status: healthy(), hub: other, folder: Folder{}, says: []string{"but not with the hub&#39;s key"}, never: []string{`data-status="live"`}},
		// A web server or proxy answers where the hub did, on a machine that was wiped.
		{name: "not-the-hub-wiped", err: ErrNoStatus, hub: other, folder: nothing, says: []string{"before you start the hub"}, never: []string{"Check that the hub is running", startIt}},
		{name: "answer-is-old", status: healthy(), hub: Hub{State: "answering", LastTry: testNow.Add(-time.Hour)}, folder: Folder{}, says: []string{"Not known"}, never: []string{`data-status="live"`, ">Answering<"}},
		{name: "restore-running", shot: true, status: with(func(o obj) { o["restoreInProgress"] = obj{"startedAt": ts(9 * time.Minute), "pid": 4242} }), hub: down, folder: Folder{Lock: "restore", Alive: "yes", PID: 4242, Since: testNow.Add(-9 * time.Minute)},
			says: []string{"A restore is running. Leave it to finish", "Stopped for a restore"}, never: []string{"--recover", startIt, "--clear-lock", "--list"}},
		// The note of an earlier restore that died.
		{name: "restore-asking-after-one-died", status: with(func(o obj) { o["restoreInProgress"] = obj{"startedAt": ts(day), "pid": 4141} }), hub: down, folder: Folder{Lock: "restore", Alive: "yes", PID: 4242, Since: testNow}, says: []string{"The restore command is open on the hub machine"}, never: []string{"A restore is running"}},
		{name: "one-file", status: with(func(o obj) { o["lastProof"].(obj)["checkedFiles"] = 1 }), hub: up, folder: hubRuns, says: []string{"1 file came back as it was."}},
		{name: "restore-asking", status: healthy(), hub: down, folder: Folder{Lock: "restore", Alive: "yes", Since: testNow}, says: []string{"The restore command is open on the hub machine"}, never: []string{"--recover", startIt}},
		{name: "restore-interrupted", shot: true, status: with(func(o obj) { o["restoreInProgress"] = obj{"startedAt": ts(9 * time.Minute), "pid": 4242} }), hub: down, folder: Folder{Lock: "restore", Alive: "dead", Steps: true},
			says: []string{"A restore was interrupted, so the hub does not start.", restoreCmd + " --recover", "Put back the interrupted restore first"}, never: []string{startIt, "--list", "--remove-replaced", "--clear-lock"}},
		// The status file could not be written, or the machine restarted: the journal of steps is what counts.
		{name: "interrupted-no-note", status: healthy(), hub: down, folder: Folder{Lock: "free", Steps: true}, says: []string{restoreCmd + " --recover"}},
		{name: "interrupted-elsewhere", status: healthy(), hub: down, folder: Folder{Lock: "restore", Alive: "unknown", Steps: true}, says: []string{restoreCmd + " --recover"}, never: []string{"--clear-lock"}},
		{name: "interrupted-no-status", err: ErrNoStatus, hub: down, folder: Folder{Lock: "free", Steps: true}, says: []string{restoreCmd + " --recover"}},
		// A restore that died before it moved anything: nothing to recover, whatever the status still says.
		{name: "restore-died-early", status: with(func(o obj) { o["restoreInProgress"] = obj{"startedAt": ts(time.Hour), "pid": 4242} }), hub: down, folder: Folder{Lock: "restore", Alive: "dead"}, says: []string{"Not running", startIt}, never: []string{"--recover", "A restore is running"}},
		{name: "lock-unreadable", shot: true, status: healthy(), hub: down, folder: unreadable, says: []string{"A lock on the hub&#39;s data does not say who holds it", restoreCmd + " --clear-lock", "Make sure that no hub and no restore is running"}, never: []string{startIt, "--list"}},
		{name: "lock-elsewhere", status: healthy(), hub: down, folder: elsewhere, says: []string{"locked by a hub in another container or on another machine", restoreCmd + " --clear-lock"}},
		{name: "lock-elsewhere-hub-up", status: healthy(), hub: up, folder: elsewhere, says: []string{calm, "Answering"}},
		{name: "lock-elsewhere-not-asked", status: healthy(), hub: notChecked, folder: elsewhere, says: []string{"cannot check from here"}, never: []string{"--clear-lock", `data-status="live"`}},
		{name: "lock-takeover-stuck", status: healthy(), hub: down, folder: Folder{Lock: "hub", Alive: "dead", Stuck: true}, says: []string{"--clear-lock"}},

		// --- the status file
		{name: "no-status", shot: true, err: ErrNoStatus, hub: down, folder: nothing, says: []string{"There is no backup status here.", "or that data is gone", "Check the disk first.", "before you start the hub", "Connect the disk your backups are on.", "your copy of the backup key", restoreCmd + " --list"}, never: []string{startIt, "nothing to restore from"}},
		{name: "no-status-hub-up", err: ErrNoStatus, hub: up, folder: nothing, says: []string{"The hub is running, but there is no backup status here", "Nothing is known to be backed up."}, never: []string{"before you start"}},
		{name: "status-damaged", shot: true, raw: `{"updatedAt": "2026-12-0`, hub: down, folder: nothing, says: []string{"The backup status file is damaged", "Not known", startIt}, never: []string{`data-status="live"`}},
		{name: "status-empty", raw: "", err: errEmpty, hub: up, folder: hubRuns, says: []string{"The backup status file is damaged"}},
		{name: "status-unknown-form", raw: `{"version": 2, "backups": []}`, hub: up, folder: hubRuns, says: []string{"not in a form this novad knows", "Update novad"}},
		{name: "status-newer", shot: true, status: with(func(o obj) { o["offsite"] = "/mnt/secret-place" }), hub: up, folder: hubRuns, says: []string{"A newer Nova wrote this than this novad knows", "Update novad", "412 files"}, never: []string{"secret-place", "offsite"}},
		{name: "status-unreadable", err: ErrUnreadable, hub: up, folder: Folder{}, says: []string{"cannot be read", "Not known"}},
		{name: "status-slow-disk", err: ErrSlow, hub: down, folder: Folder{}, says: []string{"does not answer, so how your backups stand is not known"}},
		{name: "status-old", shot: true, status: with(func(o obj) { o["updatedAt"] = ts(5 * time.Hour) }), hub: up, folder: hubRuns, says: []string{"has not saved how the backups stand since Sun 6 Dec, 03:04 (5 hours ago)"}},
		{name: "not-told", told: "no", hub: up, says: []string{"This machine was not told where the hub"}},

		// --- the backups (the hub's health table)
		{name: "engine-missing", shot: true, status: with(func(o obj) { o["engine"] = "missing"; delete(o, "repository") }), hub: up, folder: hubRuns, says: []string{"no backup engine is installed", "the restore command cannot run yet"}, never: []string{"--list"}},
		{name: "never-backed-up", status: with(func(o obj) {
			for _, k := range []string{"lastBackup", "lastProof", "provenSnapshot", "latestSnapshot", "proofStaleAt"} {
				delete(o, k)
			}
			o["snapshots"] = 0
		}), hub: up, folder: hubRuns, says: []string{"No backup has been made yet.", "None yet", "0 backups"}},
		{name: "backup-failed", shot: true, status: with(func(o obj) {
			o["lastBackup"] = obj{"startedAt": ts(5 * time.Hour), "finishedAt": ts(5 * time.Hour), "outcome": "failed", "trigger": "scheduled", "code": "enospc"}
		}), hub: up, folder: hubRuns, says: []string{"The last backup failed: the disk is full.", "Failed Sun 6 Dec, 03:04"}},
		{name: "backup-read-only", status: with(func(o obj) {
			o["lastBackup"] = obj{"startedAt": ts(5 * time.Hour), "finishedAt": ts(5 * time.Hour), "outcome": "failed", "trigger": "scheduled", "code": "read-only"}
		}), hub: up, folder: hubRuns, says: []string{"The last backup failed: the backup disk can only be read."}},
		{name: "backup-no-permission", status: with(func(o obj) {
			o["lastBackup"] = obj{"startedAt": ts(5 * time.Hour), "finishedAt": ts(5 * time.Hour), "outcome": "failed", "trigger": "manual", "code": "no-permission"}
		}), hub: up, folder: hubRuns, says: []string{"The last backup failed: the hub may not write to the backup folder."}},
		{name: "backup-disk-full", status: with(func(o obj) {
			o["lastBackup"] = obj{"startedAt": ts(5 * time.Hour), "finishedAt": ts(5 * time.Hour), "outcome": "failed", "trigger": "manual", "code": "disk-full"}
		}), hub: up, folder: hubRuns, says: []string{"The last backup failed: the backup disk is full; make room on it."}},
		{name: "source-missing", status: with(func(o obj) {
			o["lastBackup"] = obj{"startedAt": ts(5 * time.Hour), "finishedAt": ts(5 * time.Hour), "outcome": "failed", "trigger": "manual", "code": "source-missing"}
		}), hub: up, folder: hubRuns, says: []string{"data folders is not there; is its disk connected?"}},
		{name: "backup-overdue", status: with(func(o obj) {
			o["lastBackup"].(obj)["finishedAt"] = ts(27 * time.Hour)
		}), hub: up, folder: hubRuns, says: []string{"The last backup is from"}},
		{name: "backup-on-time", status: with(func(o obj) { o["lastBackup"].(obj)["finishedAt"] = ts(25 * time.Hour) }), hub: up, folder: hubRuns, says: []string{calm}},
		{name: "repository-missing", shot: true, status: repo("missing"), hub: up, folder: hubRuns, says: []string{"Is the backup disk connected?", "Only if that disk is gone for good", restoreCmd + " --use-repository", "Not there", "14 backups were there when the hub could last list them."}},
		{name: "repository-unreachable", status: repo("unreachable"), hub: up, folder: hubRuns, says: []string{"cannot be reached"}, never: []string{"--use-repository"}},
		{name: "repository-wrong-key", status: repo("wrong-key"), hub: up, folder: hubRuns, says: []string{"The backup key does not open your backups", "Put back the key file"}, never: []string{"--use-repository"}},
		{name: "repository-damaged", status: repo("damaged"), hub: up, folder: hubRuns, says: []string{"older backups may not restore"}, never: []string{"--use-repository"}},
		{name: "repository-changed", status: repo("changed"), hub: up, folder: hubRuns, says: []string{"Is the right backup disk connected?", "restore them first", restoreCmd + " --use-repository"}},
		{name: "repository-older", status: repo("older"), hub: up, folder: hubRuns, says: []string{"The newest backups are gone", restoreCmd + " --use-repository"}},
		{name: "repository-missing-hub-down", shot: true, status: repo("missing"), hub: down, folder: nothing, says: []string{"The hub is not running.", "Is the backup disk connected?"}},
		{name: "repository-missing-interrupted", status: repo("missing"), hub: down, folder: Folder{Lock: "free", Steps: true}, says: []string{"--recover", "Is the backup disk connected?"}, never: []string{"--use-repository"}},
		{name: "repository-new", status: with(func(o obj) {
			o["repository"] = obj{"state": "ready", "checkedAt": ts(time.Minute), "createdAt": ts(2 * day)}
		}), hub: up, folder: hubRuns, says: []string{calm, "Nova began a new, empty set of backups on"}},
		{name: "repository-new-long-ago", status: with(func(o obj) {
			o["repository"] = obj{"state": "ready", "checkedAt": ts(time.Minute), "createdAt": ts(9 * day)}
		}), hub: up, folder: hubRuns, says: []string{calm}, never: []string{"a new, empty set"}},
		{name: "proof-failed", shot: true, status: with(func(o obj) {
			p := o["lastProof"].(obj)
			p["outcome"], p["code"], p["mismatched"], p["missing"] = "failed", "mismatch", 2, 1
		}), hub: up, folder: hubRuns, says: []string{"did not pass its test restore", "3 files did not come back as they were."}},
		{name: "proof-link", status: with(func(o obj) {
			p := o["lastProof"].(obj)
			p["outcome"], p["code"] = "failed", "symbolic-link"
		}), hub: up, folder: hubRuns, says: []string{"holds a symbolic link, which a restore refuses"}},
		{name: "proof-overdue", shot: true, status: with(func(o obj) {
			o["proofStaleAt"] = ts(time.Hour)
			o["provenSnapshot"].(obj)["provenAt"] = ts(49 * time.Hour)
		}), hub: up, folder: hubRuns, says: []string{"The test restore is overdue", "Overdue: last passed"}},
		{name: "proof-never", status: with(func(o obj) { delete(o, "lastProof"); delete(o, "provenSnapshot"); o["proofStaleAt"] = ts(time.Hour) }), hub: up, folder: hubRuns, says: []string{"Overdue: none has passed yet"}},
		{name: "proof-not-yet", status: with(func(o obj) { delete(o, "lastProof"); delete(o, "provenSnapshot") }), hub: up, folder: hubRuns, says: []string{calm, "Not run yet"}},
		{name: "clock-moved", status: healthy(), hub: Hub{State: "answering", LastTry: testNow.Add(-day)}, folder: hubRuns, later: -day, says: []string{"dated in the future", "(in the future)"}, never: []string{`data-status="live"></span>14`}},
		{name: "links", status: with(func(o obj) { o["lastBackup"].(obj)["links"] = 2 }), hub: up, folder: hubRuns, says: []string{"holds 2 symbolic links"}},
		{name: "leftovers", shot: true, status: with(func(o obj) { o["leftovers"] = []string{"proof-scratch", "restoring-copy"} }), hub: up, folder: hubRuns, says: []string{"Plain copies of your data were left", "Proof-scratch in the hub&#39;s backup state folder."}},
		{name: "replaced-kept", status: with(func(o obj) {
			o["replacedFolders"] = []obj{{"source": "memory", "since": ts(5 * day)}, {"source": "chat", "since": ts(day)}}
		}), hub: up, folder: hubRuns, says: []string{calm, "2 folders a restore replaced are still kept", "stop the hub and remove them for good", restoreCmd + " --remove-replaced"}},

		// --- the last restore
		{name: "restored", shot: true, status: func() obj {
			o := restored(obj{"outcome": "ok", "hiddenMemories": 1, "droppedMessages": 2, "removedDevices": 1, "returnedMemories": 1, "newerSnapshots": 2, "hubConfig": "same", "soulFile": "put-back"})
			o["replacedFolders"] = []obj{{"source": "memory", "since": ts(23 * time.Minute)}, {"source": "chat", "since": ts(23 * time.Minute)}}
			return o
		}(), hub: up, folder: hubRuns, says: []string{calm, "1 memory you deleted since that backup stays deleted.", "2 messages you deleted since stay deleted.", "1 machine you unpaired since stays unpaired.", "1 memory file removed by hand since came back.", "The SOUL file from that backup was put back"}, never: []string{"hub config from that backup"}},
		{name: "restored-unread", shot: true, status: restored(obj{"outcome": "ok", "code": "newer-unread", "newerSnapshots": 3, "unreadNewerSnapshots": 1, "unreadFolders": []string{"devices"}, "unreadableDeletions": 2, "hubConfig": "kept"}), hub: up, folder: hubRuns, says: []string{"may have come back", "2 memories stay hidden"}},
		{name: "restored-unchecked", status: restored(obj{"outcome": "ok", "code": "unverified-files", "unverified": 3}), hub: up, folder: hubRuns, says: []string{"3 files were restored unchecked, as you chose."}},
		{name: "restore-put-back", status: restored(obj{"outcome": "failed", "code": "interrupted"}), hub: up, folder: hubRuns, says: []string{"Interrupted, then put back"}},
		{name: "restore-refused-unread", shot: true, status: restored(obj{"outcome": "failed", "code": "newer-unread"}), hub: down, folder: nothing, says: []string{"Nothing was changed.", restoreCmd + " --snapshot 3f9a1c0e5b7d2a4f", "Only if you know you deleted nothing there, add --accept-unread-newer"}},
		{name: "restore-refused-unverified", status: restored(obj{"outcome": "failed", "code": "unverified"}), hub: down, folder: nothing, says: []string{"could not be checked in full", "If no other will do", "--accept-unverified"}},
		{name: "restore-refused-mismatch", status: restored(obj{"outcome": "failed", "code": "mismatch"}), hub: down, folder: nothing, says: []string{"Choose an older one"}, never: []string{"--accept"}},
		{name: "restore-not-all-back", shot: true, status: func() obj {
			o := restored(obj{"outcome": "failed", "code": "put-back-incomplete"})
			o["updatedAt"] = ts(22 * time.Minute)
			return o
		}(), hub: down, folder: nothing, says: []string{"Not every folder could be put back", "The last restore could not put every folder back as it was. Before you start the hub, look at"}, never: []string{"Nothing was changed", startIt}},
		{name: "restore-not-all-back-long-ago", status: func() obj {
			o := restored(obj{"outcome": "failed", "code": "put-back-incomplete"})
			o["lastRestore"].(obj)["at"] = ts(day)
			return o
		}(), hub: down, folder: nothing, says: []string{"The hub is not running."}},

		// --- the data was lost
		{name: "wiped-restore-failed", shot: true, status: restoreOnly(noneYet), hub: down, folder: nothing, says: []string{"A restore was begun here and did not finish", "before you start the hub", "Connect the disk your backups are on.", "the backups could not be reached", "Not known", "As the restore last wrote it"}, never: []string{startIt, "0 backups", "No backup has been made", "None yet"}},
		{name: "wiped-restore-listed", status: restoreOnly(func(o obj) { noneYet(o); o["snapshots"] = 3 }), hub: notChecked, folder: nothing, says: []string{"before you start the hub", "3 backups"}, never: []string{startIt, "No backup has been made"}},
		// Ctrl-C, or the power went, while the backup was fetched.
		{name: "wiped-restore-cancelled", status: restoreOnly(same), hub: down, folder: nothing, says: []string{"A restore was begun here"}, never: []string{startIt, "0 backups"}},
		{name: "wiped-restore-died", status: restoreOnly(func(o obj) { o["restoreInProgress"] = obj{"startedAt": ts(time.Hour), "pid": 4242} }), hub: down, folder: Folder{Lock: "restore", Alive: "dead"}, says: []string{"A restore was begun here"}, never: []string{startIt}},
		{name: "wiped-restored", shot: true, status: restoreOnly(func(o obj) {
			o["snapshots"], o["lastRestore"] = 3, obj{"at": ts(time.Minute), "outcome": "ok"}
		}), hub: down, folder: nothing, says: []string{"Your data was restored. Start the hub", "3 backups"}, never: []string{"No backup has been made", "critical\""}},
		{name: "restored-first-start", status: func() obj {
			o := restored(obj{"outcome": "ok"})
			delete(o, "lastBackup")
			return o
		}(), hub: up, folder: hubRuns, says: []string{"No backup has been made since the restore.", "None since the restore"}, never: []string{"No backup has been made yet", "None yet"}},
		{name: "started-empty", shot: true, status: lost(same), hub: up, folder: hubRuns, says: lostSays, never: lostNever},
		{name: "started-empty-down", status: lost(same), hub: down, folder: nothing, says: lostSays, never: lostNever},
		{name: "started-empty-hung", status: lost(same), hub: down, folder: hubRuns, says: lostSays, never: append([]string{"Do not restore"}, lostNever...)},
		// The empty hub made itself a new key.
		{name: "started-empty-new-key", status: lost(same), hub: Hub{State: "not-the-hub", LastTry: testNow}, folder: hubRuns, says: append([]string{"Running, but another key answers"}, lostSays...), never: lostNever},
		{name: "new-key", shot: true, status: healthy(), hub: Hub{State: "not-the-hub", LastTry: testNow}, folder: hubRuns, says: []string{"or another program answers at its address", "If its data is gone, restore", "If you mean to keep this hub", "novad unpair --forget"}, never: []string{"Do not restore", startIt, `data-status="live"`}},
		// Its data is back; the newest backups are still the empty hub's.
		{name: "data-back", shot: true, status: with(dataBack), hub: up, folder: hubRuns, says: []string{"The hub&#39;s data is back, but no backup", restoreCmd + " --snapshot 77aa10", "Answering"}, never: []string{"Is the disk with its data connected?", `data-tone="critical"`}},
		{name: "data-back-failed", status: with(func(o obj) { dataBack(o); o["lastBackup"].(obj)["outcome"] = "failed" }), hub: up, folder: hubRuns, says: []string{"The last backup failed", restoreCmd + " --snapshot 77aa10"}},
		{name: "wiped-restored-then-refused", status: obj{"updatedAt": ts(time.Minute), "engine": "ready", "schedule": healthy()["schedule"], "snapshots": 3, "restoreOnly": true, "dataRestored": true, "lastRestore": obj{"at": ts(time.Minute), "outcome": "failed", "code": "unavailable"}}, hub: down, folder: nothing, says: []string{"Your data was restored. Start the hub"}, never: []string{"did not finish", "Put the hub"}},
		{name: "wiped-restored-then-muddled", status: obj{"updatedAt": ts(time.Minute), "engine": "ready", "schedule": healthy()["schedule"], "snapshots": 3, "restoreOnly": true, "dataRestored": true, "lastRestore": obj{"at": ts(time.Minute), "outcome": "failed", "code": "put-back-incomplete"}}, hub: down, folder: nothing, says: []string{"could not put every folder back"}, never: []string{"Your data was restored"}},
		{name: "first-start", status: with(func(o obj) { o["startedEmpty"] = obj{"at": ts(time.Hour), "earlier": 0} }), hub: up, folder: hubRuns, says: []string{calm}},
		{name: "backups-not-set-up-any-more", status: healthy(), hub: Hub{State: "answering", LastTry: testNow.Add(-9 * time.Second)}, folder: Folder{Lock: "free", Unheld: testNow.Add(-time.Minute)}, says: []string{"Answering, without backups", "The hub runs without backups"}, never: []string{"Just stopped", calm, `data-status="live"`}},
		{name: "just-stopped-torn", raw: "{", hub: up, folder: nothing, says: []string{"Just stopped"}},
		{name: "hung-clock-moved-back", status: healthy(), hub: Hub{State: "not-answering", LastTry: testNow.Add(-day)}, folder: Folder{Lock: "hub", Alive: "yes", PID: 4242, Since: testNow.Add(-time.Hour)}, later: -day, says: []string{"Running, but not answering"}, never: []string{"The hub is starting"}},
		{name: "restore-failed", status: restored(obj{"outcome": "failed", "code": "unavailable"}), hub: down, folder: nothing, says: []string{"the backups could not be reached"}, never: []string{"Nothing was changed"}},
	}
}

var errEmpty = errors.New("an empty file")

func (s state) input(t *testing.T) Input {
	t.Helper()
	in := Input{Err: s.err, Told: s.told != "no", Hub: s.hub, Folder: s.folder, Now: testNow.Add(s.later)}
	if s.told == "no" {
		in.Err = ErrNoStatus
	}
	if s.err != nil && s.err != errEmpty || s.told == "no" {
		return in
	}
	raw := []byte(s.raw)
	if s.status != nil {
		raw, _ = json.Marshal(s.status)
	}
	in.Status, in.Err = ReadStatus(write(t, string(raw)))
	if s.status != nil && in.Err != nil {
		t.Fatalf("%s: %v", s.name, in.Err)
	}
	return in
}

func draw(t *testing.T, in Input) string {
	t.Helper()
	var b bytes.Buffer
	if err := Render(&b, View(in)); err != nil {
		t.Fatal(err)
	}
	// Without the styles, which name every status and class.
	return regexp.MustCompile(`(?s)<style>.*?</style>`).ReplaceAllString(b.String(), "")
}

func write(t *testing.T, text string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "backup-status.json")
	if err := os.WriteFile(f, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return f
}

// A page left open must not read as current, and must not move by itself.
func TestNothingReloadsByItself(t *testing.T) {
	body := draw(t, states()[0].input(t))
	if strings.Contains(body, "http-equiv") || strings.Contains(body, "<script") {
		t.Error("the page reloads by itself")
	}
	for _, x := range []string{"As it was Sun 6 Dec, 08:04", `<a href="/recovery">Check again</a>`, "That is a while ago."} {
		if !strings.Contains(body, x) {
			t.Errorf("the page does not say %q", x)
		}
	}
}

func TestStates(t *testing.T) {
	for _, s := range states() {
		t.Run(s.name, func(t *testing.T) {
			body := draw(t, s.input(t))
			notice := strings.Contains(body, `class="nova-notice"`)
			has := func(x string) bool { return x == calm && !notice || strings.Contains(body, x) }
			for _, x := range s.says {
				if !has(x) {
					t.Errorf("the page does not say %q", x)
				}
			}
			for _, x := range s.never {
				if has(x) {
					t.Errorf("the page says %q", x)
				}
			}
			if t.Failed() {
				t.Log(body)
			}
		})
	}
}

// Every command the page shows is one the hub's scripts take, reads the
// owner's config, and waives no check.
func TestCommandsAreReal(t *testing.T) {
	read := func(p string) string {
		b, err := os.ReadFile(filepath.Join("../../../..", p))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	restore, hub, pkg := read("core/hub/composition-root/restore.ts"), read("core/hub/composition-root/main.ts"), read("package.json")
	for script, file := range map[string]string{"hub:restore": "restore.ts", "hub": "main.ts"} {
		if !strings.Contains(pkg, `"`+script+`": "node core/hub/composition-root/`+file+`"`) {
			t.Errorf("npm run %s is not %s", script, file)
		}
	}
	commandRe := regexp.MustCompile(`(?s)<pre[^>]*><code>(.*?)</code>`)
	shape := regexp.MustCompile(`^npm run (hub:restore|hub) -- --config HUB_CONFIG( --[a-z-]+)?( [0-9A-Za-z-]+)?$`)
	flag := regexp.MustCompile(`--([a-z][a-z-]+)`)
	takes := func(src, f string) bool {
		return strings.Contains(src, "\n    "+f+": {") || strings.Contains(src, "\n    \""+f+"\": {")
	}
	seen := map[string]bool{}
	for _, s := range states() {
		body := draw(t, s.input(t))
		for _, m := range commandRe.FindAllStringSubmatch(body, -1) {
			cmd := html.UnescapeString(m[1])
			if cmd == "novad unpair --forget" {
				continue // run in tests/e2e/recovery-page.test.ts
			}
			if !shape.MatchString(cmd) || strings.Contains(cmd, "--accept") {
				t.Errorf("%s: command %q", s.name, cmd)
			}
			src := restore
			if strings.HasPrefix(cmd, "npm run hub -- ") {
				src = hub
			}
			for _, f := range flag.FindAllStringSubmatch(strings.SplitN(cmd, " -- ", 2)[1], -1) {
				if !takes(src, f[1]) {
					t.Errorf("%s: %q: no such option --%s", s.name, cmd, f[1])
				}
				seen[f[1]] = true
			}
		}
		for _, f := range flag.FindAllStringSubmatch(regexp.MustCompile(`<[^>]*>`).ReplaceAllString(body, " "), -1) {
			if f[1] != "backup-status" && f[1] != "forget" && !takes(restore, f[1]) {
				t.Errorf("%s: no such option --%s", s.name, f[1])
			}
			seen[f[1]] = true
		}
	}
	for _, f := range []string{"recover", "clear-lock", "remove-replaced", "use-repository", "accept-unverified", "accept-unread-newer", "list", "snapshot"} {
		if !seen[f] {
			t.Errorf("no state shows --%s", f)
		}
	}
}

// The status struct knows every field of the schema (and no other), so a
// field the hub gains is noticed here and not by the owner.
func TestStatusKnowsTheWholeSchema(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/schemas/backup-status.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema obj
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	// Builds a value with every field the schema has, following $refs.
	var fill func(n obj) any
	fill = func(n obj) any {
		if ref, ok := n["$ref"].(string); ok {
			if name, ok := strings.CutPrefix(ref, "#/$defs/"); ok {
				return fill(schema["$defs"].(obj)[name].(obj))
			}
			if strings.HasSuffix(ref, "Timestamp") {
				return ts(0)
			}
			return "an-id"
		}
		if e, ok := n["enum"].([]any); ok {
			return e[0]
		}
		switch n["type"] {
		case "object":
			o := obj{}
			for k, p := range n["properties"].(obj) {
				o[k] = fill(p.(obj))
			}
			return o
		case "array":
			return []any{fill(n["items"].(obj))}
		case "integer":
			return 1
		case "boolean":
			return true
		}
		if p, _ := n["pattern"].(string); strings.Contains(p, "[0-3]") {
			return "03:00"
		}
		return "UTC"
	}
	text, _ := json.Marshal(fill(schema))
	s, err := ReadStatus(write(t, string(text)))
	if err != nil || s.Newer {
		t.Fatalf("a status with every field of the schema: %v, newer %v\n%s", err, s != nil && s.Newer, text)
	}
	// And every repository state has its words.
	for _, e := range schema["$defs"].(obj)["RepositoryState"].(obj)["enum"].([]any) {
		if _, ok := repositoryWords[e.(string)]; !ok && e != "ready" {
			t.Errorf("no words for repository state %v", e)
		}
	}
}

// TestWritePages writes the page in each state to $NOVA_RECOVERY_PAGES_DIR
// for the screenshots (skipped otherwise).
func TestWritePages(t *testing.T) {
	dir := os.Getenv("NOVA_RECOVERY_PAGES_DIR")
	if dir == "" {
		t.Skip("NOVA_RECOVERY_PAGES_DIR not set")
	}
	for _, s := range states() {
		var b bytes.Buffer
		if err := Render(&b, View(s.input(t))); err != nil {
			t.Fatal(err)
		}
		sub := "all"
		if s.shot {
			sub = "shots"
		}
		_ = os.MkdirAll(filepath.Join(dir, sub), 0o755)
		if err := os.WriteFile(filepath.Join(dir, sub, s.name+".html"), b.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// A status that is old, or from a newer Nova, may hide what is wrong: none of
// its rows may read as fine, though the hub itself answers.
func TestNoBackupRowIsFineOnAStatusThatMayBeWrong(t *testing.T) {
	fine := func(change func(*Status)) int {
		raw, err := json.Marshal(healthy())
		if err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(t.TempDir(), "backup-status.json")
		if err := os.WriteFile(file, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		st, err := ReadStatus(file)
		if err != nil {
			t.Fatal(err)
		}
		change(st)
		v := View(Input{Told: true, Status: st, Folder: hubRuns, Hub: up, Now: testNow})
		n := 0
		for _, r := range v.Backups {
			if r.Status == "live" {
				n++
			}
		}
		return n
	}
	if fine(func(*Status) {}) == 0 {
		t.Fatal("a healthy status shows nothing as fine")
	}
	if n := fine(func(s *Status) {
		one := 1
		s.StartedEmpty = &StartedEmpty{At: testNow, Earlier: &one, Newest: &SnapshotRef{ID: "a", Time: testNow}}
	}); n != 0 {
		t.Errorf("a hub without its data: %d rows read as fine", n)
	}
	if n := fine(func(s *Status) {
		s.StartedEmpty = &StartedEmpty{At: testNow, Newest: &SnapshotRef{ID: "a", Time: testNow}, Over: true}
	}); n != 0 {
		t.Errorf("data that is back and not backed up: %d rows read as fine", n)
	}
	if n := fine(func(s *Status) { s.Newer = true }); n != 0 {
		t.Errorf("newer: %d rows read as fine", n)
	}
	if n := fine(func(s *Status) { s.UpdatedAt = testNow.Add(-3 * time.Hour) }); n != 0 {
		t.Errorf("old: %d rows read as fine", n)
	}
}
