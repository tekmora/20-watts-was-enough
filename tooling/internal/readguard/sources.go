// Package readguard checks tooling sources and runs bounded lint fixtures.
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
	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/fileidentity"
)

type visitor func(string, []byte) error

func checkGoSource(root *os.Root, path string, visit visitor) error {
	before, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() {
		return fmt.Errorf("%s: expected regular Go source", path)
	}
	return checkOpenedSource(root, path, before, visit)
}

func checkOpenedSource(root *os.Root, path string, before os.FileInfo, visit visitor) (err error) {
	file, err := openSource(root, path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	opened, err := file.Stat()
	if err != nil {
		return err
	}
	if !opened.Mode().IsRegular() {
		return fmt.Errorf("%s: expected regular Go source", path)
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

type sourceDir struct {
	path string
	info os.FileInfo
}

func (d sourceDir) checkName(root *os.Root) error {
	named, err := root.Lstat(d.path)
	if err != nil {
		return fmt.Errorf("inspect source directory %s: %w", d.path, err)
	}
	if !named.IsDir() || !os.SameFile(d.info, named) {
		return fmt.Errorf("%s: source directory changed during walk", d.path)
	}
	return nil
}

func sourceEntries(root *os.Root, d sourceDir, remaining int) (entries []os.FileInfo, err error) {
	// Root.OpenFile resolves in-root links. Refuse them by name and verify
	// the opened handle against the parent's listing before reading it.
	if err := d.checkName(root); err != nil {
		return nil, err
	}
	dir, err := openSource(root, d.path)
	if err != nil {
		return nil, fmt.Errorf("open source directory %s: %w", d.path, err)
	}
	defer func() { err = errors.Join(err, dir.Close()) }()
	opened, err := dir.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat source directory %s: %w", d.path, err)
	}
	if !opened.IsDir() || !os.SameFile(d.info, opened) {
		return nil, fmt.Errorf("%s: source directory changed before scan", d.path)
	}
	listed, err := dir.ReadDir(remaining + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("read source directory %s: %w", d.path, err)
	}
	if len(listed) > remaining {
		return nil, fmt.Errorf("tooling entry limit exceeded at %s", d.path)
	}
	entries = make([]os.FileInfo, 0, len(listed))
	for _, entry := range listed {
		info, err := fileidentity.Info(entry)
		if err != nil {
			return nil, fmt.Errorf("inspect source entry %s: %w", filepath.Join(d.path, entry.Name()), err)
		}
		entries = append(entries, info)
	}
	slices.SortFunc(entries, func(a, b os.FileInfo) int { return strings.Compare(a.Name(), b.Name()) })
	return entries, d.checkName(root)
}

func walkSources(dir string, moduleOnly bool, visit visitor) (err error) {
	before, err := fileidentity.Lstat(dir)
	if err != nil {
		return fmt.Errorf("inspect tooling root: %w", err)
	}
	if !before.IsDir() {
		return fmt.Errorf("%s: expected tooling directory", dir)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	remaining := 4096
	dirs := []sourceDir{{".", before}}
	for i := 0; i < len(dirs); i++ {
		entries, err := sourceEntries(root, dirs[i], remaining)
		if err != nil {
			return err
		}
		remaining -= len(entries)
		// Nested modules (including the readguard fixtures) are outside
		// the rule. Suppression checks still visit every Go source.
		if moduleOnly && i != 0 && slices.ContainsFunc(entries, isModuleFile) {
			continue
		}
		subdirs, err := scanEntries(root, dirs[i].path, entries, visit)
		if err != nil {
			return err
		}
		dirs = append(dirs, subdirs...)
	}
	return nil
}

func isModuleFile(entry os.FileInfo) bool {
	return entry.Name() == "go.mod" && entry.Mode().IsRegular()
}

func scanEntries(root *os.Root, dir string, entries []os.FileInfo, visit visitor) ([]sourceDir, error) {
	var dirs []sourceDir
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		switch {
		case entry.Mode()&os.ModeSymlink != 0:
			return nil, fmt.Errorf("%s: unexpected symlink in tooling", path)
		case entry.IsDir():
			dirs = append(dirs, sourceDir{path, entry})
		case strings.HasSuffix(path, ".go"):
			if err := checkGoSource(root, path, visit); err != nil {
				return nil, fmt.Errorf("scan %s: %w", path, err)
			}
		}
	}
	return dirs, nil
}
