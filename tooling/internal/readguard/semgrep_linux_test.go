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

// The Linux Go lane installs Semgrep. The Windows and macOS lanes run the
// portable Go tests without a Python toolchain.
func TestSemgrepReadGuard(t *testing.T) {
	dir := t.TempDir()
	writeSemgrepFixtures(t, dir)
	got := semgrepFindings(t, dir, 1)
	want := []string{
		"tooling/_file.go:3", "tooling/_helper/read.go:3", "tooling/alias.go:3", "tooling/arg.go:5",
		"tooling/cgo.go:5", "tooling/custom_linux_arm64.go:5", "tooling/dot.go:3", "tooling/dot_value.go:3",
		"tooling/grouped.go:5", "tooling/grouped_dot.go:5",
		"tooling/ignore.go:5", "tooling/implicit.go:4", "tooling/internal/boundedfile/boundedfile_test.go:3",
		"tooling/large.go:3", "tooling/other/internal/boundedfile/boundedfile.go:3", "tooling/pure.go:5",
		"tooling/tests/read.go:3", "tooling/value.go:3",
	}
	if !slices.Equal(got, want) {
		t.Errorf("Semgrep locations %v, want %v", got, want)
	}
}

func writeSemgrepFixtures(t *testing.T, dir string) {
	t.Helper()
	const plain = "package fixture\nimport \"os\"\nvar _, _ = os.ReadFile(\"path\")\n"
	const alias = "package fixture\nimport x \"os\"\n"
	const dot = "package fixture\nimport . \"os\"\n"
	for path, source := range map[string]string{
		"cgo.go":                              "//go:build cgo\n\n" + plain,
		"pure.go":                             "//go:build !cgo\n\n" + plain,
		"implicit.go":                         "package fixture\nimport \"C\"\nimport \"os\"\nvar read = os.ReadFile\n",
		"tests/read.go":                       plain,
		"large.go":                            plain + "//" + strings.Repeat("x", 1_000_000),
		"_helper/read.go":                     plain,
		"_file.go":                            plain,
		"ignore.go":                           "//go:build ignore\n\n" + plain,
		"custom_linux_arm64.go":               "//go:build custom\n\n" + plain,
		"alias.go":                            alias + "var _, _ = x.ReadFile(\"path\")\n",
		"dot.go":                              dot + "var _, _ = ReadFile(\"path\")\n",
		"grouped.go":                          "package fixture\nimport (\nx \"os\"\n)\nfunc f() { use(x.ReadFile) }\n",
		"grouped_dot.go":                      "package fixture\nimport (\n. \"os\"\n)\nfunc f() { use(ReadFile) }\n",
		"dot_value.go":                        dot + "var read = ReadFile\n",
		"value.go":                            alias + "func f() { read := x.ReadFile; use(read) }\n",
		"arg.go":                              "package fixture\nimport (\n\"os\"\n)\nfunc g() { use(os.ReadFile) }\n",
		"internal/boundedfile/boundedfile.go": plain,
		"internal/boundedfile/boundedfile_test.go":  plain,
		"other/internal/boundedfile/boundedfile.go": plain,
		"testdata/read.go":                          plain,
		"sub/testdata/read.go":                      plain,
		"tools/go.mod":                              "module example.com/tools\n",
		"tools/read.go":                             plain,
		"field.go":                                  "package fixture\nfunc field(os struct{ ReadFile int }) int { return os.ReadFile }\n",
		"other.go":                                  "package fixture\nimport x \"other\"\nvar _ = x.ReadFile\n",
	} {
		name := filepath.Join(dir, "tooling", path)
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ignore, err := boundedfile.Read("../../.semgrepignore", 4096)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tooling", ".semgrepignore"), ignore, 0600); err != nil {
		t.Fatal(err)
	}
}

// The standalone scan has a 1 MB default file limit. Check the actual module
// up to the suppression scanner's limit, including files ignored by Git.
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
	body, err := Run(t.Context(), dir, "semgrep", "scan",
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
	return readSemgrepReport(t, dir, body)
}

func readSemgrepReport(t *testing.T, dir string, body []byte) []string {
	t.Helper()
	var report struct {
		Paths   struct{ Scanned []string }
		Errors  []json.RawMessage
		Results []struct {
			Path  string
			Start struct{ Line int }
			Extra struct{ Message string }
		}
	}
	if err := json.Unmarshal(body, &report); err != nil {
		t.Fatalf("decode Semgrep report: %v", err)
	}
	if len(report.Errors) != 0 {
		t.Fatalf("Semgrep errors: %s", report.Errors)
	}
	checkScanCoverage(t, dir, report.Paths.Scanned)
	var got []string
	for _, finding := range report.Results {
		if !strings.Contains(finding.Extra.Message, "boundedfile.Read") {
			t.Errorf("unexpected diagnostic: %+v", finding)
		}
		got = append(got, fmt.Sprintf("%s:%d", finding.Path, finding.Start.Line))
	}
	slices.Sort(got)
	return got
}

// A successful scan with missing files must not silently narrow the rule.
func checkScanCoverage(t *testing.T, dir string, scanned []string) {
	t.Helper()
	seen := make(map[string]bool, len(scanned))
	for _, path := range scanned {
		seen[path] = true
	}
	err := walkSources(filepath.Join(dir, "tooling"), true, func(path string, _ []byte) error {
		if path != "internal/boundedfile/boundedfile.go" && !seen["tooling/"+path] {
			return fmt.Errorf("Semgrep skipped tooling/%s", path)
		}
		return nil
	})
	if err != nil {
		t.Error(err)
	}
}
