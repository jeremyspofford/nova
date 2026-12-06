package seats

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCLI writes a shell script that acts like an agent CLI: it answers
// --version with $D/version (default 2.1.337), records its arguments,
// folder, standard input and environment, prints the stream in $D/script,
// and hangs when $D/hang exists. $D is the folder it is in (written into the
// script: the CLI's environment is allow-listed).
func fakeCLI(t *testing.T) (cli, dir string) {
	t.Helper()
	dir = t.TempDir()
	cli = filepath.Join(dir, "claude")
	script := `#!/bin/sh
D='` + dir + `'
if [ "$1" = "--version" ]; then
  if [ -f "$D/version" ]; then cat "$D/version"; else echo '2.1.337 (Claude Code)'; fi
  exit 0
fi
printf '%s\n' "$@" > "$D/args"
pwd > "$D/cwd"
cat > "$D/stdin"
env > "$D/env"
cat "$D/script"
if [ -f "$D/hang" ]; then sleep 30; fi
exit 0
`
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NOVAD_SECRET_SETTING", "must-not-reach-the-cli")
	return cli, dir
}

// withoutStarted is a turn's events after the "started" event (which must be first, seq 0).
func withoutStarted(t *testing.T, events []Event) []Event {
	t.Helper()
	if len(events) == 0 || events[0].Type != "started" || events[0].Seq != 0 {
		t.Fatalf("the first event is not started: %+v", events)
	}
	return events[1:]
}

