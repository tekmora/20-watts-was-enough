package pdfrender

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

const linuxBindingPackage = "node_modules/@rolldown/binding-linux-x64-gnu"

func addPlatformDependency(t *testing.T, root, relative string, constraints map[string]any, installed bool) {
	t.Helper()
	entry := map[string]any{"version": "1.0.0", "resolved": "https://example.invalid/binding.tgz", "integrity": "sha512-test", "optional": true}
	for key, value := range constraints {
		entry[key] = value
	}
	addLockPackage(t, root, relative, entry, installed)
}

func addLockPackage(t *testing.T, root, relative string, entry map[string]any, installed bool) {
	t.Helper()
	for _, file := range []string{"package-lock.json", "node_modules/.package-lock.json"} {
		if file != "package-lock.json" && !installed {
			continue
		}
		body, err := boundedfile.Read(filepath.Join(root, file), boundedfile.RepositoryFileLimit)
		if err != nil {
			t.Fatal(err)
		}
		var lock dependencyLock
		if err := json.Unmarshal(body, &lock); err != nil {
			t.Fatal(err)
		}
		lock.Packages[relative], err = json.Marshal(entry)
		if err != nil {
			t.Fatal(err)
		}
		writeDependencyJSON(t, root, file, lock)
	}
	if installed {
		name := relative[strings.LastIndex(relative, "node_modules/")+len("node_modules/"):]
		writeDependencyJSON(t, root, relative+"/package.json", map[string]string{"name": name, "version": "1.0.0"})
	}
}

func TestInstalledDependenciesRequireRendererPlatform(t *testing.T) {
	t.Parallel()
	for _, testCase := range []struct {
		name        string
		constraints map[string]any
		installed   bool
		mismatch    string
		failure     string
	}{
		{"linux-complete", map[string]any{"os": []string{"linux"}, "cpu": []string{"x64"}, "libc": []string{"glibc"}}, true, "", ""},
		{"linux-missing", map[string]any{"os": []string{"linux"}, "cpu": []string{"x64"}, "libc": []string{"glibc"}}, false, "", "required installed package"},
		{"unconstrained-required-missing", map[string]any{"optional": false}, false, "", "required installed package"},
		{"darwin-required-absent", map[string]any{"os": []string{"darwin"}, "optional": false}, false, "", ""},
		{"darwin-absent", map[string]any{"os": []string{"darwin"}}, false, "", ""},
		{"musl-absent", map[string]any{"os": []string{"linux"}, "cpu": []string{"x64"}, "libc": []string{"musl"}}, false, "", ""},
		{"arm64-absent", map[string]any{"cpu": []string{"arm64"}}, false, "", ""},
		{"unconstrained-optional-missing", nil, false, "", "required installed package"},
		{"negated-linux-absent", map[string]any{"os": []string{"!linux"}}, false, "", ""},
		{"negated-darwin-missing", map[string]any{"os": []string{"!darwin"}}, false, "", "required installed package"},
		{"allow-linux-missing", map[string]any{"os": []string{"darwin", "linux"}}, false, "", "required installed package"},
		{"deny-overrides-allow", map[string]any{"os": []string{"linux", "!linux"}}, false, "", ""},
		{"any-missing", map[string]any{"os": []string{"any"}}, false, "", "required installed package"},
		{"empty-missing", map[string]any{"os": []string{}}, false, "", "required installed package"},
		{"hidden-binding-version", map[string]any{"os": []string{"linux"}}, true, "node_modules/.package-lock.json", "hidden lock identity differs"},
		{"actual-binding-version", map[string]any{"os": []string{"linux"}}, true, linuxBindingPackage + "/package.json", "want @rolldown/binding-linux-x64-gnu@1.0.0"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			addPlatformDependency(t, root, linuxBindingPackage, testCase.constraints, testCase.installed)
			if testCase.mismatch != "" {
				mutateDependencyFile(t, root, testCase.mismatch, "1.0.0", "0.9.0")
			}
			digest, err := inspectInstalledDependencies(context.Background(), root)
			if testCase.failure == "" {
				if err != nil || !rawSHA256Pattern.MatchString(digest) {
					t.Fatalf("inspection = %q, %v", digest, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), testCase.failure) || !strings.Contains(err.Error(), linuxBindingPackage) {
				t.Fatalf("inspection = %q, %v; want %s and package path", digest, err, testCase.failure)
			}
		})
	}
}

