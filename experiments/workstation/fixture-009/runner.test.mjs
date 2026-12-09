import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createAjv } from "../lib/ajv.mjs";
import {
  analyzeFixture009,
  executeFixture009,
  main,
  prepareFixture009,
  validateFixture009Output,
} from "./runner.mjs";
import {
  assertCliOptionRejections,
  cleanup,
  releaseEnvironment,
  temporaryOutput,
} from "../lib/runner-test-helpers.mjs";

async function smokeRun(prefix) {
  const fixture = await temporaryOutput(prefix);
  const execution = await executeFixture009({ profile: "smoke", output: fixture.output });
  return { fixture, execution };
}

async function rewriteFirstEvent(output, change) {
  const rawPath = path.join(output, "raw-events.jsonl");
  const rows = (await readFile(rawPath, "utf8")).trimEnd().split("\n");
  const first = JSON.parse(rows[0]);
  change(first);
  rows[0] = JSON.stringify(first);
  await writeFile(rawPath, `${rows.join("\n")}\n`);
}

test("preparation declares the exact bounded event count of each profile", async () => {
  assert.deepEqual(await prepareFixture009("smoke"), {
    valid: true,
    artifact: "fixture-009",
    track: "T4",
    profile: "smoke",
    seeds: 2,
    opportunities_per_seed: 48,
    events: 288,
    measured_energy_required: false,
    claim_eligible: false,
  });
  assert.equal((await prepareFixture009("development")).events, 4 * 192 * 3);
});

test("smoke run exposes the stale operator and forces abstention on late calibration", async () => {
  const { fixture, execution } = await smokeRun("fixture-009-run-");
  try {
    assert.equal(execution.run.total_events, 288);
    assert.equal(execution.run.execution_receipt.execution_mode, "source");
    assert.equal(execution.run.execution_receipt.result_authority, "NO_RESULT");
    const summary = await analyzeFixture009(fixture.output);
    assert.equal(summary.decision, "diagnostic-pass");
    assert.ok(Object.values(summary.checks).every(Boolean));
    assert.equal(summary.claim_eligible, false);
    assert.equal(summary.scientific_result, false);
    const stale = summary.metrics["stale-operator-point"];
    const calibrated = summary.metrics["calibrated-cross-correlation"];
    assert.ok(stale.by_family["shifted-recorded"].mean_abs_azimuth_error_deg >= 2);
    assert.equal(stale.all.abstentions, 0);
    assert.equal(calibrated.by_family["shifted-late-record"].abstention_rate, 1);
    assert.equal(calibrated.by_family["shifted-recorded"].max_abs_azimuth_error_deg, 0);
    assert.deepEqual(calibrated, summary.metrics["operator-qualified"]);
    const schema = JSON.parse(await readFile(new URL("./output.schema.json", import.meta.url), "utf8"));
    delete schema.$schema;
    const validateEvent = createAjv().compile(schema);
    const rows = (await readFile(path.join(fixture.output, "raw-events.jsonl"), "utf8")).trimEnd().split("\n");
    assert.equal(rows.length, 288);
    assert.ok(rows.every((row) => validateEvent(JSON.parse(row))), JSON.stringify(validateEvent.errors));
    assert.deepEqual(await validateFixture009Output(fixture.output), {
      valid: true,
      run_id: summary.run_id,
      decision: "diagnostic-pass",
    });
  } finally {
    await cleanup(fixture);
  }
});

test("identical profile and seeds reproduce byte-identical raw ledgers", async () => {
  const left = await smokeRun("fixture-009-left-");
  const right = await smokeRun("fixture-009-right-");
  try {
    assert.equal(left.execution.run.run_id, right.execution.run.run_id);
    assert.equal(
      await readFile(path.join(left.fixture.output, "raw-events.jsonl"), "utf8"),
      await readFile(path.join(right.fixture.output, "raw-events.jsonl"), "utf8"),
    );
    assert.deepEqual(await analyzeFixture009(left.fixture.output), await analyzeFixture009(right.fixture.output));
  } finally {
    await cleanup(left.fixture, right.fixture);
  }
});

