import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { init, parse } from "es-module-lexer";

import {
  FIXTURE_019_PYTHON_VARIABLE,
  assertFixture019Runtime,
  coreSources,
  fixture019PythonCommand,
  killProvisionProcessGroup,
  parsePythonEnvironmentLock,
  prepareFixture019,
  provisionFixture019Python,
} from "./runner.mjs";
import {
  processHasExited,
  processPsState,
  verifiedFixture019Python,
  waitForProcessExit,
} from "./test-helpers.mjs";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const posixStubOnly = {
  skip: process.platform === "win32" ? "the stub interpreter is a POSIX shell script" : false,
};

// readLock returns the pinned fixture environment for runtime acceptance and refusal tests.
async function readLock() {
  return JSON.parse(await readFile(path.join(fixtureRoot, "python-environment.lock.json"), "utf8"));
}

// lockedRecord returns a worker runtime record matching the lock and required little-endian
// byte order, giving tests a valid baseline for individual field mismatches.
function lockedRecord(lock) {
  return {
    python_implementation: lock.python_implementation,
    python_version: lock.python_version,
    numpy_version: lock.packages.numpy,
    bit_generator: lock.bit_generator,
    byteorder: "little",
  };
}

// versionedName returns python{major}.{minor} derived from the pinned lock version.
function versionedName(lock) {
  const [major, minor] = lock.python_version.split(".");
  return `python${major}.${minor}`;
}

// writeWorkerStub writes an executable POSIX shell script that answers the first worker
// request with record, drains remaining stdin with shell builtins, and exits exitCode.
async function writeWorkerStub(filePath, record, exitCode = 0) {
  const response = JSON.stringify({ ok: true, result: record });
  const script = [
    "#!/bin/sh",
    "IFS= read -r request",
    `printf '%s\\n' '${response}'`,
    "while IFS= read -r _; do :; done",
    `exit ${exitCode}`,
    "",
  ].join("\n");
  await writeFile(filePath, script);
  await chmod(filePath, 0o755);
}

// writePythonPathStub writes an executable POSIX shell script that answers the first worker
// request with defaultRecord when PYTHONPATH is unset or empty and pythonPathRecord when
// PYTHONPATH is set.
async function writePythonPathStub(filePath, defaultRecord, pythonPathRecord) {
  const defaultResponse = JSON.stringify({ ok: true, result: defaultRecord });
  const pythonPathResponse = JSON.stringify({ ok: true, result: pythonPathRecord });
  const script = [
    "#!/bin/sh",
    "IFS= read -r _",
    "if [ -z \"${PYTHONPATH:-}\" ]; then",
    `  printf '%s\\n' '${defaultResponse}'`,
    "else",
    `  printf '%s\\n' '${pythonPathResponse}'`,
    "fi",
    "while IFS= read -r _; do :; done",
    "exit 0",
    "",
  ].join("\n");
  await writeFile(filePath, script);
  await chmod(filePath, 0o755);
}

// cachedVenvName is the directory name the runner must use for lock in the shared cache.
function cachedVenvName(lock) {
  return `venv-${lock.python_version}-numpy-${lock.packages.numpy}`;
}

// writeCachedVenvStub creates <xdgDir>/fixture-019-python/<cachedVenvName>/bin/python
// answering the worker environment action with record, and returns that interpreter path.
async function writeCachedVenvStub(xdgDir, lock, record) {
  const binDir = path.join(xdgDir, "fixture-019-python", cachedVenvName(lock), "bin");
  await mkdir(binDir, { recursive: true });
  const venvBin = path.join(binDir, "python");
  await writeWorkerStub(venvBin, record, 0);
  return venvBin;
}

// withIsolatedEnvironment creates temporary XDG_CACHE_HOME and PATH directories and cleans
// up the temporary tree afterwards.
async function withIsolatedEnvironment(body) {
  const root = await mkdtemp(path.join(os.tmpdir(), "f019-env-"));
  const xdgDir = path.join(root, "xdg");
  const pathDir = path.join(root, "bin");
  await mkdir(xdgDir, { recursive: true });
  await mkdir(pathDir, { recursive: true });
  try {
    return await body({ root, xdgDir, pathDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// withStubInterpreter writes a shell script that answers the first worker request with
// record, drains stdin, and exits with exitCode; body receives the script path.
async function withStubInterpreter(record, exitCode, body) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "f019-python-stub-"));
  try {
    const stub = path.join(directory, "python");
    await writeWorkerStub(stub, record, exitCode);
    return await body(stub);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// withInterpreterVariable sets the interpreter variable for the runner, which reads
// process.env, and restores the previous value afterwards.
async function withInterpreterVariable(value, body) {
  const previous = process.env[FIXTURE_019_PYTHON_VARIABLE];
  process.env[FIXTURE_019_PYTHON_VARIABLE] = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env[FIXTURE_019_PYTHON_VARIABLE];
    else process.env[FIXTURE_019_PYTHON_VARIABLE] = previous;
  }
}

// runtimeDiffers returns the expected refusal prefix for a stub reporting CPython 3.14.9,
// letting failure tests pin both the interpreter identity and the reported runtime.
function runtimeDiffers(stub) {
  return `Fixture 019 runtime differs from python-environment.lock.json: ${stub} reports CPython 3.14.9`;
}

// writeBaseProvisionStub writes a base interpreter stub on pathDir that reports baseVersion
// to the stdlib base probe and populates staging via Node when `-m venv` is invoked. When
// rmBin is set, the staged interpreter removes its staging directory after printing its
// probe response and before draining stdin. When otherVenv is set, the pip step also creates
// that venv, as another process does that publishes first.
async function writeBaseProvisionStub(root, pathDir, name, { baseVersion, stagedRecord, rmBin, otherVenv }) {
  const makerPath = path.join(root, "make-staged.mjs");
  const stagedResponse = JSON.stringify({ ok: true, result: stagedRecord });
  const stagedBody = [
    "#!/bin/sh",
    "if [ \"$1\" = \"-m\" ] && [ \"$2\" = \"pip\" ]; then",
    ...(otherVenv ? [`  exec "${process.execPath}" "${makerPath}" "${otherVenv}"`] : ["  exit 0"]),
    "fi",
    "IFS= read -r _",
    `printf '%s\\n' '${stagedResponse}'`,
    ...(rmBin ? [`"${rmBin}" -rf -- "\${0%/bin/python}"`] : []),
    "while IFS= read -r _; do :; done",
    "exit 0",
    "",
  ].join("\n");
  const makerSource = [
    "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const binDir = path.join(process.argv[2], 'bin');",
    "mkdirSync(binDir, { recursive: true });",
    "const py = path.join(binDir, 'python');",
    `writeFileSync(py, ${JSON.stringify(stagedBody)});`,
    "chmodSync(py, 0o755);",
    "writeFileSync(path.join(process.argv[2], 'created-as.txt'), process.argv[2]);",
    "",
  ].join("\n");
  await writeFile(makerPath, makerSource);
  const baseInfo = JSON.stringify({
    python_implementation: "CPython",
    python_version: baseVersion,
  });
  const stub = path.join(pathDir, name);
  const script = [
    "#!/bin/sh",
    "if [ \"$1\" = \"-B\" ] && [ \"$2\" = \"-c\" ]; then",
    `  printf '%s\\n' '${baseInfo}'`,
    "  exit 0",
    "fi",
    "if [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then",
    `  exec "${process.execPath}" "${makerPath}" "$3"`,
    "fi",
    "exit 1",
    "",
  ].join("\n");
  await writeFile(stub, script);
  await chmod(stub, 0o755);
  return stub;
}

// resolveSystemBin returns the absolute path of a system command, for stubs that run under
// an isolated PATH.
function resolveSystemBin(name) {
  return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8", timeout: 5_000 }).trim();
}

// writeHungVenvBaseStub writes a base interpreter stub on pathDir that passes the stdlib
// base probe and, on `-m venv <staging>`, creates staging, starts a background grandchild
// recorded at pidFile, and sleeps 30 s itself. The grandchild ends after about 30 s or as soon as the
// directory of pidFile is removed, so a failed test leaves no process and needs no signal.
async function writeHungVenvBaseStub(pathDir, name, { baseVersion, pidFile, sleepBin, mkdirBin }) {
  const baseInfo = JSON.stringify({
    python_implementation: "CPython",
    python_version: baseVersion,
  });
  const stub = path.join(pathDir, name);
  const script = [
    "#!/bin/sh",
    "if [ \"$1\" = \"-B\" ] && [ \"$2\" = \"-c\" ]; then",
    `  printf '%s\\n' '${baseInfo}'`,
    "  exit 0",
    "fi",
    "if [ \"$1\" = \"-m\" ] && [ \"$2\" = \"venv\" ]; then",
    `  "${mkdirBin}" -p "$3"`,
    `  (n=0; while [ $n -lt 600 ] && [ -d "${path.dirname(pidFile)}" ]; do n=$((n+1)); "${sleepBin}" 0.05; done) &`,
    `  printf '%s\\n' "$!" > "${pidFile}"`,
    `  exec "${sleepBin}" 30`,
    "fi",
    "exit 1",
    "",
  ].join("\n");
  await writeFile(stub, script);
  await chmod(stub, 0o755);
  return stub;
}

// waitForZombieState polls up to 2 s in 50 ms steps until procps or BSD ps reports pid in
// zombie state.
async function waitForZombieState(pid) {
  const maxSteps = 40;
  for (let step = 0; step < maxSteps; step += 1) {
    if (processPsState(pid)?.startsWith("Z")) break;
    await delay(50);
  }
  const state = processPsState(pid);
  assert.ok(state?.startsWith("Z"), `expected zombie state for ${pid}, got ${String(state)}`);
}

// readFirstStdoutLine reads the first line from child.stdout and closes the reader, failing
// if stdout ends before emitting a line.
async function readFirstStdoutLine(child) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      return line.trim();
    }
    throw new Error("child closed stdout before printing a line");
  } finally {
    lines.close();
  }
}

