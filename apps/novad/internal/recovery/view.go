package recovery

import (
	"errors"
	"fmt"
	"html/template"
	"strings"
	"time"
)

// The times the hub's health goes by (core/backup/service.ts).
const (
	backupStaleAfter = 26 * time.Hour
	clockSlack       = time.Hour
	newRepository    = 7 * 24 * time.Hour
)

const (
	// statusOldAfter: a running hub saves its status at least every 15 minutes,
	// but not while one long backup runs.
	statusOldAfter = 2 * time.Hour
	// answerOldAfter: an answer of the hub this old says nothing of now.
	answerOldAfter = 2 * time.Minute
	// startingFor: how long a hub that holds its data may take to answer.
	startingFor = 3 * time.Minute
)

// Commands as the owner types them. npm runs them in Nova's folder, so a
// relative config path would be read from there, and without --config they
// read the development config.
const (
	restoreCmd = "npm run hub:restore -- --config HUB_CONFIG"
	typeNote   = "Type it on the hub machine, in Nova's folder, with the full path of your hub's config file in place of HUB_CONFIG."
)

// Hub is what novad's own asking found.
type Hub struct {
	// State: "answering", "not-answering", "refused" (the hub, by its key, refused
	// this machine), "not-the-hub" (something else answers at its address),
	// "not-tried" (not asked yet) or "not-checked" (novad recovery does not ask).
	State   string
	LastTry time.Time
}

// Input is everything the page goes by.
type Input struct {
	Status *Status
	Err    error // why there is no Status
	Told   bool  // novad was told where the status file is
	Hub    Hub
	Folder Folder
	Now    time.Time
}

// Row is one line of a section: a label, a status dot and plain words.
type Row struct {
	Label   string
	Status  string // live, attention, down, off
	Text    string
	Details []string
	Command string
	Note    string
}

// Notice is what needs doing, with at most one command.
type Notice struct {
	Tone    string // "critical" or ""
	Text    string
	Command string
	Note    string
	After   string
}

// PageView is everything the template shows.
type PageView struct {
	Top           *Notice // the one thing to do first
	BackupNotice  *Notice // how the backups stand, when Top is about the hub
	Hub           []Row
	Backups       []Row
	Written       string
	Blocked       string // why a restore cannot be started now; "" shows the steps
	Read          string // when this was read
	Before        string // the newest backup from before the hub started without its data
	Lost          bool   // no hub ran here: this machine may have been wiped
	RestoreCmd    string
	TypeNote      string
	TokensCSS     template.CSS
	ComponentsCSS template.CSS
}

type times struct {
	now time.Time
	loc *time.Location
}

func (c times) at(t time.Time) string {
	t = t.In(c.loc)
	if t.Year() != c.now.In(c.loc).Year() {
		return t.Format("Mon 2 Jan 2006, 15:04")
	}
	return t.Format("Mon 2 Jan, 15:04")
}

func (c times) ago(t time.Time) string {
	d := c.now.Sub(t)
	words := "just now"
	switch {
	case d < -time.Minute:
		words = "in the future"
	case d < time.Minute:
	case d < time.Hour:
		words = plural(int(d.Minutes()), "minute", "minutes") + " ago"
	case d < 48*time.Hour:
		words = plural(int(d.Hours()), "hour", "hours") + " ago"
	default:
		words = plural(int(d.Hours()/24), "day", "days") + " ago"
	}
	return c.at(t) + " (" + words + ")"
}

