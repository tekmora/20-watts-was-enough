import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import fsPromises, {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { canonicalize, openCheckpointLedger, sha256Hex } from "../lib/checkpoint-ledger.mjs";
import { acquireLock, OUTPUT_LOCK_IO_TIMEOUT_MS } from "../lib/output-lock.mjs";
import { fixture019ScientificPayload, fixture019WorkKey } from "./contract.mjs";
import * as runnerModule from "./runner.mjs";
import { fixture019T01ScientificPayload, fixture019T01WorkKey } from "./t01-contract.mjs";
import {
  assertReleaseExecutionRequiresDigest,
  cleanup,
  cleanupSymlinkFixture,
  releaseEnvironment,
  releaseIdentityMismatches,
  temporaryOutput,
  writeRehashedCheckpoint,
} from "../lib/runner-test-helpers.mjs";
import {
  fileIdentity,
  processHasExited,
  readFileModeAndBytes,
  verifiedFixture019Python,
  waitForProcessExit,
} from "./test-helpers.mjs";

const {
  FIXTURE_019_PYTHON_VARIABLE,
  analyzeFixture019,
  computeFixture019Analysis,
  executeFixture019,
  main,
  prepareFixture019,
  validateFixture019,
} = runnerModule;
const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const root = process.cwd();


// restoreWritable gives a test directory back its write bit before cleanup; a directory
// that is already gone needs nothing, and any other failure is reported.
async function restoreWritable(directory) {
  try {
    await chmod(directory, 0o755);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

test("smoke execution covers all mandatory FM-T02 cells while private seed packs remain unavailable", async () => {
  const fixture = await temporaryOutput("f019-runner-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    const prepared = await prepareFixture019("smoke");
    assert.equal(prepared.work_units, 32);
    assert.equal(prepared.confirmation_seed_state, "pending-private-escrow-unavailable");
    assert.equal(prepared.held_out_seed_state, "pending-private-escrow-unavailable");
    const environment = releaseEnvironment();
    const executed = await executeFixture019({
      profile: "smoke",
      output: relative,
      resume: false,
      executionEnvironment: environment,
    });
    assert.equal(executed.run.expected_work_units, 32);
    assert.equal(executed.run.ledger.completed_work_units, 32);
    assert.match(executed.run.source_hashes["../lib/checkpoint-ledger.mjs"], /^[0-9a-f]{64}$/);
    assert.match(executed.run.source_hashes["../lib/output-lock.mjs"], /^[0-9a-f]{64}$/);
    assert.equal(executed.run.execution_receipt.execution_mode, "release-image");
    assert.equal(executed.run.execution_receipt.runtime.os, process.platform);
    assert.deepEqual(executed.run.execution_receipt.image.digest, {
      state: "explicit",
      value: `sha256:${"b".repeat(64)}`,
    });
    const checkpoint = JSON.parse(await readFile(path.join(output, "checkpoint.json"), "utf8"));
    assert.equal(checkpoint.run_identity.run_id, executed.run.run_id);
    assert.equal(Object.hasOwn(checkpoint.run_identity, "execution_receipt"), false);
    const current = { executionEnvironment: environment };
    const analysis = await analyzeFixture019(relative, current);
    assert.equal(analysis.decision, "diagnostic-pass");
    assert.equal(analysis.confirmation_executed, false);
    assert.equal(analysis.transfer_executed, false);
    assert.equal(analysis.claim_eligible, false);
    assert.equal(analysis.scientific_result, false);
    assert.equal(analysis.energy_conclusion_allowed, false);
    assert.equal(analysis.scientific_eligibility.confirmation_eligible, false);
    assert.equal(analysis.scientific_eligibility.seed_variation_reaches_primary_at_1e_12, false);
    assert.match(analysis.scientific_eligibility.blockers.join(" "), /seed-invariant/);
    assert.deepEqual(await validateFixture019(relative, current), {
      valid: true,
      decision: "diagnostic-pass",
      claim_eligible: false,
      scientific_result: false,
    });
    for (const mismatch of releaseIdentityMismatches(environment)) {
      const mismatched = { executionEnvironment: mismatch };
      await assert.rejects(
        () => analyzeFixture019(relative, mismatched),
        /does not match the stored execution receipt/u,
      );
      await assert.rejects(
        () => validateFixture019(relative, mismatched),
        /does not match the stored execution receipt/u,
      );
    }
    const resumed = await executeFixture019({
      profile: "smoke",
      output: relative,
      resume: true,
      executionEnvironment: environment,
    });
    assert.equal(resumed.run.ledger.completed_work_units, 32);
  } finally {
    await cleanup(fixture);
  }
});

test("release image execution fails before output without an explicit digest", async () => {
  const fixture = await temporaryOutput("f019-release-identity-");
  const { output } = fixture;
  const environment = releaseEnvironment();
  delete environment.EXPERIMENT_IMAGE_DIGEST;
  try {
    await assertReleaseExecutionRequiresDigest({
      execute: () => executeFixture019({
        profile: "smoke",
        output: path.relative(root, output),
        resume: false,
        executionEnvironment: environment,
      }),
      main,
      environment,
      output,
    });
  } finally {
    await cleanup(fixture);
  }
});

test("analysis refuses a mutated scientific record", async () => {
  const fixture = await temporaryOutput("f019-mutation-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    const rawPath = path.join(output, "raw-events.jsonl");
    const body = await readFile(rawPath, "utf8");
    await writeFile(rawPath, body.replace('"forecast_loss":', '"forecast_loss":0.999,"tampered_loss":'));
    await assert.rejects(() => analyzeFixture019(relative), /Fixture 019|hash/i);
  } finally {
    await cleanup(fixture);
  }
});

test("analysis refuses run metadata not bound to the current source identity", async () => {
  const fixture = await temporaryOutput("f019-identity-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    const runPath = path.join(output, "run.json");
    const run = JSON.parse(await readFile(runPath, "utf8"));
    run.source_hashes["worker.py"] = "f".repeat(64);
    await writeFile(runPath, `${JSON.stringify(run, null, 2)}\n`);
    await assert.rejects(() => analyzeFixture019(relative), /frozen run identity changed at source_hashes/);
  } finally {
    await cleanup(fixture);
  }
});

function namesParseFailure(basename) {
  return (error) => {
    assert.equal(error.name, "Error");
    assert.ok(error.cause instanceof SyntaxError);
    assert.equal(error.message, `Fixture 019 cannot parse ${basename}: ${error.cause.message}`);
    return true;
  };
}

test("resume and analysis name truncated run.json and preserve the parse error", async () => {
  const fixture = await temporaryOutput("f019-torn-run-");
  const output = path.relative(root, fixture.output);
  const options = { profile: "smoke", output };
  const runPath = path.join(fixture.output, "run.json");
  const truncated = '{"schema": 1,';
  const expected = namesParseFailure("run.json");
  try {
    await executeFixture019(options);
    await writeFile(runPath, truncated);
    await assert.rejects(() => executeFixture019({ ...options, resume: true }), expected);
    await assert.rejects(() => analyzeFixture019(output), expected);
    assert.equal(await readFile(runPath, "utf8"), truncated);
  } finally {
    await cleanup(fixture);
  }
});

test("analysis refuses a truncated summary.json without replacing it", async () => {
  const fixture = await temporaryOutput("f019-torn-summary-");
  const output = path.relative(root, fixture.output);
  const directory = path.join(fixture.output, "analysis");
  const summary = path.join(directory, "summary.json");
  try {
    await executeFixture019({ profile: "smoke", output });
    await mkdir(directory);
    await writeFile(summary, "{");
    await assert.rejects(() => analyzeFixture019(output), namesParseFailure("summary.json"));
    assert.equal(await readFile(summary, "utf8"), "{");
    assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    await cleanup(fixture);
  }
});

test("resume ignores a stranded sibling and compares existing metadata without staging", async (t) => {
  const fixture = await temporaryOutput("f019-stray-run-");
  const output = path.relative(root, fixture.output);
  const options = { profile: "smoke", output, resume: true };
  const runPath = path.join(fixture.output, "run.json");
  const stray = path.join(fixture.output, ".run.json.interrupted.tmp");
  try {
    await mkdir(fixture.output);
    await writeFile(stray, '{"schema":');
    const { run } = await executeFixture019(options);
    const body = await readFile(runPath, "utf8");
    assert.deepEqual(JSON.parse(body), run);
    assert.equal(body, `${JSON.stringify(run, null, 2)}\n`);
    const compact = canonicalize(run);
    await writeFile(runPath, compact);
    const before = await fileIdentity(runPath);
    const realOpen = fsPromises.open;
    let stagingAttempts = 0;
    t.mock.method(fsPromises, "open", async (file, ...args) => {
      if (path.dirname(file) === fixture.output && /^\.run\.json\..+\.tmp$/u.test(path.basename(file))) {
        stagingAttempts += 1;
        throw Object.assign(new Error("injected staging failure"), { code: "EACCES" });
      }
      return realOpen(file, ...args);
    });
    syncBuiltinESMExports();
    await executeFixture019(options);
    assert.deepEqual(await fileIdentity(runPath), before);
    assert.equal(await readFile(runPath, "utf8"), compact);
    await writeFile(runPath, "{}");
    await assert.rejects(() => executeFixture019(options), /Refusing to replace non-identical run\.json/u);
    assert.equal(stagingAttempts, 0);
    assert.equal(await readFile(runPath, "utf8"), "{}");
    assert.equal(await readFile(stray, "utf8"), '{"schema":');
    const siblings = (await readdir(fixture.output)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(siblings, [path.basename(stray)]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanup(fixture);
  }
});

async function stagedMetadataBytes(temporary) {
  if (process.platform === "win32") return readFile(temporary);
  const { mode, bytes } = await readFileModeAndBytes(temporary);
  assert.equal(mode, 0o600);
  return bytes;
}

for (const code of ["EPERM", "ENOTSUP", "EXDEV", "EIO"]) {
  test(`metadata publication leaves no final or temporary file on ${code}`, async (t) => {
    const fixture = await temporaryOutput("f019-link-");
    const output = path.relative(root, fixture.output);
    const runPath = path.join(fixture.output, "run.json");
    const realLink = fsPromises.link;
    const failure = Object.assign(new Error("injected link failure"), { code });
    t.mock.method(fsPromises, "link", async (temporary, final) => {
      if (final !== runPath) return realLink(temporary, final);
      assert.equal(path.dirname(temporary), fixture.output);
      assert.match(path.basename(temporary), /^\.run\.json\..+\.tmp$/u);
      assert.equal(JSON.parse(await stagedMetadataBytes(temporary)).artifact, "fixture-019");
      throw failure;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => executeFixture019({ profile: "smoke", output }), (error) => {
        if (code === "EIO") return error === failure;
        assert.equal(error.cause, failure);
        assert.equal(error.message, "Fixture 019 cannot publish run.json atomically: "
          + `the output directory does not support hard links (${code}). `
          + "Use an output directory on a filesystem with hard-link support.");
        return true;
      });
      await assert.rejects(() => stat(runPath), { code: "ENOENT" });
      await assert.rejects(() => stat(`${fixture.output}.fixture-019.lock`), { code: "ENOENT" });
      assert.deepEqual((await readdir(fixture.output)).filter((name) => name.endsWith(".tmp")), []);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await cleanup(fixture);
    }
  });
}

test("metadata publication awaits a delayed link and compares a racing run.json", async (t) => {
  const fixture = await temporaryOutput("f019-link-");
  const output = path.relative(root, fixture.output);
  const runPath = path.join(fixture.output, "run.json");
  const realLink = fsPromises.link;
  let winner;
  t.mock.method(fsPromises, "link", async (temporary, final) => {
    if (final !== runPath) return realLink(temporary, final);
    t.mock.timers.tick(OUTPUT_LOCK_IO_TIMEOUT_MS - 1);
    t.mock.timers.reset();
    winner = canonicalize(JSON.parse(await readFile(temporary, "utf8")));
    await writeFile(final, winner, { flag: "wx" });
    await assert.rejects(() => acquireLock(fixture.output, "fixture-019"), { code: "EEXIST" });
    return realLink(temporary, final);
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { run } = await executeFixture019({ profile: "smoke", output });
    assert.equal(winner, canonicalize(run));
    assert.equal(await readFile(runPath, "utf8"), winner);
    assert.deepEqual((await readdir(fixture.output)).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    t.mock.reset();
    syncBuiltinESMExports();
    await cleanup(fixture);
  }
});

for (const { target, closeFailure } of [
  { target: "run.json" },
  { target: "summary.json" },
  { target: "run.json", closeFailure: true },
]) {
  const label = closeFailure ? `${target} with close failure` : target;
  test(`metadata publication retains the lock on timeout for ${label}`, async (t) => {
    const fixture = await temporaryOutput("f019-pending-");
    const output = path.relative(root, fixture.output);
    const lockPath = `${fixture.output}.fixture-019.lock`;
    const analyze = target === "summary.json";
    const file = analyze ? path.join(fixture.output, "analysis", target) : path.join(fixture.output, target);
    const realLink = fsPromises.link;
    let watchdog;
    try {
      if (analyze) await executeFixture019({ profile: "smoke", output });
      if (closeFailure) {
        const close = runnerModule.PythonWorker.prototype.close;
        t.mock.method(runnerModule.PythonWorker.prototype, "close", async function () {
          await close.call(this);
          throw new Error("injected close failure");
        });
      }
      t.mock.method(fsPromises, "link", (temporary, final) => {
        if (final !== file) return realLink(temporary, final);
        // Only a missing deadline should trip this guard and unblock the worker.
        return new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error("publication deadline missing")), 1500);
        });
      });
      syncBuiltinESMExports();
      const options = { publicationTimeoutMs: 200 };
      await assert.rejects(() => analyze
        ? analyzeFixture019(output, options)
        : executeFixture019({ profile: "smoke", output, ...options }), (error) => {
        if (closeFailure) assert.ok(error instanceof AggregateError);
        const pending = closeFailure ? error.cause : error;
        assert.equal(pending.code, "FIXTURE_019_PUBLICATION_PENDING");
        assert.ok(pending.message.includes(target));
        assert.ok(pending.message.includes(lockPath));
        assert.match(pending.message, /kept.*no runner.*delete.*rerun/iu);
        return true;
      });
      assert.ok(watchdog);
      assert.ok((await stat(lockPath)).isFile());
      await assert.rejects(() => acquireLock(fixture.output, "fixture-019"), { code: "EEXIST" });
    } finally {
      clearTimeout(watchdog);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await cleanup(fixture);
    }
  });
}

for (const target of ["run.json", "summary.json"]) {
  test(`hard-link preflight rejects EPERM before work for ${target}`, async (t) => {
    const fixture = await temporaryOutput("f019-preflight-");
    const output = path.relative(root, fixture.output);
    const analyze = target === "summary.json";
    const directory = analyze ? path.join(fixture.output, "analysis") : fixture.output;
    const lockPath = `${fixture.output}.fixture-019.lock`;
    const realLink = fsPromises.link;
    const failure = Object.assign(new Error("injected link failure"), { code: "EPERM" });
    try {
      if (analyze) await executeFixture019({ profile: "smoke", output });
      t.mock.method(fsPromises, "link", async (temporary, final) => {
        if (path.dirname(final) !== directory) return realLink(temporary, final);
        assert.ok((await stat(lockPath)).isFile());
        assert.equal(path.dirname(temporary), directory);
        assert.notEqual(temporary, final);
        throw failure;
      });
      syncBuiltinESMExports();
      await assert.rejects(() => analyze
        ? analyzeFixture019(output)
        : executeFixture019({ profile: "smoke", output }), (error) => {
        assert.equal(error.cause, failure);
        assert.ok(error.message.includes(`cannot publish ${target} atomically`));
        assert.match(error.message, /does not support hard links \(EPERM\)/u);
        return true;
      });
      assert.deepEqual(await readdir(directory), []);
      await assert.rejects(() => stat(lockPath), { code: "ENOENT" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await cleanup(fixture);
    }
  });
}

test("hard-link preflight times out before opening the ledger", async (t) => {
  const fixture = await temporaryOutput("f019-preflight-");
  const output = path.relative(root, fixture.output);
  const realLink = fsPromises.link;
  let watchdog;
  t.mock.method(fsPromises, "link", (temporary, final) => {
    if (!path.basename(temporary).startsWith(".fixture-019-link-probe.")) return realLink(temporary, final);
    return new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("preflight deadline missing")), 1500);
    });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => executeFixture019({ profile: "smoke", output, publicationTimeoutMs: 200 }),
      /hard-link preflight timed out/u,
    );
    assert.ok(watchdog);
    const files = await readdir(fixture.output);
    assert.deepEqual(files.filter((name) => !name.startsWith(".fixture-019-link-probe.")), []);
    await assert.rejects(() => stat(`${fixture.output}.fixture-019.lock`), { code: "ENOENT" });
  } finally {
    clearTimeout(watchdog);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanup(fixture);
  }
});

test("output creation refuses a repository junction redirected outside the repository", async () => {
  const { parent } = await temporaryOutput("f019-path-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "f019-outside-"));
  const junction = path.join(parent, "redirected");
  try {
    await symlink(outside, junction, "junction");
    await assert.rejects(
      () => executeFixture019({
        profile: "smoke",
        output: path.relative(root, path.join(junction, "run")),
        resume: false,
      }),
      /symbolic-link|reparse-point|outside the repository/,
    );
  } finally {
    await cleanupSymlinkFixture({ junction, parent, outside });
  }
});

test("analysis refuses a redirected analysis descendant before writing resamples", async () => {
  const { parent, output } = await temporaryOutput("f019-analysis-path-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "f019-analysis-outside-"));
  const relative = path.relative(root, output);
  const junction = path.join(output, "analysis");
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await symlink(outside, junction, "junction");
    await assert.rejects(
      () => analyzeFixture019(relative),
      /symbolic-link|reparse-point|outside the repository/,
    );
    assert.deepEqual(await import("node:fs/promises").then(({ readdir }) => readdir(outside)), []);
  } finally {
    await cleanupSymlinkFixture({ junction, parent, outside });
  }
});

test("confirmation and held-out records are explicitly pending and contain no public derivation", async () => {
  for (const name of ["confirmation.commit.json", "held-out.commit.json"]) {
    const document = JSON.parse(await readFile(path.join(
      root,
      "experiments",
      "workstation",
      "fixture-019",
      "seeds",
      name,
    ), "utf8"));
    assert.equal(document.state, "pending-private-escrow");
    assert.equal("seeds" in document, false);
    assert.equal(document.commitment, null);
    assert.equal(document.escrow_sha256, null);
    assert.equal(Object.keys(document).some((key) => /derivation/i.test(key)), false);
    assert.match(document.note, /Public label-derived seeds are ineligible/);
  }
});

async function writeStaleCheckpointForLastAppend(output, fullCheckpoint, rawLines, protocol) {
  const rawPath = path.join(output, "raw-events.jsonl");
  const checkpointPath = path.join(output, "checkpoint.json");
  await writeFile(rawPath, `${rawLines.slice(0, -1).join("\n")}\n`);
  await rm(checkpointPath, { force: true });
  const staleLedger = await openCheckpointLedger({
    artifact: fullCheckpoint.artifact,
    ledgerFormat: fullCheckpoint.ledger_format,
    rawPath,
    checkpointPath,
    runIdentity: fullCheckpoint.run_identity,
    scientificPayload: protocol === "fm-t01" ? fixture019T01ScientificPayload : fixture019ScientificPayload,
    workKey: protocol === "fm-t01" ? fixture019T01WorkKey : fixture019WorkKey,
  });
  await staleLedger.saveCheckpoint();
  await writeFile(rawPath, `${rawLines.join("\n")}\n`);
}

async function assertTrackResumeRefreshesCheckpoint(protocol, parent) {
  const output = path.join(parent, `run-${protocol}`);
  const relative = path.relative(root, output);
  const rawPath = path.join(output, "raw-events.jsonl");
  const checkpointPath = path.join(output, "checkpoint.json");
  const runPath = path.join(output, "run.json");
  await executeFixture019({ protocol, profile: "smoke", output: relative, resume: false });
  const originalRaw = await readFile(rawPath, "utf8");
  const fullCheckpointText = await readFile(checkpointPath, "utf8");
  const fullCheckpoint = JSON.parse(fullCheckpointText);

  const beforeStat = await fileIdentity(checkpointPath);
  await executeFixture019({ protocol, profile: "smoke", output: relative, resume: true });
  const afterStat = await fileIdentity(checkpointPath);
  assert.equal(afterStat.ino, beforeStat.ino);
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs);

  await writeStaleCheckpointForLastAppend(output, fullCheckpoint, originalRaw.trimEnd().split("\n"), protocol);
  await rm(runPath, { force: true });
  const fromStale = await executeFixture019({ protocol, profile: "smoke", output: relative, resume: true });
  assert.equal(fromStale.run.ledger.checkpoint_status, "current");
  assert.equal(await readFile(rawPath, "utf8"), originalRaw);
  assert.equal(await readFile(checkpointPath, "utf8"), fullCheckpointText);
  assert.equal((await analyzeFixture019(relative)).decision, "diagnostic-pass");
  assert.equal((await validateFixture019(relative)).valid, true);

  await rm(checkpointPath, { force: true });
  await rm(runPath, { force: true });
  await rm(path.join(output, "analysis"), { recursive: true, force: true });
  await assert.rejects(
    () => executeFixture019({ protocol, profile: "smoke", output: relative, resume: true }),
    /Fixture 019 cannot adopt a ledger without its identity-bound checkpoint\./u,
  );
  assert.equal(await readFile(rawPath, "utf8"), originalRaw);
  await assert.rejects(() => readFile(checkpointPath, "utf8"), { code: "ENOENT" });
  await assert.rejects(() => readFile(runPath, "utf8"), { code: "ENOENT" });
}

test("resume refreshes stale checkpoint when no units remain, refuses missing checkpoint, and leaves current checkpoint untouched", async () => {
  const fixture = await temporaryOutput("f019-resume-stale-");
  try {
    await assertTrackResumeRefreshesCheckpoint("fm-t02", fixture.parent);
    await assertTrackResumeRefreshesCheckpoint("fm-t01", fixture.parent);
  } finally {
    await cleanup(fixture);
  }
});

function killPidIfAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function killGroupIfAlive(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function unlinkIfPresent(target) {
  try {
    await unlink(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function assertProcessGone(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1, `expected valid child pid, got ${String(pid)}`);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("PythonWorker kills a hung worker command within the injected request or close deadline", async () => {
  assert.equal(typeof runnerModule.PythonWorker, "function");
  const hungWorker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    requestTimeoutMs: 120,
    closeTimeoutMs: 120,
  });
  const hungPid = hungWorker.child.pid;
  const started = performance.now();
  try {
    await assert.rejects(
      () => hungWorker.request({ action: "environment" }),
      /timed out after 120 ms/u,
    );
    assert.ok(performance.now() - started < 3_000);
    assertProcessGone(hungPid);
  } finally {
    killPidIfAlive(hungPid);
  }

  const unclosingWorker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.once('data', () => process.stdout.write('{\"ok\":true,\"result\":1}\\n')); setInterval(() => {}, 1000);",
    ],
    requestTimeoutMs: 2_000,
    closeTimeoutMs: 120,
  });
  const unclosingPid = unclosingWorker.child.pid;
  try {
    assert.equal(await unclosingWorker.request({ action: "environment" }), 1);
    const closeStarted = performance.now();
    await assert.rejects(() => unclosingWorker.close(), /close timed out after 120 ms/u);
    assert.ok(performance.now() - closeStarted < 3_000);
    assertProcessGone(unclosingPid);
  } finally {
    killPidIfAlive(unclosingPid);
  }
});

