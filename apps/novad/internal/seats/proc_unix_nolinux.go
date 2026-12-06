//go:build unix && !linux

package seats

import "syscall"

// pdeathsigSupported: macOS and the BSDs (as built here) have no parent-death
// signal in Go's SysProcAttr. When novad shuts down normally it stops every
// turn and kills each turn's process group (Runner.StopAll, Wait). When novad
// is killed hard, the CLI is orphaned: novad's end of its output pipe is
// closed, so the CLI dies on its next write (SIGPIPE), and otherwise ends at
// the end of its turn. novad's next start does not adopt or kill it.
const pdeathsigSupported = false

func dieWithNovad(*syscall.SysProcAttr) {}
