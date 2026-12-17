package readguard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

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

// A second // in a line comment must be separated from prose by whitespace
// so the slashes in a URL cannot start a directive.
var semgrepSuppression = regexp.MustCompile(`(?im)^(?://+(?:.*[ \t]//+)?|/\*+|[ \t]*\**)[ \t]*nosem(grep)?\b`)

func validateReadGuardComments(path string, source []byte) error {
	positions := token.NewFileSet()
	file, err := parser.ParseFile(positions, path, source, parser.ParseComments|parser.SkipObjectResolution)
	if err != nil {
		return err
	}
	for _, group := range file.Comments {
		for _, comment := range group.List {
			if semgrepSuppression.MatchString(comment.Text) {
				return fmt.Errorf("%s: nosemgrep must not suppress the read guard", positions.PositionFor(comment.Pos(), false))
			}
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
		{"// //nolint:forbidigo", true},
		{"//nolint:errcheck // forbidigo", false},
		{"//nolint:errcheck,gosec", false},
		{"// example: //nolint:forbidigo", false},
	} {
		source := "package planted\nimport \"os\"\nvar _, _ = os.ReadFile(\"//nolint:forbidigo\") " + test.suffix
		err := validateReadGuardComments("planted.go", []byte(source))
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

func TestSemgrepSuppressions(t *testing.T) {
	for _, comment := range []string{
		"// nosemgrep", "//NOSEMGREP: bounded-go-read", "/* nosem */", "// reason // nosemgrep",
		"///\tNoSem", "/*\n * nosemgrep: bounded-go-read\n */",
		"// reason\t//nosem", "/** NOSEMGREP */", "/* explanation\n\tnosem\n*/",
	} {
		source := "package planted\nvar _ = 1 " + comment
		err := validateReadGuardComments("planted.go", []byte(source))
		if err == nil || !strings.HasPrefix(err.Error(), "planted.go:2:") || !strings.Contains(err.Error(), "nosemgrep") {
			t.Errorf("%s: expected a line 2 suppression finding, got %v", comment, err)
		}
	}
}

func TestSuppressionProse(t *testing.T) {
	for _, comment := range []string{
		"// see https://nosemgrep.example.org",
		"// This explains nosemgrep directives.",
		"// see http://nosem.example.org and https://nolint.example.org",
		"/*\n * See https://nosemgrep.example.org\n */",
		"// The path prefix/*nosem is literal.",
		"/* Mention nosem and nolint:forbidigo in prose. */",
		"// nosemgrepish is a different word.",
	} {
		if err := validateReadGuardComments("prose.go", []byte("package example\n"+comment)); err != nil {
			t.Errorf("%s: unexpected refusal: %v", comment, err)
		}
	}
}

func TestSourceDirectorySwap(t *testing.T) {
	for _, replacement := range []string{"symlink", "directory", "link-to-original"} {
		t.Run(replacement, func(t *testing.T) { testDirectorySwap(t, replacement) })
	}
}

func testDirectorySwap(t *testing.T, replacement string) {
	dir := t.TempDir()
	queued := filepath.Join(dir, "queued")
	if err := os.Mkdir(queued, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"queued/hidden.go", "trigger.go"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("package fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// The sorted walk queues the directory before visiting trigger.go.
	err := walkSources(dir, true, func(path string, _ []byte) error {
		if path != "trigger.go" {
			return nil
		}
		return replaceDirectory(t, dir, queued, replacement)
	})
	if err == nil || !strings.Contains(err.Error(), "queued: source directory changed") {
		t.Fatalf("expected directory swap refusal, got %v", err)
	}
}

func replaceDirectory(t *testing.T, dir, queued, replacement string) error {
	t.Helper()
	if err := os.Rename(queued, filepath.Join(dir, "original")); err != nil {
		return err
	}
	if replacement == "directory" {
		return os.Mkdir(queued, 0700)
	}
	target := "original"
	if replacement == "symlink" {
		target = "empty"
		if err := os.Mkdir(filepath.Join(dir, target), 0700); err != nil {
			return err
		}
	}
	return linkDirectory(t, target, queued)
}

func linkDirectory(t *testing.T, target, name string) error {
	t.Helper()
	err := os.Symlink(target, name)
	if err != nil && runtime.GOOS == "windows" {
		t.Skipf("directory symlinks unavailable: %v", err)
	}
	return err
}

func TestSourceDirectoryLinks(t *testing.T) {
	dir := t.TempDir()
	link := filepath.Join(dir, "link")
	if err := linkDirectory(t, ".", link); err != nil {
		t.Fatal(err)
	}
	if err := walkSources(link, false, validateReadGuardComments); err == nil || !strings.Contains(err.Error(), "expected tooling directory") {
		t.Fatalf("expected linked root refusal, got %v", err)
	}
	if err := walkSources(dir, false, validateReadGuardComments); err == nil || !strings.Contains(err.Error(), "link: unexpected symlink") {
		t.Fatalf("expected linked child refusal, got %v", err)
	}
}

func TestReadGuardSourceLimit(t *testing.T) {
	const prefix = "package planted\n//"
	source := prefix + strings.Repeat("x", int(boundedfile.RepositoryFileLimit)-len(prefix))
	dir := t.TempDir()
	path := filepath.Join(dir, "limit.go")
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	if err := walkSources(dir, true, validateReadGuardComments); err != nil {
		t.Fatalf("source at the byte limit: %v", err)
	}
	if err := os.WriteFile(path, []byte(source+"x"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := walkSources(dir, true, validateReadGuardComments); err == nil || !strings.Contains(err.Error(), "limit.go: Go source exceeds") {
		t.Fatalf("expected refusal one byte over the limit, got %v", err)
	}
}

func TestToolingDoesNotSuppressReadGuard(t *testing.T) {
	if err := walkSources("../..", false, validateReadGuardComments); err != nil {
		t.Fatal(err)
	}
}

func lintFixtures(parent context.Context, tool string) ([]byte, error) {
	return Run(parent, "testdata", hostTarget(), "go", "tool", "-modfile=../../../tools/go.mod",
		tool, "run", "--allow-serial-runners", "--config", "../../../.golangci.yml", "--output.json.path=stdout",
		"--show-stats=false", fmt.Sprintf("--issues-exit-code=%d", findingsExit),
		"--max-same-issues=0", "./...")
}

func TestReadGuard(t *testing.T) {
	t.Setenv("GOWORK", filepath.Join(t.TempDir(), "missing.work"))
	t.Setenv("GOFLAGS", "-invalid-inherited-flag")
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

func TestSourceChangedDuringScan(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "changed.go")
	if err := os.WriteFile(path, []byte("package before"), 0600); err != nil {
		t.Fatal(err)
	}
	err := walkSources(dir, true, func(string, []byte) error {
		return os.WriteFile(path, []byte("package after"), 0600)
	})
	if err == nil || !strings.Contains(err.Error(), "changed.go: Go source changed during scan") {
		t.Fatalf("expected changed source refusal, got %v", err)
	}
}
