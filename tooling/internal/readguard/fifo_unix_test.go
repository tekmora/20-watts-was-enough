//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package readguard

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestScannerRefusesFIFO(t *testing.T) {
	dir := t.TempDir()
	const path = "pipe.go"
	if err := syscall.Mkfifo(filepath.Join(dir, path), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := root.Close(); err != nil {
			t.Error(err)
		}
	})
	done := make(chan error, 1)
	go func() { done <- checkGoSource(root, path, validateReadGuardComments) }()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "pipe.go: expected regular Go source") {
			t.Fatalf("expected FIFO refusal, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("scanner blocked opening a FIFO")
	}
}