// View turns what novad knows into plain words.
func View(in Input) PageView {
	v := PageView{TokensCSS: template.CSS(tokensCSS), ComponentsCSS: template.CSS(componentsCSS), RestoreCmd: restoreCmd, TypeNote: typeNote}
	c := times{in.Now, time.Local}
	if in.Status != nil {
		if l, err := time.LoadLocation(in.Status.Schedule.TimeZone); err == nil {
			c.loc = l
		}
	}
	v.Read = c.at(in.Now)
	hub := hubNow(in, c)
	v.Hub, v.Blocked, v.Top = hub.rows, hub.blocked, hub.notice

	var backups *Notice
	if st := in.Status; st != nil {
		current := hub.running == "yes" && !hub.noBackups && !hub.otherKey && fromBefore(st) == nil && backAgain(st) == nil && !st.Newer && !statusOld(st, in.Now) && st.UpdatedAt.Sub(in.Now) < clockSlack
		v.Backups = backupRows(in, hub, c)
		if !current {
			// What the hub last wrote is not what is true now: nothing is shown as fine.
			for i := range v.Backups {
				if v.Backups[i].Status == "live" {
					v.Backups[i].Status = "off"
				}
			}
		}
		backups = backupNotice(st, hub, c)
		if hub.noBackups {
			backups = &Notice{Tone: "critical", Text: "The hub runs without backups: they are no longer set up in its config. Nothing is being backed up."}
		}
		if b := fromBefore(st); b != nil {
			v.Before = b.ID
			if hub.running != "no" && !hub.mending {
				v.Top = nil // whatever the hub says, that comes first
			}
		}
		if b := backAgain(st); b != nil {
			v.Before = b.ID
		}
		v.Lost = st.RestoreOnly && !dataRestored(st)
		v.Written = "As the hub last wrote it, " + c.ago(st.UpdatedAt)
		if st.RestoreOnly {
			v.Written = "As the restore last wrote it, " + c.ago(st.UpdatedAt)
		}
		if v.Blocked == "" && st.Engine == "missing" {
			v.Blocked = "This hub has no backup engine installed, so the restore command cannot run yet."
		}
	} else {
		v.Backups = []Row{{Label: "Backups", Status: "off", Text: "Not known"}}
		backups, v.Lost = noStatus(in, hub)
	}
	if v.Top == nil {
		v.Top = backups
	} else {
		v.BackupNotice = backups
	}
	v.noteFirstCommand()
	return v
}

// noteFirstCommand says once, by the first command on the page, where to type it.
func (v *PageView) noteFirstCommand() {
	if v.Top != nil && strings.HasPrefix(v.Top.Command, restoreCmd) {
		v.Top.Note = typeNote
		return
	}
	if v.BackupNotice != nil && v.BackupNotice.Command != "" {
		v.BackupNotice.Note = typeNote
		return
	}
	for i := range v.Backups {
		if v.Backups[i].Command != "" {
			v.Backups[i].Note = strings.TrimSpace(typeNote + " " + v.Backups[i].Note)
			return
		}
	}
}

func noStatus(in Input, hub hubState) (n *Notice, lost bool) {
	const known = " What is in your backups does not depend on it."
	switch {
	case !in.Told:
		return &Notice{Text: "This machine was not told where the hub's backup status is. On the hub machine, start novad with --backup-status and the file backup-status.json in the hub's backup state folder."}, false
	case errors.Is(in.Err, ErrNoStatus) && hub.running == "yes":
		return &Notice{Tone: "critical", Text: "The hub is running, but there is no backup status here: backups are not set up, or novad was told the wrong place. Nothing is known to be backed up."}, false
	case errors.Is(in.Err, ErrNoStatus):
		return &Notice{Tone: "critical", Text: "There is no backup status here. Backups were never set up on this machine, or the disk with the hub's data is not connected, or that data is gone. Check the disk first. If the data is gone, your backups are still where they were kept: restore one with the steps below before you start the hub."}, true
	case errors.Is(in.Err, ErrTorn):
		return &Notice{Tone: "critical", Text: "The backup status file is damaged, so how your backups stand is not known." + known + " The hub writes a new one when it starts."}, false
	case errors.Is(in.Err, ErrUnknown):
		return &Notice{Tone: "critical", Text: "The backup status file is not in a form this novad knows: it is damaged, or a newer Nova wrote it. How your backups stand is not known." + known + " Update novad on this machine."}, false
	case errors.Is(in.Err, ErrSlow):
		return &Notice{Tone: "critical", Text: "The disk with the backup status does not answer, so how your backups stand is not known. The disk may be failing."}, false
	}
	return &Notice{Tone: "critical", Text: "The backup status file cannot be read, so how your backups stand is not known." + known + " Novad must run as the same user as the hub; if it does, the disk may be failing."}, false
}

func statusOld(st *Status, now time.Time) bool {
	return st.Engine == "ready" && now.Sub(st.UpdatedAt) > statusOldAfter
}

// --- the hub

type hubState struct {
	running string // "yes", "no" or "unknown"
	rows    []Row
	notice  *Notice
	blocked string // why a restore cannot be started
	// mending: a restore runs or was interrupted, so no other command works.
	mending bool
	// noBackups: the hub runs without holding its data's lock: backups are not set up.
	noBackups bool
	otherKey  bool // the hub that runs is not the one this machine was paired with
}

// fromBefore is the newest backup from before the hub started without its
// data; nil when it did not, or there is none.
func fromBefore(st *Status) *SnapshotRef {
	if e := st.StartedEmpty; e != nil && !e.Over && e.Newest != nil && e.Earlier != nil && *e.Earlier > 0 {
		return e.Newest
	}
	return nil
}

