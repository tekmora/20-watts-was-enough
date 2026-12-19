package kube

import (
	"context"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"
)

type EventKind string

const (
	Pending EventKind = "pending"
	Bound   EventKind = "bound"
	Deleted EventKind = "deleted"
)

type PodEvent struct {
	Kind EventKind
	Ref  bind.PodRef
	Node int
	Req  res.Resources
}
type NodeEvent struct {
	Deleted bool
	Node    agent.Node
}
type TranslationSnapshot struct{ IgnoredNodes, RefusedNodes, UnsupportedPods, SkippedLeases uint64 }
type translationCounts struct{ ignoredNodes, refusedNodes, unsupportedPods, skippedLeases atomic.Uint64 }

// Informer delivers callbacks synchronously: at most one callback in flight,
// no adapter event queue or per-event goroutines. Callbacks must honor ctx.
// Resync is zero. One Run owns one controller/reflector set (at most 12
// client-go workers including list/watch decoding), bounded by caller ctx and
// the LIST deadline or reflector WATCH duration plus LIST slack.
// No worker is added per observed object.
// The Kubernetes store/FIFO retains the API snapshot, not a scheduling queue.
type Informer struct {
	store      cache.Store
	controller cache.Controller
	handler    *eventHandler
	counts     translationCounts
	ran        atomic.Bool
}

func (i *Informer) Run(ctx context.Context) error {
	if ctx == nil {
		return fmt.Errorf("kube informer: context required")
	}
	if !i.ran.CompareAndSwap(false, true) {
		return fmt.Errorf("kube informer: already used")
	}
	i.handler.ctx = ctx
	i.controller.RunWithContext(ctx)
	return nil
}
func (i *Informer) HasSynced() bool { return i.controller.HasSynced() }
func (i *Informer) Counters() TranslationSnapshot {
	return TranslationSnapshot{i.counts.ignoredNodes.Load(), i.counts.refusedNodes.Load(),
		i.counts.unsupportedPods.Load(), i.counts.skippedLeases.Load()}
}

// NewPodInformer watches all namespaces. agentIndex == -1 selects replica
// intake/deletion and bound pods on every declared cell node; 0..3 delivers
// intake/deletion and bound pods owned by that agent, using the core's
// node-index modulo AgentsPerCell ownership rule.
func NewPodInformer(client kubernetes.Interface, n, agentIndex int, listDeadline time.Duration, emit func(context.Context, PodEvent)) (*Informer, error) {
	if client == nil || n <= 0 || agentIndex < -1 || agentIndex >= agent.AgentsPerCell || listDeadline <= 0 || emit == nil {
		return nil, fmt.Errorf("kube pod informer: invalid client, cell, agent, timeout or callback")
	}
	i := &Informer{}
	handle := func(ctx context.Context, obj any, deleted bool) { i.podEvent(ctx, obj, deleted, n, agentIndex, emit) }
	i.configure(&corev1.Pod{}, listWatch(client, listDeadline,
		func(ctx context.Context, o metav1.ListOptions) (runtime.Object, error) {
			return client.CoreV1().Pods("").List(ctx, o)
		},
		func(ctx context.Context, o metav1.ListOptions) (watch.Interface, error) {
			return client.CoreV1().Pods("").Watch(ctx, o)
		}), handle)
	return i, nil
}

func (i *Informer) podEvent(ctx context.Context, obj any, deleted bool, n, index int, emit func(context.Context, PodEvent)) {
	pod, ok := unwrapped(obj).(*corev1.Pod)
	if !ok || pod == nil {
		i.counts.unsupportedPods.Add(1)
		return
	}
	ref := bind.PodRef{UID: string(pod.UID), Namespace: pod.Namespace, Name: pod.Name}
	if deleted {
		if ref.UID != "" {
			emit(ctx, PodEvent{Kind: Deleted, Ref: ref})
		}
		return
	}
	pending := IsPending(pod)
	node, owned := ownedPodNode(pod.Spec.NodeName, n, index)
	if !pending && !owned {
		return
	}
	ref, req, err := PodFromObject(pod)
	if err != nil {
		i.counts.unsupportedPods.Add(1)
		return
	}
	kind := Bound
	if pending {
		kind = Pending
	}
	emit(ctx, PodEvent{Kind: kind, Ref: ref, Node: node, Req: req})
}

