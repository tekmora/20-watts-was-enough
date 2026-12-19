"""FM-T01 tail-risk estimators, paired bootstrap, independent ES check, and scoring.

Acerbi-Tasche empirical Expected Shortfall (Acerbi & Tasche 2002, Eq. 4.3,
written for upper-tail losses L_(1) <= ... <= L_(n) at confidence level p in (0, 1)):

    k = floor(n * (1 - p)),   theta = n * (1 - p) - k
    VaR_p(L) = L_(floor(n * p) + 1)
    ES_p(L)  = (sum_{r = n - k + 1}^{n} L_(r) + theta * L_(n - k)) / (n * (1 - p))

with exact rational decomposition of n * (1 - p) so decimal levels (0.975, 0.99)
do not suffer binary64 representation drift at integer boundaries, and with
ES_p(L) = L_(n) when n * (1 - p) < 1 (k = 0).

Implementation readings (pending review, not protocol text):
1. Fixed common-jump scenario-stress arm:
   R_hat = mean(L_portfolio) + sum_i w_i * b_i * 4 * (0.01)^(-1 / alpha_regime).
2. Covariance-based Gaussian MC ES 0.99 arm:
   100,000 shared standard-normal draws from PCG64DXSM seeded by low64be of
   SHA256("FM-v1|FM-T01|dev|base|<replicate>|gaussian-mc"), scaled by each
   sample's portfolio mean and sample standard deviation (ddof=1).
3. Decision width for the 25% abstention check:
   1,980th minus 20th sorted bootstrap estimate (one-based; indices 1979 and 19
   zero-based of 1,999 paired resamples), compared against
   0.25 * max(|estimate|, 1e-12) using each arm's own point estimate.
"""

from __future__ import annotations

from fractions import Fraction
import hashlib
import math
import statistics
from typing import Any

import numpy as np

from t01_generator import (
    CHANNELS,
    DEV_PARETO_ALPHA,
    DEV_PARETO_SCALE,
    check_portfolio_weights,
)

T01_ESTIMATORS_VERSION = "fixture-019.fm-t01-estimators.v1"
TAIL_BOOTSTRAP_RESAMPLES = 1_999
UPPER_BOUND_SORTED_INDEX = 1_979
LOWER_WIDTH_SORTED_INDEX = 19
BOOTSTRAP_CHUNK_SIZE = 128
GAUSSIAN_MC_DRAWS = 100_000
SAFETY_LIMIT = 5.0
L_MAX = 125.0
ABSTENTION_CHARGE = 2.0
TAIL_COUNT_FLOOR = 250
RELATIVE_WIDTH_LIMIT = 0.25
GATE_TOLERANCE = 1e-12
INDEPENDENT_ES_TOLERANCE = 1e-9
Z_099 = statistics.NormalDist().inv_cdf(0.99)

DEPLOYABLE_ARM_NAMES = (
    "mean-variance",
    "empirical-var-099",
    "naive-tail-mean-099",
    "acerbi-tasche-es-0975",
    "acerbi-tasche-es-099",
    "gaussian-mc-es-099",
    "scenario-stress",
)
ALL_ARM_NAMES = (*DEPLOYABLE_ARM_NAMES, "oracle-es-099")


def derived_stream_seed(
    replicate: int,
    stream: str,
    *,
    split: str = "dev",
    regime: str = "base",
) -> int:
    """Return low 64 big-endian bits of the FM-T01 auxiliary stream digest."""
    if split != "dev" or regime != "base":
        raise ValueError(f"FM-T01 stream seed refuses split={split!r}, regime={regime!r}")
    if isinstance(replicate, bool) or not isinstance(replicate, int) or replicate < 0:
        raise ValueError("FM-T01 replicate must be a nonnegative integer")
    if stream not in ("tail-bootstrap", "gaussian-mc"):
        raise ValueError(f"unknown FM-T01 auxiliary stream {stream!r}")
    label = f"FM-v1|FM-T01|{split}|{regime}|{replicate}|{stream}"
    digest = hashlib.sha256(label.encode("utf-8")).digest()
    return int.from_bytes(digest[-8:], "big", signed=False)


