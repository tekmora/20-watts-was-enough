package aggregator

import (
	"math/big"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

// Code computes exact R18 thresholds from live reports. Integer accumulators
// have bounded size (class/sender limits plus int64 resources) and cannot wrap.
func (a *Aggregator) Code(now time.Time) scarcity.Code {
	demand, free := a.demand(now), a.free(now)
	return scarcity.Code{CPU: level(&demand[0], &free[0]),
		Mem: level(&demand[1], &free[1]), Slots: level(&demand[2], &free[2])}
}

func (a *Aggregator) demand(now time.Time) [3]big.Int {
	var total [3]big.Int
	// Sender IDs bound reports to sample.MaxNodes; each row has len(classes).
	for _, report := range a.replicas {
		if !live(report.SentAt, now) {
			continue
		}
		for j, count := range report.Pending {
			nu := a.classes[j]
			for k, units := range [3]int64{nu.CPUm, nu.MemMi, nu.Slots} {
				var product big.Int
				product.Mul(big.NewInt(int64(count)), big.NewInt(units))
				total[k].Add(&total[k], &product)
			}
		}
	}
	return total
}

func (a *Aggregator) free(now time.Time) [3]big.Int {
	var total [3]big.Int
	// AgentsPerCell reports, each bounded by ceil(sample.MaxNodes/ShardSize).
	for _, report := range a.agents {
		if !live(report.SentAt, now) {
			continue
		}
		for _, free := range report.Free {
			add(&total, free)
		}
	}
	return total
}

func add(total *[3]big.Int, r res.Resources) {
	for k, units := range [3]int64{r.CPUm, r.MemMi, r.Slots} {
		total[k].Add(&total[k], big.NewInt(units))
	}
}

func level(demand, free *big.Int) uint8 {
	if demand.Sign() == 0 {
		return 0
	}
	if free.Sign() == 0 {
		return 3
	}
	var scaled big.Int
	if scaled.Mul(demand, big.NewInt(4)).Cmp(free) < 0 {
		return 0
	}
	if scaled.Mul(demand, big.NewInt(2)).Cmp(free) < 0 {
		return 1
	}
	if demand.Cmp(free) < 0 {
		return 2
	}
	return 3
}
