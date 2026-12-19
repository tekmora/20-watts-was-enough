package runner

import (
	"flag"
	"fmt"
	"io"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/weights"
)

// Command selects one R37 executable's exact flag vocabulary.
type Command string

const (
	ReplicaCommand    Command = "c001-replica"    // ReplicaCommand owns placement and election.
	AgentCommand      Command = "c001-agent"      // AgentCommand owns a fourth of the nodes.
	AggregatorCommand Command = "c001-aggregator" // AggregatorCommand owns A4 reports.
)

// Config holds validated flags only; parsing creates no sockets or API clients.
type Config struct {
	Command                      Command         // Executable name.
	Arm                          string          // Canonical arm name.
	Kind                         driver.Arm      // Driver arm selector.
	CellStart, CellDeadline      time.Time       // Absolute cell interval.
	IdleTimeout                  time.Duration   // Wire idle bound.
	MaxEvents, EventQueue        int             // Driver and producer bounds.
	CountersMaxBytes             int             // R38 maximum encoded counters size, including newline.
	RehashLogMax                 int             // R38 maximum replica rehash entries.
	CountersOut                  string          // Absolute exclusive-create output path.
	Kubeconfig                   string          // Explicit API client configuration.
	Nodes, Replicas, Index       int             // Frozen cell dimensions and zero-based identity.
	APIRequestTimeout            time.Duration   // Informer LIST/sync deadline.
	Agents                       []string        // Four positional agent destinations, replica only.
	Aggregator                   string          // A4 upstream destination.
	RequestTimeout               time.Duration   // Binding and RPC reply deadline.
	Workers, MaxPods             int             // API concurrency and retained UID bounds.
	Seed                         uint64          // Parsed before checking uint32 representability.
	Phase                        string          // Random stream phase.
	TraceID                      uint64          // Canonical stream trace identity.
	Scenario                     int             // Canonical stream scenario index.
	Cp, Np                       float64         // Ranked sampling fractions.
	Classes                      []res.Resources // Frozen A4 mixture order.
	Epoch                        uint64          // A4 reporter lifetime.
	Weights                      weights.Params  // A3/A3f reinforcement parameters.
	Listen                       string          // Agent control port.
	ListenReplicas, ListenAgents string          // Distinct aggregator report ports.
}
type rawFlags struct{ start, deadline, agents, classes string }

// Parse validates every required and misapplied flag before any I/O is possible.
func Parse(command Command, args []string) (Config, error) {
	c := Config{Command: command}
	raw := rawFlags{}
	fs := flag.NewFlagSet(string(command), flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	if err := defineFlags(fs, &c, &raw); err != nil {
		return c, fmt.Errorf("runner flags: %w", err)
	}
	if len(args) > 128 {
		return c, fmt.Errorf("runner flags: argument bound exceeded")
	}
	if err := fs.Parse(args); err != nil {
		return c, fmt.Errorf("runner flags parse: %w", err)
	}
	if fs.NArg() != 0 {
		return c, fmt.Errorf("runner flags: positional arguments refused")
	}
	if err := validateFlags(fs, &c, raw); err != nil {
		return c, fmt.Errorf("runner flags validate: %w", err)
	}
	return c, nil
}
func defineFlags(fs *flag.FlagSet, c *Config, r *rawFlags) error {
	commonFlags(fs, c, r)
	switch c.Command {
	case ReplicaCommand:
		kubeFlags(fs, c)
		replicaFlags(fs, c, r)
	case AgentCommand:
		kubeFlags(fs, c)
		fs.IntVar(&c.Index, "index", 0, "zero-based agent index")
		fs.StringVar(&c.Listen, "listen", "", "loopback control address")
		contextFlags(fs, c, r)
	case AggregatorCommand:
		fs.StringVar(&c.ListenReplicas, "listen-replicas", "", "replica report address")
		fs.StringVar(&c.ListenAgents, "listen-agents", "", "agent report address")
		fs.StringVar(&r.classes, "classes", "", "ordered cpu_m:memory_Mi classes")
	default:
		return fmt.Errorf("unknown command %q", c.Command)
	}
	return nil
}
func commonFlags(fs *flag.FlagSet, c *Config, r *rawFlags) {
	fs.StringVar(&c.Arm, "arm", "", "candidate arm")
	fs.StringVar(&r.start, "cell-start", "", "RFC3339 start")
	fs.StringVar(&r.deadline, "cell-deadline", "", "RFC3339 deadline")
	fs.DurationVar(&c.IdleTimeout, "idle-timeout", 0, "wire idle deadline")
	fs.IntVar(&c.MaxEvents, "max-events", 0, "event bound")
	fs.IntVar(&c.EventQueue, "event-queue", 0, "producer capacity")
	fs.IntVar(&c.CountersMaxBytes, "counters-max-bytes", 0, "encoded counters byte cap (1..1048576)")
	fs.StringVar(&c.CountersOut, "counters-out", "", "exclusive absolute counters path")
}
func kubeFlags(fs *flag.FlagSet, c *Config) {
	fs.StringVar(&c.Kubeconfig, "kubeconfig", "", "explicit kubeconfig path")
	fs.IntVar(&c.Nodes, "nodes", 0, "cell node count")
	fs.IntVar(&c.Replicas, "replicas", 0, "cell replica count")
	fs.DurationVar(&c.APIRequestTimeout, "api-request-timeout", 0, "LIST deadline")
}
func contextFlags(fs *flag.FlagSet, c *Config, r *rawFlags) {
	fs.StringVar(&c.Aggregator, "aggregator", "", "A4 upstream loopback address")
	fs.StringVar(&r.classes, "classes", "", "ordered cpu_m:memory_Mi classes")
	fs.Uint64Var(&c.Epoch, "epoch", 0, "A4 reporter lifetime")
}
func replicaFlags(fs *flag.FlagSet, c *Config, r *rawFlags) {
	fs.IntVar(&c.RehashLogMax, "rehash-log-max", 0, "rehash evidence cap (1..4096)")
	fs.IntVar(&c.Index, "index", 0, "zero-based replica lease index")
	fs.StringVar(&r.agents, "agents", "", "four positional loopback destinations")
	fs.DurationVar(&c.RequestTimeout, "request-timeout", 0, "Binding and RPC reply deadline")
	fs.IntVar(&c.Workers, "workers", 0, "API concurrency")
	fs.IntVar(&c.MaxPods, "max-pods", 0, "tracked UID bound")
	fs.Uint64Var(&c.Seed, "seed", 0, "uint32 stream seed")
	fs.StringVar(&c.Phase, "phase", "", "stream phase")
	fs.Uint64Var(&c.TraceID, "trace-id", 0, "stream trace ID")
	fs.IntVar(&c.Scenario, "scenario", 0, "stream scenario index")
	fs.Float64Var(&c.Cp, "cp", 0, "ranked shard fraction")
	fs.Float64Var(&c.Np, "np", 0, "ranked node fraction")
	fs.Float64Var(&c.Weights.Eta, "eta", 0, "reinforcement fraction")
	fs.Float64Var(&c.Weights.Rho, "rho", 0, "decay fraction")
	fs.Float64Var(&c.Weights.WindowS, "window-s", 0, "weight window seconds")
	fs.Float64Var(&c.Weights.W0, "w0", 0, "initial weight")
	fs.Float64Var(&c.Weights.ThetaW, "theta-w", 0, "overlay threshold")
	fs.Float64Var(&c.Weights.WarmupS, "warmup-s", 0, "A3f warmup seconds")
	contextFlags(fs, c, r)
}
