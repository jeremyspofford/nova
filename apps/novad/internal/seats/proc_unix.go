//go:build unix

package seats

import (
	"os"
	"os/exec"
	"syscall"
)

// setGroup puts the CLI in its own process group, so stopping a turn also
// stops whatever the CLI started (a shell command, a subagent); on Linux the
// CLI also dies with novad (dieWithNovad).
func setGroup(cmd *exec.Cmd) {
	a := &syscall.SysProcAttr{Setpgid: true}
	dieWithNovad(a)
	cmd.SysProcAttr = a
}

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
