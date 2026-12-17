package experiment

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/boundedfile"
)

// Both pinned trixie images carry shadow 1:4.17.4-2 (CVE-2026-150246).
// Keep the upgrade and its fail-closed version checks together until repinning.
func TestFixtureImagesRequireFixedShadowPackages(t *testing.T) {
	t.Parallel()
	for _, file := range []string{"Dockerfile.node-artifact", "fixture-019/Dockerfile"} {
		path := filepath.Join("..", "..", "..", "experiments", "workstation", file)
		body, err := boundedfile.Read(path, boundedfile.RepositoryFileLimit)
		if err != nil {
			t.Fatal(err)
		}
		if err := checkShadowPackages(string(body)); err != nil {
			t.Errorf("%s: %v", file, err)
		}
	}
}

func TestShadowPackagesRejectInactiveCommands(t *testing.T) {
	t.Parallel()
	const dockerfile = `FROM fixture
RUN set -eu; \
    apt-get install -y login.defs passwd; \
    dpkg --compare-versions "$(dpkg-query --show --showformat='${Version}' login.defs)" ge '1:4.17.5-0+deb13u1'; \
    dpkg --compare-versions "$(dpkg-query --show --showformat='${Version}' passwd)" ge '1:4.17.5-0+deb13u1'`
	if err := checkShadowPackages(dockerfile); err != nil {
		t.Fatalf("valid fixture: %v", err)
	}
	withComment := strings.Replace(dockerfile, "apt-get install", "# upgrade packages\n    apt-get install", 1)
	if err := checkShadowPackages(withComment); err != nil {
		t.Errorf("comment inside continuation: %v", err)
	}
	for _, word := range []string{`'a # b'`, `"a # b"`, "foo#bar", `foo\ #bar`, `"a \" # b"`} {
		withWord := strings.Replace(dockerfile, "apt-get install", ": "+word+"; apt-get install", 1)
		if err := checkShadowPackages(withWord); err != nil {
			t.Errorf("literal hash in %s: %v", word, err)
		}
	}
	for _, tc := range []struct{ name, old, replacement string }{
		{"comment at step start", "set -eu;", "set -eu;# ignored;"},
		{"inline comment before packages", "login.defs passwd", "libc-bin # login.defs passwd"},
		{"inline comment before floors", "passwd;", "passwd; # skipped;"},
		{"comment after tab", "passwd;", "passwd;\t# skipped;"},
		{"comment after semicolon", "passwd;", "passwd;# skipped;"},
		{"commented install", "apt-get install", "# apt-get install"},
		{"comment containing a semicolon", "apt-get install", "# ignored; apt-get install"},
		{"echoed install", "apt-get install", "echo apt-get install"},
		{"commented floor", "dpkg --compare-versions", "# dpkg --compare-versions"},
		{"floor inside comment", "dpkg --compare-versions", "# ignored; dpkg --compare-versions"},
		{"floor in another step", "dpkg --compare-versions", "true\nRUN dpkg --compare-versions"},
		{"ignored floor failure", "deb13u1';", "deb13u1' || true;"},
		{"missing package", "login.defs passwd", "login.defs"},
		{"partial package name", "login.defs passwd", "other-login.defs passwd"},
		{"separate installs", "login.defs passwd", "login.defs; apt-get install passwd"},
	} {
		if checkShadowPackages(strings.Replace(dockerfile, tc.old, tc.replacement, 1)) == nil {
			t.Errorf("accepted %s", tc.name)
		}
	}
}

