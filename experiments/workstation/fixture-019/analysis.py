"""Frozen statistical primitives for the FM-T02 execution slice."""

from __future__ import annotations

import hashlib
import math
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
from typing import Any

import numpy as np

ANALYSIS_VERSION = "fixture-019.fm-t02-analysis.v2"
EXACT_SIGN_ENUMERATION_MAX_N = 20
_PROC_STATUS_PATH = Path("/proc/self/status")


def _low64(label: str) -> int:
    return int.from_bytes(hashlib.sha256(label.encode("utf-8")).digest()[-8:], "big")


def _finite_vector(values: list[float]) -> np.ndarray:
    array = np.asarray(values, dtype=np.float64)
    if array.ndim != 1 or array.size < 2 or not np.all(np.isfinite(array)):
        raise ValueError("analysis requires at least two finite seed contrasts")
    return array


def _exact_sign_chunk(start: int, count: int, n: int) -> np.ndarray:
    """Return a canonical slice of the 2**n sign assignments.

    Assignment numbers increase from zero and bit zero controls the first
    contrast.  Fixing the order makes both persisted evidence and its digest
    independent of chunk size or platform endianness.
    """

    assignments = np.arange(start, start + count, dtype=np.uint64)[:, None]
    bit_positions = np.arange(n, dtype=np.uint64)[None, :]
    bits = ((assignments >> bit_positions) & np.uint64(1)).astype(np.int8)
    return (bits * 2 - 1).astype(np.int8, copy=False)


def _open_temp_sibling(directory: Path, final_name: str) -> tuple[Any, Path]:
    handle = tempfile.NamedTemporaryFile(
        mode="wb",
        dir=directory,
        prefix=f".{final_name}.",
        suffix=".tmp",
        delete=False,
    )
    return handle, Path(handle.name)


def _cleanup_temp_handle(handle: Any, temp_path: Path) -> None:
    try:
        handle.close()
    except OSError:
        pass
    temp_path.unlink(missing_ok=True)


def _copy_backup_fallback(target: Path, candidate: Path) -> Path | None:
    try:
        fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return None
    os.close(fd)
    try:
        shutil.copy2(target, candidate, follow_symlinks=False)
    except BaseException:
        candidate.unlink(missing_ok=True)
        raise
    return candidate


def _create_hardlink_backup(target: Path) -> Path | None:
    if not target.is_file() or target.is_symlink():
        return None
    for _ in range(16):
        candidate = target.parent / f".{target.name}.{os.urandom(8).hex()}.bak"
        try:
            os.link(target, candidate)
            return candidate
        except FileExistsError:
            continue
        except OSError:
            copied = _copy_backup_fallback(target, candidate)
            if copied is not None:
                return copied
    raise RuntimeError("unable to allocate temporary backup sibling")


def _open_directory_for_fsync(directory: Path) -> int | None:
    # Windows lacks os.O_DIRECTORY and does not expose POSIX directory-fd fsync.
    if not hasattr(os, "O_DIRECTORY"):
        return None
    flags = os.O_RDONLY | os.O_DIRECTORY
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC
    return os.open(directory, flags)


def _prepare_backup_pair(
    sign_final: Path,
    index_final: Path,
) -> tuple[tuple[Path | None, bool], tuple[Path | None, bool]]:
    sign_existed = os.path.lexists(sign_final)
    index_existed = os.path.lexists(index_final)
    sign_backup = _create_hardlink_backup(sign_final)
    try:
        index_backup = _create_hardlink_backup(index_final)
    except BaseException:
        if sign_backup is not None:
            sign_backup.unlink(missing_ok=True)
        raise
    return (sign_backup, sign_existed), (index_backup, index_existed)


def _cleanup_unused_backup(backup: Path | None) -> tuple[str, BaseException] | None:
    if backup is None:
        return None
    try:
        backup.unlink(missing_ok=True)
    except OSError as cleanup_error:
        return (
            f"failed to remove unused backup {backup} ({cleanup_error}); "
            f"backup retained at {backup}",
            cleanup_error,
        )
    return None


def _restore_one_or_describe_failure(
    final_path: Path,
    backup: Path | None,
    existed: bool,
    replaced: bool,
) -> tuple[str, BaseException] | None:
    if not replaced:
        return _cleanup_unused_backup(backup)
    try:
        if backup is not None:
            os.replace(backup, final_path)
        elif not existed:
            final_path.unlink(missing_ok=True)
    except BaseException as restore_error:
        backup_note = (
            f"backup retained at {backup}"
            if backup is not None
            else f"unrestored file at {final_path}"
        )
        return f"failed to restore {final_path} ({restore_error}); {backup_note}", restore_error
    return None