// stopChild sends SIGKILL to child unless it has exited, closes its stdout pipe, and awaits
// exit or spawn error so no child process leaks.
async function stopChild(child, completion) {
  child.kill("SIGKILL");
  child.stdout?.destroy();
  const outcome = await completion;
  if (outcome.error) throw outcome.error;
}

test("unset or empty interpreter override resolves cached venv, matching PATH python, then bare python", posixStubOnly, async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  const versioned = versionedName(lock);
  await withIsolatedEnvironment(async ({ xdgDir, pathDir }) => {
    const env = { XDG_CACHE_HOME: xdgDir, PATH: pathDir };
    assert.equal(fixture019PythonCommand(env), "python");
    assert.equal(fixture019PythonCommand({ ...env, [FIXTURE_019_PYTHON_VARIABLE]: "" }), "python");

    await writeWorkerStub(path.join(pathDir, versioned), { ...locked, numpy_version: "2.5.3" });
    assert.equal(fixture019PythonCommand(env), "python");

    await writeWorkerStub(path.join(pathDir, versioned), locked);
    assert.equal(fixture019PythonCommand(env), versioned);

    const venvBin = await writeCachedVenvStub(xdgDir, lock, locked);
    assert.equal(fixture019PythonCommand(env), venvBin);
    assert.equal(fixture019PythonCommand({ ...env, [FIXTURE_019_PYTHON_VARIABLE]: "" }), venvBin);
  });
});

test("relative or empty XDG_CACHE_HOME is ignored during interpreter resolution", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ xdgDir, pathDir }) => {
    const relStubBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    const relXdg = `${"../".repeat(20)}${xdgDir.slice(1)}`;
    assert.equal(path.isAbsolute(relXdg), false);
    const baseline = fixture019PythonCommand({ PATH: pathDir });
    const withRelative = fixture019PythonCommand({ XDG_CACHE_HOME: relXdg, PATH: pathDir });
    const withEmpty = fixture019PythonCommand({ XDG_CACHE_HOME: "", PATH: pathDir });
    assert.equal(withRelative, baseline);
    assert.equal(withEmpty, baseline);
    assert.notEqual(withRelative, relStubBin);
    assert.notEqual(withRelative, path.join(relXdg, "fixture-019-python", cachedVenvName(lock), "bin", "python"));
  });
});

test("an absolute interpreter path is used as given", () => {
  const interpreter = path.resolve(os.tmpdir(), "venv", "bin", "python");
  assert.equal(fixture019PythonCommand({ [FIXTURE_019_PYTHON_VARIABLE]: interpreter }), interpreter);
});

test("a relative interpreter path is refused with the variable name", () => {
  for (const relative of ["python3", path.join("venv", "bin", "python"), `.${path.sep}python`]) {
    assert.throws(
      () => fixture019PythonCommand({ [FIXTURE_019_PYTHON_VARIABLE]: relative }),
      (error) => error instanceof Error
        && error.message.startsWith(`${FIXTURE_019_PYTHON_VARIABLE} must be an absolute interpreter path`),
    );
  }
});

test("a runtime matching the lock passes and every mismatched field is refused", async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  assert.equal(assertFixture019Runtime(locked, lock, "python"), locked);
  const mismatches = {
    python_implementation: "PyPy",
    python_version: "3.14.9",
    numpy_version: "2.5.3",
    bit_generator: "PCG64",
    byteorder: "big",
  };
  for (const [field, value] of Object.entries(mismatches)) {
    assert.throws(
      () => assertFixture019Runtime({ ...locked, [field]: value }, lock, "/opt/python"),
      (error) => error.message.startsWith("Fixture 019 runtime differs from python-environment.lock.json: /opt/python reports ")
        && error.message.includes(value)
        && error.message.includes(`${lock.python_implementation} ${lock.python_version}, NumPy ${lock.packages.numpy}`)
        && error.message.includes(FIXTURE_019_PYTHON_VARIABLE),
      field,
    );
  }
  assert.throws(() => assertFixture019Runtime(undefined, lock, "python"), /runtime differs/u);
});

