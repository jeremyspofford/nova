package seats

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"time"
	"unicode/utf8"
)

// Runner turns the hub's commands into turns of allowed seats and reports
// their events through Emit, numbered per turn. One turn per seat at a time.
//
// Logging: seat ids, turn ids, project ids and codes only. Never the prompt,
// the reply, the CLI's arguments' values from the allow-list paths, or its
// standard error.
type Runner struct {
	Config *Config
	Host   Host
	// Emit receives every event, in order per turn. It must not block for long.
	Emit func(Event)
	Log  func(format string, args ...any)
	Now  func() time.Time
	// StopGrace is how long a stopped (or finished) CLI gets after SIGINT before it is killed. Default 3 s.
	StopGrace time.Duration
	// ProblemFor is how long a failed CLI is offered as unavailable. Default 60 s.
	// A CLI that is not signed in stays unavailable until its sign-in probe
	// (Driver.AuthProbeArgs) succeeds, tried every AuthProbeEvery.
	ProblemFor time.Duration
	// AuthProbeEvery is how often a not-signed-in seat's sign-in probe runs. Default 60 s.
	AuthProbeEvery time.Duration
	// CLIProbe runs a CLI's sign-in probe; a nil error means signed in.
	// Default RunCLI in ProbeDir (the same child-process runner as the version check).
	CLIProbe func(ctx context.Context, command string, args []string) (string, error)
	// OutputGrace is how long a CLI that has closed its output may keep
	// running before its group is killed and the turn ends (cli-failed). Default 5 s.
	OutputGrace time.Duration
	// DefaultLimit is how long a usage limit without a reset time lasts. Default 1 hour.
	DefaultLimit time.Duration
	// MaxLine bounds one line of a CLI's output; a longer line fails the turn
	// (output-too-long). Default 64 MiB.
	MaxLine int
	// CLIVersion runs a CLI's version command and returns its output. Default
	// RunCLI in ProbeDir (a child process with ChildEnv, 10 s at most).
	CLIVersion func(ctx context.Context, command string, args []string) (string, error)
	// ProbeDir is the folder the version check and the sign-in probe run in:
	// novad's own <state dir>/cli-probe, never a shared folder such as /tmp,
	// where anyone could plant a .claude/settings.json the CLI would read.
	// RunCLI creates it 0700 and refuses it unless it is a folder (not a
	// link) only this user can write. Empty: neither runs, so every seat is
	// offered as cli-unsupported.
	ProbeDir string

	mu       sync.Mutex
	turns    map[string]*turn
	seen     map[string]time.Time
	limited  map[string]time.Time
	problem  map[string]problemMark
	versions map[string]versionMark
	wg       sync.WaitGroup
}

// versionMark is what a seat's CLI said its version was, for the file as it
// was then (path after links, size, modification time).
type versionMark struct {
	key     string
	version Version
	ok      bool
}

// problemMark: the seat is offered as unavailable with code until then; a
// not-signed-in mark has no end, only the time of its next sign-in probe.
type problemMark struct {
	code    string
	until   time.Time
	probeAt time.Time
}

func (p problemMark) active(now time.Time) bool {
	return p.code == CodeNotSignedIn || p.until.After(now)
}

type turn struct {
	id     string
	seatID string
	seq    int
	ended  bool
	stop   chan struct{}
	once   sync.Once
}

func (r *Runner) init() {
	if r.turns == nil {
		r.turns, r.seen, r.limited, r.problem = map[string]*turn{}, map[string]time.Time{}, map[string]time.Time{}, map[string]problemMark{}
		r.versions = map[string]versionMark{}
	}
	if r.MaxLine == 0 {
		r.MaxLine = 64 << 20
	}
	if r.CLIVersion == nil {
		r.CLIVersion = r.runInProbeDir
	}
	if r.CLIProbe == nil {
		r.CLIProbe = r.runInProbeDir
	}
	if r.AuthProbeEvery == 0 {
		r.AuthProbeEvery = time.Minute
	}
	if r.Now == nil {
		r.Now = time.Now
	}
	if r.Log == nil {
		r.Log = func(string, ...any) {}
	}
	if r.StopGrace == 0 {
		r.StopGrace = 3 * time.Second
	}
	if r.ProblemFor == 0 {
		r.ProblemFor = time.Minute
	}
	if r.DefaultLimit == 0 {
		r.DefaultLimit = time.Hour
	}
}

