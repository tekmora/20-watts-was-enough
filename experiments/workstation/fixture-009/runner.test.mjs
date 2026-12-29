import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAjv } from "../lib/ajv.mjs";
import { buildFixture009Event } from "./contract.mjs";
import { NOMINAL_OPERATOR, azimuthDegrees } from "./generator.mjs";
import {
  analyzeFixture009,
  assertBound,
  assertFreshDirectory,
  assertRenameGuarded,
  assertUnchangedFile,
  bindDirectory,
  createFixture009LineSplitter,
  executeFixture009,
  fixture009EventCount,
  fixture009LedgerLines,
  fixture009RunId,
  fixture009RunProducts,
  formatFixture009Error,
  isInside,
  main,
  prepareFixture009,
  validateFixture009Output,
  writeFully,
  writeJsonStable,
} from "./runner.mjs";
import {
  assertCliOptionRejections,
  cleanup,
  cleanupSymlinkFixture,
  releaseEnvironment,
  temporaryOutput,
} from "../lib/runner-test-helpers.mjs";

const fsPromises = createRequire(import.meta.url)("node:fs/promises");

// Replaces one node:fs/promises function for the duration of body;
// syncBuiltinESMExports carries the change to the runner's static imports, and
// the finally block restores the original for every later test.
async function withHooked(name, wrap, body) {
  const original = fsPromises[name];
  fsPromises[name] = wrap(original);
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    fsPromises[name] = original;
    syncBuiltinESMExports();
  }
}

// Cleanup is registered before any run starts, so a throw during setup, or a
// later failed setup in the same test, still removes every scratch output.
async function scratchOutput(t, prefix) {
  const fixture = await temporaryOutput(prefix);
  t.after(() => cleanup(fixture));
  return fixture;
}

async function smokeRun(t, prefix) {
  const fixture = await scratchOutput(t, prefix);
  const execution = await executeFixture009({ profile: "smoke", output: fixture.output });
  return { fixture, execution };
}

async function readRows(output) {
  return (await readFile(path.join(output, "raw-events.jsonl"), "utf8")).trimEnd().split("\n");
}

// Writes rows as the ledger with a fresh hash chain and points run.json at
// its new terminal record, so the hash checks pass on the changed rows.
async function writeRechained(output, rows) {
  let previousHash = null;
  const forged = rows.map((row) => {
    const body = { ...row, previous_hash: previousHash };
    delete body.record_sha256;
    const event = buildFixture009Event(body);
    previousHash = event.record_sha256;
    return JSON.stringify(event);
  });
  await writeRows(output, forged);
  await rewriteRun(output, (run) => ({ ...run, terminal_record_sha256: previousHash }));
}

async function writeRows(output, rows) {
  await writeFile(path.join(output, "raw-events.jsonl"), `${rows.join("\n")}\n`);
}

async function rewriteFirstEvent(output, change) {
  const rows = await readRows(output);
  const first = JSON.parse(rows[0]);
  change(first);
  rows[0] = JSON.stringify(first);
  await writeRows(output, rows);
}

async function rewriteRun(output, change) {
  const runPath = path.join(output, "run.json");
  const run = JSON.parse(await readFile(runPath, "utf8"));
  await writeFile(runPath, `${JSON.stringify(change(run), null, 2)}\n`);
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

test("the event count helper enforces the ledger event bound", () => {
  assert.equal(fixture009EventCount(4, 192), 2304);
  assert.equal(fixture009EventCount(113, 192), 65088);
  assert.throws(() => fixture009EventCount(115, 192), /exceeds its event bound/);
  assert.throws(() => fixture009EventCount(0, 192), /exceeds its event bound/);
});

test("smoke run exposes the stale operator and forces abstention on late calibration", async (t) => {
  const { fixture, execution } = await smokeRun(t, "fixture-009-run-");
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
  const rows = await readRows(fixture.output);
  assert.equal(rows.length, 288);
  assert.ok(rows.every((row) => validateEvent(JSON.parse(row))), JSON.stringify(validateEvent.errors));
  assert.deepEqual(await validateFixture009Output(fixture.output), {
    valid: true,
    run_id: summary.run_id,
    decision: "diagnostic-pass",
  });
  assert.deepEqual(await readdir(path.join(fixture.output, "analysis")), ["summary.json"]);
  assert.deepEqual(await analyzeFixture009(fixture.output), summary);
});

test("identical profile and seeds reproduce byte-identical raw ledgers", async (t) => {
  const left = await smokeRun(t, "fixture-009-left-");
  const right = await smokeRun(t, "fixture-009-right-");
  assert.equal(left.execution.run.run_id, right.execution.run.run_id);
  assert.equal(
    await readFile(path.join(left.fixture.output, "raw-events.jsonl"), "utf8"),
    await readFile(path.join(right.fixture.output, "raw-events.jsonl"), "utf8"),
  );
  assert.deepEqual(await analyzeFixture009(left.fixture.output), await analyzeFixture009(right.fixture.output));
});

test("full development profile executes every frozen seed and passes every check", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-development-");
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
});

test("analysis refuses an altered event, a broken run record, and an edited summary", async (t) => {
  const altered = await smokeRun(t, "fixture-009-altered-");
  const metadata = await smokeRun(t, "fixture-009-metadata-");
  const edited = await smokeRun(t, "fixture-009-edited-");
  await rewriteFirstEvent(altered.fixture.output, (event) => { event.estimated_lag_samples += 1; });
  await assert.rejects(() => analyzeFixture009(altered.fixture.output), /hash does not match/);
  await rewriteRun(metadata.fixture.output, (run) => ({ ...run, total_events: run.total_events - 1 }));
  await assert.rejects(() => analyzeFixture009(metadata.fixture.output), /disagree with the raw event ledger/);
  await analyzeFixture009(edited.fixture.output);
  const summaryPath = path.join(edited.fixture.output, "analysis", "summary.json");
  const summary = JSON.parse(await readFile(summaryPath, "utf8"));
  await writeFile(summaryPath, `${JSON.stringify({ ...summary, decision: "diagnostic-fail" }, null, 2)}\n`);
  await assert.rejects(() => validateFixture009Output(edited.fixture.output), /not reproducible/);
});

