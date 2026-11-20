package runner

import (
	"flag"
	"fmt"
	"math"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func validateFlags(fs *flag.FlagSet, c *Config, raw rawFlags) error {
	if err := c.parseArm(); err != nil {
		return err
	}
	if err := requiredFlags(fs, *c); err != nil {
		return fmt.Errorf("flag applicability: %w", err)
	}
	if err := c.baseFlags(raw); err != nil {
		return err
	}
	if c.Command != AggregatorCommand {
		if err := c.kubeBounds(); err != nil {
			return fmt.Errorf("API flags: %w", err)
		}
	}
	if c.Contextual() {
		classes, err := parseClasses(raw.classes)
		if err != nil {
			return fmt.Errorf("classes: %w", err)
		}
		c.Classes = classes
	}
	return c.roleFlags(raw)
}
func requiredFlags(fs *flag.FlagSet, c Config) error {
	required := strings.Fields("arm cell-start cell-deadline idle-timeout max-events event-queue counters-out counters-max-bytes")
	if c.Command != AggregatorCommand {
		required = append(required, strings.Fields("kubeconfig nodes replicas api-request-timeout index")...)
	}
	switch c.Command {
	case ReplicaCommand:
		required = append(required, strings.Fields("agents request-timeout workers max-pods seed phase trace-id scenario rehash-log-max")...)
		if c.ranked() {
			required = append(required, "cp", "np")
		}
		if c.weighted() {
			required = append(required, strings.Fields("eta rho window-s w0 theta-w warmup-s")...)
		}
	case AgentCommand:
		required = append(required, "listen")
	case AggregatorCommand:
		required = append(required, "listen-replicas", "listen-agents")
	}
	if c.Contextual() {
		required = append(required, "classes")
		if c.Command != AggregatorCommand {
			required = append(required, "aggregator", "epoch")
		}
	}
	return checkPresence(fs, required)
}
func checkPresence(fs *flag.FlagSet, required []string) error {
	allowed := make(map[string]bool, len(required))
	present := make(map[string]bool, len(required))
	for _, name := range required {
		allowed[name] = true
	}
	var wrong string
	fs.Visit(func(f *flag.Flag) {
		present[f.Name] = true
		if !allowed[f.Name] {
			wrong = f.Name
		}
	})
	if wrong != "" {
		return fmt.Errorf("--%s does not apply to this arm", wrong)
	}
	for _, name := range required {
		if !present[name] {
			return fmt.Errorf("required --%s missing", name)
		}
	}
	return nil
}
func (c *Config) interval(raw rawFlags) error {
	start, err := time.Parse(time.RFC3339Nano, raw.start)
	if err != nil {
		return fmt.Errorf("start: %w", err)
	}
	deadline, err := time.Parse(time.RFC3339Nano, raw.deadline)
	if err != nil {
		return fmt.Errorf("deadline: %w", err)
	}
	if c.IdleTimeout < wire.IODeadline || c.IdleTimeout > time.Hour || start.IsZero() || !deadline.After(start) || deadline.After(start.Add(c.IdleTimeout)) {
		return fmt.Errorf("require start < deadline <= start + idle-timeout and 1s <= idle-timeout <= 1h")
	}
	c.CellStart, c.CellDeadline = start, deadline
	return nil
}
func (c Config) kubeBounds() error {
	if c.Kubeconfig == "" || c.Nodes < 2 || c.Nodes > agent.MaxTracked || c.Replicas < 1 || c.Replicas > agent.MaxTracked || c.APIRequestTimeout <= 0 {
		return fmt.Errorf("invalid kubeconfig, node/replica count or API deadline")
	}
	if c.Command == AgentCommand && (c.Index < 0 || c.Index >= agent.AgentsPerCell) {
		return fmt.Errorf("agent index outside [0,3]")
	}
	return nil
}
func (c *Config) roleFlags(raw rawFlags) error {
	if c.Command == ReplicaCommand {
		if err := c.replicaFlags(raw); err != nil {
			return fmt.Errorf("replica: %w", err)
		}
	}
	if err := c.listenerFlags(); err != nil {
		return err
	}
	if c.Contextual() && c.Command != AggregatorCommand {
		if err := Address(c.Aggregator); err != nil {
			return fmt.Errorf("aggregator destination: %w", err)
		}
	}
	return c.preflight()
}
func (c Config) listenerFlags() error {
	if c.Command == AgentCommand {
		return Address(c.Listen)
	}
	if c.Command != AggregatorCommand {
		return nil
	}
	if err := Address(c.ListenReplicas); err != nil {
		return fmt.Errorf("replica listener: %w", err)
	}
	if err := Address(c.ListenAgents); err != nil {
		return fmt.Errorf("agent listener: %w", err)
	}
	if c.ListenReplicas == c.ListenAgents {
		return fmt.Errorf("aggregator listeners must be distinct")
	}
	return nil
}
func (c Config) ranked() bool   { return c.Kind == driver.ArmA2 || c.Contextual() }
func (c Config) weighted() bool { return c.Kind == driver.ArmA3 || c.Kind == driver.ArmA3f }
func (c *Config) replicaFlags(raw rawFlags) error {
	if c.Seed > math.MaxUint32 || c.Workers < 1 || c.MaxPods < 1 || c.RequestTimeout <= 0 {
		return fmt.Errorf("invalid seed, workers, pod bound or request deadline")
	}
	c.Agents = strings.Split(raw.agents, ",")
	if len(c.Agents) != agent.AgentsPerCell {
		return fmt.Errorf("exactly four agent addresses required")
	}
	for _, address := range c.Agents {
		if err := Address(address); err != nil {
			return fmt.Errorf("agent address: %w", err)
		}
	}
	return nil
}

// Address validates the wire's exact IPv4 loopback address contract without I/O.
func Address(address string) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("loopback address parse: %w", err)
	}
	if host != "127.0.0.1" || port == "" {
		return fmt.Errorf("127.0.0.1 and numeric port required")
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return fmt.Errorf("loopback address port: %w", err)
	}
	return nil
}
func parseClasses(text string) ([]res.Resources, error) {
	parts := strings.Split(text, ",")
	if len(parts) > agent.MaxTracked {
		return nil, fmt.Errorf("class table bound exceeded")
	}
	classes := make([]res.Resources, 0, len(parts))
	for _, part := range parts {
		dimensions := strings.Split(part, ":")
		if len(dimensions) != 2 {
			return nil, fmt.Errorf("require cpu_m:memory_Mi classes")
		}
		cpu, err := strconv.ParseInt(dimensions[0], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("class CPU: %w", err)
		}
		memory, err := strconv.ParseInt(dimensions[1], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("class memory: %w", err)
		}
		classes = append(classes, res.Resources{CPUm: cpu, MemMi: memory, Slots: 1})
	}
	if _, err := res.ClassMax(classes); err != nil {
		return nil, fmt.Errorf("class resources: %w", err)
	}
	return classes, nil
}

func (c *Config) parseArm() error {
	arms := map[string]driver.Arm{"A1": driver.ArmA1, "A2": driver.ArmA2, "A3": driver.ArmA3, "A3f": driver.ArmA3f, "A4": driver.ArmA4, "A4-noctx": driver.ArmA4NoCtx, "A4-nogate": driver.ArmA4NoGate}
	c.Kind = arms[c.Arm]
	if c.Kind == 0 || (c.Command == AggregatorCommand && !c.Contextual()) {
		return fmt.Errorf("arm unavailable for command")
	}
	return nil
}
func (c *Config) baseFlags(raw rawFlags) error {
	if c.CountersMaxBytes < 1 || c.CountersMaxBytes > 1048576 {
		return fmt.Errorf("invalid counters byte cap")
	}
	if err := c.interval(raw); err != nil {
		return fmt.Errorf("cell interval: %w", err)
	}
	if c.MaxEvents < 1 || c.EventQueue < 1 || !filepath.IsAbs(c.CountersOut) {
		return fmt.Errorf("invalid event bounds or counters path")
	}
	return nil
}