test("full development profile executes every frozen seed and passes every check", async () => {
  const fixture = await temporaryOutput("fixture-009-development-");
  try {
    const execution = await executeFixture009({ profile: "development", output: fixture.output });
    assert.equal(execution.run.seeds.length, 4);
    assert.equal(execution.run.total_events, 4 * 192 * 3);
    const summary = await analyzeFixture009(fixture.output);
    assert.equal(summary.profile, "development");
    assert.equal(summary.decision, "diagnostic-pass");
    for (const family of ["nominal", "shifted-recorded", "shifted-late-record"]) {
      assert.ok(summary.metrics["operator-qualified"].by_family[family].episodes > 0, family);
    }
    assert.equal((await validateFixture009Output(fixture.output)).valid, true);
  } finally {
    await cleanup(fixture);
  }
});

test("analysis refuses an altered event, a broken run record, and an edited summary", async () => {
  const altered = await smokeRun("fixture-009-altered-");
  const metadata = await smokeRun("fixture-009-metadata-");
  const edited = await smokeRun("fixture-009-edited-");
  try {
    await rewriteFirstEvent(altered.fixture.output, (event) => { event.estimated_lag_samples += 1; });
    await assert.rejects(() => analyzeFixture009(altered.fixture.output), /hash does not match/);
    const runPath = path.join(metadata.fixture.output, "run.json");
    const run = JSON.parse(await readFile(runPath, "utf8"));
    await writeFile(runPath, `${JSON.stringify({ ...run, total_events: run.total_events - 1 }, null, 2)}\n`);
    await assert.rejects(() => analyzeFixture009(metadata.fixture.output), /disagree with the raw event ledger/);
    await analyzeFixture009(edited.fixture.output);
    const summaryPath = path.join(edited.fixture.output, "analysis", "summary.json");
    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    await writeFile(summaryPath, `${JSON.stringify({ ...summary, decision: "diagnostic-fail" }, null, 2)}\n`);
    await assert.rejects(() => validateFixture009Output(edited.fixture.output), /not reproducible/);
  } finally {
    await cleanup(altered.fixture, metadata.fixture, edited.fixture);
  }
});

test("an existing output directory is never overwritten", async () => {
  const { fixture } = await smokeRun("fixture-009-existing-");
  try {
    await assert.rejects(() => executeFixture009({ profile: "smoke", output: fixture.output }), /EEXIST/);
  } finally {
    await cleanup(fixture);
  }
});

test("source-only fixture refuses container execution before writing output", async () => {
  const fixture = await temporaryOutput("fixture-009-container-");
  const environment = releaseEnvironment("fixture-009");
  try {
    await assert.rejects(
      () => executeFixture009({ profile: "smoke", output: fixture.output, executionEnvironment: environment }),
      /source only/,
    );
    await assert.rejects(() => access(fixture.output), /ENOENT/);
    await assert.rejects(
      () => main(["node", "runner.mjs", "prepare", "--profile", "smoke"], environment),
      /source only/,
    );
  } finally {
    await cleanup(fixture);
  }
});

test("CLI parsing refuses implicit outputs, unknown options, and misplaced flags", async () => {
  await assertCliOptionRejections(main);
  await assert.rejects(() => main(["node", "runner.mjs", "confirm"]), /action must be/);
  await assert.rejects(() => main(["node", "runner.mjs", "prepare", "--profile", "held-out"]), /requires --profile smoke/);
  await assert.rejects(() => main(["node", "runner.mjs", "prepare", "--profile", "smoke", "--output", "tmp/x"]), /does not accept --output/);
  await assert.rejects(() => main(["node", "runner.mjs", "validate", "--profile", "smoke", "--output", "tmp/x"]), /does not accept --profile/);
  await assert.rejects(() => main(["node", "runner.mjs", "run", "--profile"]), /explicit --name value pairs/);
  await assert.rejects(() => main(["node", "runner.mjs", "run", "--profile", "smoke", "--output", "/etc/x"]), /inside the repository/);
  assert.equal((await main(["node", "runner.mjs", "prepare", "--profile", "smoke"], {})).events, 288);
});