test("validation refuses a summary edited after it was read", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-summary-edit-");
  await analyzeFixture009(fixture.output);
  const summaryPath = path.join(fixture.output, "analysis", "summary.json");
  const original = readFileSync(summaryPath, "utf8");
  let edited = false;
  // The summary is read first; this same-size edit lands when the ledger is
  // opened, after that read and before the comparison.
  const editThenOpen = (open) => (file, ...rest) => {
    if (!edited && String(file).endsWith("raw-events.jsonl")) {
      edited = true;
      writeFileSync(summaryPath, original.replace("\"diagnostic-pass\"", "\"diagnostic-fail\""));
    }
    return open(file, ...rest);
  };
  await withHooked("open", editThenOpen, () => assert.rejects(
    () => validateFixture009Output(fixture.output),
    /summary\.json changed while it was read/,
  ));
  assert.equal(edited, true);
});

test("validation refuses a run directory moved after its files were checked", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-validate-move-");
  await analyzeFixture009(fixture.output);
  const moved = path.join(fixture.parent, "moved");
  let summaryStates = 0;
  // The summary's state is read by the first file check, by its own read and
  // by the final file check. The run directory leaves its path just before
  // that third read, and the descriptors still read every file unchanged, so
  // only a later walk can see the move.
  const moveBeforeFinalCheck = (lstat) => (file, ...rest) => {
    if (String(file).endsWith("/summary.json")) {
      summaryStates += 1;
      if (summaryStates === 3) renameSync(fixture.output, moved);
    }
    return lstat(file, ...rest);
  };
  await withHooked("lstat", moveBeforeFinalCheck, () => assert.rejects(
    () => validateFixture009Output(fixture.output),
    /changed during the run/,
  ));
  assert.equal(summaryStates, 3);
});

test("analysis refuses a consistently truncated ledger that misses frozen episodes", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-truncated-");
  const rows = (await readRows(fixture.output)).slice(0, -3);
  await writeRows(fixture.output, rows);
  const last = JSON.parse(rows.at(-1));
  await rewriteRun(fixture.output, (run) => ({
    ...run,
    total_events: rows.length,
    terminal_record_sha256: last.record_sha256,
  }));
  await assert.rejects(() => analyzeFixture009(fixture.output), /frozen episode population/);
});

test("analysis refuses a run record that names one seed twice", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-duplicate-seed-");
  const rows = (await readRows(fixture.output)).map((row) => JSON.parse(row));
  const run = JSON.parse(await readFile(path.join(fixture.output, "run.json"), "utf8"));
  const forgedRun = { ...run, seeds: [run.seeds[0], run.seeds[0]] };
  forgedRun.run_id = fixture009RunId(forgedRun);
  const block = rows.filter((row) => row.seed === run.seeds[0]);
  assert.equal(block.length * 2, rows.length);
  let previousHash = null;
  const forged = [...block, ...block].map((row, sequence) => {
    const body = { ...row, run_id: forgedRun.run_id, sequence, previous_hash: previousHash };
    delete body.record_sha256;
    const event = buildFixture009Event(body);
    previousHash = event.record_sha256;
    return JSON.stringify(event);
  });
  await writeRows(fixture.output, forged);
  await rewriteRun(fixture.output, () => ({ ...forgedRun, terminal_record_sha256: previousHash }));
  await assert.rejects(() => analyzeFixture009(fixture.output), /invalid seed list or arm list/);
});

test("a profile above the run's correlation bound is refused", async () => {
  const development = JSON.parse(await readFile(new URL("./configs/development.json", import.meta.url), "utf8"));
  assert.equal(fixture009RunProducts(4, development), 26611200);
  assert.equal(fixture009RunProducts(161, development), 161 * 6652800);
  assert.throws(() => fixture009RunProducts(162, development), /exceeds its correlation bound/);
});

test("ledger lines split like split-and-filter, and a line beyond the event bound is refused", () => {
  for (const text of ["", "a", "a\nb", "a\r\nb\r\n", "\r\n\r\n", "\r\r\n", "x\r", "\n\n\na\n\n", "a\rb\n"]) {
    assert.deepEqual(fixture009LedgerLines(text), text.split(/\r?\n/u).filter(Boolean), JSON.stringify(text));
  }
  assert.equal(fixture009LedgerLines("\n".repeat(1_000_000)).length, 0);
  assert.equal(fixture009LedgerLines("x\n".repeat(65536)).length, 65536);
  assert.throws(() => fixture009LedgerLines("x\n".repeat(65537)), /exceeds its event bound/);
});

