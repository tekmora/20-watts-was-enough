// Package readguard shares bounded source and subprocess handling between
// the suppression check and the tooling module's lint driver.
package readguard

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

type visitor func(string, []byte) error

func checkGoSource(root *os.Root, path string, visit visitor) (err error) {
	before, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() {
		return fmt.Errorf("%s: expected regular Go source", path)
	}
	file, err := root.Open(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	opened, err := file.Stat()
	if err != nil {
		return err
	}
	if !sameSource(before, opened) {
		return fmt.Errorf("%s: Go source changed before scan", path)
	}
	if err := readSource(file, path, visit); err != nil {
		return err
	}
	named, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !sameSource(opened, named) {
		return fmt.Errorf("%s: Go source changed during scan", path)
	}
	return nil
}

func readSource(file *os.File, path string, visit visitor) error {
	src, err := io.ReadAll(io.LimitReader(file, boundedfile.RepositoryFileLimit+1))
	if err != nil {
		return fmt.Errorf("read %s: %w", path, err)
	}
	if int64(len(src)) > boundedfile.RepositoryFileLimit {
		return fmt.Errorf("%s: Go source exceeds %d bytes", path, boundedfile.RepositoryFileLimit)
	}
	return visit(path, src)
}

func sameSource(a, b os.FileInfo) bool {
	return b.Mode().IsRegular() && os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func sourceEntries(root *os.Root, path string, remaining int) ([]os.DirEntry, error) {
	dir, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	entries, err := dir.ReadDir(remaining + 1)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	if err = errors.Join(err, dir.Close()); err != nil {
		return nil, err
	}
	if len(entries) > remaining {
		return nil, fmt.Errorf("tooling entry limit exceeded at %s", path)
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	return entries, nil
}

// WalkModule follows ./... scope. Nested modules and testdata helpers are
// outside the linter's package set (issue 603). Suppressions still scan both.
func WalkModule(dir string, visit func(string, []byte) error) error {
	return walkSources(dir, true, visit)
}

func walkSources(dir string, moduleOnly bool, visit visitor) (err error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	remaining := 4096
	dirs := []string{"."}
	for i := 0; i < len(dirs); i++ {
		entries, err := sourceEntries(root, dirs[i], remaining)
		if err != nil {
			return err
		}
		remaining -= len(entries)
		subdirs, err := scanEntries(root, dirs[i], entries, moduleOnly, visit)
		if err != nil {
			return err
		}
		dirs = append(dirs, subdirs...)
	}
	return nil
}

func scanEntries(root *os.Root, dir string, entries []os.DirEntry, moduleOnly bool, visit visitor) ([]string, error) {
	var dirs []string
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		if moduleOnly {
			skip, err := ignored(root, path, entry)
			if err != nil {
				return nil, err
			}
			if skip {
				continue
			}
		}
		if entry.IsDir() {
			dirs = append(dirs, path)
		} else if strings.HasSuffix(path, ".go") {
			if err := checkGoSource(root, path, visit); err != nil {
				return nil, fmt.Errorf("scan %s: %w", path, err)
			}
		}
	}
	return dirs, nil
}

func ignored(root *os.Root, path string, entry os.DirEntry) (bool, error) {
	name := entry.Name()
	if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") {
		return true, nil
	}
	if !entry.IsDir() {
		return false, nil
	}
	if name == "testdata" || name == "vendor" {
		return true, nil
	}
	_, err := root.Lstat(filepath.Join(path, "go.mod"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
