package ciplancli

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

// The specialist image builds offline from the package directories its Dockerfile copies.
// A package that the command imports and the Dockerfile does not copy breaks the image
// build, which no Go test compiles, so the two lists are compared here. The test
// also rejects unused packages and moved destinations in single-source COPY lines.
func TestSpecialistImageCopiesItsDependencyClosure(t *testing.T) {
	goPath, moduleRoot := dependencyListTool(t)
	dockerfile, err := boundedfile.Read(filepath.Join(moduleRoot, "clrs-specialist", "Dockerfile"), boundedfile.RepositoryFileLimit)
	if err != nil {
		t.Fatal(err)
	}
	packages, err := copiedToolingPackages(string(dockerfile))
	if err != nil {
		t.Fatalf("tooling/clrs-specialist/Dockerfile: %v", err)
	}
	output, err := listCommandDependencies(t, goPath, moduleRoot, "clrs-specialist", dependencyListBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateDependencyClosure(output, packages); err != nil {
		t.Fatalf("tooling/clrs-specialist/Dockerfile copies other packages than ./cmd/clrs-specialist needs: %v", err)
	}
}

// copiedToolingPackages reads lines of the form "COPY tooling/<directory> <destination>"
// below cmd/ or internal/. It returns the module-relative directories and rejects
// any destination other than ./<directory>.
func copiedToolingPackages(dockerfile string) ([]string, error) {
	var packages []string
	for line := range strings.Lines(dockerfile) {
		fields := strings.Fields(line)
		if len(fields) != 3 || fields[0] != "COPY" {
			continue
		}
		directory, isTooling := strings.CutPrefix(fields[1], "tooling/")
		isPackage := strings.HasPrefix(directory, "cmd/") || strings.HasPrefix(directory, "internal/")
		if !isTooling || !isPackage {
			continue
		}
		if fields[2] != "./"+directory {
			return nil, fmt.Errorf("expected destination ./%s in %q", directory, strings.TrimSpace(line))
		}
		packages = append(packages, directory)
	}
	return packages, nil
}

func TestCopiedToolingPackagesReadsOnlyExactCopies(t *testing.T) {
	dockerfile := strings.Join([]string{
		"COPY tooling/go.mod tooling/go.sum ./",
		"COPY tooling/cmd/tool ./cmd/tool",
		"COPY tooling/internal/one ./internal/one",
		"# COPY tooling/internal/comment ./internal/comment",
		"COPY internal/foreign ./internal/foreign",
		"RUN COPY tooling/internal/run ./internal/run",
	}, "\n")
	got, err := copiedToolingPackages(dockerfile)
	if want := []string{"cmd/tool", "internal/one"}; err != nil || !slices.Equal(got, want) {
		t.Fatalf("copied packages %q, error %v, want %q", got, err, want)
	}
	if got, err := copiedToolingPackages(""); err != nil || len(got) != 0 {
		t.Fatalf("empty Dockerfile copied %q, error %v", got, err)
	}
	for _, line := range []string{
		"COPY tooling/internal/moved ./internal/elsewhere",
		"COPY tooling/cmd/tool ./cmd/other",
	} {
		t.Run(line, func(t *testing.T) {
			if _, err := copiedToolingPackages(dockerfile + "\n" + line); err == nil || !strings.Contains(err.Error(), line) {
				t.Fatalf("copiedToolingPackages() error = %v, want an error naming %q", err, line)
			}
		})
	}
}