test("the configured interpreter is checked against the lock before use", async () => {
  const command = verifiedFixture019Python();
  const executable = execFileSync(command, ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  }).trim();
  assert.ok(path.isAbsolute(executable), executable);
  assert.equal(verifiedFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: executable }), executable);
});

test("a configured interpreter that reports another runtime is refused", posixStubOnly, async () => {
  const lock = await readLock();
  await withStubInterpreter({ ...lockedRecord(lock), python_version: "3.14.9" }, 0, (stub) => {
    assert.throws(
      () => verifiedFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: stub }),
      (error) => error.message.startsWith(runtimeDiffers(stub)),
    );
  });
});

test("a cached verification does not cover another environment", posixStubOnly, async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  const directory = await mkdtemp(path.join(os.tmpdir(), "f019-python-stub-"));
  try {
    const stub = path.join(directory, "python");
    const pythonPath = path.join(directory, "site-packages");
    await mkdir(pythonPath);
    await writePythonPathStub(stub, locked, { ...locked, python_version: "3.14.9" });
    assert.equal(verifiedFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: stub }), stub);
    assert.equal(verifiedFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: stub, PYTHONPATH: "" }), stub);
    assert.throws(
      () => verifiedFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: stub, PYTHONPATH: pythonPath }),
      (error) => error.message.startsWith(runtimeDiffers(stub)),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the runner closes a worker that exits cleanly after a matching runtime", posixStubOnly, async () => {
  const lock = await readLock();
  await withStubInterpreter(lockedRecord(lock), 0, (stub) => withInterpreterVariable(stub, async () => {
    const prepared = await prepareFixture019("smoke");
    assert.equal(prepared.prepared, true);
    assert.deepEqual(prepared.environment, lockedRecord(lock));
  }));
});

test("the runner raises a worker exit failure after an otherwise successful action", posixStubOnly, async () => {
  const lock = await readLock();
  await withStubInterpreter(lockedRecord(lock), 3, (stub) => withInterpreterVariable(stub, async () => {
    await assert.rejects(prepareFixture019("smoke"), (error) => (
      !(error instanceof AggregateError) && error.message.startsWith("Fixture 019 worker exited 3")
    ));
  }));
});

test("the runner keeps an action failure alone when the worker closes cleanly", posixStubOnly, async () => {
  const lock = await readLock();
  const record = { ...lockedRecord(lock), python_version: "3.14.9" };
  await withStubInterpreter(record, 0, (stub) => withInterpreterVariable(stub, async () => {
    await assert.rejects(prepareFixture019("smoke"), (error) => (
      !(error instanceof AggregateError) && error.message.startsWith(runtimeDiffers(stub))
    ));
  }));
});

test("the runner raises an action failure and a worker exit failure together", posixStubOnly, async () => {
  const lock = await readLock();
  const record = { ...lockedRecord(lock), python_version: "3.14.9" };
  await withStubInterpreter(record, 3, (stub) => withInterpreterVariable(stub, async () => {
    await assert.rejects(prepareFixture019("smoke"), (error) => {
      assert.ok(error instanceof AggregateError, String(error));
      assert.equal(error.errors.length, 2);
      assert.equal(error.cause, error.errors[0]);
      assert.ok(error.errors[0].message.startsWith(runtimeDiffers(stub)), error.errors[0].message);
      assert.ok(error.errors[1].message.startsWith("Fixture 019 worker exited 3"), error.errors[1].message);
      assert.ok(error.message.startsWith(runtimeDiffers(stub)), error.message);
      return true;
    });
  }));
});

test("a cached venv is refused when micro version, numpy version, or implementation differs from the lock", posixStubOnly, async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  const cases = [
    { ...locked, python_version: "3.15.1" },
    { ...locked, numpy_version: "2.5.3" },
    { ...locked, python_implementation: "PyPy" },
  ];
  for (const mismatched of cases) {
    await withIsolatedEnvironment(async ({ xdgDir, pathDir }) => {
      const venvBin = await writeCachedVenvStub(xdgDir, lock, mismatched);
      const resolved = fixture019PythonCommand({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
      assert.equal(resolved, "python");
      assert.notEqual(resolved, venvBin);
    });
  }
});

test("a cached venv is refused when venvDir or cache root is a symbolic link to a matching venv", posixStubOnly, async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const targetRoot = path.join(root, "real-xdg");
    await writeCachedVenvStub(targetRoot, lock, locked);
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    await mkdir(cacheRoot, { recursive: true });
    await symlink(
      path.join(targetRoot, "fixture-019-python", cachedVenvName(lock)),
      path.join(cacheRoot, cachedVenvName(lock)),
      "junction",
    );
    assert.equal(fixture019PythonCommand({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), "python");

    const xdgLinkRoot = path.join(root, "xdg-link-root");
    await mkdir(xdgLinkRoot, { recursive: true });
    await symlink(path.join(targetRoot, "fixture-019-python"), path.join(xdgLinkRoot, "fixture-019-python"), "junction");
    assert.equal(fixture019PythonCommand({ XDG_CACHE_HOME: xdgLinkRoot, PATH: pathDir }), "python");
  });
});

test("fixture019PythonCommand kills a SIGTERM-ignoring cached venv stub within 15 seconds", { ...posixStubOnly, timeout: 15_000 }, async () => {
  const lock = await readLock();
  const sleepBin = resolveSystemBin("sleep");
  await withIsolatedEnvironment(async ({ xdgDir, pathDir }) => {
    const binDir = path.join(xdgDir, "fixture-019-python", cachedVenvName(lock), "bin");
    await mkdir(binDir, { recursive: true });
    const hungStub = path.join(binDir, "python");
    await writeFile(hungStub, `#!/bin/sh\ntrap '' TERM\nexec "${sleepBin}" 60\n`);
    await chmod(hungStub, 0o755);
    const started = performance.now();
    const resolved = fixture019PythonCommand({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
    const elapsedMs = performance.now() - started;
    assert.equal(resolved, "python");
    assert.notEqual(resolved, hungStub);
    assert.ok(elapsedMs < 15_000, `expected timeout recovery under 15000 ms, took ${elapsedMs} ms`);
  });
});

test("provisionFixture019Python refuses a relative override and returns a matching PATH stub without creating a venv", posixStubOnly, async () => {
  const lock = await readLock();
  const versioned = versionedName(lock);
  assert.throws(
    () => provisionFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: path.join("venv", "bin", "python") }),
    (error) => error instanceof Error
      && error.message.startsWith(`${FIXTURE_019_PYTHON_VARIABLE} must be an absolute interpreter path`),
  );
  await withIsolatedEnvironment(async ({ root, pathDir }) => {
    const uncreatedXdg = path.join(root, "never-created-xdg");
    await writeWorkerStub(path.join(pathDir, versioned), lockedRecord(lock));
    const resolved = provisionFixture019Python({ XDG_CACHE_HOME: uncreatedXdg, PATH: pathDir });
    assert.equal(resolved, versioned);
    assert.equal(existsSync(path.join(uncreatedXdg, "fixture-019-python", cachedVenvName(lock))), false);
    assert.equal(existsSync(uncreatedXdg), false);
  });
});

