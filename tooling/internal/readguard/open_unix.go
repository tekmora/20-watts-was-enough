//go:build unix

package readguard

import (
	"os"
	"syscall"
)

// A FIFO can replace a regular file or directory between lookup and open.
// O_NONBLOCK lets the caller inspect the descriptor without waiting for a writer.
func openSource(root *os.Root, path string) (*os.File, error) {
	return root.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