test("the ledger splitter gives the same lines whatever the chunk boundaries", () => {
  const text = "a\r\nbb\n\n\r\nccc\r\r\n\nd\re\nf\r";
  const expected = text.split(/\r?\n/u).filter(Boolean);
  const bytes = Buffer.from(text, "utf8");
  for (let size = 1; size <= bytes.length; size += 1) {
    const lines = [];
    const splitter = createFixture009LineSplitter({ maximumLines: 10, maximumLineBytes: 8, onLine: (line) => lines.push(line) });
    for (let start = 0; start < bytes.length; start += size) splitter.push(bytes.subarray(start, start + size));
    splitter.end();
    assert.deepEqual(lines, expected, `chunk size ${size}`);
  }
  const bounded = () => createFixture009LineSplitter({ maximumLines: 1, maximumLineBytes: 3, onLine: () => {} });
  assert.throws(() => bounded().push(Buffer.from("abcde")), /line exceeds its byte bound/);
  const two = bounded();
  two.push(Buffer.from("abc\n"));
  assert.throws(() => two.push(Buffer.from("d\n")), /exceeds its event bound/);
  // Three bytes and a dropped carriage return fit the bound exactly.
  const accepted = bounded();
  accepted.push(Buffer.from("abc\r\n"));
  accepted.end();
  assert.throws(() => bounded().push(Buffer.from([0xff, 0x0a])), TypeError);
});

test("the ledger splitter keeps a leading byte order mark in its line", () => {
  const lines = [];
  const splitter = createFixture009LineSplitter({ maximumLines: 2, maximumLineBytes: 64, onLine: (line) => lines.push(line) });
  splitter.push(Buffer.from("\uFEFF{\"a\":1}\n", "utf8"));
  splitter.end();
  assert.deepEqual(lines, ["\uFEFF{\"a\":1}"]);
});

test("analysis refuses a ledger line that starts with a byte order mark", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-bom-");
  const ledger = path.join(fixture.output, "raw-events.jsonl");
  await writeFile(ledger, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await readFile(ledger)]));
  await assert.rejects(() => analyzeFixture009(fixture.output), SyntaxError);
});

test("analysis refuses a ledger padded past its run's byte bound before reading it", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-padded-");
  const rows = await readRows(fixture.output);
  // 288 smoke events x (2,048 + 2) bytes is the bound; blank lines past it are refused by size.
  await writeFile(path.join(fixture.output, "raw-events.jsonl"), `${rows.join("\n")}\n${"\n".repeat(288 * 2050)}`);
  await assert.rejects(() => analyzeFixture009(fixture.output), /raw-events\.jsonl exceeds its 590400-byte bound/);
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), { code: "ENOENT" });
});

test("analysis keeps blank lines out of the ledger it checks", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-blank-lines-");
  const rows = await readRows(fixture.output);
  await writeFile(path.join(fixture.output, "raw-events.jsonl"), `\n\n${rows.join("\n\n")}\n\n`);
  assert.equal((await analyzeFixture009(fixture.output)).decision, "diagnostic-pass");
});

test("analysis refuses events whose resource counters disagree with the frozen configuration", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-counters-");
  let previousHash = null;
  const forged = (await readRows(fixture.output)).map((row) => {
    const body = JSON.parse(row);
    delete body.record_sha256;
    const event = buildFixture009Event({ ...body, lag_evaluations: 1, previous_hash: previousHash });
    previousHash = event.record_sha256;
    return JSON.stringify(event);
  });
  await writeRows(fixture.output, forged);
  await rewriteRun(fixture.output, (run) => ({ ...run, terminal_record_sha256: previousHash }));
  await assert.rejects(() => analyzeFixture009(fixture.output), /raw event 0 breaks the frozen resource counters/);
});

test("analysis refuses arms of one episode that evaluated different observations", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-shared-observation-");
  const rows = (await readRows(fixture.output)).map((row) => JSON.parse(row));
  const qualified = rows.filter((row) => row.arm === "operator-qualified" && row.operator_family === "nominal");
  const first = qualified[0];
  const second = qualified.find((row) => row.estimated_lag_samples !== first.estimated_lag_samples);
  assert.ok(second, "two nominal qualified episodes with different lags");
  // Exchange the observation and its azimuth between the two qualified rows
  // only; both assume the nominal operator, so each row stays valid on its own.
  // The pairs copy from snapshots taken before either row changes.
  for (const [target, source] of [[first, { ...second }], [second, { ...first }]]) {
    target.estimated_lag_samples = source.estimated_lag_samples;
    target.estimated_azimuth_deg = source.estimated_azimuth_deg;
  }
  await writeRechained(fixture.output, rows);
  await assert.rejects(
    () => analyzeFixture009(fixture.output),
    /disagrees with its episode's shared observation/,
  );
});

test("analysis refuses recorded lags outside the frozen configuration", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-lag-bound-");
  const rows = (await readRows(fixture.output)).map((row) => JSON.parse(row));
  const { config } = JSON.parse(await readFile(path.join(fixture.output, "run.json"), "utf8"));
  // The accepted run already holds true lags at their bound.
  assert.ok(rows.some((row) => Math.abs(row.true_lag_samples) === config.max_true_lag_samples));
  const episode = rows.find((row) => row.operator_family === "nominal");
  const azimuth = (lagSamples, spacingM, temperatureC) => azimuthDegrees({
    lagSamples, sampleRateHz: episode.sample_rate_hz, spacingM, temperatureC,
  });
  // Every arm of an episode records the same observation, so all three rows
  // change, each with the azimuth its own operator gives for the new lag.
  const forgedLag = {
    true_lag_samples: (row, lag) => ({
      ...row,
      true_lag_samples: lag,
      true_azimuth_deg: azimuth(lag, NOMINAL_OPERATOR.spacing_m, NOMINAL_OPERATOR.temperature_c),
    }),
    estimated_lag_samples: (row, lag) => ({
      ...row,
      estimated_lag_samples: lag,
      estimated_azimuth_deg: row.abstained ? null : azimuth(lag, row.assumed_spacing_m, row.assumed_temperature_c),
    }),
  };
  for (const [field, lag] of [
    ["true_lag_samples", config.max_true_lag_samples + 1],
    ["estimated_lag_samples", config.max_lag_samples + 1],
  ]) {
    const forged = rows.map((row) => (
      row.seed === episode.seed && row.episode === episode.episode ? forgedLag[field](row, lag) : row
    ));
    await writeRechained(fixture.output, forged);
    await assert.rejects(
      () => analyzeFixture009(fixture.output),
      /records a lag outside its frozen configuration/,
    );
  }
});

