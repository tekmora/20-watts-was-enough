package main

import (
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func fixture(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, src := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(src), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestDerive(t *testing.T) {
	const pkg = "\n\npackage fixture\n"
	dir := fixture(t, map[string]string{
		"x_linux_arm64.go":           pkg,
		"race.go":                    "//go:build race" + pkg,
		"native.go":                  "//go:build !purego" + pkg,
		"generator.go":               "//go:build ignore" + pkg,
		"sub/other_test.go":          "//go:build freebsd && riscv64 && go1.21" + pkg,
		"sub/combined_linux_test.go": "//go:build 386 && (race && !purego)" + pkg,
		"strings.go":                 "package fixture\nconst text = `\n//go:build fake\n`",
		"testdata/skipped.go":        "//go:build skipped" + pkg,
		"tools/go.mod":               "module example.org/nested\n",
		"tools/skipped.go":           "//go:build nested" + pkg,
	})
	platforms := strings.Fields("android/arm64 darwin/arm64 freebsd/riscv64 linux/386 linux/amd64 linux/arm64 windows/amd64")
	got, err := derive(dir, platforms)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Fields("darwin/arm64 freebsd/riscv64 linux/386 linux/amd64 linux/arm64 windows/amd64")
	if !slices.Equal(got.pairs, want) {
		t.Errorf("pairs %v, want %v", got.pairs, want)
	}
	if !slices.Equal(got.tagSets, []string{"", "ignore,purego,race", "race"}) {
		t.Errorf("unexpected tag sets %q", got.tagSets)
	}
}

func TestInvalidConstraintsFailClosed(t *testing.T) {
	for _, expr := range []string{"linux &&", "linux && windows", "linux && !linux"} {
		dir := fixture(t, map[string]string{"blocked.go": "//go:build " + expr + "\n\npackage fixture\n"})
		if _, err := derive(dir, []string{"linux/amd64", "windows/amd64", "darwin/arm64"}); err == nil || !strings.Contains(err.Error(), "blocked.go") {
			t.Errorf("expected named refusal for %q, got %v", expr, err)
		}
	}
}

func TestRunnerReportsTaggedAndArchReads(t *testing.T) {
	const src = "package fixture\nimport \"os\"\nvar _, _ = os.ReadFile(\"planted\")\n"
	dir := fixture(t, map[string]string{
		"go.mod":           "module example.org/fixture\n",
		"race.go":          "//go:build race\n\n" + src,
		"x_linux_arm64.go": src,
		"default.go":       "//go:build !purego\n\n" + src,
	})
	t.Setenv("GOWORK", filepath.Join(dir, "missing.work"))
	t.Setenv("GOFLAGS", "-invalid-inherited-flag")
	err := run(t.Context(), "../..", dir, io.Discard)
	if err == nil {
		t.Fatal("lint accepted planted reads")
	}
	report := err.Error()
	for _, want := range []string{`linux/amd64 tags="purego,race"`, `linux/arm64 tags=""`} {
		if !strings.Contains(report, want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
	for _, location := range []string{"race.go:5:", "x_linux_arm64.go:3:", "default.go:5:"} {
		_, rest, found := strings.Cut(report, location)
		line, _, _ := strings.Cut(rest, "\n")
		if !found || !strings.Contains(line, "(forbidigo)") {
			t.Errorf("missing forbidigo finding for %s in %v", location, err)
		}
	}
}

func TestTagBudget(t *testing.T) {
	for _, n := range []int{maxTagBytes - 1, maxTagBytes} {
		tag := strings.Repeat("x", n)
		dir := fixture(t, map[string]string{"limit.go": "//go:build " + tag + "\n\npackage fixture\n"})
		got, err := derive(dir, []string{"linux/amd64", "windows/amd64", "darwin/arm64"})
		if n < maxTagBytes {
			if err != nil || !slices.Equal(got.tagSets, []string{"", tag}) {
				t.Fatalf("tag at limit: %v", err)
			}
		} else if err == nil || !strings.Contains(err.Error(), "build tags exceed") {
			t.Fatalf("expected tag limit refusal, got %v", err)
		}
	}
}
