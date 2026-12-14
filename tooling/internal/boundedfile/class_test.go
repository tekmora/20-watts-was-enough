package boundedfile

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The class this file refuses: Go code below tooling/ that reads a repository file
// without a byte limit. tooling/AGENTS.md puts finite limits on file size, and
// boundedfile.Read is the one reader that applies one.
//
//  1. A non-test file that uses os.ReadFile at all.
//  2. A _test.go file that calls os.ReadFile on a path that climbs out of the package
//     directory (a ".." element), because such a path names a tracked repository file
//     that can grow without the test noticing. An identifier in the arguments counts as
//     its initializer, so a package constant holding the path is found too.
const (
	classMaximumFiles        = 5000
	classMaximumFileBytes    = 2 << 20
	classMaximumResolveDepth = 8
	classTestFileSuffix      = "_test.go"
)

type classFinding struct {
	File    string
	Line    int
	Message string
}

func (finding classFinding) String() string {
	return fmt.Sprintf("%s:%d: %s", finding.File, finding.Line, finding.Message)
}

const (
	productionMessage = "os.ReadFile has no byte limit: use boundedfile.Read"
	testMessage       = "test reads a repository file with os.ReadFile: use boundedfile.Read(path, boundedfile.RepositoryFileLimit)"
)

// unboundedReads parses one source file and returns its findings. filename decides
// whether the file is a test file; source is the file content.
func unboundedReads(filename string, source []byte) ([]classFinding, error) {
	fileSet := token.NewFileSet()
	file, err := parser.ParseFile(fileSet, filename, source, 0)
	if err != nil {
		return nil, err
	}
	osName, dotImport := osImportName(file)
	if osName == "" && !dotImport {
		return nil, nil
	}
	isTest := strings.HasSuffix(filename, classTestFileSuffix)
	declared := collectDeclarations(file)
	var findings []classFinding
	report := func(position token.Pos, message string) {
		findings = append(findings, classFinding{File: filename, Line: fileSet.Position(position).Line, Message: message})
	}
	ast.Inspect(file, func(node ast.Node) bool {
		switch typed := node.(type) {
		case *ast.SelectorExpr:
			if !isTest && isOSReadFileSelector(typed, osName) {
				report(typed.Pos(), productionMessage)
			}
		case *ast.CallExpr:
			if !isOSReadFileCall(typed, osName, dotImport) {
				return true
			}
			if dotImport && !isTest {
				if _, isIdent := typed.Fun.(*ast.Ident); isIdent {
					report(typed.Pos(), productionMessage)
				}
			}
			if isTest && argumentsClimbOut(typed.Args, declared) {
				report(typed.Pos(), testMessage)
			}
		}
		return true
	})
	return findings, nil
}

// osImportName returns the local name the file gives the "os" package, or "" when it
// does not import it (or imports it only for effect), and whether it dot-imports it.
func osImportName(file *ast.File) (name string, dotImport bool) {
	for _, imported := range file.Imports {
		importPath, err := strconv.Unquote(imported.Path.Value)
		if err != nil || importPath != "os" {
			continue
		}
		switch {
		case imported.Name == nil:
			return "os", false
		case imported.Name.Name == "_":
			return "", false
		case imported.Name.Name == ".":
			return "", true
		default:
			return imported.Name.Name, false
		}
	}
	return "", false
}

func isOSReadFileSelector(selector *ast.SelectorExpr, osName string) bool {
	owner, isIdent := selector.X.(*ast.Ident)
	return osName != "" && isIdent && owner.Name == osName && selector.Sel.Name == "ReadFile"
}

func isOSReadFileCall(call *ast.CallExpr, osName string, dotImport bool) bool {
	switch function := call.Fun.(type) {
	case *ast.SelectorExpr:
		return isOSReadFileSelector(function, osName)
	case *ast.Ident:
		return dotImport && function.Name == "ReadFile"
	}
	return false
}