def _rollback_persist_pair(
    entries: tuple[
        tuple[Path, Path | None, bool, bool],
        tuple[Path, Path | None, bool, bool],
    ],
    publish_target: Path,
    publish_error: BaseException,
) -> None:
    failures: list[tuple[str, BaseException]] = []
    for final_path, backup, existed, replaced in entries:
        failure = _restore_one_or_describe_failure(final_path, backup, existed, replaced)
        if failure is not None:
            failures.append(failure)
    if failures:
        details = "; and ".join(text for text, _ in failures)
        raise RuntimeError(
            f"failed to publish {publish_target} ({publish_error}) and {details}"
        ) from failures[0][1]


def _unlink_backups(*backups: Path | None) -> None:
    for backup in backups:
        failure = _cleanup_unused_backup(backup)
        if failure is not None:
            sys.stderr.write(f"{failure[0]}\n")
            sys.stderr.flush()


def _replace_and_sync_pair(
    sign_pair: tuple[Path, Path],
    index_pair: tuple[Path, Path],
    backups: tuple[tuple[Path | None, bool], tuple[Path | None, bool]],
    dir_fd: int | None,
) -> None:
    sign_temp, sign_final = sign_pair
    index_temp, index_final = index_pair
    (sign_backup, sign_existed), (index_backup, index_existed) = backups
    sign_replaced = False
    index_replaced = False
    publish_target = sign_final
    try:
        os.replace(sign_temp, sign_final)
        sign_replaced = True
        publish_target = index_final
        os.replace(index_temp, index_final)
        index_replaced = True
        publish_target = sign_final.parent
        if dir_fd is not None:
            os.fsync(dir_fd)
    except BaseException as publish_error:
        _rollback_persist_pair(
            (
                (sign_final, sign_backup, sign_existed, sign_replaced),
                (index_final, index_backup, index_existed, index_replaced),
            ),
            publish_target,
            publish_error,
        )
        raise


def _publish_persist_pair(
    sign_pair: tuple[Path, Path],
    index_pair: tuple[Path, Path],
) -> None:
    _, sign_final = sign_pair
    _, index_final = index_pair
    dir_fd = _open_directory_for_fsync(sign_final.parent)
    try:
        backups = _prepare_backup_pair(sign_final, index_final)
        _replace_and_sync_pair(sign_pair, index_pair, backups, dir_fd)
    finally:
        if dir_fd is not None:
            os.close(dir_fd)
    _unlink_backups(backups[0][0], backups[1][0])


def _open_persist_files(persist_directory: str | None) -> tuple[Any, Any, Any]:
    if persist_directory is None:
        return None, None, None
    directory = Path(persist_directory)
    directory.mkdir(parents=True, exist_ok=True)
    sign_final = directory / "primary-sign-vectors.i8"
    index_final = directory / "primary-bootstrap-indices.u32le"
    sign_file, sign_temp = _open_temp_sibling(directory, sign_final.name)
    try:
        index_file, index_temp = _open_temp_sibling(directory, index_final.name)
    except BaseException:
        _cleanup_temp_handle(sign_file, sign_temp)
        raise
    staged = ((sign_file, sign_temp, sign_final), (index_file, index_temp, index_final))
    return sign_file, index_file, staged


def _parse_umask_token(token: bytes) -> int | None:
    try:
        mask = int(token, 8)
    except ValueError:
        return None
    return mask if 0 <= mask <= 0o777 else None


def _proc_status_umask() -> int | None:
    try:
        raw_status = _PROC_STATUS_PATH.read_bytes()
    except OSError:
        return None
    for line in raw_status.splitlines():
        if line.startswith(b"Umask:"):
            return _parse_umask_token(line.partition(b":")[2].strip())
    return None


def _current_umask() -> int:
    proc_mask = _proc_status_umask()
    if proc_mask is not None:
        return proc_mask
    previous = os.umask(0o077)
    try:
        return previous
    finally:
        os.umask(previous)


