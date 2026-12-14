// Package boundedfile reads a file under an explicit byte limit, so no tooling
// code loads a repository file of unbounded size into memory.
package boundedfile

import (
	"fmt"
	"io"
	"math"
	"os"
)

// RepositoryFileLimit is the byte limit for reading a tracked repository file
// or a small generated one in code that names no tighter limit of its own.
const RepositoryFileLimit int64 = 4 << 20

// Read returns the content of filename. It refuses a file of more than maximum
// bytes without holding more than maximum+1 bytes. A maximum of zero or less,
// or of math.MaxInt64 (no limit in practice, and maximum+1 would overflow), is
// refused by name.
func Read(filename string, maximum int64) (body []byte, returnedErr error) {
	if maximum <= 0 {
		return nil, fmt.Errorf("read %s: limit must be positive, got %d", filename, maximum)
	}
	if maximum == math.MaxInt64 {
		return nil, fmt.Errorf("read %s: limit must be below math.MaxInt64", filename)
	}
	file, err := os.Open(filename) //#nosec G304 -- callers pass repository paths they validated; the read is bounded by maximum
	if err != nil {
		return nil, err
	}
	defer func() {
		if closeErr := file.Close(); returnedErr == nil && closeErr != nil {
			returnedErr = closeErr
		}
	}()
	body, err = io.ReadAll(io.LimitReader(file, maximum+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > maximum {
		return nil, fmt.Errorf("read %s: file exceeds %d bytes", filename, maximum)
	}
	return body, nil
}
