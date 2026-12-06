//go:build unix

package seats

import (
	"os"
	"os/exec"
	"syscall"
)

// setGroup puts the CLI in its own process group, so stopping a turn also
// stops whatever the CLI started (a shell command, a subagent).
func setGroup(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

func interrupt(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGINT)
	}
}

func kill(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}

// ownedBySelf: the file's owner is this user (or root, when allowRoot).
func ownedBySelf(st os.FileInfo, allowRoot bool) bool {
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	uid := int(sys.Uid)
	return uid == os.Getuid() || (allowRoot && uid == 0)
}
