package docscheck

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/tooling/internal/strictjson"
)

// scripts/dated-exceptions.json holds the engine-file end day in a row the
// fleet deadline scan reads; engineFileExpiry repeats it for this package and
// must not drift from it (decision 0136).
var datedExceptionsPath = filepath.Join("..", "..", "..", "scripts", "dated-exceptions.json")

// engineFileExpiryMismatch reports how body disagrees with expiry, or nil.
func engineFileExpiryMismatch(body []byte, expiry string) error {
	if err := strictjson.Validate(body, 8); err != nil {
		return fmt.Errorf("dated exceptions: %w", err)
	}
	var document struct {
		EngineFiles *struct {
			Expires string `json:"expires"`
		} `json:"engineFiles"`
	}
	if err := json.NewDecoder(bytes.NewReader(body)).Decode(&document); err != nil {
		return fmt.Errorf("dated exceptions: %w", err)
	}
	if document.EngineFiles == nil || document.EngineFiles.Expires == "" {
		return errors.New("dated exceptions: no engineFiles expires")
	}
	if document.EngineFiles.Expires != expiry {
		return fmt.Errorf("dated exceptions: engineFiles expires %s, docscheck engineFileExpiry %s", document.EngineFiles.Expires, expiry)
	}
	return nil
}

func TestEngineFileExpiryMatchesDatedExceptions(t *testing.T) {
	body, err := os.ReadFile(datedExceptionsPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := engineFileExpiryMismatch(body, engineFileExpiry); err != nil {
		t.Fatal(err)
	}
	if engineFileExpiry != testLastDay {
		t.Fatalf("engineFileExpiry = %s, want %s", engineFileExpiry, testLastDay)
	}
}

func TestEngineFileExpiryMismatchRefusesDrift(t *testing.T) {
	for _, test := range []struct {
		name string
		body string
		want string
	}{
		{"one day later", `{"engineFiles":{"expires":"2027-01-10"},"hookJobSkips":[]}`, "engineFiles expires 2027-01-10, docscheck engineFileExpiry 2027-01-09"},
		{"one day earlier", `{"engineFiles":{"expires":"2027-01-08"},"hookJobSkips":[]}`, "engineFiles expires 2027-01-08"},
		{"no engine-file entry", `{"hookJobSkips":[]}`, "no engineFiles expires"},
		{"an empty day", `{"engineFiles":{"expires":""},"hookJobSkips":[]}`, "no engineFiles expires"},
		{"a repeated name", `{"engineFiles":{"expires":"2027-01-09","expires":"2027-01-09"},"hookJobSkips":[]}`, `repeats name "expires"`},
		{"trailing data", `{"engineFiles":{"expires":"2027-01-09"},"hookJobSkips":[]} {}`, "trailing data"},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := engineFileExpiryMismatch([]byte(test.body), engineFileExpiry)
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("error = %v, want it to contain %q", err, test.want)
			}
		})
	}
	if err := engineFileExpiryMismatch([]byte(`{"engineFiles":{"expires":"2027-01-09"},"hookJobSkips":[]}`), "2027-01-09"); err != nil {
		t.Fatalf("matching day refused: %v", err)
	}
}
