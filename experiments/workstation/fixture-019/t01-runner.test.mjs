import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { openCheckpointLedger } from "../lib/checkpoint-ledger.mjs";
import {
  analyzeFixture019,
  executeFixture019,
  prepareFixture019,
  validateFixture019,
} from "./runner.mjs";
import { fixture019T01ScientificPayload, fixture019T01WorkKey } from "./t01-contract.mjs";
import {
  cleanup,
  releaseEnvironment,
  temporaryOutput,
  writeRehashedCheckpoint,
} from "../lib/runner-test-helpers.mjs";
import { fileIdentity } from "./test-helpers.mjs";

const root = process.cwd();

test("FM-T01 smoke run completes 8 replicates, reproduces analysis+validation, and refuses protocol mismatch", async () => {
  const fixture = await temporaryOutput("f019-t01-runner-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    const prepared = await prepareFixture019("smoke", { protocol: "fm-t01" });
    assert.equal(prepared.protocol, "FM-T01-tail");
    assert.equal(prepared.work_units, 8);
    assert.equal(prepared.claim_eligible, false);

    const environment = releaseEnvironment();
    const executed = await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: false,
      executionEnvironment: environment,
    });
    assert.equal(executed.run.protocol, "FM-T01-tail");
    assert.deepEqual(executed.run.claim_scope, ["C-1480"]);
    assert.equal(executed.run.expected_work_units, 8);
    assert.equal(executed.run.ledger.completed_work_units, 8);
    assert.match(executed.run.source_hashes["t01_generator.py"], /^[0-9a-f]{64}$/);
    assert.match(executed.run.source_hashes["t01_estimators.py"], /^[0-9a-f]{64}$/);
    assert.match(executed.run.source_hashes["t01-contract.mjs"], /^[0-9a-f]{64}$/);

    const current = { executionEnvironment: environment, protocol: "fm-t01" };
    const summary = await analyzeFixture019(relative, current);
    assert.equal(summary.protocol, "FM-T01-tail");
    assert.equal(summary.result_authority, "NO_RESULT");
    assert.equal(summary.decision, "diagnostic-pass");
    assert.equal(summary.seed_clusters, 8);
    assert.equal(summary.diagnostic_primary.portfolio, "concentrated");
    assert.equal(summary.diagnostic_primary.contrasts.length, 8);
    assert.equal(summary.multiplicity_placeholder.unimplemented_protocol_p_values, 8);
    assert.equal(summary.confirmation_executed, false);
    assert.equal(summary.transfer_executed, false);
    assert.equal(summary.claim_eligible, false);
    assert.equal(summary.scientific_result, false);
    assert.equal(summary.scientific_eligibility.seed_variation_reaches_primary_at_1e_12, true);
    assert.equal(summary.protected_diagnostics.concentrated["acerbi-tasche-es-099"].replicates, 8);

    assert.deepEqual(await validateFixture019(relative, { executionEnvironment: environment }), {
      valid: true,
      decision: "diagnostic-pass",
      claim_eligible: false,
      scientific_result: false,
    });
    await assert.rejects(
      () => analyzeFixture019(relative, { executionEnvironment: environment, protocol: "fm-t02" }),
      /disagrees with --protocol fm-t02/,
    );
  } finally {
    await cleanup(fixture);
  }
});

async function stagePartialT01LedgerWithStaleCheckpoint(rawPath, checkpointPath, fullCheckpoint, lines) {
  await writeFile(rawPath, `${lines.slice(0, 2).join("\n")}\n`);
  await rm(checkpointPath, { force: true });
  const staleLedger = await openCheckpointLedger({
    artifact: fullCheckpoint.artifact,
    ledgerFormat: fullCheckpoint.ledger_format,
    rawPath,
    checkpointPath,
    runIdentity: fullCheckpoint.run_identity,
    scientificPayload: fixture019T01ScientificPayload,
    workKey: fixture019T01WorkKey,
  });
  await staleLedger.saveCheckpoint();
  await writeFile(rawPath, `${lines.slice(0, 3).join("\n")}\n`);
}

test("FM-T01 resume completes partial ledger and refuses altered raw records", async () => {
  const fixture = await temporaryOutput("f019-t01-resume-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: false,
    });
    const rawPath = path.join(output, "raw-events.jsonl");
    const checkpointPath = path.join(output, "checkpoint.json");
    const runPath = path.join(output, "run.json");
    const fullCheckpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    const lines = (await readFile(rawPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 8);

    await stagePartialT01LedgerWithStaleCheckpoint(rawPath, checkpointPath, fullCheckpoint, lines);
    await rm(runPath, { force: true });
    const resumed = await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: true,
    });
    assert.equal(resumed.run.ledger.completed_work_units, 8);

    const idempotent = await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: true,
    });
    assert.equal(idempotent.run.ledger.completed_work_units, 8);

    const fullBody = await readFile(rawPath, "utf8");
    await writeFile(rawPath, fullBody.replace('"scalar_loss":', '"scalar_loss":99.25,"tampered":'));
    await assert.rejects(
      () => executeFixture019({
        protocol: "fm-t01",
        profile: "smoke",
        output: relative,
        resume: true,
      }),
      /FM-T01|hash|missing or unknown/i,
    );
    await assert.rejects(() => analyzeFixture019(relative), /FM-T01|hash|missing or unknown/i);
  } finally {
    await cleanup(fixture);
  }
});