test("PythonWorker kills the worker and rejects on oversize or malformed JSON replies", async () => {
  assert.equal(typeof runnerModule.PythonWorker, "function");
  const oversizeWorker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.once('data', () => process.stdout.write('{\"ok\":true,\"pad\":\"' + 'x'.repeat(200) + '\"}\\n')); setInterval(() => {}, 1000);",
    ],
    maxReplyBytes: 128,
  });
  const oversizePid = oversizeWorker.child.pid;
  try {
    await assert.rejects(
      () => oversizeWorker.request({ action: "simulate" }),
      /exceeded 128-byte cap/u,
    );
    assertProcessGone(oversizePid);
  } finally {
    killPidIfAlive(oversizePid);
  }

  const malformedWorker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.once('data', () => process.stdout.write('not-valid-json\\n')); setInterval(() => {}, 1000);",
    ],
  });
  const malformedPid = malformedWorker.child.pid;
  try {
    await assert.rejects(
      () => malformedWorker.request({ action: "simulate" }),
      /malformed JSON/u,
    );
    assertProcessGone(malformedPid);
  } finally {
    killPidIfAlive(malformedPid);
  }
});

async function writeStoppingWorkerProxy(directory, realPython, maxSimulateCalls) {
  const proxyJs = path.join(directory, `proxy-${maxSimulateCalls}.mjs`);
  const wrapperSh = path.join(directory, `proxy-${maxSimulateCalls}.sh`);
  const workerPy = path.join(fixtureRoot, "worker.py");
  const source = [
    "import { spawn } from 'node:child_process';",
    "import { createInterface } from 'node:readline';",
    `const child = spawn(${JSON.stringify(realPython)}, ['-B', ${JSON.stringify(workerPy)}], { stdio: ['pipe', 'pipe', 'inherit'] });`,
    "const replies = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();",
    "const requests = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    `let remaining = ${maxSimulateCalls};`,
    "for await (const line of requests) {",
    "  const parsed = JSON.parse(line);",
    "  if (parsed.action !== 'environment') {",
    "    if (remaining === 0) {",
    "      process.stdout.write('{\"ok\":false,\"error\":\"injected-interruption\"}\\n');",
    "      break;",
    "    }",
    "    remaining -= 1;",
    "  }",
    "  child.stdin.write(`${line}\\n`);",
    "  const next = await replies.next();",
    "  process.stdout.write(`${next.value}\\n`);",
    "}",
    "child.stdin.end();",
    "",
  ].join("\n");
  await writeFile(proxyJs, source, "utf8");
  await writeFile(wrapperSh, `#!/bin/sh\nexec "${process.execPath}" "${proxyJs}"\n`, "utf8");
  await chmod(wrapperSh, 0o755);
  return wrapperSh;
}

