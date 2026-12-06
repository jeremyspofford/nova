// Package term turns terminal echo off while the pairing code is typed, so
// the code is not left on the screen (or in a terminal's scrollback). Only
// where the standard library can do it: Linux and macOS. Elsewhere, and when
// the input is not a terminal (a pipe, a test), it does nothing.
package term

// NoEcho turns echo off on fd when it is a terminal. restore puts the
// terminal back as it was; isTerminal says whether fd was one.
func NoEcho(fd uintptr) (restore func(), isTerminal bool) {
	return noEcho(fd)
}