// Offers is what this machine offers the hub now, seat by seat.
func (r *Runner) Offers() []Offer {
	r.mu.Lock()
	r.init()
	r.mu.Unlock()
	// The CLI checks (files, version) run without the lock: a version check starts the CLI.
	cli := make(map[string]string, len(r.Config.Seats))
	for _, s := range r.Config.Seats {
		cli[s.ID] = r.cliProblem(s)
	}
	r.probeSignIn(cli)
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.Now()
	out := make([]Offer, 0, len(r.Config.Seats))
	for _, s := range r.Config.Seats {
		o := Offer{SeatID: s.ID, Agent: s.Agent, Projects: s.ProjectIDs(), State: "available"}
		if _, ok := Drivers[s.Agent]; !ok {
			o.State, o.Problem = "unavailable", "unsupported-agent"
		} else if p := cli[s.ID]; p != "" {
			o.State, o.Problem = "unavailable", p
		} else if until, ok := r.limited[s.ID]; ok && until.After(now) {
			o.State, o.Until = "usage-limited", until.UTC().Format(time.RFC3339)
		} else if p, ok := r.problem[s.ID]; ok && p.active(now) {
			o.State, o.Problem = "unavailable", p.code
		}
		out = append(out, o)
	}
	return out
}

// probeSignIn runs the sign-in probe of each seat offered as not signed in
// whose probe is due (and whose CLI novad may run): a zero exit clears the
// mark. Runs without the lock; the next probe time is set before it runs.
func (r *Runner) probeSignIn(cli map[string]string) {
	r.mu.Lock()
	now := r.Now()
	var due []SeatConfig
	for _, s := range r.Config.Seats {
		p, ok := r.problem[s.ID]
		if !ok || p.code != CodeNotSignedIn || now.Before(p.probeAt) || cli[s.ID] != "" {
			continue
		}
		p.probeAt = now.Add(r.AuthProbeEvery)
		r.problem[s.ID] = p
		due = append(due, s)
	}
	r.mu.Unlock()
	for _, s := range due {
		driver, ok := Drivers[s.Agent]
		if !ok {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_, err := r.CLIProbe(ctx, s.Command, driver.AuthProbeArgs())
		cancel()
		if err != nil {
			r.Log("seats: %s: the CLI is still not signed in", s.ID)
			continue
		}
		r.mu.Lock()
		if p, ok := r.problem[s.ID]; ok && p.code == CodeNotSignedIn {
			delete(r.problem, s.ID)
		}
		r.mu.Unlock()
		r.Log("seats: %s: the CLI is signed in again", s.ID)
	}
}

// cliProblem is "" when novad may run the seat's CLI now, or the code that
// says why not: cli-missing, cli-unsafe, or cli-unsupported (its version is
// below the driver's minimum or could not be read). The version is asked once
// per CLI file (path after links, size, modification time).
func (r *Runner) cliProblem(s SeatConfig) string {
	driver, ok := Drivers[s.Agent]
	if !ok {
		return ""
	}
	if p := commandProblem(s.Command); p != "" {
		return p
	}
	key := fileKey(s.Command)
	r.mu.Lock()
	mark, cached := r.versions[s.ID]
	r.mu.Unlock()
	if !cached || mark.key != key {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		out, err := r.CLIVersion(ctx, s.Command, driver.VersionArgs())
		cancel()
		mark = versionMark{key: key}
		if err == nil {
			mark.version, mark.ok = ParseVersion(out)
		}
		min := driver.MinVersion()
		switch {
		case !mark.ok:
			r.Log("seats: %s: the CLI's version could not be read; not driving it (cli-unsupported, minimum %s)", s.ID, min)
		case !mark.version.AtLeast(min):
			r.Log("seats: %s: the CLI is version %s, older than %s; not driving it (cli-unsupported)", s.ID, mark.version, min)
		default:
			r.Log("seats: %s: the CLI is version %s (minimum %s)", s.ID, mark.version, min)
		}
		if err == nil {
			// Kept only when the CLI answered: a run that failed (a hang, a busy machine) is tried again next time.
			r.mu.Lock()
			r.versions[s.ID] = mark
			r.mu.Unlock()
		}
	}
	if !mark.ok || !mark.version.AtLeast(driver.MinVersion()) {
		return CodeCLIUnsupported
	}
	return ""
}

func fileKey(path string) string {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	st, err := os.Stat(real)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%s|%d|%d", real, st.Size(), st.ModTime().UnixNano())
}

func (r *Runner) runInProbeDir(ctx context.Context, command string, args []string) (string, error) {
	return RunCLI(ctx, r.ProbeDir, command, args)
}

// RunCLI runs command with args (a version query or a sign-in probe) in dir
// and returns the first 4 KiB of its standard output. Same environment and
// process group as a turn; killed after ctx ends. dir must pass privateDir.
func RunCLI(ctx context.Context, dir, command string, args []string) (string, error) {
	if err := privateDir(dir); err != nil {
		return "", err
	}
	cmd := exec.Command(command, args...)
	cmd.Env = ChildEnv(os.Environ())
	cmd.Dir = dir
	cmd.WaitDelay = time.Second
	setGroup(cmd)
	var out limitedBuffer
	out.max = 4096
	cmd.Stdout = &out
	if err := cmd.Start(); err != nil {
		return "", err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		kill(cmd)
		return out.String(), err
	case <-ctx.Done():
		kill(cmd)
		<-done
		return "", ctx.Err()
	}
}

// privateDir creates dir (0700) if it is missing and checks that it is an
// absolute path to a folder, not a link, owned by this user and not open to
// group or others, in a folder (after links) that only this user or root can
// write: a CLI run there reads no settings file anyone else planted.
func privateDir(dir string) error {
	if dir == "" || !filepath.IsAbs(dir) {
		return fmt.Errorf("no private folder to run the CLI in (%q)", dir)
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return fmt.Errorf("%s is not a folder", dir)
	}
	if !ownedBySelf(st, false) || st.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%s is not private to this user (mode %o)", dir, st.Mode().Perm())
	}
	parent, err := os.Stat(filepath.Dir(dir))
	if err != nil {
		return err
	}
	if !ownedBySelf(parent, true) || parent.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s can be written by group or others", filepath.Dir(dir))
	}
	return nil
}

