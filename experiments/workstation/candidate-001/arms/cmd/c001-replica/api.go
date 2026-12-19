package main

import (
	"context"
	"fmt"

	"k8s.io/client-go/kubernetes"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/kube"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
)

type replicaAPI struct {
	binder       bind.Binder
	getter       bind.PodGetter
	elector      *kube.Elector
	nodes        func(*runner.NodeSet) (*kube.Informer, error)
	leases, pods func() (*kube.Informer, error)
}

func newReplicaAPI(p *runner.Process) (*replicaAPI, error) {
	c := p.Config
	client, api, err := kube.NewClient(c.Kubeconfig, "replica", c.Index)
	if err != nil {
		return nil, fmt.Errorf("client: %w", err)
	}
	p.APICounters = func() any { return api.Snapshot() }
	return replicaAPIClient(p, client)
}
func replicaAPIClient(p *runner.Process, client kubernetes.Interface) (*replicaAPI, error) {
	c := p.Config
	binder, err := kube.NewBinder(client, c.RequestTimeout)
	if err != nil {
		return nil, fmt.Errorf("binder: %w", err)
	}
	getter, err := kube.NewGetter(client)
	if err != nil {
		return nil, fmt.Errorf("getter: %w", err)
	}
	elector, err := kube.NewElector(client, c.Index, kube.LeaseDuration, kube.RenewDeadline, kube.RetryPeriod)
	if err != nil {
		return nil, fmt.Errorf("elector: %w", err)
	}
	return &replicaAPI{binder: binder, getter: getter, elector: elector,
		nodes: func(set *runner.NodeSet) (*kube.Informer, error) {
			return kube.NewNodeInformer(client, c.Nodes, c.APIRequestTimeout, func(ctx context.Context, e kube.NodeEvent) { set.Change(ctx, e.Deleted, e.Node) })
		}, leases: func() (*kube.Informer, error) {
			return kube.NewLeaseInformer(client, c.Replicas, c.APIRequestTimeout, func(ctx context.Context, l []owner.Lease) { p.Executor.Emit(ctx, driver.Leases{Leases: l}) })
		}, pods: func() (*kube.Informer, error) {
			return kube.NewPodInformer(client, c.Nodes, -1, c.APIRequestTimeout, func(ctx context.Context, e kube.PodEvent) {
				p.Executor.Emit(ctx, runner.PodObservation(string(e.Kind), e.Ref, e.Node, e.Req))
			})
		}}, nil
}
func (a *replicaAPI) elect(ctx context.Context, p *runner.Process) error {
	reason, err := a.elector.Run(ctx)
	if err != nil {
		return fmt.Errorf("replica election: %w", err)
	}
	if reason == kube.LeaseLost {
		p.Group.Fail(runner.StopError{Code: 1, Reason: "lease-lost"})
	}
	return nil
}
