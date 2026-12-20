"""Deterministic FM-T01 tail-loss world generation using NumPy PCG64DXSM.

Index convention: channels are 1-based i = 1..32 matching FM-T01's "first four
channels" and k(i) = 1 for i <= 16, so b_i = 1 + 0.5 * (i mod 4) yields the
repeating 4-cycle [1.5, 2.0, 2.5, 1.0] across 0-based columns 0..31.

Implementation reading (pending review, not protocol text): within the single
PCG64DXSM stream per replicate, the 30,000-row fitting matrix is drawn before
the 100,000-row evaluation matrix; each stream draws Z_0 (n,), Z_1..Z_32
(n, 32), jump-indicator uniform U_event (n,), and Pareto uniform U = 1 - rng.random(n).
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any

import numpy as np

T01_GENERATOR_VERSION = "fixture-019.fm-t01-generator.v1"
CHANNELS = 32
FITTING_ROWS = 30_000
EVALUATION_ROWS = 100_000
DEV_RHO = 0.15
DEV_JUMP_PROBABILITY = 0.005
DEV_PARETO_ALPHA = 3.0
DEV_PARETO_SCALE = 4.0
WEIGHT_TOLERANCE = 1e-12
UINT64_MAX = (1 << 64) - 1
_ASCII_DECIMAL_SEED_RE = re.compile(r"0|[1-9][0-9]{0,19}", re.ASCII)
GENERATED_ARRAYS_ORDER = (
    "channel_loadings",
    "weights_equal",
    "weights_concentrated",
    "fitting_losses",
    "evaluation_losses",
)


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def channel_loadings() -> np.ndarray:
    """Return b_i = 1 + 0.5 * (i mod 4) for 1-based channel indices i = 1..32."""
    indices_one_based = np.arange(1, CHANNELS + 1, dtype=np.int64)
    values = 1.0 + 0.5 * (indices_one_based % 4).astype(np.float64)
    return np.ascontiguousarray(values, dtype="<f8")


def default_portfolio_weights() -> dict[str, np.ndarray]:
    equal = np.full(CHANNELS, 1.0 / float(CHANNELS), dtype="<f8")
    concentrated = np.zeros(CHANNELS, dtype="<f8")
    concentrated[:4] = np.array([0.40, 0.30, 0.20, 0.10], dtype="<f8")
    return {"equal": equal, "concentrated": concentrated}


def check_portfolio_weights(weights: Any, *, channels: int = CHANNELS) -> bool:
    try:
        array = np.asarray(weights, dtype=np.float64)
    except (TypeError, ValueError):
        return False
    if array.shape != (channels,) or not bool(np.all(np.isfinite(array))):
        return False
    if bool(np.any(array < 0.0)):
        return False
    return abs(float(np.sum(array)) - 1.0) <= WEIGHT_TOLERANCE


def validate_portfolio_weights(weights: Any, *, channels: int = CHANNELS) -> np.ndarray:
    if not check_portfolio_weights(weights, channels=channels):
        raise ValueError(
            "FM-T01 portfolio weights must be finite, nonnegative, length 32, and sum to 1 within 1e-12"
        )
    return np.ascontiguousarray(np.asarray(weights, dtype=np.float64), dtype="<f8").copy()


def protocol_seed(split: str, regime: str, replicate: int) -> int:
    """Return low 64 big-endian bits of SHA256('FM-v1|FM-T01|dev|base|<replicate>')."""
    if split != "dev":
        raise ValueError(f"FM-T01 seed derivation refuses split {split!r}; only 'dev' is permitted")
    if regime != "base":
        raise ValueError(f"FM-T01 seed derivation refuses regime {regime!r}; only 'base' is permitted")
    if isinstance(replicate, bool) or not isinstance(replicate, int) or replicate < 0:
        raise ValueError("FM-T01 replicate must be a nonnegative integer")
    label = f"FM-v1|FM-T01|{split}|{regime}|{replicate}"
    digest = hashlib.sha256(label.encode("utf-8")).digest()
    return int.from_bytes(digest[-8:], "big", signed=False)


def validate_seed(seed: str) -> int:
    if not isinstance(seed, str) or _ASCII_DECIMAL_SEED_RE.fullmatch(seed) is None:
        raise ValueError("FM-T01 seeds must be canonical unsigned decimal strings")
    parsed = int(seed)
    if parsed > UINT64_MAX:
        raise ValueError("FM-T01 seed exceeds uint64")
    return parsed


def _draw_loss_stream(
    rng: np.random.Generator,
    rows: int,
    loadings: np.ndarray,
) -> np.ndarray:
    z0 = rng.standard_normal(rows, dtype=np.float64)
    z_idio = rng.standard_normal((rows, CHANNELS), dtype=np.float64)
    u_event = rng.random(rows, dtype=np.float64)
    u_pareto = 1.0 - rng.random(rows, dtype=np.float64)
    jumps = np.where(
        u_event < DEV_JUMP_PROBABILITY,
        DEV_PARETO_SCALE * np.power(u_pareto, -1.0 / DEV_PARETO_ALPHA),
        0.0,
    )
    losses = (
        math.sqrt(DEV_RHO) * z0[:, None]
        + math.sqrt(1.0 - DEV_RHO) * z_idio
        + jumps[:, None] * loadings[None, :]
    )
    return np.ascontiguousarray(losses, dtype="<f8")


def _hash_generated_arrays(arrays: tuple[np.ndarray, ...]) -> str:
    hasher = hashlib.sha256()
    for array in arrays:
        contiguous = np.ascontiguousarray(array, dtype="<f8")
        hasher.update(contiguous.tobytes(order="C"))
    return hasher.hexdigest()


def _build_world_metadata(
    seed: str,
    loadings: np.ndarray,
    equal_weights: np.ndarray,
    concentrated_weights: np.ndarray,
    generated_sha256: str,
) -> dict[str, Any]:
    return {
        "schema": 1,
        "generator_version": T01_GENERATOR_VERSION,
        "protocol": "FM-T01-tail",
        "split": "development",
        "regime": "base",
        "numpy_version": np.__version__,
        "bit_generator": "PCG64DXSM",
        "seed_uint64": seed,
        "channels": CHANNELS,
        "fitting_rows": FITTING_ROWS,
        "evaluation_rows": EVALUATION_ROWS,
        "parameters": {
            "rho": DEV_RHO,
            "jump_probability": DEV_JUMP_PROBABILITY,
            "pareto_alpha": DEV_PARETO_ALPHA,
            "pareto_scale": DEV_PARETO_SCALE,
        },
        "channel_loadings": loadings.tolist(),
        "portfolios": {
            "equal": equal_weights.tolist(),
            "concentrated": concentrated_weights.tolist(),
        },
        "generated_arrays_order": list(GENERATED_ARRAYS_ORDER),
        "generated_arrays_sha256": generated_sha256,
    }


def generate_world(
    seed: str,
    *,
    split: str = "development",
    regime: str = "base",
) -> dict[str, Any]:
    """Generate the FM-T01 development fitting and evaluation loss streams."""
    if split not in ("development", "dev"):
        raise ValueError(
            f"FM-T01 generator refuses split {split!r}; only development is implemented"
        )
    if regime != "base":
        raise ValueError(
            f"FM-T01 generator refuses regime {regime!r}; only 'base' is implemented"
        )
    seed_value = validate_seed(seed)
    loadings = channel_loadings()
    raw_weights = default_portfolio_weights()
    equal_weights = validate_portfolio_weights(raw_weights["equal"])
    concentrated_weights = validate_portfolio_weights(raw_weights["concentrated"])
    rng = np.random.Generator(np.random.PCG64DXSM(seed_value))
    fitting_losses = _draw_loss_stream(rng, FITTING_ROWS, loadings)
    evaluation_losses = _draw_loss_stream(rng, EVALUATION_ROWS, loadings)
    generated_sha256 = _hash_generated_arrays((
        loadings,
        equal_weights,
        concentrated_weights,
        fitting_losses,
        evaluation_losses,
    ))
    metadata = _build_world_metadata(
        seed, loadings, equal_weights, concentrated_weights, generated_sha256
    )
    return {
        **metadata,
        "world_sha256": sha256_text(canonical_json(metadata)),
        "fitting_losses": fitting_losses,
        "evaluation_losses": evaluation_losses,
    }
