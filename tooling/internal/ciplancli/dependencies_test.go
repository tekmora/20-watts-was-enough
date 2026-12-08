package ciplancli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const toolingImport = "github.com/cordanaLLM/20-watts-was-enough/tooling/"

// dependencyListBudget bounds one go list run. Each subtest owns its budget, so a slow
// first command (cold GOCACHE on a loaded runner) cannot spend the next command's time.
const dependencyListBudget = 30 * time.Second

// Both workflow executables must remain outside experiment package initialisation.
// List production dependencies, not test imports; reject every unknown non-standard
// package, including newly introduced third-party dependencies.
func TestPrivateCommandDependencyClosures(t *testing.T) {
	goPath, moduleRoot := dependencyListTool(t)
	for _, test := range []struct {
		command string
		allowed []string
	}{
		{"ci-plan", []string{"cmd/ci-plan", "internal/ciplancli", "internal/ciplan", "internal/boundedexec", "internal/fileidentity", "internal/strictjson"}},
		{"pdf-proof", []string{"cmd/pdf-proof", "internal/pdfrendercli", "internal/pdfrender", "internal/boundedexec", "internal/fileidentity", "internal/pdfrenderlock", "internal/releasetag", "internal/strictjson"}},
	} {
		t.Run(test.command, func(t *testing.T) {
			output, err := listCommandDependencies(t, goPath, moduleRoot, test.command, dependencyListBudget)
			if err != nil {
				t.Fatalf("dependency closure of ./cmd/%s: %v", test.command, err)
			}
			if err := validateDependencyClosure(output, test.allowed); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A planted 1 ns budget must fail, and the failure must name the deadline instead of a
// bare exit status.
func TestDependencyListNamesItsDeadline(t *testing.T) {
	goPath, moduleRoot := dependencyListTool(t)
	output, err := listCommandDependencies(t, goPath, moduleRoot, "ci-plan", time.Nanosecond)
	if err == nil || !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "1ns deadline") || output != "" {
		t.Fatalf("1 ns budget: output=%q err=%v; want an error naming the 1ns deadline", output, err)
	}
}

func dependencyListTool(t *testing.T) (goPath, moduleRoot string) {
	t.Helper()
	goPath, err := exec.LookPath("go")
	if err != nil {
		t.Fatal(err)
	}
	moduleRoot, err = filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return goPath, moduleRoot
}

// listCommandDependencies lists the non-standard dependency closure of ./cmd/<command>
// under its own deadline. os/exec reports a deadline kill as the process exit status
// ("exit status 1" on Windows, "signal: killed" on Linux), so the error names ctx.Err()
// whenever the deadline fired.
func listCommandDependencies(t *testing.T, goPath, moduleRoot, command string, budget time.Duration) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	list := exec.CommandContext(ctx, goPath, "list", "-mod=readonly", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "./cmd/"+command)
	list.Dir = moduleRoot
	list.Env = []string{
		"PATH=" + filepath.Dir(goPath), "GOTOOLCHAIN=local", "GOENV=off", "GOWORK=off", "CGO_ENABLED=0",
		"GOOS=linux", "GOARCH=amd64",
		"GOPROXY=off", "GOSUMDB=off", "GOCACHE=" + t.TempDir(), "GOPATH=" + t.TempDir(),
	}
	list.WaitDelay = time.Second
	stdout := &boundedDependencyOutput{cancel: cancel}
	stderr := &boundedDependencyOutput{cancel: cancel}
	list.Stdout, list.Stderr = stdout, stderr
	runErr := list.Run()
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "", fmt.Errorf("bounded go list ./cmd/%s stopped by its %s deadline: %w; run error: %v; stderr=%q", command, budget, ctx.Err(), runErr, stderr.String())
	}
	if runErr != nil {
		return "", fmt.Errorf("bounded go list ./cmd/%s failed: %w; stderr=%q", command, runErr, stderr.String())
	}
	if stdout.exceeded || stderr.exceeded || stderr.Len() != 0 || ctx.Err() != nil {
		return "", fmt.Errorf("dependency readback of ./cmd/%s exceeded its boundary or wrote diagnostics: %v; stderr=%q", command, ctx.Err(), stderr.String())
	}
	return stdout.String(), nil
}

func validateDependencyClosure(output string, allowed []string) error {
	actual := strings.Fields(output)
	want := make([]string, len(allowed))
	for index, suffix := range allowed {
		want[index] = toolingImport + suffix
	}
	slices.Sort(actual)
	slices.Sort(want)
	if !slices.Equal(actual, want) {
		return fmt.Errorf("private command dependency closure changed: got %q, want %q", actual, want)
	}
	return nil
}

func TestDependencyClosureFailsOnGrowthLossDuplicatesAndForeignModules(t *testing.T) {
	allowed := []string{"cmd/ci-plan", "internal/ciplancli"}
	valid := toolingImport + allowed[0] + "\n" + toolingImport + allowed[1] + "\n"
	if err := validateDependencyClosure(valid, allowed); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"", valid + toolingImport + "internal/experiment\n", valid + "example.org/foreign\n", valid + toolingImport + allowed[0], toolingImport + allowed[0]} {
		if err := validateDependencyClosure(invalid, allowed); err == nil {
			t.Fatalf("accepted changed dependency closure %q", invalid)
		}
	}
}

const maximumDependencyOutput = 64 << 10

type boundedDependencyOutput struct {
	buffer   bytes.Buffer
	cancel   context.CancelFunc
	exceeded bool
}

func (output *boundedDependencyOutput) Len() int { return output.buffer.Len() }

func (output *boundedDependencyOutput) String() string { return output.buffer.String() }

func (output *boundedDependencyOutput) Write(body []byte) (int, error) {
	if len(body) > maximumDependencyOutput-output.Len() {
		output.exceeded = true
		output.cancel()
		return 0, errors.New("dependency output exceeds 64 KiB")
	}
	return output.buffer.Write(body)
}

func TestDependencyOutputCapCancelsWithoutRetainingExcess(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	output := &boundedDependencyOutput{cancel: cancel}
	if _, err := output.Write(make([]byte, maximumDependencyOutput)); err != nil {
		t.Fatal(err)
	}
	if written, err := output.Write([]byte("x")); written != 0 || err == nil || !output.exceeded || ctx.Err() == nil || output.Len() != maximumDependencyOutput {
		t.Fatalf("cap: written=%d err=%v exceeded=%t context=%v retained=%d", written, err, output.exceeded, ctx.Err(), output.Len())
	}
}

func TestDependencyOutputCopyCannotBypassWriteCap(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	output := &boundedDependencyOutput{cancel: cancel}
	if _, err := io.Copy(output, strings.NewReader(strings.Repeat("x", maximumDependencyOutput+1))); err == nil || !output.exceeded || ctx.Err() == nil || output.Len() > maximumDependencyOutput {
		t.Fatalf("copy: err=%v exceeded=%t context=%v retained=%d", err, output.exceeded, ctx.Err(), output.Len())
	}
}