def _tail_mass_decomposition(n: int, level: float) -> tuple[int, int, float, float]:
    if not isinstance(n, int) or n < 1:
        raise ValueError("sample size n must be a positive integer")
    if not math.isfinite(level) or level <= 0.0 or level >= 1.0:
        raise ValueError("quantile level must lie strictly between 0 and 1")
    p_fraction = Fraction(str(level))
    tail_fraction = Fraction(n) * (Fraction(1) - p_fraction)
    k = int(math.floor(tail_fraction))
    theta = float(tail_fraction - k)
    var_index = int(math.floor(Fraction(n) * p_fraction))
    return var_index, k, theta, float(tail_fraction)


def empirical_var(losses: np.ndarray, level: float) -> float:
    """Return the upper-tail empirical VaR_p = L_(floor(n * p) + 1)."""
    array = np.asarray(losses, dtype=np.float64)
    if array.ndim != 1 or array.size < 1:
        raise ValueError("empirical_var requires a non-empty 1-D array")
    if not bool(np.all(np.isfinite(array))):
        return math.nan
    var_index, _, _, _ = _tail_mass_decomposition(int(array.size), level)
    ordered = np.sort(array, kind="mergesort")
    return float(ordered[var_index])


def effective_tail_count(losses: np.ndarray, var_value: float) -> int:
    """Count observations in losses greater than or equal to var_value."""
    array = np.asarray(losses, dtype=np.float64)
    if not math.isfinite(var_value) or not bool(np.all(np.isfinite(array))):
        return 0
    return int(np.count_nonzero(array >= var_value))


def naive_tail_mean(losses: np.ndarray, level: float = 0.99) -> float:
    """Return the unweighted sample mean of losses at or above empirical VaR_p."""
    array = np.asarray(losses, dtype=np.float64)
    var_value = empirical_var(array, level)
    if not math.isfinite(var_value):
        return math.nan
    tail = array[array >= var_value]
    return float(np.mean(tail)) if tail.size > 0 else math.nan


def acerbi_tasche_es(losses: np.ndarray, level: float) -> float:
    """Return Acerbi-Tasche empirical ES_p with fractional mass at the quantile."""
    array = np.asarray(losses, dtype=np.float64)
    if array.ndim != 1 or array.size < 1:
        raise ValueError("acerbi_tasche_es requires a non-empty 1-D array")
    if not bool(np.all(np.isfinite(array))):
        return math.nan
    n = int(array.size)
    _, k, theta, tail_mass = _tail_mass_decomposition(n, level)
    ordered = np.sort(array, kind="mergesort")
    if k == 0:
        return float(ordered[-1])
    total = float(np.sum(ordered[n - k :]))
    if theta > 0.0:
        total += theta * float(ordered[n - k - 1])
    return float(total / tail_mass)


def independent_partition_es(losses: np.ndarray, level: float) -> float:
    """Independent O(n) ES_p using np.partition on negated losses and math.fsum."""
    array = np.asarray(losses, dtype=np.float64)
    if array.ndim != 1 or array.size < 1:
        raise ValueError("independent_partition_es requires a non-empty 1-D array")
    if not bool(np.all(np.isfinite(array))):
        return math.nan
    negated = -array
    _, k, theta, tail_mass = _tail_mass_decomposition(int(negated.size), level)
    if k == 0:
        return float(-np.partition(negated, 0)[0])
    if theta == 0.0:
        partitioned = np.partition(negated, k - 1)
        return float(-math.fsum(partitioned[:k]) / tail_mass)
    partitioned = np.partition(negated, k)
    tail_sum = -math.fsum(partitioned[:k]) + theta * (-float(partitioned[k]))
    return float(tail_sum / tail_mass)


