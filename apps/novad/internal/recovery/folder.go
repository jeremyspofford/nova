package recovery

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Folder is what the hub's backup state folder says besides the status file:
// who holds the data (data.lock, core/backup/lock.ts) and whether a restore
// was interrupted (restore-in-progress.json, core/backup/restore.ts). The
// status file alone cannot say either: the hub or the restore may have died
// before it could write it. Novad only reads these files.
type Folder struct {
	// Lock: "free", "hub", "restore", "unreadable" (it does not say who holds
	// it), or "" when novad may not look (it runs as another user than the hub).
	Lock string
	// Alive, of a hub or restore lock: "yes", "dead", or "unknown" (it ran in
	// another container or on another machine).
	Alive string
	// PID of the process that took the lock.
	PID int
	// Unheld is when this novad first saw that nothing running holds the lock
	// (zero: something does, or it was not looked at before).
	Unheld time.Time
	// Changed is when a file was last made or removed in the folder, which a hub
	// with backups does whenever it starts, stops or saves its status.
	Changed time.Time
	// Since the lock was taken (zero: not known).
	Since time.Time
	// Steps: the journal of steps of a restore that has not ended is there.
	// With no restore running, it was interrupted.
	Steps bool
	// Stuck: a process began to take over a dead lock and whether it still
	// runs cannot be told.
	Stuck bool
}

type lockInfo struct {
	Holder      string    `json:"holder"`
	PID         int       `json:"pid"`
	Token       string    `json:"token"`
	StartedAt   time.Time `json:"startedAt"`
	ProcStart   *string   `json:"procStart"`
	BootID      *string   `json:"bootId"`
	MachineID   *string   `json:"machineId"`
	Hostname    *string   `json:"hostname"`
	PidNs       *string   `json:"pidNs"`
	ContainerID *string   `json:"containerId"`
}

// ReadFolder looks at the backup state folder.
func ReadFolder(dir string) Folder {
	var f Folder
	if _, err := os.Lstat(filepath.Join(dir, "restore-in-progress.json")); err == nil {
		f.Steps = true
	}
	if st, err := os.Stat(dir); err == nil {
		f.Changed = st.ModTime()
	}
	f.Lock, f.Alive, f.Since, f.PID = readLock(filepath.Join(dir, "data.lock"))
	if f.Lock == "free" || f.Lock == "" || f.Alive == "yes" {
		return f
	}
	takers, _ := filepath.Glob(filepath.Join(globEscape(dir), "data.lock.takeover-*"))
	for _, t := range takers {
		if strings.HasSuffix(t, ".tmp") {
			continue
		}
		if kind, alive, _, _ := readLock(t); kind == "unreadable" || alive == "unknown" {
			f.Stuck = true
		}
	}
	return f
}

// unheld: nothing that runs holds the hub's data.
func (f Folder) unheld() bool { return f.Lock == "free" || f.Alive == "dead" }

var globRe = regexp.MustCompile(`[*?\[\\]`)

func globEscape(p string) string { return globRe.ReplaceAllString(p, `\$0`) }

func readLock(file string) (kind, alive string, since time.Time, pid int) {
	raw, err := readSmall(file, 64<<10)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return "free", "", time.Time{}, 0
	case errors.Is(err, os.ErrPermission):
		return "", "", time.Time{}, 0
	}
	var i lockInfo
	if err != nil || json.Unmarshal(raw, &i) != nil || !oneOf(i.Holder, "hub", "restore") || i.PID < 1 || i.Token == "" {
		return "unreadable", "", time.Time{}, 0
	}
	return i.Holder, i.alive(thisPlace()), i.StartedAt, i.PID
}

// place is where this process runs (lock.ts lockIdentity).
type place struct{ bootID, machineID, hostname, pidNs, containerID *string }

var containerRe = regexp.MustCompile(`(?:docker|libpod|cri-containerd|containers)[-/]([0-9a-f]{64})`)

func thisPlace() place {
	read := func(file string) *string {
		b, err := os.ReadFile(file)
		if s := strings.TrimSpace(string(b)); err == nil && s != "" {
			return &s
		}
		return nil
	}
	p := place{bootID: read("/proc/sys/kernel/random/boot_id"), machineID: read("/etc/machine-id")}
	if h, err := os.Hostname(); err == nil {
		p.hostname = &h
	}
	if ns, err := os.Readlink("/proc/self/ns/pid"); err == nil {
		p.pidNs = &ns
	}
	for _, f := range []string{"/proc/self/cgroup", "/proc/self/mountinfo"} {
		if t := read(f); t != nil && p.containerID == nil {
			if m := containerRe.FindStringSubmatch(*t); m != nil {
				p.containerID = &m[1]
			}
		}
	}
	return p
}

func same(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }

// alive follows lock.ts liveness(): dead only when that is certain.
func (i lockInfo) alive(here place) string {
	if i.BootID != nil && here.bootID != nil && *i.BootID != *here.bootID && i.MachineID != nil && same(i.MachineID, here.machineID) {
		return "dead" // this machine restarted since
	}
	if !same(i.Hostname, here.hostname) || !same(i.PidNs, here.pidNs) || !same(i.ContainerID, here.containerID) || !same(i.BootID, here.bootID) {
		return "unknown"
	}
	if a := pidRuns(i.PID); a != "yes" {
		return a
	}
	if i.ProcStart != nil {
		now := procStart(i.PID)
		if now == "" && here.bootID != nil || now != "" && now != *i.ProcStart {
			return "dead" // gone, or its pid is another program's now
		}
	}
	return "yes"
}

// procStart is when a process started (clock ticks since boot, /proc/<pid>/stat field 22); "" when not told.
func procStart(pid int) string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return ""
	}
	// The command name (field 2) is in parentheses and may hold spaces.
	s := string(b)
	fields := strings.Split(s[min(strings.LastIndex(s, ")")+2, len(s)):], " ")
	if len(fields) < 20 {
		return ""
	}
	return fields[19]
}
