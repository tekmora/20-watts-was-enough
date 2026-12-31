package ciplancli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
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
// A Windows runner has needed more than 30 s for the first listing.
const dependencyListBudget = 2 * time.Minute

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
// bare exit status. The budget expires before the process starts, so os/exec refuses the
// start; TestDependencyListNamesADeadlineKill covers a deadline that kills a started process.
func TestDependencyListNamesItsDeadline(t *testing.T) {
	goPath, moduleRoot := dependencyListTool(t)
	output, err := listCommandDependencies(t, goPath, moduleRoot, "ci-plan", time.Nanosecond)
	if err == nil || !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "1ns deadline") || output != "" {
		t.Fatalf("1 ns budget: output=%q err=%v; want an error naming the 1ns deadline", output, err)
	}
}

// A deadline that fires after the process started kills it, and Run then reports only the
// exit status ("signal: killed" on Unix, "exit status 1" on Windows). The error must still
// name the deadline and keep the run error. The test fires the deadline by hand once the
// helper process has written its ready file, so the kill always hits a started process.
func TestDependencyListNamesADeadlineKill(t *testing.T) {
	executable, dir := dependencyListHelperBinary(t), t.TempDir()
	parent := firedDeadline{Context: context.Background(), done: make(chan struct{})}
	stop := make(chan struct{})
	defer close(stop)
	go fireWhenReady(filepath.Join(dir, dependencyListReadyFile), parent.done, stop)
	output, err := runBoundedListing(parent, time.Minute, "helper", func(ctx context.Context) *exec.Cmd {
		return dependencyListHelper(ctx, executable, "block", dir)
	})
	var exit *exec.ExitError
	if output != "" || !errors.Is(err, context.DeadlineExceeded) || !errors.As(err, &exit) || !strings.Contains(err.Error(), "deadline") {
		t.Fatalf("deadline kill: output=%q err=%v; want the deadline named and the exit status kept", output, err)
	}
}

// Each call owns a fresh budget: the second call, made after the first one ran, still gets a
// deadline a full budget after its own start, so an earlier command cannot spend a later
// command's time. One context shared across calls fails the second check.
func TestDependencyListBudgetIsPerCall(t *testing.T) {
	executable := dependencyListHelperBinary(t)
	var deadlines []time.Time
	build := func(ctx context.Context) *exec.Cmd {
		deadline, ok := ctx.Deadline()
		if !ok {
			t.Fatal("dependency listing context carries no deadline")
		}
		deadlines = append(deadlines, deadline)
		return dependencyListHelper(ctx, executable, "exit", t.TempDir())
	}
	for call := range 2 {
		start := time.Now()
		if _, err := runBoundedListing(context.Background(), time.Minute, "helper", build); err != nil {
			t.Fatal(err)
		}
		if remaining := deadlines[call].Sub(start); remaining < time.Minute {
			t.Fatalf("call %d: deadline %v after its start, want a full %v budget", call, remaining, time.Minute)
		}
	}
}

// listingFailure reads only the run error and the context error, so each case is fixed
// here without a process: a success stays a success when the deadline expired after the
// exit, a failure under an expired deadline names it and keeps both errors, and a cancelled
// context (the output cap), exceeded output or stderr output fails.
func TestDependencyListingFailureClassification(t *testing.T) {
	killed := errors.New("signal: killed")
	for _, test := range []struct {
		name           string
		ctxErr, runErr error
		exceeded       bool
		stderr         string
		want           string
	}{
		{"success, then the deadline expired", context.DeadlineExceeded, nil, false, "", ""},
		{"success", nil, nil, false, "", ""},
		{"kill under the deadline", context.DeadlineExceeded, killed, false, "", "bounded helper stopped by its 1s deadline: context deadline exceeded; run error: signal: killed"},
		{"failure without a deadline", nil, killed, false, "", "bounded helper failed: signal: killed"},
		{"failure after the output cap cancelled", context.Canceled, killed, true, "", "bounded helper failed: signal: killed"},
		{"output cap without a run error", context.Canceled, nil, true, "", "helper readback exceeded its boundary"},
		{"diagnostics on stderr", nil, nil, false, "warning", "helper readback exceeded its boundary or wrote diagnostics"},
	} {
		t.Run(test.name, func(t *testing.T) {
			stdout := &boundedDependencyOutput{cancel: func() {}, exceeded: test.exceeded}
			stderr := &boundedDependencyOutput{cancel: func() {}}
			stderr.buffer.WriteString(test.stderr)
			err := listingFailure("helper", time.Second, test.ctxErr, test.runErr, stdout, stderr)
			if mismatch := listingFailureMismatch(err, test.ctxErr, test.runErr, test.want); mismatch != "" {
				t.Fatal(mismatch)
			}
		})
	}
}

// listingFailureMismatch describes how err differs from the classification want names, or
// returns "" when it matches. An empty want means success.
func listingFailureMismatch(err, ctxErr, runErr error, want string) string {
	if want == "" {
		if err != nil {
			return fmt.Sprintf("want success, got %v", err)
		}
		return ""
	}
	if err == nil || !strings.Contains(err.Error(), want) {
		return fmt.Sprintf("got %v, want an error containing %q", err, want)
	}
	return wrappedErrorMismatch(err, ctxErr, runErr)
}

