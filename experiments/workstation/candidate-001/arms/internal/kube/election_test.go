package kube

import (
	"context"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestElector(t *testing.T) {
	for _, lost := range []bool{false, true} {
		t.Run(fmt.Sprintf("lost=%v", lost), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { electorCase(t, lost) })
		})
	}
}
func electorCase(t *testing.T, lost bool) {
	t.Helper()
	client := fake.NewSimpleClientset()
	var fail atomic.Bool
	client.PrependReactor("update", "leases", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if fail.Load() {
			return true, nil, apierrors.NewInternalError(fmt.Errorf("renew blocked"))
		}
		return false, nil, nil
	})
	e, err := NewElector(client, 2, time.Second, 60*time.Millisecond, 10*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan StopReason, 1)
	go func() {
		reason, err := e.Run(ctx)
		if err != nil {
			t.Errorf("run: %v", err)
		}
		done <- reason
	}()
	synctest.Wait()
	if !e.Leading() {
		t.Fatal("did not acquire")
	}
	assertLeaseHolder(t, client)
	wantReason := RequestedStop
	if lost {
		fail.Store(true)
		wantReason = LeaseLost
		time.Sleep(100 * time.Millisecond)
	} else {
		cancel()
	}
	synctest.Wait()
	assertElectorStopped(t, e, ctx, done, wantReason)
	assertLeaseHolder(t, client)
}
func assertLeaseHolder(t *testing.T, client *fake.Clientset) {
	t.Helper()
	lease, err := client.CoordinationV1().Leases("kube-system").Get(t.Context(), "c001-arm-s2", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("c001-arm-s2_%d", os.Getpid())
	if lease.Spec.HolderIdentity == nil || *lease.Spec.HolderIdentity != want {
		t.Fatalf("identity=%+v", lease.Spec)
	}
}
func assertElectorStopped(t *testing.T, e *Elector, ctx context.Context, done <-chan StopReason, want StopReason) {
	t.Helper()
	select {
	case got := <-done:
		if got != want {
			t.Fatalf("reason=%s", got)
		}
	default:
		t.Fatal("run did not stop")
	}
	if e.Leading() {
		t.Fatal("Leading true after stop")
	}
	e.started(ctx)
	if e.Leading() {
		t.Fatal("late callback reopened gate")
	}
	if _, err := e.Run(ctx); err == nil {
		t.Fatal("reused elector")
	}
}
func TestElectorInvalid(t *testing.T) {
	client := fake.NewSimpleClientset()
	for _, durations := range [][3]time.Duration{{0, 0, 0}, {time.Second, time.Second, time.Millisecond}, {time.Second, time.Millisecond, time.Millisecond}, {time.Second, 20 * time.Millisecond, 0}} {
		if _, err := NewElector(client, 0, durations[0], durations[1], durations[2]); err == nil {
			t.Fatal("invalid durations")
		}
	}
	if _, err := NewElector(nil, 0, LeaseDuration, RenewDeadline, RetryPeriod); err == nil {
		t.Fatal("nil client")
	}
	if _, err := NewElector(client, -1, LeaseDuration, RenewDeadline, RetryPeriod); err == nil {
		t.Fatal("negative replica")
	}
}
func TestElectorCanceledBeforeRun(t *testing.T) {
	client := fake.NewSimpleClientset()
	e, err := NewElector(client, 0, LeaseDuration, RenewDeadline, RetryPeriod)
	if err != nil {
		t.Fatal(err)
	}
	if e.Leading() {
		t.Fatal("leading before run")
	}
	if _, err := e.Run(nil); err == nil {
		t.Fatal("nil ctx")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	reason, err := e.Run(ctx)
	if err != nil || reason != RequestedStop || e.Leading() {
		t.Fatalf("pre-cancel=%s %v", reason, err)
	}
}
