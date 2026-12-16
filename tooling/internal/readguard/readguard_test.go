package readguard_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedexec"
	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

// Keep findings distinct from failures to build or launch the tool.
const findingsExit = 10

// Match golangci-lint's pkg/result/processors/nolint_filter.go. A directive
// can cover an entire declaration, including aliased and dot-imported reads.
func suppressesReadGuard(comment string) bool {
	text := strings.TrimLeft(comment, "/ ")
	if text == "nolint" || strings.HasPrefix(text, "nolint ") || strings.HasPrefix(text, "nolint:all") {
		return true
	}
	names, ok := strings.CutPrefix(text, "nolint:")
	if !ok {
		return false
	}
	names, _, _ = strings.Cut(names, "//")
	for name := range strings.SplitSeq(names, ",") {
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "forbidigo", "all":
			return true
		}
	}
	return false
}

func validateReadGuardComments(path string, source io.Reader) error {
	input := &io.LimitedReader{R: source, N: boundedfile.RepositoryFileLimit + 1}
	positions := token.NewFileSet()
	file, err := parser.ParseFile(positions, path, input, parser.ParseComments|parser.SkipObjectResolution)
	if input.N == 0 {
		return fmt.Errorf("%s: Go source exceeds %d bytes", path, boundedfile.RepositoryFileLimit)
	}
	if err != nil {
		return err
	}
	for _, group := range file.Comments {
		for _, comment := range group.List {
			if suppressesReadGuard(comment.Text) {
				return fmt.Errorf("%s: nolint must not suppress forbidigo", positions.PositionFor(comment.Pos(), false))
			}
		}
	}
	return nil
}

func TestReadGuardSuppressions(t *testing.T) {
	for _, test := range []struct {
		suffix string
		refuse bool
	}{
		{"//nolint:forbidigo", true},
		{"// nolint:errcheck, Forbidigo // reason", true},
		{"//nolint", true},
		{"//nolint:all", true},
		{"//nolint:errcheck // forbidigo", false},
		{"//nolint:errcheck,gosec", false},
		{"// example: //nolint:forbidigo", false},
	} {
		source := "package planted\nimport \"os\"\nvar _, _ = os.ReadFile(\"//nolint:forbidigo\") " + test.suffix
		err := validateReadGuardComments("planted.go", strings.NewReader(source))
		if !test.refuse {
			if err != nil {
				t.Errorf("%s: unexpected refusal: %v", test.suffix, err)
			}
			continue
		}
		if err == nil || !strings.HasPrefix(err.Error(), "planted.go:3:") ||
			!strings.HasSuffix(err.Error(), "nolint must not suppress forbidigo") {
			t.Errorf("%s: expected a line 3 suppression finding, got %v", test.suffix, err)
		}
	}
}

func TestReadGuardSourceLimit(t *testing.T) {
	const prefix = "package planted\n//"
	source := prefix + strings.Repeat("x", int(boundedfile.RepositoryFileLimit)-len(prefix))
	if err := validateReadGuardComments("limit.go", strings.NewReader(source)); err != nil {
		t.Fatalf("source at the byte limit: %v", err)
	}
	err := validateReadGuardComments("limit.go", strings.NewReader(source+"x"))
	if err == nil || !strings.Contains(err.Error(), "limit.go: Go source exceeds") {
		t.Fatalf("expected refusal one byte over the limit, got %v", err)
	}
}

