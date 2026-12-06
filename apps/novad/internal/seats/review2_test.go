package seats

// Review 2 of PR #22 (the hardening follow-up): reads stay in the project,
// no transcript on disk, a seat is free once its turn's end is sent, a CLI
// that closes its output but lives on is ended, link chains are checked hop
// by hop, "not signed in" lasts until a probe says otherwise, and the CLI
// dies with novad.

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Item 1 + 2: the pinned settings block reads outside the working
// directories, and the session is not saved to disk.
func TestTheArgvBlocksOutsideReadsAndSessionPersistence(t *testing.T) {
	var settings string
	persist := false
	for i, a := range ClaudeReadOnlyArgs {
		if a == "--settings" && i+1 < len(ClaudeReadOnlyArgs) {
			settings = ClaudeReadOnlyArgs[i+1]
		}
		if a == "--no-session-persistence" {
			persist = true
		}
	}
	if settings != `{"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}` {
		t.Fatalf("--settings %q", settings)
	}
	if !persist {
		t.Fatalf("argv %q has no --no-session-persistence", ClaudeReadOnlyArgs)
	}
	// 2.1.323 is the first release that also removes long tool results of a
	// --no-session-persistence run from disk.
	if got := (ClaudeCode{}).MinVersion(); got != (Version{2, 1, 323}) {
		t.Fatalf("MinVersion %s", got)
	}
}

// Item 1: a project folder that is /, $HOME, an ancestor of $HOME or a
// top-level folder is refused, also when reached through a link.
func TestProjectFoldersThatAreTooWideAreRefused(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "home", "me")
	project := filepath.Join(home, "code", "nova")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	linkToHome := filepath.Join(base, "h")
	if err := os.Symlink(home, linkToHome); err != nil {
		t.Fatal(err)
	}
	check := func(dir string) error {
		cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: "/bin/sh", Projects: map[string]string{"nova": dir}}}}
		return cfg.check()
	}
	for _, dir := range []string{"/", home, home + "/", filepath.Join(base, "home"), base, linkToHome, "/usr", "/etc", "/tmp", "/home"} {
		if _, err := os.Stat(dir); err != nil {
			continue // not on this system
		}
		if err := check(dir); err == nil || !strings.Contains(err.Error(), "too wide") {
			t.Errorf("project folder %s: err = %v, want refused as too wide", dir, err)
		}
	}
	if err := check(project); err != nil {
		t.Fatalf("a project under HOME: %v", err)
	}
}

// Item 5: a turn counts as finished for "busy" once its end is sent; the CLI
// is still stopped (and its group killed) in the background.
func TestASeatIsFreeOnceItsTurnEndIsSent(t *testing.T) {
	pidDir := t.TempDir()
	cli := scriptCLI(t, `cat >/dev/null
(trap '' INT; exec sleep 60) >/dev/null 2>&1 &
echo $! > '`+pidDir+`'/pid.$$
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'
trap '' INT
sleep 5
`)
	project := t.TempDir()
	cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": project}, TurnTimeoutSeconds: 30}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	c := &collector{}
	r := &Runner{Config: cfg, Host: ProcessHost{}, Emit: c.emit, StopGrace: time.Second, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-aaaaaaaaaa", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if ev := c.wait(t, "turn-aaaaaaaaaa"); ev[len(ev)-1].Type != "done" {
		t.Fatalf("first turn %+v", ev)
	}
	if got := r.Running(); len(got) != 0 {
		t.Fatalf("running after done: %v", got)
	}
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-bbbbbbbbbb", SeatID: "claude-sub", Project: "nova", Prompt: "hi again"})
	if ev := c.wait(t, "turn-bbbbbbbbbb"); ev[0].Type != "started" || ev[len(ev)-1].Type != "done" {
		t.Fatalf("second turn right after the first one's done: %+v", ev)
	}
	if !r.Wait(10 * time.Second) {
		t.Fatal("the turns' CLIs were not stopped")
	}
	pids, _ := filepath.Glob(filepath.Join(pidDir, "pid.*"))
	if len(pids) != 2 {
		t.Fatalf("pid files %v", pids)
	}
	for _, p := range pids {
		assertDead(t, p)
	}
}

// Item 6: a CLI that closes its output and keeps running is killed after a
// short grace, and the turn ends with cli-failed (not after the turn timeout).
func TestClosedOutputAndAliveIsEndedAfterTheGrace(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pid")
	cli := scriptCLI(t, "cat >/dev/null\necho $$ > '"+pidFile+"'\nexec 1>&-\nsleep 30\n")
	project := t.TempDir()
	cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": project}, TurnTimeoutSeconds: 60}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	c := &collector{}
	r := &Runner{Config: cfg, Host: ProcessHost{}, Emit: c.emit, StopGrace: 200 * time.Millisecond, OutputGrace: 300 * time.Millisecond, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}
	start := time.Now()
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-cccccccccc", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	ev := c.wait(t, "turn-cccccccccc")
	if last := ev[len(ev)-1]; last.Type != "failed" || last.Code != CodeCLIFailed {
		t.Fatalf("events %+v", ev)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("ended after %s", d)
	}
	if !r.Wait(5 * time.Second) {
		t.Fatal("the turn did not finish")
	}
	assertDead(t, pidFile)
	if d := r.outputGrace(); (&Runner{}).outputGrace() != 5*time.Second || d != 300*time.Millisecond {
		t.Fatalf("default output grace")
	}
}

