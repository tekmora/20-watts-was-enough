package main

import (
	"context"
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/kube"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
)

func setupReplica(ctx context.Context, p *runner.Process) error {
	api, err := newReplicaAPI(p)
	if err != nil {
		return fmt.Errorf("replica API: %w", err)
	}
	return setupReplicaAPI(ctx, p, api)
}
func setupReplicaAPI(ctx context.Context, p *runner.Process, api *replicaAPI) error {
	if err := p.InitExecutor(api.binder, api.getter, api.elector.Leading); err != nil {
		return fmt.Errorf("replica executor: %w", err)
	}
	nodes, err := runner.NewNodeSet(p.Config.Nodes, p.Executor)
	if err != nil {
		return fmt.Errorf("replica nodes: %w", err)
	}
	informer, err := api.nodes(nodes)
	if err != nil {
		return fmt.Errorf("replica node informer: %w", err)
	}
	if err := p.StartInformer("nodes", informer.Run, func() any { return informer.Counters() }, informer.HasSynced); err != nil {
		return fmt.Errorf("replica node task: %w", err)
	}
	if err := p.SyncNodes(ctx, nodes, informer.HasSynced); err != nil {
		return fmt.Errorf("replica sync: %w", err)
	}
	if err := startReplicaWatches(p, api.leases, api.pods); err != nil {
		return fmt.Errorf("replica watches: %w", err)
	}
	return p.Group.Start("elector", func(ctx context.Context) error { return api.elect(ctx, p) })
}
func startReplicaWatches(p *runner.Process, leaseInformer, podInformer func() (*kube.Informer, error)) error {
	for _, watch := range []struct {
		name         string
		makeInformer func() (*kube.Informer, error)
	}{{"leases", leaseInformer}, {"pods", podInformer}} {
		informer, err := watch.makeInformer()
		if err != nil {
			return fmt.Errorf("replica %s informer: %w", watch.name, err)
		}
		if err := p.StartInformer(watch.name, informer.Run, func() any { return informer.Counters() }, informer.HasSynced); err != nil {
			return fmt.Errorf("replica %s task: %w", watch.name, err)
		}
	}
	return nil
}