func TestRendererHoistedDependencies(t *testing.T) {
	t.Parallel()
	const runtimePath = "node_modules/@vendor/runtime"
	for _, tc := range []struct {
		name      string
		optional  bool
		sharedVia string
		want      []string
	}{
		{"excluded-only", true, "", nil},
		{"shared-dependency", true, "dependencies", []string{runtimePath}},
		{"shared-optional", true, "optionalDependencies", []string{runtimePath}},
		{"shared-peer", true, "peerDependencies", []string{runtimePath}},
		{"non-root-dev", true, "devDependencies", nil},
		{"non-optional", false, "", []string{runtimePath}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			deps := map[string]string{"@vendor/runtime": "1.0.0"}
			addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
				"cpu": []string{"wasm32"}, "dependencies": deps,
			}, false)
			addPlatformDependency(t, root, runtimePath, map[string]any{"optional": tc.optional}, false)
			if tc.sharedVia != "" {
				addPlatformDependency(t, root, linuxBindingPackage, map[string]any{tc.sharedVia: deps}, true)
			}
			checkMissingRendererPackages(t, root, tc.want)
		})
	}
}

func TestRendererHoistedRootDevDependency(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	deps := map[string]string{"core": "1"}
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "dependencies": deps,
	}, false)
	addPlatformDependency(t, root, "node_modules/core", nil, false)
	addLockPackage(t, root, "", map[string]any{}, false)
	checkMissingRendererPackages(t, root, nil)

	addLockPackage(t, root, "", map[string]any{"devDependencies": deps}, false)
	checkMissingRendererPackages(t, root, []string{"node_modules/core"})
}

func TestRendererRejectsMalformedRootDevDependencyName(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	addLockPackage(t, root, "", map[string]any{"devDependencies": map[string]string{"../core": "1"}}, false)
	_, err := inspectInstalledDependencies(context.Background(), root)
	if err == nil || !strings.Contains(err.Error(), `renderer metadata for "": invalid dependency name "../core"`) {
		t.Fatalf("inspection = %v, want invalid root devDependency name", err)
	}
}

func TestRendererHoistedPeerDependencies(t *testing.T) {
	t.Parallel()
	const runtimePath = "node_modules/runtime"
	for _, tc := range []struct {
		name     string
		optional bool
		want     []string
	}{
		{"optional-peer", true, nil},
		{"required-peer", false, []string{runtimePath}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			deps := map[string]string{"runtime": "*"}
			addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
				"cpu": []string{"wasm32"}, "dependencies": deps,
			}, false)
			addPlatformDependency(t, root, runtimePath, nil, false)
			addPlatformDependency(t, root, linuxBindingPackage, map[string]any{
				"os": []string{"linux"}, "cpu": []string{"x64"},
				"peerDependencies":     deps,
				"peerDependenciesMeta": map[string]any{"runtime": map[string]bool{"optional": tc.optional}},
			}, true)
			checkMissingRendererPackages(t, root, tc.want)
		})
	}
}

func TestRendererHoistedTransitiveDependencies(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "optionalDependencies": map[string]string{"runtime": "1"},
	}, false)
	addPlatformDependency(t, root, "node_modules/runtime", map[string]any{
		"peerDependencies": map[string]string{"core": "1"},
	}, false)
	addPlatformDependency(t, root, "node_modules/core", nil, false)
	// The installed consumer resolves its sibling, leaving the hoisted copy unused.
	addPlatformDependency(t, root, linuxBindingPackage, map[string]any{
		"dependencies": map[string]string{"core": "2"},
	}, true)
	addPlatformDependency(t, root, linuxBindingPackage+"/node_modules/consumer", map[string]any{
		"dependencies": map[string]string{"core": "2"},
	}, true)
	addPlatformDependency(t, root, linuxBindingPackage+"/node_modules/core", nil, true)
	checkMissingRendererPackages(t, root, nil)

	// A root reference still resolves to the hoisted copy.
	addPlatformDependency(t, root, "", map[string]any{"dependencies": map[string]string{"core": "1"}}, false)
	checkMissingRendererPackages(t, root, []string{"node_modules/core"})
}

func TestRendererInstalledOptionalRuntimeRequiresCore(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "optionalDependencies": map[string]string{"runtime": "1"},
	}, false)
	addPlatformDependency(t, root, "node_modules/runtime", map[string]any{
		"dependencies": map[string]string{"core": "1"},
	}, true)
	addPlatformDependency(t, root, "node_modules/core", nil, false)
	checkMissingRendererPackages(t, root, []string{"node_modules/core"})
}

