package main

import (
	"context"
	"fmt"

	"k8s.io/client-go/kubernetes"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/kube"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func setupAgent(ctx context.Context, p *runner.Process) error {
	c := p.Config
	client, api, err := kube.NewClient(c.Kubeconfig, "agent", c.Index)
	if err != nil {
		return fmt.Errorf("agent client: %w", err)
	}
	p.APICounters = func() any { return api.Snapshot() }
	return setupAgentClient(ctx, p, client)
}
func setupAgentClient(ctx context.Context, p *runner.Process, client kubernetes.Interface) error {
	c := p.Config
	if err := p.InitExecutor(nil, nil, nil); err != nil {
		return fmt.Errorf("agent executor: %w", err)
	}
	set, err := runner.NewNodeSet(c.Nodes, p.Executor)
	if err != nil {
		return fmt.Errorf("agent node set: %w", err)
	}
	nodes, err := kube.NewNodeInformer(client, c.Nodes, c.APIRequestTimeout, func(ctx context.Context, e kube.NodeEvent) { set.Change(ctx, e.Deleted, e.Node) })
	if err != nil {
		return fmt.Errorf("agent node watch: %w", err)
	}
	if err := p.StartInformer("nodes", nodes.Run, func() any { return nodes.Counters() }, nodes.HasSynced); err != nil {
		return err
	}
	if err := p.SyncNodes(ctx, set, nodes.HasSynced); err != nil {
		return fmt.Errorf("agent initial nodes: %w", err)
	}
	return agentWatches(p, func() (*kube.Informer, error) {
		return kube.NewLeaseInformer(client, c.Replicas, c.APIRequestTimeout, func(ctx context.Context, l []owner.Lease) { p.Executor.Emit(ctx, driver.Leases{Leases: l}) })
	}, func() (*kube.Informer, error) {
		return kube.NewPodInformer(client, c.Nodes, c.Index, c.APIRequestTimeout, func(ctx context.Context, e kube.PodEvent) {
			p.Executor.Emit(ctx, runner.PodObservation(string(e.Kind), e.Ref, e.Node, e.Req))
		})
	})
}
func agentWatches(p *runner.Process, newLeases, newPods func() (*kube.Informer, error)) error {
	leases, err := newLeases()
	if err != nil {
		return fmt.Errorf("agent leases: %w", err)
	}
	if err := p.StartInformer("leases", leases.Run, func() any { return leases.Counters() }, leases.HasSynced); err != nil {
		return fmt.Errorf("agent lease task: %w", err)
	}
	pods, err := newPods()
	if err != nil {
		return fmt.Errorf("agent pods: %w", err)
	}
	if err := p.StartInformer("pods", pods.Run, func() any { return pods.Counters() }, pods.HasSynced); err != nil {
		return fmt.Errorf("agent pod task: %w", err)
	}
	return p.Listen(string(wire.ReplicaAgent), p.Config.Listen, wire.ReplicaAgent, 0)
}
