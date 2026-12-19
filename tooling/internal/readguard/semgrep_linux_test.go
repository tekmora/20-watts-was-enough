//go:build readguard_semgrep

package readguard

import (
	"os"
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
		"tooling/internal/testdata/loader/load.go:3", "tooling/large.go:3",
		"tooling/other/internal/boundedfile/boundedfile.go:3", "tooling/pure.go:5", "tooling/shadow_after_literal.go:7", "tooling/shadow_scope.go:9",
		"tooling/sub/testdata/read.go:3", "tooling/testdata/read.go:3",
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
	// A parameter or local named os hides the package in these files.
	const shadowed = "package fixture\nimport \"os\"\nvar _ = os.ErrNotExist\n"
	for path, source := range map[string]string{
		"cgo.go":                              "//go:build cgo\n\n" + plain,
		"pure.go":                             "//go:build !cgo\n\n" + plain,
		"implicit.go":                         "package fixture\nimport \"C\"\nimport \"os\"\nvar read = os.ReadFile\n",
		"tests/read.go":                       plain,
		"large.go":                            plain + "//" + strings.Repeat("x", int(boundedfile.RepositoryFileLimit)-len(plain)-2),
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
		"internal/testdata/loader/load.go":          plain,
		"internal/readguard/testdata/go.mod":        "module example.com/readguard\n",
		"internal/readguard/testdata/read.go":       plain,
		"tools/go.mod":                              "module example.com/tools\n",
		"tools/read.go":                             plain,
		"field.go":                                  "package fixture\nfunc field(os struct{ ReadFile int }) int { return os.ReadFile }\n",
		"shadow.go":                                 shadowed + "func shadow(os struct{ ReadFile int }) int { return os.ReadFile }\n",
		"shadow_method.go":                          shadowed + "type T struct{}\nfunc (T) m(n int, os struct{ ReadFile int }) (int, error) { return os.ReadFile, nil }\n",
		"shadow_local.go":                           shadowed + "func local() int {\nos := struct{ ReadFile int }{}\nreturn os.ReadFile\n}\n",
		"shadow_var.go":                             shadowed + "func local() int {\nvar os struct{ ReadFile int }\nreturn os.ReadFile\n}\n",
		"shadow_receiver.go":                        shadowed + "type R struct{ ReadFile int }\nfunc (os R) f() int { return os.ReadFile }\n",
		"shadow_result.go":                          shadowed + "func result() (os struct{ ReadFile int }) {\n_ = os.ReadFile\nreturn\n}\n",
		"shadow_results.go":                         shadowed + "func results() (n int, os struct{ ReadFile int }) {\nn = os.ReadFile\nreturn\n}\n",
		"shadow_literal.go":                         shadowed + "var literal = func(os struct{ ReadFile int }) int { return os.ReadFile }\n",
		"shadow_after_literal.go":                   shadowed + "func afterLiteral() {\nf := func(os int) { _ = os }\nf(1)\n_, _ = os.ReadFile(\"path\")\n}\n",
		"shadow_alias.go":                           "package fixture\nimport x \"os\"\nvar _ = x.ErrNotExist\nfunc alias(x struct{ ReadFile int }) int { return x.ReadFile }\n",
		"shadow_scope.go":                           shadowed + "func scope() {\n{\nos := 1\n_ = os\n}\n_, _ = os.ReadFile(\"path\")\n}\n",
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
