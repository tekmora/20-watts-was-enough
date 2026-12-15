package boundedfile

import (
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The scan rejects references to os.ReadFile in Go sources and tests below
// tooling/ outside testdata directories. tooling/AGENTS.md requires finite file
// size limits, which boundedfile.Read applies. The scan does not cover
// io/ioutil.ReadFile or io.ReadAll on an opened file.
const (
	classMaximumEntries   = 5000
	classMaximumFileBytes = 2 << 20
	classDirectoryBatch   = 256
	classMessage          = "os.ReadFile has no byte limit: use boundedfile.Read"
)

type classFinding struct {
	File string
	Line int
}

func (finding classFinding) String() string {
	return fmt.Sprintf("%s:%d: %s", finding.File, finding.Line, classMessage)
}

// unboundedReads parses one source file and returns each reference to os.ReadFile, as a
// call or as a value. The parser resolves every name declared in the file, so a name in
// file.Unresolved is an import, a name of another package file or a predeclared one; a
// parameter or variable called "os" is therefore not mistaken for the package.
func unboundedReads(filename string, source []byte) ([]classFinding, error) {
	fileSet := token.NewFileSet()
	file, err := parser.ParseFile(fileSet, filename, source, 0)
	if err != nil {
		return nil, err
	}
	packageNames, dotImport := osImportNames(file)
	imported := map[*ast.Ident]bool{}
	var findings []classFinding
	report := func(position token.Pos) {
		findings = append(findings, classFinding{File: filename, Line: fileSet.Position(position).Line})
	}
	for _, name := range file.Unresolved {
		imported[name] = slices.Contains(packageNames, name.Name)
		if dotImport && name.Name == "ReadFile" {
			report(name.Pos())
		}
	}
	ast.Inspect(file, func(node ast.Node) bool {
		if selector, ok := node.(*ast.SelectorExpr); ok && selector.Sel.Name == "ReadFile" {
			if owner, ok := ast.Unparen(selector.X).(*ast.Ident); ok && imported[owner] {
				report(selector.Pos())
			}
		}
		return true
	})
	return findings, nil
}

// osImportNames returns every local name the file gives the "os" package and whether a
// dot import puts its names into the file scope.
func osImportNames(file *ast.File) (names []string, dotImport bool) {
	for _, imported := range file.Imports {
		importPath, err := strconv.Unquote(imported.Path.Value)
		if err != nil || importPath != "os" {
			continue
		}
		switch {
		case imported.Name == nil:
			names = append(names, "os")
		case imported.Name.Name == ".":
			dotImport = true
		case imported.Name.Name != "_":
			names = append(names, imported.Name.Name)
		}
	}
	return names, dotImport
}

// listDirectory returns the entries of directory in name order. It reads them in batches
// and refuses a directory of more than maximum entries.
func listDirectory(directory string, maximum int) (entries []os.DirEntry, returnedErr error) {
	opened, err := os.Open(directory)
	if err != nil {
		return nil, err
	}
	defer func() { returnedErr = errors.Join(returnedErr, opened.Close()) }()
	for len(entries) <= maximum {
		batch, readErr := opened.ReadDir(classDirectoryBatch)
		entries = append(entries, batch...)
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, readErr
		}
	}
	if len(entries) > maximum {
		return nil, fmt.Errorf("list %s: more entries than the %d left in the scan budget", directory, maximum)
	}
	slices.SortFunc(entries, func(left, right os.DirEntry) int { return strings.Compare(left.Name(), right.Name()) })
	return entries, nil
}

// scanTree skips testdata directories and rejects non-regular .go sources.
// Directories and files alike count against maximumEntries, so a tree above
// that bound, or a Go file of more than maximumBytes, is an error and not a partial scan.
func scanTree(root string, maximumEntries int, maximumBytes int64) ([]classFinding, error) {
	var findings []classFinding
	remaining := maximumEntries
	for pending := []string{"."}; len(pending) > 0; {
		directory := pending[0]
		pending = pending[1:]
		entries, err := listDirectory(filepath.Join(root, directory), remaining)
		if err != nil {
			return nil, fmt.Errorf("scan directory %s: %w", directory, err)
		}
		remaining -= len(entries)
		for _, entry := range entries {
			relative := filepath.Join(directory, entry.Name())
			if entry.IsDir() {
				if entry.Name() != "testdata" {
					pending = append(pending, relative)
				}
				continue
			}
			if filepath.Ext(relative) != ".go" {
				continue
			}
			if !entry.Type().IsRegular() {
				return nil, fmt.Errorf("scan %s: Go source must be a regular file", relative)
			}
			source, err := Read(filepath.Join(root, relative), maximumBytes)
			if err != nil {
				return nil, fmt.Errorf("read Go source %s: %w", relative, err)
			}
			fileFindings, err := unboundedReads(filepath.ToSlash(relative), source)
			if err != nil {
				return nil, fmt.Errorf("parse Go source %s: %w", relative, err)
			}
			findings = append(findings, fileFindings...)
		}
	}
	return findings, nil
}

