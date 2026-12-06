package seats

// Review 3 of the seat-driving hardening (PR #23): the version check and the
// sign-in probe run in a private folder with pinned settings, auto memory is
// off for a turn, links to folders along a path are checked, and an unknown
// home folder refuses the seat list.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pinnedSettings(t *testing.T) map[string]any {
	t.Helper()
	for i, a := range ClaudeReadOnlyArgs {
		if a == "--settings" && i+1 < len(ClaudeReadOnlyArgs) {
			var m map[string]any
			if err := json.Unmarshal([]byte(ClaudeReadOnlyArgs[i+1]), &m); err != nil {
				t.Fatal(err)
			}
			return m
		}
	}
	t.Fatal("no --settings in the argv")
	return nil
}

// Item 2: a turn neither reads nor writes the auto memory folder.
func TestTheArgvTurnsAutoMemoryOff(t *testing.T) {
	m := pinnedSettings(t)
	if m["autoMemoryEnabled"] != false {
		t.Fatalf("autoMemoryEnabled = %v, want false", m["autoMemoryEnabled"])
	}
	if m["disableAllHooks"] != true {
		t.Fatalf("disableAllHooks = %v (it also stops the owner's own mods)", m["disableAllHooks"])
	}
}

// Item 1: `auth status` reads no project settings and runs no hooks; the
// flags go before the verb (the subcommand itself rejects them).
func TestTheSignInProbeArgvPinsTheSettings(t *testing.T) {
	want := []string{"--setting-sources", "user", "--settings", `{"disableAllHooks":true}`, "auth", "status"}
	if got := (ClaudeCode{}).AuthProbeArgs(); strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("AuthProbeArgs %q, want %q", got, want)
	}
}

// probeCLI is a CLI that records its folder, arguments and environment.
func probeCLI(t *testing.T) (cli, out string) {
	t.Helper()
	out = t.TempDir()
	cli = filepath.Join(out, "claude")
	script := "#!/bin/sh\nD='" + out + "'\npwd -P > \"$D/cwd\"\nprintf '%s\\n' \"$@\" > \"$D/args\"\nenv > \"$D/env\"\nexit 0\n"
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return cli, out
}

func readLines(t *testing.T, path string) []string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
}

// Item 1: the sign-in probe (and the version check) run in novad's own
// private folder, created 0700, with the turn's allow-listed environment.
func TestTheSignInProbeRunsInAPrivateFolderWithTheTurnEnvironment(t *testing.T) {
	cli, out := probeCLI(t)
	t.Setenv("ANTHROPIC_API_KEY", "must-not-reach-the-cli")
	t.Setenv("NOVAD_SECRET_SETTING", "must-not-reach-the-cli")
	t.Setenv("SOME_OTHER_VAR", "not-allow-listed")
	state, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	probeDir := filepath.Join(state, "cli-probe")
	r := &Runner{Config: &Config{}, ProbeDir: probeDir}
	r.init()
	args := (ClaudeCode{}).AuthProbeArgs()
	if _, err := r.CLIProbe(context.Background(), cli, args); err != nil {
		t.Fatal(err)
	}
	st, err := os.Lstat(probeDir)
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0o700 {
		t.Fatalf("probe folder %v %v", st, err)
	}
	if cwd := readLines(t, filepath.Join(out, "cwd")); cwd[0] != probeDir {
		t.Fatalf("probe ran in %q, want %q", cwd[0], probeDir)
	}
	if got := readLines(t, filepath.Join(out, "args")); strings.Join(got, "\x00") != strings.Join(args, "\x00") {
		t.Fatalf("probe argv %q", got)
	}
	shellOwn := map[string]bool{"PWD": true, "SHLVL": true, "_": true, "OLDPWD": true}
	sawHome := false
	for _, kv := range readLines(t, filepath.Join(out, "env")) {
		name, _, _ := strings.Cut(kv, "=")
		if name == "HOME" {
			sawHome = true
		}
		if !shellOwn[name] && !childEnvAllowed(name) {
			t.Errorf("the probe got %s", name)
		}
	}
	if !sawHome {
		t.Error("HOME must reach the probe")
	}
	// The version check runs the same way.
	if _, err := r.CLIVersion(context.Background(), cli, []string{"--version"}); err != nil {
		t.Fatal(err)
	}
	if cwd := readLines(t, filepath.Join(out, "cwd")); cwd[0] != probeDir {
		t.Fatalf("version check ran in %q", cwd[0])
	}
}

