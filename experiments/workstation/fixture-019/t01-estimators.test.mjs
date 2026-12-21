import assert from "node:assert/strict";
import test from "node:test";

import { runFixture019Python } from "./test-helpers.mjs";

test("Acerbi-Tasche ES matches exact hand values for integer, fractional, sub-unit, and tied n*(1-p)", () => {
  const source = String.raw`
import json
import numpy as np
from t01_estimators import acerbi_tasche_es, empirical_var, independent_partition_es, naive_tail_mean

ten = np.arange(1.0, 11.0, dtype=np.float64)
hundred_five = np.arange(1.0, 106.0, dtype=np.float64)
tied = np.array([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 5.0, 5.0, 5.0, 11.0], dtype=np.float64)

print(json.dumps({
    "int_var": empirical_var(ten, 0.80),
    "int_at": acerbi_tasche_es(ten, 0.80),
    "int_part": independent_partition_es(ten, 0.80),
    "int_naive": naive_tail_mean(ten, 0.80),
    "frac_var": empirical_var(ten, 0.85),
    "frac_at": acerbi_tasche_es(ten, 0.85),
    "frac_part": independent_partition_es(ten, 0.85),
    "frac_naive": naive_tail_mean(ten, 0.85),
    "sub_var": empirical_var(ten, 0.95),
    "sub_at": acerbi_tasche_es(ten, 0.95),
    "sub_part": independent_partition_es(ten, 0.95),
    "n105_var": empirical_var(hundred_five, 0.99),
    "n105_at": acerbi_tasche_es(hundred_five, 0.99),
    "n105_part": independent_partition_es(hundred_five, 0.99),
    "n105_naive": naive_tail_mean(hundred_five, 0.99),
    "tied_var": empirical_var(tied, 0.80),
    "tied_at": acerbi_tasche_es(tied, 0.80),
    "tied_part": independent_partition_es(tied, 0.80),
    "tied_naive": naive_tail_mean(tied, 0.80),
}))
`;
  const r = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(r.int_var, 9.0);
  assert.ok(Math.abs(r.int_at - 9.5) <= 1e-15);
  assert.ok(Math.abs(r.int_part - 9.5) <= 1e-15);
  assert.ok(Math.abs(r.int_naive - 9.5) <= 1e-15);

  assert.equal(r.frac_var, 9.0);
  assert.ok(Math.abs(r.frac_at - (29.0 / 3.0)) <= 1e-14);
  assert.ok(Math.abs(r.frac_part - (29.0 / 3.0)) <= 1e-14);
  assert.ok(Math.abs(r.frac_naive - 9.5) <= 1e-15);

  assert.equal(r.sub_var, 10.0);
  assert.ok(Math.abs(r.sub_at - 10.0) <= 1e-15);
  assert.ok(Math.abs(r.sub_part - 10.0) <= 1e-15);

  assert.equal(r.n105_var, 104.0);
  assert.ok(Math.abs(r.n105_at - (110.2 / 1.05)) <= 1e-13);
  assert.ok(Math.abs(r.n105_part - (110.2 / 1.05)) <= 1e-13);
  assert.ok(Math.abs(r.n105_naive - 104.5) <= 1e-14);

  assert.equal(r.tied_var, 5.0);
  assert.ok(Math.abs(r.tied_at - 8.0) <= 1e-15);
  assert.ok(Math.abs(r.tied_part - 8.0) <= 1e-15);
  assert.ok(Math.abs(r.tied_naive - 6.5) <= 1e-15);
});

