import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  constants,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { canonicalize, sha256Hex } from "../lib/checkpoint-ledger.mjs";
import {
  Fixture026RsdT02RunLockContentionError,
  acquireFixture026RsdT02RunLock,
} from "./rsd-t02-run-lock.mjs";
import { executeFixture026RsdT02 } from "./rsd-t02-runner.mjs";
import {
  ACTIVE_ARM_IDS,
  ARM_ABSTENTION_FILE,
  ARM_ABSTENTION_PENDING_FILE,
  ARM_COMMITMENT_FILE,
  CHECKPOINT_FILE,
  RAW_FILE,
  RUN_FILE,
  SUMMARY_FILE,
  cleanup,
  rehashArmCommitment,
  temporaryOutput,
} from "./rsd-t02-runner.test-support.mjs";

function assertBoundaryAbstention(failed) {
  assert.equal(failed.complete, false);
  assert.equal(failed.boundary_status, "abstained");
  assert.equal(failed.replayed_boundary_abstention, false);
  assert.equal(failed.packet_ordinal, 0);
  assert.equal(failed.system_slot, 0);
  assert.match(failed.seed, /^(0|[1-9][0-9]{0,19})$/u);
  assert.match(failed.system_packet_sha256, /^[0-9a-f]{64}$/u);
  assert.ok(failed.system_packet_utf8_bytes > 0);
  assert.match(failed.boundary_receipt_sha256, /^[0-9a-f]{64}$/u);
  assert.match(failed.boundary_receipts_sha256, /^[0-9a-f]{64}$/u);
  assert.equal(failed.boundary_invocations, 1);
  assert.equal(failed.evaluator_ledger_opened, false);
  assert.equal(failed.raw_ledger_opened, false);
  assert.equal(failed.claim_eligible, false);
  assert.equal(failed.comparison_inference_permitted, false);
  assert.equal(failed.result_label, "NO_RESULT");
  assert.equal(failed.no_result, true);
  assert.deepEqual(
    failed.active_arm_outcomes.map((outcome) => outcome.arm_id),
    ACTIVE_ARM_IDS,
  );
  assert.ok(failed.active_arm_outcomes.every((outcome) => (
    outcome.action === "abstain"
    && outcome.reason_codes.length === 1
    && outcome.retry_invocations === 0
    && outcome.fallback_invocations === 0
    && outcome.claim_eligible === false
    && outcome.comparison_inference_permitted === false
    && outcome.result_label === "NO_RESULT"
    && outcome.no_result === true
  )));
}

function assertStoredAbstention(original, artifact, failed) {
  assert.equal(original, `${canonicalize(artifact)}\n`);
  const hashBody = { ...artifact };
  delete hashBody.abstention_sha256;
  assert.equal(artifact.abstention_sha256, sha256Hex(canonicalize(hashBody)));
  assert.equal(artifact.abstention_sha256, failed.boundary_abstention_sha256);
  assert.equal(sha256Hex(original), failed.boundary_abstention_file_sha256);
  assert.equal(artifact.boundary_receipt_sha256, failed.boundary_receipt_sha256);
  assert.equal(artifact.boundary_receipts_sha256, failed.boundary_receipts_sha256);
}