def _existing_regular_file_mode(path: Path) -> int | None:
    try:
        info = os.stat(path, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return stat.S_IMODE(info.st_mode)


def _resolve_publish_modes(
    sign_final: Path,
    index_final: Path,
) -> tuple[int | None, int | None]:
    # Windows lacks os.fchmod; skip mode synchronization on platforms without os.fchmod.
    if not hasattr(os, "fchmod"):
        return None, None
    sign_mode = _existing_regular_file_mode(sign_final)
    index_mode = _existing_regular_file_mode(index_final)
    if sign_mode is None or index_mode is None:
        default_mode = 0o666 & ~_current_umask()
        if sign_mode is None:
            sign_mode = default_mode
        if index_mode is None:
            index_mode = default_mode
    return sign_mode, index_mode


def _sync_and_close_temp(handle: Any, mode: int | None) -> None:
    handle.flush()
    if mode is not None:
        os.fchmod(handle.fileno(), mode)
    os.fsync(handle.fileno())
    handle.close()


def _commit_persist_files(staged: Any) -> None:
    if staged is None:
        return
    sign_entry, index_entry = staged
    sign_mode, index_mode = _resolve_publish_modes(sign_entry[2], index_entry[2])
    _sync_and_close_temp(sign_entry[0], sign_mode)
    _sync_and_close_temp(index_entry[0], index_mode)
    _publish_persist_pair(
        (sign_entry[1], sign_entry[2]),
        (index_entry[1], index_entry[2]),
    )


def _sign_exceedances(
    values: np.ndarray,
    observed: float,
    *,
    assignment_count: int,
    sign_rng: np.random.Generator | None,
    sign_hash: Any,
    sign_file: Any,
) -> int:
    """Count sign assignments whose randomized mean reaches the observed mean."""
    n = int(values.size)
    exceedances = 0
    remaining = assignment_count
    assignment_start = 0
    while remaining:
        count = min(4096, remaining)
        if sign_rng is None:
            signs = _exact_sign_chunk(assignment_start, count, n)
        else:
            signs = sign_rng.integers(0, 2, size=(count, n), dtype=np.int8)
            signs = (signs * 2 - 1).astype(np.int8, copy=False)
        sign_bytes = signs.tobytes(order="C")
        sign_hash.update(sign_bytes)
        if sign_file is not None:
            sign_file.write(sign_bytes)
        randomized_means = np.mean(signs * values[None, :], axis=1)
        exceedances += int(np.count_nonzero(randomized_means >= observed))
        remaining -= count
        assignment_start += count
    return exceedances


def _studentized(samples: np.ndarray, observed: float, n: int) -> np.ndarray:
    means = samples.mean(axis=1)
    deviations = samples.std(axis=1, ddof=1) / math.sqrt(n)
    numerators = means - observed
    statistics = np.empty(samples.shape[0], dtype=np.float64)
    ordinary = deviations > 0.0
    statistics[ordinary] = numerators[ordinary] / deviations[ordinary]
    zero = ~ordinary
    statistics[zero & (numerators > 0.0)] = math.inf
    statistics[zero & (numerators < 0.0)] = -math.inf
    statistics[zero & (numerators == 0.0)] = 0.0
    return statistics


def _bootstrap_t_values(
    values: np.ndarray,
    observed: float,
    *,
    resamples: int,
    bootstrap_rng: np.random.Generator,
    index_hash: Any,
    index_file: Any,
) -> np.ndarray:
    """Return the studentized seed-cluster bootstrap statistics in draw order."""
    n = int(values.size)
    t_values: list[np.ndarray] = []
    remaining = resamples
    while remaining:
        count = min(4096, remaining)
        indices = bootstrap_rng.integers(0, n, size=(count, n), dtype=np.uint32)
        index_bytes = indices.astype("<u4", copy=False).tobytes(order="C")
        index_hash.update(index_bytes)
        if index_file is not None:
            index_file.write(index_bytes)
        t_values.append(_studentized(values[indices], observed, n))
        remaining -= count
    return np.concatenate(t_values)


def _percentile_t_interval(
    t_values: np.ndarray, observed: float, standard_error: float, resamples: int
) -> list[float]:
    ordered = np.sort(t_values)
    lower_index = max(0, math.ceil(0.005 * resamples) - 1)
    upper_index = max(0, math.ceil(0.995 * resamples) - 1)
    q_lower = float(ordered[lower_index])
    q_upper = float(ordered[upper_index])
    if standard_error == 0.0:
        return [observed, observed]
    return [observed - q_upper * standard_error, observed - q_lower * standard_error]


def _validated_analysis_inputs(
    contrasts: list[float], resamples: int, protocol: str
) -> np.ndarray:
    if protocol not in ("FM-T01", "FM-T02"):
        raise ValueError("analysis protocol must be FM-T01 or FM-T02")
    values = _finite_vector(contrasts)
    if not isinstance(resamples, int) or resamples < 100 or resamples > 100_000:
        raise ValueError("resamples must be an integer from 100 through 100000")
    return values


def _resample_hashes_and_statistics(
    values: np.ndarray,
    observed: float,
    *,
    resamples: int,
    label: str,
    protocol: str,
    persist_directory: str | None,
    standard_error: float | None = None,
) -> dict[str, Any]:
    n = int(values.size)
    exact_sign_test = n <= EXACT_SIGN_ENUMERATION_MAX_N
    sign_assignment_count = 1 << n if exact_sign_test else resamples
    sign_rng = None if exact_sign_test else np.random.Generator(
        np.random.PCG64DXSM(_low64(f"FM-v1|{protocol}|{label}|primary-sign"))
    )
    bootstrap_rng = np.random.Generator(
        np.random.PCG64DXSM(_low64(f"FM-v1|{protocol}|{label}|primary-bootstrap"))
    )
    sign_hash = hashlib.sha256()
    index_hash = hashlib.sha256()
    sign_file, index_file, staged = _open_persist_files(persist_directory)
    try:
        exceedances = _sign_exceedances(
            values, observed, assignment_count=sign_assignment_count,
            sign_rng=sign_rng, sign_hash=sign_hash, sign_file=sign_file,
        )
        t_values = _bootstrap_t_values(
            values, observed, resamples=resamples, bootstrap_rng=bootstrap_rng,
            index_hash=index_hash, index_file=index_file,
        )
        if standard_error is not None:
            bounds = _percentile_t_interval(t_values, observed, standard_error, resamples)
            if not all(math.isfinite(bound) for bound in bounds):
                raise ValueError("percentile-t interval is not finite")
        _commit_persist_files(staged)
    except BaseException:
        if staged is not None:
            for handle, temp_path, _ in staged:
                _cleanup_temp_handle(handle, temp_path)
        raise
    return {
        "exact_sign_test": exact_sign_test,
        "sign_assignment_count": sign_assignment_count,
        "exceedances": exceedances,
        "t_values": t_values,
        "sign_hash": sign_hash.hexdigest(),
        "index_hash": index_hash.hexdigest(),
    }


def analyze_contrasts(
    contrasts: list[float],
    *,
    resamples: int,
    label: str,
    persist_directory: str | None = None,
    protocol: str = "FM-T02",
) -> dict[str, Any]:
    values = _validated_analysis_inputs(contrasts, resamples, protocol)
    n = int(values.size)
    observed = float(values.mean())
    standard_error = float(values.std(ddof=1) / math.sqrt(n))
    run = _resample_hashes_and_statistics(
        values, observed, resamples=resamples, label=label,
        protocol=protocol, persist_directory=persist_directory,
        standard_error=standard_error,
    )
    exact_sign_test = run["exact_sign_test"]
    sign_assignment_count = run["sign_assignment_count"]
    interval = _percentile_t_interval(run["t_values"], observed, standard_error, resamples)
    if not all(math.isfinite(bound) for bound in interval):
        raise ValueError("percentile-t interval is not finite")
    sign_randomization_p = (
        run["exceedances"] / sign_assignment_count
        if exact_sign_test
        else (1 + run["exceedances"]) / (sign_assignment_count + 1)
    )
    return {
        "analysis_version": ANALYSIS_VERSION,
        "n": n,
        "resamples": resamples,
        "mean_contrast": observed,
        "standard_error": standard_error,
        "sign_test_method": "exact-enumeration" if exact_sign_test else "monte-carlo-pcg64dxsm",
        "sign_test_assignment_count": sign_assignment_count,
        "sign_randomization_p": sign_randomization_p,
        "plus_one_sign_p": None if exact_sign_test else sign_randomization_p,
        "percentile_t_interval_99": interval,
        "sign_vectors_sha256": run["sign_hash"],
        "bootstrap_indices_sha256": run["index_hash"],
        "sign_vectors_persisted": persist_directory is not None,
        "bootstrap_indices_persisted": persist_directory is not None,
        "confirmatory_exact_resample_count": resamples == 100_000,
    }
