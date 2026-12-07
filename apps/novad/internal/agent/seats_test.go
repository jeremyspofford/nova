package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jeremyspofford/nova/apps/novad/internal/hubclient"
	"github.com/jeremyspofford/nova/apps/novad/internal/seats"
)

func ev(turn string, seq int, typ, text string) seats.Event {
	e := seats.Event{TurnID: turn, Seq: seq, Type: typ, Text: text}
	if typ == "done" {
		e.Usage = &seats.Usage{}
	}
	return e
}

// N2: a batch holds one turn's events, sized on their marshalled bytes.
func TestOutboxBatchesOneTurnByMarshalledBytes(t *testing.T) {
	box := newOutbox()
	box.put(ev("turn-aaaaaaaaaa", 0, "text", "a"))
	box.put(ev("turn-bbbbbbbbbb", 0, "text", "b"))
	box.put(ev("turn-aaaaaaaaaa", 1, "done", ""))
	b := box.take()
	if len(b) != 2 || b[0].TurnID != "turn-aaaaaaaaaa" || b[1].Seq != 1 {
		t.Fatalf("%+v", b)
	}
	if b = box.take(); len(b) != 1 || b[0].TurnID != "turn-bbbbbbbbbb" {
		t.Fatalf("%+v", b)
	}
	// Control characters marshal to 6 bytes each: the batch is sized on that, not on len(Text).
	ctl := strings.Repeat("\x01", 16000)
	for i := range 10 {
		box.put(ev("turn-cccccccccc", i, "text", ctl))
	}
	b = box.take()
	raw, _ := json.Marshal(seats.EventsRequest{Events: b})
	if len(raw) > maxBatchBytes || len(b) == 0 || len(b) == 10 {
		t.Fatalf("batch of %d events is %d bytes", len(b), len(raw))
	}
	rest := box.take()
	if len(b)+len(rest) != 10 || rest[0].Seq != len(b) {
		t.Fatalf("split %d + %d", len(b), len(rest))
	}
}

func fakeHubAgent(t *testing.T, post func(req seats.EventsRequest) error) (*Agent, *[]seats.Event, *sync.Mutex) {
	t.Helper()
	var mu sync.Mutex
	var posted []seats.Event
	a := &Agent{Log: t.Logf, Seats: &seats.Runner{Config: &seats.Config{}}}
	a.postSeatEvents = func(ctx context.Context, req seats.EventsRequest, res *seats.EventsResponse) error {
		if err := post(req); err != nil {
			return err
		}
		mu.Lock()
		posted = append(posted, req.Events...)
		mu.Unlock()
		return nil
	}
	return a, &posted, &mu
}

// N2: a refused batch ends its turn with a terminal failure in place of the first refused event; other turns go on.
func TestARefusedBatchEndsItsTurnWithAFailure(t *testing.T) {
	a, posted, mu := fakeHubAgent(t, func(req seats.EventsRequest) error {
		for _, e := range req.Events {
			if e.Text == "poison" {
				return &hubclient.HubError{Status: 400, Code: "invalid-input", Signed: true}
			}
		}
		return nil
	})
	box := newOutbox()
	box.put(ev("turn-aaaaaaaaaa", 0, "started", ""))
	box.put(ev("turn-aaaaaaaaaa", 1, "text", "fine"))
	box.put(ev("turn-bbbbbbbbbb", 0, "text", "ok"))
	box.put(ev("turn-aaaaaaaaaa", 2, "text", "poison"))
	box.put(ev("turn-aaaaaaaaaa", 3, "done", ""))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); a.seatSend(ctx, box) }()
	// Events after the refusal are dropped.
	time.Sleep(200 * time.Millisecond)
	box.put(ev("turn-aaaaaaaaaa", 4, "text", "late"))
	box.close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("sender did not end")
	}
	cancel()
	mu.Lock()
	defer mu.Unlock()
	var a1, b1 []seats.Event
	for _, e := range *posted {
		if e.TurnID == "turn-aaaaaaaaaa" {
			a1 = append(a1, e)
		} else {
			b1 = append(b1, e)
		}
	}
	// The first batch of turn a (started, fine, poison, done) is refused whole: its end is a failure at seq 0.
	if len(a1) != 1 || a1[0].Type != "failed" || a1[0].Seq != 0 || a1[0].Code != seats.CodeBadOutput {
		t.Fatalf("turn a: %+v", a1)
	}
	if len(b1) != 1 || b1[0].Text != "ok" {
		t.Fatalf("turn b: %+v", b1)
	}
}