// declaration is one const, var or := binding of a name in one file. value is nil when
// the binding has no initializer of its own (a multi-value call, a var without value).
type declaration struct {
	value ast.Expr
	pos   token.Pos
	scope ast.Node
}

type declarations map[string][]declaration

func isScopeNode(node ast.Node) bool {
	switch node.(type) {
	case *ast.File, *ast.BlockStmt, *ast.IfStmt, *ast.ForStmt, *ast.SwitchStmt,
		*ast.TypeSwitchStmt, *ast.CaseClause, *ast.CommClause:
		return true
	}
	return false
}

func collectDeclarations(file *ast.File) declarations {
	found := declarations{}
	var stack []ast.Node
	add := func(name *ast.Ident, value ast.Expr) {
		if name.Name == "_" {
			return
		}
		for index := len(stack) - 2; index >= 0; index-- {
			if isScopeNode(stack[index]) {
				found[name.Name] = append(found[name.Name], declaration{value: value, pos: name.Pos(), scope: stack[index]})
				return
			}
		}
	}
	ast.Inspect(file, func(node ast.Node) bool {
		if node == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		stack = append(stack, node)
		switch typed := node.(type) {
		case *ast.AssignStmt:
			if typed.Tok != token.DEFINE {
				break
			}
			for index, left := range typed.Lhs {
				if name, isIdent := left.(*ast.Ident); isIdent {
					add(name, pairedValue(len(typed.Lhs), typed.Rhs, index))
				}
			}
		case *ast.ValueSpec:
			for index, name := range typed.Names {
				add(name, pairedValue(len(typed.Names), typed.Values, index))
			}
		}
		return true
	})
	return found
}

func pairedValue(names int, values []ast.Expr, index int) ast.Expr {
	if len(values) != names {
		return nil
	}
	return values[index]
}

// resolve returns the initializer of the binding of name that is visible at use: the
// innermost enclosing scope wins, and a local binding counts only after it is declared.
func (found declarations) resolve(name string, use token.Pos) (ast.Expr, bool) {
	var best *declaration
	candidates := found[name]
	for index := range candidates {
		candidate := &candidates[index]
		_, packageLevel := candidate.scope.(*ast.File)
		if !packageLevel && candidate.pos >= use {
			continue
		}
		if use < candidate.scope.Pos() || use >= candidate.scope.End() {
			continue
		}
		if best == nil || candidate.scope.Pos() > best.scope.Pos() ||
			(candidate.scope.Pos() == best.scope.Pos() && candidate.pos > best.pos) {
			best = candidate
		}
	}
	if best == nil || best.value == nil {
		return nil, false
	}
	return best.value, true
}

// pendingExpression is an expression still to inspect and the number of bindings
// followed to reach it.
type pendingExpression struct {
	expression ast.Expr
	depth      int
}

// argumentsClimbOut reports whether an argument holds the string literal ".." or one
// that starts with "../", directly or through the initializer of an identifier it names,
// up to classMaximumResolveDepth bindings deep. Each initializer is inspected once, so
// cyclic bindings end.
func argumentsClimbOut(arguments []ast.Expr, declared declarations) bool {
	pending := make([]pendingExpression, 0, len(arguments))
	for _, argument := range arguments {
		pending = append(pending, pendingExpression{expression: argument})
	}
	visited := map[ast.Expr]bool{}
	for len(pending) > 0 {
		current := pending[0]
		pending = pending[1:]
		climbs, names := inspectPathExpression(current.expression)
		if climbs {
			return true
		}
		if current.depth >= classMaximumResolveDepth {
			continue
		}
		for _, name := range names {
			value, ok := declared.resolve(name.Name, name.Pos())
			if ok && !visited[value] {
				visited[value] = true
				pending = append(pending, pendingExpression{expression: value, depth: current.depth + 1})
			}
		}
	}
	return false
}

