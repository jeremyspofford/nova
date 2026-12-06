//go:build unix

package recovery

import (
	"errors"
	"syscall"
)

// pidAlive reports whether a process with this pid runs on this machine
// (a process of another user counts: EPERM).
func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