async function withPythonOverride(command, body) {
  const previous = process.env[FIXTURE_019_PYTHON_VARIABLE];
  process.env[FIXTURE_019_PYTHON_VARIABLE] = command;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env[FIXTURE_019_PYTHON_VARIABLE];
    else process.env[FIXTURE_019_PYTHON_VARIABLE] = previous;
  }
}

async function assertPartialResumeIdentityRules(partialOutput, partialRelative, initialCheckpointText) {
  const checkpointPath = path.join(partialOutput, "checkpoint.json");
  const rawLines = (await readFile(path.join(partialOutput, "raw-events.jsonl"), "utf8")).trim().split("\n");
  assert.equal(rawLines.length, 1);

  await rm(checkpointPath, { force: true });
  await assert.rejects(
    () => executeFixture019({ protocol: "fm-t01", profile: "smoke", output: partialRelative, resume: true }),
    /Fixture 019 cannot adopt a ledger without its identity-bound checkpoint\./u,
  );

  await writeFile(checkpointPath, initialCheckpointText, "utf8");
  await writeRehashedCheckpoint(checkpointPath, (cp) => {
    cp.run_identity.source_hashes["worker.py"] = "e".repeat(64);
    const identityBody = { ...cp.run_identity };
    delete identityBody.run_id;
    cp.run_identity.run_id = sha256Hex(canonicalize(identityBody));
  });
  await assert.rejects(
    () => executeFixture019({ protocol: "fm-t01", profile: "smoke", output: partialRelative, resume: true }),
    /Checkpoint identity mismatch/u,
  );

  await writeFile(checkpointPath, initialCheckpointText, "utf8");
  const completed = await executeFixture019({
    protocol: "fm-t01",
    profile: "smoke",
    output: partialRelative,
    resume: true,
  });
  assert.equal(completed.run.ledger.completed_work_units, 8);
}

test("fresh run writes initial checkpoint before first append and resume refuses missing or mismatched stale checkpoint", {
  skip: process.platform === "win32" ? "POSIX shell wrapper stub" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-initial-checkpoint-");
  const realPython = verifiedFixture019Python();
  const stopBeforeFirst = await writeStoppingWorkerProxy(fixture.parent, realPython, 0);
  const stopAfterFirst = await writeStoppingWorkerProxy(fixture.parent, realPython, 1);
  const zeroOutput = path.join(fixture.parent, "zero-run");
  const partialOutput = path.join(fixture.parent, "partial-run");
  const partialRelative = path.relative(root, partialOutput);
  try {
    await withPythonOverride(stopBeforeFirst, () => assert.rejects(
      () => executeFixture019({
        protocol: "fm-t01",
        profile: "smoke",
        output: path.relative(root, zeroOutput),
        resume: false,
      }),
      /injected-interruption/u,
    ));
    const initialCheckpointText = await readFile(path.join(zeroOutput, "checkpoint.json"), "utf8");
    const initialCheckpoint = JSON.parse(initialCheckpointText);
    assert.equal(initialCheckpoint.records, 0);
    assert.equal(initialCheckpoint.ledger_format, "fixture-019.fm-t01-ledger.v1");
    await assert.rejects(() => readFile(path.join(zeroOutput, "raw-events.jsonl"), "utf8"), { code: "ENOENT" });

    await withPythonOverride(stopAfterFirst, () => assert.rejects(
      () => executeFixture019({ protocol: "fm-t01", profile: "smoke", output: partialRelative, resume: false }),
      /injected-interruption/u,
    ));
    await assertPartialResumeIdentityRules(partialOutput, partialRelative, initialCheckpointText);
  } finally {
    await cleanup(fixture);
  }
});