func hardeningCommands(body string) []string {
	_, step, _ := strings.Cut(body, "\nRUN set -eu;")
	var lines []string
	for line := range strings.SplitSeq(step, "\n") {
		line = strings.TrimSpace(line)
		// The first line already had a RUN prefix, so any comment there is inline.
		if len(lines) > 0 && strings.HasPrefix(line, "#") {
			continue
		}
		part, continued := strings.CutSuffix(line, `\`)
		lines = append(lines, part)
		if !continued {
			break
		}
	}
	active := stripShellComment(strings.Join(lines, " "))
	commands := strings.Split(active, ";")
	for i, command := range commands {
		commands[i] = strings.TrimSpace(command)
	}
	return commands
}

// Scan the joined RUN step so a shell comment also hides subsequent continuations.
func stripShellComment(line string) string {
	var quote byte
	wordStart := true
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case c == '\\' && quote != '\'':
			i++ // Skip the escaped byte, keeping it in the current word.
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"':
			quote = c
		case c == '#' && wordStart:
			return line[:i]
		}
		wordStart = strings.IndexByte(" \t;", c) >= 0
	}
	return line
}

func checkShadowPackages(body string) error {
	commands := hardeningCommands(body)
	install := slices.IndexFunc(commands, func(command string) bool {
		args, ok := strings.CutPrefix(command, "apt-get install ")
		fields := strings.Fields(args)
		return ok && slices.Contains(fields, "login.defs") && slices.Contains(fields, "passwd")
	})
	if install < 0 {
		return fmt.Errorf("missing apt-get install for login.defs and passwd")
	}
	for _, pkg := range []string{"login.defs", "passwd"} {
		guard := `dpkg --compare-versions "$(dpkg-query --show --showformat='${Version}' ` + pkg + `)" ge '1:4.17.5-0+deb13u1'`
		if !slices.Contains(commands[install+1:], guard) {
			return fmt.Errorf("missing shadow security floor for %s", pkg)
		}
	}
	return nil
}

func TestLoadCatalogSortsAndClassifiesRuntimeNeeds(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeRepositoryFile(t, root, "experiments/workstation/Dockerfile.node-artifact")
	writeRepositoryFile(t, root, "experiments/workstation/fixture-019/Dockerfile")
	writeRepositoryFile(t, root, "package-lock.json")
	writeRepositoryFile(t, root, "python-environment.lock.json")
	writeManifest(t, manifestRoot, "fixture-019", `{"schema":1,"artifact":"fixture-019","readiness":"smoke-ready","distribution":{"state":"release-image","runtime_class":"node-python","image":"ghcr.io/cordanallm/20-watts-was-enough-fixture-019","platforms":["linux/amd64"],"build_context":"repository-root","dockerfile":"experiments/workstation/fixture-019/Dockerfile","authority":"NO_RESULT"},"environment":{"runtime":"Node and Python","lockfiles":["python-environment.lock.json"]}}`)
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"release-image","runtime_class":"transitional-node","image":"ghcr.io/cordanallm/20-watts-was-enough-fixture-007","platforms":["linux/amd64"],"build_context":"closed-go-package","dockerfile":"experiments/workstation/Dockerfile.node-artifact","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["package-lock.json"]}}`)

	catalog, err := LoadCatalog(root)
	if err != nil {
		t.Fatalf("LoadCatalog() error = %v", err)
	}
	if len(catalog) != 2 || catalog[0].Artifact != "fixture-007" || catalog[0].Distribution.RuntimeClass != "transitional-node" || catalog[1].Distribution.RuntimeClass != "node-python" {
		t.Fatalf("LoadCatalog() = %+v", catalog)
	}
	plan, err := LoadReleasePlan(root)
	if err != nil || len(plan) != 2 || plan[0].Distribution.State != "release-image" {
		t.Fatalf("LoadReleasePlan() = %+v, %v", plan, err)
	}
}

func TestLoadCatalogRejectsOversizedManifestAndInvalidLockfiles(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	oversized := make([]byte, maxManifestBytes+1)
	if err := os.WriteFile(filepath.Join(manifestRoot, "fixture-007.json"), oversized, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted an oversized manifest")
	}

	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["../package-lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a path-escaping lockfile")
	}
}

func TestLoadCatalogKeepsFixture012AsPortableSource(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-012", `{"schema":1,"artifact":"fixture-012","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["package-lock.json"]}}`)
	writeRepositoryFile(t, root, "package-lock.json")
	catalog, err := LoadCatalog(root)
	if err != nil {
		t.Fatalf("LoadCatalog() error = %v", err)
	}
	if catalog[0].Distribution.State != "source-only" {
		t.Fatalf("fixture-012 distribution = %+v", catalog[0].Distribution)
	}
}

func TestLoadCatalogRejectsUnknownDistributionAuthorityFields(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-012", `{"schema":1,"artifact":"fixture-012","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT","publish":true},"environment":{"runtime":"Node","lockfiles":["package-lock.json"]}}`)
	writeRepositoryFile(t, root, "package-lock.json")
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted an unknown distribution authority field")
	}
	writeManifest(t, manifestRoot, "fixture-012", `{"schema":1,"artifact":"fixture-012","readiness":"smoke-ready","distribution":{"state":"source-only","state":"release-image","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["package-lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a duplicate JSON authority field")
	}
}

func TestLoadCatalogRejectsMissingNonRegularAndSymlinkedLockfiles(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["missing-lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a missing lockfile")
	}

	directoryLock := filepath.Join(root, "directory-lock.json")
	if err := os.Mkdir(directoryLock, 0o700); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["directory-lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a non-regular lockfile")
	}

	target := filepath.Join(t.TempDir(), "outside-lock.json")
	if err := os.WriteFile(target, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "linked-lock.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["linked-lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a symlinked lockfile")
	}
}

func TestLoadCatalogRejectsLockfileBelowSymlinkedDirectory(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "lock.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "locks")); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-007","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":["locks/lock.json"]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a lockfile below a symlinked directory")
	}
}

func TestLoadCatalogRejectsFilenameMismatch(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	manifestRoot := filepath.Join(root, "experiments", "workstation", "manifests")
	if err := os.MkdirAll(manifestRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeManifest(t, manifestRoot, "fixture-007", `{"schema":1,"artifact":"fixture-019","readiness":"smoke-ready","distribution":{"state":"source-only","runtime_class":"node-source","authority":"NO_RESULT"},"environment":{"runtime":"Node","lockfiles":[]}}`)
	if _, err := LoadCatalog(root); err == nil {
		t.Fatal("LoadCatalog() accepted a filename/artifact mismatch")
	}
}

func writeRepositoryFile(t *testing.T, root, relative string) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(relative))
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("FROM scratch\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeManifest(t *testing.T, root, artifact, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, artifact+".json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}