// backAgain is the newest backup of the hub's data when that is back, but the
// newest backups are still those made without it; nil otherwise.
func backAgain(st *Status) *SnapshotRef {
	if e := st.StartedEmpty; e != nil && e.Over {
		return e.Newest
	}
	return nil
}

func didRestore(st *Status) bool { return st.LastRestore != nil && st.LastRestore.Outcome == "ok" }

func dataRestored(st *Status) bool { return st.DataRestored || didRestore(st) }

// startFirst: what the owner must know before starting a hub that stopped. A
// hub whose data is gone does start: empty, on the same backups.
const startFirst = " First check that the disk with its data is connected. If its data is gone, do not start it: it would start empty. Restore a backup instead, with the steps at the end of this page. Otherwise, start it the way you usually do."

// stopped is what to do about a hub that does not run.
func stopped(in Input, what string) *Notice {
	st := in.Status
	switch {
	case st != nil && st.LastRestore != nil && st.LastRestore.Code == "put-back-incomplete" && st.UpdatedAt.Sub(st.LastRestore.At) < 10*time.Minute:
		return &Notice{Tone: "critical", Text: "The last restore could not put every folder back as it was. Before you start the hub, look at its data folders, and at those beside them with .replaced- in the name: one may be your only copy."}
	case st != nil && st.RestoreOnly && dataRestored(st):
		return &Notice{Text: "Your data was restored. Start the hub the way you usually do."}
	case st != nil && st.RestoreOnly:
		return &Notice{Tone: "critical", Text: "A restore was begun here and did not finish, and no hub has run here since. Finish it, with the steps below, before you start the hub: without its data it would start empty."}
	case st != nil && fromBefore(st) != nil:
		return nil // that it lost its data comes first
	}
	return &Notice{Tone: "critical", Text: what + startFirst}
}

