// Command lintguard runs the pinned read guard from the tooling module root.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/readguard"
)

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	err := run(ctx, ".", ".", os.Stdout)
	cancel()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, tooling, dir string, out io.Writer) error {
	dist, err := readguard.Run(ctx, tooling, runtime.GOOS, runtime.GOARCH, "go", "tool", "dist", "list")
	if err != nil {
		return fmt.Errorf("list Go targets: %w", err)
	}
	matrix, err := derive(dir, strings.Fields(string(dist)))
	if err != nil {
		return fmt.Errorf("derive lint targets: %w", err)
	}
	executable, err := readguard.Run(ctx, tooling, runtime.GOOS, runtime.GOARCH, "go", "tool", "-modfile=tools/go.mod", "-n", "golangci-lint")
	if err != nil {
		return fmt.Errorf("resolve pinned golangci-lint: %w", err)
	}
	lint := strings.TrimSpace(string(executable))
	if !filepath.IsAbs(lint) || strings.ContainsAny(lint, "\r\n") {
		return fmt.Errorf("invalid golangci-lint path %q", lint)
	}
	config, err := filepath.Abs(filepath.Join(tooling, ".golangci.yml"))
	if err != nil {
		return fmt.Errorf("resolve lint config: %w", err)
	}
	return matrix.lint(ctx, dir, lint, config, out)
}

func (matrix plan) lint(ctx context.Context, dir, lint, config string, out io.Writer) error {
	var failures []error
	for _, pair := range matrix.pairs {
		for _, tags := range matrix.tagSets {
			if err := ctx.Err(); err != nil {
				return errors.Join(errors.Join(failures...), fmt.Errorf("lint %s tags=%q: %w", pair, tags, err))
			}
			if err := lintTarget(ctx, dir, lint, config, pair, tags, out); err != nil {
				failures = append(failures, err)
			}
		}
	}
	return errors.Join(failures...)
}

func lintTarget(ctx context.Context, dir, lint, config, pair, tags string, out io.Writer) error {
	goos, arch, _ := strings.Cut(pair, "/")
	args := []string{"run", "--allow-serial-runners", "--config", config}
	if tags != "" {
		args = append(args, "--build-tags", tags)
	}
	report, err := readguard.Run(ctx, dir, goos, arch, lint, append(args, "./...")...)
	if err != nil {
		return fmt.Errorf("lint %s tags=%q: %w\n%s", pair, tags, err, report)
	}
	if _, err := fmt.Fprintf(out, "lint %s tags=%q: %s", pair, tags, report); err != nil {
		return fmt.Errorf("report %s tags=%q: %w", pair, tags, err)
	}
	return nil
}