function isRootUser() {
  return typeof process.geteuid === "function" && process.geteuid() === 0;
}

function readOnlyParentSkipReason() {
  if (process.platform === "win32") return "POSIX directory mode 0o555 semantics";
  if (isRootUser()) return "root bypasses 0o555 directory write permission";
  return false;
}

async function readPidFromFileWithinDeadline(pidFile) {
  const maxSteps = 100;
  for (let step = 0; step < maxSteps; step += 1) {
    try {
      const parsed = Number((await readFile(pidFile, "utf8")).trim());
      if (Number.isInteger(parsed) && parsed > 1) return parsed;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await delay(50);
  }
  throw new Error(`timed out waiting for pid file ${pidFile}`);
}

async function runMainCapturingJson(argv) {
  const lines = [];
  const previousLog = console.log;
  console.log = (...values) => { lines.push(values.join(" ")); };
  try {
    await main(argv);
  } finally {
    console.log = previousLog;
  }
  return JSON.parse(lines.join("\n"));
}

test("PythonWorker kills wrapper command process group so sleeping descendant exits within 5 s", {
  skip: process.platform === "win32" ? "POSIX process-group kill test uses sh wrapper" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-worker-group-");
  const pidFile = path.join(fixture.parent, "descendant.pid");
  const pidTmpFile = path.join(fixture.parent, "descendant.pid.tmp");
  const worker = new runnerModule.PythonWorker({
    command: "sh",
    args: [
      "-c",
      'sleep 600 & printf "%s\\n" "$!" > "$1" && mv "$1" "$2" && wait',
      "f019-sh-wrapper",
      pidTmpFile,
      pidFile,
    ],
    requestTimeoutMs: 150,
  });
  let descendantPid = null;
  try {
    descendantPid = await readPidFromFileWithinDeadline(pidFile);
    assert.notEqual(descendantPid, worker.child.pid);
    assert.doesNotThrow(() => process.kill(descendantPid, 0));
    await assert.rejects(
      () => worker.request({ action: "environment" }),
      /timed out after 150 ms/u,
    );
    await waitForProcessExit(descendantPid);
    assertProcessGone(worker.child.pid);
  } finally {
    killGroupIfAlive(worker.child.pid);
    killPidIfAlive(worker.child.pid);
    killPidIfAlive(descendantPid);
    await cleanup(fixture);
  }
});

// emitSignalWithoutHarnessListeners invokes process.emit(signal) for listeners added
// after preExistingRaw while keeping node:test's own SIGINT/SIGTERM harness listeners intact.
function emitSignalWithoutHarnessListeners(signal, preExistingRaw) {
  assert.ok(preExistingRaw.length <= 16, `expected at most 16 pre-existing ${signal} listeners`);
  for (const raw of preExistingRaw) {
    process.off(signal, raw.listener ?? raw);
  }
  try {
    process.emit(signal);
  } finally {
    for (const raw of [...preExistingRaw].reverse()) {
      if (raw.listener) process.prependOnceListener(signal, raw.listener);
      else process.prependListener(signal, raw);
    }
  }
}

function assertCancelledBySignal(signal) {
  return (error) => (
    typeof runnerModule.Fixture019CancelledError === "function"
    && error instanceof runnerModule.Fixture019CancelledError
    && error.code === "FIXTURE_019_CANCELLED"
    && error.signal === signal
  );
}

async function assertSignalKillsWorkerGroup(signal, directory) {
  const pidFile = path.join(directory, `${signal}.pid`);
  const pidTmpFile = path.join(directory, `${signal}.pid.tmp`);
  const preExistingRaw = process.rawListeners(signal);
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const recorded = [];
  const worker = new runnerModule.PythonWorker({
    command: "sh",
    args: [
      "-c",
      'sleep 600 & printf "%s\\n" "$!" > "$1" && mv "$1" "$2" && wait',
      `f019-sh-${signal}`,
      pidTmpFile,
      pidFile,
    ],
    onSignal: (received) => {
      recorded.push(received);
    },
  });
  let descendantPid = null;
  try {
    assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore + 1);
    descendantPid = await readPidFromFileWithinDeadline(pidFile);
    assert.doesNotThrow(() => process.kill(descendantPid, 0));
    const pendingRequest = worker.request({ action: "environment" });
    emitSignalWithoutHarnessListeners(signal, preExistingRaw);
    await assert.rejects(() => pendingRequest, assertCancelledBySignal(signal));
    await waitForProcessExit(descendantPid);
    assert.equal(worker.cancelledSignal, signal);
    assert.deepEqual(recorded, [signal]);
    await assert.rejects(
      () => worker.request({ action: "environment" }),
      assertCancelledBySignal(signal),
    );
    await worker.close();
    assert.equal(processHasExited(descendantPid), true);
    assertProcessGone(worker.child.pid);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killGroupIfAlive(worker.child.pid);
    killPidIfAlive(worker.child.pid);
    killPidIfAlive(descendantPid);
  }
}

async function assertSignalListenersDoNotStack(sigintBefore, sigtermBefore) {
  for (let round = 0; round < 3; round += 1) {
    const cleanWorker = new runnerModule.PythonWorker({
      command: process.execPath,
      args: ["-e", "process.stdin.on('data', () => {});"],
    });
    assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore + 1);
    await cleanWorker.close();
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  }
  const failingWorker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    requestTimeoutMs: 60,
  });
  try {
    await assert.rejects(() => failingWorker.request({ action: "environment" }), /timed out after 60 ms/u);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killPidIfAlive(failingWorker.child.pid);
  }
}

test("PythonWorker kills worker group on SIGINT and SIGTERM, rejects pending and next requests, and removes signal listeners on close and failure", {
  skip: process.platform === "win32" ? "POSIX process-group signal test uses sh wrapper" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-worker-signal-");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  try {
    await assertSignalKillsWorkerGroup("SIGINT", fixture.parent);
    await assertSignalKillsWorkerGroup("SIGTERM", fixture.parent);
    await assertSignalListenersDoNotStack(sigintBefore, sigtermBefore);
  } finally {
    await cleanup(fixture);
  }
});

test("PythonWorker early worker exit kills detached process group before rejecting", {
  skip: process.platform === "win32" ? "POSIX process-group early-exit test uses sh wrapper" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-worker-early-exit-");
  const pidFile = path.join(fixture.parent, "descendant.pid");
  const pidTmpFile = path.join(fixture.parent, "descendant.pid.tmp");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const worker = new runnerModule.PythonWorker({
    command: "sh",
    args: [
      "-c",
      'sleep 600 >/dev/null & printf "%s\\n" "$!" > "$1" && mv "$1" "$2" && exit 0',
      "f019-sh-early-exit",
      pidTmpFile,
      pidFile,
    ],
  });
  let descendantPid = null;
  try {
    descendantPid = await readPidFromFileWithinDeadline(pidFile);
    assert.doesNotThrow(() => process.kill(descendantPid, 0));
    await assert.rejects(
      () => worker.request({ action: "environment" }),
      /Fixture 019 worker exited early/u,
    );
    await waitForProcessExit(descendantPid);
    assertProcessGone(worker.child.pid);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killGroupIfAlive(worker.child.pid);
    killPidIfAlive(worker.child.pid);
    killPidIfAlive(descendantPid);
    await cleanup(fixture);
  }
});

test("PythonWorker failProtocol records killTree failure, waits for exit, and surfaces error on request and close", async () => {
  const killFailure = new Error("injected tree-kill failure");
  const killCalls = [];
  const worker = new runnerModule.PythonWorker({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.once('data', () => { process.stdout.write('not-valid-json\\n'); setTimeout(() => process.exit(0), 100); });",
    ],
    killExitTimeoutMs: 5_000,
    killTree: (pid) => {
      killCalls.push(pid);
      throw killFailure;
    },
  });
  const childPid = worker.child.pid;
  try {
    await assert.rejects(
      () => worker.request({ action: "simulate" }),
      (error) => {
        assert.match(error.message, /returned malformed JSON for simulate/u);
        assert.match(error.message, /injected tree-kill failure/u);
        assert.doesNotMatch(error.message, /did not exit within/u);
        assert.equal(error.cause, killFailure);
        return true;
      },
    );
    assert.deepEqual(killCalls, [childPid]);
    assert.equal(worker.child.exitCode, 0);
    assertProcessGone(childPid);
    await assert.rejects(
      () => worker.close(),
      (closeError) => closeError === killFailure,
    );
  } finally {
    killPidIfAlive(childPid);
  }
});

function assertReadOnlyParentScratchError(code) {
  return (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal(error.code, code);
    assert.match(error.message, /parent directory is not writable/u);
    assert.match(error.message, /--scratch <dir>/u);
    assert.equal(error.cause?.code, code);
    return true;
  };
}