test("policy-boundary failure is durably abstained before evaluator open and replayed without retry", async () => {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-boundary-abstention-");
  const abstentionPath = path.join(fixture.output, ARM_ABSTENTION_FILE);
  const pendingPath = path.join(fixture.output, ARM_ABSTENTION_PENDING_FILE);
  const evaluatorArtifacts = [RAW_FILE, CHECKPOINT_FILE, RUN_FILE, ARM_COMMITMENT_FILE, SUMMARY_FILE];
  const assertEvaluatorStateAbsent = async () => {
    for (const name of evaluatorArtifacts) {
      await assert.rejects(
        () => readFile(path.join(fixture.output, name)),
        (error) => error.code === "ENOENT",
      );
    }
  };
  try {
    const failed = await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      policyTimeoutMs: 1,
    });
    assertBoundaryAbstention(failed);
    const original = await readFile(abstentionPath, "utf8");
    const artifact = JSON.parse(original);
    assertStoredAbstention(original, artifact, failed);
    await assertEvaluatorStateAbsent();
    await assert.rejects(
      () => readFile(pendingPath),
      (error) => error.code === "ENOENT",
    );

    const replayed = await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      resume: true,
      policyTimeoutMs: 15_000,
    });
    assert.equal(replayed.boundary_status, "abstained");
    assert.equal(replayed.replayed_boundary_abstention, true);
    assert.equal(replayed.boundary_abstention_sha256, failed.boundary_abstention_sha256);
    assert.equal(await readFile(abstentionPath, "utf8"), original);
    await assertEvaluatorStateAbsent();

    const extraKey = { ...artifact, unexpected: true };
    const extraKeyBody = { ...extraKey };
    delete extraKeyBody.abstention_sha256;
    extraKey.abstention_sha256 = sha256Hex(canonicalize(extraKeyBody));
    await writeFile(abstentionPath, `${canonicalize(extraKey)}\n`, "utf8");
    await assert.rejects(
      () => executeFixture026RsdT02({
        profile: "smoke",
        output: fixture.output,
        resume: true,
      }),
      /boundary abstention violates its closed contract/u,
    );
    await writeFile(abstentionPath, original, "utf8");

    await writeFile(path.join(fixture.output, RAW_FILE), "", "utf8");
    await assert.rejects(
      () => executeFixture026RsdT02({
        profile: "smoke",
        output: fixture.output,
        resume: true,
      }),
      /cannot coexist with evaluator, raw-ledger, or arm-commitment state/u,
    );
    await rm(path.join(fixture.output, RAW_FILE));

    await writeFile(pendingPath, original, "utf8");
    await rm(abstentionPath);
    const recovered = await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      resume: true,
    });
    assert.equal(recovered.boundary_status, "abstained");
    assert.equal(recovered.replayed_boundary_abstention, true);
    assert.equal(await readFile(abstentionPath, "utf8"), original);
    await assert.rejects(
      () => readFile(pendingPath),
      (error) => error.code === "ENOENT",
    );
    await assertEvaluatorStateAbsent();
  } finally {
    await cleanup(fixture);
  }
});

async function pendingFixture(t) {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-pending-");
  t.after(() => cleanup(fixture));
  await mkdir(fixture.output, { mode: 0o700 });
  await fs.chmod(fixture.output, 0o700);
  return {
    options: { profile: "smoke", output: fixture.output, resume: true, policyTimeoutMs: 1 },
    pendingPath: path.join(fixture.output, ARM_ABSTENTION_PENDING_FILE),
  };
}

function assertManualRecovery(error, pendingPath) {
  assert.ok(error.message.includes(pendingPath), error.message);
  assert.match(error.message, /inspect .*remove .*by hand before retrying/iu);
  return true;
}

function assertIncompleteWriteAdvice(error, pendingPath) {
  assert.ok(error.message.includes(pendingPath), error.message);
  assert.match(error.message, /preserve .*another runner revision/iu);
  assert.match(error.message, /remove it only if it is an incomplete write/iu);
  assert.doesNotMatch(error.message, /remove it by hand before retrying/iu);
  return true;
}

function assertPreservation(error, pendingPath) {
  assert.ok(error.message.includes(pendingPath), error.message);
  assert.match(error.message, /preserve .*another runner revision/iu);
  assert.match(error.message, /resume .*revision that wrote it.*move .*out of the run directory for review/iu);
  // The absolute path may itself contain "remove"; only the advice text counts.
  assert.doesNotMatch(error.message.replaceAll(pendingPath, "<pending>"), /remove/iu);
  return true;
}

