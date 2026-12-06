//go:build !unix

package seats

import (
	"os"
	"os/exec"
)

// pdeathsigSupported: Windows has no parent-death signal for a plain child
// process (a Job Object with KILL_ON_JOB_CLOSE would be the equivalent; not
// built). A CLI outlives a novad that is killed hard; on a normal shutdown
// novad stops every turn first.
const pdeathsigSupported = false

func setGroup(*exec.Cmd) {}

func interrupt(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func kill(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

// ownedBySelf: ownership is not checked on this system (only the mode bits are).
func ownedBySelf(os.FileInfo, bool) bool { return true }
