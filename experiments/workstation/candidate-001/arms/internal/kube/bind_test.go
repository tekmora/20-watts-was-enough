package kube

import (
	"context"
	"fmt"
	"io"
	"net"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

func bindCases() []struct {
	name  string
	err   error
	class bind.Class
	code  int
} {
	resource := schema.GroupResource{Resource: "pods"}
	return []struct {
		name  string
		err   error
		class bind.Class
		code  int
	}{
		{"created", nil, bind.Created, 201},
		{"conflict", apierrors.NewConflict(resource, "p", fmt.Errorf("conflict")), bind.Conflict, 409},
		{"notfound", apierrors.NewNotFound(resource, "p"), bind.NotFound, 404},
		{"badrequest", apierrors.NewBadRequest("bad"), bind.Rejected, 400},
		{"invalid", &apierrors.StatusError{ErrStatus: metav1.Status{Code: 422}}, bind.Rejected, 422},
		{"ratelimited", apierrors.NewTooManyRequests("limit", 1), bind.Rejected, 429},
		{"internal", apierrors.NewInternalError(fmt.Errorf("broken")), bind.Timeout, 500},
		{"unavailable", apierrors.NewServiceUnavailable("down"), bind.Timeout, 503},
		{"gateway", apierrors.NewTimeoutError("timeout", 1), bind.Timeout, 504},
		{"deadline", context.DeadlineExceeded, bind.Timeout, 0},
		{"canceled", context.Canceled, bind.Timeout, 0},
		{"network", &net.OpError{Op: "dial", Net: "tcp", Err: fmt.Errorf("refused")}, bind.Timeout, 0},
		{"eof", io.EOF, bind.Timeout, 0},
	}
}
func TestClassifyBindError(t *testing.T) {
	for _, tc := range bindCases() {
		t.Run(tc.name, func(t *testing.T) {
			for _, wrapped := range []bool{false, true} {
				err := tc.err
				if wrapped && err != nil {
					err = fmt.Errorf("wrapped: %w", err)
				}
				got := ClassifyBindError(err)
				if got.Class != tc.class || got.Code != tc.code {
					t.Fatalf("wrapped=%v got=%+v want=%d/%d", wrapped, got, tc.class, tc.code)
				}
			}
		})
	}
}
func TestBinder(t *testing.T) {
	for _, tc := range bindCases() {
		t.Run(tc.name, func(t *testing.T) {
			client := fake.NewSimpleClientset()
			client.PrependReactor("create", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
				assertBindingAction(t, a)
				return true, nil, tc.err
			})
			binder, err := NewBinder(client, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			got, err := binder.Bind(t.Context(), bind.PodRef{UID: "uid", Namespace: "ns", Name: "p"}, "node")
			if err != nil || got.Class != tc.class || got.Code != tc.code {
				t.Fatalf("out=%+v err=%v", got, err)
			}
			if len(client.Actions()) != 1 {
				t.Fatalf("actions=%d", len(client.Actions()))
			}
		})
	}
}
func TestBinderInvalid(t *testing.T) {
	client := fake.NewSimpleClientset()
	b, err := NewBinder(client, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	ref := bind.PodRef{UID: "u", Namespace: "ns", Name: "p"}
	cases := []struct {
		name string
		ctx  context.Context
		ref  bind.PodRef
		node string
	}{
		{"nilcontext", nil, ref, "n"}, {"uid", t.Context(), bind.PodRef{Namespace: "ns", Name: "p"}, "n"},
		{"name", t.Context(), bind.PodRef{UID: "u", Namespace: "ns"}, "n"},
		{"namespace", t.Context(), bind.PodRef{UID: "u", Name: "p"}, "n"}, {"node", t.Context(), ref, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := b.Bind(tc.ctx, tc.ref, tc.node); err == nil {
				t.Fatal("invalid bind accepted")
			}
		})
	}
	if len(client.Actions()) != 0 {
		t.Fatal("invalid input reached API")
	}
}
func TestBinderConstructorInvalid(t *testing.T) {
	client := fake.NewSimpleClientset()
	for _, d := range []time.Duration{0, -1} {
		if _, err := NewBinder(client, d); err == nil {
			t.Fatal("bad timeout accepted")
		}
	}
	if _, err := NewBinder(nil, time.Second); err == nil {
		t.Fatal("nil client accepted")
	}
}
func TestBinderCanceled(t *testing.T) {
	client := fake.NewSimpleClientset()
	b, err := NewBinder(client, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	out, err := b.Bind(ctx, bind.PodRef{UID: "u", Namespace: "ns", Name: "p"}, "n")
	if err != nil || out.Class != bind.Timeout || len(client.Actions()) != 0 {
		t.Fatalf("cancel=%+v %v", out, err)
	}
}

func TestGetter(t *testing.T) {
	cases := []struct {
		name, uid, node string
		err             error
		exists          bool
	}{
		{"notfound", "", "", apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "p"), false},
		{"uidmismatch", "replacement", "n", nil, false}, {"bound", "uid", "n", nil, true},
		{"unbound", "uid", "", nil, true}, {"error", "", "", io.EOF, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			client := fake.NewSimpleClientset()
			client.PrependReactor("get", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
				assertGetAction(t, a)
				p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p", Namespace: "ns"}}
				p.UID = typesUID(tc.uid)
				p.Spec.NodeName = tc.node
				return true, p, tc.err
			})
			g, err := NewGetter(client)
			if err != nil {
				t.Fatal(err)
			}
			got, err := g.Get(t.Context(), bind.PodRef{UID: "uid", Namespace: "ns", Name: "p"})
			want := bind.PodState{Exists: tc.exists}
			if tc.exists {
				want.NodeName = tc.node
			}
			if (err != nil) != (tc.name == "error") || got != want {
				t.Fatalf("state=%+v want=%+v err=%v", got, want, err)
			}
		})
	}
}
func TestGetterInvalid(t *testing.T) {
	if _, err := NewGetter(nil); err == nil {
		t.Fatal("nil client accepted")
	}
	client := fake.NewSimpleClientset()
	g, err := NewGetter(client)
	if err != nil {
		t.Fatal(err)
	}
	for _, ref := range []bind.PodRef{{}, {UID: "u"}, {Name: "p"}, {Namespace: "ns", Name: "p"}, {UID: "u", Namespace: "ns"}, {UID: "u", Name: "p"}} {
		if _, err := g.Get(t.Context(), ref); err == nil {
			t.Fatal("invalid ref accepted")
		}
	}
	if _, err := g.Get(nil, bind.PodRef{UID: "u", Namespace: "ns", Name: "p"}); err == nil {
		t.Fatal("nil context accepted")
	}
	if len(client.Actions()) != 0 {
		t.Fatal("invalid GET reached API")
	}
}

func assertBindingAction(t *testing.T, a k8stesting.Action) {
	t.Helper()
	if a.GetSubresource() != "binding" {
		t.Fatalf("subresource=%s", a.GetSubresource())
	}
	obj := a.(k8stesting.CreateAction).GetObject().(*corev1.Binding)
	if obj.UID != "uid" || obj.Namespace != "ns" || obj.Name != "p" || obj.Target.Kind != "Node" || obj.Target.Name != "node" {
		t.Fatalf("binding=%+v", obj)
	}
}

func assertGetAction(t *testing.T, a k8stesting.Action) {
	t.Helper()
	if a.GetNamespace() != "ns" || a.(k8stesting.GetAction).GetName() != "p" {
		t.Fatal("wrong GET identity")
	}
}
