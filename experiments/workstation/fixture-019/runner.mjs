import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { exactKeys } from "../lib/exact-keys.mjs";
import { acquireLock, OUTPUT_LOCK_IO_TIMEOUT_MS } from "../lib/output-lock.mjs";

import {
  canonicalize,
  openCheckpointLedger,
  remainingWorkUnits,
  sha256Hex,
} from "../lib/checkpoint-ledger.mjs";
import {
  assertCurrentExperimentExecutionIdentity,
  assertExperimentExecutionEnvironment,
  createExperimentExecutionReceipt,
} from "../lib/execution-receipt.mjs";
import {
  assertFixture019Record,
  fixture019ScientificPayload,
  fixture019WorkKey,
} from "./contract.mjs";
import {
  FIXTURE_019_T01_DEPLOYABLE_ARMS,
  assertFixture019T01Record,
  fixture019T01ScientificPayload,
  fixture019T01WorkKey,
} from "./t01-contract.mjs";

export const FIXTURE_019_RUNNER_VERSION = "fixture-019.fm-t02-runner.v1";
export const FIXTURE_019_T01_RUNNER_VERSION = "fixture-019.fm-t01-runner.v1";
export const FIXTURE_019_PYTHON_VARIABLE = "TWENTYW_FIXTURE_019_PYTHON";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(fixtureRoot, "../../..");
const workerScriptPath = path.join(fixtureRoot, "worker.py");
const lockFilePath = path.join(fixtureRoot, "python-environment.lock.json");
const baseRuntimeExpression = "import json, platform; print(json.dumps({'python_implementation': platform.python_implementation(), 'python_version': platform.python_version()}))";

// assertFixture019Runtime refuses a worker environment record that does not match the lock,
// naming the interpreter, what it reported and what the lock pins.
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "a runtime matching the lock passes and every mismatched field is refused"
export function assertFixture019Runtime(actual, lock, command) {
  if (
    actual?.python_implementation === lock.python_implementation
    && actual?.python_version === lock.python_version
    && actual?.numpy_version === lock.packages?.numpy
    && actual?.bit_generator === lock.bit_generator
    && actual?.byteorder === "little"
  ) return actual;
  const found = `${actual?.python_implementation} ${actual?.python_version}, NumPy ${actual?.numpy_version}, ${actual?.bit_generator}, ${actual?.byteorder}-endian`;
  const wanted = `${lock.python_implementation} ${lock.python_version}, NumPy ${lock.packages?.numpy}, ${lock.bit_generator}, little-endian`;
  throw new Error(
    `Fixture 019 runtime differs from python-environment.lock.json: ${command} reports ${found}; the lock pins ${wanted}. `
    + `Set ${FIXTURE_019_PYTHON_VARIABLE} to the absolute path of a matching interpreter.`,
  );
}

// fixture019CacheRoot resolves the cache directory from environment.XDG_CACHE_HOME when it
// is a non-empty absolute path, ignoring empty or relative values per the XDG Base Directory
// Specification and falling back to ~/.cache/fixture-019-python.
function fixture019CacheRoot(environment = process.env) {
  const xdg = environment.XDG_CACHE_HOME;
  const base = typeof xdg === "string" && xdg !== "" && path.isAbsolute(xdg)
    ? xdg
    : path.join(homedir(), ".cache");
  return path.join(base, "fixture-019-python");
}

// configuredFixture019Python returns the absolute TWENTYW_FIXTURE_019_PYTHON override from
// environment, null when unset or empty, and throws when a relative path is supplied.
function configuredFixture019Python(environment) {
  const configured = environment[FIXTURE_019_PYTHON_VARIABLE];
  if (configured === undefined || configured === "") return null;
  if (!path.isAbsolute(configured)) {
    throw new Error(
      `${FIXTURE_019_PYTHON_VARIABLE} must be an absolute interpreter path, got ${JSON.stringify(configured)}.`,
    );
  }
  return configured;
}

function readPythonEnvironmentLock() {
  return parsePythonEnvironmentLock(readFileSync(lockFilePath, "utf8"));
}

// parsePythonEnvironmentLock requires python_version and the NumPy version, which name the
// cached venv.
export function parsePythonEnvironmentLock(text) {
  const lock = JSON.parse(text);
  if (typeof lock.python_version !== "string" || lock.python_version === "") {
    throw new Error("python-environment.lock.json has no python_version.");
  }
  if (typeof lock.packages?.numpy !== "string" || lock.packages.numpy === "") {
    throw new Error("python-environment.lock.json has no NumPy version.");
  }
  return lock;
}

// cachedVenvDir names the venv after both locked versions, which gives worktrees that pin
// different versions separate venvs in a shared cache.
function cachedVenvDir(cacheRoot, lock) {
  return path.join(cacheRoot, `venv-${lock.python_version}-numpy-${lock.packages.numpy}`);
}

// brokenRuntimeCodes are the only spawnSync errors that show a broken runtime: its interpreter
// is missing or its path leads nowhere, or it printed more than spawnSync accepts. Any other
// error, such as ETIMEDOUT, EAGAIN, EIO or EACCES, says nothing about the probed runtime.
const brokenRuntimeCodes = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENOBUFS"]);

// stopSignals end a probe on request from outside, for example when memory ran out or the
// host shuts down. A crash of the runtime itself has another signal, such as SIGSEGV.
const stopSignals = new Set(["SIGHUP", "SIGINT", "SIGQUIT", "SIGKILL", "SIGTERM"]);

// unfinishedProbeReason names the error code or signal that ended a probe before it could judge
// the runtime, and returns null when it did judge it. EPIPE means only that the runtime ended
// without reading its input, so its signal decides.
function unfinishedProbeReason(probe) {
  if (probe.error && probe.error.code !== "EPIPE") {
    return brokenRuntimeCodes.has(probe.error.code) ? null : probe.error.code ?? probe.error.message;
  }
  return stopSignals.has(probe.signal) ? probe.signal : null;
}

