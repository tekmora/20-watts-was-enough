package kube

import (
	"context"
	"fmt"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"
)

type listFunc func(context.Context, metav1.ListOptions) (runtime.Object, error)
type watchFunc func(context.Context, metav1.ListOptions) (watch.Interface, error)

func listWatch(client kubernetes.Interface, timeout time.Duration, list listFunc, stream watchFunc) cache.ListerWatcher {
	lw := &cache.ListWatch{
		ListWithContextFunc: func(ctx context.Context, options metav1.ListOptions) (runtime.Object, error) {
			callCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			obj, err := list(callCtx, options)
			if err != nil {
				return nil, fmt.Errorf("kube informer list: %w", err)
			}
			return obj, nil
		},
		WatchFuncWithContext: func(ctx context.Context, options metav1.ListOptions) (watch.Interface, error) {
			callCtx, cancel := context.WithTimeout(ctx, timeout)
			seconds := int64(timeout / time.Second)
			if timeout%time.Second != 0 {
				seconds++
			}
			options.TimeoutSeconds = &seconds
			w, err := stream(callCtx, options)
			if err != nil {
				cancel()
				return nil, fmt.Errorf("kube informer watch: %w", err)
			}
			return &cancelWatch{Interface: w, cancel: cancel}, nil
		},
	}
	return cache.ToListWatcherWithWatchListSemantics(lw, client)
}

type cancelWatch struct {
	watch.Interface
	cancel context.CancelFunc
}

func (w *cancelWatch) Stop() { w.cancel(); w.Interface.Stop() }
