import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  FIXTURE_019_PYTHON_VARIABLE,
  assertFixture019Runtime,
  fixture019PythonCommand,
  provisionFixture019Python,
} from "./runner.mjs";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(fixtureRoot, "worker.py");
const pythonTimeoutMilliseconds = 10 * 60 * 1000;
const verifiedRuntimes = new Set();
let provisionedDefaultRuntime = false;

// readEnvironmentLock returns the fixture's pinned Python environment so test interpreters
// can be checked against the same lock as the runner.
function readEnvironmentLock() {
  return JSON.parse(readFileSync(path.join(fixtureRoot, "python-environment.lock.json"), "utf8"));
}

// execPython returns interpreter stdout from the fixture directory with a ten-minute
// timeout, propagating subprocess failures to the calling test.
function execPython(command, args, input, environment = process.env) {
  return execFileSync(command, args, {
    cwd: fixtureRoot,
    env: environment,
    input,
    encoding: "utf8",
    timeout: pythonTimeoutMilliseconds,
    windowsHide: true,
  });
}

// parseWorkerResponse returns a successful worker result and rejects malformed JSON or a
// worker failure so tests cannot treat an error response as output.
function parseWorkerResponse(output) {
  const response = JSON.parse(output.trim());
  if (response.ok !== true) throw new Error(response.error);
  return response.result;
}

// runtimeCacheKey binds command to the sorted environment entries so a cached probe
// never covers a modified environment.
function runtimeCacheKey(command, environment) {
  const entries = Object.entries(environment)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify([command, entries]);
}

// verifiedFixture019Python lazily provisions the cached runtime via provisionFixture019Python
// once per process when TWENTYW_FIXTURE_019_PYTHON is unset, resolves the interpreter via
// fixture019PythonCommand, and refuses it unless its worker environment matches the lock.
// One probe runs per (command, environment) pair per process.
export function verifiedFixture019Python(environment = process.env) {
  const configured = environment[FIXTURE_019_PYTHON_VARIABLE];
  if (!provisionedDefaultRuntime && (configured === undefined || configured === "")) {
    provisionFixture019Python(environment);
    provisionedDefaultRuntime = true;
  }
  const command = fixture019PythonCommand(environment);
  const runtimeKey = runtimeCacheKey(command, environment);
  if (verifiedRuntimes.has(runtimeKey)) return command;
  const actual = parseWorkerResponse(
    execPython(command, ["-B", workerPath], `${JSON.stringify({ action: "environment" })}\n`, environment),
  );
  assertFixture019Runtime(actual, readEnvironmentLock(), command);
  verifiedRuntimes.add(runtimeKey);
  return command;
}

// runFixture019Python returns stdout from a lock-verified interpreter, allowing tests to
// execute fixture Python code under the runner's runtime contract.
export function runFixture019Python(args, input) {
  return execPython(verifiedFixture019Python(), args, input);
}

// workerRequest sends one JSON request through a verified interpreter and returns its
// successful result, propagating interpreter and worker failures to the test.
export function workerRequest(request) {
  return parseWorkerResponse(runFixture019Python(["-B", workerPath], `${JSON.stringify(request)}\n`));
}

export const firstDevelopmentSeed = "6050310934014137086";

// fileIdentity reads a file's inode and nanosecond mtime through one open handle, so tests
// can prove a file was left untouched without a path-based check-then-use race.
export async function fileIdentity(file) {
  const handle = await open(file, "r");
  try {
    const { ino, mtimeNs } = await handle.stat({ bigint: true });
    return { ino, mtimeNs };
  } finally {
    await handle.close();
  }
}

// readFileModeAndBytes reads a regular file's POSIX permission bits and bytes through
// one O_NOFOLLOW handle, so tests can check mode and content without a path-based race.
export async function readFileModeAndBytes(file) {
  assert.equal(typeof constants.O_NOFOLLOW, "number", "readFileModeAndBytes requires O_NOFOLLOW");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    assert.equal(info.isFile(), true, `${file} is not a regular file`);
    const bytes = await handle.readFile();
    return { mode: info.mode & 0o7777, bytes };
  } finally {
    await handle.close();
  }
}

// processPsState queries procps or BSD ps (`ps -o stat= -p <pid>`) under the test process's
// environment, returning null when pid is gone (status 1).
export function processPsState(pid) {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === 1) return null;
  assert.equal(result.status, 0, `ps -p ${pid} failed (${result.status ?? result.signal}): ${result.stderr}`);
  return result.stdout.trim();
}

// processHasExited returns true when pid is gone (ESRCH or ps exit 1) or when procps or
// BSD ps reports an unreaped zombie state starting with Z.
export function processHasExited(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return true;
    throw error;
  }
  const state = processPsState(pid);
  return state === null || state.startsWith("Z");
}

// killIfAlive sends SIGKILL to pid when pid is an integer above 1, ignoring ESRCH.
export function killIfAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

// killProcessTree stops pid so that it starts nothing more, sends SIGKILL to it and to every
// descendant ps lists, also in other process groups, and returns their pids. POSIX only.
export function killProcessTree(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1, `invalid pid: ${pid}`);
  const tree = [pid];
  try {
    process.kill(pid, "SIGSTOP");
    const listing = execFileSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8", timeout: 5_000 });
    const rows = listing.trim().split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
    for (const parent of tree) tree.push(...rows.filter(([, ppid]) => ppid === parent).map(([child]) => child));
  } finally {
    tree.forEach(killIfAlive);
  }
  return tree;
}

// waitForProcessExit polls up to 2 s in 50 ms steps until pid is gone (ESRCH) or an
// unreaped zombie.
export async function waitForProcessExit(pid) {
  const maxSteps = 40;
  for (let step = 0; step < maxSteps; step += 1) {
    if (processHasExited(pid)) break;
    await delay(50);
  }
  assert.ok(processHasExited(pid), `${pid} still runs after 2 s`);
}
