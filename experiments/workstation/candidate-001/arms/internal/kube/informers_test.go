package kube

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/cache"
)

func TestPodInformerEvents(t *testing.T) {
	client := fake.NewSimpleClientset()
	var events []PodEvent
	i, err := NewPodInformer(client, 4, 0, time.Second, func(ctx context.Context, e PodEvent) { events = append(events, e) })
	if err != nil {
		t.Fatal(err)
	}
	i.handler.ctx = t.Context()
	i.handler.OnAdd(podObject(), true)
	bound := podObject()
	bound.Spec.NodeName = "c001-node-0"
	i.handler.OnUpdate(podObject(), bound)
	foreign := bound.DeepCopy()
	foreign.Spec.NodeName = "c001-node-1"
	i.handler.OnAdd(foreign, false)
	invalid := podObject()
	invalid.Spec.InitContainers = invalid.Spec.Containers
	i.handler.OnAdd(invalid, false)
	i.handler.OnDelete(cache.DeletedFinalStateUnknown{Key: "ns/p", Obj: bound})
	if len(events) != 3 || events[0].Kind != Pending || events[1].Kind != Bound || events[1].Node != 0 || events[2].Kind != Deleted {
		t.Fatalf("events=%+v", events)
	}
	if events[1].Req.Slots != 1 || i.Counters().UnsupportedPods != 1 {
		t.Fatalf("counts=%+v", i.Counters())
	}
}
func TestNodeInformerEvents(t *testing.T) {
	var events []NodeEvent
	i, err := NewNodeInformer(fake.NewSimpleClientset(), 2, time.Second, func(ctx context.Context, e NodeEvent) { events = append(events, e) })
	if err != nil {
		t.Fatal(err)
	}
	i.handler.ctx = t.Context()
	i.handler.OnAdd(nodeObject(), true)
	ignored := nodeObject()
	ignored.Name = "c001-node-01"
	i.handler.OnAdd(ignored, false)
	refused := nodeObject()
	refused.Status.Allocatable[corev1.ResourcePods] = resourceList("1", "1Mi", "0")[corev1.ResourcePods]
	i.handler.OnAdd(refused, false)
	i.handler.OnDelete(cache.DeletedFinalStateUnknown{Obj: nodeObject()})
	if len(events) != 2 || events[0].Deleted || !events[1].Deleted {
		t.Fatalf("events=%+v", events)
	}
	if c := i.Counters(); c.IgnoredNodes != 1 || c.RefusedNodes != 1 {
		t.Fatalf("counts=%+v", c)
	}
}
func TestLeaseInformerEvents(t *testing.T) {
	var snapshot []owner.Lease
	i, err := NewLeaseInformer(fake.NewSimpleClientset(), time.Second, func(ctx context.Context, l []owner.Lease) { snapshot = l })
	if err != nil {
		t.Fatal(err)
	}
	i.handler.ctx = t.Context()
	lease := leaseObjectFixture()
	if err := i.store.Add(lease); err != nil {
		t.Fatal(err)
	}
	i.handler.OnAdd(lease, true)
	if len(snapshot) != 1 || snapshot[0].Replica != 0 {
		t.Fatalf("snapshot=%+v", snapshot)
	}
	invalid := lease.DeepCopy()
	invalid.Spec.RenewTime = nil
	i.handler.OnAdd(invalid, false)
	if i.Counters().SkippedLeases != 1 {
		t.Fatal("missing renewal not counted")
	}
	if err := i.store.Delete(lease); err != nil {
		t.Fatal(err)
	}
	i.handler.OnDelete(cache.DeletedFinalStateUnknown{Obj: lease})
	if len(snapshot) != 0 {
		t.Fatal("deleted lease retained")
	}
}
func TestInformerRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client := fake.NewSimpleClientset(podObject())
		var events []PodEvent
		i, err := NewPodInformer(client, 4, -1, time.Second, func(ctx context.Context, e PodEvent) { events = append(events, e) })
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- i.Run(ctx) }()
		synctest.Wait()
		if !i.HasSynced() || len(events) != 1 || events[0].Kind != Pending {
			t.Fatalf("sync=%v events=%+v", i.HasSynced(), events)
		}
		if err := client.CoreV1().Pods("ns").Delete(ctx, "p", metav1.DeleteOptions{}); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if len(events) != 2 || events[1].Kind != Deleted {
			t.Fatalf("events=%+v", events)
		}
		cancel()
		synctest.Wait()
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if err := i.Run(ctx); err == nil {
			t.Fatal("reused informer")
		}
	})
}
func TestInformerInvalid(t *testing.T) {
	client := fake.NewSimpleClientset()
	if _, err := NewPodInformer(nil, 1, 0, time.Second, func(context.Context, PodEvent) {}); err == nil {
		t.Fatal("nil client")
	}
	if _, err := NewPodInformer(client, 0, 0, time.Second, func(context.Context, PodEvent) {}); err == nil {
		t.Fatal("empty cell")
	}
	if _, err := NewPodInformer(client, 1, 4, time.Second, func(context.Context, PodEvent) {}); err == nil {
		t.Fatal("invalid agent")
	}
	if _, err := NewPodInformer(client, 1, 0, 0, nil); err == nil {
		t.Fatal("invalid callback/timeout")
	}
	if _, err := NewNodeInformer(client, 1, 0, func(context.Context, NodeEvent) {}); err == nil {
		t.Fatal("invalid timeout")
	}
	if _, err := NewLeaseInformer(client, time.Second, nil); err == nil {
		t.Fatal("nil callback")
	}
	i, err := NewNodeInformer(client, 1, time.Second, func(context.Context, NodeEvent) {})
	if err != nil {
		t.Fatal(err)
	}
	if err := i.Run(nil); err == nil {
		t.Fatal("nil context")
	}
}

func TestPodInformerReplacementUID(t *testing.T) {
	var events []PodEvent
	i, err := NewPodInformer(fake.NewSimpleClientset(), 4, 0, time.Second, func(ctx context.Context, e PodEvent) { events = append(events, e) })
	if err != nil {
		t.Fatal(err)
	}
	i.handler.ctx = t.Context()
	old := podObject()
	old.Spec.NodeName = "c001-node-0"
	replacement := old.DeepCopy()
	replacement.UID = "new-uid"
	i.handler.OnUpdate(old, replacement)
	if len(events) != 2 {
		t.Fatalf("events=%+v", events)
	}
	if events[0].Kind != Deleted || events[0].Ref.UID != "uid" || events[1].Kind != Bound || events[1].Ref.UID != "new-uid" {
		t.Fatalf("replacement=%+v", events)
	}
}