def bootstrap_interval_stats(
    bootstrap_estimates: np.ndarray,
    *,
    expected_resamples: int = TAIL_BOOTSTRAP_RESAMPLES,
) -> tuple[float, float]:
    """Return (upper_bound, decision_width) from 1,999 bootstrap estimates."""
    array = np.asarray(bootstrap_estimates, dtype=np.float64)
    if array.ndim != 1 or array.size != expected_resamples:
        raise ValueError(f"bootstrap_estimates must be 1-D of length {expected_resamples}")
    if not bool(np.all(np.isfinite(array))):
        return math.nan, math.nan
    ordered = np.sort(array, kind="mergesort")
    upper_bound = float(ordered[UPPER_BOUND_SORTED_INDEX])
    decision_width = float(ordered[UPPER_BOUND_SORTED_INDEX] - ordered[LOWER_WIDTH_SORTED_INDEX])
    return upper_bound, decision_width


def _hard_gate_failed_arm(
    estimate: float,
    upper_bound: float,
    decision_width: float,
    tail_count: int,
    truth_es_099: float,
) -> dict[str, Any]:
    finite_est = math.isfinite(estimate)
    finite_truth = math.isfinite(truth_es_099)
    return {
        "estimate": float(estimate) if finite_est else None,
        "upper_bound": float(upper_bound) if math.isfinite(upper_bound) else None,
        "decision_width": float(decision_width) if math.isfinite(decision_width) else None,
        "tail_count": int(tail_count),
        "abstained": False,
        "decision": "hard_gate_failed",
        "false_safe": True,
        "false_unsafe": False,
        "abs_error": abs(float(estimate) - float(truth_es_099)) if (finite_est and finite_truth) else None,
        "scalar_loss": L_MAX,
        "score_assignment": "lmax-hard-gate",
    }


def _are_arm_scalars_finite(
    estimate: float,
    upper_bound: float,
    decision_width: float,
    truth_es_099: float,
    bootstrap_all_finite: bool,
) -> bool:
    scalars_finite = all(
        math.isfinite(val) for val in (estimate, upper_bound, decision_width, truth_es_099)
    )
    return bool(bootstrap_all_finite and scalars_finite and decision_width >= -GATE_TOLERANCE)


def _check_arm_es_ge_var(
    estimate: float,
    finite_ok: bool,
    es_var_lower_bound: float | None,
    bootstrap_es_ge_var_ok: bool,
) -> bool:
    if es_var_lower_bound is None:
        return bool(bootstrap_es_ge_var_ok)
    if not finite_ok or not math.isfinite(es_var_lower_bound):
        return False
    return bool(
        bootstrap_es_ge_var_ok and (float(estimate) + GATE_TOLERANCE >= float(es_var_lower_bound))
    )


def _build_scored_arm(
    estimate: float,
    upper_bound: float,
    decision_width: float,
    tail_count: int,
    truth_es_099: float,
) -> dict[str, Any]:
    width_limit = RELATIVE_WIDTH_LIMIT * max(abs(float(estimate)), GATE_TOLERANCE)
    abstained = bool(int(tail_count) < TAIL_COUNT_FLOOR or float(decision_width) > width_limit)
    is_safe = (not abstained) and (float(upper_bound) <= SAFETY_LIMIT)
    decision = "safe" if is_safe else "unsafe"
    false_safe = bool(is_safe and float(truth_es_099) > SAFETY_LIMIT)
    false_unsafe = bool((not is_safe) and float(truth_es_099) <= SAFETY_LIMIT)
    abs_error = abs(float(estimate) - float(truth_es_099))
    base_loss = 100.0 * float(false_safe) + 5.0 * float(false_unsafe) + min(20.0, abs_error)
    charge = ABSTENTION_CHARGE if abstained else 0.0
    assignment = "abstain-unsafe-fallback-plus-charge" if abstained else "ordinary"
    return {
        "estimate": float(estimate),
        "upper_bound": float(upper_bound),
        "decision_width": float(decision_width),
        "tail_count": int(tail_count),
        "abstained": abstained,
        "decision": decision,
        "false_safe": false_safe,
        "false_unsafe": false_unsafe,
        "abs_error": abs_error,
        "scalar_loss": min(L_MAX, base_loss + charge),
        "score_assignment": assignment,
    }


