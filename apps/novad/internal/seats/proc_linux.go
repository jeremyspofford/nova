//go:build linux

package seats

import "syscall"

// pdeathsigSupported: Linux sends the CLI SIGKILL when novad dies, however
// it dies (a crash, kill -9, the OOM killer).
const pdeathsigSupported = true

// dieWithNovad makes the kernel send the CLI SIGKILL when novad exits.
//
// Pdeathsig fires when the OS thread that started the child exits, not only
// the process. Go keeps its threads for the life of the process unless a
// goroutine locked to one (runtime.LockOSThread) exits while locked; novad
// starts CLIs from ordinary goroutines and locks no thread. It reaches the
// CLI only: a process the CLI started is in the CLI's group but gets no
// signal from the kernel; with its parent gone and novad's end of the output
// pipe closed, it dies on its next write (SIGPIPE) or runs to its end.
func dieWithNovad(a *syscall.SysProcAttr) { a.Pdeathsig = syscall.SIGKILL }
