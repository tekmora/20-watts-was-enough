package boundedfile

import (
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// The scan requires named os imports and checks references to the package's
// ReadFile function outside testdata. tooling/AGENTS.md requires finite file
// size limits, which boundedfile.Read applies. The scan does not cover
// io/ioutil.ReadFile or io.ReadAll on an opened file.
const (
	classMaximumEntries   = 5000
	classMaximumFileBytes = 2 << 20
	classDirectoryBatch   = 256
	classMessage          = "import os by name and use boundedfile.Read for byte-limited reads"
)

type classFinding struct {
	File string
	Line int
}

func (finding classFinding) String() string {
	return fmt.Sprintf("%s:%d: %s", finding.File, finding.Line, classMessage)
}

// unboundedReads checks selectors against unresolved package names to exclude
// shadowing locals. Bare composite literal keys can be absent from Unresolved,
// so a dot import itself must be reported.
func unboundedReads(filename string, source []byte) ([]classFinding, error) {
	fileSet := token.NewFileSet()
	file, err := parser.ParseFile(fileSet, filename, source, 0)
	if err != nil {
		return nil, err
	}
	var findings []classFinding
	report := func(position token.Pos) {
		findings = append(findings, classFinding{File: filename, Line: fileSet.Position(position).Line})
	}
	packageNames := osImportNames(file, report)
	imported := map[*ast.Ident]bool{}
	for _, name := range file.Unresolved {
		imported[name] = slices.Contains(packageNames, name.Name)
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

func osImportNames(file *ast.File, report func(token.Pos)) []string {
	var names []string
	for _, imported := range file.Imports {
		importPath, err := strconv.Unquote(imported.Path.Value)
		if err != nil || importPath != "os" {
			continue
		}
		switch {
		case imported.Name == nil:
			names = append(names, "os")
		case token.IsIdentifier(imported.Name.Name) && imported.Name.Name != "_":
			names = append(names, imported.Name.Name)
		default:
			report(imported.Pos())
		}
	}
	return names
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

// readGoSource verifies the current directory entry against the open file
// and reads that same descriptor even if the path changes again.
func readGoSource(path string, maximumBytes int64) (body []byte, returnedErr error) {
	if maximumBytes <= 0 || maximumBytes == math.MaxInt64 {
		return nil, fmt.Errorf("read %s: invalid byte limit %d", path, maximumBytes)
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open Go source %s: %w", path, err)
	}
	defer func() {
		if err := file.Close(); err != nil {
			returnedErr = errors.Join(returnedErr, fmt.Errorf("close Go source %s: %w", path, err))
		}
	}()
	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat open Go source %s: %w", path, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("scan %s: Go source must be a regular file", path)
	}
	entry, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("lstat Go source %s: %w", path, err)
	}
	if !os.SameFile(info, entry) || !entry.Mode().IsRegular() {
		return nil, fmt.Errorf("scan %s: directory entry does not match open Go source", path)
	}
	body, err = io.ReadAll(io.LimitReader(file, maximumBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if int64(len(body)) > maximumBytes {
		return nil, fmt.Errorf("read %s: file exceeds %d bytes", path, maximumBytes)
	}
	return body, nil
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
			source, err := readGoSource(filepath.Join(root, relative), maximumBytes)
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
		{"blank import", "import _ \"os\"\nfunc read() {}", 1},
		{"ordinary map key", "import \"os\"\nconst ReadFile = 1\nvar _ = map[any]int{ReadFile: len(os.Args)}", 0},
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

func TestUnboundedReadsReportsDotImportAtSpec(t *testing.T) {
	const source = `package a
import . "os"
import "unsafe"
var _ = unsafe.Sizeof(map[any]int{ReadFile: 1})
`
	findings, err := unboundedReads("a.go", []byte(source))
	if err != nil {
		t.Fatal(err)
	}
	if len(findings) != 1 || findings[0].File != "a.go" || findings[0].Line != 2 {
		t.Fatalf("findings %v, want one at the import on a.go:2", findings)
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

func TestReadGoSource(t *testing.T) {
	const source = "package a\n"
	root := writeTree(t, map[string]string{"a.go": source})
	path := filepath.Join(root, "a.go")
	limit := int64(len(source))
	body, err := readGoSource(path, limit)
	if err != nil || string(body) != source {
		t.Fatalf("read at limit = %q, %v, want %q", body, err, source)
	}
	for _, test := range []struct {
		name  string
		path  string
		limit int64
		want  string
	}{
		{"directory", root, limit, "regular file"},
		{"one byte over", path, limit - 1, "file exceeds"},
		{"zero limit", path, 0, "invalid byte limit"},
		{"negative limit", path, -1, "invalid byte limit"},
		{"overflowing limit", path, math.MaxInt64, "invalid byte limit"},
	} {
		t.Run(test.name, func(t *testing.T) {
			body, err := readGoSource(test.path, test.limit)
			if body != nil || err == nil || !strings.Contains(err.Error(), test.path) || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("read %s = %q, %v, want no bytes and an error containing %q", test.path, body, err, test.want)
			}
		})
	}
	t.Run("symlink to regular source", func(t *testing.T) {
		link := filepath.Join(root, "link.go")
		if err := os.Symlink(path, link); err != nil {
			t.Skip(err)
		}
		if body, err := readGoSource(link, limit); err == nil || !strings.Contains(err.Error(), link) || body != nil {
			t.Fatalf("read symlink = %q, %v, want no bytes and an error naming %s", body, err, link)
		}
	})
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