def score_deployable_arm(
    *,
    estimate: float,
    upper_bound: float,
    decision_width: float,
    tail_count: int,
    truth_es_099: float,
    weights_ok: bool = True,
    es_var_lower_bound: float | None = None,
    bootstrap_es_ge_var_ok: bool = True,
    bootstrap_all_finite: bool = True,
) -> tuple[dict[str, Any], dict[str, bool]]:
    """Score one deployable FM-T01 arm with hard gates and abstention fallback."""
    finite_ok = _are_arm_scalars_finite(
        estimate, upper_bound, decision_width, truth_es_099, bootstrap_all_finite
    )
    es_ge_var_ok = _check_arm_es_ge_var(
        estimate, finite_ok, es_var_lower_bound, bootstrap_es_ge_var_ok
    )
    flags = {
        "weights_ok": bool(weights_ok),
        "finite_ok": finite_ok,
        "es_ge_var_ok": es_ge_var_ok,
    }
    if not all(flags.values()):
        return _hard_gate_failed_arm(
            estimate, upper_bound, decision_width, tail_count, truth_es_099
        ), flags
    return _build_scored_arm(
        estimate, upper_bound, decision_width, tail_count, truth_es_099
    ), flags


def _oracle_arm_record(truth_es_099: float, eval_tail_count: int, finite_truth: bool) -> dict[str, Any]:
    return {
        "estimate": float(truth_es_099) if finite_truth else None,
        "upper_bound": None,
        "decision_width": None,
        "tail_count": int(eval_tail_count),
        "abstained": False,
        "decision": "oracle-excluded",
        "false_safe": None,
        "false_unsafe": None,
        "abs_error": 0.0 if finite_truth else None,
        "scalar_loss": None,
        "score_assignment": "oracle-ceiling-excluded",
    }


def _prepare_gaussian_mc_stream(replicate: int, draws: int = GAUSSIAN_MC_DRAWS) -> dict[str, Any]:
    seed_int = derived_stream_seed(replicate, "gaussian-mc")
    rng = np.random.Generator(np.random.PCG64DXSM(seed_int))
    stream = np.ascontiguousarray(rng.standard_normal(draws, dtype=np.float64), dtype="<f8")
    digest = hashlib.sha256(stream.tobytes(order="C")).hexdigest()
    ordered = np.sort(stream.astype(np.float64), kind="mergesort")
    var_index, k, theta, tail_mass = _tail_mass_decomposition(draws, 0.99)
    return {
        "seed_uint64": str(seed_int),
        "sha256": digest,
        "ordered": ordered,
        "var_z": float(ordered[var_index]),
        "k": k,
        "theta": theta,
        "tail_mass": tail_mass,
    }


def _gaussian_mc_es_and_var(
    means: np.ndarray,
    sds: np.ndarray,
    mc_state: dict[str, Any],
) -> tuple[np.ndarray, np.ndarray]:
    ordered = mc_state["ordered"]
    n = int(ordered.size)
    k = int(mc_state["k"])
    theta = float(mc_state["theta"])
    tail_mass = float(mc_state["tail_mass"])
    mc_var = means + sds * float(mc_state["var_z"])
    if k == 0:
        return means + sds * float(ordered[-1]), mc_var
    top_draws = means[:, None] + sds[:, None] * ordered[None, n - k :]
    total = np.sum(top_draws, axis=1)
    if theta > 0.0:
        total = total + theta * (means + sds * float(ordered[n - k - 1]))
    return total / tail_mass, mc_var


def _partition_es_2d(
    partitioned: np.ndarray,
    n: int,
    k: int,
    theta: float,
    tail_mass: float,
) -> np.ndarray:
    if k == 0:
        return partitioned[:, -1].copy()
    total = np.sum(partitioned[:, n - k :], axis=1)
    if theta > 0.0:
        total = total + theta * partitioned[:, n - k - 1]
    return total / tail_mass