async function assertMockedPendingRejection(t, { options, pendingPath }, checkError, recovery = assertManualRecovery) {
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => executeFixture026RsdT02(options), (error) => {
      checkError(error);
      return recovery(error, pendingPath);
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

async function assertPendingRejection(t, fixture, openPending, checkError, { flags = "wx", recovery } = {}) {
  const openFile = fs.open;
  t.mock.method(fs, "open", async (...args) => {
    if (args[0] === fixture.pendingPath && args[1] === flags) return openPending(() => openFile(...args));
    return openFile(...args);
  });
  await assertMockedPendingRejection(t, fixture, checkError, recovery);
}

test("ENOSPC leaves only the partial pending file in place until manual removal", async (t) => {
  const fixture = await pendingFixture(t);
  const { options, pendingPath } = fixture;
  const failure = Object.assign(new Error("injected partial pending write"), { code: "ENOSPC" });
  let handle;
  await assertPendingRejection(t, fixture, async (open) => {
    handle = await open();
    const write = handle.writeFile.bind(handle);
    t.mock.method(handle, "writeFile", async () => {
      await write("{");
      throw failure;
    });
    return handle;
  }, (error) => assert.equal(error.cause, failure));
  assert.equal(handle.fd, -1);
  assert.deepEqual(await fs.readdir(options.output), [ARM_ABSTENTION_PENDING_FILE]);
  assert.equal(await readFile(pendingPath, "utf8"), "{");

  await assert.rejects(
    () => executeFixture026RsdT02(options),
    (error) => assertIncompleteWriteAdvice(error, pendingPath),
  );
  assert.equal(await readFile(pendingPath, "utf8"), "{");
  await rm(pendingPath);
  const retried = await executeFixture026RsdT02(options);
  assertBoundaryAbstention(retried);
  const published = await readFile(path.join(options.output, ARM_ABSTENTION_FILE), "utf8");
  assertStoredAbstention(published, JSON.parse(published), retried);
});

test("a conflicting earlier publication survives the exclusive open", async (t) => {
  const fixture = await pendingFixture(t);
  const earlier = '{"earlier":true}\n';
  await assertPendingRejection(t, fixture, async (open) => {
    // Let another writer win after preflight but before the exclusive open.
    await writeFile(fixture.pendingPath, earlier, { flag: "wx" });
    return open();
  }, (error) => {
    assert.match(error.message, /Refusing to replace non-identical/u);
    assert.equal(error.cause.code, "EEXIST");
  }, { recovery: assertPreservation });
  assert.equal(await readFile(fixture.pendingPath, "utf8"), earlier);
});

function failClose(t, handle, failure) {
  const close = handle.close.bind(handle);
  t.mock.method(handle, "close", async () => {
    await close();
    throw failure;
  });
}

test("close failure after pending write and sync names the retained file", async (t) => {
  const fixture = await pendingFixture(t);
  const failure = new Error("injected pending close failure");
  await assertPendingRejection(t, fixture, async (open) => {
    const handle = await open();
    failClose(t, handle, failure);
    return handle;
  }, (error) => assert.equal(error.cause, failure));
  assert.deepEqual(await fs.readdir(fixture.options.output), [ARM_ABSTENTION_PENDING_FILE]);
  const text = await readFile(fixture.pendingPath, "utf8");
  assert.equal(text, `${canonicalize(JSON.parse(text))}\n`);
});

for (const [description, bytes, diagnostic] of [
  ["truncated JSON", Buffer.from('{"schema":1,'), /not valid JSON/u],
  ["invalid UTF-8", Buffer.from([0xff]), /not valid UTF-8/u],
  ["non-canonical JSON", Buffer.from("{}"), /not canonical LF JSON/u],
]) {
  test(`pending ${description} permits removal only for an incomplete write`, async (t) => {
    const { options, pendingPath } = await pendingFixture(t);
    await writeFile(pendingPath, bytes, { flag: "wx" });
    await assert.rejects(() => executeFixture026RsdT02(options), (error) => {
      assert.match(error.cause.message, diagnostic);
      return assertIncompleteWriteAdvice(error, pendingPath);
    });
    assert.deepEqual(await readFile(pendingPath), bytes);
  });
}

test("schema-invalid pending abstention names the file and preserves the validator error", async (t) => {
  const { options, pendingPath } = await pendingFixture(t);
  await writeFile(pendingPath, "{}\n", { flag: "wx" });
  await assert.rejects(() => executeFixture026RsdT02(options), (error) => {
    assertPreservation(error, pendingPath);
    assert.match(error.cause.message, /boundary abstention violates its closed contract/u);
    return true;
  });
  assert.equal(await readFile(pendingPath, "utf8"), "{}\n");
  assert.deepEqual(await fs.readdir(options.output), [ARM_ABSTENTION_PENDING_FILE]);
});

async function identicalPendingFixture(t) {
  const fixture = await pendingFixture(t);
  const { options, pendingPath } = fixture;
  const published = path.join(options.output, ARM_ABSTENTION_FILE);
  assertBoundaryAbstention(await executeFixture026RsdT02(options));
  const original = await readFile(published);
  await fs.rename(published, pendingPath);
  const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  return { ...fixture, original, flags };
}

function revisedAbstention(original, changes) {
  const body = { ...JSON.parse(original), ...changes };
  delete body.abstention_sha256;
  return `${canonicalize({ ...body, abstention_sha256: sha256Hex(canonicalize(body)) })}\n`;
}

test("EIO reading a pre-existing pending abstention requires preservation", async (t) => {
  const fixture = await identicalPendingFixture(t);
  const failure = Object.assign(new Error("injected pending read failure"), { code: "EIO" });
  await assertPendingRejection(t, fixture, async (open) => {
    const handle = await open();
    t.mock.method(handle, "readFile", async () => { throw failure; });
    return handle;
  }, (error) => assert.equal(error.cause, failure), { flags: "r", recovery: assertPreservation });
  assert.deepEqual(await fs.readdir(fixture.options.output), [ARM_ABSTENTION_PENDING_FILE]);
  assert.deepEqual(await readFile(fixture.pendingPath), fixture.original);
});

test("EACCES reopening identical pending bytes requires preservation", async (t) => {
  const fixture = await identicalPendingFixture(t);
  const failure = Object.assign(new Error("injected pending reopen failure"), { code: "EACCES" });
  await assertPendingRejection(t, fixture, async () => { throw failure; }, (error) => {
    assert.equal(error.cause, failure);
    assert.match(error.message, /Failed to reopen/u);
  }, { flags: fixture.flags, recovery: assertPreservation });
  assert.deepEqual(await fs.readdir(fixture.options.output), [ARM_ABSTENTION_PENDING_FILE]);
  assert.deepEqual(await readFile(fixture.pendingPath), fixture.original);
});

test("a complete pending abstention from a different run must be preserved", async (t) => {
  const { options, pendingPath, original } = await identicalPendingFixture(t);
  const foreign = revisedAbstention(original, { run_id: sha256Hex("another runner revision") });
  await writeFile(pendingPath, foreign);
  await assert.rejects(() => executeFixture026RsdT02(options), (error) => {
    assert.match(error.cause.message, /boundary abstention violates its closed contract/u);
    return assertPreservation(error, pendingPath);
  });
  assert.equal(await readFile(pendingPath, "utf8"), foreign);
  assert.deepEqual(await fs.readdir(options.output), [ARM_ABSTENTION_PENDING_FILE]);
});

test("a pending abstention that differs from the durable artifact must be preserved", async (t) => {
  const { options, pendingPath, original } = await identicalPendingFixture(t);
  const published = path.join(options.output, ARM_ABSTENTION_FILE);
  const different = revisedAbstention(original, { boundary_receipt_sha256: sha256Hex("different receipt") });
  await writeFile(published, different, { flag: "wx" });
  await assert.rejects(() => executeFixture026RsdT02(options), (error) => {
    assert.match(error.message, /differs from the durable artifact/u);
    return assertPreservation(error, pendingPath);
  });
  assert.deepEqual(await readFile(pendingPath), original);
  assert.equal(await readFile(published, "utf8"), different);
});

function assertPublicationMismatch(error, published, pendingPath) {
  assert.ok(error.message.replaceAll(pendingPath, "").includes(published), error.message);
  assert.match(error.cause.message, /identity/u);
}

test("a pending swap between sync and link preserves both names for recovery", async (t) => {
  const fixture = await pendingFixture(t);
  const { options, pendingPath } = fixture;
  const published = path.join(options.output, ARM_ABSTENTION_FILE);
  const saved = `${pendingPath}.saved`;
  const replacement = '{"replacement":true}\n';
  await assertPendingRejection(t, fixture, async (open) => {
    const handle = await open();
    const close = handle.close.bind(handle);
    t.mock.method(handle, "close", async () => {
      await close();
      await fs.rename(pendingPath, saved);
      await writeFile(pendingPath, replacement, { flag: "wx" });
    });
    return handle;
  }, (error) => assertPublicationMismatch(error, published, pendingPath), { recovery: assertPreservation });
  assert.notEqual(await readFile(saved, "utf8"), replacement);
  assert.equal(await readFile(published, "utf8"), replacement);
  assert.equal(await readFile(pendingPath, "utf8"), replacement);
});

test("a replaced publication leaves the runner's own new pending file for manual removal", async (t) => {
  const fixture = await pendingFixture(t);
  const { options, pendingPath } = fixture;
  const published = path.join(options.output, ARM_ABSTENTION_FILE);
  const linkFile = fs.link;
  t.mock.method(fs, "link", async (from, to) => {
    await linkFile(from, to);
    if (from !== pendingPath) return;
    await fs.rename(to, `${to}.saved`);
    await writeFile(to, "{}\n", { flag: "wx" });
  });
  await assertMockedPendingRejection(t, fixture, (error) => {
    assertPublicationMismatch(error, published, pendingPath);
  });
  assert.deepEqual(await readFile(pendingPath), await readFile(`${published}.saved`));
});

for (const name of [ARM_ABSTENTION_FILE, ARM_ABSTENTION_PENDING_FILE]) {
  test(`pending reuse detects identical-byte replacement of ${name} after link`, async (t) => {
    const fixture = await identicalPendingFixture(t);
    const { options, pendingPath, original } = fixture;
    const published = path.join(options.output, ARM_ABSTENTION_FILE);
    const target = path.join(options.output, name);
    const linkFile = fs.link;
    t.mock.method(fs, "link", async (from, to) => {
      await linkFile(from, to);
      if (from !== pendingPath) return;
      await fs.rename(target, `${target}.saved`);
      await writeFile(target, original, { flag: "wx" });
    });
    await assertMockedPendingRejection(t, fixture, (error) => {
      assertPublicationMismatch(error, published, pendingPath);
    }, assertPreservation);
    assert.deepEqual(await readFile(published), original);
    assert.deepEqual(await readFile(pendingPath), original);
  });
}

test("pending reuse refuses a FIFO swapped in at reopen without blocking", {
  skip: process.platform === "win32", timeout: 60_000,
}, async (t) => {
  const fixture = await identicalPendingFixture(t);
  const { pendingPath } = fixture;
  const openFile = fs.open;
  let handle;
  t.mock.method(fs, "open", async (...args) => {
    if (args[0] !== pendingPath || typeof args[1] !== "number") return openFile(...args);
    await fs.rename(pendingPath, `${pendingPath}.saved`);
    execFileSync("mkfifo", [pendingPath], { timeout: 2_000, maxBuffer: 4096 });
    // A test timeout alone cannot release a worker stuck opening a reader-only FIFO.
    assert.ok(args[1] & constants.O_NONBLOCK, "blocking FIFO open");
    handle = await openFile(...args);
    return handle;
  });
  await assertMockedPendingRejection(t, fixture, (error) => {
    assert.match(error.cause.message, /not a regular file/u);
  }, assertPreservation);
  assert.equal(handle.fd, -1);
  assert.ok((await fs.lstat(pendingPath)).isFIFO());
  await assert.rejects(fs.lstat(path.join(fixture.options.output, ARM_ABSTENTION_FILE)), { code: "ENOENT" });
});

test("pending sync refuses a substituted file even with identical bytes", async (t) => {
  const fixture = await identicalPendingFixture(t);
  const { options, pendingPath, original, flags } = fixture;
  const substitute = path.join(path.dirname(options.output), "substitute.json");
  await writeFile(substitute, original, { flag: "wx" });
  await assertPendingRejection(t, fixture, () => fs.open(substitute, flags), (error) => {
    assert.match(error.cause.message, /Pending file changed before publication/u);
  }, { flags, recovery: assertPreservation });
  assert.deepEqual(await fs.readdir(options.output), [ARM_ABSTENTION_PENDING_FILE]);
  assert.deepEqual(await readFile(pendingPath), original);
});

test("identical pending bytes must sync before link", async (t) => {
  const fixture = await identicalPendingFixture(t);
  const { options, pendingPath, original, flags } = fixture;
  for (const step of ["sync", "close", "sync and close"]) {
    const failure = new Error(`injected pending reuse ${step} failure`);
    const closeFailure = new Error("injected secondary close failure");
    let handle;
    await assertPendingRejection(t, fixture, async (open) => {
      handle = await open();
      if (step.startsWith("sync")) t.mock.method(handle, "sync", async () => { throw failure; });
      if (step === "close") failClose(t, handle, failure);
      if (step === "sync and close") failClose(t, handle, closeFailure);
      return handle;
    }, (error) => {
      assert.equal(error.cause, failure);
      if (step === "sync and close") {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [failure, closeFailure]);
      }
    }, { flags, recovery: assertPreservation });
    if (handle) assert.equal(handle.fd, -1);
    assert.deepEqual(await fs.readdir(options.output), [ARM_ABSTENTION_PENDING_FILE]);
    assert.deepEqual(await readFile(pendingPath), original);
  }
});

test("pending reuse opens with write access so its sync works on Windows", async (t) => {
  const { options, pendingPath, original } = await identicalPendingFixture(t);
  const openFile = fs.open;
  const modes = [];
  t.mock.method(fs, "open", async (...args) => {
    if (args[0] === pendingPath && typeof args[1] === "number") {
      modes.push(args[1] & (constants.O_WRONLY | constants.O_RDWR));
    }
    return openFile(...args);
  });
  syncBuiltinESMExports();
  let resumed;
  try {
    resumed = await executeFixture026RsdT02(options);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(resumed.boundary_status, "abstained");
  assert.deepEqual(modes, [constants.O_RDWR]);
  assert.deepEqual(await readFile(path.join(options.output, ARM_ABSTENTION_FILE)), original);
});

test("pending sync and close failures retain both errors and the pending file", async (t) => {
  const fixture = await pendingFixture(t);
  const failure = new Error("injected pending sync failure");
  const closeFailure = new Error("injected pending close failure");
  await assertPendingRejection(t, fixture, async (open) => {
    const handle = await open();
    t.mock.method(handle, "sync", async () => { throw failure; });
    failClose(t, handle, closeFailure);
    return handle;
  }, (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, failure);
    assert.deepEqual(error.errors, [failure, closeFailure]);
  });
  assert.deepEqual(await fs.readdir(fixture.options.output), [ARM_ABSTENTION_PENDING_FILE]);
});

test("whole-system arm responses are committed before any evaluator-bearing raw record", async () => {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-arm-precommit-");
  try {
    const partial = await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      maxWorkUnits: 1,
    });
    assert.equal(partial.complete, false);
    const armPath = path.join(fixture.output, ARM_COMMITMENT_FILE);
    const armText = await readFile(armPath, "utf8");
    const commitment = JSON.parse(armText);
    assert.equal(commitment.packet_records.length, 5);
    assert.ok(commitment.packet_records.every((record) => (
      record.active_arm_responses.length === 9
      && record.inactive_arm_responses.length === 0
    )));
    assert.equal(
      commitment.packet_records.reduce(
        (total, record) => total + record.active_arm_responses.length,
        0,
      ),
      45,
    );
    assert.equal((await readFile(path.join(fixture.output, RAW_FILE), "utf8")).trimEnd().split("\n").length, 1);

    await rm(armPath);
    await assert.rejects(
      () => executeFixture026RsdT02({
        profile: "smoke",
        output: fixture.output,
        resume: true,
        maxWorkUnits: 1,
        policyTimeoutMs: 1,
      }),
      /refuses to create an arm commitment after evaluator-bearing run state exists/u,
    );
    await writeFile(armPath, armText);

    const forged = structuredClone(commitment);
    const forgedConfigSha = "f".repeat(64);
    forged.policy_config_sha256 = forgedConfigSha;
    for (const record of forged.packet_records) {
      for (const response of record.active_arm_responses) {
        response.policy_config_sha256 = forgedConfigSha;
        response.resource_ledger.policy_construction.policy_config_sha256 = forgedConfigSha;
      }
    }
    rehashArmCommitment(forged);
    await writeFile(armPath, `${JSON.stringify(forged, null, 2)}\n`);
    await assert.rejects(
      () => executeFixture026RsdT02({
        profile: "smoke", output: fixture.output, resume: true, maxWorkUnits: 1,
      }),
      /stored arm commitment differs from the frozen policies and packet grid/u,
    );
  } finally {
    await cleanup(fixture);
  }
});

