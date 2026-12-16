package readguard_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedexec"
)

// Keep findings distinct from failures to build or launch the tool.
const findingsExit = 10

func lintFixtures(parent context.Context, tool string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
	defer cancel()

	// Resolve the pinned tool separately from the module it analyzes.
	cmd := exec.CommandContext(ctx, "go", "-C", "testdata", "tool", "-modfile=../../../tools/go.mod",
		tool, "run", "--config", "../../../.golangci.yml", "--output.json.path=stdout",
		"--show-stats=false", fmt.Sprintf("--issues-exit-code=%d", findingsExit),
		"alias.go", "dot.go", "field.go", "plain.go", "switch.go", "value.go")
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
			Pos        struct{ Filename string }
		}
	}
	if err := json.Unmarshal(body, &report); err != nil {
		t.Fatalf("decode golangci-lint report: %v", err)
	}
	want := []string{"alias.go", "dot.go", "plain.go", "switch.go", "value.go"}
	if len(report.Issues) != len(want) {
		t.Fatalf("expected five refusals and a clean field.go, got %+v", report.Issues)
	}
	var got []string
	for _, issue := range report.Issues {
		if issue.FromLinter != "forbidigo" || !strings.Contains(issue.Text, "use boundedfile.Read") {
			t.Errorf("unexpected diagnostic: %+v", issue)
		}
		got = append(got, filepath.Base(issue.Pos.Filename))
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Errorf("refused files %v, want %v and a clean field.go", got, want)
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