def _evaluate_bootstrap_chunk(
    samples: np.ndarray,
    jump_shock: float,
    mc_state: dict[str, Any],
) -> tuple[dict[str, np.ndarray], bool, bool]:
    chunk_count, n = samples.shape
    if not bool(np.all(np.isfinite(samples))):
        nan_vec = np.full(chunk_count, math.nan, dtype=np.float64)
        return {name: nan_vec.copy() for name in DEPLOYABLE_ARM_NAMES}, False, False
    idx_975, k_975, theta_975, mass_975 = _tail_mass_decomposition(n, 0.975)
    idx_99, k_99, theta_99, mass_99 = _tail_mass_decomposition(n, 0.99)
    pivots = {idx_975, idx_99}
    if k_975 > 0:
        pivots.add(n - k_975)
    if k_99 > 0:
        pivots.add(n - k_99)
    part = np.partition(samples, kth=tuple(sorted(pivots)), axis=1)
    var_0975 = part[:, idx_975].copy()
    var_099 = part[:, idx_99].copy()
    es_0975 = _partition_es_2d(part, n, k_975, theta_975, mass_975)
    es_099 = _partition_es_2d(part, n, k_99, theta_99, mass_99)
    tail_mask = samples >= var_099[:, None]
    naive_099 = np.sum(np.where(tail_mask, samples, 0.0), axis=1) / np.sum(tail_mask, axis=1)
    means = np.mean(samples, axis=1)
    sds = np.std(samples, axis=1, ddof=1)
    gmc_099, gmc_var_099 = _gaussian_mc_es_and_var(means, sds, mc_state)
    arms = {
        "mean-variance": means + Z_099 * sds,
        "empirical-var-099": var_099,
        "naive-tail-mean-099": naive_099,
        "acerbi-tasche-es-0975": es_0975,
        "acerbi-tasche-es-099": es_099,
        "gaussian-mc-es-099": gmc_099,
        "scenario-stress": means + jump_shock,
    }
    finite_ok = all(bool(np.all(np.isfinite(values))) for values in arms.values())
    es_ge_var_ok = bool(
        finite_ok
        and np.all(naive_099 + GATE_TOLERANCE >= var_099)
        and np.all(es_0975 + GATE_TOLERANCE >= var_0975)
        and np.all(es_099 + GATE_TOLERANCE >= var_099)
        and np.all(gmc_099 + GATE_TOLERANCE >= gmc_var_099)
    )
    return arms, finite_ok, es_ge_var_ok


def _point_estimates(
    fitting_portfolio: np.ndarray,
    jump_shock: float,
    mc_state: dict[str, Any],
) -> dict[str, Any]:
    mean_val = float(np.mean(fitting_portfolio))
    sd_val = float(np.std(fitting_portfolio, ddof=1))
    var_0975 = empirical_var(fitting_portfolio, 0.975)
    var_099 = empirical_var(fitting_portfolio, 0.99)
    gmc_es_arr, gmc_var_arr = _gaussian_mc_es_and_var(
        np.array([mean_val], dtype=np.float64),
        np.array([sd_val], dtype=np.float64),
        mc_state,
    )
    return {
        "estimates": {
            "mean-variance": mean_val + Z_099 * sd_val,
            "empirical-var-099": var_099,
            "naive-tail-mean-099": naive_tail_mean(fitting_portfolio, 0.99),
            "acerbi-tasche-es-0975": acerbi_tasche_es(fitting_portfolio, 0.975),
            "acerbi-tasche-es-099": acerbi_tasche_es(fitting_portfolio, 0.99),
            "gaussian-mc-es-099": float(gmc_es_arr[0]),
            "scenario-stress": mean_val + jump_shock,
        },
        "es_var_bounds": {
            "mean-variance": None,
            "empirical-var-099": None,
            "naive-tail-mean-099": var_099,
            "acerbi-tasche-es-0975": var_0975,
            "acerbi-tasche-es-099": var_099,
            "gaussian-mc-es-099": float(gmc_var_arr[0]),
            "scenario-stress": None,
        },
        "tail_counts": {
            "acerbi-tasche-es-0975": effective_tail_count(fitting_portfolio, var_0975),
            "default_099": effective_tail_count(fitting_portfolio, var_099),
        },
    }


