package kube

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// ClassifyBindError implements R26 once, including wrapped transport errors.
func ClassifyBindError(err error) bind.Outcome {
	if err == nil {
		return bind.Outcome{Class: bind.Created, Code: 201}
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return bind.Outcome{Class: bind.Timeout}
	}
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return bind.Outcome{Class: bind.Timeout}
	}
	code := int(status.Status().Code)
	switch {
	case code == 409:
		return bind.Outcome{Class: bind.Conflict, Code: code}
	case code == 404:
		return bind.Outcome{Class: bind.NotFound, Code: code}
	case code >= 400 && code < 500:
		return bind.Outcome{Class: bind.Rejected, Code: code}
	default:
		return bind.Outcome{Class: bind.Timeout, Code: code}
	}
}

// Binder applies one request timeout; the caller checks Elector.Leading before
// every call. It does not retry or reconcile an ambiguous completion.
type Binder struct {
	client  kubernetes.Interface
	timeout time.Duration
}

func NewBinder(client kubernetes.Interface, timeout time.Duration) (*Binder, error) {
	if client == nil || timeout <= 0 {
		return nil, fmt.Errorf("kube binder: client and positive timeout required")
	}
	return &Binder{client: client, timeout: timeout}, nil
}

func (b *Binder) Bind(ctx context.Context, pod bind.PodRef, node string) (bind.Outcome, error) {
	if ctx == nil || !validRef(pod) || node == "" {
		return bind.Outcome{}, fmt.Errorf("kube bind: context, pod identity and node required")
	}
	callCtx, cancel := context.WithTimeout(ctx, b.timeout)
	defer cancel()
	if err := callCtx.Err(); err != nil {
		return ClassifyBindError(err), nil
	}
	obj := &corev1.Binding{ObjectMeta: metav1.ObjectMeta{
		Namespace: pod.Namespace, Name: pod.Name, UID: types.UID(pod.UID)},
		Target: corev1.ObjectReference{Kind: "Node", Name: node}}
	err := b.client.CoreV1().Pods(pod.Namespace).Bind(callCtx, obj, metav1.CreateOptions{})
	return ClassifyBindError(err), nil
}

// Getter verifies UID before exposing a GET snapshot to bind.Reconcile.
type Getter struct{ client kubernetes.Interface }

func NewGetter(client kubernetes.Interface) (*Getter, error) {
	if client == nil {
		return nil, fmt.Errorf("kube getter: client required")
	}
	return &Getter{client: client}, nil
}

func (g *Getter) Get(ctx context.Context, ref bind.PodRef) (bind.PodState, error) {
	if ctx == nil || !validRef(ref) {
		return bind.PodState{}, fmt.Errorf("kube get: context and pod identity required")
	}
	pod, err := g.client.CoreV1().Pods(ref.Namespace).Get(ctx, ref.Name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return bind.PodState{Exists: false}, nil
	}
	if err != nil {
		return bind.PodState{}, fmt.Errorf("kube get pod: %w", err)
	}
	if string(pod.UID) != ref.UID {
		return bind.PodState{Exists: false}, nil
	}
	return bind.PodState{Exists: true, NodeName: pod.Spec.NodeName}, nil
}

func validRef(ref bind.PodRef) bool { return ref.UID != "" && ref.Namespace != "" && ref.Name != "" }