// inspectPathExpression reports whether expression itself holds a climbing literal and
// lists the identifiers in it that can name a binding. The selected name of a selector
// is a field or method, so only its operand counts.
func inspectPathExpression(expression ast.Expr) (climbs bool, names []*ast.Ident) {
	selected := map[*ast.Ident]bool{}
	ast.Inspect(expression, func(node ast.Node) bool {
		switch typed := node.(type) {
		case *ast.BasicLit:
			if typed.Kind == token.STRING {
				value, err := strconv.Unquote(typed.Value)
				climbs = climbs || (err == nil && (value == ".." || strings.HasPrefix(value, "../")))
			}
		case *ast.SelectorExpr:
			selected[typed.Sel] = true
		case *ast.Ident:
			if !selected[typed] {
				names = append(names, typed)
			}
		}
		return true
	})
	return climbs, names
}

// scanTree applies unboundedReads to every .go file below root, skipping testdata
// directories. The walk is bounded: more than maximumFiles regular files, or a Go file
// of more than maximumBytes, is an error instead of a partial scan.
func scanTree(root string, maximumFiles int, maximumBytes int64) ([]classFinding, error) {
	var findings []classFinding
	visited := 0
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if entry.Name() == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		visited++
		if visited > maximumFiles {
			return fmt.Errorf("more than %d files below %s", maximumFiles, root)
		}
		if filepath.Ext(path) != ".go" {
			return nil
		}
		source, err := Read(path, maximumBytes)
		if err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		fileFindings, err := unboundedReads(filepath.ToSlash(relative), source)
		if err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		findings = append(findings, fileFindings...)
		return nil
	})
	return findings, err
}