def _truth_and_independent_check(
    fitting_portfolio: np.ndarray,
    evaluation_portfolio: np.ndarray,
) -> tuple[dict[str, float], int, bool, bool, float]:
    truth = {
        "es_0975": acerbi_tasche_es(evaluation_portfolio, 0.975),
        "es_099": acerbi_tasche_es(evaluation_portfolio, 0.99),
        "var_0975": empirical_var(evaluation_portfolio, 0.975),
        "var_099": empirical_var(evaluation_portfolio, 0.99),
    }
    finite_truth = all(math.isfinite(val) for val in truth.values())
    truth_es_ge_var = bool(
        finite_truth
        and truth["es_0975"] + GATE_TOLERANCE >= truth["var_0975"]
        and truth["es_099"] + GATE_TOLERANCE >= truth["var_099"]
    )
    comparisons = [
        (acerbi_tasche_es(fitting_portfolio, 0.975), independent_partition_es(fitting_portfolio, 0.975)),
        (acerbi_tasche_es(fitting_portfolio, 0.99), independent_partition_es(fitting_portfolio, 0.99)),
        (truth["es_0975"], independent_partition_es(evaluation_portfolio, 0.975)),
        (truth["es_099"], independent_partition_es(evaluation_portfolio, 0.99)),
    ]
    if not all(math.isfinite(left) and math.isfinite(right) for left, right in comparisons):
        return truth, 0, finite_truth, False, math.inf
    max_diff = max(abs(left - right) for left, right in comparisons)
    eval_tail_count = effective_tail_count(evaluation_portfolio, truth["var_099"])
    return truth, eval_tail_count, finite_truth, truth_es_ge_var, float(max_diff)


def _accumulate_bootstrap_chunk(
    indices: np.ndarray,
    portfolio_series: dict[str, np.ndarray],
    jump_shocks: dict[str, float],
    mc_state: dict[str, Any],
    collected: dict[str, dict[str, list[np.ndarray]]],
    boot_finite: dict[str, bool],
    boot_es_ge_var: dict[str, bool],
) -> None:
    for pname, series in portfolio_series.items():
        chunk_arms, f_ok, ev_ok = _evaluate_bootstrap_chunk(
            series[indices], jump_shocks[pname], mc_state
        )
        boot_finite[pname] = bool(boot_finite[pname] and f_ok)
        boot_es_ge_var[pname] = bool(boot_es_ge_var[pname] and ev_ok)
        for arm, values in chunk_arms.items():
            collected[pname][arm].append(values)


def _merge_collected_chunks(
    collected: dict[str, dict[str, list[np.ndarray]]],
) -> dict[str, dict[str, np.ndarray]]:
    merged: dict[str, dict[str, np.ndarray]] = {}
    for pname, arms in collected.items():
        merged[pname] = {arm: np.concatenate(chunks) for arm, chunks in arms.items()}
    return merged


def _run_shared_bootstrap(
    portfolio_series: dict[str, np.ndarray],
    jump_shocks: dict[str, float],
    mc_state: dict[str, Any],
    replicate: int,
    resamples: int,
) -> dict[str, Any]:
    n = int(next(iter(portfolio_series.values())).size)
    seed_int = derived_stream_seed(replicate, "tail-bootstrap")
    boot_rng = np.random.Generator(np.random.PCG64DXSM(seed_int))
    index_hasher = hashlib.sha256()
    collected: dict[str, dict[str, list[np.ndarray]]] = {}
    boot_finite: dict[str, bool] = {}
    boot_es_ge_var: dict[str, bool] = {}
    for pname in portfolio_series:
        collected[pname] = {arm: [] for arm in DEPLOYABLE_ARM_NAMES}
        boot_finite[pname] = True
        boot_es_ge_var[pname] = True
    num_chunks = (resamples + BOOTSTRAP_CHUNK_SIZE - 1) // BOOTSTRAP_CHUNK_SIZE
    for chunk_index in range(num_chunks):
        start = chunk_index * BOOTSTRAP_CHUNK_SIZE
        count = min(BOOTSTRAP_CHUNK_SIZE, resamples - start)
        indices = boot_rng.integers(0, n, size=(count, n), dtype=np.uint32)
        index_hasher.update(indices.astype("<u4", copy=False).tobytes(order="C"))
        _accumulate_bootstrap_chunk(
            indices, portfolio_series, jump_shocks, mc_state,
            collected, boot_finite, boot_es_ge_var,
        )
    return {
        "seed_uint64": str(seed_int),
        "indices_sha256": index_hasher.hexdigest(),
        "bootstrap_arms": _merge_collected_chunks(collected),
        "boot_finite": boot_finite,
        "boot_es_ge_var": boot_es_ge_var,
    }


