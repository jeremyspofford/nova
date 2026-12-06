package seats

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// PR #8 review 5, N4: the hub stops a reply nobody listens to and starts the
// next one; both commands can come in one poll answer.
func TestAStartRightAfterAStopIsNotBusy(t *testing.T) {
	cli := scriptCLI(t, `if grep -q hang; then sleep 30; fi
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'
`)
	cfg := &Config{Seats: []SeatConfig{{ID: "claude-sub", Agent: "claude-code", Command: cli, Projects: map[string]string{"nova": t.TempDir()}, TurnTimeoutSeconds: 30}}}
	if err := cfg.check(); err != nil {
		t.Fatal(err)
	}
	c := &collector{}
	r := &Runner{Config: cfg, Host: ProcessHost{}, Emit: c.emit, StopGrace: 100 * time.Millisecond, ProbeDir: filepath.Join(t.TempDir(), "cli-probe")}
	start := func(id, prompt string) {
		r.Handle(context.Background(), Command{Kind: "start-turn", TurnID: id, SeatID: "claude-sub", Project: "nova", Prompt: prompt})
	}
	start("turn-aaaaaaaaaa", "hang")
	r.Handle(context.Background(), Command{Kind: "stop-turn", TurnID: "turn-aaaaaaaaaa"})
	start("turn-bbbbbbbbbb", "hi")
	if ev := c.wait(t, "turn-bbbbbbbbbb"); ev[len(ev)-1].Type != "done" {
		t.Fatalf("the turn after the stop: %+v", ev)
	}
	if ev := c.wait(t, "turn-aaaaaaaaaa"); ev[len(ev)-1].Type != "failed" || ev[len(ev)-1].Code != CodeStopped {
		t.Fatalf("the stopped turn: %+v", ev)
	}
	if !r.Wait(10 * time.Second) {
		t.Fatal("the turns' CLIs were not stopped")
	}
}
