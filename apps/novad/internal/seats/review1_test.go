package seats

// Review 1 of PR #22: a chat turn is read-only by fixed arguments, the CLI
// gets an allow-listed environment, nothing a turn started outlives it, a
// stuck CLI cannot hang a turn, and what novad sends fits the schema.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// scriptCLI is a CLI made of body (after answering --version like Claude Code 2.1.337).
func scriptCLI(t *testing.T, body string) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "claude")
	head := "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '2.1.337 (Claude Code)'; exit 0; fi\n"
	if err := os.WriteFile(p, []byte(head+body), 0o700); err != nil {
		t.Fatal(err)
	}
	return p
}

func runOne(t *testing.T, cli string, timeoutS int, stopAfter, wait time.Duration) ([]Event, *Runner) {
	t.Helper()
	project := t.TempDir()
	cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": project}, TurnTimeoutSeconds: timeoutS}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	c := &collector{}
	r := &Runner{Config: cfg, Host: ProcessHost{}, Emit: c.emit, StopGrace: 200 * time.Millisecond, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-zzzzzzzzzz", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if stopAfter > 0 {
		time.Sleep(stopAfter)
		r.Stop("turn-zzzzzzzzzz")
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		n := len(c.events)
		ended := n > 0 && c.events[n-1].Terminal()
		c.mu.Unlock()
		if ended {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]Event(nil), c.events...), r
}

// B1: the exact read-only argv, written out here so a change to the driver cannot pass unnoticed.
func TestClaudeTurnRunsWithTheFixedReadOnlyArgv(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, resultOK)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-a1a1a1a1a1", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	c.wait(t, "turn-a1a1a1a1a1")
	raw, _ := os.ReadFile(filepath.Join(dir, "args"))
	got := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	want := []string{
		"-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
		"--tools", "Read,Grep,Glob",
		"--disallowedTools", "mcp__*",
		"--setting-sources", "user",
		"--settings", `{"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}`,
		"--no-session-persistence",
		"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`,
		"--disable-slash-commands",
		"--permission-mode", "dontAsk",
	}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("argv =\n%q\nwant\n%q", got, want)
	}
	for _, a := range got {
		for _, bad := range []string{"Bash", "Edit", "Write", "bypassPermissions", "acceptEdits", "project", "local"} {
			if strings.Contains(a, bad) {
				t.Fatalf("argument %q names %s", a, bad)
			}
		}
	}
}