// Item 7: every hop of a link chain is checked, not only the first link's
// folder and the final file's.
func TestALinkChainThroughAnOpenFolderIsRefused(t *testing.T) {
	base := t.TempDir()
	open := filepath.Join(base, "open")
	safe := filepath.Join(base, "safe")
	mine := filepath.Join(base, "mine")
	for _, d := range []string{open, safe, mine} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(open, 0o777); err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(safe, "seats.json")
	if err := os.WriteFile(real, []byte(`{"seats":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	hop := filepath.Join(open, "hop")
	if err := os.Symlink(real, hop); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(mine, "seats.json")
	if err := os.Symlink(hop, link); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(link, false); err == nil || !strings.Contains(err.Error(), open) {
		t.Fatalf("privateFile(chain through %s) = %v", open, err)
	}
	// A relative hop through private folders is fine.
	hop2 := filepath.Join(safe, "hop2")
	if err := os.Symlink("seats.json", hop2); err != nil {
		t.Fatal(err)
	}
	link2 := filepath.Join(mine, "seats2.json")
	if err := os.Symlink("../safe/hop2", link2); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(link2, false); err != nil {
		t.Fatalf("private chain: %v", err)
	}
	// A loop is refused, not followed forever.
	loop := filepath.Join(mine, "loop")
	if err := os.Symlink(loop, loop); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(loop, false); err == nil {
		t.Fatal("a link loop was accepted")
	}
}

// Item 8: "not signed in" lasts until a sign-in probe succeeds; it does not
// lapse after a minute.
func TestNotSignedInLastsUntilAProbeSucceeds(t *testing.T) {
	cli, dir := fakeCLI(t)
	r, c, _ := newRunner(t, cli)
	now := time.Now()
	var mu sync.Mutex
	signedIn := false
	var probes [][]string
	r.Now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	r.CLIProbe = func(_ context.Context, command string, args []string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if command != cli {
			t.Errorf("probe ran %s", command)
		}
		probes = append(probes, args)
		if !signedIn {
			return `{"loggedIn":false}`, errors.New("exit status 1")
		}
		return `{"loggedIn":true}`, nil
	}
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	writeScript(t, dir, initLine, `{"type":"assistant","parent_tool_use_id":null,"error":"authentication_failed","message":{"content":[]}}`)
	r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: "turn-hhhhhhhhhh", SeatID: "claude-sub", Project: "nova", Prompt: "hi"})
	if ev := c.wait(t, "turn-hhhhhhhhhh"); ev[len(ev)-1].Code != CodeNotSignedIn {
		t.Fatalf("%+v", ev)
	}
	offer := func() Offer { return r.Offers()[0] }
	if o := offer(); o.Problem != CodeNotSignedIn {
		t.Fatalf("offer %+v", o)
	}
	advance(10 * time.Minute)
	if o := offer(); o.State != "unavailable" || o.Problem != CodeNotSignedIn {
		t.Fatalf("offer after 10 minutes without a good probe: %+v", o)
	}
	_ = offer() // the probe is not run again right away
	mu.Lock()
	n := len(probes)
	if n != 1 || strings.Join(probes[0], " ") != strings.Join((ClaudeCode{}).AuthProbeArgs(), " ") {
		t.Fatalf("probes %q", probes)
	}
	signedIn = true
	mu.Unlock()
	if o := offer(); o.Problem != CodeNotSignedIn {
		t.Fatalf("probed again too soon: %+v", o)
	}
	advance(2 * time.Minute)
	if o := offer(); o.State != "available" {
		t.Fatalf("offer after a good probe: %+v", o)
	}
}

// Item 11: on Linux the CLI gets SIGKILL when novad dies (Pdeathsig).
func TestTheCLIDiesWithNovad(t *testing.T) {
	if os.Getenv("NOVAD_SEATS_DEATH_HELPER") != "" {
		// The helper: start a CLI that ignores SIGINT and SIGTERM, say its pid, die hard.
		cli := os.Getenv("NOVAD_SEATS_DEATH_HELPER")
		p, err := ProcessHost{}.Start(context.Background(), Spec{Command: cli, Args: []string{"x"}, Dir: os.TempDir()})
		if err != nil {
			os.Exit(3)
		}
		_ = p
		time.Sleep(300 * time.Millisecond) // the CLI wrote its pid
		os.Exit(0)
	}
	if !pdeathsigSupported {
		t.Skip("no parent-death signal on this system (see proc_other.go / proc_unix.go)")
	}
	pidFile := filepath.Join(t.TempDir(), "pid")
	cli := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\ntrap '' INT TERM\necho $$ > '"+pidFile+"'\nexec sleep 60\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run", "^TestTheCLIDiesWithNovad$")
	cmd.Env = append(os.Environ(), "NOVAD_SEATS_DEATH_HELPER="+cli)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("helper: %v %s", err, out)
	}
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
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
	t.Fatalf("the CLI (pid %d) outlived novad", pid)
}