func TestRendererHoistedNestedDependencies(t *testing.T) {
	t.Parallel()
	const runtimePath = "node_modules/runtime"
	const helperPath = runtimePath + "/node_modules/helper"
	for _, tc := range []struct {
		name   string
		shared bool
		deep   bool
		want   []string
	}{
		{name: "excluded-bundled-child"},
		{name: "shared-bundled-child", shared: true, want: []string{runtimePath, helperPath}},
		{name: "two-level-nesting", deep: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			deps := map[string]string{"runtime": "1"}
			addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
				"cpu": []string{"wasm32"}, "dependencies": deps,
			}, false)
			addPlatformDependency(t, root, runtimePath, map[string]any{
				"bundleDependencies": []string{"helper"},
			}, false)
			addLockPackage(t, root, helperPath, map[string]any{"version": "1.0.0", "inBundle": true}, false)
			if tc.shared {
				addPlatformDependency(t, root, linuxBindingPackage, map[string]any{"dependencies": deps}, true)
			}
			if tc.deep {
				addPlatformDependency(t, root, helperPath+"/node_modules/leaf", map[string]any{
					"optional": false, "dependencies": map[string]string{"core": "1"},
				}, false)
				addPlatformDependency(t, root, "node_modules/core", nil, false)
			}
			checkMissingRendererPackages(t, root, tc.want)
		})
	}
}

func TestRendererNearestLockedAncestor(t *testing.T) {
	t.Parallel()
	const runtimePath = "node_modules/runtime"
	const leafPath = runtimePath + "/node_modules/helper/node_modules/leaf"
	const corePath = "node_modules/core"
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "dependencies": map[string]string{"runtime": "1"},
	}, false)
	addPlatformDependency(t, root, runtimePath, nil, false)
	// With no lock entry for helper, leaf inherits runtime's exclusion directly.
	addPlatformDependency(t, root, leafPath, map[string]any{
		"optional": false, "dependencies": map[string]string{"core": "1"},
	}, false)
	addPlatformDependency(t, root, corePath, nil, false)
	checkMissingRendererPackages(t, root, nil)

	addPlatformDependency(t, root, runtimePath, nil, true)
	checkMissingRendererPackages(t, root, []string{corePath, leafPath})
}

func TestRendererRejectsMalformedDependencyMap(t *testing.T) {
	t.Parallel()
	for _, field := range []string{"dependencies", "peerDependenciesMeta"} {
		t.Run(field, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			addPlatformDependency(t, root, linuxBindingPackage, map[string]any{field: []string{"core"}}, true)
			_, err := inspectInstalledDependencies(context.Background(), root)
			var invalid *json.UnmarshalTypeError
			if !errors.As(err, &invalid) || invalid.Field != field || !strings.Contains(err.Error(), linuxBindingPackage) {
				t.Fatalf("inspection = %v, want %s decode error with package path", err, field)
			}
		})
	}
}

func TestRendererRejectsDependencyPathFromExcludedPackage(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	const core = "node_modules/runtime/node_modules/core"
	addPlatformDependency(t, root, "node_modules/runtime", nil, true)
	addPlatformDependency(t, root, core, map[string]any{"optional": true}, false)
	checkMissingRendererPackages(t, root, []string{core})

	const excluded = "node_modules/wasm"
	addPlatformDependency(t, root, excluded, map[string]any{
		"cpu":          []string{"wasm32"},
		"dependencies": map[string]string{"runtime/node_modules/core": "1"},
	}, false)
	_, err := inspectInstalledDependencies(context.Background(), root)
	if err == nil || !strings.Contains(err.Error(), excluded) || !strings.Contains(err.Error(), "invalid dependency name") {
		t.Fatalf("inspection = %v, want invalid dependency name from %s", err, excluded)
	}
}

func TestRendererRejectsMalformedDependencyNames(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ field, name string }{
		{"dependencies", "../x"},
		{"optionalDependencies", "@scope"},
		{"peerDependencies", "@scope/a/b"},
		{"dependencies", "node_modules/x"},
		{"dependencies", "a/b"},
		{"dependencies", "a\\b"},
		{"dependencies", ""},
		{"dependencies", "@/name"},
		{"dependencies", "@scope/"},
		{"dependencies", "@./name"},
		{"dependencies", "@scope/.."},
		{"dependencies", "node_modules"},
		{"dependencies", "@node_modules/name"},
		{"dependencies", "@scope/node_modules"},
		{"dependencies", ".hidden"},
		{"dependencies", "_private"},
		{"dependencies", "bad name"},
		{"dependencies", "@s/" + strings.Repeat("x", 212)},
	} {
		t.Run(tc.field+"/"+tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			entry := map[string]any{tc.field: map[string]string{tc.name: "1"}}
			if tc.field == "peerDependencies" {
				entry["peerDependenciesMeta"] = map[string]any{tc.name: map[string]bool{"optional": true}}
			}
			addPlatformDependency(t, root, linuxBindingPackage, entry, true)
			_, err := inspectInstalledDependencies(context.Background(), root)
			if err == nil || !strings.Contains(err.Error(), linuxBindingPackage) || !strings.Contains(err.Error(), "invalid dependency name") {
				t.Fatalf("inspection = %v, want invalid %s name %q with package path", err, tc.field, tc.name)
			}
		})
	}
}