test("bootstrap order statistic uses zero-based index 1979 (1980th one-based) and width 1979 minus 19", () => {
  const source = String.raw`
import json
import numpy as np
from t01_estimators import bootstrap_interval_stats

rng = np.random.Generator(np.random.PCG64DXSM(42))
perm = rng.permutation(np.arange(1999, dtype=np.float64))
upper, width = bootstrap_interval_stats(perm)
wrong_len_rejected = False
try:
    bootstrap_interval_stats(np.arange(1998, dtype=np.float64))
except ValueError:
    wrong_len_rejected = True

print(json.dumps({"upper": upper, "width": width, "wrong_len_rejected": wrong_len_rejected}))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(result.upper, 1979.0);
  assert.equal(result.width, 1960.0);
  assert.equal(result.wrong_len_rejected, true);
});

test("250-tail-count and 25%-width abstention boundaries trigger on the strict violating side only", () => {
  const source = String.raw`
import json
import numpy as np
from t01_estimators import evaluate_t01_world, score_deployable_arm
from t01_generator import channel_loadings, default_portfolio_weights

tail_249, _ = score_deployable_arm(
    estimate=4.0, upper_bound=4.2, decision_width=0.5, tail_count=249, truth_es_099=4.5
)
tail_250, _ = score_deployable_arm(
    estimate=4.0, upper_bound=4.2, decision_width=0.5, tail_count=250, truth_es_099=4.5
)
width_equal, _ = score_deployable_arm(
    estimate=4.0, upper_bound=4.2, decision_width=1.0, tail_count=300, truth_es_099=6.0
)
width_above, _ = score_deployable_arm(
    estimate=4.0, upper_bound=4.2, decision_width=1.0 + 1e-9, tail_count=300, truth_es_099=6.0
)
zero_est_ok, _ = score_deployable_arm(
    estimate=0.0, upper_bound=0.0, decision_width=0.25e-12, tail_count=300, truth_es_099=4.0
)
zero_est_abstain, _ = score_deployable_arm(
    estimate=0.0, upper_bound=0.0, decision_width=0.26e-12, tail_count=300, truth_es_099=4.0
)

# End-to-end synthetic worlds at n=24900 (tail_count=249 at 0.99) vs n=25000 (tail_count=250)
def tiny_world(n_fit):
    base = np.linspace(0.0, 2.0, n_fit, dtype=np.float64)[:, None]
    fit = np.repeat(base, 32, axis=1)
    ev_base = np.linspace(0.0, 2.0, 1000, dtype=np.float64)[:, None]
    ev = np.repeat(ev_base, 32, axis=1)
    w = default_portfolio_weights()
    return {
        "fitting_losses": fit,
        "evaluation_losses": ev,
        "channel_loadings": channel_loadings().tolist(),
        "parameters": {"pareto_alpha": 3.0},
        "portfolios": {k: v.tolist() for k, v in w.items()},
    }

e2e_249 = evaluate_t01_world(tiny_world(24900), replicate=0, resamples=1999, gaussian_mc_draws=1000)
e2e_250 = evaluate_t01_world(tiny_world(25000), replicate=0, resamples=1999, gaussian_mc_draws=1000)

print(json.dumps({
    "tail_249": tail_249,
    "tail_250": tail_250,
    "width_equal": width_equal,
    "width_above": width_above,
    "zero_est_ok": zero_est_ok,
    "zero_est_abstain": zero_est_abstain,
    "e2e_249_at99": e2e_249["portfolios"]["equal"]["acerbi-tasche-es-099"],
    "e2e_249_at975": e2e_249["portfolios"]["equal"]["acerbi-tasche-es-0975"],
    "e2e_250_at99": e2e_250["portfolios"]["equal"]["acerbi-tasche-es-099"],
}))
`;
  const r = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(r.tail_249.abstained, true);
  assert.equal(r.tail_249.decision, "unsafe");
  assert.equal(r.tail_249.false_unsafe, true);
  assert.equal(r.tail_249.score_assignment, "abstain-unsafe-fallback-plus-charge");
  assert.ok(Math.abs(r.tail_249.scalar_loss - (5.0 + 0.5 + 2.0)) <= 1e-12);

  assert.equal(r.tail_250.abstained, false);
  assert.equal(r.tail_250.decision, "safe");
  assert.equal(r.tail_250.score_assignment, "ordinary");
  assert.ok(Math.abs(r.tail_250.scalar_loss - 0.5) <= 1e-12);

  assert.equal(r.width_equal.abstained, false);
  assert.equal(r.width_equal.decision, "safe");
  assert.equal(r.width_equal.false_safe, true);
  assert.ok(Math.abs(r.width_equal.scalar_loss - 102.0) <= 1e-12);

  assert.equal(r.width_above.abstained, true);
  assert.equal(r.width_above.decision, "unsafe");
  assert.equal(r.width_above.false_safe, false);
  assert.ok(Math.abs(r.width_above.scalar_loss - 4.0) <= 1e-12);

  assert.equal(r.zero_est_ok.abstained, false);
  assert.equal(r.zero_est_abstain.abstained, true);

  assert.equal(r.e2e_249_at99.tail_count, 249);
  assert.equal(r.e2e_249_at99.abstained, true);
  assert.equal(r.e2e_249_at975.tail_count, 623);
  assert.equal(r.e2e_249_at975.abstained, false);
  assert.equal(r.e2e_250_at99.tail_count, 250);
  assert.equal(r.e2e_250_at99.abstained, false);
});

test("ES<VaR, non-finite, weight, and independent-ES hard gates assign L_max=125 and hard_gate_failed", () => {
  const source = String.raw`
import json, math
import t01_estimators
from t01_estimators import evaluate_t01_world, score_deployable_arm
from t01_generator import generate_world, protocol_seed

within_tol, flags_ok = score_deployable_arm(
    estimate=4.0 - 0.5e-12,
    upper_bound=4.5,
    decision_width=0.2,
    tail_count=300,
    truth_es_099=4.2,
    es_var_lower_bound=4.0,
)
violated_es, flags_bad = score_deployable_arm(
    estimate=4.0 - 2.0e-12,
    upper_bound=4.5,
    decision_width=0.2,
    tail_count=300,
    truth_es_099=4.2,
    es_var_lower_bound=4.0,
)
non_finite, _ = score_deployable_arm(
    estimate=math.nan,
    upper_bound=4.5,
    decision_width=0.2,
    tail_count=300,
    truth_es_099=4.2,
)

seed0 = str(protocol_seed("dev", "base", 0))
world = generate_world(seed0)
clean = evaluate_t01_world(world, replicate=0)

bad_weights_world = dict(world)
bad_weights_world["portfolios"] = {
    "equal": world["portfolios"]["equal"],
    "concentrated": [0.50, 0.30, 0.20, 0.10] + [0.0] * 28,
}
bad_weights_eval = evaluate_t01_world(bad_weights_world, replicate=0)

orig_indep = t01_estimators.independent_partition_es
t01_estimators.independent_partition_es = lambda losses, level: orig_indep(losses, level) + 2e-8
try:
    bad_indep_eval = evaluate_t01_world(world, replicate=0)
finally:
    t01_estimators.independent_partition_es = orig_indep

print(json.dumps({
    "within_tol": within_tol,
    "flags_ok": flags_ok,
    "violated_es": violated_es,
    "flags_bad": flags_bad,
    "non_finite": non_finite,
    "clean_status": clean["terminal_status"],
    "clean_checks": clean["checks"],
    "bad_weights_status": bad_weights_eval["terminal_status"],
    "bad_weights_checks": bad_weights_eval["checks"],
    "bad_weights_conc_loss": bad_weights_eval["portfolios"]["concentrated"]["acerbi-tasche-es-099"]["scalar_loss"],
    "bad_indep_status": bad_indep_eval["terminal_status"],
    "bad_indep_agree": bad_indep_eval["checks"]["independent_es_agreement"],
    "bad_indep_loss": bad_indep_eval["portfolios"]["equal"]["mean-variance"]["scalar_loss"],
}))
`;
  const r = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(r.flags_ok.es_ge_var_ok, true);
  assert.equal(r.within_tol.score_assignment, "ordinary");

  assert.equal(r.flags_bad.es_ge_var_ok, false);
  assert.equal(r.violated_es.decision, "hard_gate_failed");
  assert.equal(r.violated_es.scalar_loss, 125.0);
  assert.equal(r.violated_es.score_assignment, "lmax-hard-gate");

  assert.equal(r.non_finite.estimate, null);
  assert.equal(r.non_finite.scalar_loss, 125.0);
  assert.equal(r.non_finite.score_assignment, "lmax-hard-gate");

  assert.equal(r.clean_status, "ok");
  assert.equal(r.clean_checks.independent_es_agreement, true);
  assert.ok(r.clean_checks.independent_es_max_difference <= 1e-9);

  assert.equal(r.bad_weights_status, "hard_gate_failed");
  assert.equal(r.bad_weights_checks.weights_nonnegative_and_unit_sum, false);
  assert.equal(r.bad_weights_conc_loss, 125.0);

  assert.equal(r.bad_indep_status, "hard_gate_failed");
  assert.equal(r.bad_indep_agree, false);
  assert.equal(r.bad_indep_loss, 125.0);
});

test("bootstrap chunk ES equals the sorted Acerbi-Tasche ES when n*(1-p) is fractional", () => {
  const source = String.raw`
import json
import numpy as np
from t01_estimators import _evaluate_bootstrap_chunk, _prepare_gaussian_mc_stream, acerbi_tasche_es

rng = np.random.Generator(np.random.PCG64DXSM(20261219))
samples = rng.standard_normal((16, 1030), dtype=np.float64)
state = _prepare_gaussian_mc_stream(0, draws=1000)
arms, finite_ok, es_ok = _evaluate_bootstrap_chunk(samples, 1.0, state)
diff = 0.0
for level, arm in ((0.975, "acerbi-tasche-es-0975"), (0.99, "acerbi-tasche-es-099")):
    for row in range(samples.shape[0]):
        diff = max(diff, abs(float(arms[arm][row]) - acerbi_tasche_es(samples[row], level)))
print(json.dumps({"diff": diff, "finite_ok": finite_ok, "es_ok": es_ok}))
`;
  const r = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(r.finite_ok, true);
  assert.equal(r.es_ok, true);
  assert.ok(r.diff <= 1e-12, `chunk ES differs from sorted ES by ${r.diff}`);
});