test("provisionFixture019Python refuses a base stub reporting 3.15.1 without leaving venv or staging directories", posixStubOnly, async () => {
  const lock = await readLock();
  const versioned = versionedName(lock);
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    await writeBaseProvisionStub(root, pathDir, versioned, {
      baseVersion: "3.15.1",
      stagedRecord: lockedRecord(lock),
    });
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }),
      (error) => error instanceof Error
        && error.message.includes("3.15.1")
        && error.message.includes(lock.python_version),
    );
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    assert.equal(existsSync(venvDir), false);
    const entries = existsSync(cacheRoot) ? await readdir(cacheRoot) : [];
    assert.deepEqual(entries.filter((name) => name.includes(".staging-")), []);
  });
});

test("provisionFixture019Python removes failed staging without deleting venvDir and publishes valid staging atomically", posixStubOnly, async () => {
  const lock = await readLock();
  const locked = lockedRecord(lock);
  const versioned = versionedName(lock);
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    await mkdir(venvDir, { recursive: true });
    const markerPath = path.join(venvDir, "keep.txt");
    await writeFile(markerPath, "preserve-on-failed-staging");

    await writeBaseProvisionStub(root, pathDir, versioned, {
      baseVersion: lock.python_version,
      stagedRecord: { ...locked, numpy_version: "2.5.3" },
    });
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }),
      /staged venv failed locked runtime validation/u,
    );
    assert.equal(await readFile(markerPath, "utf8"), "preserve-on-failed-staging");
    assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);

    await writeBaseProvisionStub(root, pathDir, versioned, {
      baseVersion: lock.python_version,
      stagedRecord: locked,
    });
    const publishedBin = provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
    assert.equal(publishedBin, path.join(venvDir, "bin", "python"));
    assert.equal(existsSync(markerPath), false);
    assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
    assert.equal(fixture019PythonCommand({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), publishedBin);
  });
});

test("test-helpers does not provision at import or when TWENTYW_FIXTURE_019_PYTHON is set", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const stub = path.join(root, "explicit-python");
    await writeWorkerStub(stub, lockedRecord(lock));
    const helperUrl = pathToFileURL(path.join(fixtureRoot, "test-helpers.mjs")).href;
    const script = `import { verifiedFixture019Python } from ${JSON.stringify(helperUrl)};\nprocess.stdout.write(verifiedFixture019Python(${JSON.stringify({ [FIXTURE_019_PYTHON_VARIABLE]: stub })}));\n`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fixtureRoot,
      env: { XDG_CACHE_HOME: xdgDir, PATH: pathDir },
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, stub);
    assert.deepEqual(await readdir(xdgDir), []);
  });
});

test("a timed-out venv step kills the step's process group and leaves no staging", { ...posixStubOnly, timeout: 15_000 }, async () => {
  const lock = await readLock();
  const versioned = versionedName(lock);
  const sleepBin = resolveSystemBin("sleep");
  const mkdirBin = resolveSystemBin("mkdir");
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const pidFile = path.join(root, "grandchild.pid");
    await writeHungVenvBaseStub(pathDir, versioned, {
      baseVersion: lock.python_version,
      pidFile,
      sleepBin,
      mkdirBin,
    });
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }, { venvTimeoutMs: 2_000 }),
      (error) => error instanceof Error && error.message.startsWith("venv creation failed"),
    );
    const grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, `invalid grandchild pid: ${grandchildPid}`);
    await waitForProcessExit(grandchildPid);
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    assert.equal(existsSync(venvDir), false);
    const entries = existsSync(cacheRoot) ? await readdir(cacheRoot) : [];
    assert.deepEqual(entries.filter((name) => name.includes(".staging-")), []);
  });
});

test("provisionFixture019Python rejects non-positive or non-integer timeout bounds before any subprocess", async () => {
  await withIsolatedEnvironment(async ({ root, pathDir }) => {
    const uncreatedXdg = path.join(root, "never-created-xdg");
    const env = { XDG_CACHE_HOME: uncreatedXdg, PATH: pathDir };
    const invalidCases = [
      { venvTimeoutMs: 0 },
      { installTimeoutMs: -1 },
      { venvTimeoutMs: 1.5 },
      { installTimeoutMs: 0 },
      { venvTimeoutMs: -1 },
      { installTimeoutMs: 1.5 },
      { venvTimeoutMs: Number.NaN },
      { installTimeoutMs: Number.POSITIVE_INFINITY },
      { venvTimeoutMs: "500" },
      { lockTimeoutMs: 0 },
      { lockTimeoutMs: 1.5 },
    ];
    for (const options of invalidCases) {
      assert.throws(
        () => provisionFixture019Python(env, options),
        { name: "Error", message: /^(?:venv|install|lock)TimeoutMs must be a positive integer/u },
      );
    }
    assert.throws(
      () => provisionFixture019Python({ [FIXTURE_019_PYTHON_VARIABLE]: path.resolve(root, "python") }, { venvTimeoutMs: 0 }),
      { name: "Error", message: /^venvTimeoutMs must be a positive integer/u },
    );
    assert.equal(existsSync(uncreatedXdg), false);
  });
});

test("a failed venv publication restores the previous venv and leaves no staging or old directory", posixStubOnly, async () => {
  const lock = await readLock();
  const versioned = versionedName(lock);
  const rmBin = resolveSystemBin("rm");
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    await mkdir(venvDir, { recursive: true });
    const markerPath = path.join(venvDir, "keep.txt");
    await writeFile(markerPath, "preserve-on-failed-publication");

    await writeBaseProvisionStub(root, pathDir, versioned, {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
      rmBin,
    });
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }),
      { code: "ENOENT", syscall: "rename" },
    );
    assert.equal(await readFile(markerPath, "utf8"), "preserve-on-failed-publication");
    assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
  });
});

test("a venv that another process published during the build is kept", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
      otherVenv: venvDir,
    });
    const publishedBin = provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
    assert.equal(publishedBin, path.join(venvDir, "bin", "python"));
    assert.equal(await readFile(path.join(venvDir, "created-as.txt"), "utf8"), venvDir);
    assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
  });
});

// writePublicationBarrier writes a module for `node --import` that stops a process right before
// it renames its staging directory to the published path, until the other process has reached
// the same point or has found the publication lock taken. The wait ends after 10 seconds.
async function writePublicationBarrier(root) {
  const barrierPath = path.join(root, "barrier.mjs");
  await writeFile(barrierPath, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const { BARRIER_DIR: dir, BARRIER_SELF: self, BARRIER_PEER: peer } = process.env;",
    "const { mkdirSync, renameSync } = fs;",
    "const arrive = () => fs.writeFileSync(`${dir}/arrived-${self}`, '');",
    "fs.mkdirSync = (target, options) => {",
    "  try { return mkdirSync(target, options); } catch (error) {",
    "    if (error.code === 'EEXIST' && String(target).endsWith('.lock')) arrive();",
    "    throw error;",
    "  }",
    "};",
    "fs.renameSync = (from, to) => {",
    "  if (String(from).includes('.staging-')) {",
    "    arrive();",
    "    const deadline = performance.now() + 10_000;",
    "    while (performance.now() < deadline && !fs.existsSync(`${dir}/arrived-${peer}`)) {",
    "      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);",
    "    }",
    "  }",
    "  return renameSync(from, to);",
    "};",
    "syncBuiltinESMExports();",
    "",
  ].join("\n"));
  return barrierPath;
}