func TestNoUnboundedFileReads(t *testing.T) {
	findings, err := scanTree(filepath.Join("..", ".."), classMaximumEntries, classMaximumFileBytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, finding := range findings {
		t.Error(finding)
	}
}

func TestUnboundedReadsPlantedSources(t *testing.T) {
	const reader = "type reader struct{}\nfunc (reader) ReadFile(string) ([]byte, error) { return nil, nil }\n"
	for _, test := range []struct {
		name   string
		source string
		want   int
	}{
		{"call", "import \"os\"\nfunc read(path string) { _, _ = os.ReadFile(path) }", 1},
		{"call in parentheses", "import \"os\"\nfunc read(path string) { _, _ = ((os).ReadFile)(path) }", 1},
		{"function value", "import \"os\"\nvar read = os.ReadFile", 1},
		{"local function value", "import \"os\"\nfunc read(path string) { open := os.ReadFile; _, _ = open(path) }", 1},
		{"import under another name", "import std \"os\"\nfunc read(path string) { _, _ = std.ReadFile(path) }", 1},
		{"two imports of os", "import \"os\"\nimport std \"os\"\nvar first, second = os.ReadFile, std.ReadFile", 2},
		{"dot import, call", "import . \"os\"\nfunc read(path string) { _, _ = ReadFile(path) }", 1},
		{"dot import, value", "import . \"os\"\nvar read = ReadFile", 1},
		{"call beside a shadowed os", "import \"os\"\n" + reader + "func one(os reader) { _, _ = os.ReadFile(\"x\") }\nfunc two() { _, _ = os.ReadFile(\"x\") }", 1},

		{"parameter named os", "import \"os\"\n" + reader + "func read(os reader) { _, _ = os.ReadFile(\"x\") }\nvar home = os.Getenv(\"HOME\")", 0},
		{"variable named os", "import \"os\"\n" + reader + "func read() { os := reader{}; _, _ = os.ReadFile(\"x\") }\nvar home = os.Getenv(\"HOME\")", 0},
		{"method of another value", "import \"os\"\n" + reader + "func read(other reader) { _, _ = other.ReadFile(os.Args[0]) }", 0},
		{"another package", "import \"io/fs\"\nfunc read(system fs.FS) { _, _ = fs.ReadFile(system, \"x\") }", 0},
		{"blank import", "import _ \"os\"\nfunc read() {}", 0},
		{"comment and string", "import \"os\"\n// os.ReadFile(path)\nvar text = \"os.ReadFile\" + os.Args[0]", 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			for _, filename := range []string{"a.go", "a_test.go"} {
				findings, err := unboundedReads(filename, []byte("package a\n"+test.source+"\n"))
				if err != nil {
					t.Fatal(err)
				}
				if len(findings) != test.want {
					t.Fatalf("%s: findings %v, want %d", filename, findings, test.want)
				}
			}
		})
	}
}

func TestUnboundedReadsRefusesUnparsableSource(t *testing.T) {
	if _, err := unboundedReads("a.go", []byte("package")); err == nil {
		t.Fatal("an unparsable source was accepted")
	}
}

func writeTree(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for relative, content := range files {
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestScanTreeFindsViolationsInOrderAndSkipsTestdata(t *testing.T) {
	const violation = "package a\nimport \"os\"\nvar read = os.ReadFile\n"
	root := writeTree(t, map[string]string{
		"pkg/b_test.go": violation, "pkg/a.go": violation, "pkg/testdata/c.go": violation, "pkg/d.txt": violation,
	})
	findings, err := scanTree(root, 6, 1<<10)
	want := []classFinding{{File: "pkg/a.go", Line: 3}, {File: "pkg/b_test.go", Line: 3}}
	if err != nil || !slices.Equal(findings, want) {
		t.Fatalf("findings %v, error %v; want %v", findings, err, want)
	}
}

func TestScanTreeBounds(t *testing.T) {
	t.Run("symlinked Go source", func(t *testing.T) {
		root := writeTree(t, map[string]string{"read.src": "package p\nimport \"os\"\nvar read = os.ReadFile\n"})
		if err := os.Symlink("read.src", filepath.Join(root, "read.go")); err != nil {
			t.Skip(err)
		}
		if _, err := scanTree(root, 2, 64); err == nil || !strings.Contains(err.Error(), "read.go") {
			t.Fatalf("scanTree() error = %v, want an error naming read.go", err)
		}
	})

	for _, test := range []struct {
		name    string
		files   map[string]string
		entries int
		want    string
	}{
		{"files at the bound", map[string]string{"a.go": "package a\n", "b.go": "package a\n"}, 2, ""},
		{"files above the bound", map[string]string{"a.go": "package a\n", "b.go": "package a\n"}, 1, "scan budget"},
		{"directories count", map[string]string{"a/b/c/d.txt": ""}, 3, "scan budget"},
		{"directories at the bound", map[string]string{"a/b/c/d.txt": ""}, 4, ""},
		{"directory ending in .go", map[string]string{"a.go/b.go": "package b\n"}, 2, ""},
		{"oversized Go file", map[string]string{"a.go": "package a\n" + strings.Repeat("// padding\n", 100)}, 9, "a.go: file exceeds 64 bytes"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := scanTree(writeTree(t, test.files), test.entries, 64)
			if test.want == "" && err != nil {
				t.Fatal(err)
			}
			if test.want != "" && (err == nil || !strings.Contains(err.Error(), test.want)) {
				t.Fatalf("error %v, want one containing %q", err, test.want)
			}
		})
	}
}