async function assertSyntheticScratchCreateErrors(relative, explicitScratch) {
  for (const code of ["EACCES", "EPERM", "EROFS"]) {
    const original = Object.assign(new Error(`synthetic ${code}`), { code });
    const createTempDir = async () => { throw original; };
    await assert.rejects(
      () => validateFixture019(relative, { createTempDir }),
      (error) => assertReadOnlyParentScratchError(code)(error) && error.cause === original,
    );
    await assert.rejects(
      () => validateFixture019(relative, { scratchDirectory: explicitScratch, createTempDir }),
      (error) => error === original,
    );
  }
  const enospc = Object.assign(new Error("synthetic ENOSPC"), { code: "ENOSPC" });
  await assert.rejects(
    () => validateFixture019(relative, { createTempDir: async () => { throw enospc; } }),
    (error) => error === enospc,
  );
}

test("validateFixture019 needs --scratch when the run parent directory is read-only", {
  skip: readOnlyParentSkipReason(),
}, async () => {
  const fixture = await temporaryOutput("f019-validate-ro-parent-");
  const scratchFixture = await temporaryOutput("f019-validate-ro-scratch-");
  const relative = path.relative(root, fixture.output);
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await chmod(fixture.parent, 0o555);
    await assert.rejects(
      () => validateFixture019(relative),
      assertReadOnlyParentScratchError("EACCES"),
    );
    await assert.rejects(
      () => main(["node", "runner.mjs", "validate", "--output", relative]),
      assertReadOnlyParentScratchError("EACCES"),
    );
    assert.deepEqual(await validateFixture019(relative, { scratchDirectory: scratchFixture.parent }), {
      valid: true,
      decision: "diagnostic-pass",
      claim_eligible: false,
      scientific_result: false,
    });
    const cliValidated = await runMainCapturingJson([
      "node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchFixture.parent,
    ]);
    assert.equal(cliValidated.valid, true);
    await restoreWritable(fixture.parent);
    await assertSyntheticScratchCreateErrors(relative, scratchFixture.parent);
  } finally {
    await restoreWritable(fixture.parent);
    await cleanup(fixture, scratchFixture);
  }
});

test("validateFixture019 default scratch needs no writable system temporary directory", {
  skip: readOnlyParentSkipReason(),
}, async () => {
  const fixture = await temporaryOutput("f019-validate-ro-tmpdir-");
  const readOnlyTmp = await temporaryOutput("f019-validate-ro-tmpdir-root-");
  const relative = path.relative(root, fixture.output);
  const previousTmp = process.env.TMPDIR;
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await chmod(readOnlyTmp.parent, 0o555);
    process.env.TMPDIR = readOnlyTmp.parent;
    assert.equal((await validateFixture019(relative)).valid, true);
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await restoreWritable(readOnlyTmp.parent);
    await cleanup(fixture, readOnlyTmp);
  }
});

async function assertScratchTargetRejections(fixture, relative) {
  const { parent, output } = fixture;
  const realScratch = path.join(parent, "real-scratch");
  const linkToScratch = path.join(parent, "link-to-scratch");
  const linkToRun = path.join(parent, "link-to-run");
  const fileScratch = path.join(parent, "not-a-dir.txt");
  await mkdir(realScratch);
  await writeFile(fileScratch, "x", "utf8");
  await symlink(realScratch, linkToScratch, "junction");
  await symlink(output, linkToRun, "junction");
  try {
    const insideCases = [
      output,
      path.join(output, "analysis"),
      path.join(output, "uncreated-scratch"),
      path.join(linkToRun, "analysis"),
    ];
    for (const inside of insideCases) {
      await assert.rejects(
        () => validateFixture019(relative, { scratchDirectory: inside }),
        /remain outside the run/u,
      );
    }
    await assert.rejects(() => validateFixture019(relative, { scratchDirectory: linkToScratch }), /symbolic-link/u);
    await assert.rejects(() => validateFixture019(relative, { scratchDirectory: fileScratch }), /must be a directory/u);
    await assert.rejects(() => validateFixture019(relative, { scratchDirectory: path.join(parent, "missing") }), /does not exist/u);
    await assert.rejects(() => validateFixture019(relative, { scratchDirectory: "" }), /non-empty path/u);
    await assert.rejects(
      () => main(["node", "runner.mjs", "analyze", "--output", relative, "--scratch", realScratch]),
      /analyze does not accept --scratch/u,
    );
    await assert.rejects(
      () => main(["node", "runner.mjs", "validate", "--output", relative, "--scratch", path.join(relative, "analysis")]),
      /remain outside the run/u,
    );
  } finally {
    await unlinkIfPresent(linkToScratch);
    await unlinkIfPresent(linkToRun);
  }
}

function assertIsInsideDotDotPrefixBoundaries(parent, runDir) {
  assert.equal(typeof runnerModule.isInside, "function");
  assert.equal(runnerModule.isInside(runDir, runDir), true);
  assert.equal(runnerModule.isInside(runDir, path.join(runDir, "..scratch")), true);
  assert.equal(runnerModule.isInside(runDir, path.join(runDir, "..scratch", "nested")), true);
  assert.equal(runnerModule.isInside(runDir, path.dirname(runDir)), false);
  assert.equal(runnerModule.isInside(runDir, path.join(runDir, "..")), false);
  assert.equal(runnerModule.isInside(runDir, path.join(parent, "scratch")), false);
  assert.equal(runnerModule.isInside(runDir, path.join(parent, "..sibling")), false);
}

test("isInside and validateFixture019 refuse run/..scratch while accepting .. and sibling ../scratch", async () => {
  const fixture = await temporaryOutput("f019-dotdot-scratch-");
  const { parent, output } = fixture;
  const relative = path.relative(root, output);
  const insideDotDot = path.join(output, "..scratch");
  const siblingScratch = path.join(output, "..", "scratch");
  const parentScratch = path.join(output, "..");
  try {
    await executeFixture019({ protocol: "fm-t01", profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await mkdir(insideDotDot);
    await mkdir(siblingScratch);
    await assert.rejects(
      () => validateFixture019(relative, { scratchDirectory: insideDotDot }),
      /remain outside the run/u,
    );
    await assert.rejects(
      () => validateFixture019(relative, { scratchDirectory: path.join(output, "..uncreated") }),
      /remain outside the run/u,
    );
    assert.equal((await validateFixture019(relative, { scratchDirectory: siblingScratch })).valid, true);
    assert.deepEqual(await readdir(siblingScratch), []);
    assert.equal((await validateFixture019(relative, { scratchDirectory: parentScratch })).valid, true);
    await assert.rejects(
      () => executeFixture019({ protocol: "fm-t01", profile: "smoke", output: "..", resume: false }),
      /remain inside the repository/u,
    );
    assertIsInsideDotDotPrefixBoundaries(parent, output);
  } finally {
    await cleanup(fixture);
  }
});

test("validateFixture019 checks stored files before scratch and refuses scratch inside run or invalid targets", async () => {
  const fixture = await temporaryOutput("f019-validate-scratch-refusal-");
  const relative = path.relative(root, fixture.output);
  const summaryPath = path.join(fixture.output, "analysis", "summary.json");
  const movedSummary = path.join(fixture.parent, "summary.json.bak");
  const untouchedScratch = path.join(fixture.parent, "untouched-scratch");
  const sentinelDate = new Date(Date.UTC(2020, 0, 1));
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await mkdir(untouchedScratch);
    if (!readOnlyParentSkipReason()) await chmod(untouchedScratch, 0o555);
    await utimes(untouchedScratch, sentinelDate, sentinelDate);
    await rename(summaryPath, movedSummary);
    await assert.rejects(() => validateFixture019(relative, { scratchDirectory: untouchedScratch }), /ENOENT|missing/u);
    assert.equal((await stat(untouchedScratch)).mtimeMs, sentinelDate.getTime());
    await rename(movedSummary, summaryPath);
    await assertScratchTargetRejections(fixture, relative);
  } finally {
    await restoreWritable(untouchedScratch);
    await cleanup(fixture);
  }
});

test("validateFixture019 uses explicit scratch elsewhere via option and CLI --scratch and leaves it empty", async () => {
  const fixture = await temporaryOutput("f019-validate-explicit-scratch-");
  const relative = path.relative(root, fixture.output);
  const explicitScratch = path.join(fixture.parent, "explicit-scratch");
  const sentinelDate = new Date(Date.UTC(2020, 0, 1));
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await mkdir(explicitScratch);
    if (!readOnlyParentSkipReason()) {
      await chmod(explicitScratch, 0o555);
      await assert.rejects(() => validateFixture019(relative, { scratchDirectory: explicitScratch }), { code: "EACCES" });
      await chmod(explicitScratch, 0o755);
    }
    await utimes(explicitScratch, sentinelDate, sentinelDate);
    const direct = await validateFixture019(relative, { scratchDirectory: explicitScratch });
    assert.equal(direct.valid, true);
    assert.ok((await stat(explicitScratch)).mtimeMs > sentinelDate.getTime());
    assert.deepEqual(await readdir(explicitScratch), []);

    await utimes(explicitScratch, sentinelDate, sentinelDate);
    const viaCli = await runMainCapturingJson([
      "node",
      "runner.mjs",
      "validate",
      "--output",
      relative,
      "--scratch",
      explicitScratch,
    ]);
    assert.equal(viaCli.valid, true);
    assert.ok((await stat(explicitScratch)).mtimeMs > sentinelDate.getTime());
    assert.deepEqual(await readdir(explicitScratch), []);
  } finally {
    await restoreWritable(explicitScratch);
    await cleanup(fixture);
  }
});