// Item 1: without a private folder novad does not run the CLI at all.
func TestTheSignInProbeRefusesAFolderOthersCanWrite(t *testing.T) {
	cli, out := probeCLI(t)
	base := t.TempDir()
	open := filepath.Join(base, "open")
	if err := os.Mkdir(open, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0o777); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(base, "linked")
	if err := os.Symlink(t.TempDir(), linked); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"", "relative/cli-probe", open, linked, filepath.Join(open, "cli-probe")} {
		r := &Runner{Config: &Config{}, ProbeDir: dir}
		r.init()
		if _, err := r.CLIProbe(context.Background(), cli, []string{"auth", "status"}); err == nil {
			t.Errorf("probe folder %q was accepted", dir)
		}
		if _, err := os.Stat(filepath.Join(out, "cwd")); err == nil {
			t.Fatalf("the CLI ran with probe folder %q", dir)
		}
	}
}

// Item 4: a link to a folder anywhere along the path counts: the folder that
// holds it must be private too.
func TestALinkToAFolderAlongThePathIsChecked(t *testing.T) {
	base := t.TempDir()
	open := filepath.Join(base, "open")
	safe := filepath.Join(base, "safe")
	mine := filepath.Join(base, "mine")
	for _, d := range []string{open, safe, mine, filepath.Join(safe, "sub")} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(open, 0o777); err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(safe, "sub", "seats.json")
	if err := os.WriteFile(real, []byte(`{"seats":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// open/dir -> safe/sub: the path names the file through a folder link
	// that anyone can swap.
	if err := os.Symlink(filepath.Join(safe, "sub"), filepath.Join(open, "dir")); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(filepath.Join(open, "dir", "seats.json"), false); err == nil || !strings.Contains(err.Error(), open) {
		t.Fatalf("path through a folder link in %s: %v", open, err)
	}
	// mine/cfg -> open/dir/seats.json: the folder link is inside a file link's target.
	if err := os.Symlink(filepath.Join(open, "dir", "seats.json"), filepath.Join(mine, "cfg")); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(filepath.Join(mine, "cfg"), false); err == nil || !strings.Contains(err.Error(), open) {
		t.Fatalf("file link through a folder link in %s: %v", open, err)
	}
	// mine/d -> ../safe/sub, and a path through it with ".." (after the link,
	// as the kernel reads it: safe/sub/../sub): private all the way.
	if err := os.Symlink("../safe/sub", filepath.Join(mine, "d")); err != nil {
		t.Fatal(err)
	}
	if err := privateFile(mine+"/d/../sub/seats.json", false); err != nil {
		t.Fatalf("private folder link: %v", err)
	}
}

// Item 4: with HOME unset or empty, novad cannot tell whether a project
// folder holds the home folder, so it refuses the seat list.
func TestAnUnknownHomeFolderRefusesTheSeatList(t *testing.T) {
	project := t.TempDir()
	cfg := func() *Config {
		return &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: "/bin/sh", Projects: map[string]string{"nova": project}}}}
	}
	t.Setenv("HOME", "")
	if err := cfg().check(); err == nil || !strings.Contains(err.Error(), "HOME") {
		t.Fatalf("empty HOME: %v", err)
	}
	os.Unsetenv("HOME")
	if err := cfg().check(); err == nil || !strings.Contains(err.Error(), "HOME") {
		t.Fatalf("unset HOME: %v", err)
	}
	t.Setenv("HOME", "relative/home")
	if err := cfg().check(); err == nil || !strings.Contains(err.Error(), "HOME") {
		t.Fatalf("relative HOME: %v", err)
	}
}