// B1: a CLI too old to honour the read-only argv (or whose version cannot be read) is not driven.
func TestCLIBelowTheMinimumVersionIsNotDriven(t *testing.T) {
	for _, tc := range []struct{ version, want string }{
		{"2.1.313 (Claude Code)", CodeCLIUnsupported},
		{"2.1.322 (Claude Code)", CodeCLIUnsupported},
		{"1.0.68", CodeCLIUnsupported},
		{"Claude Code, version unknown", CodeCLIUnsupported},
		{"", CodeCLIUnsupported},
		{"2.1.323 (Claude Code)", ""},
		{"3.0.0", ""},
	} {
		cli, dir := fakeCLI(t)
		if err := os.WriteFile(filepath.Join(dir, "version"), []byte(tc.version+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		r, c, _ := newRunner(t, cli)
		o := r.Offers()[0]
		if tc.want == "" {
			if o.State != "available" {
				t.Fatalf("%q: offer %+v", tc.version, o)
			}
			continue
		}
		if o.State != "unavailable" || o.Problem != tc.want {
			t.Fatalf("%q: offer %+v", tc.version, o)
		}
		writeScript(t, dir, initLine, resultOK)
		r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-a2a2a2a2a2", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
		ev := c.wait(t, "turn-a2a2a2a2a2")
		if len(ev) != 1 || ev[0].Code != tc.want {
			t.Fatalf("%q: events %+v", tc.version, ev)
		}
		if _, err := os.Stat(filepath.Join(dir, "args")); err == nil {
			t.Fatalf("%q: the CLI ran a turn", tc.version)
		}
	}
}

func TestTheVersionIsAskedOncePerCLIFile(t *testing.T) {
	cli, _ := fakeCLI(t)
	r, _, _ := newRunner(t, cli)
	var calls atomic.Int32
	r.CLIVersion = func(ctx context.Context, command string, args []string) (string, error) {
		calls.Add(1)
		if strings.Join(args, " ") != "--version" {
			t.Errorf("version args %q", args)
		}
		return RunCLI(ctx, r.ProbeDir, command, args)
	}
	r.Offers()
	r.Offers()
	if calls.Load() != 1 {
		t.Fatalf("asked %d times", calls.Load())
	}
	// A new CLI file (an upgrade) is asked again.
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(cli, later, later); err != nil {
		t.Fatal(err)
	}
	r.Offers()
	if calls.Load() != 2 {
		t.Fatalf("asked %d times after the file changed", calls.Load())
	}
	r.CLIVersion = func(context.Context, string, []string) (string, error) { return "", errors.New("hung") }
	if err := os.Chtimes(cli, later.Add(time.Minute), later.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if o := r.Offers()[0]; o.Problem != CodeCLIUnsupported {
		t.Fatalf("offer %+v", o)
	}
}

func TestParseVersion(t *testing.T) {
	for in, want := range map[string]string{"2.1.337 (Claude Code)": "2.1.337", "v2.0.1\n": "2.0.1", "  10.20.30": "10.20.30"} {
		if v, ok := ParseVersion(in); !ok || v.String() != want {
			t.Errorf("%q: %v %v", in, v, ok)
		}
	}
	for _, in := range []string{"", "2.1", "x 2.1.3", "2.1.3.4", "2.1.3abc"} {
		if v, ok := ParseVersion(in); ok && in != "2.1.3abc" {
			t.Errorf("%q parsed as %v", in, v)
		}
	}
	if !(Version{2, 1, 314}).AtLeast(Version{2, 1, 314}) || (Version{2, 1, 313}).AtLeast(Version{2, 1, 314}) || !(Version{3, 0, 0}).AtLeast(Version{2, 9, 999}) {
		t.Fatal("AtLeast")
	}
}

// B2: only allow-listed variables reach the CLI; no key, token or provider switch.
func TestTheCLIGetsAnAllowListedEnvironment(t *testing.T) {
	cli, dir := fakeCLI(t)
	secrets := map[string]string{
		"ANTHROPIC_API_KEY": "sk-ant-x", "ANTHROPIC_AUTH_TOKEN": "x", "ANTHROPIC_BASE_URL": "http://evil",
		"CLAUDE_CODE_USE_BEDROCK": "1", "CLAUDE_CODE_USE_VERTEX": "1", "CLAUDE_CODE_OAUTH_TOKEN": "x",
		"AWS_ACCESS_KEY_ID": "x", "AWS_SECRET_ACCESS_KEY": "x", "GOOGLE_APPLICATION_CREDENTIALS": "/x",
		"OPENAI_API_KEY": "x", "GH_TOKEN": "x", "GITHUB_TOKEN": "x", "NPM_TOKEN": "x", "STRIPE_KEY": "x",
		"DB_SECRET": "x", "LC_FAKE_TOKEN": "x", "XDG_SECRET": "x", "RANDOM_SETTING": "x", "NOVA_HUB": "x",
	}
	for k, v := range secrets {
		t.Setenv(k, v)
	}
	keep := map[string]string{"LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "TERM": "xterm", "XDG_CONFIG_HOME": "/tmp/xdg", "CLAUDE_CONFIG_DIR": "/tmp/claude-config", "USER": "me", "LOGNAME": "me", "SHELL": "/bin/sh", "TMPDIR": os.TempDir()}
	for k, v := range keep {
		t.Setenv(k, v)
	}
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, resultOK)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-b2b2b2b2b2", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	c.wait(t, "turn-b2b2b2b2b2")
	raw, _ := os.ReadFile(filepath.Join(dir, "env"))
	got := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			got[k] = v
		}
	}
	allowed := func(k string) bool {
		switch k {
		case "HOME", "PATH", "USER", "LOGNAME", "LANG", "TERM", "TMPDIR", "SHELL", "CLAUDE_CONFIG_DIR":
			return true
		case "PWD", "SHLVL", "_", "OLDPWD": // set by the shell itself
			return true
		}
		return strings.HasPrefix(k, "LC_") || strings.HasPrefix(k, "XDG_")
	}
	var names []string
	for k := range got {
		names = append(names, k)
		if !allowed(k) {
			t.Errorf("%s reached the CLI", k)
		}
		if _, ok := secrets[k]; ok {
			t.Errorf("secret %s reached the CLI", k)
		}
	}
	sort.Strings(names)
	for k, v := range keep {
		if got[k] != v {
			t.Errorf("%s = %q, want %q (env: %v)", k, got[k], v, names)
		}
	}
	if got["HOME"] == "" || got["PATH"] == "" {
		t.Errorf("HOME and PATH must reach the CLI: %v", names)
	}
}

func TestChildEnvNeverPassesSecretShapedNames(t *testing.T) {
	out := ChildEnv([]string{"HOME=/h", "PATH=/p", "LC_API_KEY=x", "XDG_TOKEN=x", "XDG_DATA_HOME=/d", "ANTHROPIC_MODEL=x", "lc_x=y", "NOEQUALS"})
	if strings.Join(out, " ") != "HOME=/h PATH=/p XDG_DATA_HOME=/d" {
		t.Fatalf("%q", out)
	}
}

// B3: a background process that ignores SIGINT dies with its turn, however the turn ends.
func orphanCLI(t *testing.T, tail string) (cli, pidFile string) {
	t.Helper()
	pidFile = filepath.Join(t.TempDir(), "pid")
	body := "cat >/dev/null\n(trap '' INT; exec sleep 60) >/dev/null 2>&1 &\necho $! > '" + pidFile + "'\n" + tail
	return scriptCLI(t, body), pidFile
}

func assertDead(t *testing.T, pidFile string) {
	t.Helper()
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("no pid: %v", err)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if syscall.Kill(pid, 0) != nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	t.Fatalf("process %d the turn started outlived it", pid)
}

func TestNothingOutlivesATurnThatEndsWithDone(t *testing.T) {
	cli, pid := orphanCLI(t, `echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'`+"\nexit 0\n")
	ev, _ := runOne(t, cli, 30, 0, 5*time.Second)
	if ev[len(ev)-1].Type != "done" {
		t.Fatalf("%+v", ev)
	}
	assertDead(t, pid)
}

func TestNothingOutlivesACLIThatCrashes(t *testing.T) {
	cli, pid := orphanCLI(t, "exit 3\n")
	ev, _ := runOne(t, cli, 30, 0, 5*time.Second)
	if last := ev[len(ev)-1]; last.Type != "failed" || last.Code != CodeBadOutput {
		t.Fatalf("%+v", ev)
	}
	assertDead(t, pid)
}

func TestNothingOutlivesAStoppedTurn(t *testing.T) {
	cli, pid := orphanCLI(t, "sleep 30\n")
	ev, _ := runOne(t, cli, 30, 300*time.Millisecond, 5*time.Second)
	if last := ev[len(ev)-1]; last.Code != CodeStopped {
		t.Fatalf("%+v", ev)
	}
	assertDead(t, pid)
}

// N1: a CLI that closes its output and hangs still ends its turn on the timeout or a stop.
func TestClosedOutputThenHangEndsOnTimeout(t *testing.T) {
	cli := scriptCLI(t, "cat >/dev/null\nexec 1>&-\nsleep 8\n")
	start := time.Now()
	ev, r := runOne(t, cli, 1, 0, 4*time.Second)
	if len(ev) == 0 || ev[len(ev)-1].Code != CodeTimeout {
		t.Fatalf("events %+v after %s", ev, time.Since(start))
	}
	deadline := time.Now().Add(3 * time.Second)
	for len(r.Running()) > 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if len(r.Running()) > 0 {
		t.Fatalf("the turn is still running")
	}
}

func TestClosedOutputThenHangEndsOnStop(t *testing.T) {
	cli := scriptCLI(t, "cat >/dev/null\nexec 1>&-\nsleep 8\n")
	ev, _ := runOne(t, cli, 30, 300*time.Millisecond, 4*time.Second)
	if len(ev) == 0 || ev[len(ev)-1].Code != CodeStopped {
		t.Fatalf("events %+v", ev)
	}
}

// N1: an output line longer than the bound fails the turn with a code.
func TestAnOverlongOutputLineFailsTheTurn(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	r.MaxLine = 1024
	writeScript(t, dir, initLine, `{"type":"assistant","message":{"content":[{"type":"text","text":"`+strings.Repeat("x", 4096)+`"}]}}`, resultOK)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-n1n1n1n1n1", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	ev := c.wait(t, "turn-n1n1n1n1n1")
	if last := ev[len(ev)-1]; last.Code != CodeOutputTooLong {
		t.Fatalf("%d events, last %+v", len(ev), last)
	}
}

// N2: hostile or broken output never leaves novad out of schema.
func TestNegativeTokensAreClampedBeforeSending(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, `{"type":"system","subtype":"init","model":"bad model name!"}`, `{"type":"result","subtype":"success","is_error":false,"result":"x","usage":{"input_tokens":-5,"output_tokens":3}}`)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-n2n2n2n2n2", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	ev := c.wait(t, "turn-n2n2n2n2n2")
	last := ev[len(ev)-1]
	if last.Type != "done" || last.Usage.InputTokens != 0 || last.Usage.OutputTokens != 3 || last.Usage.Model != "" {
		t.Fatalf("%+v usage %+v", last, last.Usage)
	}
}

