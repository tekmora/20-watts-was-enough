package bind

import "fmt"

type Status uint8

const (
	Placed Status = iota + 1
	Retry
	Dropped
	Stopped409
	Parked
	FinishedElsewhere
)

// Decision is shared by both commit paths. Parked never releases a debit.
type Decision struct {
	Status                                                                                Status
	Release, Accepted, APIRejected, AmbiguousElsewhere, AmbiguousUnbound, AmbiguousParked bool
}

// Interpret applies F4/F5 and R5/R7/R12 once per Binding completion.
func Interpret(out Outcome, reconciled ReconcileResult) (Decision, error) {
	switch out.Class {
	case Created:
		return Decision{Status: Placed, Accepted: true}, nil
	case Conflict:
		return Decision{Status: Stopped409, Release: true, APIRejected: true}, nil
	case NotFound:
		return Decision{Status: Dropped, Release: true, APIRejected: true}, nil
	case Rejected:
		if !validRejectedCode(out.Code) {
			return Decision{Status: Parked}, fmt.Errorf("binding interpret: invalid rejected code %d", out.Code)
		}
		return Decision{Status: Retry, Release: true, APIRejected: true}, nil
	case Timeout:
		return reconciledDecision(reconciled)
	default:
		return Decision{Status: Parked}, fmt.Errorf("binding interpret: unknown outcome %d", out.Class)
	}
}

func reconciledDecision(result ReconcileResult) (Decision, error) {
	switch result {
	case BoundHere:
		return Decision{Status: Placed, Accepted: true}, nil
	case BoundElsewhere:
		return Decision{Status: FinishedElsewhere, Release: true, AmbiguousElsewhere: true}, nil
	case Gone:
		return Decision{Status: Dropped, Release: true}, nil
	case Unbound:
		return Decision{Status: Retry, Release: true, AmbiguousUnbound: true}, nil
	case Unresolved:
		return Decision{Status: Parked, AmbiguousParked: true}, nil
	default:
		return Decision{Status: Parked}, fmt.Errorf("binding interpret: unknown reconcile result %d", result)
	}
}

// Counters keeps API rejection counts distinct from agent rejects and cancels.
type Counters struct{ Accepted, APIRejected, AmbiguousElsewhere, AmbiguousUnbound, AmbiguousParked uint64 }

// Record consumes one completion, never an offer or a capacity rejection.
func (c *Counters) Record(d Decision) {
	if d.Accepted {
		c.Accepted++
	}
	if d.APIRejected {
		c.APIRejected++
	}
	if d.AmbiguousElsewhere {
		c.AmbiguousElsewhere++
	}
	if d.AmbiguousUnbound {
		c.AmbiguousUnbound++
	}
	if d.AmbiguousParked {
		c.AmbiguousParked++
	}
}

// Kappa is API-rejected Bindings per 1000 accepted, zero without a denominator.
func (c Counters) Kappa() float64 {
	if c.Accepted == 0 {
		return 0
	}
	return 1000 * float64(c.APIRejected) / float64(c.Accepted)
}

func validRejectedCode(code int) bool {
	return code >= 100 && code <= 599 && code != 201 && code != 409 && code != 404
}
