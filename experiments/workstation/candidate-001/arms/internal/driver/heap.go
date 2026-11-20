package driver

type indexedEntry interface{ setIndex(int) }

func swapIndexed[T indexedEntry](entries []T, i, j int) {
	entries[i], entries[j] = entries[j], entries[i]
	entries[i].setIndex(i)
	entries[j].setIndex(j)
}
func popIndexed[H ~[]T, T indexedEntry](h *H) T {
	entries := *h
	last := len(entries) - 1
	entry := entries[last]
	var zero T
	entries[last] = zero
	*h = entries[:last]
	entry.setIndex(-1)
	return entry
}