async function writeHangingValidateWrapper(directory, name, environmentRecord, pidFile) {
  const wrapperPath = path.join(directory, name);
  const pidTmpFile = `${pidFile}.tmp`;
  const envReply = JSON.stringify({ ok: true, result: environmentRecord });
  const script = [
    "#!/bin/sh",
    "IFS= read -r _ || exit 1",
    `printf '%s\\n' '${envReply}'`,
    "IFS= read -r _ || exit 1",
    "sleep 600 &",
    `printf '%s\\n' "$!" > "${pidTmpFile}"`,
    `mv "${pidTmpFile}" "${pidFile}"`,
    "wait",
    "",
  ].join("\n");
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function assertValidateSigintViaMain(relative, scratchBase, environmentRecord, directory) {
  const pidFile = path.join(directory, "main-validate.pid");
  const wrapper = await writeHangingValidateWrapper(directory, "main-validate.sh", environmentRecord, pidFile);
  const preExistingRaw = process.rawListeners("SIGINT");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const reRaised = [];
  const reRaiseSignal = (signal) => {
    const remainingValidateDirs = readdirSync(scratchBase)
      .filter((entry) => entry.startsWith("fixture-019-validate-"));
    reRaised.push({ signal, remainingValidateDirs });
  };
  let descendantPid = null;
  try {
    await withPythonOverride(wrapper, async () => {
      const mainPromise = main(
        ["node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchBase],
        process.env,
        process,
        { reRaiseSignal },
      );
      descendantPid = await readPidFromFileWithinDeadline(pidFile);
      const activeValidateDirs = (await readdir(scratchBase))
        .filter((entry) => entry.startsWith("fixture-019-validate-"));
      assert.equal(activeValidateDirs.length, 1);
      emitSignalWithoutHarnessListeners("SIGINT", preExistingRaw);
      await assert.rejects(() => mainPromise, assertCancelledBySignal("SIGINT"));
    });
    assert.deepEqual(reRaised, [{ signal: "SIGINT", remainingValidateDirs: [] }]);
    assert.deepEqual(await readdir(scratchBase), []);
    await waitForProcessExit(descendantPid);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killPidIfAlive(descendantPid);
  }
}

async function assertValidateSigintDirectLibrary(relative, scratchBase, environmentRecord, directory) {
  const pidFile = path.join(directory, "direct-validate.pid");
  const wrapper = await writeHangingValidateWrapper(directory, "direct-validate.sh", environmentRecord, pidFile);
  const preExistingRaw = process.rawListeners("SIGINT");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  let descendantPid = null;
  try {
    await withPythonOverride(wrapper, async () => {
      const directPromise = validateFixture019(relative, { scratchDirectory: scratchBase });
      descendantPid = await readPidFromFileWithinDeadline(pidFile);
      const activeValidateDirs = (await readdir(scratchBase))
        .filter((entry) => entry.startsWith("fixture-019-validate-"));
      assert.equal(activeValidateDirs.length, 1);
      emitSignalWithoutHarnessListeners("SIGINT", preExistingRaw);
      await assert.rejects(() => directPromise, assertCancelledBySignal("SIGINT"));
    });
    assert.deepEqual(await readdir(scratchBase), []);
    await waitForProcessExit(descendantPid);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killPidIfAlive(descendantPid);
  }
}

test("main validate cleans up scratch directory before re-raising SIGINT and direct validateFixture019 does not re-raise", {
  skip: process.platform === "win32" ? "POSIX shell wrapper and SIGINT process-group test" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-main-sigint-validate-");
  const relative = path.relative(root, fixture.output);
  const scratchBase = path.join(fixture.parent, "scratch-base");
  try {
    const executed = await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: false,
    });
    await analyzeFixture019(relative);
    await mkdir(scratchBase);
    await assertValidateSigintViaMain(relative, scratchBase, executed.run.environment, fixture.parent);
    await assertValidateSigintDirectLibrary(relative, scratchBase, executed.run.environment, fixture.parent);
  } finally {
    await cleanup(fixture);
  }
});

async function writeErrorReplyIgnoringEofWrapper(directory, name, pidFile, eofFile) {
  const wrapperPath = path.join(directory, name);
  const pidTmpFile = `${pidFile}.tmp`;
  const eofTmpFile = `${eofFile}.tmp`;
  const script = [
    "#!/bin/sh",
    "IFS= read -r _ || exit 1",
    "sleep 600 </dev/null >/dev/null 2>&1 &",
    `printf '%s\\n' "$!" > "${pidTmpFile}"`,
    `mv "${pidTmpFile}" "${pidFile}"`,
    "printf '%s\\n' '{\"ok\":false,\"error\":\"x\"}'",
    "while IFS= read -r _; do :; done",
    `printf '%s\\n' "$$" > "${eofTmpFile}"`,
    `mv "${eofTmpFile}" "${eofFile}"`,
    "wait",
    "",
  ].join("\n");
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function assertCloseAfterErrorReplyHandlesSigint(directory) {
  const pidFile = path.join(directory, "error-close-descendant.pid");
  const eofFile = path.join(directory, "error-close-eof.pid");
  const wrapper = await writeErrorReplyIgnoringEofWrapper(directory, "error-close.sh", pidFile, eofFile);
  const preExistingRaw = process.rawListeners("SIGINT");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const recorded = [];
  const worker = new runnerModule.PythonWorker({
    command: wrapper,
    args: [],
    closeTimeoutMs: 2_000,
    onSignal: (signal) => {
      recorded.push(signal);
    },
  });
  let descendantPid = null;
  try {
    assert.equal(process.listenerCount("SIGINT"), sigintBefore + 1);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore + 1);
    await assert.rejects(
      () => worker.request({ action: "environment" }),
      /Fixture 019 worker failure: x/u,
    );
    const sigintAfterErrorReply = process.listenerCount("SIGINT");
    const sigtermAfterErrorReply = process.listenerCount("SIGTERM");
    descendantPid = await readPidFromFileWithinDeadline(pidFile);
    assert.doesNotThrow(() => process.kill(descendantPid, 0));
    const closePromise = worker.close();
    const eofPid = await readPidFromFileWithinDeadline(eofFile);
    assert.equal(eofPid, worker.child.pid);
    emitSignalWithoutHarnessListeners("SIGINT", preExistingRaw);
    await assert.rejects(() => closePromise, assertCancelledBySignal("SIGINT"));
    await waitForProcessExit(descendantPid);
    assert.equal(processHasExited(descendantPid), true);
    assertProcessGone(worker.child.pid);
    assert.equal(sigintAfterErrorReply, sigintBefore + 1);
    assert.equal(sigtermAfterErrorReply, sigtermBefore + 1);
    assert.deepEqual(recorded, ["SIGINT"]);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killGroupIfAlive(worker.child.pid);
    killPidIfAlive(worker.child.pid);
    killPidIfAlive(descendantPid);
  }
}

async function assertMainCloseAfterErrorReplyReRaisesSigint(directory) {
  const pidFile = path.join(directory, "main-error-close-descendant.pid");
  const eofFile = path.join(directory, "main-error-close-eof.pid");
  const wrapper = await writeErrorReplyIgnoringEofWrapper(directory, "main-error-close.sh", pidFile, eofFile);
  const preExistingRaw = process.rawListeners("SIGINT");
  const sigintBefore = process.listenerCount("SIGINT");
  const sigtermBefore = process.listenerCount("SIGTERM");
  const reRaised = [];
  let wrapperPid = null;
  let descendantPid = null;
  try {
    await withPythonOverride(wrapper, async () => {
      const mainPromise = main(
        ["node", "runner.mjs", "prepare", "--profile", "smoke"],
        process.env,
        process,
        { reRaiseSignal: (signal) => { reRaised.push(signal); } },
      );
      descendantPid = await readPidFromFileWithinDeadline(pidFile);
      wrapperPid = await readPidFromFileWithinDeadline(eofFile);
      assert.doesNotThrow(() => process.kill(descendantPid, 0));
      emitSignalWithoutHarnessListeners("SIGINT", preExistingRaw);
      await assert.rejects(() => mainPromise, (error) => (
        error instanceof AggregateError
        && error.errors.length === 2
        && /Fixture 019 worker failure: x/u.test(error.cause?.message ?? "")
        && assertCancelledBySignal("SIGINT")(error.errors[1])
      ));
    });
    await waitForProcessExit(descendantPid);
    assert.equal(processHasExited(descendantPid), true);
    assertProcessGone(wrapperPid);
    assert.deepEqual(reRaised, ["SIGINT"]);
    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  } finally {
    killGroupIfAlive(wrapperPid);
    killPidIfAlive(wrapperPid);
    killPidIfAlive(descendantPid);
  }
}

test("PythonWorker keeps signal handlers after ok:false reply so SIGINT during close kills worker group", {
  skip: process.platform === "win32" ? "POSIX process-group signal test uses sh wrapper" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-worker-error-close-sigint-");
  try {
    await assertCloseAfterErrorReplyHandlesSigint(fixture.parent);
    await assertMainCloseAfterErrorReplyReRaisesSigint(fixture.parent);
  } finally {
    await cleanup(fixture);
  }
});

function createInjectedExecutionRuntime() {
  return Object.assign(new EventEmitter(), {
    version: process.version,
    platform: process.platform,
    arch: process.arch,
  });
}

async function runMainSilently(argv, environment, runtime, hooks) {
  const lines = [];
  const previousLog = console.log;
  console.log = (...values) => { lines.push(values.join(" ")); };
  try {
    await main(argv, environment, runtime, hooks);
  } finally {
    console.log = previousLog;
  }
  return JSON.parse(lines.join("\n"));
}

function makePostWorkerSignalReadHook({
  executionRuntime,
  scratchBase,
  processSigintBefore,
  processSigtermBefore,
  firstSignal,
  secondSignal,
  windowState,
}) {
  return async (target, ...rest) => {
    if (!windowState.called) {
      windowState.called = true;
      assert.equal(process.listenerCount("SIGINT"), processSigintBefore);
      assert.equal(process.listenerCount("SIGTERM"), processSigtermBefore);
      const entries = await readdir(scratchBase);
      windowState.activeCount = entries.filter((name) => name.startsWith("fixture-019-validate-")).length;
      windowState.firstHandled = executionRuntime.emit(firstSignal);
      windowState.secondHandled = executionRuntime.emit(secondSignal);
    }
    return readFile(target, ...rest);
  };
}