func TestRendererAcceptsDependencyNames(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	deps := map[string]string{"name": "1", "@scope/name": "1", "@s/" + strings.Repeat("x", 211): "1"}
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "dependencies": deps,
	}, false)
	for name := range deps {
		addPlatformDependency(t, root, "node_modules/"+name, nil, false)
	}
	checkMissingRendererPackages(t, root, nil)
}

func TestRendererOptionalDependencyCycleFailsClosed(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	writeInstalledDependencyFixture(t, root)
	addPlatformDependency(t, root, "node_modules/wasm", map[string]any{
		"cpu": []string{"wasm32"}, "dependencies": map[string]string{"a": "1"},
	}, false)
	addPlatformDependency(t, root, "node_modules/a", map[string]any{"dependencies": map[string]string{"b": "1"}}, false)
	addPlatformDependency(t, root, "node_modules/b", map[string]any{"dependencies": map[string]string{"a": "1"}}, false)
	checkMissingRendererPackages(t, root, []string{"node_modules/a", "node_modules/b"})
}

func checkMissingRendererPackages(t *testing.T, root string, want []string) {
	t.Helper()
	digest, err := inspectInstalledDependencies(context.Background(), root)
	if len(want) == 0 {
		if err != nil || !rawSHA256Pattern.MatchString(digest) {
			t.Fatalf("inspection = %q, %v", digest, err)
		}
		return
	}
	var missing *missingRendererDependencies
	if !errors.As(err, &missing) || missing.count != len(want) || !slices.Equal(missing.paths, want) {
		t.Fatalf("inspection = %v, want missing %v", err, want)
	}
}

func TestRendererPlatformRefusalBeforeDocker(t *testing.T) {
	t.Parallel()
	for _, verification := range []bool{false, true} {
		t.Run(fmt.Sprint(verification), func(t *testing.T) {
			t.Parallel()
			configuration := renderConfiguration(t)
			root := configuration.RepositoryRoot
			addPlatformDependency(t, root, linuxBindingPackage, map[string]any{"os": []string{"linux"}, "cpu": []string{"x64"}, "libc": []string{"glibc"}}, false)
			addPlatformDependency(t, root, "node_modules/@rolldown/binding-win32-x64-msvc", map[string]any{"os": []string{"win32"}, "cpu": []string{"x64"}}, true)
			npmLock, err := boundedfile.Read(filepath.Join(projectRoot(t), "scripts/npm-runtime-lock.json"), boundedfile.RepositoryFileLimit)
			if err != nil {
				t.Fatal(err)
			}
			writeDependencyBytes(t, root, "scripts/npm-runtime-lock.json", npmLock)
			var npm struct {
				Version string `json:"version"`
			}
			if err := json.Unmarshal(npmLock, &npm); err != nil {
				t.Fatal(err)
			}
			executor := &recordingExecutor{imageID: testImageID}
			if verification {
				_, err = verifyReproducibilityWithDependencies(context.Background(), configuration, "main", "", "build/evidence/proof.json", noOpPreparer{}, executor)
			} else {
				_, err = renderWithDependencies(context.Background(), configuration, "main", "", noOpPreparer{}, executor)
			}
			if len(executor.requests) != 0 {
				t.Errorf("platform-incompatible tree started %d Docker/Buildx commands", len(executor.requests))
			}
			for _, want := range []string{linuxBindingPackage, "host tree was installed for another platform", configuration.Lock.Node.Image, "npm " + npm.Version, "--platform linux/amd64", "node scripts/install-locked-npm.mjs && npm ci --no-audit"} {
				if err == nil || !strings.Contains(err.Error(), want) {
					t.Errorf("refusal = %v; want %q", err, want)
				}
			}
		})
	}
}

func TestRendererPlatformMissingPathsBoundedAndSorted(t *testing.T) {
	t.Parallel()
	for _, count := range []int{1, 5, 6} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			writeInstalledDependencyFixture(t, root)
			for index := count - 1; index >= 0; index-- {
				addPlatformDependency(t, root, fmt.Sprintf("node_modules/binding-%d", index), map[string]any{"os": []string{"linux"}}, false)
			}
			_, err := inspectInstalledDependencies(context.Background(), root)
			if err == nil {
				t.Fatal("missing bindings accepted")
			}
			message := err.Error()
			previous := -1
			for index := 0; index < min(count, 5); index++ {
				position := strings.Index(message, fmt.Sprintf("node_modules/binding-%d", index))
				if position <= previous {
					t.Fatalf("missing or unsorted paths: %s", message)
				}
				previous = position
			}
			if count > 5 && (!strings.Contains(message, "6 total") || strings.Contains(message, "node_modules/binding-5")) {
				t.Fatalf("missing-path diagnostic unbounded or count absent: %s", message)
			}
		})
	}
}
