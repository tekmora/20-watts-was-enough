package kube

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	coordinationv1 "k8s.io/api/coordination/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
)

const mebibyte int64 = 1048576

// NodeFromObject refuses names outside the declared cell and rounded units.
func NodeFromObject(obj *corev1.Node, n int) (agent.Node, error) {
	if obj == nil || n <= 0 {
		return agent.Node{}, fmt.Errorf("kube node: object and positive node count required")
	}
	i, err := decimalIndex(obj.Name, "c001-node-", true)
	if err != nil || i >= n {
		return agent.Node{}, fmt.Errorf("kube node: name %q outside declared cell", obj.Name)
	}
	req, err := resources(obj.Status.Allocatable, true)
	if err != nil {
		return agent.Node{}, fmt.Errorf("kube node %s: %w", obj.Name, err)
	}
	return agent.Node{Index: i, Allocatable: req}, nil
}

// PodFromObject sums regular containers only; Kubernetes extensions whose
// accounting differs from the replay objects are unsupported under R27.
func PodFromObject(obj *corev1.Pod) (bind.PodRef, res.Resources, error) {
	if err := supportedPod(obj); err != nil {
		return bind.PodRef{}, res.Resources{}, fmt.Errorf("kube pod: %w", err)
	}
	total := res.Resources{Slots: 1}
	// The supplied object's finite container count bounds this scan.
	for i, container := range obj.Spec.Containers {
		req, err := resources(container.Resources.Requests, false)
		if err != nil {
			return bind.PodRef{}, res.Resources{}, fmt.Errorf("kube pod container %d: %w", i, err)
		}
		total, err = total.Add(req)
		if err != nil {
			return bind.PodRef{}, res.Resources{}, fmt.Errorf("kube pod sum: %w", err)
		}
	}
	ref := bind.PodRef{UID: string(obj.UID), Namespace: obj.Namespace, Name: obj.Name}
	return ref, total, nil
}

func supportedPod(obj *corev1.Pod) error {
	if obj == nil || obj.UID == "" || obj.Name == "" {
		return fmt.Errorf("kube pod: object and identity required")
	}
	if len(obj.Spec.InitContainers) != 0 || obj.Spec.Overhead != nil || obj.Spec.Resources != nil {
		return fmt.Errorf("kube pod: init, overhead or pod-level requests unsupported")
	}
	if len(obj.Spec.Containers) == 0 {
		return fmt.Errorf("kube pod: regular containers required")
	}
	return nil
}

func resources(list corev1.ResourceList, node bool) (res.Resources, error) {
	cpu, mem := list[corev1.ResourceCPU], list[corev1.ResourceMemory]
	c, m := cpu.MilliValue(), mem.Value()
	if c <= 0 || cpu.Cmp(*resource.NewMilliQuantity(c, resource.DecimalSI)) != 0 {
		return res.Resources{}, fmt.Errorf("cpu: positive exact millicores required")
	}
	if m <= 0 || m%mebibyte != 0 || mem.Cmp(*resource.NewQuantity(m, resource.BinarySI)) != 0 {
		return res.Resources{}, fmt.Errorf("memory: positive exact mebibytes required")
	}
	r := res.Resources{CPUm: c, MemMi: m / mebibyte}
	if node {
		pods := list[corev1.ResourcePods]
		r.Slots = pods.Value()
		if r.Slots <= 0 || pods.Cmp(*resource.NewQuantity(r.Slots, resource.DecimalSI)) != 0 {
			return res.Resources{}, fmt.Errorf("pods: positive exact integer required")
		}
	}
	return r, nil
}

// IsPending is only the R23 intake filter; resource support is checked separately.
func IsPending(obj *corev1.Pod) bool {
	return obj != nil && obj.Spec.SchedulerName == "default-scheduler" &&
		obj.Spec.NodeName == "" && obj.DeletionTimestamp == nil &&
		obj.Status.Phase != corev1.PodSucceeded && obj.Status.Phase != corev1.PodFailed
}

// LeasesFromObjects takes no clock; owner.Live applies the caller's now,
// including exact expiry. Invalid/incomplete records and noncanonical or
// out-of-range replica names are omitted; replicas is the exclusive index bound.
func LeasesFromObjects(objects []*coordinationv1.Lease, replicas int) []owner.Lease {
	result := make([]owner.Lease, 0, len(objects))
	// Input slice length bounds the scan; the informer supplies its finite cache.
	for _, obj := range objects {
		lease, err := leaseObject(obj, replicas)
		if err != nil {
			continue
		}
		result = append(result, lease)
	}
	return result
}

func leaseObject(obj *coordinationv1.Lease, replicas int) (owner.Lease, error) {
	if obj == nil || obj.Namespace != "kube-system" {
		return owner.Lease{}, fmt.Errorf("kube lease: kube-system object required")
	}
	i, err := decimalIndex(obj.Name, "c001-arm-s", true)
	if err != nil {
		return owner.Lease{}, fmt.Errorf("kube lease name: %w", err)
	}
	if i >= replicas {
		return owner.Lease{}, fmt.Errorf("kube lease: replica index outside declared replicas")
	}
	if obj.Spec.RenewTime == nil || obj.Spec.LeaseDurationSeconds == nil || *obj.Spec.LeaseDurationSeconds <= 0 {
		return owner.Lease{}, fmt.Errorf("kube lease: positive duration and renewTime required")
	}
	return owner.Lease{Replica: i, RenewTime: obj.Spec.RenewTime.Time,
		Duration: time.Duration(*obj.Spec.LeaseDurationSeconds) * time.Second}, nil
}

func decimalIndex(name, prefix string, canonical bool) (int, error) {
	suffix, ok := strings.CutPrefix(name, prefix)
	if !ok || suffix == "" {
		return 0, fmt.Errorf("index: missing decimal suffix")
	}
	// Names are finite strings; reject signs and non-ASCII digits explicitly.
	for _, c := range suffix {
		if c < '0' || c > '9' {
			return 0, fmt.Errorf("index: nondecimal suffix")
		}
	}
	i, err := strconv.Atoi(suffix)
	if err != nil {
		return 0, fmt.Errorf("index parse: %w", err)
	}
	if canonical && strconv.Itoa(i) != suffix {
		return 0, fmt.Errorf("index: noncanonical decimal suffix")
	}
	return i, nil
}
