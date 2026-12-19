package a4

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

type offerGate struct {
	gate *gate.Gate
	code scarcity.Code
}

func (g *offerGate) Abstain(pod, residual, allocatable res.Resources) bool {
	return g.gate.Abstain(g.code, pod, residual, allocatable)
}

// Agent composes the existing agent with an epoch-local context receiver.
// Use this Pump to refresh context at offer time, including R19 expiry.
type Agent struct {
	*agent.Agent
	receiver scarcity.Receiver
	gate     *offerGate
	variant  gate.Variant
}

func NewAgent(index int, nodes []agent.Node, classes []res.Resources, variant gate.Variant) (*Agent, error) {
	g, err := gate.New(classes, variant)
	if err != nil {
		return nil, fmt.Errorf("a4 agent gate: %w", err)
	}
	hook := &offerGate{gate: g}
	a, err := agent.New(index, nodes, hook)
	if err != nil {
		return nil, fmt.Errorf("a4 agent new: %w", err)
	}
	return &Agent{Agent: a, gate: hook, variant: variant}, nil
}

// AcceptContext validates monotone context versions even for the ablations.
func (a *Agent) AcceptContext(v scarcity.Versioned, now time.Time) bool {
	return a.receiver.Accept(v, now)
}

// Context is zero for A4-noctx; A4-nogate retains received context for accounting.
func (a *Agent) Context(now time.Time) scarcity.Code {
	if a.variant == gate.NoContext {
		return scarcity.Code{}
	}
	return a.receiver.Current(now)
}

// Pump supplies the caller's clock to the receiver before the existing pump.
func (a *Agent) Pump(now time.Time) []agent.Offer {
	a.gate.code = a.Context(now)
	return a.Agent.Pump(now)
}