test("run source_hashes bind ../lib/exact-keys.mjs", async () => {
  const fixture = await temporaryOutput("f019-exact-keys-hash-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    const executed = await executeFixture019({
      protocol: "fm-t01",
      profile: "smoke",
      output: relative,
      resume: false,
    });
    const exactKeysPath = path.join(root, "experiments", "workstation", "lib", "exact-keys.mjs");
    const expectedHash = createHash("sha256").update(await readFile(exactKeysPath)).digest("hex");
    assert.equal(executed.run.source_hashes["../lib/exact-keys.mjs"], expectedHash);

    const runPath = path.join(output, "run.json");
    const run = JSON.parse(await readFile(runPath, "utf8"));
    run.source_hashes["../lib/exact-keys.mjs"] = "0".repeat(64);
    await writeFile(runPath, `${JSON.stringify(run, null, 2)}\n`);
    await assert.rejects(() => analyzeFixture019(relative), /frozen run identity changed at source_hashes/);
  } finally {
    await cleanup(fixture);
  }
});

async function assertValidateIsolatedResamplesForTrack(protocol) {
  const fixture = await temporaryOutput(`f019-validate-${protocol}-`);
  const { parent, output } = fixture;
  const relative = path.relative(root, output);
  try {
    await executeFixture019({ protocol, profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    const signPath = path.join(output, "analysis", "resamples", "primary-sign-vectors.i8");
    const indexPath = path.join(output, "analysis", "resamples", "primary-bootstrap-indices.u32le");
    const signBytes = await readFile(signPath);
    const indexBytes = await readFile(indexPath);
    const signStatBefore = await fileIdentity(signPath);
    const indexStatBefore = await fileIdentity(indexPath);

    assert.equal((await validateFixture019(relative)).valid, true);
    const signStatAfter = await fileIdentity(signPath);
    const indexStatAfter = await fileIdentity(indexPath);
    assert.equal(signStatAfter.ino, signStatBefore.ino);
    assert.equal(signStatAfter.mtimeNs, signStatBefore.mtimeNs);
    assert.equal(indexStatAfter.ino, indexStatBefore.ino);
    assert.equal(indexStatAfter.mtimeNs, indexStatBefore.mtimeNs);
    assert.deepEqual(await readdir(parent), ["run"]);

    await writeFile(signPath, signBytes.subarray(0, 3));
    await assert.rejects(() => validateFixture019(relative), /resample|reproducible/i);
    assert.equal((await readFile(signPath)).length, 3);
    assert.deepEqual(await readdir(parent), ["run"]);

    await writeFile(signPath, signBytes);
    const alteredIndex = Buffer.from(indexBytes);
    alteredIndex[0] ^= 0xff;
    await writeFile(indexPath, alteredIndex);
    await assert.rejects(() => validateFixture019(relative), /resample|reproducible/i);
    assert.equal((await readFile(indexPath))[0], alteredIndex[0]);
    assert.deepEqual(await readdir(parent), ["run"]);
  } finally {
    await cleanup(fixture);
  }
}

test("validate recomputes resamples outside retained run and refuses truncated or altered resample files on both tracks", async () => {
  await assertValidateIsolatedResamplesForTrack("fm-t01");
  await assertValidateIsolatedResamplesForTrack("fm-t02");
});

test("validate and analyze reject a completed FM-T01 run whose checkpoint ledger_format is rewritten to FM-T02", async () => {
  const fixture = await temporaryOutput("f019-t01-ledger-format-");
  const { output } = fixture;
  const relative = path.relative(root, output);
  try {
    await executeFixture019({ protocol: "fm-t01", profile: "smoke", output: relative, resume: false });
    await analyzeFixture019(relative);
    assert.equal((await validateFixture019(relative)).valid, true);

    const checkpointPath = path.join(output, "checkpoint.json");
    await writeRehashedCheckpoint(checkpointPath, (checkpoint) => {
      checkpoint.ledger_format = "fixture-019.fm-t02-ledger.v1";
    });

    await assert.rejects(
      () => validateFixture019(relative),
      /checkpoint ledger_format/u,
    );
    await assert.rejects(
      () => analyzeFixture019(relative),
      /checkpoint ledger_format/u,
    );
  } finally {
    await cleanup(fixture);
  }
});
