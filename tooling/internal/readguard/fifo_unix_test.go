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
	t.Run("existing", func(t *testing.T) { testFIFO(t, false) })
	t.Run("swapped-before-open", func(t *testing.T) { testFIFO(t, true) })
}

func testFIFO(t *testing.T, swap bool) {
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
	wantPath := path
	check := func() error { return checkGoSource(root, path, validateReadGuardComments) }
	if swap {
		wantPath = "source.go"
		if err := root.WriteFile(wantPath, []byte("package fixture"), 0600); err != nil {
			t.Fatal(err)
		}
		before, err := root.Lstat(wantPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := root.Rename(path, wantPath); err != nil {
			t.Fatal(err)
		}
		check = func() error { return checkOpenedSource(root, wantPath, before, validateReadGuardComments) }
	}
	done := make(chan error, 1)
	go func() { done <- check() }()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), wantPath+": expected regular Go source") {
			t.Fatalf("expected FIFO refusal, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("scanner blocked opening a FIFO")
	}
}