func NewNodeInformer(client kubernetes.Interface, n int, listDeadline time.Duration, emit func(context.Context, NodeEvent)) (*Informer, error) {
	if client == nil || n <= 0 || listDeadline <= 0 || emit == nil {
		return nil, fmt.Errorf("kube node informer: invalid client, cell, timeout or callback")
	}
	i := &Informer{}
	handle := func(ctx context.Context, obj any, deleted bool) {
		node, ok := unwrapped(obj).(*corev1.Node)
		if !ok || node == nil {
			i.counts.refusedNodes.Add(1)
			return
		}
		index, err := decimalIndex(node.Name, "c001-node-", true)
		if err != nil || index >= n {
			i.counts.ignoredNodes.Add(1)
			return
		}
		translated, err := NodeFromObject(node, n)
		if err != nil {
			i.counts.refusedNodes.Add(1)
			return
		}
		emit(ctx, NodeEvent{Deleted: deleted, Node: translated})
	}
	i.configure(&corev1.Node{}, listWatch(client, listDeadline,
		func(ctx context.Context, o metav1.ListOptions) (runtime.Object, error) {
			return client.CoreV1().Nodes().List(ctx, o)
		},
		func(ctx context.Context, o metav1.ListOptions) (watch.Interface, error) {
			return client.CoreV1().Nodes().Watch(ctx, o)
		}), handle)
	return i, nil
}

// NewLeaseInformer emits a full translated snapshot after each cache change.
// Only canonical replica indices in [0, replicas) are included.
// SkippedLeases counts invalid events once, rather than recounting the cache.
func NewLeaseInformer(client kubernetes.Interface, replicas int, listDeadline time.Duration, emit func(context.Context, []owner.Lease)) (*Informer, error) {
	if client == nil || replicas < 1 || listDeadline <= 0 || emit == nil {
		return nil, fmt.Errorf("kube lease informer: invalid client, replicas, deadline or callback")
	}
	i := &Informer{}
	handle := func(ctx context.Context, obj any, deleted bool) {
		lease, ok := unwrapped(obj).(*coordinationv1.Lease)
		if !ok {
			i.counts.skippedLeases.Add(1)
		} else if _, err := leaseObject(lease, replicas); err != nil {
			i.counts.skippedLeases.Add(1)
		}
		objects := i.store.List()
		leases := make([]*coordinationv1.Lease, 0, len(objects))
		// Finite store snapshot bounds this scan; unrelated names are filtered below.
		for _, object := range objects {
			if l, ok := object.(*coordinationv1.Lease); ok {
				leases = append(leases, l)
			}
		}
		emit(ctx, LeasesFromObjects(leases, replicas))
	}
	i.configure(&coordinationv1.Lease{}, listWatch(client, listDeadline,
		func(ctx context.Context, o metav1.ListOptions) (runtime.Object, error) {
			return client.CoordinationV1().Leases("kube-system").List(ctx, o)
		},
		func(ctx context.Context, o metav1.ListOptions) (watch.Interface, error) {
			return client.CoordinationV1().Leases("kube-system").Watch(ctx, o)
		}), handle)
	return i, nil
}

func unwrapped(obj any) any {
	if tombstone, ok := obj.(cache.DeletedFinalStateUnknown); ok {
		return tombstone.Obj
	}
	return obj
}

// Handler context is provided at Run time by a contextual event handler.
func (i *Informer) configure(obj runtime.Object, lw cache.ListerWatcher, handle func(context.Context, any, bool)) {
	i.handler = &eventHandler{handle: handle}
	i.store, i.controller = cache.NewInformerWithOptions(cache.InformerOptions{
		ListerWatcher: lw, ObjectType: obj, ResyncPeriod: 0,
		Handler: i.handler,
	})
}

type eventHandler struct {
	ctx    context.Context
	handle func(context.Context, any, bool)
}

func (h *eventHandler) OnAdd(obj any, initial bool) { h.handle(h.ctx, obj, false) }

// A relist can replace namespace/name with a new UID without a delete event.
func (h *eventHandler) OnUpdate(old, obj any) {
	oldMeta, oldOK := unwrapped(old).(metav1.Object)
	newMeta, newOK := unwrapped(obj).(metav1.Object)
	if oldOK && newOK && oldMeta.GetUID() != newMeta.GetUID() {
		h.handle(h.ctx, old, true)
	}
	h.handle(h.ctx, obj, false)
}
func (h *eventHandler) OnDelete(obj any) { h.handle(h.ctx, obj, true) }

func ownedPodNode(name string, n, index int) (int, bool) {
	node, err := decimalIndex(name, "c001-node-", true)
	return node, err == nil && node < n && (index == -1 || node%agent.AgentsPerCell == index)
}
