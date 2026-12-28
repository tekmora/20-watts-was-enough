package clrsfixture

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func trackedGeneratorBuilder(t *testing.T) GeneratorBuilder {
	t.Helper()
	var contract GeneratorImageContract
	if err := json.Unmarshal(trackedGeneratorFile(t, "image-contract.json"), &contract); err != nil {
		t.Fatalf("decode tracked generator contract: %v", err)
	}
	return contract.Builder
}

func TestGeneratorBuilderRejectsCopyThatLagsTheRendererLock(t *testing.T) {
	t.Parallel()
	root := trackedRepositoryRoot(t)
	valid := trackedGeneratorBuilder(t)
	if err := checkGeneratorBuilderAuthority(root, valid); err != nil {
		t.Fatalf("tracked builder refused: %v", err)
	}
	image := "moby/buildkit:v" + valid.BuildKitVersion + "@sha256:" + strings.Repeat("a", 64)
	const mismatch = "does not match the shared BuildKit authority"
	tests := map[string]struct {
		change func(*GeneratorBuilder)
		want   string
	}{
		"buildx version":        {func(b *GeneratorBuilder) { b.BuildxVersion = "0.1.0" }, mismatch},
		"buildx revision":       {func(b *GeneratorBuilder) { b.BuildxRevision = strings.Repeat("b", 40) }, mismatch},
		"buildkit version":      {func(b *GeneratorBuilder) { b.BuildKitVersion = "0.1.0" }, mismatch},
		"buildkit image":        {func(b *GeneratorBuilder) { b.BuildKitImage = image }, mismatch},
		"rewrite timestamp":     {func(b *GeneratorBuilder) { b.RewriteTimestamp = false }, mismatch},
		"compatibility version": {func(b *GeneratorBuilder) { b.CompatibilityVersion++ }, mismatch},
		"subset digest": {
			func(b *GeneratorBuilder) { b.AuthoritySubsetSHA256 = strings.Repeat("c", 64) },
			"authority subset digest is stale",
		},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			lagging := valid
			test.change(&lagging)
			err := checkGeneratorBuilderAuthority(root, lagging)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("checkGeneratorBuilderAuthority() error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestGeneratorEntryPointsRejectContractThatLagsTheRendererLock(t *testing.T) {
	t.Parallel()
	root := copyGeneratorFoundation(t)
	path := filepath.Join(root, filepath.FromSlash(trackedImageContractPath))
	current := `"buildx_version": "` + trackedGeneratorBuilder(t).BuildxVersion + `"`
	body := string(trackedGeneratorFile(t, "image-contract.json"))
	if strings.Count(body, current) != 1 {
		t.Fatalf("tracked contract does not name %s once", current)
	}
	lagging := strings.Replace(body, current, `"buildx_version": "0.1.0"`, 1)
	if err := os.WriteFile(path, []byte(lagging), 0o644); err != nil {
		t.Fatal(err)
	}
	_, foundationErr := CheckGeneratorImageFoundation(root)
	_, renderErr := RenderGeneratorWheelhouseManifest(root, t.TempDir())
	for name, err := range map[string]error{"foundation": foundationErr, "wheelhouse": renderErr} {
		if err == nil || !strings.Contains(err.Error(), "does not match the shared BuildKit authority") {
			t.Errorf("%s check error = %v, want the lagging Buildx version refused", name, err)
		}
	}
}

func TestValidateGeneratorBuilderRejectsMalformedValues(t *testing.T) {
	t.Parallel()
	valid := trackedGeneratorBuilder(t)
	if err := validateGeneratorBuilder(valid); err != nil {
		t.Fatalf("tracked builder refused: %v", err)
	}
	tests := map[string]func(*GeneratorBuilder){
		"authority path":        func(b *GeneratorBuilder) { b.AuthorityPath = "tooling/other.json" },
		"source date":           func(b *GeneratorBuilder) { b.SourceDateEpoch++ },
		"buildx version":        func(b *GeneratorBuilder) { b.BuildxVersion = "" },
		"buildx revision":       func(b *GeneratorBuilder) { b.BuildxRevision = b.BuildxRevision[1:] },
		"buildkit version":      func(b *GeneratorBuilder) { b.BuildKitVersion = "" },
		"foreign registry":      func(b *GeneratorBuilder) { b.BuildKitImage = "registry.example/" + b.BuildKitImage },
		"mutable image":         func(b *GeneratorBuilder) { b.BuildKitImage = "moby/buildkit:v" + b.BuildKitVersion },
		"short image digest":    func(b *GeneratorBuilder) { b.BuildKitImage = b.BuildKitImage[:len(b.BuildKitImage)-1] },
		"image tag":             func(b *GeneratorBuilder) { b.BuildKitVersion += "1" },
		"rewrite timestamp":     func(b *GeneratorBuilder) { b.RewriteTimestamp = false },
		"compatibility version": func(b *GeneratorBuilder) { b.CompatibilityVersion = 0 },
		"subset digest":         func(b *GeneratorBuilder) { b.AuthoritySubsetSHA256 = "" },
		"image without a version": func(b *GeneratorBuilder) {
			b.BuildKitImage = strings.Replace(b.BuildKitImage, b.BuildKitVersion, "", 1)
			b.BuildKitVersion = ""
		},
		"digest without an image": func(b *GeneratorBuilder) {
			b.BuildKitImage = b.BuildKitImage[len(b.BuildKitImage)-64:]
		},
		"negative compatibility": func(b *GeneratorBuilder) { b.CompatibilityVersion = -1 },
		"upper-case image digest": func(b *GeneratorBuilder) {
			b.BuildKitImage = b.BuildKitImage[:len(b.BuildKitImage)-64] + strings.Repeat("A", 64)
		},
		"upper-case buildx revision": func(b *GeneratorBuilder) { b.BuildxRevision = strings.Repeat("A", 40) },
		"upper-case subset digest":   func(b *GeneratorBuilder) { b.AuthoritySubsetSHA256 = strings.Repeat("A", 64) },
	}
	for name, change := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			malformed := valid
			change(&malformed)
			if err := validateGeneratorBuilder(malformed); err == nil {
				t.Fatal("validateGeneratorBuilder() accepted the malformed value")
			}
		})
	}
}
