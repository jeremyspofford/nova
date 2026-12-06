package seats

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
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
	// Wait waits for it to exit; nil for a zero exit status.
	Wait() error
	// Interrupt asks it to end its turn (SIGINT); Kill ends it and anything it started.
	Interrupt()
	Kill()
}

// ProcessHost runs the CLI as a child process in its own process group, with
// novad's environment minus novad's own NOVAD_* settings. Its standard error
// is discarded: it may hold the owner's content and is never logged.
type ProcessHost struct{}

type process struct {
	cmd *exec.Cmd
	out io.ReadCloser
}

func (ProcessHost) Start(ctx context.Context, spec Spec) (Proc, error) {
	cmd := exec.Command(spec.Command, spec.Args...)
	cmd.Dir = spec.Dir
	cmd.Stdin = bytes.NewReader(spec.Stdin)
	cmd.Stderr = nil
	cmd.Env = childEnv()
	setGroup(cmd)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &process{cmd: cmd, out: out}, nil
}

func (p *process) Stdout() io.Reader { return p.out }
func (p *process) Wait() error       { return p.cmd.Wait() }
func (p *process) Interrupt()        { interrupt(p.cmd) }
func (p *process) Kill()             { kill(p.cmd) }

func childEnv() []string {
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "NOVAD_") {
			env = append(env, kv)
		}
	}
	return env
}