test("analysis refuses calibration receipt times its configuration does not give", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-receipt-time-");
  const rows = (await readRows(fixture.output)).map((row) => JSON.parse(row));
  assert.ok(rows.some((row) => row.operator_family === "shifted-late-record"));
  assert.ok(rows.some((row) => row.operator_family === "nominal"));
  // A late receipt rounded back onto the decision is still ordered as not
  // received before it, so the contract and every other check accept it; a
  // receipted family's record moved inside the capture stays receipted. Every
  // arm of an episode records the same observation, so all rows of a family
  // change together.
  for (const [family, receipt] of [
    ["shifted-late-record", (row) => row.decision_s],
    ["nominal", () => -0.5],
  ]) {
    const forged = rows.map((row) => (
      row.operator_family === family ? { ...row, calibration_receipt_s: receipt(row) } : row
    ));
    await writeRechained(fixture.output, forged);
    await assert.rejects(
      () => analyzeFixture009(fixture.output),
      /records a calibration receipt time outside its frozen configuration/,
    );
  }
});

test("analysis publishes nothing when its run directory is replaced during the analysis", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-replaced-run-");
  const moved = path.join(fixture.parent, "moved");
  let swapped = false;
  // The receipt check reads the environment after the analysis has read and
  // checked the ledger: the first read swaps in an identical copy of the run.
  const executionEnvironment = new Proxy(process.env, {
    get(target, key) {
      if (!swapped) {
        swapped = true;
        renameSync(fixture.output, moved);
        cpSync(moved, fixture.output, { recursive: true });
      }
      return Reflect.get(target, key);
    },
  });
  await assert.rejects(() => analyzeFixture009(fixture.output, { executionEnvironment }), /changed during the run/);
  assert.equal(swapped, true);
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), { code: "ENOENT" });
  await assert.rejects(() => access(path.join(moved, "analysis")), { code: "ENOENT" });
});

test("a parent swapped to a link during the ledger write leaves no file outside the repository", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-parent-swap-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "fixture-009-swap-outside-"));
  t.after(() => cleanupSymlinkFixture({ outside }));
  const parent = path.join(fixture.parent, "a");
  const moved = path.join(fixture.parent, "a-moved");
  let swapped = false;
  // The run directory exists and is verified when the ledger is opened: the
  // swap happens between that check and the create, the window a path-based
  // create would follow out of the repository.
  const swapThenOpen = (open) => (file, ...rest) => {
    if (!swapped && String(file).endsWith("raw-events.jsonl")) {
      swapped = true;
      renameSync(parent, moved);
      mkdirSync(path.join(outside, "run"));
      symlinkSync(outside, parent, "junction");
    }
    return open(file, ...rest);
  };
  await withHooked("open", swapThenOpen, () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: path.join(parent, "run") }),
    /changed during the run/,
  ));
  assert.equal(swapped, true);
  assert.deepEqual(await readdir(path.join(outside, "run")), []);
  // The refused run removes the ledger it wrote into the moved directory too.
  assert.deepEqual(await readdir(path.join(moved, "run")), []);
});

const testRepository = path.resolve(import.meta.dirname, "../../..");

function defaultOutsideBases() {
  return [path.dirname(testRepository), os.tmpdir(), os.homedir()];
}

// True when directory resolves to the repository or a path inside it, so a
// temporary directory configured inside the checkout does not count as outside.
// The test covers a path inside, not the repository itself or a link to it.
// Test: "the outside directory comes only from a writable base outside the repository"
function resolvesInsideRepository(directory) {
  return isInside(realpathSync(testRepository), realpathSync(directory));
}

// A rename cannot cross file systems, and the system temporary directory is
// often another one. Makes the directory outside the repository in the first
// base that resolves outside it, can be written and lies on device; a
// directory made on another file system is removed at once. Returns null when
// no base serves.
async function makeOutsideDirectory(bases, device) {
  for (const base of bases) {
    let outside;
    try {
      if (resolvesInsideRepository(base)) continue;
      outside = await mkdtemp(path.join(base, ".fixture-009-outside-"));
    } catch (error) {
      if (["EACCES", "ENOENT", "EPERM", "EROFS"].includes(error.code)) continue;
      throw error;
    }
    if (statSync(outside).dev === device) return outside;
    await rm(outside, { recursive: true, force: true });
  }
  return null;
}

// The relocation tests move the run directory into a directory beside the
// repository, in the system temporary or in the home directory, whichever
// comes first in makeOutsideDirectory; they skip, with the reason, when none
// serves.
async function outsideOnSameFileSystem(t, fixture) {
  const outside = await makeOutsideDirectory(defaultOutsideBases(), statSync(fixture.parent).dev);
  if (outside !== null) {
    t.after(() => rm(outside, { recursive: true, force: true }));
    return outside;
  }
  t.skip("no writable directory outside the repository lies on the run directory's file system, so no rename can move it out");
  return null;
}

test("isInside keeps children whose names begin with two dots", () => {
  const root = path.join(path.sep, "repository");
  assert.equal(isInside(root, root), true);
  assert.equal(isInside(root, path.join(root, "..scratch")), true);
  assert.equal(isInside(root, path.join(root, "..scratch", "run")), true);
  assert.equal(isInside(root, path.join(root, "...")), true);
  assert.equal(isInside(root, path.dirname(root)), false);
  assert.equal(isInside(root, path.join(path.dirname(root), "sibling")), false);
  assert.equal(isInside(root, path.join(root, "..", "repository-other")), false);
});