test("every evaluator-bearing artifact blocks a missing arm commitment before policy execution", async () => {
  for (const stateFile of [RAW_FILE, CHECKPOINT_FILE, RUN_FILE, SUMMARY_FILE]) {
    const fixture = await temporaryOutput("fixture-026-rsd-t02-missing-arm-preflight-");
    try {
      const statePath = path.join(fixture.output, stateFile);
      await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
      await writeFile(statePath, "occupied\n", "utf8");
      await assert.rejects(
        () => executeFixture026RsdT02({
          profile: "smoke",
          output: fixture.output,
          resume: true,
          policyTimeoutMs: 1,
        }),
        /refuses to create an arm commitment after evaluator-bearing run state exists/u,
      );
      for (const absentFile of [ARM_COMMITMENT_FILE, ARM_ABSTENTION_FILE]) {
        await assert.rejects(
          () => readFile(path.join(fixture.output, absentFile)),
          (error) => error.code === "ENOENT",
        );
      }
    } finally {
      await cleanup(fixture);
    }
  }
});

test("output containment refuses symbolic-link and junction ancestors", async (context) => {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-linked-output-");
  const target = path.join(fixture.parent, "real-output-parent");
  const alias = path.join(fixture.parent, "linked-output-parent");
  try {
    await mkdir(target, { mode: 0o700 });
    try {
      await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (new Set(["EPERM", "EACCES", "ENOSYS", "UNKNOWN"]).has(error.code)) {
        context.skip(`link creation unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    await assert.rejects(
      () => executeFixture026RsdT02({
        profile: "smoke",
        output: path.join(alias, "run"),
      }),
      /symbolic link|junction|reparse point|redirected ancestor/iu,
    );
  } finally {
    await cleanup(fixture);
  }
});

test("a live exclusive writer rejects a concurrent resume before ledger mutation", async () => {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-live-writer-");
  try {
    await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      maxWorkUnits: 1,
    });
    const rawPath = path.join(fixture.output, RAW_FILE);
    const before = await readFile(rawPath, "utf8");
    const lease = await acquireFixture026RsdT02RunLock({
      outputDirectory: fixture.output,
      runnerId: "rsd-t02-test-live-writer",
    });
    try {
      await assert.rejects(
        () => executeFixture026RsdT02({
          profile: "smoke",
          output: fixture.output,
          resume: true,
          maxWorkUnits: 1,
        }),
        (error) => error instanceof Fixture026RsdT02RunLockContentionError
          && error.code === "FIXTURE_026_RSD_T02_RUN_LOCK_CONTENDED",
      );
      assert.equal(await readFile(rawPath, "utf8"), before);
    } finally {
      assert.equal(await lease.release(), true);
    }
    const resumed = await executeFixture026RsdT02({
      profile: "smoke",
      output: fixture.output,
      resume: true,
      maxWorkUnits: 1,
    });
    assert.equal(resumed.complete, false);
    assert.equal(resumed.ledger.records, 2);
  } finally {
    await cleanup(fixture);
  }
});

test("lease release refuses to remove a lock whose ownership changed", async () => {
  const fixture = await temporaryOutput("fixture-026-rsd-t02-foreign-lock-");
  try {
    const lease = await acquireFixture026RsdT02RunLock({
      outputDirectory: fixture.output,
      runnerId: "rsd-t02-test-original-owner",
    });
    const foreignOwnership = {
      ...lease.ownership,
      lock_id: "0".repeat(32),
      runner_id: "rsd-t02-test-foreign-owner",
    };
    await writeFile(lease.lockPath, `${JSON.stringify(foreignOwnership, null, 2)}\n`, "utf8");
    await assert.rejects(
      () => lease.release(),
      /ownership changed; refusing foreign-lock removal/iu,
    );
    assert.deepEqual(JSON.parse(await readFile(lease.lockPath, "utf8")), foreignOwnership);
    assert.equal(await lease.release(), false);
  } finally {
    await cleanup(fixture);
  }
});