const childOutputLimitBytes = 64 * 1024;

// sameGroupPreload keeps the steps of a provisioning child in its process group. The runner
// gives each step its own group, which a kill of the child's group would not reach.
const sameGroupPreload = `data:text/javascript,${encodeURIComponent([
  "import childProcess from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "const { spawnSync } = childProcess;",
  "childProcess.spawnSync = (command, args, options) => spawnSync(command, args, { ...options, detached: false });",
  "syncBuiltinESMExports();",
].join("\n"))}`;

// provisionInChild runs provisionFixture019Python in its own Node process after the module at
// preloadPath and resolves to its exit code, printed interpreter path and error output. The process
// leads its own process group, which is killed when signal aborts, after 25 s, or when one
// output stream passes childOutputLimitBytes. The group is signalled only while its leader
// has not been reaped, so its number cannot belong to other processes.
async function provisionInChild(preloadPath, environment, self, peer, signal) {
  const runnerUrl = pathToFileURL(path.join(fixtureRoot, "runner.mjs")).href;
  const child = spawn(process.execPath, [
    "--import", sameGroupPreload, "--import", pathToFileURL(preloadPath).href, "--input-type=module", "--eval",
    `import { provisionFixture019Python } from ${JSON.stringify(runnerUrl)};`
    + `process.stdout.write(provisionFixture019Python(${JSON.stringify(environment)}));`,
  ], {
    env: { ...process.env, BARRIER_DIR: path.dirname(preloadPath), BARRIER_SELF: self, BARRIER_PEER: peer },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const closed = once(child, "close");
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) killProvisionProcessGroup(child.pid);
  };
  const limit = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  limit.addEventListener("abort", stop, { once: true });
  if (limit.aborted) stop();
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].on("data", (chunk) => {
      if (Buffer.byteLength(output[name]) + chunk.length > childOutputLimitBytes) stop();
      else output[name] += chunk;
    });
  }
  const [code] = await closed;
  limit.removeEventListener("abort", stop);
  return { code, ...output };
}

test("cancelling a provisioning child also ends the step it started", { ...posixStubOnly, timeout: 30_000 }, async (t) => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const pidFile = path.join(root, "grandchild.pid");
    await writeHungVenvBaseStub(pathDir, versionedName(lock), {
      baseVersion: lock.python_version, pidFile, sleepBin: resolveSystemBin("sleep"), mkdirBin: resolveSystemBin("mkdir"),
    });
    const cancel = new AbortController();
    const environment = { XDG_CACHE_HOME: xdgDir, PATH: pathDir };
    const barrierPath = await writePublicationBarrier(root);
    const result = provisionInChild(barrierPath, environment, "a", "b", AbortSignal.any([t.signal, cancel.signal]));
    try {
      let recorded = "";
      for (let step = 0; step < 400 && !recorded.endsWith("\n"); step += 1) {
        await delay(50);
        recorded = await readFile(pidFile, "utf8").catch(() => "");
      }
      const grandchild = Number(recorded);
      assert.ok(grandchild > 1, `no grandchild pid: ${recorded}`);
      assert.equal(processHasExited(grandchild), false);
      cancel.abort();
      assert.equal((await result).code, null);
      await waitForProcessExit(grandchild);
    } finally {
      cancel.abort();
      await result;
    }
  });
});

test("a provisioning child is stopped when its signal was aborted before the start", { ...posixStubOnly, timeout: 30_000 }, async () => {
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const idlePath = path.join(root, "idle.mjs");
    await writeFile(idlePath, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);\n");
    const result = await provisionInChild(idlePath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", AbortSignal.abort());
    assert.equal(result.code, null);
  });
});

test("a provisioning child that prints too much is stopped", { ...posixStubOnly, timeout: 30_000 }, async (t) => {
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const noisyPath = path.join(root, "noisy.mjs");
    await writeFile(noisyPath, [
      `process.stderr.write("x".repeat(${childOutputLimitBytes + 1}));`,
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);",
      "",
    ].join("\n"));
    const result = await provisionInChild(noisyPath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
    assert.equal(result.code, null);
    assert.ok(Buffer.byteLength(result.stderr) <= childOutputLimitBytes);
  });
});

for (const [cacheState, staleNumpy] of [["an empty", null], ["an outdated", "0.0.0"]]) {
  test(`two processes that publish at once into ${cacheState} cache share one venv`, { ...posixStubOnly, timeout: 30_000 }, async (t) => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      const cacheRoot = path.join(xdgDir, "fixture-019-python");
      const venvBin = path.join(cacheRoot, cachedVenvName(lock), "bin", "python");
      if (staleNumpy !== null) {
        await writeCachedVenvStub(xdgDir, lock, { ...lockedRecord(lock), numpy_version: staleNumpy });
      }
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      const barrierPath = await writePublicationBarrier(root);
      const environment = { XDG_CACHE_HOME: xdgDir, PATH: pathDir };
      const results = await Promise.all([
        provisionInChild(barrierPath, environment, "a", "b", t.signal),
        provisionInChild(barrierPath, environment, "b", "a", t.signal),
      ]);
      assert.deepEqual(results, [
        { code: 0, stdout: venvBin, stderr: "" },
        { code: 0, stdout: venvBin, stderr: "" },
      ]);
      assert.equal(fixture019PythonCommand(environment), venvBin);
      assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
    });
  });
}

test("a venv published while the outdated one is being checked is kept", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const venvDir = path.join(cacheRoot, cachedVenvName(lock));
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    // The outdated interpreter puts another venv in its place while it answers the first check.
    const swapPath = path.join(root, "swap.mjs");
    await writeFile(swapPath, [
      "import { renameSync } from 'node:fs';",
      `renameSync(process.argv[2], ${JSON.stringify(path.join(root, "outdated"))});`,
      "await import('./make-staged.mjs');",
      "",
    ].join("\n"));
    const outdatedBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    await writeFile(outdatedBin, `#!/bin/sh\n"${process.execPath}" "${swapPath}" "${venvDir}"\nexit 1\n`);
    const publishedBin = provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
    assert.equal(publishedBin, path.join(venvDir, "bin", "python"));
    assert.equal(await readFile(path.join(venvDir, "created-as.txt"), "utf8"), venvDir);
    assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
  });
});

