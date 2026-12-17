//go:build readguard_semgrep

package readguard

import (
	"encoding/json"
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

// The Semgrep on PATH must be the locked release, since another version can
// report different findings than CI.
func TestSemgrepMatchesLock(t *testing.T) {
	lock, err := boundedfile.Read("../../.semgrep/requirements.txt", boundedfile.RepositoryFileLimit)
	if err != nil {
		t.Fatal(err)
	}
	want := ""
	for line := range strings.Lines(string(lock)) {
		if version, ok := strings.CutPrefix(line, "semgrep=="); ok {
			want = strings.TrimSuffix(strings.TrimSpace(version), " \\")
		}
	}
	if want == "" {
		t.Fatal("tooling/.semgrep/requirements.txt pins no semgrep release")
	}
	body, err := Run(t.Context(), ".", hostTarget(), "semgrep", "--version")
	if err != nil {
		t.Fatalf("semgrep --version: %v", err)
	}
	if got := strings.TrimSpace(string(body)); got != want {
		t.Errorf("semgrep on PATH is %q, want %q from tooling/.semgrep/requirements.txt", got, want)
	}
}

// Only lint:go builds these tests, so the ordinary Go suite needs no
// Semgrep. On Linux, lint:go also runs the planted fixtures.
func TestSemgrepModule(t *testing.T) {
	if got := semgrepFindings(t, "../../..", 0); len(got) != 0 {
		t.Errorf("use boundedfile.Read at %v", got)
	}
}

func semgrepFindings(t *testing.T, dir string, wantExit int) []string {
	t.Helper()
	rule, err := filepath.Abs("../../.semgrep/read-guard.yml")
	if err != nil {
		t.Fatal(err)
	}
	// Use the native CLI for JSON so these tests also work with a read-only home.
	body, err := Run(t.Context(), dir, hostTarget(), "semgrep", "scan",
		"--config", rule, "--metrics=off", "--disable-version-check", "--error", "--quiet",
		"--experimental", "--json", "--jobs=2", "--no-git-ignore", "--disable-nosem",
		fmt.Sprintf("--max-target-bytes=%d", boundedfile.RepositoryFileLimit), "tooling")
	gotExit := 0
	if err != nil {
		exit, ok := errors.AsType[*exec.ExitError](err)
		if !ok || exit.ExitCode() != 1 || len(body) == 0 {
			t.Fatalf("Semgrep scan failed: %v: %s", err, body)
		}
		gotExit = exit.ExitCode()
	}
	if gotExit != wantExit {
		t.Errorf("expected Semgrep exit %d, got %d", wantExit, gotExit)
	}
	got, err := readSemgrepReport(dir, body)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func readSemgrepReport(dir string, body []byte) ([]string, error) {
	var report struct {
		Paths struct {
			Scanned []string
			Skipped []json.RawMessage
		}
		Errors  []json.RawMessage
		Results []struct {
			Path  string
			Start struct{ Line int }
			Extra struct{ Message string }
		}
	}
	if err := json.Unmarshal(body, &report); err != nil {
		return nil, fmt.Errorf("decode Semgrep report: %w", err)
	}
	if len(report.Errors) != 0 {
		return nil, fmt.Errorf("Semgrep errors: %s", report.Errors)
	}
	if len(report.Paths.Skipped) != 0 {
		return nil, fmt.Errorf("Semgrep skipped targets: %s", report.Paths.Skipped)
	}
	if report.Paths.Scanned == nil || report.Errors == nil || report.Results == nil {
		return nil, errors.New("incomplete Semgrep report")
	}
	if err := checkScanCoverage(dir, report.Paths.Scanned); err != nil {
		return nil, err
	}
	var got []string
	for _, finding := range report.Results {
		if !strings.Contains(finding.Extra.Message, "boundedfile.Read") {
			return nil, fmt.Errorf("unexpected Semgrep diagnostic: %+v", finding)
		}
		got = append(got, fmt.Sprintf("%s:%d", filepath.ToSlash(finding.Path), finding.Start.Line))
	}
	slices.Sort(got)
	return got, nil
}

// A successful scan with missing files must not silently narrow the rule.
func checkScanCoverage(dir string, scanned []string) error {
	seen := make(map[string]bool, len(scanned))
	for _, path := range scanned {
		seen[filepath.ToSlash(path)] = true
	}
	return walkSources(filepath.Join(dir, "tooling"), true, func(path string, _ []byte) error {
		path = filepath.ToSlash(path)
		if path != "internal/boundedfile/boundedfile.go" && !seen["tooling/"+path] {
			return fmt.Errorf("Semgrep skipped tooling/%s", path)
		}
		return nil
	})
}

func TestSemgrepIncompleteReport(t *testing.T) {
	dir := t.TempDir()
	const source = "tooling/internal/testdata/loader/load.go"
	path := filepath.Join(dir, source)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("package loader"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ paths, errors, want string }{
		{`{"scanned":["` + source + `"]}`, "[]", ""},
		{`{"scanned":[]}`, "[]", "Semgrep skipped " + source},
		{`{"scanned":["` + source + `"],"skipped":[{"path":"other.go","reason":"too_big"}]}`, "[]", "other.go"},
		{`{"scanned":["` + source + `"]}`, `[{"message":"parse failure"}]`, "parse failure"},
		{`{}`, "null", "incomplete Semgrep report"},
	} {
		body := fmt.Sprintf(`{"paths":%s,"errors":%s,"results":[]}`, test.paths, test.errors)
		_, err := readSemgrepReport(dir, []byte(body))
		if test.want == "" {
			if err != nil {
				t.Errorf("complete report: %v", err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("report %s: expected %q, got %v", body, test.want, err)
		}
	}
}