test("the outside directory comes only from a writable base outside the repository", async (t) => {
  if (process.getuid() === 0) {
    t.skip("root writes through directory modes");
    return;
  }
  // A base inside the repository never serves, even on the run's own file
  // system, so a temporary directory set inside the checkout is passed over.
  const inside = await scratchOutput(t, "fixture-009-inside-base-");
  assert.equal(await makeOutsideDirectory([inside.parent], statSync(inside.parent).dev), null);
  // A base directly below the repository root whose name begins with two
  // dots is still inside the repository; only ".." itself leaves it.
  const dotted = await mkdtemp(path.join(testRepository, "..fixture-009-base-"));
  t.after(() => rm(dotted, { recursive: true, force: true }));
  assert.equal(await makeOutsideDirectory([dotted], statSync(dotted).dev), null);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "fixture-009-bases-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  if (resolvesInsideRepository(scratch)) {
    t.skip("the system temporary directory lies inside the repository");
    return;
  }
  // A base that cannot be written is passed over for the next one.
  const closedBase = path.join(scratch, "closed");
  const openBase = path.join(scratch, "open");
  await mkdir(closedBase);
  await mkdir(openBase);
  await chmod(closedBase, 0o555);
  let outside;
  try {
    outside = await makeOutsideDirectory([closedBase, openBase], statSync(scratch).dev);
  } finally {
    await chmod(closedBase, 0o700);
  }
  assert.equal(path.dirname(outside), openBase);
});

test("a refused run tries to remove every file it wrote and reports each failure", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-cleanup-all-");
  const moved = path.join(fixture.parent, "moved");
  let movedAway = false;
  // The run directory leaves its path once run.json is linked, so the final
  // walk refuses the run after both files exist.
  const linkThenMove = (link) => async (existing, target) => {
    await link(existing, target);
    if (!movedAway && String(target).endsWith("/run.json")) {
      movedAway = true;
      renameSync(fixture.output, moved);
    }
  };
  // Removing the ledger fails; the run record recorded after it must still go.
  const ledgerStays = (unlink) => (file) => {
    if (String(file).endsWith("/raw-events.jsonl")) {
      return Promise.reject(Object.assign(new Error("injected ledger removal failure"), { code: "EIO" }));
    }
    return unlink(file);
  };
  await withHooked("link", linkThenMove, () => withHooked("unlink", ledgerStays, () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output }),
    (error) => error instanceof AggregateError
      && error.errors.length === 2
      && /changed during the run/.test(error.errors[0].message)
      && error.errors[1].code === "EIO",
  )));
  assert.equal(movedAway, true);
  assert.deepEqual(await readdir(moved), ["raw-events.jsonl"]);
});

test("a run record whose private name cannot be removed goes with its refused run", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-private-stays-");
  const privateStays = (unlink) => (file) => {
    if (/\/run\.json\.[^/]*\.tmp$/.test(String(file))) {
      return Promise.reject(Object.assign(new Error("injected private-name removal failure"), { code: "EIO" }));
    }
    return unlink(file);
  };
  await withHooked("unlink", privateStays, () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output }),
    { code: "EIO" },
  ));
  // run.json was linked before the private name failed to go, so the refused
  // run removes it with the ledger; only the private file stays.
  const names = await readdir(fixture.output);
  assert.equal(names.length, 1);
  assert.match(names[0], /^run\.json\.\d+\.[0-9a-f]{12}\.tmp$/);
});

test("a summary whose private name cannot be removed stays for the analyses that accepted it", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-summary-private-stays-");
  const privateStays = (unlink) => (file) => {
    if (/\/summary\.json\.[^/]*\.tmp$/.test(String(file))) {
      return Promise.reject(Object.assign(new Error("injected private-name removal failure"), { code: "EIO" }));
    }
    return unlink(file);
  };
  await withHooked("unlink", privateStays, () => assert.rejects(
    () => analyzeFixture009(fixture.output),
    { code: "EIO" },
  ));
  // The complete summary stays beside the private file, so an analysis that
  // accepted it as identical still validates.
  const names = (await readdir(path.join(fixture.output, "analysis"))).sort();
  assert.equal(names.length, 2);
  assert.equal(names[0], "summary.json");
  assert.match(names[1], /^summary\.json\.\d+\.[0-9a-f]{12}\.tmp$/);
  assert.equal((await validateFixture009Output(fixture.output)).valid, true);
});

test("a summary stays when a final check fails while both paths still hold", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-summary-final-check-");
  let linked = false;
  let failed = false;
  // The first open after the summary's link is the root open of the final
  // walk; it fails once with EMFILE. The walk before rollback then finds both
  // directories in place, so the summary another analysis may have accepted
  // stays.
  const linkThenMark = (link) => async (existing, target) => {
    await link(existing, target);
    if (String(target).endsWith("/summary.json")) linked = true;
  };
  const failOnceAfterLink = (open) => (file, ...rest) => {
    if (linked && !failed) {
      failed = true;
      return Promise.reject(Object.assign(new Error("injected descriptor exhaustion"), { code: "EMFILE" }));
    }
    return open(file, ...rest);
  };
  await withHooked("link", linkThenMark, () => withHooked("open", failOnceAfterLink, () => assert.rejects(
    () => analyzeFixture009(fixture.output),
    (error) => /changed during the run/.test(error.message) && error.cause?.code === "EMFILE",
  )));
  assert.equal(failed, true);
  assert.deepEqual(await readdir(path.join(fixture.output, "analysis")), ["summary.json"]);
  assert.equal((await validateFixture009Output(fixture.output)).valid, true);
});

