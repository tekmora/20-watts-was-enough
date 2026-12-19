//go:build !unix

package readguard

import "os"

// Windows and other non-Unix targets lack Unix O_NONBLOCK. The handle
// checks still apply, but cannot bound a blocking open on these targets.
func openSource(root *os.Root, path string) (*os.File, error) {
	return root.Open(path)
}
