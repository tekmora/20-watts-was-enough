package main

import (
	"bytes"
	"fmt"
	"go/build"
	"go/build/constraint"
	"go/parser"
	"go/token"
	"io"
	"maps"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/readguard"
)

const (
	maxPlatforms = 128
	maxRuns      = 128
	maxTagBytes  = 8192
)

type plan struct {
	pairs   []string
	tagSets []string
}

type planner struct {
	platforms    []string
	platformTags map[string]bool
	pairs        map[string]bool
	tags         map[string]bool
	tagBytes     int
	mixed        map[string]bool
}

func derive(dir string, platforms []string) (plan, error) {
	base := []string{"linux/amd64", "windows/amd64", "darwin/arm64"}
	p := planner{
		platforms:    base,
		platformTags: map[string]bool{"unix": true},
		pairs:        make(map[string]bool),
		tags:         make(map[string]bool),
		mixed:        make(map[string]bool),
	}
	for _, pair := range base {
		p.pairs[pair] = true
	}
	if err := p.addPlatforms(platforms); err != nil {
		return plan{}, err
	}
	if err := readguard.WalkModule(dir, p.add); err != nil {
		return plan{}, err
	}
	sets := []string{""}
	if len(p.tags) > 0 {
		sets = append(sets, strings.Join(slices.Sorted(maps.Keys(p.tags)), ","))
		sets = append(sets, slices.Sorted(maps.Keys(p.mixed))...)
	}
	if len(sets)*len(p.pairs) > maxRuns {
		return plan{}, fmt.Errorf("lint matrix exceeds %d runs", maxRuns)
	}
	return plan{slices.Sorted(maps.Keys(p.pairs)), sets}, nil
}

// Prefer native filename matches to Go's Android/Linux, iOS/Darwin and
// illumos/Solaris aliases, even when dist lists the alias first.
func (p *planner) addPlatforms(platforms []string) error {
	if len(platforms) == 0 || len(platforms) > maxPlatforms {
		return fmt.Errorf("go tool dist list: unexpected platform count %d", len(platforms))
	}
	var aliases []string
	for _, pair := range platforms {
		goos, arch, ok := strings.Cut(pair, "/")
		if !ok || goos == "" || arch == "" {
			return fmt.Errorf("go tool dist list: invalid target %q", pair)
		}
		p.platformTags[goos], p.platformTags[arch] = true, true
		if p.pairs[pair] {
			continue
		}
		switch goos {
		case "android", "ios", "illumos":
			aliases = append(aliases, pair)
		default:
			p.platforms = append(p.platforms, pair)
		}
	}
	p.platforms = append(p.platforms, aliases...)
	return nil
}

var releaseTag = regexp.MustCompile(`^go1\.[0-9]+$`)

func (p *planner) fileTags(path string, src []byte) ([]string, error) {
	f, err := parser.ParseFile(token.NewFileSet(), path, src, parser.PackageClauseOnly|parser.ParseComments|parser.SkipObjectResolution)
	if err != nil {
		return nil, err
	}
	tags := map[string]bool{}
	for _, group := range f.Comments {
		for _, c := range group.List {
			if c.Pos() >= f.Package || !constraint.IsGoBuild(c.Text) {
				continue
			}
			if err := p.collectTags(c.Text, tags); err != nil {
				return nil, err
			}
		}
	}
	return slices.Sorted(maps.Keys(tags)), nil
}

func (p *planner) collectTags(line string, tags map[string]bool) error {
	expr, err := constraint.Parse(line)
	if err != nil {
		return fmt.Errorf("parse build constraint: %w", err)
	}
	// Go's constraint parser visits both operands, including negated terms.
	expr.Eval(func(tag string) bool {
		if !p.platformTags[tag] && !releaseTag.MatchString(tag) {
			tags[tag] = true
		}
		return false
	})
	return nil
}

func (p *planner) includeTags(tags []string) error {
	for _, tag := range tags {
		if p.tags[tag] {
			continue
		}
		p.tagBytes += len(tag) + 1
		if p.tagBytes > maxTagBytes {
			return fmt.Errorf("build tags exceed %d bytes including separators", maxTagBytes)
		}
		p.tags[tag] = true
	}
	return nil
}

// Ask Go to match the real filename and header together, including _test,
// platform aliases and negation. Prefer the three required targets, then
// choose a supported target for each file they leave uncovered.
func (p *planner) add(path string, src []byte) error {
	tags, err := p.fileTags(path, src)
	if err != nil {
		return err
	}
	if err := p.includeTags(tags); err != nil {
		return err
	}

	for _, set := range tagChoices(tags) {
		pair, err := p.match(filepath.Base(path), src, set)
		if err != nil {
			return err
		}
		if pair == "" {
			continue
		}
		p.pairs[pair] = true
		if len(set) > 0 && len(set) < len(tags) {
			p.mixed[strings.Join(set, ",")] = true
		}
		return nil
	}
	return fmt.Errorf("no supported lint target for build constraints")
}

func (p *planner) match(name string, src []byte, tags []string) (string, error) {
	ctx := build.Default
	ctx.CgoEnabled = false
	ctx.BuildTags = tags
	ctx.OpenFile = func(string) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(src)), nil }
	for _, pair := range p.platforms {
		ctx.GOOS, ctx.GOARCH, _ = strings.Cut(pair, "/")
		match, err := ctx.MatchFile(".", name)
		if err != nil {
			return "", err
		}
		if match {
			return pair, nil
		}
	}
	return "", nil
}

// All tags and no tags cover ordinary alternatives. For a conjunction such
// as feature && !purego, also try subsets local to that file. Fail closed if
// neither extreme matches and the bounded search cannot find a witness.
func tagChoices(tags []string) [][]string {
	choices := [][]string{tags}
	if len(tags) > 0 {
		choices = append(choices, nil)
	}
	if len(tags) > 8 {
		return choices
	}
	for mask := 1; mask < (1<<len(tags))-1; mask++ {
		var subset []string
		for i, tag := range tags {
			if mask&(1<<i) != 0 {
				subset = append(subset, tag)
			}
		}
		choices = append(choices, subset)
	}
	return choices
}