async function assertPostWorkerSignalCleansScratchAndReRaises(
  relative,
  scratchBase,
  firstSignal,
  secondSignal,
) {
  const executionRuntime = createInjectedExecutionRuntime();
  const processSigintBefore = process.listenerCount("SIGINT");
  const processSigtermBefore = process.listenerCount("SIGTERM");
  const reRaised = [];
  const windowState = { called: false, firstHandled: false, secondHandled: false, activeCount: 0 };
  const reRaiseSignal = (signal) => {
    const remainingValidateDirs = readdirSync(scratchBase)
      .filter((entry) => entry.startsWith("fixture-019-validate-"));
    reRaised.push({
      signal,
      remainingValidateDirs,
      sigintListeners: executionRuntime.listenerCount("SIGINT"),
      sigtermListeners: executionRuntime.listenerCount("SIGTERM"),
    });
  };
  const readStoredFile = makePostWorkerSignalReadHook({
    executionRuntime,
    scratchBase,
    processSigintBefore,
    processSigtermBefore,
    firstSignal,
    secondSignal,
    windowState,
  });
  const output = await runMainSilently(
    ["node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchBase],
    process.env,
    executionRuntime,
    { reRaiseSignal, readStoredFile },
  );
  assert.equal(output.valid, true);
  assert.deepEqual(windowState, { called: true, firstHandled: true, secondHandled: true, activeCount: 1 });
  assert.deepEqual(await readdir(scratchBase), []);
  assert.deepEqual(reRaised, [{
    signal: firstSignal,
    remainingValidateDirs: [],
    sigintListeners: 0,
    sigtermListeners: 0,
  }]);
  assert.equal(executionRuntime.listenerCount("SIGINT"), 0);
  assert.equal(executionRuntime.listenerCount("SIGTERM"), 0);
}

test("main validate covers post-worker read and cleanup window for SIGINT and SIGTERM before re-raising", async () => {
  const fixture = await temporaryOutput("f019-main-post-worker-signal-");
  const relative = path.relative(root, fixture.output);
  const scratchBase = path.join(fixture.parent, "scratch-base");
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    await mkdir(scratchBase);
    await assertPostWorkerSignalCleansScratchAndReRaises(relative, scratchBase, "SIGINT", "SIGTERM");
    await assertPostWorkerSignalCleansScratchAndReRaises(relative, scratchBase, "SIGTERM", "SIGINT");
    await assertPostWorkerSignalCleansScratchAndReRaises(relative, scratchBase, "SIGINT", "SIGINT");
    const cleanRuntime = createInjectedExecutionRuntime();
    const cleanReRaised = [];
    const cleanOutput = await runMainSilently(
      ["node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchBase],
      process.env,
      cleanRuntime,
      { reRaiseSignal: (signal) => { cleanReRaised.push(signal); } },
    );
    assert.equal(cleanOutput.valid, true);
    assert.deepEqual(cleanReRaised, []);
    assert.equal(cleanRuntime.listenerCount("SIGINT"), 0);
    assert.equal(cleanRuntime.listenerCount("SIGTERM"), 0);
  } finally {
    await cleanup(fixture);
  }
});

async function writeMarkerPythonWrapper(directory, name, markerFile, realPython) {
  const wrapperPath = path.join(directory, name);
  const script = [
    "#!/bin/sh",
    `printf 'spawned\\n' >> "${markerFile}"`,
    `exec "${realPython}" "$@"`,
    "",
  ].join("\n");
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

function createRuntimeReRaiseRecorder(executionRuntime, scratchBase = null) {
  const reRaised = [];
  const reRaiseSignal = (signal) => {
    const remainingValidateDirs = scratchBase === null
      ? []
      : readdirSync(scratchBase).filter((entry) => entry.startsWith("fixture-019-validate-"));
    reRaised.push({
      signal,
      remainingValidateDirs,
      sigintListeners: executionRuntime.listenerCount("SIGINT"),
      sigtermListeners: executionRuntime.listenerCount("SIGTERM"),
    });
  };
  return { reRaised, reRaiseSignal };
}

async function assertPreWorkerCliSignalSkipsSpawn({
  argv,
  wrapper,
  markerFile,
  absentFiles,
  firstSignal = "SIGINT",
  secondSignal = "SIGTERM",
  scratchBase = null,
}) {
  const executionRuntime = createInjectedExecutionRuntime();
  const { reRaised, reRaiseSignal } = createRuntimeReRaiseRecorder(executionRuntime, scratchBase);
  const logged = [];
  const previousLog = console.log;
  console.log = (...values) => { logged.push(values.join(" ")); };
  try {
    await withPythonOverride(wrapper, async () => {
      const mainPromise = main(argv, process.env, executionRuntime, { reRaiseSignal });
      assert.equal(executionRuntime.listenerCount("SIGINT"), 1);
      assert.equal(executionRuntime.listenerCount("SIGTERM"), 1);
      assert.equal(executionRuntime.emit(firstSignal), true);
      assert.equal(executionRuntime.emit(secondSignal), true);
      await assert.rejects(() => mainPromise, assertCancelledBySignal(firstSignal));
    });
  } finally {
    console.log = previousLog;
  }
  assert.deepEqual(logged, []);
  await assert.rejects(() => stat(markerFile), { code: "ENOENT" });
  for (const absentFile of absentFiles) {
    await assert.rejects(() => stat(absentFile), { code: "ENOENT" });
  }
  assert.deepEqual(reRaised, [{
    signal: firstSignal,
    remainingValidateDirs: [],
    sigintListeners: 0,
    sigtermListeners: 0,
  }]);
}

async function assertInjectedRuntimeSignalCancelsOpenWorker(
  relative,
  scratchBase,
  environmentRecord,
  directory,
) {
  const pidFile = path.join(directory, "injected-runtime-validate.pid");
  const wrapper = await writeHangingValidateWrapper(
    directory,
    "injected-runtime-validate.sh",
    environmentRecord,
    pidFile,
  );
  const executionRuntime = createInjectedExecutionRuntime();
  const { reRaised, reRaiseSignal } = createRuntimeReRaiseRecorder(executionRuntime, scratchBase);
  let descendantPid = null;
  try {
    await withPythonOverride(wrapper, async () => {
      const mainPromise = main(
        ["node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchBase],
        process.env,
        executionRuntime,
        { reRaiseSignal },
      );
      descendantPid = await readPidFromFileWithinDeadline(pidFile);
      assert.equal(executionRuntime.emit("SIGINT"), true);
      assert.equal(executionRuntime.emit("SIGTERM"), true);
      const bounded = Promise.race([
        mainPromise,
        delay(1_500).then(() => {
          throw new Error("timed out waiting for CLI runtime signal to cancel open worker");
        }),
      ]);
      await assert.rejects(() => bounded, assertCancelledBySignal("SIGINT"));
    });
    await waitForProcessExit(descendantPid);
    assert.deepEqual(await readdir(scratchBase), []);
    assert.deepEqual(reRaised, [{
      signal: "SIGINT",
      remainingValidateDirs: [],
      sigintListeners: 0,
      sigtermListeners: 0,
    }]);
  } finally {
    killPidIfAlive(descendantPid);
  }
}

test("main pending CLI signal stops worker startup without spawning and cancels open worker via injected runtime", {
  skip: process.platform === "win32" ? "POSIX shell wrapper marker and process-group test" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-main-pending-cli-signal-");
  const relative = path.relative(root, fixture.output);
  const cancelledSmokeOutput = path.join(fixture.parent, "cancelled-smoke");
  const scratchBase = path.join(fixture.parent, "scratch-base");
  const markerFile = path.join(fixture.parent, "worker-spawned.marker");
  const markerWrapper = await writeMarkerPythonWrapper(
    fixture.parent, "marker-python.sh", markerFile, verifiedFixture019Python(),
  );
  try {
    const executed = await executeFixture019({
      protocol: "fm-t01", profile: "smoke", output: relative, resume: false,
    });
    await assertPreWorkerCliSignalSkipsSpawn({
      argv: ["node", "runner.mjs", "analyze", "--output", relative],
      wrapper: markerWrapper,
      markerFile,
      absentFiles: [path.join(fixture.output, "analysis", "summary.json")],
    });
    await assertPreWorkerCliSignalSkipsSpawn({
      argv: ["node", "runner.mjs", "smoke", "--protocol", "fm-t01", "--profile", "smoke", "--output", path.relative(root, cancelledSmokeOutput)],
      wrapper: markerWrapper,
      markerFile,
      absentFiles: [
        path.join(cancelledSmokeOutput, "run.json"),
        path.join(cancelledSmokeOutput, "checkpoint.json"),
        `${cancelledSmokeOutput}.fixture-019.lock`,
      ],
    });
    await analyzeFixture019(relative);
    await mkdir(scratchBase);
    await assertPreWorkerCliSignalSkipsSpawn({
      argv: ["node", "runner.mjs", "validate", "--output", relative, "--scratch", scratchBase],
      wrapper: markerWrapper, markerFile, absentFiles: [], firstSignal: "SIGTERM", secondSignal: "SIGINT", scratchBase,
    });
    assert.deepEqual(await readdir(scratchBase), []);
    await assertInjectedRuntimeSignalCancelsOpenWorker(
      relative, scratchBase, executed.run.environment, fixture.parent,
    );
  } finally {
    await cleanup(fixture);
  }
});

function createStderrRecorder() {
  const chunks = [];
  return {
    chunks,
    sink: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  };
}

async function readMatchingRuntimeRecord() {
  const lock = JSON.parse(await readFile(path.join(fixtureRoot, "python-environment.lock.json"), "utf8"));
  return {
    python_implementation: lock.python_implementation,
    python_version: lock.python_version,
    numpy_version: lock.packages.numpy,
    bit_generator: lock.bit_generator,
    byteorder: "little",
  };
}

async function writeStderrWarningWorkerWrapper(
  directory,
  name,
  { reply, stderrExpr, exitCode = 0, warnOnClose = false },
) {
  const scriptJs = path.join(directory, `${name}.mjs`);
  const wrapperSh = path.join(directory, `${name}.sh`);
  const emitWarning = `const warning = ${stderrExpr}; if (warning.length > 0) process.stderr.write(warning);`;
  const source = [
    "import { createInterface } from 'node:readline';",
    "const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "let answered = false;",
    "for await (const _line of lines) {",
    "  if (!answered) {",
    "    answered = true;",
    `    process.stdout.write(${JSON.stringify(`${JSON.stringify(reply)}\n`)});`,
    ...(warnOnClose ? [] : [`    ${emitWarning}`]),
    "  }",
    "}",
    ...(warnOnClose ? [emitWarning] : []),
    `process.exit(${exitCode});`,
    "",
  ].join("\n");
  await writeFile(scriptJs, source, "utf8");
  await writeFile(wrapperSh, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}"\n`, "utf8");
  await chmod(wrapperSh, 0o755);
  return wrapperSh;
}

async function assertWorkerWarningForwardingBoundsAndFailures(directory, matchingRuntime, warningLine) {
  const silentWrapper = await writeStderrWarningWorkerWrapper(directory, "warn-silent", {
    reply: { ok: true, result: matchingRuntime },
    stderrExpr: "''",
  });
  const silentRecorder = createStderrRecorder();
  await withPythonOverride(silentWrapper, async () => {
    const prepared = await prepareFixture019("smoke", { stderrSink: silentRecorder.sink });
    assert.equal(prepared.prepared, true);
  });
  assert.deepEqual(silentRecorder.chunks, []);

  const oversizeWrapper = await writeStderrWarningWorkerWrapper(directory, "warn-oversize", {
    reply: { ok: true, result: matchingRuntime },
    stderrExpr: "'w'.repeat(70 * 1024) + '\\ntail-retained-backup-warning\\n'",
    warnOnClose: true,
  });
  const oversizeRecorder = createStderrRecorder();
  await withPythonOverride(oversizeWrapper, async () => {
    const prepared = await prepareFixture019("smoke", { stderrSink: oversizeRecorder.sink });
    assert.equal(prepared.prepared, true);
  });
  assert.equal(oversizeRecorder.chunks.length, 1);
  assert.ok(Buffer.byteLength(oversizeRecorder.chunks[0], "utf8") <= 64 * 1024);
  assert.match(oversizeRecorder.chunks[0], /^Fixture 019 worker/u);
  assert.match(oversizeRecorder.chunks[0], /truncated/iu);
  assert.match(oversizeRecorder.chunks[0], /tail-retained-backup-warning/u);

  const actionFailWrapper = await writeStderrWarningWorkerWrapper(directory, "warn-action-fail", {
    reply: { ok: false, error: "synthetic-action-error" },
    stderrExpr: JSON.stringify(`${warningLine}\n`),
  });
  const actionFailRecorder = createStderrRecorder();
  await withPythonOverride(actionFailWrapper, () => assert.rejects(
    () => prepareFixture019("smoke", { stderrSink: actionFailRecorder.sink }),
    /Fixture 019 worker failure: synthetic-action-error/u,
  ));
  assert.deepEqual(actionFailRecorder.chunks, []);

  const closeFailWrapper = await writeStderrWarningWorkerWrapper(directory, "warn-close-fail", {
    reply: { ok: true, result: matchingRuntime },
    stderrExpr: JSON.stringify(`${warningLine}\n`),
    exitCode: 2,
  });
  const closeFailRecorder = createStderrRecorder();
  await withPythonOverride(closeFailWrapper, () => assert.rejects(
    () => prepareFixture019("smoke", { stderrSink: closeFailRecorder.sink }),
    /Fixture 019 worker exited 2:.*failed to remove unused backup/u,
  ));
  assert.deepEqual(closeFailRecorder.chunks, []);
}

test("successful worker close forwards bounded prefixed stderr warnings once and failure paths do not forward", {
  skip: process.platform === "win32" ? "POSIX shell wrapper stub" : false,
}, async () => {
  const fixture = await temporaryOutput("f019-worker-stderr-warn-");
  const matchingRuntime = await readMatchingRuntimeRecord();
  const warningLine = "failed to remove unused backup /tmp/a.bak (EACCES); backup retained at /tmp/a.bak";
  try {
    const warnWrapper = await writeStderrWarningWorkerWrapper(fixture.parent, "warn-ok", {
      reply: { ok: true, result: matchingRuntime },
      stderrExpr: JSON.stringify(`${warningLine}\n`),
    });
    const directRecorder = createStderrRecorder();
    const prepared = await withPythonOverride(
      warnWrapper,
      () => prepareFixture019("smoke", { stderrSink: directRecorder.sink }),
    );
    assert.equal(prepared.prepared, true);
    assert.deepEqual(prepared.environment, matchingRuntime);
    assert.equal(directRecorder.chunks.length, 1);
    assert.match(directRecorder.chunks[0], /^Fixture 019 worker/u);
    assert.equal(directRecorder.chunks[0].split(warningLine).length - 1, 1);

    const cliRecorder = createStderrRecorder();
    const cliPrepared = await withPythonOverride(
      warnWrapper,
      () => runMainSilently(
        ["node", "runner.mjs", "prepare", "--profile", "smoke"],
        process.env,
        process,
        { stderrSink: cliRecorder.sink },
      ),
    );
    assert.equal(cliPrepared.prepared, true);
    assert.equal(cliRecorder.chunks.length, 1);
    assert.match(cliRecorder.chunks[0], /^Fixture 019 worker/u);
    assert.equal(cliRecorder.chunks[0].split(warningLine).length - 1, 1);

    await assertWorkerWarningForwardingBoundsAndFailures(fixture.parent, matchingRuntime, warningLine);
  } finally {
    await cleanup(fixture);
  }
});

async function snapshotAnalysisIdentities(analysisDir) {
  const files = [
    path.join(analysisDir, "summary.json"),
    path.join(analysisDir, "resamples", "primary-sign-vectors.i8"),
    path.join(analysisDir, "resamples", "primary-bootstrap-indices.u32le"),
  ];
  return Promise.all(files.map((file) => fileIdentity(file)));
}

function isOutputLockHeldError(error) {
  return error?.code === "EEXIST" && /\.fixture-019\.lock/u.test(error.message ?? "");
}

test("computeFixture019Analysis preserves locked resamples and releases the output lock", async () => {
  const fixture = await temporaryOutput("f019-compute-lock-");
  const relative = path.relative(root, fixture.output);
  const lockPath = `${fixture.output}.fixture-019.lock`;
  const analysisDir = path.join(fixture.output, "analysis");
  const resamples = path.join(analysisDir, "resamples");
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });
    const expected = await analyzeFixture019(relative);
    const before = await snapshotAnalysisIdentities(analysisDir);
    const names = (await readdir(resamples)).sort();
    const heldLock = await acquireLock(fixture.output, "fixture-019");
    try {
      await assert.rejects(() => computeFixture019Analysis(relative), isOutputLockHeldError);
      assert.deepEqual(await snapshotAnalysisIdentities(analysisDir), before);
      assert.deepEqual((await readdir(resamples)).sort(), names);
    } finally {
      await heldLock.release();
    }

    assert.deepEqual(await computeFixture019Analysis(relative), expected);
    await assert.rejects(() => stat(lockPath), { code: "ENOENT" });
    await assert.rejects(
      () => computeFixture019Analysis(relative, { protocol: "fm-t01" }),
      /disagrees with --protocol fm-t01/u,
    );
    await assert.rejects(() => stat(lockPath), { code: "ENOENT" });
  } finally {
    await cleanup(fixture);
  }
});