func TestOnlyCommandsThatFitTheSchemaAreCarriedOut(t *testing.T) {
	cmds := []seats.Command{
		{Kind: "start-turn", TurnID: "turn-aaaaaaaaaa", SeatID: "claude-sub", Project: "nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "turn-" + strings.Repeat("a", 400), SeatID: "claude-sub", Project: "nova", Prompt: "hi"},
		{Kind: "stop-turn", TurnID: "turn-bbbbbbbbbb", Prompt: "x"},
	}
	got := validCommands(cmds, t.Logf)
	if len(got) != 1 || got[0].TurnID != "turn-aaaaaaaaaa" {
		t.Fatalf("%+v", got)
	}
	many := make([]seats.Command, 100)
	for i := range many {
		many[i] = seats.Command{Kind: "stop-turn", TurnID: "turn-aaaaaaaaaa"}
	}
	if n := len(validCommands(many, t.Logf)); n != 64 {
		t.Fatalf("%d", n)
	}
}

// N4: on shutdown novad stops its turns and posts their final events before it returns.
func TestShutdownPostsTheStoppedTurnsEnd(t *testing.T) {
	dir := t.TempDir()
	cli := filepath.Join(dir, "claude")
	script := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '2.1.337 (Claude Code)'; exit 0; fi\ncat >/dev/null\nsleep 30\n"
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &seats.Config{Seats: []seats.SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": t.TempDir()}, TurnTimeoutSeconds: 60}}}
	a, posted, mu := fakeHubAgent(t, func(seats.EventsRequest) error { return nil })
	a.Seats = &seats.Runner{Config: cfg, Host: seats.ProcessHost{}, Log: t.Logf, StopGrace: 200 * time.Millisecond, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}
	sentStart := false
	a.pollSeats = func(ctx context.Context, req seats.PollRequest, res *seats.PollResponse) error {
		if !sentStart {
			sentStart = true
			res.Commands = []seats.Command{{Kind: "start-turn", TurnID: "turn-aaaaaaaaaa", SeatID: "claude-sub", Project: "nova", Prompt: "hi"}}
			return nil
		}
		<-ctx.Done()
		return ctx.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); a.runSeats(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(*posted)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("runSeats did not return")
	}
	mu.Lock()
	defer mu.Unlock()
	p := *posted
	if len(p) < 2 || p[0].Type != "started" || p[len(p)-1].Type != "failed" || p[len(p)-1].Code != seats.CodeStopped {
		t.Fatalf("posted %+v", p)
	}
}

// Review 2, item 12: only a refusal signed by the paired hub ends a turn. An
// unsigned 4xx (anyone on the path could forge it) is transient: the batch is
// sent again, and the turn goes on.
func TestAnUnsignedRefusalIsRetriedNotTurnEnding(t *testing.T) {
	calls := 0
	a, posted, mu := fakeHubAgent(t, func(req seats.EventsRequest) error {
		calls++
		if calls == 1 {
			return &hubclient.HubError{Status: 400, Code: "invalid-input"} // not signed
		}
		return nil
	})
	box := newOutbox()
	box.put(ev("turn-aaaaaaaaaa", 0, "started", ""))
	box.put(ev("turn-aaaaaaaaaa", 1, "text", "hello"))
	box.put(ev("turn-aaaaaaaaaa", 2, "done", ""))
	box.close()
	done := make(chan struct{})
	go func() { defer close(done); a.seatSend(context.Background(), box) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("sender did not end")
	}
	mu.Lock()
	defer mu.Unlock()
	p := *posted
	if len(p) != 3 || p[1].Text != "hello" || p[2].Type != "done" {
		t.Fatalf("posted %+v", p)
	}
	if _, ok := refused(&hubclient.HubError{Status: 400}); ok {
		t.Fatal("an unsigned 400 counts as a refusal")
	}
	if _, ok := refused(&hubclient.HubError{Status: 400, Signed: true}); !ok {
		t.Fatal("a signed 400 does not count as a refusal")
	}
}

// Review 2, item 12: the long back-off for a hub without seat driving needs a signed 404.
func TestTheLongPollBackOffNeedsASigned404(t *testing.T) {
	if got := pollRetryWait(&hubclient.HubError{Status: 404}, 1); got != backoff(1) {
		t.Fatalf("unsigned 404: %s", got)
	}
	if got := pollRetryWait(&hubclient.HubError{Status: 404, Signed: true}, 1); got != time.Minute {
		t.Fatalf("signed 404: %s", got)
	}
	if got := pollRetryWait(errors.New("unreachable"), 3); got != backoff(3) {
		t.Fatalf("other: %s", got)
	}
}

// #32: every poll of one run carries the same instance id, and another run's differs, so the hub sees a restart.
func TestPollsSayWhichRunOfNovadTheyAreFrom(t *testing.T) {
	run := func() (ids []string) {
		ctx, cancel := context.WithCancel(context.Background())
		a := &Agent{Log: t.Logf, Seats: &seats.Runner{Config: &seats.Config{}}}
		a.pollSeats = func(_ context.Context, req seats.PollRequest, _ *seats.PollResponse) error {
			if ids = append(ids, req.Instance); len(ids) == 2 {
				cancel()
			}
			return nil
		}
		a.seatPoll(ctx)
		return ids
	}
	a, b := run(), run()
	if len(a[0]) < 16 || a[0] != a[1] || a[0] == b[0] {
		t.Fatalf("%q then %q", a, b)
	}
}