func writeScript(t *testing.T, dir string, lines ...string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "script"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

type collector struct {
	mu     sync.Mutex
	events []Event
}

func (c *collector) emit(e Event) {
	c.mu.Lock()
	c.events = append(c.events, e)
	c.mu.Unlock()
}

func (c *collector) wait(t *testing.T, turnID string) []Event {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		var out []Event
		for _, e := range c.events {
			if e.TurnID == turnID {
				out = append(out, e)
			}
		}
		c.mu.Unlock()
		if len(out) > 0 && out[len(out)-1].Terminal() {
			return out
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("turn %s did not end", turnID)
	return nil
}

func newRunner(t *testing.T, cli string) (*Runner, *collector, string) {
	t.Helper()
	project := t.TempDir()
	cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": project}}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	c := &collector{}
	return &Runner{Config: cfg, Host: ProcessHost{}, Emit: c.emit, StopGrace: 200 * time.Millisecond, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}, c, project
}

const (
	initLine   = `{"type":"system","subtype":"init","model":"claude-sonnet-4-5","session_id":"s1"}`
	deltaHello = `{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}}`
	deltaWorld = `{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world."}}}`
	subagent   = `{"type":"stream_event","parent_tool_use_id":"toolu_1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"SUBAGENT"}}}`
	assistant  = `{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"Hello world."}]}}`
	resultOK   = `{"type":"result","subtype":"success","is_error":false,"result":"Hello world.","session_id":"s1","usage":{"input_tokens":42,"output_tokens":3},"total_cost_usd":0.01,"modelUsage":{"claude-sonnet-4-5":{}}}`
	limited    = `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":4102444800},"session_id":"s1"}`
	resultErr  = `{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"limit","session_id":"s1"}`
)

func TestTurnStreamsReplyFromFakeCLI(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, project := newRunner(t, cli)
	writeScript(t, dir, initLine, deltaHello, subagent, deltaWorld, assistant, resultOK)
	prompt := "Owner: hello there; private-prompt-29c1"
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-aaaaaaaaaa", SeatID: "claude-sub", Project: "nova", Prompt: prompt})
	events := c.wait(t, "turn-aaaaaaaaaa")

	var text strings.Builder
	for i, e := range events {
		if e.Seq != i {
			t.Fatalf("event %d has seq %d", i, e.Seq)
		}
		if e.Type == "text" {
			text.WriteString(e.Text)
		}
	}
	if text.String() != "Hello world." {
		t.Fatalf("reply = %q (subagent text and the assistant repeat must be left out)", text.String())
	}
	last := events[len(events)-1]
	if last.Type != "done" || last.Usage == nil || last.Usage.InputTokens != 42 || last.Usage.OutputTokens != 3 || last.Usage.Model != "claude-sonnet-4-5" {
		t.Fatalf("last = %+v", last)
	}

	stdin, _ := os.ReadFile(filepath.Join(dir, "stdin"))
	if string(stdin) != prompt {
		t.Fatalf("stdin = %q", stdin)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args"))
	if strings.Contains(string(args), "private-prompt") {
		t.Fatal("the prompt reached the CLI's command line")
	}
	want := strings.Join(ClaudeReadOnlyArgs, "\n") + "\n"
	if string(args) != want {
		t.Fatalf("args = %q", args)
	}
	cwd, _ := os.ReadFile(filepath.Join(dir, "cwd"))
	realProject, _ := filepath.EvalSymlinks(project)
	if strings.TrimSpace(string(cwd)) != realProject && strings.TrimSpace(string(cwd)) != project {
		t.Fatalf("cwd = %q, want %q", cwd, project)
	}
	env, _ := os.ReadFile(filepath.Join(dir, "env"))
	if strings.Contains(string(env), "NOVAD_SECRET_SETTING") {
		t.Fatal("novad's own settings reached the CLI's environment")
	}
	if offers := r.Offers(); offers[0].State != "available" || strings.Join(offers[0].Projects, ",") != "nova" {
		t.Fatalf("offers = %+v", offers)
	}
}

func TestUsageLimitEndsTurnAndMarksTheSeat(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	reset := time.Now().Add(2 * time.Hour).Truncate(time.Second).UTC()
	resetLine := strings.Replace(limited, "4102444800", fmt.Sprint(reset.Unix()), 1)
	writeScript(t, dir, initLine, deltaHello, resetLine, resultErr)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-bbbbbbbbbb", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	events := withoutStarted(t, c.wait(t, "turn-bbbbbbbbbb"))
	last := events[len(events)-1]
	if last.Type != "usage-limited" || last.Until != reset.Format(time.RFC3339) {
		t.Fatalf("last = %+v", last)
	}
	for _, e := range events[:len(events)-1] {
		if e.Type != "text" {
			t.Fatalf("only text before the end: %+v", events)
		}
	}
	o := r.Offers()[0]
	if o.State != "usage-limited" || o.Until != reset.Format(time.RFC3339) {
		t.Fatalf("offer = %+v", o)
	}
}

func TestLimitFromResultOnly(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, resultErr)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-cccccccccc", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	events := withoutStarted(t, c.wait(t, "turn-cccccccccc"))
	if len(events) != 1 || events[0].Type != "usage-limited" || events[0].Until != "" {
		t.Fatalf("events = %+v", events)
	}
	if o := r.Offers()[0]; o.State != "usage-limited" {
		t.Fatalf("offer = %+v (a limit with no reset time still marks the seat, for the default hour)", o)
	}
}

func TestRefusesWhatTheSeatListDoesNotAllow(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, resultOK)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-dddddddddd", SeatID: "claude-sub", Project: "taxes", Prompt: "hi"})
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-eeeeeeeeee", SeatID: "codex-sub", Project: "nova", Prompt: "hi"})
	for _, id := range []string{"turn-dddddddddd", "turn-eeeeeeeeee"} {
		ev := c.wait(t, id)
		if len(ev) != 1 || ev[0].Code != CodeRefused {
			t.Fatalf("%s: %+v", id, ev)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "args")); err == nil {
		t.Fatal("the CLI ran for a refused turn")
	}
}

func TestStopEndsAHangingCLIAndBusySeatRefusesASecondTurn(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, deltaHello)
	if err := os.WriteFile(filepath.Join(dir, "hang"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-ffffffffff", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	deadline := time.Now().Add(5 * time.Second)
	for len(r.Running()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-gggggggggg", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if ev := c.wait(t, "turn-gggggggggg"); ev[0].Code != CodeBusy {
		t.Fatalf("second turn: %+v", ev)
	}
	// A start sent again (at least once) is ignored.
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-ffffffffff", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	time.Sleep(100 * time.Millisecond)
	start := time.Now()
	r.Handle(context.Background(), Command{Kind: "stop-turn", TurnID: "turn-ffffffffff"})
	ev := c.wait(t, "turn-ffffffffff")
	if last := ev[len(ev)-1]; last.Code != CodeStopped {
		t.Fatalf("stopped turn: %+v", ev)
	}
	for time.Now().Before(start.Add(5*time.Second)) && len(r.Running()) > 0 {
		time.Sleep(10 * time.Millisecond)
	}
	if len(r.Running()) != 0 || time.Since(start) > 4*time.Second {
		t.Fatalf("the hanging CLI was not ended (running %v after %s)", r.Running(), time.Since(start))
	}
}

func TestOffersSayWhenTheCLIIsMissing(t *testing.T) {
	r, _, _ := newRunner(t, "/nonexistent/claude")
	if o := r.Offers()[0]; o.State != "unavailable" || o.Problem != CodeCLIMissing {
		t.Fatalf("offer = %+v", o)
	}
	cfg := &Config{Seats: []SeatConfig{{ID: "codex-sub", Agent: "codex", Command: "/bin/true", Projects: map[string]string{"nova": t.TempDir()}}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	if o := (&Runner{Config: cfg}).Offers()[0]; o.Problem != "unsupported-agent" {
		t.Fatalf("offer = %+v", o)
	}
}

func TestNotSignedInAndBadOutput(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, `{"type":"assistant","parent_tool_use_id":null,"error":"authentication_failed","message":{"content":[]}}`)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-hhhhhhhhhh", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if ev := c.wait(t, "turn-hhhhhhhhhh"); ev[len(ev)-1].Code != CodeNotSignedIn {
		t.Fatalf("%+v", ev)
	}
	if o := r.Offers()[0]; o.State != "unavailable" || o.Problem != CodeNotSignedIn {
		t.Fatalf("offer = %+v", o)
	}
	r2, c2, _ := newRunner(t, cli)
	writeScript(t, dir, "Error: something went wrong", "not json at all")
	r2.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-iiiiiiiiii", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if ev := c2.wait(t, "turn-iiiiiiiiii"); ev[len(ev)-1].Code != CodeBadOutput {
		t.Fatalf("%+v", ev)
	}
}

func TestClaudeParserWithoutPartialMessages(t *testing.T) {
	p := ClaudeCode{}.NewParser()
	var text string
	var last Event
	for _, l := range []string{initLine, assistant, resultOK} {
		for _, o := range p.Line([]byte(l)) {
			if o.Type == "text" {
				text += o.Text
			} else {
				last = o
			}
		}
	}
	if text != "Hello world." || last.Type != "done" {
		t.Fatalf("text %q, last %+v", text, last)
	}
	// A result with no text before it still gives the reply.
	p = ClaudeCode{}.NewParser()
	out := p.Line([]byte(resultOK))
	if len(out) != 2 || out[0].Text != "Hello world." || out[1].Type != "done" {
		t.Fatalf("%+v", out)
	}
}

func TestLoadRefusesUnsafeSeatLists(t *testing.T) {
	dir := t.TempDir()
	project := t.TempDir()
	write := func(body string, mode os.FileMode) string {
		p := filepath.Join(dir, "seats.json")
		_ = os.Remove(p)
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, mode); err != nil {
			t.Fatal(err)
		}
		return p
	}
	good := `{"seats":[{"id":"claude-sub","agent":"claude-code","command":"/usr/bin/claude","projects":{"nova":"` + project + `"}}]}`
	if c, err := Load(write(good, 0o600)); err != nil || c.Seats[0].TurnTimeoutSeconds != 1800 {
		t.Fatalf("good list: %v %+v", err, c)
	}
	cases := map[string]struct {
		body string
		mode os.FileMode
	}{
		"others can write":   {good, 0o666},
		"relative command":   {strings.Replace(good, "/usr/bin/claude", "claude", 1), 0o600},
		"unknown field":      {strings.Replace(good, `"agent"`, `"args":["--danger"],"agent"`, 1), 0o600},
		"editing mode":       {strings.Replace(good, `"agent"`, `"permissionMode":"bypassPermissions","agent"`, 1), 0o600},
		"any mode at all":    {strings.Replace(good, `"agent"`, `"permissionMode":"dontAsk","agent"`, 1), 0o600},
		"group can write":    {good, 0o620},
		"missing folder":     {strings.Replace(good, project, "/nonexistent/folder", 1), 0o600},
		"bad project id":     {strings.Replace(good, `"nova"`, `"../nova"`, 1), 0o600},
		"relative folder":    {strings.Replace(good, project, "work/nova", 1), 0o600},
		"bad seat id":        {strings.Replace(good, `"claude-sub"`, `"Claude Sub"`, 1), 0o600},
		"no projects at all": {strings.Replace(good, `{"nova":"`+project+`"}`, `{}`, 1), 0o600},
	}
	for name, tc := range cases {
		if _, err := Load(write(tc.body, tc.mode)); err == nil {
			t.Errorf("%s: loaded", name)
		}
	}
}