// Every Go file below tooling/ reads repository files through boundedfile.Read.
func TestNoUnboundedRepositoryFileReads(t *testing.T) {
	findings, err := scanTree(filepath.Join("..", ".."), classMaximumFiles, classMaximumFileBytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, finding := range findings {
		t.Error(finding)
	}
}

func TestUnboundedReadsPlantedSources(t *testing.T) {
	for _, test := range []struct {
		name     string
		filename string
		source   string
		want     int
	}{
		{"test passes a const path holding ..", "a_test.go", `package a
import ("os"; "testing")
const datedExceptionsPath = "../../scripts/dated-exceptions.json"
func TestA(t *testing.T) { _, _ = os.ReadFile(datedExceptionsPath) }
`, 1},
		{"test passes the bare .. element through a const", "a_test.go", `package a
import "os"
const up = ".."
func read() { _, _ = os.ReadFile(up) }
`, 1},
		{"test passes a := variable", "a_test.go", `package a
import ("os"; "path/filepath")
func read() {
	path := filepath.Join("..", "go.mod")
	_, _ = os.ReadFile(path)
}
`, 1},
		{"test passes a var built from a second binding", "a_test.go", `package a
import ("os"; "path/filepath")
const up = ".."
var root = filepath.Join(up, "x")
func read() { _, _ = os.ReadFile(root) }
`, 1},
		{"production calls os.ReadFile", "a.go", `package a
import "os"
func read(path string) ([]byte, error) { return os.ReadFile(path) }
`, 1},
		{"production aliases the os import", "a.go", `package a
import stdos "os"
func read(path string) ([]byte, error) { return stdos.ReadFile(path) }
`, 1},
		{"production dot-imports os", "a.go", `package a
import . "os"
func read(path string) ([]byte, error) { return ReadFile(path) }
`, 1},
		{"production takes os.ReadFile as a value", "a.go", `package a
import "os"
var reader = os.ReadFile
`, 1},
		{"test aliases the os import", "a_test.go", `package a
import std "os"
func read() { _, _ = std.ReadFile("../go.mod") }
`, 1},
		{"test joins a .. element in the call", "a_test.go", `package a
import ("os"; "path/filepath")
func read() { _, _ = os.ReadFile(filepath.Join("..", "x")) }
`, 1},
		{"test reads a t.TempDir path", "a_test.go", `package a
import ("os"; "path/filepath"; "testing")
func TestA(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x")
	_, _ = os.ReadFile(path)
}
`, 0},
		{"method named ReadFile on another value", "a.go", `package a
import "os"
type reader struct{}
func (reader) ReadFile(string) ([]byte, error) { return nil, nil }
func read(other reader) { _, _ = other.ReadFile("../x"); _ = os.Getenv("X") }
`, 0},
		{"test method named ReadFile on another value", "a_test.go", `package a
import "os"
type reader struct{}
func (reader) ReadFile(string) ([]byte, error) { return nil, nil }
func read(other reader) { _, _ = other.ReadFile("../x"); _ = os.Getenv("X") }
`, 0},
		{"local binding shadows a package path", "a_test.go", `package a
import ("os"; "testing")
var path = "../go.mod"
func TestA(t *testing.T) {
	path := t.TempDir()
	_, _ = os.ReadFile(path)
}
`, 0},
		{"binding declared after the use does not count", "a_test.go", `package a
import "os"
func read(path string) {
	_, _ = os.ReadFile(path)
	path := ".."
	_ = path
}
`, 0},
		{"cyclic bindings end", "a_test.go", `package a
import "os"
var first = second
var second = first
func read() { _, _ = os.ReadFile(first) }
`, 0},
		{"literal that only begins with two dots", "a_test.go", `package a
import "os"
func read() { _, _ = os.ReadFile("..hidden") }
`, 0},
		{"dots only in a comment", "a_test.go", `package a
import "os"
// reads "../go.mod" in the past
func read(path string) { _, _ = os.ReadFile(path) }
`, 0},
		{"blank import of os", "a.go", `package a
import _ "os"
func read() {}
`, 0},
		{"production without os", "a.go", `package a
import "io/fs"
func read(system fs.FS) { _, _ = fs.ReadFile(system, "x") }
`, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			findings, err := unboundedReads(test.filename, []byte(test.source))
			if err != nil {
				t.Fatal(err)
			}
			if len(findings) != test.want {
				t.Fatalf("%d findings %v, want %d", len(findings), findings, test.want)
			}
		})
	}
}

func TestUnboundedReadsRefusesUnparsableSource(t *testing.T) {
	if _, err := unboundedReads("a.go", []byte("package")); err == nil {
		t.Fatal("an unparsable source was accepted")
	}
}

func TestScanTreeBounds(t *testing.T) {
	violation := "package a\nimport \"os\"\nfunc read(p string) { _, _ = os.ReadFile(p) }\n"
	write := func(t *testing.T, root, relative, content string) {
		t.Helper()
		path := filepath.Join(root, filepath.FromSlash(relative))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("finds a violation and skips testdata", func(t *testing.T) {
		root := t.TempDir()
		write(t, root, "pkg/a.go", violation)
		write(t, root, "pkg/testdata/b.go", violation)
		findings, err := scanTree(root, 10, 1<<10)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 || findings[0].File != "pkg/a.go" || findings[0].Line != 3 {
			t.Fatalf("findings %v, want one at pkg/a.go:3", findings)
		}
	})
	t.Run("refuses too many files", func(t *testing.T) {
		root := t.TempDir()
		write(t, root, "a.go", "package a\n")
		write(t, root, "b.go", "package a\n")
		if _, err := scanTree(root, 1, 1<<10); err == nil {
			t.Fatal("a tree above the file bound was scanned")
		}
	})
	t.Run("refuses an oversized Go file", func(t *testing.T) {
		root := t.TempDir()
		write(t, root, "a.go", "package a\n"+strings.Repeat("// padding\n", 100))
		if _, err := scanTree(root, 10, 64); err == nil {
			t.Fatal("a Go file above the byte bound was scanned")
		}
	})
}