for (const [event, takeLock, left] of [
  ["", "", []],
  [", also when its lock directory disappears", "rmdir", []],
  [", and a lock that another process took meanwhile stays", "rmdir mkdir", [".lock"]],
]) {
  test(`a cached venv that fails only its first check is kept${event}`, posixStubOnly, async () => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
      const checked = path.join(root, "checked");
      const lockDir = path.join(xdgDir, "fixture-019-python", `${cachedVenvName(lock)}.lock`);
      const secondCheck = takeLock.split(" ").filter(Boolean)
        .map((name) => `"${resolveSystemBin(name)}" "${lockDir}" || exit 1\n`)
        .join(`"${resolveSystemBin("sleep")}" 0.05\n`); // so that the new lock gets a later creation time
      const answer = (await readFile(venvBin, "utf8")).replace("#!/bin/sh\n", "");
      await writeFile(venvBin, `#!/bin/sh\nif [ ! -e "${checked}" ]; then : > "${checked}"; exit 1; fi\n${secondCheck}${answer}`);
      assert.equal(provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), venvBin);
      assert.match(await readFile(venvBin, "utf8"), /checked/u);
      assert.deepEqual(
        (await readdir(path.join(xdgDir, "fixture-019-python"))).sort(),
        ["", ...left].map((suffix) => `${cachedVenvName(lock)}${suffix}`),
      );
    });
  });
}

for (const [event, sameInode] of [["", false], [", also when it got the inode of the replaced one", true]]) {
  test(`a venv that another process published and that fails the check is refused and left in place${event}`, { ...posixStubOnly, timeout: 30_000 }, async (t) => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      const cacheRoot = path.join(xdgDir, "fixture-019-python");
      const venvDir = path.join(cacheRoot, cachedVenvName(lock));
      const otherVenv = path.join(root, "other");
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      await mkdir(path.join(otherVenv, "bin"), { recursive: true });
      await writeWorkerStub(path.join(otherVenv, "bin", "python"), { ...lockedRecord(lock), numpy_version: "0.0.0" });
      // The file system clock advances in steps, so directories made at once can share a creation time.
      await delay(50);
      const outdatedBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
      const swap = `const fs = require("node:fs"); fs.renameSync("${venvDir}", "${root}/outdated"); fs.renameSync("${otherVenv}", "${venvDir}");`;
      await writeFile(outdatedBin, `#!/bin/sh\n"${process.execPath}" -e '${swap}'\nexit 1\n`);
      const inodePath = path.join(root, "inode.mjs");
      await writeFile(inodePath, [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "const { lstatSync } = fs;",
        `fs.lstatSync = (target, options) => Object.assign(lstatSync(target, options), ${sameInode ? "options?.bigint && { ino: 1n }" : "{}"});`,
        "syncBuiltinESMExports();",
        "",
      ].join("\n"));
      const result = await provisionInChild(inodePath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
      assert.equal(result.code, 1);
      assert.ok(result.stderr.includes(`${venvDir} failed the locked runtime check and was left in place`), result.stderr);
      assert.match(await readFile(outdatedBin, "utf8"), /0\.0\.0/u);
      assert.deepEqual(await readdir(cacheRoot), [cachedVenvName(lock)]);
    });
  });
}

test("a cached venv whose check runs out of time twice is named and left in place", { ...posixStubOnly, timeout: 60_000 }, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    const slowStub = `#!/bin/sh\nexec "${resolveSystemBin("sleep")}" 30\n`;
    await writeFile(venvBin, slowStub);
    const venvDir = path.dirname(path.dirname(venvBin));
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }),
      (error) => error.message.includes(`${venvDir} ran out of time`) && error.message.includes("(ETIMEDOUT)"),
    );
    assert.equal(await readFile(venvBin, "utf8"), slowStub);
    assert.deepEqual(await readdir(path.dirname(venvDir)), [cachedVenvName(lock)]);
  });
});

for (const failure of ["SIGHUP", "SIGINT", "SIGQUIT", "SIGKILL", "SIGTERM", "EAGAIN", "ENOMEM", "EMFILE", "ENFILE", "EIO", "EACCES", "EPIPE"]) {
  test(`a cached venv whose check the host stops with ${failure} is left in place`, { ...posixStubOnly, timeout: 30_000 }, async (t) => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
      const venvDir = path.dirname(path.dirname(venvBin));
      const kept = await readFile(venvBin, "utf8");
      const preloadPath = path.join(root, "stopped-probe.mjs");
      await writeFile(preloadPath, [
        "import childProcess from 'node:child_process';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "const { spawnSync } = childProcess;",
        `const failure = ${JSON.stringify(failure)};`,
        "childProcess.spawnSync = (command, ...rest) => {",
        `  if (command !== ${JSON.stringify(venvBin)}) return spawnSync(command, ...rest);`,
        // Node sends the signal, because bash ignores SIGQUIT.
        "  const stop = 'process.kill(process.pid, process.argv[1]); setTimeout(() => {}, 10_000);';",
        "  if (failure.startsWith('SIG')) {",
        "    return spawnSync('/bin/sh', ['-c', 'ulimit -c 0; exec \"$0\" -e \"$1\" \"$2\"', process.execPath, stop, failure], { encoding: 'utf8' });",
        "  }",
        // A runtime that is killed before it reads its input gives EPIPE together with the signal.
        "  const signal = failure === 'EPIPE' ? 'SIGKILL' : null;",
        "  return { error: Object.assign(new Error(failure), { code: failure }), status: null, signal, stdout: null };",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"));
      const result = await provisionInChild(preloadPath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
      assert.equal(result.code, 1);
      assert.ok(result.stderr.includes(`${venvDir} ran out of time, was stopped from outside or could not start (${failure === "EPIPE" ? "SIGKILL" : failure})`), result.stderr);
      assert.equal(await readFile(venvBin, "utf8"), kept);
      assert.deepEqual(await readdir(path.dirname(venvDir)), [cachedVenvName(lock)]);
    });
  });
}

for (const [failure, breakVenv] of [
  ["ENOENT", async (venvBin) => rm(venvBin)],
  ["ELOOP", async (venvBin) => {
    await rm(venvBin);
    await symlink(path.basename(venvBin), venvBin, "file");
  }],
  ["ENOTDIR", async (venvBin) => {
    await rm(path.dirname(venvBin), { recursive: true });
    await writeFile(path.dirname(venvBin), "not a directory\n");
  }],
]) {
  test(`a cached venv whose interpreter cannot be found (${failure}) is replaced`, posixStubOnly, async () => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
      await breakVenv(venvBin);
      assert.equal(spawnSync(venvBin).error?.code, failure);
      assert.equal(provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), venvBin);
      assert.equal(spawnSync(venvBin).error, undefined);
    });
  });
}

test("a cached venv whose check fails before it reads its input is replaced", { ...posixStubOnly, timeout: 30_000 }, async (t) => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    await writeFile(venvBin, "#!/bin/sh\nexit 1 # broken\n", { mode: 0o755 });
    // Whether the write meets a closed pipe depends on timing, so the preload plants that error.
    const preloadPath = path.join(root, "unread-input.mjs");
    await writeFile(preloadPath, [
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const { spawnSync } = childProcess;",
      "childProcess.spawnSync = (command, ...rest) => {",
      "  const result = spawnSync(command, ...rest);",
      `  if (command !== ${JSON.stringify(venvBin)} || result.status !== 1) return result;`,
      "  return { ...result, error: Object.assign(new Error('EPIPE'), { code: 'EPIPE' }) };",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"));
    const result = await provisionInChild(preloadPath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(await readFile(venvBin, "utf8"), /broken/u);
  });
});

