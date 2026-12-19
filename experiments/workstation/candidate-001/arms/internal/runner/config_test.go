package runner

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func flagArgs(command Command, arm string) []string {
	args := strings.Fields("--arm " + arm + " --cell-start 2100-01-01T00:00:00Z --cell-deadline 2100-01-01T00:00:10Z --idle-timeout 10s --max-events 1000 --event-queue 8 --counters-max-bytes 1048576 --counters-out /counters.json")
	if command != AggregatorCommand {
		args = append(args, strings.Fields("--kubeconfig /fixture/config --nodes 200 --replicas 2 --api-request-timeout 1s --index 0")...)
	}
	if command == ReplicaCommand {
		args = append(args, strings.Fields("--agents 127.0.0.1:1,127.0.0.1:2,127.0.0.1:3,127.0.0.1:4 --request-timeout 1s --workers 2 --rehash-log-max 64 --max-pods 10 --seed 0 --phase development --trace-id 1 --scenario 0")...)
		switch arm {
		case "A2", "A4", "A4-noctx", "A4-nogate":
			args = append(args, "--cp", "0.5", "--np", "0.04")
		case "A3", "A3f":
			args = append(args, strings.Fields("--eta 0.2 --rho 0.1 --window-s 1 --w0 0.5 --theta-w 0.3 --warmup-s 0")...)
		}
	}
	if command == AgentCommand {
		args = append(args, "--listen", "127.0.0.1:0")
	}
	if command == AggregatorCommand {
		args = append(args, "--listen-replicas", "127.0.0.1:1", "--listen-agents", "127.0.0.1:2")
	}
	if strings.HasPrefix(arm, "A4") {
		args = append(args, "--classes", "1:1,2:2")
		if command != AggregatorCommand {
			args = append(args, "--aggregator", "127.0.0.1:5", "--epoch", "0")
		}
	}
	return args
}
func replaceFlag(args []string, name, value string) []string {
	args = slices.Clone(args)
	for i := 0; i < len(args); i += 2 {
		if args[i] == "--"+name {
			args[i+1] = value
			return args
		}
	}
	return append(args, "--"+name, value)
}
func TestRequiredFlagsAllCommands(t *testing.T) {
	for _, command := range []Command{ReplicaCommand, AgentCommand, AggregatorCommand} {
		for _, arm := range []string{"A1", "A2", "A3", "A3f", "A4", "A4-noctx", "A4-nogate"} {
			if command == AggregatorCommand && !strings.HasPrefix(arm, "A4") {
				continue
			}
			t.Run(string(command)+"/"+arm, func(t *testing.T) {
				args := flagArgs(command, arm)
				c, err := Parse(command, args)
				require(t, err == nil && c.Arm == arm, "valid configuration: %v", err)
				for i := 0; i < len(args); i += 2 {
					t.Run("missing_"+args[i][2:], func(t *testing.T) {
						missing := append(slices.Clone(args[:i]), args[i+2:]...)
						_, err := Parse(command, missing)
						require(t, err != nil, "required %s accepted as absent", args[i])
					})
				}
			})
		}
	}
}
func TestFlagDeadlineBoundaries(t *testing.T) {
	cases := []struct {
		name, deadline string
		bad            bool
	}{
		{"exact", "2100-01-01T00:00:10Z", false},
		{"one_ns_more", "2100-01-01T00:00:10.000000001Z", true},
		{"equal_start", "2100-01-01T00:00:00Z", true},
		{"before_start", "2099-12-31T23:59:59Z", true},
		{"missing_offset", "2100-01-01T00:00:01", true},
	}
	for _, command := range []Command{ReplicaCommand, AgentCommand, AggregatorCommand} {
		for _, tc := range cases {
			t.Run(string(command)+"/"+tc.name, func(t *testing.T) {
				args := replaceFlag(flagArgs(command, "A4"), "cell-deadline", tc.deadline)
				_, err := Parse(command, args)
				require(t, (err != nil) == tc.bad, "deadline %s: %v", tc.deadline, err)
			})
		}
	}
}
func TestMisappliedFlagsAllCommands(t *testing.T) {
	vocabulary := []string{"aggregator", "classes", "epoch", "cp", "np", "eta", "rho", "window-s", "w0", "theta-w", "warmup-s", "kubeconfig", "nodes", "replicas", "api-request-timeout", "index", "agents", "request-timeout", "workers", "max-pods", "seed", "phase", "trace-id", "scenario", "listen", "listen-replicas", "listen-agents"}
	for _, command := range []Command{ReplicaCommand, AgentCommand, AggregatorCommand} {
		for _, arm := range []string{"A1", "A2", "A3", "A3f", "A4", "A4-noctx", "A4-nogate"} {
			if command == AggregatorCommand && !strings.HasPrefix(arm, "A4") {
				continue
			}
			args := flagArgs(command, arm)
			for _, flag := range vocabulary {
				if slices.Contains(args, "--"+flag) {
					continue
				}
				t.Run(fmt.Sprintf("%s/%s/%s", command, arm, flag), func(t *testing.T) {
					_, err := Parse(command, append(slices.Clone(args), "--"+flag, "0"))
					require(t, err != nil, "misapplied --%s accepted", flag)
				})
			}
		}
	}
}
func TestReplicaAgentAddressBoundaries(t *testing.T) {
	for _, value := range []string{"127.0.0.1:1,127.0.0.1:2,127.0.0.1:3", "127.0.0.1:1,127.0.0.1:2,127.0.0.1:3,127.0.0.1:4,127.0.0.1:5", "0.0.0.0:1,127.0.0.1:2,127.0.0.1:3,127.0.0.1:4"} {
		t.Run(value, func(t *testing.T) {
			_, err := Parse(ReplicaCommand, replaceFlag(flagArgs(ReplicaCommand, "A1"), "agents", value))
			require(t, err != nil, "bad agents accepted")
		})
	}
}
func TestReplicaFlagBounds(t *testing.T) {
	for _, tc := range []struct{ name, value string }{
		{"max-pods", "1048577"}, {"replicas", "1048577"}, {"index", "2"}, {"seed", "4294967296"}, {"nodes", "1"}, {"workers", "0"}, {"phase", "unknown"}, {"scenario", "10"}, {"request-timeout", "0s"}, {"counters-out", "relative"}, {"idle-timeout", "1h1ns"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse(ReplicaCommand, replaceFlag(flagArgs(ReplicaCommand, "A1"), tc.name, tc.value))
			require(t, err != nil, "invalid --%s accepted", tc.name)
		})
	}
	args := flagArgs(ReplicaCommand, "A1")
	cfg, err := Parse(ReplicaCommand, args)
	require(t, err == nil && cfg.Index == 0 && filepath.IsAbs(cfg.CountersOut) && cfg.CellDeadline.Equal(cfg.CellStart.Add(10*time.Second)), "canonical flag mapping: %+v %v", cfg, err)
}

func TestAggregatorListenAddresses(t *testing.T) {
	for _, tc := range []struct {
		name, address string
		bad           bool
	}{
		{"equal", "127.0.0.1:1", true}, {"different", "127.0.0.1:2", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse(AggregatorCommand, replaceFlag(flagArgs(AggregatorCommand, "A4"), "listen-agents", tc.address))
			require(t, (err != nil) == tc.bad, "listen addresses: %v", err)
		})
	}
}
