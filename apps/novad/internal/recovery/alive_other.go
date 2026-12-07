//go:build !unix

package recovery

// pidRuns cannot tell here.
func pidRuns(int) string { return "unknown" }

const openFlags = 0
