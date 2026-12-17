//go:build readguard_semgrep

package readguard

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

func TestForbidigoModule(t *testing.T) {
	if got := forbidigoFindings(t, "../.."); len(got) != 0 {
		t.Errorf("use boundedfile.Read on targets %+v", got)
	}
}

func TestForbidigoWindows(t *testing.T) {
	dir := t.TempDir()
	// Keep a clean package on non-Windows targets. Only type analysis of
	// the Windows build should report the aliased read.
	for _, name := range []string{"go.mod", "field.go", "alias.go"} {
		body, err := boundedfile.Read(filepath.Join("testdata", name), 4096)
		if err != nil {
			t.Fatalf("read fixture %s: %v", name, err)
		}
		if name == "alias.go" {
			body = append([]byte("//go:build windows\n\n"), body...)
		}
		if err := os.WriteFile(filepath.Join(dir, name), body, 0600); err != nil {
			t.Fatalf("write fixture %s: %v", name, err)
		}
	}
	want := []Target{{"windows", "amd64", "0"}}
	if got := forbidigoFindings(t, dir); !slices.Equal(got, want) {
		t.Errorf("Windows-only read found on %+v, want %+v", got, want)
	}
}

func forbidigoFindings(t *testing.T, dir string) []Target {
	t.Helper()
	// Resolve a native executable once before changing the build context.
	path, err := Run(t.Context(), "../..", hostTarget(), "go", "tool", "-modfile=tools/go.mod", "-n", "golangci-lint")
	if err != nil {
		t.Fatalf("resolve pinned golangci-lint: %v", err)
	}
	lint := strings.TrimSpace(string(path))
	if !filepath.IsAbs(lint) || strings.ContainsAny(lint, "\r\n") {
		t.Fatalf("invalid golangci-lint path %q", lint)
	}
	config, err := filepath.Abs("../../.golangci.yml")
	if err != nil {
		t.Fatalf("resolve lint config: %v", err)
	}
	// Cross-builds need no C compiler. lint:go also checks the native
	// build with the host's cgo setting.
	var found []Target
	for _, target := range []Target{
		{"linux", "amd64", "0"},
		{"windows", "amd64", "0"},
		{"darwin", "amd64", "0"},
		{"darwin", "arm64", "0"},
	} {
		body, err := Run(t.Context(), dir, target, lint, "run", "--allow-serial-runners", "--config", config,
			fmt.Sprintf("--issues-exit-code=%d", findingsExit), "./...")
		if err == nil {
			continue
		}
		exit, ok := errors.AsType[*exec.ExitError](err)
		if !ok || exit.ExitCode() != findingsExit || !strings.Contains(string(body), "use boundedfile.Read") {
			t.Errorf("golangci-lint %+v: %v\n%s", target, err, body)
			continue
		}
		t.Logf("forbidigo %+v:\n%s", target, body)
		found = append(found, target)
	}
	return found
}
