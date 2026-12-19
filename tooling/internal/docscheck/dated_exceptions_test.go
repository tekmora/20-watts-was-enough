package docscheck

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/strictjson"
)

// scripts/dated-exceptions.json holds the engine-file end day in a row the
// fleet deadline scan reads; engineFileExpiry repeats it for this package and
// must not drift from it (decision 0136).
const datedExceptionsRelativePath = "scripts/dated-exceptions.json"

// repositoryRoot is the checkout root seen from this package directory.
var repositoryRoot = filepath.Join("..", "..", "..")

// maximumDatedExceptionsBytes bounds the read of the authority file, which holds a few
// hundred bytes; scripts/lib/engine-file-exceptions.mjs applies the same limit.
const maximumDatedExceptionsBytes = 64 << 10

// readDatedExceptions reads relative below root the way the package reads its Mermaid
// baseline: a symlink anywhere on the path or a non-regular file is refused, and a file
// above maximumDatedExceptionsBytes is refused instead of loaded whole.
func readDatedExceptions(root, relative string) ([]byte, error) {
	path, _, err := inspectMermaidRepositoryPath(root, relative, false)
	if err != nil {
		return nil, fmt.Errorf("dated exceptions: %w", err)
	}
	body, err := boundedfile.Read(path, maximumDatedExceptionsBytes)
	if err != nil {
		return nil, fmt.Errorf("dated exceptions: %w", err)
	}
	return body, nil
}

// engineFileExpiryMismatch reports how body disagrees with expiry, or nil.
func engineFileExpiryMismatch(body []byte, expiry string) error {
	if err := strictjson.Validate(body, 8); err != nil {
		return fmt.Errorf("dated exceptions: %w", err)
	}
	var document struct {
		EngineFiles *struct {
			Expires string `json:"expires"`
		} `json:"engineFiles"`
	}
	if err := json.NewDecoder(bytes.NewReader(body)).Decode(&document); err != nil {
		return fmt.Errorf("dated exceptions: %w", err)
	}
	if document.EngineFiles == nil || document.EngineFiles.Expires == "" {
		return errors.New("dated exceptions: no engineFiles expires")
	}
	if document.EngineFiles.Expires != expiry {
		return fmt.Errorf("dated exceptions: engineFiles expires %s, docscheck engineFileExpiry %s", document.EngineFiles.Expires, expiry)
	}
	return nil
}

func TestEngineFileExpiryMatchesDatedExceptions(t *testing.T) {
	body, err := readDatedExceptions(repositoryRoot, datedExceptionsRelativePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := engineFileExpiryMismatch(body, engineFileExpiry); err != nil {
		t.Fatal(err)
	}
	if engineFileExpiry != testLastDay {
		t.Fatalf("engineFileExpiry = %s, want %s", engineFileExpiry, testLastDay)
	}
}

// The authority file is read whole only up to its limit: a file of exactly
// maximumDatedExceptionsBytes is returned, one byte more is refused, and a missing file
// fails.
func TestReadDatedExceptionsRefusesOversizedFile(t *testing.T) {
	root := resolvedTempDir(t)
	for _, test := range []struct {
		name string
		size int
		want string
	}{
		{"at-limit", maximumDatedExceptionsBytes, fmt.Sprintf("read %d bytes", maximumDatedExceptionsBytes)},
		{"one-byte-over", maximumDatedExceptionsBytes + 1, fmt.Sprintf("refused: dated exceptions: read %s: file exceeds 65536 bytes", filepath.Join(root, "one-byte-over.json"))},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(root, test.name+".json"), bytes.Repeat([]byte(" "), test.size), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := readOutcome(readDatedExceptions(root, test.name+".json")); got != test.want {
				t.Fatalf("read of %d bytes: %s, want %s", test.size, got, test.want)
			}
		})
	}
	if _, err := readDatedExceptions(root, "missing.json"); err == nil {
		t.Fatal("a missing file was read")
	}
}

// A symlink in place of the authority file or of its directory is refused before any
// read, so a committed link cannot point the drift check at another file.
func TestReadDatedExceptionsRefusesSymlinks(t *testing.T) {
	for _, test := range []struct {
		name string
		link func(root, target string) error
	}{
		{"linked file", func(root, target string) error {
			if err := os.Mkdir(filepath.Join(root, "scripts"), 0o700); err != nil {
				return err
			}
			return os.Symlink(target, filepath.Join(root, filepath.FromSlash(datedExceptionsRelativePath)))
		}},
		{"linked directory", func(root, target string) error {
			return os.Symlink(filepath.Dir(target), filepath.Join(root, "scripts"))
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := resolvedTempDir(t)
			target := filepath.Join(root, "elsewhere", "dated-exceptions.json")
			if err := os.Mkdir(filepath.Dir(target), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(target, []byte(`{"engineFiles":{"expires":"2027-01-09"}}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := test.link(root, target); err != nil {
				t.Skipf("Symlink() unavailable: %v", err)
			}
			got := readOutcome(readDatedExceptions(root, datedExceptionsRelativePath))
			if !strings.Contains(got, "must not contain symlinks") {
				t.Fatalf("read through a %s: %s, want a refusal naming the symlink", test.name, got)
			}
		})
	}
}

// resolvedTempDir returns a temporary root with its own symlinks resolved, because the
// path check refuses any path whose real form differs from its spelled form.
func resolvedTempDir(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func readOutcome(body []byte, err error) string {
	if err != nil {
		return "refused: " + err.Error()
	}
	return fmt.Sprintf("read %d bytes", len(body))
}

func TestEngineFileExpiryMismatchRefusesDrift(t *testing.T) {
	for _, test := range []struct {
		name string
		body string
		want string
	}{
		{"one day later", `{"engineFiles":{"expires":"2027-01-10"},"hookJobSkips":[]}`, "engineFiles expires 2027-01-10, docscheck engineFileExpiry 2027-01-09"},
		{"one day earlier", `{"engineFiles":{"expires":"2027-01-08"},"hookJobSkips":[]}`, "engineFiles expires 2027-01-08"},
		{"no engine-file entry", `{"hookJobSkips":[]}`, "no engineFiles expires"},
		{"an empty day", `{"engineFiles":{"expires":""},"hookJobSkips":[]}`, "no engineFiles expires"},
		{"a repeated name", `{"engineFiles":{"expires":"2027-01-09","expires":"2027-01-09"},"hookJobSkips":[]}`, `repeats name "expires"`},
		{"trailing data", `{"engineFiles":{"expires":"2027-01-09"},"hookJobSkips":[]} {}`, "trailing data"},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := engineFileExpiryMismatch([]byte(test.body), engineFileExpiry)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("error = %v, want it to contain %q", err, test.want)
			}
		})
	}
	if err := engineFileExpiryMismatch([]byte(`{"engineFiles":{"expires":"2027-01-09"},"hookJobSkips":[]}`), "2027-01-09"); err != nil {
		t.Fatalf("matching day refused: %v", err)
	}
}