func hubNow(in Input, c times) hubState {
	h, f := in.Hub, in.Folder
	if h.State == "answering" && in.Now.Sub(h.LastTry) > answerOldAfter {
		h.State = "not-tried"
	}
	answers := h.State == "answering" || h.State == "refused"
	s := hubState{running: "unknown"}
	row := func(status, text string, details ...string) {
		s.rows = append(s.rows, Row{Label: "Status", Status: status, Text: text, Details: details})
	}
	asked := ""
	if !h.LastTry.IsZero() {
		asked = "Last asked " + c.ago(h.LastTry) + "."
	}
	details := func(d ...string) []string {
		if asked != "" {
			d = append(d, asked)
		}
		return d
	}

	// What it answered.
	known := in.Status != nil || in.Told && !errors.Is(in.Err, ErrNoStatus)
	switch {
	case answers && known && f.unheld() && !f.Unheld.IsZero() && h.LastTry.After(f.Unheld):
		// It answered after its lock was seen to be free: it runs, and not with backups.
		s.running, s.noBackups = "yes", true
		row("attention", "Answering, without backups", details()...)
	case answers && known && f.unheld():
		// A hub with backups set up holds its lock while it runs: it stopped since it was asked.
		row("off", "Just stopped", details()...)
	case h.State == "answering":
		s.running = "yes"
		row("live", "Answering", details()...)
	case h.State == "refused":
		s.running = "yes"
		row("attention", "Answering, but it refuses this machine", details("Novad's log on this machine says why.")...)
	}

	restoring := f.Lock == "restore" && f.Alive == "yes"
	if restoring {
		if !answers {
			s.running = "no"
			row("off", "Stopped for a restore")
		}
		s.mending = true
		s.blocked = "The restore command is already running on the hub machine."
		if f.Steps || in.Status.restoring(f) {
			s.rows = append(s.rows, Row{Label: "Restore", Status: "attention", Text: "Running", Details: since(c, f.Since)})
			s.notice = &Notice{Text: "A restore is running. Leave it to finish, then look here again."}
		} else {
			s.rows = append(s.rows, Row{Label: "Restore", Status: "attention", Text: "The restore command is open", Details: since(c, f.Since)})
			s.notice = &Notice{Text: "The restore command is open on the hub machine, and may be waiting for an answer there. The hub cannot start until it ends."}
		}
		return s
	}
	if f.Steps {
		if !answers {
			s.running = "no"
			row("down", "Cannot start", details()...)
		}
		s.mending = true
		d := []string{}
		if in.Status != nil && in.Status.RestoreInProgress != nil {
			d = append(d, "It started "+c.ago(in.Status.RestoreInProgress.StartedAt)+".")
		}
		s.rows = append(s.rows, Row{Label: "Restore", Status: "down", Text: "Interrupted", Details: d})
		s.notice = &Notice{Tone: "critical", Text: "A restore was interrupted, so the hub does not start. Put back what it had moved:", Command: restoreCmd + " --recover", After: "Until then, leave the data folders alone, and any beside them with .replaced- or .restoring- in the name: one may be your only copy."}
		s.blocked = "Put back the interrupted restore first, as said at the top. No other restore starts until then."
		return s
	}
	if answers {
		return s
	}

	if h.State == "not-the-hub" && f.unheld() {
		asked = "Something else answers at its address. " + asked
	}
	asksNothing := h.State == "not-checked" || h.State == "not-tried"
	clear := func(text string) {
		row("down", "Cannot start", details()...)
		s.notice = &Notice{Tone: "critical", Text: text + " Make sure that no hub and no restore is running on this data anywhere, then clear the lock:", Command: restoreCmd + " --clear-lock", After: "It shows what it knows of the lock and asks you to type clear. Then look here again."}
		s.blocked = "Clear the lock first, as said at the top."
	}
	switch {
	case f.Lock == "unreadable":
		clear("A lock on the hub's data does not say who holds it, so the hub does not start.")
	case f.Stuck:
		clear("Something began to take over the lock on the hub's data and did not finish, so the hub does not start.")
	case f.Alive == "unknown" && asksNothing:
		row("off", "Not known", append(details(), "Its data is in use by a process in another container or on another machine, which novad cannot check from here.")...)
	case f.Alive == "unknown":
		who := "a hub"
		if f.Lock == "restore" {
			who = "a restore"
		}
		clear("The hub is not answering, and its data is locked by " + who + " in another container or on another machine, which cannot be checked from here.")
		s.rows[len(s.rows)-1].Text = "Not answering"
	case f.Lock == "hub" && f.Alive == "yes" && asksNothing:
		s.running = "yes"
		row("off", "Running", append(since(c, f.Since), "Whether it answers was not checked.")...)
	case h.State == "not-the-hub" && f.Lock == "hub" && f.Alive == "yes":
		s.running, s.otherKey = "yes", true
		row("down", "Running, but another key answers", append(since(c, f.Since), details()...)...)
		s.notice = &Notice{Tone: "critical", Text: "The hub here is not the one this machine was paired with, or another program answers at its address. If you did not expect that, check that the disk with the hub's data is connected; if it was not, stop the hub, connect the disk and start the hub again. If its data is gone, restore a backup with the steps at the end of this page. If you mean to keep this hub, pair this machine with it again. Stop novad here, then type:", Command: "novad unpair --forget", After: "Then start a pairing on the hub, as when you first paired this machine, run the command it shows, and start novad again. Do the same on your other machines."}
	case f.Lock == "hub" && f.Alive == "yes" && in.Now.Sub(f.Since) < startingFor && f.Since.Sub(in.Now) < time.Minute:
		s.running = "yes"
		row("attention", "Starting", append(since(c, f.Since), details()...)...)
		s.notice = &Notice{Text: "The hub is starting. This usually takes a few seconds."}
	case f.Lock == "hub" && f.Alive == "yes":
		s.running = "unknown"
		row("down", "Running, but not answering", append(since(c, f.Since), details()...)...)
		s.notice = &Notice{Tone: "critical", Text: "The hub is running but does not answer. Stop it (Ctrl-C in its terminal, or stop its service), and start it again the way you usually do.", After: fmt.Sprintf("If it has not ended after half a minute, end its process: kill -9 %d. A new one cannot start before that. Do not restore a backup for this: its data may be fine.", f.PID)}
	case h.State == "not-the-hub" && !f.unheld():
		row("down", "Not answering", details("Something else answers at the hub's address, or the hub's key changed.")...)
		s.notice = &Notice{Tone: "critical", Text: "Something answers at the hub's address, but not with the hub's key. Check that the hub is running there and nothing else is."}
	case f.Lock != "" && in.Status != nil:
		// A hub with backups set up always holds its lock while it runs.
		s.running = "no"
		row("down", "Not running", details()...)
		s.notice = stopped(in, "The hub is not running.")
	case h.State == "not-answering" || h.State == "not-the-hub":
		row("down", "Not answering", details()...)
		s.notice = &Notice{Tone: "critical", Text: "The hub is not answering."}
		if in.Told && !errors.Is(in.Err, ErrNoStatus) {
			s.notice = stopped(in, "The hub is not answering.")
		} else if in.Told {
			s.notice = nil // the notice that its data may be gone says what to do, and starting it is not that
		}
	case h.State == "not-tried":
		row("off", "Not known", details("Novad is about to ask it.")...)
	default:
		row("off", "Not checked", "This novad only shows this page; it does not contact the hub.")
	}
	return s
}