test("a run directory moved out of the repository during the ledger write keeps no file there", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-move-out-");
  const outside = await outsideOnSameFileSystem(t, fixture);
  if (outside === null) return;
  const moved = path.join(outside, "run");
  let movedOut = false;
  // The ledger is created inside the repository; every byte after that goes
  // to the directory's new place outside it.
  const openThenMove = (open) => async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (!movedOut && String(file).endsWith("raw-events.jsonl")) {
      movedOut = true;
      renameSync(fixture.output, moved);
    }
    return handle;
  };
  await withHooked("open", openThenMove, () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output }),
    /changed during the run/,
  ));
  assert.equal(movedOut, true);
  // Only the empty run directory the runner created stays outside.
  assert.deepEqual(await readdir(moved), []);
});

test("a run directory moved out of the repository while its summary is published keeps no summary there", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-move-out-summary-");
  const outside = await outsideOnSameFileSystem(t, fixture);
  if (outside === null) return;
  const moved = path.join(outside, "run");
  let movedOut = false;
  const linkThenMove = (link) => async (existing, target) => {
    await link(existing, target);
    if (!movedOut && String(target).endsWith("summary.json")) {
      movedOut = true;
      renameSync(fixture.output, moved);
    }
  };
  await withHooked("link", linkThenMove, () => assert.rejects(
    () => analyzeFixture009(fixture.output),
    /changed during the run/,
  ));
  assert.equal(movedOut, true);
  assert.deepEqual(await readdir(path.join(moved, "analysis")), []);
});

test("the rename guard admits only holders no other user can write", () => {
  const uid = 1000;
  const directory = (mode, owner = uid) => ({ mode: 0o040000 | mode, uid: owner });
  assert.doesNotThrow(() => assertRenameGuarded(directory(0o755), directory(0o700), uid));
  assert.doesNotThrow(() => assertRenameGuarded(directory(0o755, 0), directory(0o755, 0), uid));
  assert.doesNotThrow(() => assertRenameGuarded(directory(0o1777, 0), directory(0o700), uid));
  assert.doesNotThrow(() => assertRenameGuarded(directory(0o1777, 0), null, uid));
  for (const [holder, entry] of [
    [directory(0o775), directory(0o700)],
    [directory(0o757), directory(0o700)],
    [directory(0o777), null],
    [directory(0o755, 1001), directory(0o700)],
    [directory(0o1777, 0), directory(0o700, 1001)],
  ]) {
    assert.throws(() => assertRenameGuarded(holder, entry, uid), /another user could rename/);
  }
});

test("a run below a directory other users can write is refused before it writes", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-shared-parent-");
  await chmod(fixture.parent, 0o777);
  await assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output }),
    /another user could rename/,
  );
  assert.deepEqual(await readdir(fixture.parent), []);
  // Sticky, other users cannot rename the run directory this user creates.
  await chmod(fixture.parent, 0o1777);
  await executeFixture009({ profile: "smoke", output: fixture.output });
  await access(path.join(fixture.output, "run.json"));
});

test("a run directory other users can write gets no analysis and fails validation", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-shared-run-");
  // Any user could move an analysis directory made here, so analysis is
  // refused before it creates one.
  await chmod(fixture.output, 0o777);
  await assert.rejects(() => analyzeFixture009(fixture.output), /another user could rename/);
  assert.equal((await readdir(fixture.output)).includes("analysis"), false);
  // An analysis made while the directory was closed is refused before it is
  // opened once the directory opens to other users.
  await chmod(fixture.output, 0o700);
  await analyzeFixture009(fixture.output);
  await chmod(fixture.output, 0o777);
  await assert.rejects(() => validateFixture009Output(fixture.output), /another user could rename/);
});

// Moves the run directory out once the ledger is created and back before the
// run record's private file is opened; state names where the directory is.
function moveOutAndBack(fixture, moved, state) {
  return (open) => async (file, ...rest) => {
    if (state.at === "outside" && String(file).includes("run.json.")) {
      renameSync(moved, fixture.output);
      state.at = "restored";
    }
    const handle = await open(file, ...rest);
    if (state.at === "inside" && String(file).endsWith("raw-events.jsonl")) {
      renameSync(fixture.output, moved);
      state.at = "outside";
    }
    return handle;
  };
}

test("a run directory moved out and back is refused where another user could move it", async (t) => {
  const shared = await scratchOutput(t, "fixture-009-move-back-shared-");
  const outside = await outsideOnSameFileSystem(t, shared);
  if (outside === null) return;
  // A parent other users can write lets any of them move the run directory,
  // so the run is refused before its ledger exists and the move never starts.
  await chmod(shared.parent, 0o777);
  const refused = { at: "inside" };
  await withHooked("open", moveOutAndBack(shared, path.join(outside, "shared"), refused), () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: shared.output }),
    /another user could rename/,
  ));
  assert.equal(refused.at, "inside");
  assert.deepEqual(await readdir(outside), []);
  // Processes of the runner's own user are trusted: such a move and its
  // restoration pass unseen, and every file still ends inside the repository.
  const own = await scratchOutput(t, "fixture-009-move-back-own-");
  const trusted = { at: "inside" };
  await withHooked("open", moveOutAndBack(own, path.join(outside, "own"), trusted), () => (
    executeFixture009({ profile: "smoke", output: own.output })
  ));
  assert.equal(trusted.at, "restored");
  assert.deepEqual(await readdir(outside), []);
  await access(path.join(own.output, "raw-events.jsonl"));
  await access(path.join(own.output, "run.json"));
});

