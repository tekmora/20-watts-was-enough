package kube

import (
	"context"
	"reflect"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/cache"
)

func TestListWatchDeadlines(t *testing.T) {
	seconds := int64(300)
	options := metav1.ListOptions{TimeoutSeconds: &seconds, ResourceVersion: "42", AllowWatchBookmarks: true}
	lw := listWatch(fake.NewSimpleClientset(), time.Minute,
		func(ctx context.Context, got metav1.ListOptions) (runtime.Object, error) {
			assertListWatchCall(t, ctx, got, options, time.Minute)
			return &corev1.PodList{}, nil
		},
		func(ctx context.Context, got metav1.ListOptions) (watch.Interface, error) {
			assertListWatchCall(t, ctx, got, options, 6*time.Minute)
			return watch.NewEmptyWatch(), nil
		})
	contextual := cache.ToListerWatcherWithContext(lw)
	if _, err := contextual.ListWithContext(t.Context(), options); err != nil {
		t.Fatal(err)
	}
	w, err := contextual.WatchWithContext(t.Context(), options)
	if err != nil {
		t.Fatal(err)
	}
	w.Stop()
}

func assertListWatchCall(t *testing.T, ctx context.Context, got, want metav1.ListOptions, duration time.Duration) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options=%+v want=%+v", got, want)
	}
	deadline, ok := ctx.Deadline()
	remaining := time.Until(deadline)
	if !ok || remaining < duration-time.Second || remaining > duration+time.Second {
		t.Fatalf("deadline remaining=%s present=%v want=%s", remaining, ok, duration)
	}
}

func TestListWatchRejectTimeout(t *testing.T) {
	zero, negative := int64(0), int64(-1)
	for _, tc := range []struct {
		name    string
		seconds *int64
	}{{"nil", nil}, {"zero", &zero}, {"negative", &negative}} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			lw := listWatch(fake.NewSimpleClientset(), time.Minute, nil,
				func(context.Context, metav1.ListOptions) (watch.Interface, error) {
					called = true
					return watch.NewEmptyWatch(), nil
				})
			w, err := cache.ToListerWatcherWithContext(lw).WatchWithContext(t.Context(), metav1.ListOptions{TimeoutSeconds: tc.seconds})
			if w != nil {
				w.Stop()
			}
			if err == nil || called {
				t.Fatalf("err=%v stream called=%v", err, called)
			}
		})
	}
}
