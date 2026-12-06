//go:build !unix

package seats

import (
	"os"
	"os/exec"
)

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