test("a fresh run directory replaced between its creation and its opening is refused", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-fresh-swap-");
  const moved = path.join(fixture.parent, "moved");
  let swapped = false;
  // POSIX opens a new directory only by name: the planted directory takes the
  // created one's place in that instant and must be refused before any write.
  const plantThenOpen = (open) => (file, ...rest) => {
    if (!swapped && String(file).endsWith("/run")) {
      swapped = true;
      renameSync(fixture.output, moved);
      mkdirSync(fixture.output);
      writeFileSync(path.join(fixture.output, "planted.json"), "{}\n");
    }
    return open(file, ...rest);
  };
  await withHooked("open", plantThenOpen, () => assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output }),
    /refuses a run directory it did not create/,
  ));
  assert.equal(swapped, true);
  assert.deepEqual(await readdir(fixture.output), ["planted.json"]);
  assert.deepEqual(await readdir(moved), []);
});

test("a fresh run directory must be empty, owned by this user and closed to others", () => {
  const own = { uid: 1000, mode: 0o40700 };
  assert.doesNotThrow(() => assertFreshDirectory(own, null, 1000));
  assert.throws(() => assertFreshDirectory(own, null, 1001), /did not create/);
  assert.throws(() => assertFreshDirectory({ ...own, mode: 0o40750 }, null, 1000), /did not create/);
  assert.throws(() => assertFreshDirectory({ ...own, mode: 0o40702 }, null, 1000), /did not create/);
  assert.throws(() => assertFreshDirectory(own, { name: "planted.json" }, 1000), /did not create/);
});

test("analysis and validation refuse a run other than the one the command published", async (t) => {
  const { fixture, execution } = await smokeRun(t, "fixture-009-published-");
  const receipt = { ...execution.run.execution_receipt, command: "run" };
  const other = { ...execution.run, execution_receipt: receipt };
  await assert.rejects(
    () => analyzeFixture009(fixture.output, { published: other }),
    /not the run this command published/,
  );
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), { code: "ENOENT" });
  await analyzeFixture009(fixture.output, { published: execution.run });
  await assert.rejects(
    () => validateFixture009Output(fixture.output, { published: other }),
    /not the run this command published/,
  );
  assert.equal((await validateFixture009Output(fixture.output, { published: execution.run })).valid, true);
});

test("smoke refuses to analyse a run record other than the one it published", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-smoke-swap-");
  const runPath = path.join(fixture.output, "run.json");
  let swapped = false;
  // The first open of run.json itself is the analysis read: the record is
  // replaced there by one that matches the ledger but not the published run.
  const swapRecord = (open) => (file, ...rest) => {
    if (!swapped && String(file).endsWith("/run.json")) {
      swapped = true;
      const run = JSON.parse(readFileSync(runPath, "utf8"));
      run.execution_receipt.command = "run";
      writeFileSync(`${runPath}.swap`, `${JSON.stringify(run, null, 2)}\n`);
      renameSync(`${runPath}.swap`, runPath);
    }
    return open(file, ...rest);
  };
  const argv = ["node", "runner.mjs", "smoke", "--profile", "smoke", "--output", fixture.output];
  await withHooked("open", swapRecord, () => assert.rejects(() => main(argv, {}), /not the run this command published/));
  assert.equal(swapped, true);
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), { code: "ENOENT" });
});

test("smoke analyses and validates the run it published", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-main-smoke-");
  const argv = ["node", "runner.mjs", "smoke", "--profile", "smoke", "--output", fixture.output];
  const result = await main(argv, {});
  assert.equal(result.valid, true);
  assert.equal(result.decision, "diagnostic-pass");
});

test("run and analysis refuse by name where /proc/self/fd is absent", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-no-descriptors-");
  const other = await scratchOutput(t, "fixture-009-no-descriptors-run-");
  const absent = (stat) => (file, ...rest) => {
    if (String(file).startsWith("/proc/self/fd/")) {
      return Promise.reject(Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" }));
    }
    return stat(file, ...rest);
  };
  await withHooked("stat", absent, async () => {
    await assert.rejects(
      () => executeFixture009({ profile: "smoke", output: other.output }),
      /through \/proc\/self\/fd, which this platform lacks/,
    );
    await assert.rejects(() => analyzeFixture009(fixture.output), /through \/proc\/self\/fd, which this platform lacks/);
    await assert.rejects(() => prepareFixture009("smoke"), /through \/proc\/self\/fd, which this platform lacks/);
  });
  await assert.rejects(() => access(other.output), { code: "ENOENT" });
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), { code: "ENOENT" });
});

test("analysis refuses a run record that claims result authority", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-authority-");
  await rewriteRun(fixture.output, (run) => ({ ...run, claim_eligible: true }));
  await assert.rejects(() => analyzeFixture009(fixture.output), /claim_eligible contradicts its non-result authority/);
  await assert.rejects(() => access(path.join(fixture.output, "analysis")), /ENOENT/);
});

test("analysis refuses a ledger line above its byte bound before parsing it", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-long-line-");
  const rows = await readRows(fixture.output);
  rows[0] = `${rows[0]}${" ".repeat(2048)}`;
  await writeRows(fixture.output, rows);
  await assert.rejects(() => analyzeFixture009(fixture.output), /line exceeds its byte bound/);
});

test("ledger writes repeat short writes and refuse a write without progress", async () => {
  const written = [];
  const oneByte = {
    write: async (buffer, offset) => {
      written.push(buffer[offset]);
      return { bytesWritten: 1 };
    },
  };
  await writeFully(oneByte, "réseau\n");
  assert.equal(Buffer.from(written).toString("utf8"), "réseau\n");
  const stalled = { write: async () => ({ bytesWritten: 0 }) };
  await assert.rejects(() => writeFully(stalled, "x"), /made no progress/);
});

