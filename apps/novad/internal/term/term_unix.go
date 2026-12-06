//go:build linux || darwin

package term

import (
	"syscall"
	"unsafe"
)

func ioctl(fd, req uintptr, t *syscall.Termios) error {
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(unsafe.Pointer(t))); e != 0 {
		return e
	}
	return nil
}

func noEcho(fd uintptr) (func(), bool) {
	var t syscall.Termios
	if ioctl(fd, ioctlGet, &t) != nil {
		return func() {}, false
	}
	old := t
	t.Lflag &^= syscall.ECHO
	t.Lflag |= syscall.ECHONL // the Enter key still moves to the next line
	if ioctl(fd, ioctlSet, &t) != nil {
		return func() {}, true
	}
	return func() { _ = ioctl(fd, ioctlSet, &old) }, true
}