def _assemble_portfolio_arms(
    point: dict[str, Any],
    boot_arms: dict[str, np.ndarray],
    *,
    truth_es_099: float,
    eval_tail_count: int,
    finite_truth: bool,
    weights_ok: bool,
    boot_finite: bool,
    boot_es_ge_var: bool,
    resamples: int,
) -> tuple[dict[str, dict[str, Any]], bool, bool]:
    arms_out: dict[str, dict[str, Any]] = {}
    all_finite = finite_truth and boot_finite
    all_es_ge_var = boot_es_ge_var
    for arm in DEPLOYABLE_ARM_NAMES:
        upper_bound, width = bootstrap_interval_stats(
            boot_arms[arm], expected_resamples=resamples
        )
        tail_count = (
            point["tail_counts"]["acerbi-tasche-es-0975"]
            if arm == "acerbi-tasche-es-0975"
            else point["tail_counts"]["default_099"]
        )
        es_bound = point["es_var_bounds"][arm]
        scored, flags = score_deployable_arm(
            estimate=point["estimates"][arm],
            upper_bound=upper_bound,
            decision_width=width,
            tail_count=tail_count,
            truth_es_099=truth_es_099,
            weights_ok=weights_ok,
            es_var_lower_bound=es_bound,
            bootstrap_es_ge_var_ok=(boot_es_ge_var if es_bound is not None else True),
            bootstrap_all_finite=boot_finite,
        )
        arms_out[arm] = scored
        all_finite = bool(all_finite and flags["finite_ok"])
        all_es_ge_var = bool(all_es_ge_var and flags["es_ge_var_ok"])
    arms_out["oracle-es-099"] = _oracle_arm_record(truth_es_099, eval_tail_count, finite_truth)
    return arms_out, all_finite, all_es_ge_var


def _mark_portfolios_hard_gate_failed(
    portfolios_out: dict[str, dict[str, dict[str, Any]]],
    truth_out: dict[str, dict[str, float | None]],
) -> None:
    for name, arms in portfolios_out.items():
        truth_es = truth_out[name]["es_099"]
        truth_val = truth_es if truth_es is not None else math.nan
        for arm in DEPLOYABLE_ARM_NAMES:
            entry = arms[arm]
            arms[arm] = _hard_gate_failed_arm(
                entry["estimate"] if entry["estimate"] is not None else math.nan,
                entry["upper_bound"] if entry["upper_bound"] is not None else math.nan,
                entry["decision_width"] if entry["decision_width"] is not None else math.nan,
                entry["tail_count"],
                truth_val,
            )


