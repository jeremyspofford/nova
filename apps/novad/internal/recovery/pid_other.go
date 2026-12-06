//go:build !unix

package recovery

// pidAlive cannot tell here: a restore that started is shown as running,
// with the way out if it is not (--recover).
func pidAlive(pid int) bool { return pid > 0 }