test("the bounded read refuses a file whose identity or times move while it is read", () => {
  const before = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
  assert.doesNotThrow(() => assertUnchangedFile(before, { ...before }, "run.json"));
  for (const field of ["dev", "ino", "size", "mtimeMs", "ctimeMs"]) {
    assert.throws(
      () => assertUnchangedFile(before, { ...before, [field]: before[field] + 1 }, "run.json"),
      /run\.json changed while it was read/,
    );
  }
});

test("analysis refuses a run record that is a symbolic link, even to identical bytes", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-linked-run-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "fixture-009-run-copy-"));
  t.after(() => cleanupSymlinkFixture({ outside }));
  const runPath = path.join(fixture.output, "run.json");
  const copy = path.join(outside, "run.json");
  await writeFile(copy, await readFile(runPath));
  await unlink(runPath);
  await symlink(copy, runPath);
  await assert.rejects(() => analyzeFixture009(fixture.output), /refuses non-regular file run\.json/);
});

test("a JSON write that fails leaves no temporary file, and a retry publishes", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-temporary-");
  const bound = await bindDirectory(fixture.parent);
  t.after(() => bound.handle.close());
  const file = path.join(fixture.parent, "summary.json");
  await assert.rejects(() => writeJsonStable(bound, "summary.json", { value: 1n }), TypeError);
  assert.deepEqual(await readdir(fixture.parent), []);
  assert.notEqual(await writeJsonStable(bound, "summary.json", { value: 1 }), null);
  assert.equal(await writeJsonStable(bound, "summary.json", { value: 1 }), null);
  await assert.rejects(() => writeJsonStable(bound, "summary.json", { value: 2 }), /non-identical summary\.json/);
  assert.deepEqual(await readdir(fixture.parent), ["summary.json"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { value: 1 });
});

test("a bound output refuses a replaced file, a replaced directory, and a link", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-bound-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "fixture-009-bound-outside-"));
  t.after(() => cleanupSymlinkFixture({ outside }));
  const directory = path.join(fixture.parent, "bound");
  const moved = path.join(fixture.parent, "moved");
  const file = path.join(directory, "kept.json");
  await mkdir(directory);
  const bound = await bindDirectory(directory);
  t.after(() => bound.handle.close());
  const written = [{ name: "kept.json", identity: await writeJsonStable(bound, "kept.json", { kept: true }) }];
  await assertBound(bound, written);
  // The replacement exists before the original goes, so the file system
  // cannot hand it the original's freed inode number.
  const sibling = path.join(directory, "replacement.json");
  await writeFile(sibling, await readFile(file));
  await rename(sibling, file);
  await assert.rejects(() => assertBound(bound, written), /changed during the run/);
  await rename(directory, moved);
  await mkdir(directory);
  await assert.rejects(() => assertBound(bound), /changed during the run/);
  await rm(directory, { recursive: true });
  await symlink(outside, directory, "junction");
  await assert.rejects(() => assertBound(bound), /changed during the run/);
  // A write after the swap still lands in the directory that was bound.
  await writeJsonStable(bound, "late.json", { late: true });
  assert.deepEqual(await readdir(outside), []);
  await access(path.join(moved, "late.json"));
});

test("run and analysis refuse output reached through a symbolic link", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-redirect-");
  const outside = await mkdtemp(path.join(os.tmpdir(), "fixture-009-outside-"));
  const junction = path.join(fixture.parent, "redirected");
  t.after(() => cleanupSymlinkFixture({ junction, outside }));
  await symlink(outside, junction, "junction");
  await assert.rejects(
    () => executeFixture009({ profile: "smoke", output: path.join(junction, "run") }),
    /symbolic-link|outside the repository/,
  );
  assert.deepEqual(await readdir(outside), []);
  await executeFixture009({ profile: "smoke", output: fixture.output });
  await symlink(outside, path.join(fixture.output, "analysis"), "junction");
  await assert.rejects(() => analyzeFixture009(fixture.output), /symbolic-link|outside the repository/);
  assert.deepEqual(await readdir(outside), []);
});

test("an existing output directory is never overwritten", async (t) => {
  const { fixture } = await smokeRun(t, "fixture-009-existing-");
  await assert.rejects(() => executeFixture009({ profile: "smoke", output: fixture.output }), /EEXIST/);
});

test("the receipt records the action the caller invoked", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-command-");
  const execution = await main(["node", "runner.mjs", "run", "--profile", "smoke", "--output", fixture.output], {});
  assert.equal(execution.run.execution_receipt.command, "run");
  assert.equal(execution.run.profile, "smoke");
});

test("source-only fixture refuses container execution before writing output", async (t) => {
  const fixture = await scratchOutput(t, "fixture-009-container-");
  const environment = releaseEnvironment("fixture-009");
  await assert.rejects(
    () => executeFixture009({ profile: "smoke", output: fixture.output, executionEnvironment: environment }),
    /source only/,
  );
  await assert.rejects(() => access(fixture.output), /ENOENT/);
  await assert.rejects(
    () => main(["node", "runner.mjs", "prepare", "--profile", "smoke"], environment),
    /source only/,
  );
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

test("the CLI error text lists the refusal and every removal failure", () => {
  const refusal = new Error("Fixture 009 output path changed during the run.");
  const removal = Object.assign(new Error("injected ledger removal failure"), { code: "EIO", path: "/run/raw-events.jsonl" });
  const text = formatFixture009Error(new AggregateError([refusal, removal], "Fixture 009 could not remove the files of a refused step."));
  for (const part of [
    "could not remove the files of a refused step",
    "error 1 of 2:",
    "changed during the run",
    "error 2 of 2:",
    "injected ledger removal failure",
    "code: EIO",
    "path: /run/raw-events.jsonl",
  ]) assert.ok(text.includes(part), part);
  assert.equal(formatFixture009Error(refusal), refusal.stack);
});