// restoring: the note of a running restore is of the one that holds the lock.
func (st *Status) restoring(f Folder) bool {
	return st != nil && st.RestoreInProgress != nil && st.RestoreInProgress.PID == f.PID && st.RestoreInProgress.StartedAt.Equal(f.Since)
}

func since(c times, t time.Time) []string {
	if t.IsZero() {
		return nil
	}
	return []string{"Since " + c.ago(t) + "."}
}

// --- backups

// repositoryWords: text for the notice, row text, and whether starting over is a way out.
var repositoryWords = map[string]struct {
	row, text string
	startOver bool
}{
	"missing":     {"Not there", "The place your backups go is not there. Is the backup disk connected? Once it is, backups go on by themselves.", true},
	"unreachable": {"Cannot be reached", "The place your backups go cannot be reached. Is the backup disk connected, or the machine it is on running? Once it is, backups go on by themselves.", false},
	"wrong-key":   {"The key does not open it", "The backup key does not open your backups, so nothing can be backed up or restored. Put back the key file the backups were made with.", false},
	"damaged":     {"Damaged", "The place your backups go is damaged. Nothing is being backed up, and older backups may not restore. Check that disk.", false},
	"changed":     {"Not the one Nova used", "Other backups are in the place Nova backs up to. Is the right backup disk connected? Nothing is backed up until it is.", true},
	"older":       {"The newest backups are gone", "The newest backups are gone from the place they were kept: it was emptied, or it is an older copy. Is the right backup disk connected? Nothing is backed up until it is.", true},
}

var codeWords = map[string]string{
	"engine-missing":     "no backup engine is installed",
	"source-missing":     "one of the hub's data folders is not there; is its disk connected?",
	"unavailable":        "the backups could not be reached",
	"permission-denied":  "the backup key does not open the backups",
	"upstream-error":     "the backups are damaged",
	"repository-missing": "the backup disk was not there",
	"repository-changed": "other backups were in their place",
	"repository-older":   "the newest backups were gone from their place",
	"no-snapshot":        "there was no backup to check",
	"enospc":             "the disk is full",
	"disk-full":          "the backup disk is full; make room on it",
	"read-only":          "the backup disk can only be read",
	"no-permission":      "the hub may not write to the backup folder",
	"erofs":              "the disk can only be read",
	"eio":                "the disk has errors",
	"eacces":             "the hub may not read or write a file it needs",
	"eperm":              "the hub may not read or write a file it needs",
	"cleanup-failed":     "an earlier plain copy is in the way",
	"manifest-missing":   "the backup has no list of its files",
	"manifest-invalid":   "the backup's list of its files is damaged",
}

func why(code string) string {
	if w, ok := codeWords[code]; ok {
		return w
	}
	if code == "" {
		return "the reason is not known"
	}
	return "code " + code
}

func proofWhy(p *ProofRun) string {
	switch p.Code {
	case "mismatch":
		return plural(p.Mismatched+p.Missing, "file did not come back as it was.", "files did not come back as they were.")
	case "symbolic-link":
		return "The newest backup holds a symbolic link, which a restore refuses. Replace each link in the hub's data with the file it points at, then back up again."
	case "special-file":
		return "The newest backup holds a pipe, socket or device, which a restore refuses. Remove it from the hub's data, then back up again."
	}
	return "It could not run: " + why(p.Code) + "."
}

func clockWrong(st *Status, now time.Time) bool {
	ahead := func(t time.Time) bool { return t.Sub(now) > clockSlack }
	return ahead(st.UpdatedAt) || st.LastBackup != nil && ahead(st.LastBackup.FinishedAt) || st.LastProof != nil && ahead(st.LastProof.FinishedAt) || st.ProvenSnapshot != nil && ahead(st.ProvenSnapshot.ProvenAt)
}

func proofOverdue(st *Status, now time.Time) bool {
	return st.ProofStaleAt != nil && now.After(*st.ProofStaleAt)
}