test("a cached venv whose check crashes is replaced", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    await writeFile(venvBin, "#!/bin/sh\nulimit -c 0\nkill -SEGV $$\n", { mode: 0o755 });
    assert.equal(provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), venvBin);
    assert.doesNotMatch(await readFile(venvBin, "utf8"), /SEGV/u);
  });
});

test("a cached venv whose check prints too much is replaced", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const venvBin = await writeCachedVenvStub(xdgDir, lock, lockedRecord(lock));
    await writeFile(venvBin, "#!/bin/sh\nline=$(printf 'too-much-output%01024d' 0)\nwhile :; do echo \"$line\"; done\n", { mode: 0o755 });
    assert.equal(provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), venvBin);
    assert.doesNotMatch(await readFile(venvBin, "utf8"), /too-much-output/u);
  });
});

for (const [failure, entry, bigint, locked, message] of [
  ["the identity read of the venv fails under the lock", "venv", true, true, /EIO: planted/u],
  ["the ownership read of the venv fails under the lock", "venv", false, true, /EIO: planted/u],
  ["the ownership read of the cache root fails under the lock", "cache root", false, true, /EIO: planted/u],
  ["the identity read of the venv fails before the build", "venv", true, false, /or the first read of the directory failed/u],
]) {
  test(`a cached venv is not replaced when ${failure}`, { ...posixStubOnly, timeout: 30_000 }, async (t) => {
    const lock = await readLock();
    await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
      await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
        baseVersion: lock.python_version,
        stagedRecord: lockedRecord(lock),
      });
      const venvBin = await writeCachedVenvStub(xdgDir, lock, { ...lockedRecord(lock), numpy_version: "0.0.0" });
      const venvDir = path.dirname(path.dirname(venvBin));
      // Only the identity read asks for bigint values. The planted read fails only while the publication lock exists, or only before.
      const unreadablePath = path.join(root, "unreadable-venv.mjs");
      await writeFile(unreadablePath, [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "const { existsSync, lstatSync } = fs;",
        `const unreadable = ${JSON.stringify(entry === "venv" ? venvDir : path.dirname(venvDir))};`,
        `const lockDir = ${JSON.stringify(`${venvDir}.lock`)};`,
        "fs.lstatSync = (target, options) => {",
        `  const planted = target === unreadable && Boolean(options?.bigint) === ${bigint} && existsSync(lockDir) === ${locked};`,
        "  if (!planted) return lstatSync(target, options);",
        "  throw Object.assign(new Error('EIO: planted'), { code: 'EIO' });",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"));
      const result = await provisionInChild(unreadablePath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
      assert.match(await readFile(venvBin, "utf8"), /0\.0\.0/u);
      assert.deepEqual(await readdir(path.dirname(venvDir)), [cachedVenvName(lock)]);
    });
  });
}

// pythonImportScript prints the module paths that a Python file may import, as directory
// levels up from the file and path parts. It fails on an import whose name is only known at
// run time.
const pythonImportScript = `
import ast, json, sys
found = []
for node in ast.walk(ast.parse(sys.stdin.buffer.read())):
    if isinstance(node, ast.Import):
        found += [[0, alias.name.split(".")] for alias in node.names]
    elif isinstance(node, ast.ImportFrom):
        base = node.module.split(".") if node.module else []
        found += [[max(node.level - 1, 0), base + [alias.name]] for alias in node.names]
        if node.level:
            found.append([node.level - 1, ["__init__"]])
    elif "__import__" in (getattr(node, "id", None), getattr(node, "attr", None)):
        sys.exit("an import by __import__ cannot be read")
    elif isinstance(node, ast.Attribute) and ast.unparse(node) == "sys.path":
        sys.exit("an import after a use of sys.path cannot be read")
if any(parts[0] in ("importlib", "runpy") for _, parts in found):
    sys.exit("an import by importlib or runpy cannot be read")
print(json.dumps(found))
`;

function pythonImports(text, directory) {
  const output = execFileSync(verifiedFixture019Python(), ["-I", "-c", pythonImportScript], {
    input: text,
    encoding: "utf8",
    timeout: 10_000,
  });
  return JSON.parse(output).flatMap(([levels, parts]) => {
    const base = path.join(directory, ...Array(levels).fill(".."));
    return parts.flatMap((_, index) => {
      const target = path.join(base, ...parts.slice(0, index + 1));
      return [`${target}.py`, path.join(target, "__init__.py")];
    });
  }).filter((file) => existsSync(file));
}

async function javaScriptImports(text, directory) {
  await init;
  const names = parse(text)[0]
    .filter((entry) => entry.type !== "import-meta")
    .map((entry) => (entry.glob ? null : entry.specifier));
  assert.ok(names.every((name) => typeof name === "string"), "an import whose name is only known at run time cannot be read");
  assert.ok(!/\bgetBuiltinModule\b/u.test(text), "an import by getBuiltinModule cannot be read");
  for (const name of names) {
    assert.ok(!["module", "node:module"].includes(name), "an import by createRequire cannot be read");
    assert.ok(!name.startsWith("#"), `the package import ${name} cannot be read`);
    assert.ok(!name.startsWith(".") || name.endsWith(".mjs"), `the imports of ${name} cannot be read`);
  }
  return names.filter((name) => name.startsWith(".")).map((name) => path.join(directory, name));
}

// repositoryImports returns the files of this repository that a JavaScript or Python file
// imports, and throws when it cannot read an import.
async function repositoryImports(file) {
  const text = await readFile(file, "utf8");
  if (file.endsWith(".mjs")) return javaScriptImports(text, path.dirname(file));
  return file.endsWith(".py") ? pythonImports(text, path.dirname(file)) : [];
}

// loadedFiles returns entries and every repository file they import, directly or not.
async function loadedFiles(entries) {
  const loaded = new Set(entries);
  // A Set yields the entries added during its iteration, so this walks the whole import graph.
  for (const file of loaded) {
    for (const imported of await repositoryImports(file)) loaded.add(imported);
  }
  return loaded;
}

test("the run identity covers every repository file that the runner and its worker load", async () => {
  const listed = new Set(coreSources.map((name) => path.join(fixtureRoot, name)));
  const loaded = await loadedFiles(["runner.mjs", "worker.py"].map((name) => path.join(fixtureRoot, name)));
  assert.deepEqual([...loaded].filter((file) => !listed.has(file)), []);
  assert.deepEqual(
    [...listed].filter((file) => !loaded.has(file)).map((file) => path.basename(file)).sort(),
    ["output.schema.json", "python-environment.lock.json", "tracks.mjs"],
  );
});

