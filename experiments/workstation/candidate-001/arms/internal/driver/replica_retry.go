package driver

import (
	"container/heap"
	"time"
)

type retryEntry struct {
	uid   string
	at    time.Time
	index int
}
type retryHeap []*retryEntry

// Len returns the bounded retry count.
func (h retryHeap) Len() int { return len(h) }

// Less orders retries by time, then UID.
func (h retryHeap) Less(i, j int) bool {
	if h[i].at.Equal(h[j].at) {
		return h[i].uid < h[j].uid
	}
	return h[i].at.Before(h[j].at)
}

// Swap keeps indexed retry positions current.
func (h retryHeap) Swap(i, j int) { swapIndexed(h, i, j) }

// Push adds an indexed entry.
func (h *retryHeap) Push(x any) { e := x.(*retryEntry); e.index = len(*h); *h = append(*h, e) }

// Pop removes the last entry and clears its reference.
func (h *retryHeap) Pop() any { return popIndexed(h) }

type retryBook struct {
	heap  retryHeap
	byUID map[string]*retryEntry
}

func newRetryBook() retryBook { return retryBook{byUID: make(map[string]*retryEntry)} }
func (b *retryBook) remove(uid string) {
	if e := b.byUID[uid]; e != nil {
		heap.Remove(&b.heap, e.index)
		delete(b.byUID, uid)
	}
}
func (b *retryBook) set(uid string, at time.Time) {
	if e := b.byUID[uid]; e != nil {
		e.at = at
		heap.Fix(&b.heap, e.index)
		return
	}
	e := &retryEntry{uid: uid, at: at}
	heap.Push(&b.heap, e)
	b.byUID[uid] = e
}
func (b *retryBook) wake() time.Time {
	if len(b.heap) == 0 {
		return time.Time{}
	}
	return b.heap[0].at
}

func (e *retryEntry) setIndex(index int) { e.index = index }
