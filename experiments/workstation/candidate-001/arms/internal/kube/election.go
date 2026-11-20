package kube

import (
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/leaderelection"
	"k8s.io/client-go/tools/leaderelection/resourcelock"
)

const (
	LeaseDuration = 15 * time.Second
	RenewDeadline = 10 * time.Second
	RetryPeriod   = 2 * time.Second
)

type StopReason string

const (
	RequestedStop StopReason = "requested-stop"
	LeaseLost     StopReason = "lease-lost"
)

// Elector is single-use. Leading is the R22 gate checked before every Bind.
// Run spawns no wrapper goroutine; client-go owns one started callback and
// bounded election workers (at most 4 simultaneously), all ending with ctx or
// renewal failure. A mutex prevents a delayed start callback reopening the gate.
type Elector struct {
	elector          *leaderelection.LeaderElector
	ran              atomic.Bool
	mu               sync.Mutex
	leading, stopped bool
}

// NewElector delegates duration validation to client-go's own rule.
func NewElector(client kubernetes.Interface, replica int, lease, renew, retry time.Duration) (*Elector, error) {
	if client == nil || replica < 0 {
		return nil, fmt.Errorf("kube elector: client and nonnegative replica required")
	}
	name := fmt.Sprintf("c001-arm-s%d", replica)
	e := &Elector{}
	lock := &resourcelock.LeaseLock{
		LeaseMeta:  metav1.ObjectMeta{Namespace: "kube-system", Name: name},
		Client:     client.CoordinationV1(),
		LockConfig: resourcelock.ResourceLockConfig{Identity: fmt.Sprintf("%s_%d", name, os.Getpid())},
	}
	config := leaderelection.LeaderElectionConfig{Lock: lock, Name: name,
		LeaseDuration: lease, RenewDeadline: renew, RetryPeriod: retry, ReleaseOnCancel: false,
		Callbacks: leaderelection.LeaderCallbacks{OnStartedLeading: e.started, OnStoppedLeading: e.stoppedLeading},
	}
	elector, err := leaderelection.NewLeaderElector(config)
	if err != nil {
		return nil, fmt.Errorf("kube elector config: %w", err)
	}
	e.elector = elector
	return e, nil
}

func (e *Elector) started(ctx context.Context) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.stopped && ctx.Err() == nil {
		e.leading = true
	}
}
func (e *Elector) stoppedLeading() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.stopped, e.leading = true, false
}
func (e *Elector) Leading() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.leading
}
func (e *Elector) Run(ctx context.Context) (StopReason, error) {
	if ctx == nil {
		return "", fmt.Errorf("kube elector run: context required")
	}
	if !e.ran.CompareAndSwap(false, true) {
		return "", fmt.Errorf("kube elector run: already used")
	}
	e.elector.Run(ctx)
	if ctx.Err() != nil {
		return RequestedStop, nil
	}
	return LeaseLost, nil
}