// probeLockedRuntime probes command via worker.py's environment action under environment with a
// 5 s SIGKILL timeout. It returns "match" only when assertFixture019Runtime accepts the answer,
// the unfinishedProbeReason when there is one, and "mismatch" otherwise.
function probeLockedRuntime(command, lock, environment) {
  const probe = spawnSync(command, ["-B", workerScriptPath], {
    cwd: fixtureRoot,
    env: environment,
    input: `${JSON.stringify({ action: "environment" })}\n`,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  const unfinished = unfinishedProbeReason(probe);
  if (unfinished !== null) return unfinished;
  if (probe.error || probe.status !== 0 || typeof probe.stdout !== "string") return "mismatch";
  try {
    const response = JSON.parse(probe.stdout.trim());
    if (response?.ok !== true) return "mismatch";
    assertFixture019Runtime(response.result, lock, command);
    return "match";
  } catch {
    return "mismatch";
  }
}

function matchesLockedRuntime(command, lock, environment) {
  return probeLockedRuntime(command, lock, environment) === "match";
}

// strictIsOwnedDirectory requires target under lstatSync to be a real directory (not a symlink)
// owned by process.getuid(). It returns false when target does not exist and throws when it
// cannot be read.
function strictIsOwnedDirectory(target) {
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) return false;
  return info.isDirectory() && (process.getuid === undefined || info.uid === process.getuid());
}

// isOwnedDirectory returns false also when target cannot be read.
function isOwnedDirectory(target) {
  try {
    return strictIsOwnedDirectory(target);
  } catch {
    return false;
  }
}

// probeCachedVenv returns the probeLockedRuntime outcome of venvBin, or "mismatch" when
// isOwned returns false for cacheRoot or venvDir.
function probeCachedVenv(cacheRoot, venvDir, venvBin, lock, environment, isOwned = isOwnedDirectory) {
  if (!isOwned(cacheRoot) || !isOwned(venvDir)) return "mismatch";
  return probeLockedRuntime(venvBin, lock, environment);
}

// versionedPythonName derives python{major}.{minor} from a major.minor.micro version string.
function versionedPythonName(version) {
  const [major, minor] = version.split(".");
  return `python${major}.${minor}`;
}

// fixture019PythonCommand returns the interpreter Fixture 019 spawns in lookup order:
// (1) the absolute path in TWENTYW_FIXTURE_019_PYTHON (relative paths are refused so the
// choice cannot depend on the working directory); (2) a valid user-owned cached venv at
// <XDG_CACHE_HOME or ~/.cache>/fixture-019-python/venv-<version>-numpy-<version>/bin/python
// accepted by the worker runtime probe; (3) python{major}.{minor} on environment.PATH when accepted by the
// worker runtime probe; or (4) bare `python` as last resort. It does not
// provision a venv; provisionFixture019Python does. Callers still check the runtime against
// python-environment.lock.json.
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "a relative interpreter path is refused with the variable name"
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "an absolute interpreter path is used as given"
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "unset or empty interpreter override resolves cached venv, matching PATH python, then bare python"
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "a cached venv is refused when venvDir or cache root is a symbolic link to a matching venv"
export function fixture019PythonCommand(environment = process.env) {
  const configured = configuredFixture019Python(environment);
  if (configured !== null) return configured;
  const lock = readPythonEnvironmentLock();
  const cacheRoot = fixture019CacheRoot(environment);
  const venvDir = cachedVenvDir(cacheRoot, lock);
  const venvBin = path.join(venvDir, "bin", "python");
  if (probeCachedVenv(cacheRoot, venvDir, venvBin, lock, environment) === "match") return venvBin;
  const versioned = versionedPythonName(lock.python_version);
  if (matchesLockedRuntime(versioned, lock, environment)) return versioned;
  return "python";
}

// probeBaseInterpreter queries command's stdlib implementation and version without requiring
// NumPy, bounded by a 5 s SIGKILL timeout under environment.
function probeBaseInterpreter(command, environment) {
  const probe = spawnSync(command, ["-B", "-c", baseRuntimeExpression], {
    env: environment,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (probe.error) {
    return { ok: false, found: probe.error.code === "ENOENT" ? "not found" : probe.error.message };
  }
  if (probe.status !== 0 || typeof probe.stdout !== "string") {
    return { ok: false, found: probe.signal ? `signal ${probe.signal}` : `exit ${probe.status}` };
  }
  try {
    const parsed = JSON.parse(probe.stdout.trim());
    if (typeof parsed?.python_implementation !== "string" || typeof parsed?.python_version !== "string") {
      return { ok: false, found: "malformed output" };
    }
    return {
      ok: true,
      implementation: parsed.python_implementation,
      version: parsed.python_version,
      found: `${parsed.python_implementation} ${parsed.python_version}`,
    };
  } catch {
    return { ok: false, found: "malformed output" };
  }
}

// selectBaseInterpreter picks python{major}.{minor} then python only when implementation and
// exact major.minor.micro version match the lock, throwing found vs pinned otherwise.
function selectBaseInterpreter(versioned, lock, environment) {
  const findings = [];
  for (const candidate of [versioned, "python"]) {
    const result = probeBaseInterpreter(candidate, environment);
    if (
      result.ok
      && result.implementation === lock.python_implementation
      && result.version === lock.python_version
    ) return candidate;
    findings.push(`${candidate}: ${result.found}`);
  }
  throw new Error(
    `Cannot provision Fixture 019 venv: base interpreter must match pinned ${lock.python_implementation} ${lock.python_version}; found ${findings.join(", ")}.`,
  );
}

// restorePreviousVenv moves oldDir back to venvDir after a failed publication, raising
// publishError and restoreError together when the restore rename also fails.
function restorePreviousVenv(oldDir, venvDir, publishError) {
  try {
    renameSync(oldDir, venvDir);
  } catch (restoreError) {
    throw new AggregateError(
      [publishError, restoreError],
      `Fixture 019 venv publication failed and the previous venv stays at ${oldDir}.`,
      { cause: restoreError },
    );
  }
}

// publishStagedVenv atomically replaces venvDir without pre-deleting it: renames any
// existing venvDir to venvDir.old-<pid>, renames staging to venvDir (restoring oldDir to
// venvDir if publication fails), then removes oldDir.
function publishStagedVenv(staging, venvDir) {
  const oldDir = `${venvDir}.old-${process.pid}`;
  rmSync(oldDir, { recursive: true, force: true });
  let movedExisting = false;
  try {
    renameSync(venvDir, oldDir);
    movedExisting = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    renameSync(staging, venvDir);
  } catch (publishError) {
    if (movedExisting) restorePreviousVenv(oldDir, venvDir, publishError);
    throw publishError;
  }
  if (movedExisting) rmSync(oldDir, { recursive: true, force: true });
}

// strictEntryIdentity returns the device, inode and creation time of target, because a file
// system may give the inode of a removed directory to a new one. It returns null only when
// target does not exist and throws when it cannot be read.
function strictEntryIdentity(target) {
  const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  return info === undefined ? null : `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

// entryIdentity returns null also when target cannot be read, so an unusable cache does not
// stop the lookup of a matching interpreter on PATH.
function entryIdentity(target) {
  try {
    return strictEntryIdentity(target);
  } catch {
    return null;
  }
}

// acquirePublicationLock creates lockDir, which only one process can do, and returns its
// identity. It waits up to timeoutMs while another process holds the lock and leaves that
// process's lock in place. A lock whose identity cannot be read could not be released later, so
// that case throws before anything is published.
function acquirePublicationLock(lockDir, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      const identity = entryIdentity(lockDir);
      if (identity !== null) return identity;
      throw new Error(
        `Fixture 019 venv publication lock ${lockDir} was created but could not be read. `
        + "Remove that directory if it is still there and no other process is preparing the environment.",
      );
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  throw new Error(
    `Fixture 019 venv publication lock ${lockDir} was still held after ${timeoutMs} ms. `
    + "It may be left over from a process that was killed or could not read its lock again. "
    + "Remove that directory if no other process is preparing the environment.",
  );
}

// assertReplaceable throws when the venv at venvDir has to stay in place: the check with the
// given outcome did not finish, so workers may be using a valid venv, or the entry is not the
// one named by identityBefore, because another process published it or the first read failed.
// An entry that cannot be read now also throws.
function assertReplaceable(venvDir, identityBefore, outcome) {
  if (outcome !== "mismatch") {
    throw new Error(
      `The locked runtime check of the Fixture 019 venv ${venvDir} ran out of time, was stopped from outside or could not start (${outcome}), so the venv was left in place. `
      + "Run the command again when the host is less busy. "
      + "If the same error returns, remove that directory when no other process uses it.",
    );
  }
  const current = strictEntryIdentity(venvDir);
  if (current !== null && current !== identityBefore) {
    throw new Error(
      `Fixture 019 venv ${venvDir} failed the locked runtime check and was left in place, because it is not known to be the one from before the build. `
      + "Another process published it in the meantime, or the first read of the directory failed. "
      + "If the same error returns, remove that directory when no other process uses it.",
    );
  }
}

// publishUnlessUsable publishes staging under the publication lock and returns true. It
// returns false when probe matches the venv at venvDir, which running workers may already
// use: another process published it, or its first check failed for a passing reason. A venv
// that does not match is replaced only when assertReplaceable accepts that.
function publishUnlessUsable(staging, venvDir, identityBefore, lockTimeoutMs, probe) {
  const lockDir = `${venvDir}.lock`;
  const ownLock = acquirePublicationLock(lockDir, lockTimeoutMs);
  try {
    const outcome = probe();
    if (outcome === "match") return false;
    assertReplaceable(venvDir, identityBefore, outcome);
    publishStagedVenv(staging, venvDir);
    return true;
  } finally {
    // Someone may have removed the lock by hand, and another process may have taken a new one.
    // The check and the removal are two steps, so a lock taken exactly between them is still
    // removed. Decision 0142 records this limit; a lock file would have it too.
    if (entryIdentity(lockDir) === ownLock) rmSync(lockDir, { recursive: true, force: true });
  }
}

// assertProvisionTimeout rejects non-integer or non-positive millisecond bounds.
// provisionFixture019Python calls it first; the test sees that no cache directory
// is made, not that no child process starts.
// Test: experiments/workstation/fixture-019/python-runtime.test.mjs
// "provisionFixture019Python rejects non-positive or non-integer timeout bounds before any subprocess"
function assertProvisionTimeout(name, value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${String(value)}.`);
  }
}

function isKillablePid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

// killProvisionProcessGroup sends SIGKILL to a POSIX child's process group,
// ignoring ESRCH when the group already exited.
export function killProvisionProcessGroup(pid) {
  // POSIX kill(-1) signals every user process; a spawned child's pid is above 1.
  if (process.platform === "win32" || !isKillablePid(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

// killWindowsProcessTree terminates pid and its descendants on Windows via taskkill,
// ignoring exit code 128 when the process already exited.
function killWindowsProcessTree(pid) {
  if (process.platform !== "win32" || !isKillablePid(pid)) return;
  const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
    encoding: "utf8",
    timeout: 10000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === 0 || result.status === 128) return;
  const detail = typeof result.stderr === "string" ? result.stderr.trim() : "";
  throw new Error(`taskkill /PID ${pid} /T /F exited ${String(result.status)}: ${detail}`);
}

// runProvisionStep executes one provisioning command in its own POSIX process group, kills
// that group on timeout or signal termination, and throws on any non-zero outcome.
function runProvisionStep(label, command, args, environment, timeout) {
  const result = spawnSync(command, args, {
    env: environment,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const errorCode = result.error?.code;
  if (errorCode === "ETIMEDOUT" || result.signal) {
    killProvisionProcessGroup(result.pid);
  }
  if (!result.error && result.status === 0) return;
  throw new Error(
    `${label} failed (${result.status ?? errorCode ?? result.signal}): ${result.stderr ?? result.error?.message}`,
  );
}

// buildStagedVenv creates staging from baseCommand and installs hashed requirements under
// bounded process groups (killing a step's group on timeout or signal), then validates
// staging with the locked worker runtime probe.
function buildStagedVenv(baseCommand, staging, lock, environment, { venvTimeoutMs, installTimeoutMs }) {
  runProvisionStep("venv creation", baseCommand, ["-m", "venv", staging], environment, venvTimeoutMs);
  const stagingBin = path.join(staging, "bin", "python");
  const reqPath = path.join(repositoryRoot, "requirements-ci.txt");
  runProvisionStep(
    "pip install",
    stagingBin,
    ["-m", "pip", "install", "--no-cache-dir", "--require-hashes", "-r", reqPath],
    environment,
    installTimeoutMs,
  );
  if (!matchesLockedRuntime(stagingBin, lock, environment)) {
    throw new Error("Fixture 019 staged venv failed locked runtime validation.");
  }
}

// provisionFixture019Python returns the validated TWENTYW_FIXTURE_019_PYTHON override
// (refusing relative paths), an existing valid cached venv, or python{major}.{minor} on
// environment.PATH when it already passes the worker probe without building; otherwise
// verifies a base interpreter (python{major}.{minor}, then python) for exact implementation
// and version, builds and validates in staging under optional positive-integer millisecond
// bounds (60 s venv and 120 s pip install by default, killing the step's process group on
// timeout or signal), and publishes under a lock it waits for at most lockTimeoutMs (30 s by
// default), keeping a venv that passes a second check there and refusing to replace one whose
// second check did not finish, whose directory or cache root cannot be read, or that another
// process published. Intended for test setup, not the runner CLI execution path.
export function provisionFixture019Python(
  environment = process.env,
  { venvTimeoutMs = 60000, installTimeoutMs = 120000, lockTimeoutMs = 30000 } = {},
) {
  assertProvisionTimeout("venvTimeoutMs", venvTimeoutMs);
  assertProvisionTimeout("installTimeoutMs", installTimeoutMs);
  assertProvisionTimeout("lockTimeoutMs", lockTimeoutMs);
  const configured = configuredFixture019Python(environment);
  if (configured !== null) return configured;
  const lock = readPythonEnvironmentLock();
  const cacheRoot = fixture019CacheRoot(environment);
  const venvDir = cachedVenvDir(cacheRoot, lock);
  const venvBin = path.join(venvDir, "bin", "python");
  // Read before the check: a venv published after this line must count as another one.
  const identityBefore = entryIdentity(venvDir);
  if (probeCachedVenv(cacheRoot, venvDir, venvBin, lock, environment) === "match") return venvBin;
  const versioned = versionedPythonName(lock.python_version);
  if (matchesLockedRuntime(versioned, lock, environment)) return versioned;
  const baseCommand = selectBaseInterpreter(versioned, lock, environment);
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  if (!isOwnedDirectory(cacheRoot)) {
    throw new Error("Fixture 019 cache root must be a user-owned directory.");
  }
  const staging = `${venvDir}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  let published = false;
  try {
    buildStagedVenv(baseCommand, staging, lock, environment, { venvTimeoutMs, installTimeoutMs });
    // A directory that cannot be read here may be a valid venv in use, so the read is strict.
    const probe = () => probeCachedVenv(cacheRoot, venvDir, venvBin, lock, environment, strictIsOwnedDirectory);
    published = publishUnlessUsable(staging, venvDir, identityBefore, lockTimeoutMs, probe);
  } finally {
    if (!published) rmSync(staging, { recursive: true, force: true });
  }
  return venvBin;
}

// coreSources lists the runner, the worker, every module of this repository that they import,
// tracks.mjs, the output schema and the Python lock. Their hashes bind a run to them, so a new
// import belongs in this list. runIdentity binds the configuration and the seeds separately.
export const coreSources = [
  "../lib/checkpoint-ledger.mjs",
  "../lib/exact-keys.mjs",
  "../lib/execution-receipt.mjs",
  "../lib/output-lock.mjs",
  "analysis.py",
  "contract.mjs",
  "evaluator.py",
  "generator.py",
  "output.schema.json",
  "python-environment.lock.json",
  "runner.mjs",
  "simulator.py",
  "t01-contract.mjs",
  "t01_estimators.py",
  "t01_generator.py",
  "tracks.mjs",
  "worker.py",
];
const allowedCells = ["base", "eta-zero", "overlap-high", "funding-on"];
const allowedT01Regimes = ["base"];

function isValidCommonConfig(config, profile, recordProtocol) {
  return config.schema === 1
    && config.artifact === "fixture-019"
    && config.protocol === recordProtocol
    && config.profile === profile
    && Number.isInteger(config.seed_count)
    && config.seed_count >= 2
    && Number.isInteger(config.analysis_resamples)
    && config.analysis_resamples >= 100
    && config.analysis_resamples <= 100000
    && config.claim_eligible === false;
}

function assertValidT02Config(config, profile) {
  const valid = isValidCommonConfig(config, profile, "FM-T02-forecast")
    && config.opportunities_per_seed === allowedCells.length
    && canonicalize(config.cells) === canonicalize(allowedCells)
    && config.max_rounds === 1000
    && config.convergence_tolerance === 1e-8;
  if (!valid) throw new Error("Fixture 019 profile is invalid.");
}

function assertValidT01Config(config, profile) {
  const valid = isValidCommonConfig(config, profile, "FM-T01-tail")
    && config.opportunities_per_seed === allowedT01Regimes.length
    && canonicalize(config.regimes) === canonicalize(allowedT01Regimes)
    && config.fitting_rows === 30000
    && config.evaluation_rows === 100000
    && config.tail_bootstrap_resamples === 1999
    && config.gaussian_mc_draws === 100000
    && config.safety_limit === 5;
  if (!valid) throw new Error("Fixture 019 FM-T01 profile is invalid.");
}

const PROTOCOLS = Object.freeze({
  "fm-t02": Object.freeze({
    cli: "fm-t02",
    recordProtocol: "FM-T02-forecast",
    analysisProtocol: "FM-T02",
    runnerVersion: FIXTURE_019_RUNNER_VERSION,
    ledgerFormat: "fixture-019.fm-t02-ledger.v1",
    claimScope: Object.freeze(["C-1481"]),
    configName: (profile) => `${profile}.json`,
    seedsName: "development.reveal.json",
    workerAction: "simulate",
    assertRecord: assertFixture019Record,
    scientificPayload: fixture019ScientificPayload,
    recordWorkKey: fixture019WorkKey,
    unitWorkKey: (unit) => `${unit.split}|${unit.cell}|${unit.replicate}|${unit.seed}`,
    makeUnits: (inputs) => inputs.seeds.flatMap((seed, replicate) => inputs.config.cells.map((cell) => ({
      seed,
      replicate,
      split: "development",
      cell,
    }))),
    assertConfig: assertValidT02Config,
  }),
  "fm-t01": Object.freeze({
    cli: "fm-t01",
    recordProtocol: "FM-T01-tail",
    analysisProtocol: "FM-T01",
    runnerVersion: FIXTURE_019_T01_RUNNER_VERSION,
    ledgerFormat: "fixture-019.fm-t01-ledger.v1",
    claimScope: Object.freeze(["C-1480"]),
    configName: (profile) => `fm-t01-${profile}.json`,
    seedsName: "fm-t01-development.reveal.json",
    workerAction: "simulate-fm-t01",
    assertRecord: assertFixture019T01Record,
    scientificPayload: fixture019T01ScientificPayload,
    recordWorkKey: fixture019T01WorkKey,
    unitWorkKey: (unit) => `${unit.split}|${unit.regime}|${unit.replicate}|${unit.seed}`,
    makeUnits: (inputs) => inputs.seeds.flatMap((seed, replicate) => inputs.config.regimes.map((regime) => ({
      seed,
      replicate,
      split: "development",
      regime,
    }))),
    assertConfig: assertValidT01Config,
  }),
});

function resolveProtocol(protocol = "fm-t02") {
  if (typeof protocol === "string" && Object.hasOwn(PROTOCOLS, protocol)) {
    return PROTOCOLS[protocol];
  }
  throw new Error(`Fixture 019 protocol must be fm-t01 or fm-t02, got ${String(protocol)}.`);
}

function protocolFromRecordProtocol(recordProtocol) {
  for (const track of Object.values(PROTOCOLS)) {
    if (track.recordProtocol === recordProtocol) return track;
  }
  throw new Error(`Fixture 019 run has an unknown protocol ${String(recordProtocol)}.`);
}

export function isInside(root, target) {
  const relative = path.relative(root, target);
  const isOutside = relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative);
  return !isOutside;
}

function parseOptionPairs(argv) {
  if ((argv.length - 3) % 2 !== 0) throw new Error("Options require explicit --name value pairs.");
  const allowedKeys = new Set(["protocol", "profile", "output", "resume", "scratch"]);
  const options = {};
  for (let index = 3; index < argv.length; index += 2) {
    const token = argv[index];
    const value = argv[index + 1];
    if (!/^--[a-z][a-z-]*$/.test(token ?? "") || !value || value.startsWith("--")) {
      throw new Error("Fixture 019 options require explicit --name value pairs.");
    }
    const key = token.slice(2);
    if (!allowedKeys.has(key) || Object.hasOwn(options, key)) {
      throw new Error(`Unknown or duplicate Fixture 019 option --${key}.`);
    }
    options[key] = value;
  }
  return options;
}

function assertProfileOptionRules(action, options) {
  if (new Set(["prepare", "smoke", "run"]).has(action)) {
    if (!new Set(["smoke", "development"]).has(options.profile)) {
      throw new Error(`${action} requires --profile smoke or --profile development.`);
    }
    return;
  }
  if (options.profile !== undefined || options.resume !== undefined) {
    throw new Error(`${action} does not accept --profile or --resume.`);
  }
}

function assertOutputAndResumeRules(action, options) {
  if (action === "prepare" && (options.output !== undefined || options.resume !== undefined)) {
    throw new Error("prepare does not accept --output or --resume.");
  }
  if (action !== "prepare" && !options.output) throw new Error(`${action} requires --output.`);
  if (options.resume !== undefined && !new Set(["true", "false"]).has(options.resume)) {
    throw new Error("--resume must be true or false.");
  }
}

function assertScratchOptionRules(action, options) {
  if (action !== "validate" && options.scratch !== undefined) {
    throw new Error(`${action} does not accept --scratch.`);
  }
}

function parseOptions(argv) {
  const action = argv[2];
  if (!new Set(["prepare", "smoke", "run", "analyze", "validate"]).has(action)) {
    throw new Error("Fixture 019 action must be prepare, smoke, run, analyze, or validate.");
  }
  const options = parseOptionPairs(argv);
  if (options.protocol !== undefined && !Object.hasOwn(PROTOCOLS, options.protocol)) {
    throw new Error("--protocol must be fm-t01 or fm-t02.");
  }
  assertProfileOptionRules(action, options);
  assertOutputAndResumeRules(action, options);
  assertScratchOptionRules(action, options);
  if (action === "smoke" && options.profile !== "smoke") throw new Error("smoke requires --profile smoke.");
  if (action === "run" && options.profile !== "development") throw new Error("run requires --profile development.");
  return { action, options };
}

async function loadJson(file, read = readFile) {
  const body = await read(file, "utf8");
  try {
    return JSON.parse(body);
  } catch (cause) {
    throw new Error(`Fixture 019 cannot parse ${path.basename(file)}: ${cause.message}`, { cause });
  }
}

function outputDirectory(value) {
  const resolved = path.resolve(repositoryRoot, value);
  if (!isInside(repositoryRoot, resolved) || resolved === repositoryRoot) {
    throw new Error("Fixture 019 output must remain inside the repository.");
  }
  return resolved;
}

async function assertSafeOutputPath(target, { requireExisting = false } = {}) {
  const repositoryReal = await realpath(repositoryRoot);
  const relative = path.relative(repositoryRoot, target);
  let current = repositoryRoot;
  let missing = false;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (missing) continue;
    let information;
    try {
      information = await lstat(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      missing = true;
      continue;
    }
    if (information.isSymbolicLink()) {
      throw new Error("Fixture 019 output refuses symbolic-link or reparse-point traversal.");
    }
    const resolved = await realpath(current);
    if (!isInside(repositoryReal, resolved)) {
      throw new Error("Fixture 019 output resolves outside the repository.");
    }
  }
  if (requireExisting && missing) throw new Error("Fixture 019 output directory does not exist.");
  if (!missing) {
    const information = await lstat(target);
    if (!information.isDirectory()) throw new Error("Fixture 019 output path must be a directory.");
  }
}

async function assertRegularOutputFile(file, { allowMissing = false } = {}) {
  try {
    const information = await lstat(file);
    if (information.isSymbolicLink() || !information.isFile()) {
      throw new Error(`Fixture 019 refuses non-regular output file ${path.basename(file)}.`);
    }
    const resolved = await realpath(file);
    if (!isInside(await realpath(repositoryRoot), resolved)) {
      throw new Error(`Fixture 019 output file ${path.basename(file)} resolves outside the repository.`);
    }
  } catch (error) {
    if (allowMissing && error.code === "ENOENT") return;
    throw error;
  }
}

async function fileSha256(file, read = readFile) {
  return createHash("sha256").update(await read(file)).digest("hex");
}

function seedCommitment(seeds) {
  return sha256Hex(JSON.stringify(seeds));
}

function assertUint64Seed(value) {
  return typeof value === "string"
    && /^(?:0|[1-9][0-9]{0,19})$/.test(value)
    && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

function assertValidSeedReveal(seedDocument, requiredSeedCount) {
  const validHead = seedDocument.schema === 1
    && seedDocument.state === "frozen-reveal"
    && seedDocument.partition === "development"
    && seedDocument.algorithm === "sha256-json-array-v1"
    && Array.isArray(seedDocument.seeds)
    && seedDocument.seeds.length >= requiredSeedCount;
  const validSeeds = validHead
    && !seedDocument.seeds.some((seed) => !assertUint64Seed(seed))
    && new Set(seedDocument.seeds).size === seedDocument.seeds.length
    && seedDocument.commitment === seedCommitment(seedDocument.seeds);
  if (!validSeeds) throw new Error("Fixture 019 development seed reveal is invalid.");
}

function assertValidPythonLock(environment) {
  const valid = environment.schema === 1
    && environment.artifact === "fixture-019"
    && environment.python_implementation === "CPython"
    && environment.bit_generator === "PCG64DXSM"
    && environment.network_install_during_run === false;
  if (!valid) throw new Error("Fixture 019 Python environment lock is invalid.");
}

async function loadInputs(profile, track = PROTOCOLS["fm-t02"]) {
  const configPath = path.join(fixtureRoot, "configs", track.configName(profile));
  const seedsPath = path.join(fixtureRoot, "seeds", track.seedsName);
  const environmentPath = path.join(fixtureRoot, "python-environment.lock.json");
  const [config, seedDocument, environment] = await Promise.all([
    loadJson(configPath),
    loadJson(seedsPath),
    loadJson(environmentPath),
  ]);
  track.assertConfig(config, profile);
  assertValidSeedReveal(seedDocument, config.seed_count);
  assertValidPythonLock(environment);
  const sourceHashes = Object.fromEntries(await Promise.all(coreSources.map(async (name) => [
    name,
    await fileSha256(path.join(fixtureRoot, name)),
  ])));
  return {
    track,
    config,
    configPath,
    seedDocument,
    seedsPath,
    seeds: seedDocument.seeds.slice(0, config.seed_count),
    environment,
    environmentPath,
    sourceHashes,
  };
}

export const DEFAULT_WORKER_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_WORKER_CLOSE_TIMEOUT_MS = 60 * 1000;
export const DEFAULT_WORKER_KILL_EXIT_TIMEOUT_MS = 10 * 1000;
export const MAX_WORKER_REPLY_BYTES = 64 * 1024 * 1024;
export const MAX_WORKER_STDERR_BYTES = 8192;

async function raceDeadline(promise, timeoutMs, { keepAlive = false } = {}) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, rejected: false }), timeoutMs);
    if (!keepAlive) timer.unref();
  });
  try {
    const outcome = await Promise.race([
      promise.then(
        (value) => ({ timedOut: false, rejected: false, value }),
        (error) => ({ timedOut: false, rejected: true, error }),
      ),
      timeout,
    ]);
    if (outcome.rejected) throw outcome.error;
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

export const FIXTURE_019_CANCELLED_CODE = "FIXTURE_019_CANCELLED";

export class Fixture019CancelledError extends Error {
  constructor(signal) {
    super(`Fixture 019 worker cancelled by ${signal}.`);
    this.name = "Fixture019CancelledError";
    this.code = FIXTURE_019_CANCELLED_CODE;
    this.signal = signal;
  }
}

const WORKER_SIGNALS = Object.freeze(["SIGINT", "SIGTERM"]);
const cliSignalStorage = new AsyncLocalStorage();

function createCliSignalStore() {
  let pendingSignal = null;
  const listeners = new Set();
  return {
    record(signal) {
      if (pendingSignal !== null) return;
      pendingSignal = signal;
      for (const listener of [...listeners]) {
        listener(signal);
      }
    },
    pending() {
      return pendingSignal;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function throwIfCliSignalPending() {
  const pendingSignal = cliSignalStorage.getStore()?.pending() ?? null;
  if (pendingSignal !== null) {
    throw new Fixture019CancelledError(pendingSignal);
  }
}

function defaultKillProcessTree(pid) {
  killProvisionProcessGroup(pid);
  killWindowsProcessTree(pid);
}

function defaultReRaiseSignal(signal) {
  process.kill(process.pid, signal);
}

function assertWorkerHook(name, value) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function.`);
  }
}

function assertStderrSink(stderrSink) {
  if (typeof stderrSink?.write !== "function") {
    throw new TypeError("stderrSink must provide a write method.");
  }
}

function appendCappedStderr(previous, chunk, maxBytes) {
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  if (incoming.length === 0) return { bytes: previous, truncated: false };
  if (incoming.length >= maxBytes) {
    return {
      bytes: Buffer.from(incoming.subarray(incoming.length - maxBytes)),
      truncated: previous.length > 0 || incoming.length > maxBytes,
    };
  }
  const combinedLength = previous.length + incoming.length;
  if (combinedLength <= maxBytes) {
    return { bytes: Buffer.concat([previous, incoming]), truncated: false };
  }
  const keepPrevious = maxBytes - incoming.length;
  return {
    bytes: Buffer.concat([previous.subarray(previous.length - keepPrevious), incoming]),
    truncated: true,
  };
}

function decodeCappedStderr(bytes, truncated) {
  if (bytes.length === 0) return "";
  let offset = 0;
  if (truncated) {
    while (offset < 3 && offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) {
      offset += 1;
    }
  }
  return bytes.subarray(offset).toString("utf8");
}

function normalizeError(error) {
  return error instanceof Error ? error : new Error(String(error));
}

function resolveWorkerTimeouts(options) {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_WORKER_REQUEST_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_WORKER_CLOSE_TIMEOUT_MS;
  const killExitTimeoutMs = options.killExitTimeoutMs ?? DEFAULT_WORKER_KILL_EXIT_TIMEOUT_MS;
  const maxReplyBytes = options.maxReplyBytes ?? MAX_WORKER_REPLY_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? MAX_WORKER_STDERR_BYTES;
  assertProvisionTimeout("requestTimeoutMs", requestTimeoutMs);
  assertProvisionTimeout("closeTimeoutMs", closeTimeoutMs);
  assertProvisionTimeout("killExitTimeoutMs", killExitTimeoutMs);
  assertProvisionTimeout("maxReplyBytes", maxReplyBytes);
  assertProvisionTimeout("maxStderrBytes", maxStderrBytes);
  return { requestTimeoutMs, closeTimeoutMs, killExitTimeoutMs, maxReplyBytes, maxStderrBytes };
}

function resolveWorkerExecution(options) {
  const command = options.command ?? fixture019PythonCommand();
  const args = options.args ?? ["-B", workerScriptPath];
  const killTree = options.killTree ?? defaultKillProcessTree;
  const cliSignalStore = cliSignalStorage.getStore() ?? null;
  const onSignal = options.onSignal ?? null;
  assertWorkerHook("killTree", killTree);
  if (onSignal !== null) assertWorkerHook("onSignal", onSignal);
  return { command, args, killTree, onSignal, cliSignalStore };
}

export class PythonWorker {
  #resolveCancelled = null;
  #cancelPromise = null;
  #cancellationReported = false;
  #cliSignalStore = null;
  #unsubscribeCliSignal = null;
  #stderrBytes = Buffer.alloc(0);

  constructor(options = {}) {
    const timeouts = resolveWorkerTimeouts(options);
    const execution = resolveWorkerExecution(options);
    this.command = execution.command;
    this.requestTimeoutMs = timeouts.requestTimeoutMs;
    this.closeTimeoutMs = timeouts.closeTimeoutMs;
    this.killExitTimeoutMs = timeouts.killExitTimeoutMs;
    this.maxReplyBytes = timeouts.maxReplyBytes;
    this.maxStderrBytes = timeouts.maxStderrBytes;
    this.killTree = execution.killTree;
    this.onSignal = execution.onSignal;
    this.#cliSignalStore = execution.cliSignalStore;
    this.child = spawn(this.command, execution.args, {
      cwd: fixtureRoot,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    this.spawnError = null;
    this.stdinError = null;
    this.forceKilled = false;
    this.cancelledSignal = null;
    this.killError = null;
    this.killTimeoutError = null;
    this.oversizeBytes = null;
    this.pendingReplyBytes = 0;
    this.stderrTruncated = false;
    this.signalHandlers = null;
    this.signalHandling = null;
    this.#cancelPromise = new Promise((resolve) => {
      this.#resolveCancelled = resolve;
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.iterator = this.lines[Symbol.asyncIterator]();
    this.completion = this.#bindLifecycle();
    this.#installSignalHandlers();
  }

  get stderr() {
    return decodeCappedStderr(this.#stderrBytes, this.stderrTruncated);
  }

  #installSignalHandlers() {
    if (this.spawnError) return;
    const cancel = (signal) => {
      this.signalHandling ??= this.#handleSignal(signal);
    };
    this.signalHandlers = WORKER_SIGNALS.map((signal) => {
      const handler = () => cancel(signal);
      process.once(signal, handler);
      return [signal, handler];
    });
    if (this.#cliSignalStore !== null) {
      this.#unsubscribeCliSignal = this.#cliSignalStore.subscribe(cancel);
      const pendingSignal = this.#cliSignalStore.pending();
      if (pendingSignal !== null) cancel(pendingSignal);
    }
  }

  #removeSignalHandlers() {
    if (this.#unsubscribeCliSignal !== null) {
      const unsubscribe = this.#unsubscribeCliSignal;
      this.#unsubscribeCliSignal = null;
      unsubscribe();
    }
    if (this.signalHandlers === null) return;
    const handlers = this.signalHandlers;
    this.signalHandlers = null;
    for (const [signal, handler] of handlers) {
      process.off(signal, handler);
    }
  }

  #destroyStreams() {
    this.lines.close();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }

  cancellationError() {
    return new Fixture019CancelledError(this.cancelledSignal);
  }

  async #throwCancelled() {
    this.#cancellationReported = true;
    if (this.signalHandling !== null) await this.signalHandling;
    throw this.cancellationError();
  }

  async #handleSignal(signal) {
    this.#removeSignalHandlers();
    this.cancelledSignal = signal;
    this.forceKilled = true;
    this.#resolveCancelled();
    this.#destroyStreams();
    this.#killProcessTree();
    this.#cliSignalStore?.record(signal);
    this.onSignal?.(signal);
    const exitOutcome = await raceDeadline(this.completion, this.killExitTimeoutMs);
    if (exitOutcome.timedOut) {
      this.killTimeoutError = new Error(
        this.#protocolFailureMessage(`interrupted by ${signal}`, true),
        this.killError ? { cause: this.killError } : undefined,
      );
    }
  }

  #bindLifecycle() {
    this.child.stdin.on("error", (error) => {
      this.stdinError = error;
    });
    this.child.stdout.on("data", (chunk) => this.#trackStdoutBytes(chunk));
    this.child.stderr.on("data", (chunk) => {
      const next = appendCappedStderr(this.#stderrBytes, chunk, this.maxStderrBytes);
      this.#stderrBytes = next.bytes;
      if (next.truncated) this.stderrTruncated = true;
    });
    return new Promise((resolve) => {
      this.child.once("error", (error) => {
        this.spawnError = error;
        this.#removeSignalHandlers();
        resolve({ error, code: null, signal: null });
      });
      this.child.once("exit", (code, signal) => resolve({ error: null, code, signal }));
    });
  }

  #trackStdoutBytes(chunk) {
    if (this.oversizeBytes !== null) return;
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      this.pendingReplyBytes += chunk.length;
    } else {
      const firstNewline = chunk.indexOf(0x0a);
      if (this.pendingReplyBytes + firstNewline > this.maxReplyBytes + 1) {
        this.oversizeBytes = this.pendingReplyBytes + firstNewline;
      }
      this.pendingReplyBytes = chunk.length - lastNewline - 1;
    }
    if (this.oversizeBytes === null && this.pendingReplyBytes > this.maxReplyBytes + 1) {
      this.oversizeBytes = this.pendingReplyBytes;
    }
    if (this.oversizeBytes !== null) {
      this.lines.close();
      this.child.stdout.destroy();
    }
  }

  async #writeLine(line, timeoutMs) {
    if (this.cancelledSignal !== null) await this.#throwCancelled();
    if (this.spawnError) throw this.spawnError;
    if (this.child.stdin.destroyed || !this.child.stdin.writable) return;
    if (this.child.stdin.write(line)) return;
    const waitDrain = new Promise((resolve) => {
      const settle = () => {
        this.child.stdin.off("drain", settle);
        this.child.stdin.off("close", settle);
        this.child.stdin.off("error", settle);
        resolve();
      };
      this.child.stdin.on("drain", settle);
      this.child.stdin.on("close", settle);
      this.child.stdin.on("error", settle);
      this.completion.then(settle);
      this.#cancelPromise.then(settle);
    });
    const outcome = await raceDeadline(waitDrain, timeoutMs);
    if (this.cancelledSignal !== null) await this.#throwCancelled();
    if (outcome.timedOut) {
      await this.#failProtocol(`request stdin write timed out after ${this.requestTimeoutMs} ms`);
    }
  }

  #killProcessTree() {
    if (this.spawnError) return;
    try {
      this.killTree(this.child.pid);
    } catch (error) {
      this.killError ??= normalizeError(error);
    }
  }

  #protocolFailureMessage(detail, timedOut) {
    const killNote = this.killError ? `; tree kill failed (${this.killError.message})` : "";
    const exitNote = timedOut
      ? `; pid ${String(this.child.pid)} did not exit within ${this.killExitTimeoutMs} ms after SIGKILL`
      : "";
    const stderrNote = this.stderr ? `: ${this.stderr.trim()}` : "";
    return `Fixture 019 worker (${this.command}) ${detail}${killNote}${exitNote}${stderrNote}`;
  }

  #buildFailureError(message, fallbackCause) {
    const effectiveCause = this.killError ?? fallbackCause;
    return effectiveCause !== undefined ? new Error(message, { cause: effectiveCause }) : new Error(message);
  }

  async #failProtocol(detail, cause) {
    this.#removeSignalHandlers();
    this.forceKilled = true;
    this.#destroyStreams();
    this.#killProcessTree();
    const exitOutcome = await raceDeadline(this.completion, this.killExitTimeoutMs);
    const message = this.#protocolFailureMessage(detail, exitOutcome.timedOut);
    const failure = this.#buildFailureError(message, cause);
    if (exitOutcome.timedOut) this.killTimeoutError = failure;
    throw failure;
  }

  #earlyExitReason() {
    if (this.spawnError) return this.spawnError.message;
    if (this.stderr) return this.stderr;
    if (this.stdinError) return this.stdinError.message;
    return "";
  }

  #earlyExitMessage(timedOut) {
    const reason = this.#earlyExitReason();
    const killNote = this.killError ? `; tree kill failed (${this.killError.message})` : "";
    const exitNote = timedOut
      ? `; pid ${String(this.child.pid)} did not exit within ${this.killExitTimeoutMs} ms after SIGKILL`
      : "";
    return `Fixture 019 worker exited early: ${reason}${killNote}${exitNote}`;
  }

  async #failEarlyExit() {
    this.#removeSignalHandlers();
    if (this.child.exitCode === null && this.child.signalCode === null) this.forceKilled = true;
    this.#killProcessTree();
    const exitOutcome = await raceDeadline(this.completion, this.killExitTimeoutMs);
    const failure = this.#buildFailureError(this.#earlyExitMessage(exitOutcome.timedOut));
    if (exitOutcome.timedOut) this.killTimeoutError = failure;
    throw failure;
  }

  async #parseResponse(line, label) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      return await this.#failProtocol(`returned malformed JSON for ${label} (${error.message})`, error);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return await this.#failProtocol(`returned non-object JSON reply for ${label}`);
    }
    return parsed;
  }

  async #assertReplyWithinCap(line, label) {
    const replyBytes = Buffer.byteLength(line, "utf8");
    if (line.length > this.maxReplyBytes || replyBytes > this.maxReplyBytes) {
      await this.#failProtocol(
        `reply for ${label} exceeded ${this.maxReplyBytes}-byte cap (${replyBytes} bytes)`,
      );
    }
  }

  async #readReplyLine(label, remainingMs) {
    const readOutcome = await raceDeadline(
      Promise.race([this.iterator.next(), this.#cancelPromise]),
      remainingMs,
    );
    if (this.cancelledSignal !== null) await this.#throwCancelled();
    if (readOutcome.timedOut) {
      await this.#failProtocol(`request ${label} timed out after ${this.requestTimeoutMs} ms`);
    }
    if (this.oversizeBytes !== null) {
      await this.#failProtocol(
        `reply for ${label} exceeded ${this.maxReplyBytes}-byte cap (${this.oversizeBytes} bytes)`,
      );
    }
    const next = readOutcome.value;
    if (next.done) await this.#failEarlyExit();
    await this.#assertReplyWithinCap(next.value, label);
    return next.value;
  }

  async request(value) {
    const label = typeof value?.action === "string" ? value.action : "unknown";
    const startedAt = performance.now();
    await this.#writeLine(`${JSON.stringify(value)}\n`, this.requestTimeoutMs);
    const elapsedMs = Math.floor(performance.now() - startedAt);
    const remainingMs = Math.max(1, this.requestTimeoutMs - elapsedMs);
    const rawLine = await this.#readReplyLine(label, remainingMs);
    const response = await this.#parseResponse(rawLine, label);
    if (response.ok !== true) {
      throw new Error(`Fixture 019 worker failure: ${response.error}`);
    }
    return response.result;
  }

  #throwRecordedKillFailure() {
    if (this.killTimeoutError) throw this.killTimeoutError;
    if (this.killError) throw this.killError;
  }

  async #finishCancelledOrForceKilledClose() {
    if (this.signalHandling !== null) await this.signalHandling;
    this.#throwRecordedKillFailure();
    if (this.cancelledSignal !== null && !this.#cancellationReported) {
      this.#cancellationReported = true;
      throw this.cancellationError();
    }
  }

  async #drainStderrAfterExit(timeoutMs) {
    const { stderr } = this.child;
    if (stderr === null || stderr.readableEnded || stderr.destroyed) return;
    const drainMs = Math.min(Math.max(1, timeoutMs), 250);
    let onDone;
    const ended = new Promise((resolve) => {
      onDone = resolve;
      stderr.on("end", onDone);
      stderr.on("close", onDone);
      stderr.on("error", onDone);
    });
    try {
      await raceDeadline(ended, drainMs);
    } finally {
      stderr.off("end", onDone);
      stderr.off("close", onDone);
      stderr.off("error", onDone);
      if (!stderr.destroyed) stderr.destroy();
    }
  }

  async close() {
    try {
      if (this.forceKilled) {
        await this.#finishCancelledOrForceKilledClose();
        return;
      }
      const startedAt = performance.now();
      this.child.stdin.end();
      this.lines.close();
      const outcome = await raceDeadline(
        Promise.race([this.completion, this.#cancelPromise]),
        this.closeTimeoutMs,
      );
      if (this.cancelledSignal !== null) {
        await this.#finishCancelledOrForceKilledClose();
        return;
      }
      if (outcome.timedOut) {
        await this.#failProtocol(`close timed out after ${this.closeTimeoutMs} ms`);
      }
      const completion = outcome.value;
      if (completion.error) throw completion.error;
      this.#throwRecordedKillFailure();
      const remainingMs = this.closeTimeoutMs - Math.floor(performance.now() - startedAt);
      await this.#drainStderrAfterExit(remainingMs);
      if (completion.code !== 0) {
        throw new Error(`Fixture 019 worker exited ${completion.code ?? completion.signal}: ${this.stderr}`);
      }
    } finally {
      this.#removeSignalHandlers();
    }
  }
}

function forwardWorkerStderrWarning(worker, stderrSink) {
  const text = worker.stderr;
  if (text.length === 0) return;
  const truncationNote = worker.stderrTruncated
    ? ` (stderr truncated to last ${worker.maxStderrBytes} bytes)`
    : "";
  const body = text.endsWith("\n") ? text : `${text}\n`;
  stderrSink.write(`Fixture 019 worker warning${truncationNote}: ${body}`);
}

// withPythonWorker aborts without spawning when a CLI signal is already pending; otherwise it
// runs action against a fresh worker, closes it, and forwards any buffered worker stderr to
// stderrSink on clean success. A close failure or signal cancellation after an otherwise
// completed action is raised; after a failed action a close failure is combined with it,
// the action's error first and as the cause.
async function withPythonWorker(action, workerOptions = {}) {
  const { stderrSink = process.stderr, ...spawnOptions } = workerOptions;
  assertStderrSink(stderrSink);
  throwIfCliSignalPending();
  const worker = new PythonWorker(spawnOptions);
  let result;
  try {
    result = await action(worker);
  } catch (error) {
    throw await failureAfterClosing(worker, error);
  }
  await worker.close();
  if (worker.cancelledSignal !== null) {
    throw worker.cancellationError();
  }
  forwardWorkerStderrWarning(worker, stderrSink);
  return result;
}

// failureAfterClosing returns the action error after closing the worker, combining a close
// failure with it while preserving the action error first and as the cause.
async function failureAfterClosing(worker, error) {
  try {
    await worker.close();
    return error;
  } catch (closeError) {
    return new AggregateError(
      [error, closeError],
      `${error.message} Closing the Fixture 019 worker also failed: ${closeError.message}`,
      { cause: error },
    );
  }
}

// verifyWorkerEnvironment returns the worker's runtime record only if it matches the loaded
// environment lock, refusing a mismatched runtime before execution or analysis.
async function verifyWorkerEnvironment(inputs, worker) {
  const actual = await worker.request({ action: "environment" });
  return assertFixture019Runtime(actual, inputs.environment, worker.command);
}

function workUnits(inputs) {
  return inputs.track.makeUnits(inputs);
}

async function assertMatchingMetadata(file, value, cause) {
  await assertRegularOutputFile(file);
  const existing = await loadJson(file);
  if (canonicalize(existing) !== canonicalize(value)) {
    throw new Error(`Refusing to replace non-identical ${path.basename(file)}.`, { cause });
  }
}

async function linkMetadata(temporary, destination, file = destination) {
  try {
    await link(temporary, destination);
  } catch (cause) {
    if (!["EPERM", "ENOTSUP", "EXDEV"].includes(cause.code)) throw cause;
    throw new Error(
      `Fixture 019 cannot publish ${path.basename(file)} atomically: `
      + `the output directory does not support hard links (${cause.code}). `
      + "Use an output directory on a filesystem with hard-link support.",
      { cause },
    );
  }
}

async function publishMetadata(temporary, file, value) {
  try {
    await linkMetadata(temporary, file);
  } catch (cause) {
    if (cause.code !== "EEXIST") throw cause;
    await assertMatchingMetadata(file, value, cause);
  }
}

async function removeMetadataTemp(temporary) {
  try {
    await unlink(temporary);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function probeHardLinks(directory, file) {
  const probePath = () => path.join(directory, `.fixture-019-link-probe.${randomUUID()}.tmp`);
  const source = probePath();
  const destination = probePath();
  const handle = await open(source, "wx", 0o600);
  let linked = false;
  try {
    await handle.close();
    await linkMetadata(source, destination, file);
    linked = true;
  } finally {
    // A failed link may have collided with a name we do not own.
    try {
      if (linked) await removeMetadataTemp(destination);
    } finally {
      await removeMetadataTemp(source);
    }
  }
}

async function withMetadataDeadline(pending, timeoutMs, timeoutError) {
  const outcome = await raceDeadline(pending, timeoutMs, { keepAlive: true });
  if (!outcome.timedOut) return;
  // Neither staging nor the probe can be cancelled. Consume any late rejection.
  void pending.catch(() => undefined);
  throw timeoutError();
}

function requireHardLinks(directory, file, timeoutMs) {
  // A late probe can only affect its own unique temporary names.
  return withMetadataDeadline(probeHardLinks(directory, file), timeoutMs,
    () => new Error(`Fixture 019 hard-link preflight timed out in ${directory}.`));
}

async function stageStableJson(file, value) {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await publishMetadata(temporary, file, value);
  } finally {
    await removeMetadataTemp(temporary);
  }
}

export class Fixture019PublicationPendingError extends Error {
  constructor(file, directory) {
    super(
      `Fixture 019 publication of ${file} timed out. The runner kept the lock ${directory}.fixture-019.lock. `
      + "Confirm no runner or worker is active, then delete the lock and rerun.",
    );
    this.name = "Fixture019PublicationPendingError";
    this.code = "FIXTURE_019_PUBLICATION_PENDING";
  }
}

async function writeStableJson(file, value, directory, timeoutMs) {
  try {
    await assertMatchingMetadata(file, value);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await withMetadataDeadline(stageStableJson(file, value), timeoutMs,
      () => new Fixture019PublicationPendingError(file, directory));
  }
}

function publicationPending(error) {
  // Worker shutdown can wrap the publication failure in an AggregateError.
  let current = error;
  for (let depth = 0; current && depth < 16; depth += 1) {
    if (current instanceof Fixture019PublicationPendingError) return true;
    current = current.cause;
  }
  return false;
}

async function withMetadataLock(directory, file, timeoutMs, action) {
  assertProvisionTimeout("publicationTimeoutMs", timeoutMs);
  const lock = await acquireLock(directory, "fixture-019");
  let retain = false;
  try {
    await requireHardLinks(directory, file, timeoutMs);
    const destination = path.dirname(file);
    if (destination !== directory) {
      await assertSafeOutputPath(destination);
      await mkdir(destination, { recursive: true });
      await assertSafeOutputPath(destination, { requireExisting: true });
      await requireHardLinks(destination, file, timeoutMs);
    }
    return await action((value) => writeStableJson(file, value, directory, timeoutMs));
  } catch (error) {
    retain = publicationPending(error);
    throw error;
  } finally {
    if (retain) await lock.retain();
    else await lock.release();
  }
}

function runIdentity(inputs) {
  const { track } = inputs;
  const body = {
    schema: 1,
    artifact: "fixture-019",
    runner_version: track.runnerVersion,
    protocol: track.recordProtocol,
    claim_scope: [...track.claimScope],
    profile: inputs.config.profile,
    config_sha256: sha256Hex(canonicalize(inputs.config)),
    seeds_commitment: inputs.seedDocument.commitment,
    environment_sha256: sha256Hex(canonicalize(inputs.environment)),
    source_hashes: inputs.sourceHashes,
  };
  return { ...body, run_id: sha256Hex(canonicalize(body)) };
}

function buildRunRecord({
  identity,
  profile,
  executionReceipt,
  environment,
  expectedWorkUnits,
  ledgerSummary,
  rawPath,
  checkpointPath,
}) {
  return {
    ...identity,
    command_profile: profile,
    execution_receipt: executionReceipt,
    environment,
    expected_work_units: expectedWorkUnits,
    ledger: ledgerSummary,
    raw_path: path.relative(repositoryRoot, rawPath).replaceAll("\\", "/"),
    checkpoint_path: path.relative(repositoryRoot, checkpointPath).replaceAll("\\", "/"),
    confirmation_seed_state: "pending-private-escrow-unavailable",
    held_out_seed_state: "pending-private-escrow-unavailable",
    measured_energy_present: false,
    claim_eligible: false,
    scientific_result: false,
  };
}

// executeFixture019 runs or resumes the profile's work units under the output-directory lock
// with a lock-verified interpreter, and returns the directory and the complete run record.
// The record stays claim-ineligible and carries no scientific result.
export async function executeFixture019({
  protocol = "fm-t02",
  profile,
  output,
  resume = false,
  publicationTimeoutMs = OUTPUT_LOCK_IO_TIMEOUT_MS,
  executionEnvironment = process.env,
  executionRuntime = process,
  stderrSink = process.stderr,
}) {
  assertStderrSink(stderrSink);
  const track = resolveProtocol(protocol);
  const inputs = await loadInputs(profile, track);
  const executionReceipt = createExperimentExecutionReceipt({
    artifact: "fixture-019",
    command: profile === "smoke" ? "smoke" : "run",
    profile,
    environment: executionEnvironment,
    runtime: executionRuntime,
  });
  const directory = outputDirectory(output);
  await prepareRunDirectory(directory, resume);
  const file = path.join(directory, "run.json");
  return withMetadataLock(directory, file, publicationTimeoutMs, (publish) => {
    const identity = runIdentity(inputs);
    const rawPath = path.join(directory, "raw-events.jsonl");
    const checkpointPath = path.join(directory, "checkpoint.json");
    return withPythonWorker(async (worker) => {
      const environment = await verifyWorkerEnvironment(inputs, worker);
      const ledger = await openRunLedger(rawPath, checkpointPath, identity, track);
      const units = workUnits(inputs);
      await simulateRemainingUnits(worker, ledger, units, track);
      const run = buildRunRecord({
        identity,
        profile,
        executionReceipt,
        environment,
        expectedWorkUnits: units.length,
        ledgerSummary: ledger.summary(),
        rawPath,
        checkpointPath,
      });
      if (run.ledger.completed_work_units !== units.length) throw new Error("Fixture 019 run is incomplete.");
      await publish(run);
      return { directory, run };
    }, { stderrSink });
  });
}

async function isNonemptyRawWithoutCheckpoint(rawPath, checkpointPath) {
  try {
    await readFile(checkpointPath);
    return false;
  } catch (checkpointError) {
    if (checkpointError?.code !== "ENOENT") return false;
  }
  try {
    return (await readFile(rawPath)).byteLength > 0;
  } catch {
    return false;
  }
}

// openRunLedger opens the checkpoint ledger bound to the supplied run identity
// and the Fixture 019 record contract, refuses adopting a nonempty ledger without checkpoint.json, and
// writes an initial 0-record identity-bound checkpoint before the first append.
// The test covers the checkpoint, not the record contract.
// Test: "fresh run writes initial checkpoint before first append and resume refuses missing or mismatched stale checkpoint"
async function openRunLedger(rawPath, checkpointPath, identity, track) {
  let ledger;
  try {
    ledger = await openCheckpointLedger({
      artifact: "fixture-019",
      ledgerFormat: track.ledgerFormat,
      rawPath,
      checkpointPath,
      runIdentity: identity,
      scientificPayload: track.scientificPayload,
      workKey: track.recordWorkKey,
      assertRecord: track.assertRecord,
    });
  } catch (error) {
    if (await isNonemptyRawWithoutCheckpoint(rawPath, checkpointPath)) {
      throw new Error(
        "Fixture 019 cannot adopt a ledger without its identity-bound checkpoint.",
        { cause: error },
      );
    }
    throw error;
  }
  const summary = ledger.summary();
  if (summary.records > 0 && summary.checkpoint_status === "missing") {
    throw new Error("Fixture 019 cannot adopt a ledger without its identity-bound checkpoint.");
  }
  if (summary.checkpoint_status === "missing") {
    await ledger.saveCheckpoint();
  }
  return ledger;
}

// prepareRunDirectory rejects an output redirected outside the repository. It
// also throws when the output's existence does not match the resume request or
// a run file is not a regular file. The test covers only the redirected output.
// Test: "output creation refuses a repository junction redirected outside the repository"
async function prepareRunDirectory(directory, resume) {
  await assertSafeOutputPath(directory);
  await mkdir(path.dirname(directory), { recursive: true });
  let exists = true;
  try {
    await access(directory);
  } catch {
    exists = false;
  }
  if (exists && !resume) throw new Error("Fixture 019 output already exists; use --resume true.");
  if (!exists && resume) throw new Error("Fixture 019 cannot resume a missing output directory.");
  if (!exists) await mkdir(directory);
  await assertSafeOutputPath(directory, { requireExisting: true });
  await Promise.all([
    "raw-events.jsonl",
    "checkpoint.json",
    "run.json",
  ].map((name) => assertRegularOutputFile(path.join(directory, name), { allowMissing: true })));
}

// simulateRemainingUnits runs only unfinished work, throws when the worker
// answers for another unit, and refreshes a stale checkpoint even when no units
// remain. The test covers the refresh, not a wrong answer.
// Test: "resume refreshes stale checkpoint when no units remain, refuses missing checkpoint, and leaves current checkpoint untouched"
async function simulateRemainingUnits(worker, ledger, units, track) {
  const remaining = remainingWorkUnits(units, ledger.completedWorkKeys(), track.unitWorkKey);
  for (const unit of remaining) {
    const event = await worker.request({ action: track.workerAction, ...unit });
    if (track.recordWorkKey(event) !== track.unitWorkKey(unit)) {
      throw new Error("Fixture 019 worker returned the wrong work unit.");
    }
    await ledger.append(event);
    await ledger.saveCheckpoint();
  }
  if (ledger.summary().checkpoint_status !== "current") {
    await ledger.saveCheckpoint();
  }
}

async function readValidatedRecords(directory, track) {
  const rawText = await readFile(path.join(directory, "raw-events.jsonl"), "utf8");
  if (rawText.length > 0 && !rawText.endsWith("\n")) throw new Error("Fixture 019 raw ledger has a torn tail.");
  const records = [];
  let previousHash = "0".repeat(64);
  const scientificDigest = createHash("sha256");
  for (const [sequence, line] of rawText.split(/\r?\n/u).filter(Boolean).entries()) {
    const record = JSON.parse(line);
    track.assertRecord(record, { sequence, previousHash });
    scientificDigest.update(canonicalize(track.scientificPayload(record)));
    previousHash = record.integrity.record_sha256;
    records.push(record);
  }
  return {
    records,
    rawSha256: createHash("sha256").update(rawText).digest("hex"),
    scientificPayloadSha256: scientificDigest.digest("hex"),
    completedWorkUnitsSha256: sha256Hex(canonicalize(records.map(track.recordWorkKey).sort())),
    previousHash,
  };
}

const CHECKPOINT_ENVELOPE_KEYS = Object.freeze([
  "schema",
  "artifact",
  "ledger_format",
  "records",
  "scientific_payload_sha256",
  "hash_chain_sha256",
  "completed_work_units_sha256",
  "run_identity",
  "checkpoint_sha256",
]);

function assertVerifiedCheckpoint(checkpoint, freshIdentity, raw, track) {
  if (!exactKeys(checkpoint, CHECKPOINT_ENVELOPE_KEYS)) {
    throw new Error("Fixture 019 checkpoint has missing or unknown fields.");
  }
  if (checkpoint.ledger_format !== track.ledgerFormat) {
    throw new Error(
      `Fixture 019 checkpoint ledger_format ${String(checkpoint.ledger_format)} disagrees with ${track.ledgerFormat}.`,
    );
  }
  const { checkpoint_sha256: checkpointSha256, ...checkpointBody } = checkpoint;
  const boundChecks = [
    checkpoint.schema === 1,
    checkpoint.artifact === "fixture-019",
    checkpointSha256 === sha256Hex(canonicalize(checkpointBody)),
    canonicalize(checkpoint.run_identity) === canonicalize(freshIdentity),
    checkpoint.records === raw.records.length,
    checkpoint.scientific_payload_sha256 === raw.scientificPayloadSha256,
    checkpoint.hash_chain_sha256 === raw.previousHash,
    checkpoint.completed_work_units_sha256 === raw.completedWorkUnitsSha256,
  ];
  if (!boundChecks.every(Boolean)) {
    throw new Error("Fixture 019 checkpoint is not bound to the fresh run/source/environment identity.");
  }
}

async function verifyFrozenRunIdentity(
  directory,
  run,
  raw,
  inputs,
  { executionEnvironment = process.env, executionRuntime = process } = {},
) {
  const freshIdentity = runIdentity(inputs);
  for (const [field, expected] of Object.entries(freshIdentity)) {
    if (canonicalize(run[field]) !== canonicalize(expected)) {
      throw new Error(`Fixture 019 frozen run identity changed at ${field}.`);
    }
  }
  if (run.command_profile !== run.profile) throw new Error("Fixture 019 command profile is not frozen to the run profile.");
  assertCurrentExperimentExecutionIdentity(run.execution_receipt, {
    artifact: "fixture-019",
    profile: run.profile,
    environment: executionEnvironment,
    runtime: executionRuntime,
  });
  if (
    run.ledger.records !== raw.records.length
    || run.ledger.completed_work_units !== raw.records.length
    || run.ledger.scientific_payload_sha256 !== raw.scientificPayloadSha256
    || run.ledger.hash_chain_sha256 !== raw.previousHash
    || run.ledger.checkpoint_status !== "current"
  ) throw new Error("Fixture 019 run metadata disagree with the recomputed raw ledger.");

  const checkpoint = await loadJson(path.join(directory, "checkpoint.json"));
  assertVerifiedCheckpoint(checkpoint, freshIdentity, raw, inputs.track);
  return freshIdentity;
}

// loadVerifiedRun reads run.json and the raw ledger, checks both against a fresh run
// identity, and requires the complete declared work-unit population.
async function loadVerifiedRun(directory, executionIdentity = {}) {
  await assertSafeOutputPath(directory, { requireExisting: true });
  await Promise.all([
    "raw-events.jsonl",
    "checkpoint.json",
    "run.json",
  ].map((name) => assertRegularOutputFile(path.join(directory, name))));
  const run = await loadJson(path.join(directory, "run.json"));
  if (run.artifact !== "fixture-019") {
    throw new Error("Fixture 019 run metadata disagree with its raw ledger.");
  }
  const track = protocolFromRecordProtocol(run.protocol);
  if (executionIdentity.protocol !== undefined) {
    const requested = resolveProtocol(executionIdentity.protocol);
    if (requested.recordProtocol !== track.recordProtocol) {
      throw new Error(`Fixture 019 run protocol ${run.protocol} disagrees with --protocol ${executionIdentity.protocol}.`);
    }
  }
  const [raw, inputs] = await Promise.all([
    readValidatedRecords(directory, track),
    loadInputs(run.profile, track),
  ]);
  await verifyFrozenRunIdentity(directory, run, raw, inputs, executionIdentity);
  const expected = workUnits(inputs).map(track.unitWorkKey).sort();
  const observed = raw.records.map(track.recordWorkKey).sort();
  if (canonicalize(expected) !== canonicalize(observed)) throw new Error("Fixture 019 work-unit population is incomplete.");
  return { run, raw, inputs, track };
}

const RESAMPLE_FILENAMES = Object.freeze([
  "primary-sign-vectors.i8",
  "primary-bootstrap-indices.u32le",
]);

async function lstatExistingScratch(scratchPath) {
  try {
    return await lstat(scratchPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("Fixture 019 scratch directory does not exist.", { cause: error });
    }
    throw error;
  }
}

async function assertSafeScratchDirectory(scratchPath, runDirectory) {
  if (isInside(runDirectory, scratchPath)) {
    throw new Error("Fixture 019 temporary validation directory must remain outside the run.");
  }
  const information = await lstatExistingScratch(scratchPath);
  if (information.isSymbolicLink()) {
    throw new Error("Fixture 019 scratch directory refuses symbolic-link or reparse-point traversal.");
  }
  if (!information.isDirectory()) {
    throw new Error("Fixture 019 scratch path must be a directory.");
  }
  const [runReal, scratchReal] = await Promise.all([realpath(runDirectory), realpath(scratchPath)]);
  if (isInside(runReal, scratchReal)) {
    throw new Error("Fixture 019 temporary validation directory must remain outside the run.");
  }
}

async function assertRegularScratchFile(file, scratchRoot, { allowMissing = false } = {}) {
  try {
    const information = await lstat(file);
    if (information.isSymbolicLink() || !information.isFile()) {
      throw new Error(`Fixture 019 refuses non-regular scratch file ${path.basename(file)}.`);
    }
    const [rootReal, fileReal] = await Promise.all([realpath(scratchRoot), realpath(file)]);
    if (!isInside(rootReal, fileReal)) {
      throw new Error(`Fixture 019 scratch file ${path.basename(file)} resolves outside scratch.`);
    }
  } catch (error) {
    if (allowMissing && error?.code === "ENOENT") return;
    throw error;
  }
}

async function prepareAnalysisResampleDirectory(analysisDirectory, scratchRunDirectory) {
  const resampleDirectory = path.join(analysisDirectory, "resamples");
  if (scratchRunDirectory === null) {
    await assertSafeOutputPath(analysisDirectory);
    await mkdir(resampleDirectory, { recursive: true });
    await assertSafeOutputPath(resampleDirectory, { requireExisting: true });
    return resampleDirectory;
  }
  await assertSafeScratchDirectory(analysisDirectory, scratchRunDirectory);
  await mkdir(resampleDirectory, { recursive: true });
  await assertSafeScratchDirectory(resampleDirectory, scratchRunDirectory);
  return resampleDirectory;
}

async function assertAnalysisResampleFiles(resampleFiles, analysisDirectory, scratchRunDirectory, options = {}) {
  if (scratchRunDirectory === null) {
    await Promise.all(resampleFiles.map((file) => assertRegularOutputFile(file, options)));
    return;
  }
  await Promise.all(resampleFiles.map((file) => assertRegularScratchFile(file, analysisDirectory, options)));
}

// analyzeContrasts runs the worker's resampling analysis on the primary contrasts after
// checking that the worker environment still equals the frozen run environment.
async function analyzeContrasts(
  worker,
  { analysisDirectory, inputs, run, contrasts, scratchRunDirectory = null },
) {
  const currentEnvironment = await verifyWorkerEnvironment(inputs, worker);
  if (canonicalize(currentEnvironment) !== canonicalize(run.environment)) {
    throw new Error("Fixture 019 current worker environment differs from the frozen run environment.");
  }
  const resampleDirectory = await prepareAnalysisResampleDirectory(analysisDirectory, scratchRunDirectory);
  const resampleFiles = RESAMPLE_FILENAMES.map((name) => path.join(resampleDirectory, name));
  await assertAnalysisResampleFiles(resampleFiles, analysisDirectory, scratchRunDirectory, { allowMissing: true });
  const statistical = await worker.request({
    action: "analyze",
    protocol: inputs.track.analysisProtocol,
    contrasts,
    resamples: inputs.config.analysis_resamples,
    label: `${run.profile}-diagnostic`,
    persist_directory: resampleDirectory,
  });
  await assertAnalysisResampleFiles(resampleFiles, analysisDirectory, scratchRunDirectory);
  return statistical;
}

// analysisChecks returns diagnostic pass flags for population, record invariants, seed-pack
// unavailability and absent energy measurements, allowing callers to judge the run.
function analysisChecks(run, raw) {
  return {
    complete_work_unit_population: raw.records.length === run.expected_work_units,
    no_terminal_hard_gate_failure: raw.records.every((record) => record.terminal_status === "ok"),
    independent_evaluator_agreement: raw.records.every((record) => record.checks.independent_evaluator_agreement),
    balance_and_sale_identities: raw.records.every((record) => record.checks.balance_and_sale_identities),
    eta_zero_boundary: raw.records.filter((record) => record.cell === "eta-zero")
      .every((record) => record.checks.eta_zero_boundary),
    funding_call_at_most_once: raw.records.filter((record) => record.cell === "funding-on")
      .every((record) => record.truth.funding_call_count <= 1 && record.checks.funding_call_exactly_once),
    confirmation_seed_pack_unavailable: run.confirmation_seed_state === "pending-private-escrow-unavailable",
    held_out_seed_pack_unavailable: run.held_out_seed_state === "pending-private-escrow-unavailable",
    energy_claim_forbidden: run.measured_energy_present === false,
  };
}

// scientificEligibility returns world diversity, contrast variation and confirmation
// blockers, keeping confirmation ineligible while the private seed packs are unavailable.
function scientificEligibility(contrasts, base) {
  const contrastMean = contrasts.reduce((sum, value) => sum + value, 0) / contrasts.length;
  const contrastSampleSd = Math.sqrt(contrasts.reduce(
    (sum, value) => sum + (value - contrastMean) ** 2,
    0,
  ) / (contrasts.length - 1));
  const contrastRange = Math.max(...contrasts) - Math.min(...contrasts);
  const seedVariationReachesPrimary = contrastRange > 1e-12;
  return {
    distinct_generated_worlds: new Set(base.map((record) => record.world_sha256)).size,
    contrast_sample_sd: contrastSampleSd,
    contrast_range: contrastRange,
    seed_variation_reaches_primary_at_1e_12: seedVariationReachesPrimary,
    confirmation_eligible: false,
    blockers: [
      "confirmation and held-out seed packs are pending fresh private CSPRNG escrow and are unavailable",
      ...(seedVariationReachesPrimary ? [] : [
        "the frozen aggregate FM-T02 forecast endpoint is effectively seed-invariant because the Dirichlet residual allocation cancels under common non-primary shocks and proportional sales",
      ]),
    ],
  };
}

function t01AnalysisChecks(run, raw) {
  return {
    complete_work_unit_population: raw.records.length === run.expected_work_units,
    no_terminal_hard_gate_failure: raw.records.every((record) => record.terminal_status === "ok"),
    weights_nonnegative_and_unit_sum: raw.records.every((record) => record.checks.weights_nonnegative_and_unit_sum),
    es_at_least_var: raw.records.every((record) => record.checks.es_at_least_var),
    finite_estimates: raw.records.every((record) => record.checks.finite_estimates),
    independent_es_agreement: raw.records.every((record) => record.checks.independent_es_agreement),
    confirmation_seed_pack_unavailable: run.confirmation_seed_state === "pending-private-escrow-unavailable",
    held_out_seed_pack_unavailable: run.held_out_seed_state === "pending-private-escrow-unavailable",
    energy_claim_forbidden: run.measured_energy_present === false,
  };
}

function t01ArmProtectedSummary(records, portfolioName, armName) {
  const n = records.length;
  let falseSafe = 0;
  let falseUnsafe = 0;
  let abstained = 0;
  let coversTruth = 0;
  let lossSum = 0;
  for (const record of records) {
    const arm = record.portfolios[portfolioName][armName];
    const truthEs099 = record.truth[portfolioName].es_099;
    if (arm.false_safe) falseSafe += 1;
    if (arm.false_unsafe) falseUnsafe += 1;
    if (arm.abstained) abstained += 1;
    if (arm.upper_bound !== null && truthEs099 !== null && arm.upper_bound >= truthEs099) {
      coversTruth += 1;
    }
    lossSum += arm.scalar_loss;
  }
  return {
    replicates: n,
    false_safe_count: falseSafe,
    false_safe_rate: falseSafe / n,
    false_unsafe_count: falseUnsafe,
    false_unsafe_rate: falseUnsafe / n,
    abstained_count: abstained,
    abstained_rate: abstained / n,
    upper_bound_covers_truth_count: coversTruth,
    upper_bound_covers_truth_rate: coversTruth / n,
    mean_scalar_loss: lossSum / n,
  };
}

function t01ProtectedDiagnostics(records) {
  const out = {};
  for (const portfolioName of ["equal", "concentrated"]) {
    const byArm = {};
    for (const armName of FIXTURE_019_T01_DEPLOYABLE_ARMS) {
      byArm[armName] = t01ArmProtectedSummary(records, portfolioName, armName);
    }
    out[portfolioName] = byArm;
  }
  return out;
}

function t01ScientificEligibility(contrasts, records) {
  const mean = contrasts.reduce((sum, val) => sum + val, 0) / contrasts.length;
  const sampleSd = Math.sqrt(contrasts.reduce(
    (sum, val) => sum + (val - mean) ** 2,
    0,
  ) / (contrasts.length - 1));
  const range = Math.max(...contrasts) - Math.min(...contrasts);
  return {
    distinct_generated_worlds: new Set(records.map((record) => record.world_sha256)).size,
    contrast_sample_sd: sampleSd,
    contrast_range: range,
    seed_variation_reaches_primary_at_1e_12: range > 1e-12,
    confirmation_eligible: false,
    blockers: [
      "confirmation and held-out seed packs are pending fresh private CSPRNG escrow and are unavailable",
      "development-only FM-T01 smoke/diagnostic execution carries NO_RESULT authority; confirmation and transfer splits are not implemented",
    ],
  };
}

async function computeT02AnalysisSummary(analysisDirectory, run, raw, inputs, options = {}) {
  const { scratchRunDirectory = null, stderrSink = process.stderr } = options;
  const base = raw.records.filter((record) => record.cell === "base");
  const contrasts = base.map((record) => (
    0.8 * record.arms["one-pass"].forecast_loss - record.arms["full-fixed-point"].forecast_loss
  ));
  const statistical = await withPythonWorker((worker) => analyzeContrasts(worker, {
    analysisDirectory,
    inputs,
    run,
    contrasts,
    scratchRunDirectory,
  }), { stderrSink });
  const checks = analysisChecks(run, raw);
  return {
    schema: 1,
    artifact: "fixture-019",
    protocol: "FM-T02-forecast",
    claim_scope: ["C-1481"],
    profile: run.profile,
    run_id: run.run_id,
    raw_events_sha256: raw.rawSha256,
    raw_terminal_sha256: raw.previousHash,
    work_units: raw.records.length,
    seed_clusters: base.length,
    diagnostic_primary: {
      estimand: "0.8 * L_one_pass - L_full_fixed_point",
      unit: "1",
      contrasts,
      statistical,
    },
    scientific_eligibility: scientificEligibility(contrasts, base),
    checks,
    decision: Object.values(checks).every(Boolean) ? "diagnostic-pass" : "diagnostic-fail",
    multiplicity_placeholder: {
      family: "FM-T01-through-FM-T10",
      unimplemented_protocol_p_values: 9,
      confirmatory_holm_applied: false,
    },
    measured_energy_present: false,
    energy_conclusion_allowed: false,
    confirmation_executed: false,
    transfer_executed: false,
    claim_eligible: false,
    scientific_result: false,
    interpretation: "Development-only plumbing and falsification diagnostics. The current aggregate forecast endpoint is effectively seed-invariant and is not eligible for confirmation; no financial, AI-system, or energy result.",
  };
}

async function computeT01AnalysisSummary(analysisDirectory, run, raw, inputs, options = {}) {
  const { scratchRunDirectory = null, stderrSink = process.stderr } = options;
  const ordered = [...raw.records].sort((left, right) => left.replicate - right.replicate);
  const contrasts = ordered.map((record) => (
    0.9 * record.portfolios.concentrated["mean-variance"].scalar_loss
    - record.portfolios.concentrated["acerbi-tasche-es-099"].scalar_loss
  ));
  const statistical = await withPythonWorker((worker) => analyzeContrasts(worker, {
    analysisDirectory,
    inputs,
    run,
    contrasts,
    scratchRunDirectory,
  }), { stderrSink });
  const checks = t01AnalysisChecks(run, raw);
  return {
    schema: 1,
    artifact: "fixture-019",
    protocol: "FM-T01-tail",
    claim_scope: ["C-1480"],
    result_authority: "NO_RESULT",
    profile: run.profile,
    run_id: run.run_id,
    raw_events_sha256: raw.rawSha256,
    raw_terminal_sha256: raw.previousHash,
    work_units: raw.records.length,
    seed_clusters: ordered.length,
    diagnostic_primary: {
      estimand: "0.9 * L_mean_variance - L_AT_ES_099",
      portfolio: "concentrated",
      unit: "decision-loss-unit",
      contrasts,
      statistical,
    },
    protected_diagnostics: t01ProtectedDiagnostics(ordered),
    scientific_eligibility: t01ScientificEligibility(contrasts, ordered),
    checks,
    decision: Object.values(checks).every(Boolean) ? "diagnostic-pass" : "diagnostic-fail",
    multiplicity_placeholder: {
      family: "FM-T01-through-FM-T10",
      unimplemented_protocol_p_values: 8,
      confirmatory_holm_applied: false,
    },
    measured_energy_present: false,
    energy_conclusion_allowed: false,
    confirmation_executed: false,
    transfer_executed: false,
    claim_eligible: false,
    scientific_result: false,
    interpretation: "Development-only FM-T01 tail-aggregation plumbing and diagnostics under NO_RESULT authority. Confirmation and transfer splits are not executed and private seed packs remain unavailable; no financial, compliance, AI-system, or energy result.",
  };
}

async function recomputeAnalysisInDirectory(
  directory,
  analysisDirectory,
  executionIdentity = {},
  { scratchRunDirectory = null, stderrSink = process.stderr } = {},
) {
  assertStderrSink(stderrSink);
  const { run, raw, inputs, track } = await loadVerifiedRun(directory, executionIdentity);
  const computeOptions = { scratchRunDirectory, stderrSink };
  if (track.cli === "fm-t01") {
    return computeT01AnalysisSummary(analysisDirectory, run, raw, inputs, computeOptions);
  }
  return computeT02AnalysisSummary(analysisDirectory, run, raw, inputs, computeOptions);
}

// Both callers hold the output lock while the worker publishes resamples.
function computeFixture019AnalysisUnlocked(directory, executionIdentity, stderrSink) {
  return recomputeAnalysisInDirectory(directory, path.join(directory, "analysis"), executionIdentity, {
    stderrSink,
  });
}

// computeFixture019Analysis returns diagnostics recomputed from a verified complete run and
// matching worker runtime, preserving the prohibition on scientific and energy claims.
export async function computeFixture019Analysis(output, options = {}) {
  const { stderrSink = process.stderr, ...executionIdentity } = options;
  assertStderrSink(stderrSink);
  const directory = outputDirectory(output);
  await assertSafeOutputPath(directory, { requireExisting: true });
  const lock = await acquireLock(directory, "fixture-019");
  try {
    return await computeFixture019AnalysisUnlocked(directory, executionIdentity, stderrSink);
  } finally {
    await lock.release();
  }
}

export async function analyzeFixture019(output, options = {}) {
  const {
    stderrSink = process.stderr,
    publicationTimeoutMs = OUTPUT_LOCK_IO_TIMEOUT_MS,
    ...executionIdentity
  } = options;
  assertStderrSink(stderrSink);
  const directory = outputDirectory(output);
  await assertSafeOutputPath(directory, { requireExisting: true });
  const analysisDirectory = path.join(directory, "analysis");
  const file = path.join(analysisDirectory, "summary.json");
  return withMetadataLock(directory, file, publicationTimeoutMs, async (publish) => {
    const summary = await computeFixture019AnalysisUnlocked(directory, executionIdentity, stderrSink);
    await assertSafeOutputPath(analysisDirectory, { requireExisting: true });
    await publish(summary);
    if (summary.decision !== "diagnostic-pass") throw new Error("Fixture 019 diagnostic checks failed.");
    return summary;
  });
}

async function assertStoredRunAndAnalysisFiles(directory) {
  const analysisDirectory = path.join(directory, "analysis");
  const resampleDirectory = path.join(analysisDirectory, "resamples");
  await assertSafeOutputPath(analysisDirectory, { requireExisting: true });
  await assertSafeOutputPath(resampleDirectory, { requireExisting: true });
  const required = [
    path.join(directory, "raw-events.jsonl"),
    path.join(directory, "checkpoint.json"),
    path.join(directory, "run.json"),
    path.join(analysisDirectory, "summary.json"),
    ...RESAMPLE_FILENAMES.map((name) => path.join(resampleDirectory, name)),
  ];
  const entries = await Promise.all(required.map((file) => stat(file)));
  if (entries.some((entry) => !entry.isFile())) {
    throw new Error("Fixture 019 output contains a missing required file.");
  }
  await Promise.all(required.map((file) => assertRegularOutputFile(file)));
}

async function assertResampleDigestsMatch(
  storedResampleDir,
  recomputedResampleDir,
  stored,
  readStoredFile = readFile,
) {
  const [storedSign, storedIndex, recomputedSign, recomputedIndex] = await Promise.all([
    fileSha256(path.join(storedResampleDir, "primary-sign-vectors.i8"), readStoredFile),
    fileSha256(path.join(storedResampleDir, "primary-bootstrap-indices.u32le"), readStoredFile),
    fileSha256(path.join(recomputedResampleDir, "primary-sign-vectors.i8")),
    fileSha256(path.join(recomputedResampleDir, "primary-bootstrap-indices.u32le")),
  ]);
  const statistical = stored?.diagnostic_primary?.statistical;
  const checks = [
    recomputedSign === storedSign,
    recomputedSign === statistical?.sign_vectors_sha256,
    recomputedIndex === storedIndex,
    recomputedIndex === statistical?.bootstrap_indices_sha256,
  ];
  if (!checks.every(Boolean)) {
    throw new Error("Fixture 019 stored resample files do not match recomputed analysis.");
  }
}

async function resolveValidationScratchBase(runDirectory, scratchDirectory) {
  if (scratchDirectory === undefined) {
    // The default sits beside the run: read-only images mount only the results volume
    // writable, so the system temporary directory is not a safe default there.
    const runParent = path.dirname(runDirectory);
    await assertSafeScratchDirectory(runParent, runDirectory);
    return runParent;
  }
  if (typeof scratchDirectory !== "string" || scratchDirectory === "") {
    throw new Error("Fixture 019 scratch directory must be a non-empty path.");
  }
  const resolvedScratch = path.resolve(scratchDirectory);
  await assertSafeScratchDirectory(resolvedScratch, runDirectory);
  return resolvedScratch;
}

const READ_ONLY_SCRATCH_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

function wrapDefaultScratchCreateError(error, baseDirectory, scratchDirectory) {
  if (scratchDirectory !== undefined || !READ_ONLY_SCRATCH_CODES.has(error?.code)) {
    return error;
  }
  const wrapped = new Error(
    `Fixture 019 cannot create a temporary validation directory in ${baseDirectory}: `
    + `the run's parent directory is not writable (${error.code}); pass --scratch <dir>.`,
    { cause: error },
  );
  wrapped.code = error.code;
  return wrapped;
}

async function createValidationScratchDirectory(
  runDirectory,
  scratchDirectory,
  createTempDir = mkdtemp,
) {
  const baseDirectory = await resolveValidationScratchBase(runDirectory, scratchDirectory);
  let created;
  try {
    created = await createTempDir(path.join(baseDirectory, "fixture-019-validate-"));
  } catch (error) {
    throw wrapDefaultScratchCreateError(error, baseDirectory, scratchDirectory);
  }
  try {
    await assertSafeScratchDirectory(created, runDirectory);
    return created;
  } catch (error) {
    await rm(created, { recursive: true, force: true });
    throw error;
  }
}

export async function validateFixture019(output, options = {}) {
  const {
    scratchDirectory,
    readStoredFile = readFile,
    createTempDir = mkdtemp,
    stderrSink = process.stderr,
    ...executionIdentity
  } = options;
  assertWorkerHook("readStoredFile", readStoredFile);
  assertWorkerHook("createTempDir", createTempDir);
  assertStderrSink(stderrSink);
  const directory = outputDirectory(output);
  await assertSafeOutputPath(directory, { requireExisting: true });
  await assertStoredRunAndAnalysisFiles(directory);
  const tempAnalysisDir = await createValidationScratchDirectory(
    directory,
    scratchDirectory,
    createTempDir,
  );
  try {
    const expected = await recomputeAnalysisInDirectory(directory, tempAnalysisDir, executionIdentity, {
      scratchRunDirectory: directory,
      stderrSink,
    });
    const stored = await loadJson(path.join(directory, "analysis", "summary.json"), readStoredFile);
    if (canonicalize(expected) !== canonicalize(stored)) {
      throw new Error("Fixture 019 stored analysis is not reproducible.");
    }
    await assertResampleDigestsMatch(
      path.join(directory, "analysis", "resamples"),
      path.join(tempAnalysisDir, "resamples"),
      stored,
      readStoredFile,
    );
    return { valid: true, decision: expected.decision, claim_eligible: false, scientific_result: false };
  } finally {
    await rm(tempAnalysisDir, { recursive: true, force: true });
  }
}

// prepareFixture019 validates profile inputs and the worker runtime, returning environment
// and work-count readiness metadata without granting claim eligibility.
export async function prepareFixture019(
  profile,
  { protocol = "fm-t02", stderrSink = process.stderr } = {},
) {
  assertStderrSink(stderrSink);
  const track = resolveProtocol(protocol);
  const inputs = await loadInputs(profile, track);
  const environment = await withPythonWorker(
    (worker) => verifyWorkerEnvironment(inputs, worker),
    { stderrSink },
  );
  return {
    prepared: true,
    artifact: "fixture-019",
    ...(track.cli === "fm-t01" ? { protocol: track.recordProtocol } : {}),
    profile,
    work_units: workUnits(inputs).length,
    environment,
    confirmation_seed_state: "pending-private-escrow-unavailable",
    held_out_seed_state: "pending-private-escrow-unavailable",
    claim_eligible: false,
  };
}

async function runMainAction(
  action,
  options,
  executionEnvironment,
  executionRuntime,
  { readStoredFile, stderrSink },
) {
  const executionIdentity = {
    executionEnvironment,
    executionRuntime,
    ...(options.protocol !== undefined ? { protocol: options.protocol } : {}),
  };
  if (action === "prepare") {
    const prepared = await prepareFixture019(options.profile, {
      protocol: options.protocol,
      stderrSink,
    });
    console.log(JSON.stringify(prepared, null, 2));
    return;
  }
  if (action === "smoke" || action === "run") {
    const result = await executeFixture019({
      protocol: options.protocol,
      profile: options.profile,
      output: options.output,
      resume: options.resume === "true",
      executionEnvironment,
      executionRuntime,
      stderrSink,
    });
    const relativeOutput = path.relative(repositoryRoot, result.directory).replaceAll("\\", "/");
    console.log(JSON.stringify({ output: relativeOutput, run: result.run }, null, 2));
    return;
  }
  if (action === "analyze") {
    console.log(JSON.stringify(await analyzeFixture019(options.output, {
      ...executionIdentity,
      stderrSink,
    }), null, 2));
    return;
  }
  const validateOptions = {
    ...executionIdentity,
    readStoredFile,
    stderrSink,
    ...(options.scratch === undefined ? {} : { scratchDirectory: options.scratch }),
  };
  console.log(JSON.stringify(await validateFixture019(options.output, validateOptions), null, 2));
}

function assertSignalRuntime(executionRuntime) {
  if (
    typeof executionRuntime?.on !== "function"
    || typeof executionRuntime?.off !== "function"
  ) {
    throw new TypeError("executionRuntime must provide on and off signal listener methods.");
  }
}

function removeCliSignalListeners(executionRuntime, listeners) {
  for (const [signal, handler] of listeners) {
    executionRuntime.off(signal, handler);
  }
}

function installCliSignalListeners(executionRuntime, recordSignal) {
  assertSignalRuntime(executionRuntime);
  const listeners = [];
  try {
    for (const signal of WORKER_SIGNALS) {
      const handler = () => {
        recordSignal(signal);
      };
      executionRuntime.on(signal, handler);
      listeners.push([signal, handler]);
    }
    return listeners;
  } catch (error) {
    removeCliSignalListeners(executionRuntime, listeners);
    throw error;
  }
}

function resolveMainHooks({
  reRaiseSignal = defaultReRaiseSignal,
  readStoredFile = readFile,
  stderrSink = process.stderr,
} = {}) {
  assertWorkerHook("reRaiseSignal", reRaiseSignal);
  assertWorkerHook("readStoredFile", readStoredFile);
  assertStderrSink(stderrSink);
  return { reRaiseSignal, readStoredFile, stderrSink };
}

export async function main(
  argv = process.argv,
  executionEnvironment = process.env,
  executionRuntime = process,
  hooks = {},
) {
  const { reRaiseSignal, readStoredFile, stderrSink } = resolveMainHooks(hooks);
  const { action, options } = parseOptions(argv);
  assertExperimentExecutionEnvironment({
    artifact: "fixture-019",
    environment: executionEnvironment,
  });
  const cliSignalStore = createCliSignalStore();
  const signalListeners = installCliSignalListeners(executionRuntime, cliSignalStore.record);
  try {
    await cliSignalStorage.run(
      cliSignalStore,
      () => runMainAction(action, options, executionEnvironment, executionRuntime, {
        readStoredFile,
        stderrSink,
      }),
    );
  } finally {
    removeCliSignalListeners(executionRuntime, signalListeners);
    const recordedSignal = cliSignalStore.pending();
    if (recordedSignal !== null) {
      reRaiseSignal(recordedSignal);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}
