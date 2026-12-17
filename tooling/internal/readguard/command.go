package readguard

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedexec"
)

// Target selects the Go build context. Empty CGOEnabled keeps Go's default.
type Target struct {
	GOOS, GOARCH, CGOEnabled string
}

func hostTarget() Target {
	return Target{GOOS: runtime.GOOS, GOARCH: runtime.GOARCH}
}

// Run isolates both Go tool resolution and linting from caller workspaces,
// implicit flags and cross-compilation settings. Keep native Windows paths too.
func Run(parent context.Context, dir string, target Target, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...) //#nosec G204 -- tests invoke go, its pinned linter or Semgrep with the repository rule
	cmd.Dir = dir
	cmd.Env = []string{"GOWORK=off", "GOFLAGS=", "GOENV=off", "GOOS=" + target.GOOS, "GOARCH=" + target.GOARCH}
	if target.CGOEnabled != "" {
		cmd.Env = append(cmd.Env, "CGO_ENABLED="+target.CGOEnabled)
	}
	for _, key := range []string{
		"PATH", "HOME", "GOCACHE", "GOMODCACHE", "GOPATH", "TMP", "TMPDIR", "TEMP",
		"SYSTEMROOT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATHEXT",
	} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	cmd.WaitDelay = 5 * time.Second
	const limit = 1 << 20
	stdout := boundedexec.NewCancellingOutput(limit, cancel)
	stderr := boundedexec.NewCancellingOutput(limit, cancel)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := cmd.Run()
	report, outExceeded := stdout.Result()
	diagnostic, errExceeded := stderr.Result()
	if outExceeded || errExceeded {
		return nil, fmt.Errorf("%s: output exceeded %d bytes per stream", name, limit)
	}
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s stopped: %w", name, ctx.Err())
	}
	if err != nil {
		return report, fmt.Errorf("%s: %w: %s", name, err, diagnostic)
	}
	return report, nil
}
