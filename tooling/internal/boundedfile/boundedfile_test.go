package boundedfile

import (
	"bytes"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func writeSized(t *testing.T, size int) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, bytes.Repeat([]byte("x"), size), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestReadFileOfExactlyLimitBytes(t *testing.T) {
	body, err := Read(writeSized(t, 64), 64)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != 64 {
		t.Fatalf("read %d bytes, want 64", len(body))
	}
}

func TestReadRefusesOneByteOverLimit(t *testing.T) {
	path := writeSized(t, 65)
	body, err := Read(path, 64)
	if err == nil {
		t.Fatal("a file of limit+1 bytes was read")
	}
	if body != nil {
		t.Fatalf("refused read returned %d bytes", len(body))
	}
	if want := "read " + path + ": file exceeds 64 bytes"; err.Error() != want {
		t.Fatalf("error %q, want %q", err, want)
	}
}

func TestReadMissingFileFails(t *testing.T) {
	_, err := Read(filepath.Join(t.TempDir(), "missing"), 64)
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("error %v, want fs.ErrNotExist", err)
	}
}

func TestReadRefusesUnusableLimits(t *testing.T) {
	path := writeSized(t, 1)
	for _, test := range []struct {
		name    string
		maximum int64
		want    string
	}{
		{"zero", 0, "limit must be positive, got 0"},
		{"negative", -1, "limit must be positive, got -1"},
		{"max-int64", math.MaxInt64, "limit must be below math.MaxInt64"},
	} {
		t.Run(test.name, func(t *testing.T) {
			body, err := Read(path, test.maximum)
			if err == nil {
				t.Fatalf("limit %d accepted", test.maximum)
			}
			if body != nil {
				t.Fatalf("refused limit returned %d bytes", len(body))
			}
			if want := "read " + path + ": " + test.want; err.Error() != want {
				t.Fatalf("error %q, want %q", err, want)
			}
		})
	}
}

func TestRepositoryFileLimitIsFourMiB(t *testing.T) {
	if RepositoryFileLimit != 4<<20 {
		t.Fatalf("RepositoryFileLimit = %d", RepositoryFileLimit)
	}
}
