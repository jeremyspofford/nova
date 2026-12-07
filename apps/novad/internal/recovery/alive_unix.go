//go:build unix

package recovery

import (
	"errors"
	"syscall"
)

// pidRuns reports whether a process with this pid runs on this machine
// ("yes"; a process of another user counts) or not ("dead").
func pidRuns(pid int) string {
	if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
		return "dead"
	}
	return "yes"
}

// openFlags: never wait for a pipe's other end.
const openFlags = syscall.O_NONBLOCK
