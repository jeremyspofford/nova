package term

import (
	"os"
	"strconv"
	"syscall"
	"testing"
	"unsafe"
)

// openPTY opens a pseudo-terminal pair with the standard library only.
func openPTY(t *testing.T) (master, slave *os.File) {
	t.Helper()
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("no /dev/ptmx here: %v", err)
	}
	var unlock int32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); e != 0 {
		t.Fatal(e)
	}
	var n uint32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); e != 0 {
		t.Fatal(e)
	}
	s, err := os.OpenFile("/dev/pts/"+strconv.Itoa(int(n)), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close(); m.Close() })
	return m, s
}

func echoOn(t *testing.T, f *os.File) bool {
	t.Helper()
	var tio syscall.Termios
	if err := ioctl(f.Fd(), ioctlGet, &tio); err != nil {
		t.Fatal(err)
	}
	return tio.Lflag&syscall.ECHO != 0
}

func TestNoEchoOnATerminalAndRestore(t *testing.T) {
	_, s := openPTY(t)
	if !echoOn(t, s) {
		t.Fatal("a fresh terminal should echo")
	}
	restore, isTTY := NoEcho(s.Fd())
	if !isTTY {
		t.Fatal("a pty is a terminal")
	}
	if echoOn(t, s) {
		t.Fatal("echo still on while the code is typed")
	}
	restore()
	if !echoOn(t, s) {
		t.Fatal("echo not restored")
	}
}

func TestNoEchoLeavesAPipeAlone(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	restore, isTTY := NoEcho(r.Fd())
	restore()
	if isTTY {
		t.Fatal("a pipe is not a terminal")
	}
}