// backupNotice is what is wrong with the backups, judged by novad's clock, in
// the order of the hub's own health (core/backup/service.ts health(), the
// table in docs/plans/phase1-backup-restore.md); nil when nothing is.
func backupNotice(st *Status, hub hubState, c times) *Notice {
	bad := func(text string) *Notice { return &Notice{Tone: "critical", Text: text} }
	b := st.LastBackup
	switch {
	case st.Engine == "missing":
		return bad("Nothing is being backed up: backups are set up, but no backup engine is installed.")
	case st.Repository != nil && st.Repository.State != "ready":
		w := repositoryWords[st.Repository.State]
		n := bad(w.text)
		if w.startOver && !hub.mending {
			n.Text += " Only if that disk is gone for good, stop the hub and start over:"
			n.Command = restoreCmd + " --use-repository"
			n.After = "It says what it found and asks before it changes anything."
			if st.Repository.State != "missing" {
				n.Text = w.text + " If it is the right disk, and this machine was wiped and its hub started without that disk: stop the hub, restore them first with the steps at the end of this page, then take them up again:"
			}
		}
		return n
	case hub.running == "yes" && statusOld(st, c.now):
		return bad("The hub is running, but has not saved how the backups stand since " + c.ago(st.UpdatedAt) + ". The disk it saves that on may be full. What is below may no longer be true.")
	case st.RestoreOnly:
		return nil // only a restore ran here: the hub's notice says what to do
	case fromBefore(st) != nil:
		n := bad("The hub started without its data on " + c.ago(st.StartedEmpty.At) + ", and " + plural(*st.StartedEmpty.Earlier, "backup", "backups") + " from before are there, the newest of " + c.at(fromBefore(st).Time) + ". Is the disk with its data connected? If not, stop the hub if it runs, connect the disk and start the hub again. Only if the data is gone, restore that backup:")
		if hub.mending {
			return bad("The hub started without its data on " + c.ago(st.StartedEmpty.At) + ".")
		}
		n.Command = restoreCmd + " --snapshot " + fromBefore(st).ID
		n.After = "Backups made since hold only what the hub has had since. No backup is removed meanwhile. If the hub is right as it is, stop it and run the restore command with --use-repository."
		return n
	case b == nil && *st.Snapshots > 0 && didRestore(st):
		return &Notice{Text: "No backup has been made since the restore. The hub makes the next one by itself."}
	case b == nil && *st.Snapshots > 0:
		return bad("No backup has been made from here yet.")
	case b == nil:
		return bad("No backup has been made yet.")
	case b.Outcome == "failed":
		return bad("The last backup failed: " + why(b.Code) + ". Anything newer than the backups kept is not backed up.")
	case clockWrong(st, c.now):
		return bad("Something here is dated in the future, so this machine's clock is or was wrong. Whether a backup is overdue cannot be told until the clock is right and the next backup has run.")
	case c.now.Sub(b.FinishedAt) > backupStaleAfter:
		return bad("The last backup is from " + c.ago(b.FinishedAt) + ". Anything newer is not backed up.")
	case backAgain(st) != nil:
		return &Notice{Text: "The hub's data is back, but no backup has been made of it since. The newest of it is from " + c.at(backAgain(st).Time) + ". The hub makes the next one by itself."}
	case b.Links > 0:
		return bad("A restore would refuse the newest backup: the hub's data holds " + plural(b.Links, "symbolic link", "symbolic links") + ". Replace each with the file it points at, then back up again.")
	case st.LastProof != nil && st.LastProof.Outcome == "failed":
		return bad("The newest backup did not pass its test restore. " + proofWhy(st.LastProof))
	case proofOverdue(st, c.now):
		return bad("The test restore is overdue: nothing has shown lately that your backups can be restored.")
	case len(st.Leftovers) > 0:
		return bad("Plain copies of your data were left on the hub machine and could not be removed. Deleting something in Nova does not reach them.")
	case st.Newer:
		return &Notice{Text: "A newer Nova wrote this than this novad knows, so something may be wrong that is not shown here. Update novad on this machine."}
	}
	return nil
}

