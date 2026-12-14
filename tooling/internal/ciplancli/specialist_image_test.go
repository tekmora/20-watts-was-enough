package ciplancli

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

// The specialist image builds offline from the package directories its Dockerfile copies.
// A package that the command imports and the Dockerfile does not copy breaks the image
// build, which no Go test compiles, so the two lists are compared here. A copied package
// that nothing imports is refused as well.
func TestSpecialistImageCopiesItsDependencyClosure(t *testing.T) {
	goPath, moduleRoot := dependencyListTool(t)
	dockerfile, err := boundedfile.Read(filepath.Join(moduleRoot, "clrs-specialist", "Dockerfile"), boundedfile.RepositoryFileLimit)
	if err != nil {
		t.Fatal(err)
	}
	output, err := listCommandDependencies(t, goPath, moduleRoot, "clrs-specialist", dependencyListBudget)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateDependencyClosure(output, copiedToolingPackages(string(dockerfile))); err != nil {
		t.Fatalf("tooling/clrs-specialist/Dockerfile copies other packages than ./cmd/clrs-specialist needs: %v", err)
	}
}

// copiedToolingPackages returns the module-relative directory of each Dockerfile line of
// the exact form "COPY tooling/<directory> ./<directory>" below cmd/ or internal/.
func copiedToolingPackages(dockerfile string) []string {
	var packages []string
	for line := range strings.Lines(dockerfile) {
		fields := strings.Fields(line)
		if len(fields) != 3 || fields[0] != "COPY" {
			continue
		}
		directory, isTooling := strings.CutPrefix(fields[1], "tooling/")
		isPackage := strings.HasPrefix(directory, "cmd/") || strings.HasPrefix(directory, "internal/")
		if isTooling && isPackage && fields[2] == "./"+directory {
			packages = append(packages, directory)
		}
	}
	return packages
}

func TestCopiedToolingPackagesReadsOnlyExactCopies(t *testing.T) {
	dockerfile := strings.Join([]string{
		"COPY tooling/go.mod tooling/go.sum ./",
		"COPY tooling/cmd/tool ./cmd/tool",
		"COPY tooling/internal/one ./internal/one",
		"# COPY tooling/internal/comment ./internal/comment",
		"COPY tooling/internal/moved ./internal/elsewhere",
		"COPY internal/foreign ./internal/foreign",
		"RUN COPY tooling/internal/run ./internal/run",
	}, "\n")
	if got, want := copiedToolingPackages(dockerfile), []string{"cmd/tool", "internal/one"}; !slices.Equal(got, want) {
		t.Fatalf("copied packages %q, want %q", got, want)
	}
	if got := copiedToolingPackages(""); len(got) != 0 {
		t.Fatalf("empty Dockerfile copied %q", got)
	}
}