// wrappedErrorMismatch requires a failed run's error to wrap the run error, and the deadline
// too when the deadline had expired.
func wrappedErrorMismatch(err, ctxErr, runErr error) string {
	if runErr == nil {
		return ""
	}
	if !errors.Is(err, runErr) {
		return fmt.Sprintf("run error dropped: %v", err)
	}
	if errors.Is(ctxErr, context.DeadlineExceeded) && !errors.Is(err, context.DeadlineExceeded) {
		return fmt.Sprintf("deadline not wrapped: %v", err)
	}
	return ""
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
// under its own deadline.
func listCommandDependencies(t *testing.T, goPath, moduleRoot, command string, budget time.Duration) (string, error) {
	t.Helper()
	cache, path := t.TempDir(), t.TempDir()
	return runBoundedListing(context.Background(), budget, "go list ./cmd/"+command, func(ctx context.Context) *exec.Cmd {
		list := exec.CommandContext(ctx, goPath, "list", "-mod=readonly", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "./cmd/"+command)
		list.Dir = moduleRoot
		list.Env = []string{
			"PATH=" + filepath.Dir(goPath), "GOTOOLCHAIN=local", "GOENV=off", "GOWORK=off", "CGO_ENABLED=0",
			"GOOS=linux", "GOARCH=amd64",
			"GOPROXY=off", "GOSUMDB=off", "GOCACHE=" + cache, "GOPATH=" + path,
		}
		return list
	})
}

// runBoundedListing runs the command build returns under its own deadline, budget after
// this call, and returns its stdout; listingFailure decides whether the run failed.
func runBoundedListing(parent context.Context, budget time.Duration, name string, build func(context.Context) *exec.Cmd) (string, error) {
	ctx, cancel := context.WithTimeout(parent, budget)
	defer cancel()
	command := build(ctx)
	command.WaitDelay = time.Second
	stdout := &boundedDependencyOutput{cancel: cancel}
	stderr := &boundedDependencyOutput{cancel: cancel}
	command.Stdout, command.Stderr = stdout, stderr
	runErr := command.Run()
	if err := listingFailure(name, budget, ctx.Err(), runErr, stdout, stderr); err != nil {
		return "", err
	}
	return stdout.String(), nil
}

// listingFailure classifies a finished run from its run error and context error. os/exec
// reports a deadline kill as the process exit status ("exit status 1" on Windows,
// "signal: killed" on Unix), so a failed run under an expired deadline wraps both ctx.Err()
// and the run error. A run that succeeded stays a success when the deadline expired between
// its exit and this check; a cancelled context (the output cap) or any stderr output fails.
func listingFailure(name string, budget time.Duration, ctxErr, runErr error, stdout, stderr *boundedDependencyOutput) error {
	switch {
	case runErr != nil && errors.Is(ctxErr, context.DeadlineExceeded):
		return fmt.Errorf("bounded %s stopped by its %s deadline: %w; run error: %w; stderr=%q", name, budget, ctxErr, runErr, stderr.String())
	case runErr != nil:
		return fmt.Errorf("bounded %s failed: %w; stderr=%q", name, runErr, stderr.String())
	case stdout.exceeded || stderr.exceeded || stderr.Len() != 0 || errors.Is(ctxErr, context.Canceled):
		return fmt.Errorf("%s readback exceeded its boundary or wrote diagnostics: %v; stderr=%q", name, ctxErr, stderr.String())
	}
	return nil
}

const (
	dependencyListHelperEnv = "TWENTYW_DEPENDENCY_LIST_HELPER"
	dependencyListReadyFile = "ready"
)

// TestDependencyListHelperProcess is the child process of the deadline tests, not a test of
// its own: "block" writes the ready file into its working directory and sleeps until the
// deadline kills it; "exit" exits at once without output.
func TestDependencyListHelperProcess(t *testing.T) {
	switch os.Getenv(dependencyListHelperEnv) {
	case "block":
		if err := os.WriteFile(dependencyListReadyFile, nil, 0o600); err != nil {
			os.Exit(3)
		}
		time.Sleep(time.Minute)
		os.Exit(4)
	case "exit":
		os.Exit(0)
	default:
		t.Skip("child process of the dependency-list deadline tests")
	}
}

func dependencyListHelperBinary(t *testing.T) string {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return executable
}

// dependencyListHelper starts this test binary as the helper process in dir.
func dependencyListHelper(ctx context.Context, executable, mode, dir string) *exec.Cmd {
	helper := exec.CommandContext(ctx, executable, "-test.run=^TestDependencyListHelperProcess$")
	helper.Dir = dir
	helper.Env = append(os.Environ(), dependencyListHelperEnv+"="+mode)
	return helper
}

// firedDeadline is a parent context whose deadline the test fires by hand.
type firedDeadline struct {
	context.Context
	done chan struct{}
}

func (parent firedDeadline) Done() <-chan struct{} { return parent.done }

func (parent firedDeadline) Err() error {
	select {
	case <-parent.done:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

// fireWhenReady fires the deadline once the ready file exists, or when stop closes. It
// checks at most 3000 times, 10 ms apart, then fires anyway.
func fireWhenReady(ready string, done chan<- struct{}, stop <-chan struct{}) {
	defer close(done)
	for range 3000 {
		if _, err := os.Stat(ready); err == nil {
			return
		}
		select {
		case <-stop:
			return
		case <-time.After(10 * time.Millisecond):
		}
	}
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