test("the import search finds a helper in every import form and refuses one it cannot read", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fixture-019-imports-"));
  try {
    await mkdir(path.join(root, "pkg"));
    for (const name of ["helper.mjs", "helper.py", "other.py", "pkg/__init__.py", "pkg/mod.py"]) {
      await writeFile(path.join(root, name), "");
    }
    const found = async (name, text) => {
      await writeFile(path.join(root, name), text);
      const files = await loadedFiles([path.join(root, name)]);
      return [...files].slice(1).map((file) => path.relative(root, file).replaceAll(path.sep, "/")).sort();
    };
    for (const text of [
      'import "./helper.mjs";',
      'import { a } from "./helper.mjs";',
      'export * from "./helper.mjs";',
      'await import("./helper.mjs");',
      'await import(/* note */ "./helper.mjs");',
      "await import(`./helper.mjs`);",
    ]) assert.deepEqual(await found("entry.mjs", text), ["helper.mjs"], text);
    assert.deepEqual(await found("entry.mjs", '// import "./helper.mjs";\nimport.meta.url;'), []);
    for (const text of [
      'await import("./" + name + ".mjs");',
      "await import(name);",
      'import { createRequire } from "node:module";',
      'import { createRequire } from "module";',
      'process.getBuiltinModule("node:module");',
      'import "#helper";',
      'import "./helper.cjs";',
    ]) {
      await assert.rejects(found("entry.mjs", text), /cannot be read/u, text);
    }
    for (const [text, expected] of [
      ["import helper, other", ["helper.py", "other.py"]],
      ["import json; import helper as h", ["helper.py"]],
      ["from helper import (\n    a,\n)", ["helper.py"]],
      ["from . import helper", ["helper.py"]],
      ["from .helper import a", ["helper.py"]],
      ["import pkg.mod", ["pkg/__init__.py", "pkg/mod.py"]],
      ["from pkg import mod", ["pkg/__init__.py", "pkg/mod.py"]],
      ['"""\nimport helper\n"""', []],
    ]) assert.deepEqual(await found("entry.py", text), expected, text);
    assert.deepEqual(await found("pkg/entry.py", "from . import mod"), ["pkg/__init__.py", "pkg/mod.py"]);
    assert.deepEqual(await found("pkg/entry.py", "from .. import helper"), ["helper.py"]);
    for (const text of [
      "import importlib",
      "from runpy import run_path",
      '__import__("helper")',
      'import builtins; builtins.__import__("helper")',
      'import sys; sys.path.insert(0, "elsewhere")',
    ]) {
      // The message of the error quotes the whole script, so only stderr shows the refusal.
      await assert.rejects(found("entry.py", text), (error) => /cannot be read/u.test(error.stderr), text);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Python lock without a Python or NumPy version is refused", async () => {
  const lock = await readLock();
  const parse = (changes) => parsePythonEnvironmentLock(JSON.stringify({ ...lock, ...changes }));
  assert.deepEqual(parse({}), lock);
  for (const version of ["", undefined, 3]) {
    assert.throws(() => parse({ python_version: version }), /has no python_version/u);
    assert.throws(() => parse({ packages: { ...lock.packages, numpy: version } }), /has no NumPy version/u);
  }
  assert.throws(() => parse({ packages: undefined }), /has no NumPy version/u);
});

test("a venv for another locked NumPy version stays in the shared cache", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const otherLock = { ...lock, packages: { ...lock.packages, numpy: "0.0.0" } };
    const otherBin = await writeCachedVenvStub(xdgDir, otherLock, { ...lockedRecord(lock), numpy_version: "0.0.0" });
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const publishedBin = provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir });
    assert.equal(publishedBin, path.join(cacheRoot, cachedVenvName(lock), "bin", "python"));
    assert.match(await readFile(otherBin, "utf8"), /0\.0\.0/u);
    assert.deepEqual((await readdir(cacheRoot)).sort(), [cachedVenvName(otherLock), cachedVenvName(lock)].sort());
  });
});

test("a cache path that cannot be read does not hide a matching interpreter on PATH", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ xdgDir, pathDir }) => {
    await mkdir(xdgDir, { recursive: true });
    await writeFile(path.join(xdgDir, "fixture-019-python"), "a file, not a directory");
    await writeWorkerStub(path.join(pathDir, versionedName(lock)), lockedRecord(lock));
    assert.equal(provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }), versionedName(lock));
  });
});

test("a publication lock that stays held is named after the bound and left in place", posixStubOnly, async () => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const lockName = `${cachedVenvName(lock)}.lock`;
    await mkdir(path.join(cacheRoot, lockName), { recursive: true });
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    assert.throws(
      () => provisionFixture019Python({ XDG_CACHE_HOME: xdgDir, PATH: pathDir }, { lockTimeoutMs: 100 }),
      (error) => error.message.includes(path.join(cacheRoot, lockName)) && error.message.includes("after 100 ms")
        && error.message.includes("left over from a process that was killed or could not read its lock again"),
    );
    assert.deepEqual(await readdir(cacheRoot), [lockName]);
  });
});

test("a publication lock that cannot be read after its creation stops the publication and is named", { ...posixStubOnly, timeout: 30_000 }, async (t) => {
  const lock = await readLock();
  await withIsolatedEnvironment(async ({ root, xdgDir, pathDir }) => {
    const cacheRoot = path.join(xdgDir, "fixture-019-python");
    const lockName = `${cachedVenvName(lock)}.lock`;
    await writeBaseProvisionStub(root, pathDir, versionedName(lock), {
      baseVersion: lock.python_version,
      stagedRecord: lockedRecord(lock),
    });
    const unreadablePath = path.join(root, "unreadable.mjs");
    await writeFile(unreadablePath, [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const { lstatSync } = fs;",
      "let failed = false;",
      "fs.lstatSync = (target, options) => {",
      "  if (failed || !String(target).endsWith('.lock')) return lstatSync(target, options);",
      "  failed = true;",
      "  throw Object.assign(new Error('EIO'), { code: 'EIO' });",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"));
    const result = await provisionInChild(unreadablePath, { XDG_CACHE_HOME: xdgDir, PATH: pathDir }, "a", "b", t.signal);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes(`${path.join(cacheRoot, lockName)} was created but could not be read`), result.stderr);
    assert.deepEqual(await readdir(cacheRoot), [lockName]);
  });
});

test("processHasExited treats an unreaped zombie as exited and a live process as running", { ...posixStubOnly, timeout: 15_000 }, async () => {
  const shBin = resolveSystemBin("sh");
  // A shell reaps a child that ends before exec replaces the shell. The child therefore waits
  // for the end of standard input, and its pid is printed only by the program that exec starts.
  // The pause before exec keeps the window open in which a child that ends early is reaped.
  const holder = "console.log(process.argv[1]); setTimeout(() => {}, 10_000);";
  const parent = spawn(shBin, [
    "-c", 'exec 3<&0; read _ <&3 & sleep 0.2; exec "$1" -e "$2" "$!"', "sh", process.execPath, holder,
  ], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const completion = new Promise((resolve) => {
    parent.once("error", (error) => resolve({ error }));
    parent.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    const zpid = Number(await readFirstStdoutLine(parent));
    assert.ok(Number.isInteger(zpid) && zpid > 1, `invalid zombie pid: ${zpid}`);
    parent.stdin.end();
    await waitForZombieState(zpid);
    assert.doesNotThrow(() => process.kill(zpid, 0));
    assert.equal(processHasExited(zpid), true);
    assert.equal(processHasExited(parent.pid), false);
  } finally {
    await stopChild(parent, completion);
  }
});
