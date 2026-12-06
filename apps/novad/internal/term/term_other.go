//go:build !linux && !darwin

package term

func noEcho(uintptr) (func(), bool) { return func() {}, false }
