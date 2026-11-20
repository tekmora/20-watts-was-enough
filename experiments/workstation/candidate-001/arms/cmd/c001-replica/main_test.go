package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
)

func TestValidationBeforeIO(t *testing.T) {
	calls := 0
	d := deps{execute: func(context.Context, runner.Config) int {
		calls++
		t.Fatal("I/O path reached before validation")
		return 3
	}}
	cases := [][]string{nil, {"--arm", "ARM"}, {"--arm", "A1"}, {"--cp", "0.5"}, {"--cell-start", "bad"}}
	for i, args := range cases {
		if rc := run(t.Context(), args, d); rc != 2 {
			t.Fatalf("case %d: rc %d", i, rc)
		}
	}
	if calls != 0 {
		t.Fatalf("I/O entered %d times", calls)
	}
}

func validFlags() []string {
	return strings.Fields("--arm A1 --cell-start 2100-01-01T00:00:00Z --cell-deadline 2100-01-01T00:00:10Z --idle-timeout 10s --max-events 1000 --event-queue 8 --counters-max-bytes 1048576 --counters-out /counters.json --kubeconfig /fixture/config --nodes 200 --replicas 2 --api-request-timeout 1s --index 0 --agents 127.0.0.1:1,127.0.0.1:2,127.0.0.1:3,127.0.0.1:4 --request-timeout 1s --workers 2 --rehash-log-max 64 --max-pods 10 --seed 0 --phase development --trace-id 1 --scenario 0")
}
func TestRequiredFlagsExitTwo(t *testing.T) {
	args := validFlags()
	calls := 0
	d := deps{execute: func(context.Context, runner.Config) int { calls++; return 0 }}
	if rc := run(t.Context(), args, d); rc != 0 || calls != 1 {
		t.Fatalf("valid flags: rc=%d calls=%d", rc, calls)
	}
	for i := 0; i < len(args); i += 2 {
		t.Run(args[i], func(t *testing.T) {
			missing := append(slices.Clone(args[:i]), args[i+2:]...)
			if rc := run(t.Context(), missing, d); rc != 2 {
				t.Fatalf("missing %s: rc=%d", args[i], rc)
			}
		})
	}
	if calls != 1 {
		t.Fatalf("invalid flags reached I/O %d times", calls-1)
	}
}
func TestDeadlineExitCodes(t *testing.T) {
	for _, tc := range []struct {
		deadline string
		want     int
	}{
		{"2100-01-01T00:00:10Z", 0},
		{"2100-01-01T00:00:10.000000001Z", 2},
		{"2100-01-01T00:00:00Z", 2},
	} {
		t.Run(tc.deadline, func(t *testing.T) {
			args := validFlags()
			for i := 0; i < len(args); i += 2 {
				if args[i] == "--cell-deadline" {
					args[i+1] = tc.deadline
				}
			}
			called := false
			d := deps{execute: func(context.Context, runner.Config) int { called = true; return 0 }}
			rc := run(t.Context(), args, d)
			if rc != tc.want || called != (tc.want == 0) {
				t.Fatalf("deadline: rc=%d called=%v", rc, called)
			}
		})
	}
}

func TestA4Setup(t *testing.T) {
	for _, arm := range []string{"A4", "A4-noctx", "A4-nogate"} {
		t.Run(arm, func(t *testing.T) { testA4Setup(t, arm) })
	}
}
func testA4Setup(t *testing.T, arm string) {
	t.Helper()
	args := validFlags()
	args[1] = arm
	args = append(args, "--classes", "1:1,2:2", "--aggregator", "127.0.0.1:5", "--epoch", "0")
	args = append(args, "--cp", "0.5", "--np", "0.04")
	client := fake.NewClientset(fixtureNodes()...)
	timers := runner.NewTimers(time.NewTimer)
	now := time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
	setup := func(ctx context.Context, p *runner.Process) error {
		api, err := replicaAPIClient(p, client)
		if err != nil {
			return err
		}
		err = setupReplicaAPI(ctx, p, api)
		if err != nil {
			return fmt.Errorf("fixture setup: %w", err)
		}
		p.Group.Cancel()
		return nil
	}
	d := deps{execute: func(ctx context.Context, c runner.Config) int {
		return runner.RunProcess(ctx, c, runner.Dependencies{Timing: runner.Timing{Now: func() time.Time { return now }, After: timers.After, Stop: timers.Stop}, Setup: setup, Listen: wire.Listen, Dial: wire.Dial, Write: func(string, runner.Record) error { return nil }})
	}}
	if rc := run(t.Context(), args, d); rc != 0 {
		t.Fatalf("A4 setup exit %d", rc)
	}
}
func fixtureNodes() []runtime.Object {
	nodes := make([]runtime.Object, 200)
	for i := range nodes {
		nodes[i] = &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("c001-node-%d", i)}, Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1"), corev1.ResourceMemory: resource.MustParse("1Gi"), corev1.ResourcePods: resource.MustParse("10")}}}
	}
	return nodes
}

func TestR38RehashFlagExitTwo(t *testing.T) {
	for _, value := range []string{"0", "4097"} {
		args := validFlags()
		for i := 0; i < len(args); i += 2 {
			if args[i] == "--rehash-log-max" {
				args[i+1] = value
			}
		}
		called := false
		rc := run(t.Context(), args, deps{execute: func(context.Context, runner.Config) int { called = true; return 0 }})
		if rc != 2 || called {
			t.Fatalf("rehash-log-max %s: rc=%d called=%v", value, rc, called)
		}
	}
}