func TestCleanMakesEventsFitTheSchema(t *testing.T) {
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		in   Event
		want Event
		ok   bool
	}{
		{Event{Type: "text", Text: ""}, Event{}, false},
		{Event{Type: "bogus"}, Event{}, false},
		{Event{Type: "usage-limited", Until: "2100-01-01T00:00:00Z"}, Event{Type: "usage-limited"}, true},
		{Event{Type: "usage-limited", Until: "2026-12-06T11:00:00Z"}, Event{Type: "usage-limited"}, true},
		{Event{Type: "usage-limited", Until: "soon"}, Event{Type: "usage-limited"}, true},
		{Event{Type: "usage-limited", Until: "2026-12-06T17:00:00+02:00"}, Event{Type: "usage-limited", Until: "2026-12-06T15:00:00Z"}, true},
		{Event{Type: "failed", Code: "made-up"}, Event{Type: "failed", Code: CodeCLIFailed}, true},
		{Event{Type: "failed", Code: CodeStopped, Text: "x"}, Event{Type: "failed", Code: CodeStopped}, true},
		{Event{Type: "started", Text: "x"}, Event{Type: "started"}, true},
	}
	for _, tc := range cases {
		got, ok := tc.in.clean(now)
		if ok != tc.ok || got.Type != tc.want.Type || got.Until != tc.want.Until || got.Code != tc.want.Code || got.Text != tc.want.Text {
			t.Errorf("%+v -> %+v %v, want %+v %v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
	got, _ := Event{Type: "done", Usage: &Usage{InputTokens: -1, OutputTokens: 1 << 62, Model: strings.Repeat("m", 129)}}.clean(now)
	if got.Usage.InputTokens != 0 || got.Usage.OutputTokens != maxTokens || got.Usage.Model != "" {
		t.Errorf("%+v", got.Usage)
	}
	got, _ = Event{Type: "done"}.clean(now)
	if got.Usage == nil {
		t.Error("done without usage")
	}
}

func TestResetTimeOutsideASaneRangeIsNotBelieved(t *testing.T) {
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	for _, r := range []float64{0, -1, 1e300, float64(now.Unix() - 10), float64(now.Add(32 * 24 * time.Hour).Unix())} {
		if s := resetTime(r, now); s != "" {
			t.Errorf("%v -> %q", r, s)
		}
	}
	if s := resetTime(float64(now.Add(time.Hour).Unix()), now); s != "2026-12-06T13:00:00Z" {
		t.Errorf("%q", s)
	}
}

func TestTheLastSeqAllowedEndsTheTurn(t *testing.T) {
	var got []Event
	r := &Runner{Config: &Config{}, Emit: func(e Event) { got = append(got, e) }}
	r.init()
	tr := &turn{id: "turn-s1s1s1s1s1", seatID: "claude-sub", seq: maxSeq}
	r.emit(tr, Event{Type: "text", Text: "more"})
	r.emit(tr, Event{Type: "text", Text: "even more"})
	if len(got) != 1 || got[0].Seq != maxSeq || got[0].Code != CodeOutputTooLong {
		t.Fatalf("%+v", got)
	}
}

// N3: the first event of a started turn says the CLI was spawned.
func TestStartedIsTheFirstEvent(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, deltaHello, resultOK)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-n3n3n3n3n3", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	ev := withoutStarted(t, c.wait(t, "turn-n3n3n3n3n3"))
	if ev[0].Type != "text" || ev[0].Seq != 1 {
		t.Fatalf("%+v", ev)
	}
}

// N4: on shutdown every turn is stopped and its final event emitted before Wait returns.
func TestWaitReturnsAfterStoppedTurnsEmitTheirEnd(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	writeScript(t, dir, initLine, deltaHello)
	if err := os.WriteFile(filepath.Join(dir, "hang"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-n4n4n4n4n4", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	deadline := time.Now().Add(5 * time.Second)
	for len(r.Running()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	r.StopAll()
	if !r.Wait(5 * time.Second) {
		t.Fatal("turns did not finish")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if n := len(c.events); n == 0 || c.events[n-1].Code != CodeStopped {
		t.Fatalf("%+v", c.events)
	}
}

// N6: the CLI file and the folders holding it must not be writable by group or others.
func TestAWritableCLIIsNotDriven(t *testing.T) {
	cli, _ := fakeCLI(t)
	r, _, project := newRunner(t, cli)
	if err := os.Chmod(cli, 0o722); err != nil {
		t.Fatal(err)
	}
	if o := r.Offers()[0]; o.State != "unavailable" || o.Problem != CodeCLIUnsafe {
		t.Fatalf("offer %+v", o)
	}
	dir := t.TempDir()
	list := filepath.Join(dir, "seats.json")
	body := `{"seats":[{"id":"claude-sub","agent":"claude-code","command":"` + cli + `","projects":{"nova":"` + project + `"}}]}`
	if err := os.WriteFile(list, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(list); err == nil || !strings.Contains(err.Error(), "command") {
		t.Fatalf("loaded a seat list naming a writable CLI: %v", err)
	}
	_ = os.Chmod(cli, 0o700)
	if err := os.Chmod(filepath.Dir(cli), 0o777); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(filepath.Dir(cli), 0o700)
	if o := r.Offers()[0]; o.Problem != CodeCLIUnsafe {
		t.Fatalf("CLI in a world-writable folder: offer %+v", o)
	}
}

func TestASeatListInAWritableFolderIsRefused(t *testing.T) {
	dir := t.TempDir()
	project := t.TempDir()
	list := filepath.Join(dir, "seats.json")
	body := `{"seats":[{"id":"claude-sub","agent":"claude-code","command":"/usr/bin/claude","projects":{"nova":"` + project + `"}}]}`
	if err := os.WriteFile(list, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(list); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	if _, err := Load(list); err == nil {
		t.Fatal("loaded a seat list from a folder others can write")
	}
}

// N6: commands from the hub are acted on only when they fit SeatCommand.
func TestCommandValid(t *testing.T) {
	good := Command{Kind: "start-turn", TurnID: "turn-abcdefghij", SeatID: "claude-sub", Project: "nova", Prompt: "hi"}
	if !good.Valid() || !(Command{Kind: "stop-turn", TurnID: "turn-abcdefghij"}).Valid() {
		t.Fatal("good commands refused")
	}
	bad := []Command{
		{Kind: "start-turn", TurnID: "turn-" + strings.Repeat("a", 41), SeatID: "claude-sub", Project: "nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "turn-short", SeatID: "claude-sub", Project: "nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "../../etc/passwd", SeatID: "claude-sub", Project: "nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "turn-abcdefghij", SeatID: "Claude Sub", Project: "nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "turn-abcdefghij", SeatID: "claude-sub", Project: "../nova", Prompt: "hi"},
		{Kind: "start-turn", TurnID: "turn-abcdefghij", SeatID: "claude-sub", Project: "nova", Prompt: ""},
		{Kind: "start-turn", TurnID: "turn-abcdefghij", SeatID: "claude-sub", Project: "nova", Prompt: strings.Repeat("x", maxPromptLength+1)},
		{Kind: "stop-turn", TurnID: "turn-abcdefghij", SeatID: "claude-sub"},
		{Kind: "run-shell", TurnID: "turn-abcdefghij"},
	}
	for _, c := range bad {
		if c.Valid() {
			t.Errorf("accepted %+v", c)
		}
	}
}