func backupRows(in Input, hub hubState, c times) []Row {
	st, now := in.Status, in.Now
	var rows []Row
	add := func(r Row) { rows = append(rows, r) }

	if st.RestoreOnly {
		kept := Row{Label: "Backups", Status: "off", Text: "Not known"}
		if *st.Snapshots > 0 {
			kept.Label, kept.Text = "Kept", plural(*st.Snapshots, "backup", "backups")
			if st.LatestSnapshot != nil {
				kept.Details = []string{"The newest is from " + c.at(st.LatestSnapshot.Time) + "."}
			}
		}
		add(kept)
		if st.LastRestore != nil {
			add(restoreRow(st.LastRestore, hub, c))
		}
		return rows
	}

	switch b := st.LastBackup; {
	case b == nil && didRestore(st):
		add(Row{Label: "Last backup", Status: "off", Text: "None since the restore"})
	case b == nil:
		add(Row{Label: "Last backup", Status: "off", Text: "None yet"})
	case b.Outcome == "failed":
		add(Row{Label: "Last backup", Status: "down", Text: "Failed " + c.ago(b.FinishedAt), Details: []string{"Reason: " + why(b.Code) + "."}})
	default:
		status := "live"
		if now.Sub(b.FinishedAt) > backupStaleAfter || clockWrong(st, now) {
			status = "attention"
		}
		add(Row{Label: "Last backup", Status: status, Text: c.ago(b.FinishedAt), Details: []string{plural(b.Files, "file", "files") + ", " + size(b.Bytes) + "."}})
	}

	switch p := st.LastProof; {
	case p != nil && p.Outcome == "failed":
		add(Row{Label: "Test restore", Status: "down", Text: "Failed " + c.ago(p.FinishedAt), Details: []string{proofWhy(p)}})
	case proofOverdue(st, now):
		text := "Overdue: none has passed yet"
		if st.ProvenSnapshot != nil {
			text = "Overdue: last passed " + c.ago(st.ProvenSnapshot.ProvenAt)
		}
		add(Row{Label: "Test restore", Status: "attention", Text: text})
	case p == nil:
		add(Row{Label: "Test restore", Status: "off", Text: "Not run yet"})
	default:
		d := []string{plural(p.CheckedFiles, "file came back as it was.", "files came back as they were.")}
		if u := st.UnprovenSnapshots; u != nil && *u > 0 {
			d = append(d, plural(*u, "backup since then is", "backups since then are")+" not tested yet.")
		}
		add(Row{Label: "Test restore", Status: "live", Text: "Passed " + c.ago(p.FinishedAt), Details: d})
	}

	kept := Row{Label: "Kept", Status: "off", Text: plural(*st.Snapshots, "backup", "backups")}
	if *st.Snapshots > 0 {
		kept.Status = "live"
	}
	if st.LatestSnapshot != nil {
		kept.Details = append(kept.Details, "The newest is from "+c.at(st.LatestSnapshot.Time)+".")
	}
	if r := st.Repository; r != nil {
		if r.State == "ready" {
			kept.Details = append(kept.Details, "Last looked at "+c.ago(r.CheckedAt)+".")
			if r.CreatedAt != nil && now.Sub(*r.CreatedAt) < newRepository {
				kept.Status = "attention"
				kept.Details = append(kept.Details, "Nova began a new, empty set of backups on "+c.at(*r.CreatedAt)+". If you had backups before that, check that the right backup disk is connected.")
			}
		} else {
			kept.Label, kept.Status, kept.Text = "Where kept", "down", repositoryWords[r.State].row
			kept.Details = []string{"Found " + c.ago(r.CheckedAt) + "."}
			if *st.Snapshots > 0 {
				kept.Details = append(kept.Details, plural(*st.Snapshots, "backup was", "backups were")+" there when the hub could last list them.")
			}
		}
	}
	add(kept)

	next := Row{Label: "Next", Status: "off"}
	switch {
	case st.Engine == "missing":
		next.Text = "None: no backup engine is installed"
	case hub.running == "no":
		next.Text = "None until the hub runs again"
	case hub.running == "yes" && st.NextBackupAt != nil && st.NextBackupAt.After(now):
		next.Text = "Backup " + c.at(*st.NextBackupAt)
		if st.NextProofAt != nil && st.NextProofAt.After(now) {
			next.Text += ", test restore " + c.at(*st.NextProofAt)
		}
	default:
		next.Text = "Every night at " + st.Schedule.BackupAt + " while the hub runs, test restore at " + st.Schedule.ProofAt
	}
	add(next)

	if len(st.Leftovers) > 0 {
		add(Row{Label: "Left behind", Status: "attention", Text: "Plain copies of your data", Details: leftoverDetails(st.Leftovers)})
	}
	if f := st.ReplacedFolders; len(f) > 0 {
		oldest := f[0].Since
		for _, x := range f {
			if x.Since.Before(oldest) {
				oldest = x.Since
			}
		}
		r := Row{Label: "Set aside", Status: "attention", Text: plural(len(f), "folder a restore replaced is", "folders a restore replaced are") + " still kept",
			Details: []string{"The oldest since " + c.ago(oldest) + ". Deleting something in Nova does not reach them."}}
		if !hub.mending {
			r.Details = append(r.Details, "Once you are sure you do not need them, stop the hub and remove them for good:")
			r.Command = restoreCmd + " --remove-replaced"
		}
		add(r)
	}
	if st.LastRestore != nil {
		add(restoreRow(st.LastRestore, hub, c))
	}
	return rows
}