type limitedBuffer struct {
	buf []byte
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.max - len(b.buf); room > 0 {
		if len(p) > room {
			b.buf = append(b.buf, p[:room]...)
		} else {
			b.buf = append(b.buf, p...)
		}
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string { return string(b.buf) }

// Running is the turns running now (at most 64), sorted. A turn whose end
// has been sent is not running, even while its CLI is still being stopped.
func (r *Runner) Running() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	out := make([]string, 0, len(r.turns))
	for id, t := range r.turns {
		if !t.ended {
			out = append(out, id)
		}
	}
	sort.Strings(out)
	if len(out) > maxRunningListed {
		out = out[:maxRunningListed]
	}
	return out
}

// Handle carries out one command from the hub.
func (r *Runner) Handle(ctx context.Context, c Command) {
	switch c.Kind {
	case "stop-turn":
		r.Stop(c.TurnID)
	case "start-turn":
		r.start(ctx, c)
	}
}

// Stop stops a running turn (SIGINT, then SIGKILL after StopGrace). Its end is
// sent here, so a start-turn that comes right after finds the seat free.
func (r *Runner) Stop(turnID string) {
	r.mu.Lock()
	t := r.turns[turnID]
	r.mu.Unlock()
	if t != nil {
		r.Log("seats: stopping turn %s on %s", t.id, t.seatID)
		r.emit(t, Event{Type: "failed", Code: CodeStopped})
		t.once.Do(func() { close(t.stop) })
	}
}

// StopAll stops every running turn.
func (r *Runner) StopAll() {
	for _, id := range r.Running() {
		r.Stop(id)
	}
}

func (r *Runner) start(ctx context.Context, c Command) {
	r.mu.Lock()
	r.init()
	now := r.Now()
	for id, at := range r.seen {
		if now.Sub(at) > time.Hour {
			delete(r.seen, id)
		}
	}
	if _, ok := r.seen[c.TurnID]; ok {
		r.mu.Unlock()
		return // sent again (at least once): already handled
	}
	r.seen[c.TurnID] = now
	t := &turn{id: c.TurnID, seatID: c.SeatID, stop: make(chan struct{})}
	seat, ok := r.Config.Seat(c.SeatID)
	dir := ""
	if ok {
		dir, ok = seat.Projects[c.Project]
	}
	_, hasDriver := Drivers[seat.Agent]
	// A turn whose end has been sent no longer holds its seat: its CLI is
	// stopped (and its group killed) in the background.
	busy := false
	for _, other := range r.turns {
		if other.seatID == c.SeatID && !other.ended {
			busy = true
		}
	}
	if ok && hasDriver && !busy && c.Prompt != "" && len(c.Prompt) <= 4*maxPromptLength {
		r.turns[t.id] = t
	}
	r.mu.Unlock()

	switch {
	case !ok:
		r.Log("seats: refused turn %s: seat or project not in this machine's seat list", c.TurnID)
		r.emit(t, Event{Type: "failed", Code: CodeRefused})
	case !hasDriver:
		r.Log("seats: refused turn %s on %s: no driver for agent %s", c.TurnID, c.SeatID, seat.Agent)
		r.emit(t, Event{Type: "failed", Code: CodeRefused})
	case busy:
		r.Log("seats: turn %s on %s: busy with another turn", c.TurnID, c.SeatID)
		r.emit(t, Event{Type: "failed", Code: CodeBusy})
	case c.Prompt == "" || len(c.Prompt) > 4*maxPromptLength:
		r.emit(t, Event{Type: "failed", Code: CodeRefused})
	default:
		r.Log("seats: turn %s on %s in project %s started", c.TurnID, c.SeatID, c.Project)
		r.wg.Add(1)
		go func() {
			defer r.wg.Done()
			r.run(ctx, t, seat, dir, c.Prompt)
		}()
	}
}

// Wait waits up to d for every turn's goroutine to finish (after StopAll, so
// their final events have been emitted). It reports whether they all did.
func (r *Runner) Wait(d time.Duration) bool {
	done := make(chan struct{})
	go func() { r.wg.Wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

// emit makes the event fit the schema, numbers it for its turn and hands it
// on; nothing follows a terminal event. An event that cannot be made to fit
// is dropped before it takes a number (so the hub sees no gap). The last
// number a turn may use goes to a terminal output-too-long.
func (r *Runner) emit(t *turn, e Event) {
	r.mu.Lock()
	if t.ended {
		r.mu.Unlock()
		return
	}
	e, ok := e.clean(r.Now())
	if !ok {
		r.mu.Unlock()
		return
	}
	if t.seq >= maxSeq && !e.Terminal() {
		e = Event{Type: "failed", Code: CodeOutputTooLong}
	}
	e.TurnID = t.id
	e.Seq = t.seq
	t.seq++
	if e.Terminal() {
		t.ended = true
		r.mark(t.seatID, e)
	}
	r.mu.Unlock()
	r.Emit(e)
}

// mark records what a turn's end says about its seat. Called with mu held.
func (r *Runner) mark(seatID string, e Event) {
	now := r.Now()
	switch {
	case e.Type == "usage-limited":
		until := now.Add(r.DefaultLimit)
		if t, err := time.Parse(time.RFC3339, e.Until); err == nil && t.After(now) {
			until = t
		}
		r.limited[seatID] = until
		r.Log("seats: %s hit its usage limit; free again at %s", seatID, until.UTC().Format(time.RFC3339))
	case e.Type == "failed" && e.Code == CodeNotSignedIn:
		// Until a sign-in probe succeeds (Offers), not for a fixed time.
		r.problem[seatID] = problemMark{code: CodeNotSignedIn, probeAt: now.Add(r.AuthProbeEvery)}
		r.Log("seats: %s: the CLI is not signed in; offered as unavailable until it is", seatID)
	case e.Type == "failed" && (e.Code == CodeCLIFailed || e.Code == CodeCLIMissing || e.Code == CodeBadOutput):
		code := e.Code
		if code == CodeBadOutput {
			code = CodeCLIFailed
		}
		r.problem[seatID] = problemMark{code: code, until: now.Add(r.ProblemFor)}
	case e.Type == "done":
		delete(r.problem, seatID)
	}
}

func (r *Runner) emitText(t *turn, text string) {
	for text != "" {
		n := len(text)
		if utf8.RuneCountInString(text) > maxTextPerEvent/4 {
			n = 0
			for i := 0; i < maxTextPerEvent/4; i++ {
				_, size := utf8.DecodeRuneInString(text[n:])
				n += size
			}
		}
		r.emit(t, Event{Type: "text", Text: text[:n]})
		text = text[n:]
	}
}

func (r *Runner) outputGrace() time.Duration {
	if r.OutputGrace > 0 {
		return r.OutputGrace
	}
	return 5 * time.Second
}

func (r *Runner) ended(t *turn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return t.ended
}

// run runs one turn. However it ends (a terminal event, a stop, a timeout,
// novad stopping, the CLI exiting or closing its output; a CLI that closes its
// output and keeps running is killed after OutputGrace), the turn's process
// group is killed once the CLI has exited, so nothing it started outlives the
// turn; and nothing here waits on the CLI's output or exit without also
// watching stop, the timeout and ctx.
func (r *Runner) run(ctx context.Context, t *turn, seat SeatConfig, dir, prompt string) {
	defer func() {
		r.mu.Lock()
		delete(r.turns, t.id)
		r.mu.Unlock()
	}()
	driver := Drivers[seat.Agent]
	if p := r.cliProblem(seat); p != "" {
		r.Log("seats: turn %s on %s: not starting the CLI (%s)", t.id, seat.ID, p)
		r.emit(t, Event{Type: "failed", Code: p})
		return
	}
	proc, err := r.Host.Start(ctx, Spec{Command: seat.Command, Args: driver.Args(), Dir: dir, Stdin: []byte(prompt)})
	if err != nil {
		code := CodeCLIFailed
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) || errors.Is(err, exec.ErrNotFound) {
			code = CodeCLIMissing
		}
		r.Log("seats: turn %s on %s: the CLI did not start (%s)", t.id, seat.ID, code)
		r.emit(t, Event{Type: "failed", Code: code})
		return
	}
	defer proc.Close()
	defer proc.Kill()
	r.emit(t, Event{Type: "started"})

	lines := make(chan []byte, 64)
	tooLong := make(chan struct{})
	go func() {
		defer close(lines)
		sc := bufio.NewScanner(proc.Stdout())
		sc.Buffer(make([]byte, 0, min(64<<10, r.MaxLine)), r.MaxLine)
		for sc.Scan() {
			lines <- append([]byte(nil), sc.Bytes()...)
		}
		if errors.Is(sc.Err(), bufio.ErrTooLong) {
			close(tooLong)
		}
	}()
	exited := make(chan error, 1)
	go func() { exited <- proc.Wait() }()

	parser := driver.NewParser()
	timeout := time.NewTimer(time.Duration(seat.TurnTimeoutSeconds) * time.Second)
	defer timeout.Stop()
	var killAt, drainAt, closedAt <-chan time.Time
	// After the turn has ended (done, a limit, stopped), the CLI is asked to exit and killed after the grace.
	finish := func() {
		if killAt == nil {
			proc.Interrupt()
			killAt = time.After(r.StopGrace)
		}
	}
	stop, tick, overflow := t.stop, timeout.C, (<-chan struct{})(tooLong)
	var exitErr error
	outputClosed, waited := false, false
	for {
		if outputClosed && waited {
			if !r.ended(t) {
				r.emit(t, parser.End(exitErr == nil))
			}
			r.Log("seats: turn %s on %s ended", t.id, seat.ID)
			return
		}
		select {
		case line, open := <-lines:
			if !open {
				outputClosed, lines = true, nil
				if !waited {
					// Its output is closed but it lives on: it cannot answer any more.
					closedAt = time.After(r.outputGrace())
				}
				continue
			}
			if r.ended(t) {
				continue
			}
			for _, o := range parser.Line(line) {
				if o.Type == "text" {
					r.emitText(t, o.Text)
				} else {
					r.emit(t, o)
				}
			}
			if r.ended(t) {
				finish()
			}
		case <-overflow:
			overflow = nil
			r.Log("seats: turn %s on %s: a line of the CLI's output passed %d bytes; stopping it", t.id, seat.ID, r.MaxLine)
			r.emit(t, Event{Type: "failed", Code: CodeOutputTooLong})
			finish()
		case exitErr = <-exited:
			waited, exited = true, nil
			// The CLI has exited: nothing it started may outlive the turn.
			proc.Kill()
			// Its output closes once everything holding it is gone; a process that
			// left the group could hold it open, so stop reading after the grace.
			drainAt = time.After(r.StopGrace)
		case <-closedAt:
			closedAt = nil
			if !waited {
				r.Log("seats: turn %s on %s: the CLI closed its output but kept running; stopping it", t.id, seat.ID)
				r.emit(t, Event{Type: "failed", Code: CodeCLIFailed})
				proc.Kill()
			}
		case <-drainAt:
			drainAt = nil
			proc.Close()
		case <-stop:
			stop = nil
			r.emit(t, Event{Type: "failed", Code: CodeStopped})
			finish()
		case <-tick:
			tick = nil
			r.Log("seats: turn %s on %s took longer than %d s; stopping it", t.id, seat.ID, seat.TurnTimeoutSeconds)
			r.emit(t, Event{Type: "failed", Code: CodeTimeout})
			finish()
		case <-killAt:
			killAt = make(chan time.Time) // never again
			proc.Kill()
		case <-ctx.Done():
			r.emit(t, Event{Type: "failed", Code: CodeStopped})
			proc.Kill()
			ctx = context.Background()
		}
	}
}