test("analyzeFixture019 acquires the output lock, fails fast when locked leaving analysis unchanged, and releases afterwards", async () => {
  const fixture = await temporaryOutput("f019-analyze-lock-");
  const relative = path.relative(root, fixture.output);
  const lockPath = `${fixture.output}.fixture-019.lock`;
  const analysisDir = path.join(fixture.output, "analysis");
  let heldLock = null;
  try {
    await executeFixture019({ profile: "smoke", output: relative, resume: false });

    heldLock = await acquireLock(fixture.output, "fixture-019");
    const firstStarted = performance.now();
    await assert.rejects(() => analyzeFixture019(relative), isOutputLockHeldError);
    assert.ok(performance.now() - firstStarted < 5_000);
    await assert.rejects(() => stat(analysisDir), { code: "ENOENT" });

    await heldLock.release();
    heldLock = null;

    const summary = await analyzeFixture019(relative);
    assert.equal(summary.decision, "diagnostic-pass");
    await assert.rejects(() => stat(lockPath), { code: "ENOENT" });

    const beforeIdentities = await snapshotAnalysisIdentities(analysisDir);
    heldLock = await acquireLock(fixture.output, "fixture-019");
    const secondStarted = performance.now();
    await assert.rejects(() => analyzeFixture019(relative), isOutputLockHeldError);
    assert.ok(performance.now() - secondStarted < 5_000);
    assert.deepEqual(await snapshotAnalysisIdentities(analysisDir), beforeIdentities);
    assert.deepEqual((await readdir(path.join(analysisDir, "resamples"))).sort(), [
      "primary-bootstrap-indices.u32le",
      "primary-sign-vectors.i8",
    ]);
    assert.equal((await validateFixture019(relative)).valid, true);

    await heldLock.release();
    heldLock = null;

    await assert.rejects(
      () => analyzeFixture019(relative, { protocol: "fm-t01" }),
      /disagrees with --protocol fm-t01/u,
    );
    await assert.rejects(() => stat(lockPath), { code: "ENOENT" });
  } finally {
    if (heldLock !== null) await heldLock.release();
    await cleanup(fixture);
  }
});