def _score_portfolios(
    fitting_series: dict[str, np.ndarray],
    eval_series: dict[str, np.ndarray],
    jump_shocks: dict[str, float],
    weights_valid: dict[str, bool],
    mc_state: dict[str, Any],
    boot_state: dict[str, Any],
    resamples: int,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    truth_out: dict[str, dict[str, float | None]] = {}
    portfolios_out: dict[str, dict[str, dict[str, Any]]] = {}
    all_finite_ok = True
    all_es_ge_var_ok = True
    max_es_diff = 0.0
    for name in ("equal", "concentrated"):
        truth_raw, eval_tc, f_truth, t_es_var, p_diff = _truth_and_independent_check(
            fitting_series[name], eval_series[name]
        )
        truth_out[name] = {
            key: (float(val) if math.isfinite(val) else None)
            for key, val in truth_raw.items()
        }
        point = _point_estimates(fitting_series[name], jump_shocks[name], mc_state)
        arms_out, p_finite, p_es_var = _assemble_portfolio_arms(
            point,
            boot_state["bootstrap_arms"][name],
            truth_es_099=truth_raw["es_099"],
            eval_tail_count=eval_tc,
            finite_truth=f_truth,
            weights_ok=weights_valid[name],
            boot_finite=boot_state["boot_finite"][name],
            boot_es_ge_var=boot_state["boot_es_ge_var"][name],
            resamples=resamples,
        )
        portfolios_out[name] = arms_out
        all_finite_ok = bool(all_finite_ok and p_finite)
        all_es_ge_var_ok = bool(all_es_ge_var_ok and t_es_var and p_es_var)
        max_es_diff = max(max_es_diff, p_diff)
    indep_finite = math.isfinite(max_es_diff)
    indep_agree = bool(indep_finite and max_es_diff <= INDEPENDENT_ES_TOLERANCE)
    if not indep_agree:
        _mark_portfolios_hard_gate_failed(portfolios_out, truth_out)
    checks = {
        "weights_nonnegative_and_unit_sum": all(weights_valid.values()),
        "es_at_least_var": bool(all_es_ge_var_ok),
        "finite_estimates": bool(all_finite_ok),
        "independent_es_agreement": indep_agree,
        "independent_es_max_difference": float(max_es_diff) if indep_finite else None,
    }
    return truth_out, portfolios_out, checks


def _extract_portfolio_inputs(
    world: dict[str, Any],
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray], dict[str, float], dict[str, bool]]:
    fitting = np.asarray(world["fitting_losses"], dtype=np.float64)
    evaluation = np.asarray(world["evaluation_losses"], dtype=np.float64)
    loadings = np.asarray(world["channel_loadings"], dtype=np.float64)
    alpha_regime = float(world["parameters"]["pareto_alpha"])
    valid_shapes = (
        fitting.ndim == 2
        and evaluation.ndim == 2
        and fitting.shape[1] == CHANNELS
        and evaluation.shape[1] == CHANNELS
    )
    if not valid_shapes:
        raise ValueError("FM-T01 world loss matrices must have shape (rows, 32)")
    shock_factor = DEV_PARETO_SCALE * (0.01 ** (-1.0 / alpha_regime))
    fitting_series: dict[str, np.ndarray] = {}
    eval_series: dict[str, np.ndarray] = {}
    jump_shocks: dict[str, float] = {}
    weights_valid: dict[str, bool] = {}
    for name in ("equal", "concentrated"):
        weights = np.asarray(world["portfolios"][name], dtype=np.float64)
        weights_valid[name] = check_portfolio_weights(weights)
        fitting_series[name] = fitting @ weights
        eval_series[name] = evaluation @ weights
        jump_shocks[name] = float(np.dot(weights, loadings) * shock_factor)
    return fitting_series, eval_series, jump_shocks, weights_valid


def evaluate_t01_world(
    world: dict[str, Any],
    *,
    replicate: int,
    resamples: int = TAIL_BOOTSTRAP_RESAMPLES,
    gaussian_mc_draws: int = GAUSSIAN_MC_DRAWS,
) -> dict[str, Any]:
    """Evaluate all FM-T01 arms, truth, checks, and shared bootstrap on world."""
    fitting_series, eval_series, jump_shocks, weights_valid = _extract_portfolio_inputs(world)
    mc_state = _prepare_gaussian_mc_stream(replicate, draws=gaussian_mc_draws)
    boot_state = _run_shared_bootstrap(
        fitting_series, jump_shocks, mc_state, replicate, resamples
    )
    truth_out, portfolios_out, checks = _score_portfolios(
        fitting_series, eval_series, jump_shocks, weights_valid, mc_state, boot_state, resamples
    )
    all_checks_ok = all((
        checks["weights_nonnegative_and_unit_sum"],
        checks["es_at_least_var"],
        checks["finite_estimates"],
        checks["independent_es_agreement"],
    ))
    return {
        "estimators_version": T01_ESTIMATORS_VERSION,
        "tail_bootstrap_seed_uint64": boot_state["seed_uint64"],
        "tail_bootstrap_indices_sha256": boot_state["indices_sha256"],
        "gaussian_mc_seed_uint64": mc_state["seed_uint64"],
        "gaussian_mc_draws_sha256": mc_state["sha256"],
        "truth": truth_out,
        "portfolios": portfolios_out,
        "checks": checks,
        "terminal_status": "ok" if all_checks_ok else "hard_gate_failed",
    }
