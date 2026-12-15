package ciplancli

import (
	"fmt"
	"path/filepath"
	"regexp"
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
	// The module files are the only non-package tooling inputs to this build.
	const moduleCopy = "\nCOPY tooling/go.mod tooling/go.sum ./\n"
	packages, err := copiedToolingPackages(strings.Replace(string(dockerfile), moduleCopy, "\n", 1))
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

// copiedToolingPackages requires each COPY or ADD mentioning tooling/ to be
// a single package COPY to its matching module-relative destination.
func copiedToolingPackages(dockerfile string) ([]string, error) {
	var packages []string
	for line := range strings.Lines(dockerfile) {
		fields := strings.Fields(line)
		if len(fields) == 0 || (!strings.EqualFold(fields[0], "COPY") && !strings.EqualFold(fields[0], "ADD")) {
			continue
		}
		if !slices.ContainsFunc(fields[1:], func(field string) bool { return strings.HasPrefix(field, "tooling/") }) {
			continue
		}
		directory, ok := toolingPackageCopy(fields)
		if !ok {
			return nil, fmt.Errorf("invalid tooling package copy in %q", strings.TrimSpace(line))
		}
		packages = append(packages, directory)
	}
	return packages, nil
}

var toolingPackageSource = regexp.MustCompile(`^tooling/((?:cmd|internal)/[[:alnum:]_~+-][[:alnum:]_.~+-]*)$`)

func toolingPackageCopy(fields []string) (string, bool) {
	if len(fields) < 3 || !strings.EqualFold(fields[0], "COPY") {
		return "", false
	}
	for _, flag := range fields[1 : len(fields)-2] {
		if flag == "--link" {
			continue
		}
		name, value, _ := strings.Cut(flag, "=")
		if (name != "--chown" && name != "--chmod") || value == "" {
			return "", false
		}
	}
	source := toolingPackageSource.FindStringSubmatch(fields[len(fields)-2])
	if source == nil || fields[len(fields)-1] != "./"+source[1] {
		return "", false
	}
	return source[1], true
}

func TestCopiedToolingPackagesReadsOnlyExactCopies(t *testing.T) {
	dockerfile := strings.Join([]string{
		"COPY tooling/cmd/tool ./cmd/tool",
		"COPY --chown=0:0 tooling/internal/one ./internal/one",
		"copy tooling/internal/two ./internal/two",
		"CoPy --link --chmod=755 --chown=builder tooling/cmd/three ./cmd/three",
		"COPY --from=builder /out/tool /tool",
		"# COPY tooling/internal/comment ./internal/comment",
		"COPY internal/foreign ./internal/foreign",
		"RUN COPY tooling/internal/run ./internal/run",
	}, "\n")
	got, err := copiedToolingPackages(dockerfile)
	if want := []string{"cmd/tool", "internal/one", "internal/two", "cmd/three"}; err != nil || !slices.Equal(got, want) {
		t.Errorf("copied packages %q, error %v, want %q", got, err, want)
	}
	if got, err := copiedToolingPackages(""); err != nil || len(got) != 0 {
		t.Fatalf("empty Dockerfile copied %q, error %v", got, err)
	}
	for _, line := range []string{
		"COPY tooling/internal/moved ./internal/elsewhere",
		"COPY tooling/cmd/tool ./cmd/other",
		"COPY --unknown tooling/internal/one ./internal/one",
		"COPY --chown= tooling/internal/one ./internal/one",
		"COPY --chmod= tooling/internal/one ./internal/one",
		"COPY --from=builder tooling/internal/one ./internal/one",
		"ADD tooling/internal/one ./internal/one",
		"add tooling/internal/two ./internal/two",
		"COPY tooling/internal/one tooling/internal/two ./internal/",
		"COPY other tooling/internal/one ./internal/one",
		"COPY foreign tooling/internal/one",
		"COPY tooling/go.mod tooling/go.sum ./",
		"COPY tooling/other ./other",
		"COPY tooling/cmd/ ./cmd/",
		"COPY tooling/internal/.. ./internal/..",
		"COPY tooling/internal/one/sub ./internal/one/sub",
		"COPY tooling/cmd/tool",
	} {
		t.Run(line, func(t *testing.T) {
			if _, err := copiedToolingPackages(dockerfile + "\n" + line); err == nil || !strings.Contains(err.Error(), line) {
				t.Fatalf("copiedToolingPackages() error = %v, want an error naming %q", err, line)
			}
		})
	}
}
