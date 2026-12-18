//go:build !darwin && !dragonfly && !freebsd && !linux && !netbsd && !openbsd

package readguard

import "testing"

func TestScannerRefusesFIFO(t *testing.T) {
	t.Skip("requires a Unix target with syscall.Mkfifo")
}