func leftoverDetails(left []string) []string {
	where := map[string]string{
		"proof-scratch":   "proof-scratch in the hub's backup state folder",
		"meta":            "meta in the hub's backup state folder",
		"restore-staging": "folders named restore-... in the hub's backup state folder",
		"restoring-copy":  "a folder with .restoring- in its name, beside one of the hub's data folders",
	}
	var out []string
	for _, l := range left {
		if w, ok := where[l]; ok {
			out = append(out, upper(w)+".")
		}
	}
	return append(out, "With the hub stopped, remove them by hand, once you have checked that no disk is mounted inside.")
}

func restoreRow(r *RestoreRun, hub hubState, c times) Row {
	again := restoreCmd
	if r.SnapshotID != "" {
		again += " --snapshot " + r.SnapshotID
	}
	row := Row{Label: "Last restore"}
	say := func(s string) { row.Details = append(row.Details, s) }
	if r.Outcome == "failed" {
		row.Status, row.Text = "down", "Refused "+c.ago(r.At)
		if hub.mending {
			row.Text = "Not finished " + c.ago(r.At)
			return row
		}
		switch r.Code {
		case "interrupted":
			row.Status, row.Text = "attention", "Interrupted, then put back "+c.ago(r.At)
		case "newer-unread":
			say("Nothing was changed. What you deleted since that backup could not all be read, so something could have come back.")
			say("Run it again: it names what it cannot read, so you can mend that first.")
			say("Only if you know you deleted nothing there, add --accept-unread-newer at the end. It lists what may come back and asks first.")
			row.Command = again
		case "unverified":
			say("Nothing was changed. That backup could not be checked in full. Look for another one:")
			row.Command = restoreCmd + " --list"
			row.Note = "If no other will do, run the restore with --accept-unverified at the end: it restores that backup unchecked."
		case "mismatch", "symbolic-link", "special-file", "upstream-error":
			say("Nothing was changed. That backup is not whole, or holds something a restore does not put back. Choose an older one:")
			row.Command = restoreCmd + " --list"
		case "put-back-incomplete":
			row.Text = "Failed " + c.ago(r.At)
			say("Not every folder could be put back as it was. Look at the hub's data folders, and those beside them with .replaced- in the name, before you start the hub.")
		case "conflict":
			say("Nothing was changed. Something was in the way, such as a disk mounted inside a data folder. Run it again: it says what.")
			row.Command = again
		default:
			row.Text = "Failed " + c.ago(r.At)
			say("Reason: " + why(r.Code) + ".")
		}
		return row
	}

	row.Status, row.Text = "live", "Done "+c.ago(r.At)
	unread := r.UnreadNewerSnapshots > 0 || len(r.UnreadFolders) > 0
	if unread {
		row.Status = "attention"
		say("Some of what you deleted or unpaired since that backup may have come back: not all the records of it could be read. Check, and delete or unpair it again.")
	}
	stay := func(n int, one, many string) {
		if n > 0 {
			say(plural(n, one, many) + ".")
		}
	}
	stay(r.HiddenMemories, "memory you deleted since that backup stays deleted", "memories you deleted since that backup stay deleted")
	stay(r.DroppedMessages, "message you deleted since stays deleted", "messages you deleted since stay deleted")
	stay(r.RemovedDevices, "machine you unpaired since stays unpaired", "machines you unpaired since stay unpaired")
	stay(r.ReturnedMemories, "memory file removed by hand since came back. To remove it for good, delete it in Nova", "memory files removed by hand since came back. To remove one for good, delete it in Nova")
	stay(r.UnreadableDeletions, "memory stays hidden, because the record of its deletion cannot be read", "memories stay hidden, because the records of their deletion cannot be read")
	if r.Unverified > 0 {
		row.Status = "attention"
		say(plural(r.Unverified, "file was", "files were") + " restored unchecked, as you chose.")
	} else if r.Code == "unverified-manifest" {
		row.Status = "attention"
		say("It was restored unchecked, as you chose.")
	}
	for _, f := range []struct{ what, state string }{{"hub config", r.HubConfig}, {"SOUL file", r.SoulFile}} {
		switch f.state {
		case "put-back":
			say("The " + f.what + " from that backup was put back; yours is kept beside it.")
		case "kept":
			say("The " + f.what + " from that backup was not put back. It is under restored in the hub's backup state folder, to compare.")
		}
	}
	return row
}

func upper(s string) string {
	if s == "" {
		return s
	}
	return string(s[0]-'a'+'A') + s[1:]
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
	return plural(int(b), "byte", "bytes")
}
