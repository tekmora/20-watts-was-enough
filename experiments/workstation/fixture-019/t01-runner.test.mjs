import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  analyzeFixture019,
  executeFixture019,
  prepareFixture019,
  validateFixture019,
} from "./runner.mjs";
import { releaseEnvironment } from "../lib/runner-test-helpers.mjs";

const root = process.cwd();

test("FM-T01 smoke run completes 8 replicates, reproduces analysis+validation, and refuses protocol mismatch", async () => {
  const parent = await mkdtemp(path.join(root, "tmp-f019-t01-runner-"));
  const output = path.join(parent, "run");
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
    await rm(parent, { recursive: true, force: true });
  }
});

test("FM-T01 resume completes partial ledger and refuses altered raw records", async () => {
  const parent = await mkdtemp(path.join(root, "tmp-f019-t01-resume-"));
  const output = path.join(parent, "run");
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
    const lines = (await readFile(rawPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 8);

    await writeFile(rawPath, `${lines.slice(0, 3).join("\n")}\n`);
    await rm(checkpointPath, { force: true });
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
    await rm(parent, { recursive: true, force: true });
  }
});