func checkGoSource(root *os.Root, path string) (err error) {
	file, err := root.Open(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	opened, err := file.Stat()
	if err != nil {
		return err
	}
	if !opened.Mode().IsRegular() {
		return fmt.Errorf("%s: expected regular Go source", path)
	}
	if err := validateReadGuardComments(path, file); err != nil {
		return err
	}
	named, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !os.SameFile(opened, named) || opened.Size() != named.Size() || !opened.ModTime().Equal(named.ModTime()) {
		return fmt.Errorf("%s: Go source changed during scan", path)
	}
	return nil
}

func sourceEntries(root *os.Root, path string, remaining int) ([]os.DirEntry, error) {
	dir, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	entries, err := dir.ReadDir(remaining + 1)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	if err = errors.Join(err, dir.Close()); err != nil {
		return nil, err
	}
	if len(entries) > remaining {
		return nil, fmt.Errorf("tooling entry limit exceeded at %s", path)
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	return entries, nil
}

func TestToolingDoesNotSuppressReadGuard(t *testing.T) {
	root, err := os.OpenRoot("../..")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := root.Close(); err != nil {
			t.Error(err)
		}
	})
	remaining := 4096
	dirs := []string{"."}
	for i := 0; i < len(dirs); i++ {
		entries, err := sourceEntries(root, dirs[i], remaining)
		if err != nil {
			t.Fatal(err)
		}
		remaining -= len(entries)
		for _, entry := range entries {
			path := filepath.Join(dirs[i], entry.Name())
			switch {
			case entry.IsDir():
				dirs = append(dirs, path)
			case strings.HasSuffix(path, ".go"):
				if !entry.Type().IsRegular() {
					t.Fatalf("%s: expected regular Go source", path)
				}
				if err := checkGoSource(root, path); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
}

func lintFixtures(parent context.Context, tool string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
	defer cancel()

	// Resolve the pinned tool separately from the module it analyzes.
	cmd := exec.CommandContext(ctx, "go", "-C", "testdata", "tool", "-modfile=../../../tools/go.mod",
		tool, "run", "--config", "../../../.golangci.yml", "--output.json.path=stdout",
		"--show-stats=false", fmt.Sprintf("--issues-exit-code=%d", findingsExit),
		"--max-same-issues=0", "./...")
	cmd.WaitDelay = 5 * time.Second
	const limit = 1 << 20
	stdout := boundedexec.NewCancellingOutput(limit, cancel)
	stderr := boundedexec.NewCancellingOutput(limit, cancel)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := cmd.Run()
	report, outExceeded := stdout.Result()
	diagnostic, errExceeded := stderr.Result()
	if outExceeded || errExceeded {
		return nil, fmt.Errorf("go tool %s: output exceeded %d bytes per stream", tool, limit)
	}
	if ctx.Err() != nil {
		return nil, fmt.Errorf("go tool %s stopped: %w", tool, ctx.Err())
	}
	if err != nil {
		return report, fmt.Errorf("go tool %s: %w: %s", tool, err, diagnostic)
	}
	return report, nil
}

func TestReadGuard(t *testing.T) {
	body, err := lintFixtures(t.Context(), "golangci-lint")
	exit, ok := errors.AsType[*exec.ExitError](err)
	if !ok || exit.ExitCode() != findingsExit {
		t.Fatalf("expected golangci-lint findings (exit %d), got %v", findingsExit, err)
	}
	var report struct {
		Issues []struct {
			FromLinter string
			Text       string
			Pos        struct {
				Filename string
				Line     int
			}
		}
	}
	if err := json.Unmarshal(body, &report); err != nil {
		t.Fatalf("decode golangci-lint report: %v", err)
	}
	want := []string{
		"alias.go:6", "dot.go:6", "internal/boundedfile/boundedfile_test.go:6",
		"plain.go:6", "switch.go:7", "value.go:6",
	}
	var got []string
	for _, issue := range report.Issues {
		if issue.FromLinter != "forbidigo" || !strings.Contains(issue.Text, "use boundedfile.Read") {
			t.Errorf("unexpected diagnostic: %+v", issue)
		}
		got = append(got, fmt.Sprintf("%s:%d", filepath.ToSlash(issue.Pos.Filename), issue.Pos.Line))
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Errorf("refused locations %v, want %v", got, want)
	}
}

func TestMissingLinterFails(t *testing.T) {
	const missing = "missing-golangci-lint"
	_, err := lintFixtures(t.Context(), missing)
	exit, ok := errors.AsType[*exec.ExitError](err)
	if !ok || exit.ExitCode() == 0 || exit.ExitCode() == findingsExit ||
		!strings.Contains(err.Error(), `no such tool "`+missing+`"`) {
		t.Fatalf("expected a named missing-tool failure, got %v", err)
	}
}
