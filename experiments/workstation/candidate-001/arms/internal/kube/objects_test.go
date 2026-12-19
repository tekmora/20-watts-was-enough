package kube

import (
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

func typesUID(s string) types.UID { return types.UID(s) }
func resourceList(cpu, mem, pods string) corev1.ResourceList {
	result := corev1.ResourceList{}
	for name, value := range map[corev1.ResourceName]string{corev1.ResourceCPU: cpu, corev1.ResourceMemory: mem, corev1.ResourcePods: pods} {
		if value != "" {
			result[name] = resource.MustParse(value)
		}
	}
	return result
}
func nodeObject() *corev1.Node {
	return &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "c001-node-0"},
		Status: corev1.NodeStatus{Allocatable: resourceList("1500m", "1Gi", "10")}}
}
func podObject() *corev1.Pod {
	return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "ns", UID: "uid"},
		Spec: corev1.PodSpec{SchedulerName: "default-scheduler", Containers: []corev1.Container{
			{Name: "c", Resources: corev1.ResourceRequirements{Requests: resourceList("1500m", "2Mi", "")}},
		}}}
}
func TestNodeFromObject(t *testing.T) {
	cases := []struct {
		name, cpu, mem, pods, node string
		n                          int
		ok                         bool
		cpuM, memMi                int64
	}{
		{"exact", "1500m", "1Gi", "10", "c001-node-0", 1, true, 1500, 1024},
		{"decimalcpu", "1.5", "2Mi", "1", "c001-node-1", 2, true, 1500, 2},
		{"submilli", "0.0005", "1Mi", "1", "c001-node-0", 1, false, 0, 0},
		{"decimalmemory", "1", "1G", "1", "c001-node-0", 1, false, 0, 0},
		{"missingcpu", "", "1Mi", "1", "c001-node-0", 1, false, 0, 0},
		{"missingmem", "1", "", "1", "c001-node-0", 1, false, 0, 0},
		{"missingpods", "1", "1Mi", "", "c001-node-0", 1, false, 0, 0},
		{"zeropods", "1", "1Mi", "0", "c001-node-0", 1, false, 0, 0},
		{"fractionalpods", "1", "1Mi", "1.5", "c001-node-0", 1, false, 0, 0},
		{"leadingzero", "1", "1Mi", "1", "c001-node-01", 2, false, 0, 0},
		{"limit", "1", "1Mi", "1", "c001-node-1", 1, false, 0, 0},
		{"badname", "1", "1Mi", "1", "c001-node-+1", 2, false, 0, 0},
		{"wrongprefix", "1", "1Mi", "1", "worker-0", 1, false, 0, 0},
		{"negative", "-1", "1Mi", "1", "c001-node-0", 1, false, 0, 0},
		{"overflow", "9223372036854775807", "1Mi", "1", "c001-node-0", 1, false, 0, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			obj := nodeObject()
			obj.Name = tc.node
			obj.Status.Allocatable = resourceList(tc.cpu, tc.mem, tc.pods)
			got, err := NodeFromObject(obj, tc.n)
			if (err == nil) != tc.ok {
				t.Fatalf("node=%+v err=%v", got, err)
			}
			if tc.ok && (got.Allocatable.CPUm != tc.cpuM || got.Allocatable.MemMi != tc.memMi || got.Allocatable.Slots <= 0) {
				t.Fatalf("resources=%+v", got)
			}
		})
	}
	if _, err := NodeFromObject(nil, 1); err == nil {
		t.Fatal("nil accepted")
	}
	if _, err := NodeFromObject(nodeObject(), 0); err == nil {
		t.Fatal("empty cell accepted")
	}
}
func TestPodFromObject(t *testing.T) {
	p := podObject()
	p.Spec.Containers = append(p.Spec.Containers, p.Spec.Containers[0])
	ref, got, err := PodFromObject(p)
	if err != nil || ref.UID != "uid" || ref.Name != "p" || ref.Namespace != "ns" || got != (res.Resources{CPUm: 3000, MemMi: 4, Slots: 1}) {
		t.Fatalf("ref=%+v req=%+v err=%v", ref, got, err)
	}
	cases := []struct {
		name   string
		change func(*corev1.Pod)
	}{
		{"init", func(p *corev1.Pod) { p.Spec.InitContainers = p.Spec.Containers }},
		{"overhead", func(p *corev1.Pod) { p.Spec.Overhead = resourceList("1", "1Mi", "") }},
		{"cpu_zero", func(p *corev1.Pod) { p.Spec.Containers[0].Resources.Requests = resourceList("0", "1Mi", "") }},
		{"mem_zero", func(p *corev1.Pod) { p.Spec.Containers[0].Resources.Requests = resourceList("1", "0", "") }},
		{"cpu_fraction", func(p *corev1.Pod) { p.Spec.Containers[0].Resources.Requests = resourceList("0.0005", "1Mi", "") }},
		{"mem_fraction", func(p *corev1.Pod) { p.Spec.Containers[0].Resources.Requests = resourceList("1", "1G", "") }},
		{"empty", func(p *corev1.Pod) { p.Spec.Containers = nil }},
		{"identity", func(p *corev1.Pod) { p.UID = "" }},
		{"overflow_sum", func(p *corev1.Pod) {
			p.Spec.Containers = []corev1.Container{
				{Resources: corev1.ResourceRequirements{Requests: resourceList("9223372036854775807m", "1Mi", "")}},
				{Resources: corev1.ResourceRequirements{Requests: resourceList("1m", "1Mi", "")}},
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := podObject()
			tc.change(p)
			if _, _, err := PodFromObject(p); err == nil {
				t.Fatal("unsupported pod accepted")
			}
		})
	}
	if _, _, err := PodFromObject(nil); err == nil {
		t.Fatal("nil accepted")
	}
}
func TestIsPending(t *testing.T) {
	if !IsPending(podObject()) || IsPending(nil) {
		t.Fatal("base/nil filter")
	}
	cases := []struct {
		name   string
		change func(*corev1.Pod)
	}{
		{"scheduler", func(p *corev1.Pod) { p.Spec.SchedulerName = "custom" }},
		{"emptyscheduler", func(p *corev1.Pod) { p.Spec.SchedulerName = "" }},
		{"bound", func(p *corev1.Pod) { p.Spec.NodeName = "n" }},
		{"deleting", func(p *corev1.Pod) { p.DeletionTimestamp = &metav1.Time{Time: time.Unix(1, 0)} }},
		{"succeeded", func(p *corev1.Pod) { p.Status.Phase = corev1.PodSucceeded }},
		{"failed", func(p *corev1.Pod) { p.Status.Phase = corev1.PodFailed }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := podObject()
			tc.change(p)
			if IsPending(p) {
				t.Fatal("filtered pod admitted")
			}
		})
	}
}
func leaseObjectFixture() *coordinationv1.Lease {
	duration := int32(15)
	return &coordinationv1.Lease{ObjectMeta: metav1.ObjectMeta{Name: "c001-arm-s0", Namespace: "kube-system"}, Spec: coordinationv1.LeaseSpec{
		RenewTime: &metav1.MicroTime{Time: time.Unix(100, 0)}, LeaseDurationSeconds: &duration}}
}
func TestLeasesFromObjects(t *testing.T) {
	cases := []struct {
		name   string
		change func(*coordinationv1.Lease)
		ok     bool
	}{
		{"exact", func(l *coordinationv1.Lease) {}, true},
		{"last", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s1" }, true},
		{"boundary", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s2" }, false},
		{"negative", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s-1" }, false},
		{"other", func(l *coordinationv1.Lease) { l.Name = "unrelated" }, false},
		{"suffix", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s1x" }, false},
		{"sign", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s+1" }, false},
		{"digits", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s01" }, false},
		{"overflow", func(l *coordinationv1.Lease) { l.Name = "c001-arm-s999999999999999999999" }, false},
		{"missingtime", func(l *coordinationv1.Lease) { l.Spec.RenewTime = nil }, false},
		{"missingduration", func(l *coordinationv1.Lease) { l.Spec.LeaseDurationSeconds = nil }, false},
		{"zero", func(l *coordinationv1.Lease) { *l.Spec.LeaseDurationSeconds = 0 }, false},
		{"namespace", func(l *coordinationv1.Lease) { l.Namespace = "default" }, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l := leaseObjectFixture()
			tc.change(l)
			got := LeasesFromObjects([]*coordinationv1.Lease{nil, l}, 2)
			if (len(got) == 1) != tc.ok {
				t.Fatalf("leases=%+v", got)
			}
			if tc.ok {
				at := l.Spec.RenewTime.Add(15 * time.Second)
				if len(owner.Live(got, at)) != 1 || len(owner.Live(got, at.Add(time.Nanosecond))) != 0 {
					t.Fatal("expiry boundary")
				}
			}
		})
	}
	if len(LeasesFromObjects(nil, 2)) != 0 {
		t.Fatal("nil slice")
	}
}
