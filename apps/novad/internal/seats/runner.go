package seats

import (
	"bufio"
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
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
	// ProblemFor is how long a "not signed in" or failed CLI is offered as unavailable. Default 60 s.
	ProblemFor time.Duration
	// DefaultLimit is how long a usage limit without a reset time lasts. Default 1 hour.
	DefaultLimit time.Duration

	mu      sync.Mutex
	turns   map[string]*turn
	seen    map[string]time.Time
	limited map[string]time.Time
	problem map[string]problemMark
}

type problemMark struct {
	code  string
	until time.Time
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
	defer r.mu.Unlock()
	r.init()
	now := r.Now()
	out := make([]Offer, 0, len(r.Config.Seats))
	for _, s := range r.Config.Seats {
		o := Offer{SeatID: s.ID, Agent: s.Agent, Projects: s.ProjectIDs(), State: "available"}
		if _, ok := Drivers[s.Agent]; !ok {
			o.State, o.Problem = "unavailable", "unsupported-agent"
		} else if !executable(s.Command) {
			o.State, o.Problem = "unavailable", CodeCLIMissing
		} else if until, ok := r.limited[s.ID]; ok && until.After(now) {
			o.State, o.Until = "usage-limited", until.UTC().Format(time.RFC3339)
		} else if p, ok := r.problem[s.ID]; ok && p.until.After(now) {
			o.State, o.Problem = "unavailable", p.code
		}
		out = append(out, o)
	}
	return out
}

func executable(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// Running is the turns running now (at most 64), sorted.
func (r *Runner) Running() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	out := make([]string, 0, len(r.turns))
	for id := range r.turns {
		out = append(out, id)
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

// Stop stops a running turn (SIGINT, then SIGKILL after StopGrace).
func (r *Runner) Stop(turnID string) {
	r.mu.Lock()
	t := r.turns[turnID]
	r.mu.Unlock()
	if t != nil {
		r.Log("seats: stopping turn %s on %s", t.id, t.seatID)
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
	busy := false
	for _, other := range r.turns {
		if other.seatID == c.SeatID {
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
		go r.run(ctx, t, seat, dir, c.Prompt)
	}
}

// emit numbers the event for its turn and hands it on; nothing follows a terminal event.
func (r *Runner) emit(t *turn, e Event) {
	r.mu.Lock()
	if t.ended {
		r.mu.Unlock()
		return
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
	case e.Type == "failed" && (e.Code == CodeNotSignedIn || e.Code == CodeCLIFailed || e.Code == CodeCLIMissing || e.Code == CodeBadOutput):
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

func (r *Runner) run(ctx context.Context, t *turn, seat SeatConfig, dir, prompt string) {
	defer func() {
		r.mu.Lock()
		delete(r.turns, t.id)
		r.mu.Unlock()
	}()
	driver := Drivers[seat.Agent]
	proc, err := r.Host.Start(ctx, Spec{Command: seat.Command, Args: driver.Args(seat), Dir: dir, Stdin: []byte(prompt)})
	if err != nil {
		code := CodeCLIFailed
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrPermission) || errors.Is(err, exec.ErrNotFound) {
			code = CodeCLIMissing
		}
		r.Log("seats: turn %s on %s: the CLI did not start (%s)", t.id, seat.ID, code)
		r.emit(t, Event{Type: "failed", Code: code})
		return
	}
	lines := make(chan []byte, 64)
	go func() {
		defer close(lines)
		sc := bufio.NewScanner(proc.Stdout())
		sc.Buffer(make([]byte, 0, 64<<10), 64<<20)
		for sc.Scan() {
			b := append([]byte(nil), sc.Bytes()...)
			lines <- b
		}
	}()
	parser := driver.NewParser()
	timeout := time.NewTimer(time.Duration(seat.TurnTimeoutSeconds) * time.Second)
	defer timeout.Stop()
	var killAt <-chan time.Time
	ended := func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return t.ended
	}
	// After the turn has ended (done, a limit, stopped), the CLI is asked to exit and killed after the grace.
	finish := func() {
		if killAt == nil {
			proc.Interrupt()
			killAt = time.After(r.StopGrace)
		}
	}
	stop := t.stop
	tick := timeout.C
	for {
		select {
		case line, open := <-lines:
			if !open {
				err := proc.Wait()
				if !ended() {
					r.emit(t, parser.End(err == nil))
				}
				r.Log("seats: turn %s on %s ended", t.id, seat.ID)
				return
			}
			if ended() {
				continue
			}
			for _, o := range parser.Line(line) {
				if o.Type == "text" {
					r.emitText(t, o.Text)
					continue
				}
				r.emit(t, o)
				finish()
			}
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
