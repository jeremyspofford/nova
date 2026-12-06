package seats

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Host starts a CLI for one turn. The default is ProcessHost (a child
// process); a herdr host (a pane in the owner's herdr session) can stand
// behind the same seam later (owner decision item D1).
type Host interface {
	Start(ctx context.Context, spec Spec) (Proc, error)
}

// Spec is what to start: a program from the allow-list, the arguments a
// driver built, the project folder, and the prompt for standard input.
type Spec struct {
	Command string
	Args    []string
	Dir     string
	Stdin   []byte
}

// Proc is a started CLI.
type Proc interface {
	// Stdout is the CLI's standard output.
	Stdout() io.Reader
	// Wait waits for the CLI itself to exit; nil for a zero exit status. It
	// does not wait for whatever else holds the output open.
	Wait() error
	// Interrupt asks it to end its turn (SIGINT to its process group).
	Interrupt()
	// Kill ends it and everything it started (SIGKILL to its process group).
	// Safe to call more than once and after Wait.
	Kill()
	// Close closes novad's end of the output, so a read blocked on it returns.
	Close()
}

// ProcessHost runs the CLI as a child process in its own process group, with
// an allow-listed environment (ChildEnv). Its standard error is discarded: it
// may hold the owner's content and is never logged.
type ProcessHost struct{}

type process struct {
	cmd *exec.Cmd
	out *os.File
}

func (ProcessHost) Start(ctx context.Context, spec Spec) (Proc, error) {
	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = spec.Dir
	cmd.Stdin = bytes.NewReader(spec.Stdin)
	cmd.Stderr = nil
	cmd.Env = ChildEnv(os.Environ())
	// Wait does not hang on a grandchild that keeps standard input open.
	cmd.WaitDelay = 2 * time.Second
	setGroup(cmd)
	// novad's own pipe, not StdoutPipe: Wait never closes it under a reader,
	// and the reader sees everything the CLI wrote.
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdout = w
	if err := cmd.Start(); err != nil {
		r.Close()
		w.Close()
		return nil, err
	}
	w.Close()
	return &process{cmd: cmd, out: r}, nil
}

func (p *process) Stdout() io.Reader { return p.out }
func (p *process) Wait() error       { return p.cmd.Wait() }
func (p *process) Interrupt()        { interrupt(p.cmd) }
func (p *process) Kill()             { kill(p.cmd) }
func (p *process) Close()            { p.out.Close() }

// childEnvNames are the variables a CLI gets from novad's environment, by
// name; LC_* and XDG_* by prefix. CLAUDE_CONFIG_DIR is where Claude Code keeps
// its subscription login when it is not ~/.claude
// (https://code.claude.com/docs/en/authentication); HOME finds the default.
var childEnvNames = map[string]bool{
	"HOME": true, "PATH": true, "USER": true, "LOGNAME": true, "LANG": true,
	"TERM": true, "TMPDIR": true, "SHELL": true, "CLAUDE_CONFIG_DIR": true,
}

// neverPassed are prefixes and suffixes of names no CLI gets, even if a name
// above matched: an API key, a cloud provider switch or any token would make
// a subscription seat bill elsewhere or hand the CLI a secret.
var (
	neverPrefixes = []string{"ANTHROPIC_", "CLAUDE_CODE_USE_", "AWS_", "GOOGLE_", "OPENAI_", "NOVA"}
	neverSuffixes = []string{"_TOKEN", "_KEY", "_SECRET"}
	neverNames    = map[string]bool{"GH_TOKEN": true, "GITHUB_TOKEN": true}
)

// ChildEnv is the environment a CLI runs with: only the allow-listed
// variables of env, never a secret-shaped one.
func ChildEnv(env []string) []string {
	var out []string
	for _, kv := range env {
		name, _, ok := strings.Cut(kv, "=")
		if ok && childEnvAllowed(name) {
			out = append(out, kv)
		}
	}
	return out
}

func childEnvAllowed(name string) bool {
	upper := strings.ToUpper(name)
	if neverNames[upper] {
		return false
	}
	for _, p := range neverPrefixes {
		if strings.HasPrefix(upper, p) {
			return false
		}
	}
	for _, s := range neverSuffixes {
		if strings.HasSuffix(upper, s) {
			return false
		}
	}
	return childEnvNames[name] || strings.HasPrefix(name, "LC_") || strings.HasPrefix(name, "XDG_")
}
