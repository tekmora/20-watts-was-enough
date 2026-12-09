// Fixture 009 track T4 smoke runner: renders operator-shift episodes, runs
// one shared cross-correlation delay estimate per episode through three arms,
// writes a hash-chained raw ledger, and recomputes every diagnostic check from
// that ledger. Source execution only; every output carries NO_RESULT.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../lib/canonical-json.mjs";
import { exactKeys } from "../lib/exact-keys.mjs";
import {
  assertCurrentExperimentExecutionIdentity,
  assertExperimentExecutionEnvironment,
  createExperimentExecutionReceipt,
} from "../lib/execution-receipt.mjs";
import {
  FIXTURE_009_ARMS,
  FIXTURE_009_EVENT_CONTRACT_VERSION,
  assertFixture009Event,
  buildFixture009Event,
} from "./contract.mjs";
import {
  FIXTURE_009_GENERATOR_VERSION,
  NOMINAL_OPERATOR,
  OPERATOR_FAMILIES,
  azimuthDegrees,
  crossCorrelationLag,
  generateOperatorShiftEpisodes,
  lagEvaluationCount,
  seedCorrelationProducts,
  validateFixture009Config,
} from "./generator.mjs";

export const FIXTURE_009_RUNNER_VERSION = "fixture-009.t4-operator-shift-runner.v1";
export const FIXTURE_009_ANALYSIS_CONTRACT_VERSION = "fixture-009.t4-analysis.v1";
export const FIXTURE_009_THRESHOLDS = Object.freeze({
  minimum_exact_lag_fraction: 0.99,
  minimum_stale_shift_error_deg: 2,
  maximum_receipted_error_deg: 0.5,
});

const ARTIFACT = "fixture-009";
const TRACK = "T4";
const MAXIMUM_LEDGER_EVENTS = 65536;
// The longest smoke ledger line is 928 bytes; the line bound leaves room for
// wider numbers and binds the whole ledger read with the event bound.
const MAXIMUM_LEDGER_LINE_BYTES = 2048;
const MAXIMUM_LEDGER_BYTES = MAXIMUM_LEDGER_EVENTS * MAXIMUM_LEDGER_LINE_BYTES;
const MAXIMUM_JSON_BYTES = 1048576;
// The development run needs 58,724,352 correlation products (four seeds); the
// run bound allows about eighteen times that. Each seed's own memory and
// product bounds are checked by validateFixture009Config.
const MAXIMUM_RUN_CORRELATION_PRODUCTS = 1_073_741_824;
const RUN_AUTHORITY = Object.freeze({
  measurement_semantics: "synthetic-operator-shift-localization",
  measured_energy_present: false,
  claim_eligible: false,
  scientific_result: false,
});
const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(fixtureRoot, "../../..");
const ACTIONS = Object.freeze({
  prepare: Object.freeze({ profile: true, output: false }),
  smoke: Object.freeze({ profile: true, output: true }),
  run: Object.freeze({ profile: true, output: true }),
  analyze: Object.freeze({ profile: false, output: true }),
  validate: Object.freeze({ profile: false, output: true }),
});
const PROFILES = new Set(["smoke", "development"]);
const OPTION_NAMES = new Set(["profile", "output"]);
const IDENTITY_KEYS = Object.freeze([
  "schema",
  "artifact",
  "track",
  "runner_version",
  "generator_version",
  "event_contract_version",
  "profile",
  "config",
  "seeds",
  "arms",
]);

function canonical(value) {
  return canonicalJson(value, { label: "Fixture 009" });
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readOptionPairs(argv) {
  const tokens = argv.slice(3);
  if (tokens.length % 2 !== 0) throw new Error("Fixture 009 options require explicit --name value pairs.");
  const options = {};
  for (let index = 0; index < tokens.length; index += 2) {
    const token = tokens[index];
    const value = tokens[index + 1];
    if (!/^--[a-z][a-z-]*$/u.test(token ?? "") || !value || value.startsWith("--")) {
      throw new Error("Fixture 009 options require explicit --name value pairs.");
    }
    const key = token.slice(2);
    if (!OPTION_NAMES.has(key) || Object.hasOwn(options, key)) {
      throw new Error(`Unknown or duplicate Fixture 009 option --${key}.`);
    }
    options[key] = value;
  }
  return options;
}

function parseOptions(argv) {
  const action = argv[2];
  if (!Object.hasOwn(ACTIONS, action ?? "")) {
    throw new Error("Fixture 009 action must be prepare, smoke, run, analyze, or validate.");
  }
  const accepts = ACTIONS[action];
  const options = readOptionPairs(argv);
  if (accepts.profile && !PROFILES.has(options.profile)) {
    throw new Error(`${action} requires --profile smoke or --profile development.`);
  }
  if (!accepts.profile && options.profile !== undefined) throw new Error(`${action} does not accept --profile.`);
  if (accepts.output && !options.output) throw new Error(`${action} requires --output.`);
  if (!accepts.output && options.output !== undefined) throw new Error(`${action} does not accept --output.`);
  return { action, options };
}

// O_NOFOLLOW refuses a symbolic link as the last component; O_NONBLOCK keeps a
// FIFO from blocking the open, so the descriptor check below can refuse it.
// Where a platform lacks either flag, the descriptor check still decides.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const CHANGE_FIELDS = Object.freeze(["dev", "ino", "size", "mtimeMs", "ctimeMs"]);

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;

// A same-size rewrite still moves mtime or ctime, so equal sizes alone do not
// pass: the descriptor's identity and times must not move during the read.
export function assertUnchangedFile(before, after, name) {
  if (CHANGE_FIELDS.some((field) => before[field] !== after[field])) {
    throw new Error(`Fixture 009 ${name} changed while it was read.`);
  }
}

// Opens first and checks the opened descriptor, so no check can go stale
// before the use: the path must still name that same regular file.
async function openRegularFile(file, name) {
  const refusal = (cause) => new Error(`Fixture 009 refuses non-regular file ${name}.`, { cause });
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
  } catch (error) {
    if (error.code === "ELOOP") throw refusal(error);
    throw error;
  }
  try {
    const information = await handle.stat();
    const entry = await lstat(file);
    if (!information.isFile() || entry.isSymbolicLink() || !sameFile(information, entry)) throw refusal();
    return { handle, information };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Reads a regular file of at most maximumBytes; the loop ends after at most
// size + 1 reads because every read either adds a byte or ends the file.
async function readBoundedText(file, maximumBytes) {
  const name = path.basename(file);
  const { handle, information } = await openRegularFile(file, name);
  try {
    const { size } = information;
    if (size > maximumBytes) throw new Error(`Fixture 009 ${name} exceeds its ${maximumBytes}-byte bound.`);
    const buffer = Buffer.alloc(size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total !== size) throw new Error(`Fixture 009 ${name} changed while it was read.`);
    assertUnchangedFile(information, await handle.stat(), name);
    return buffer.toString("utf8", 0, total);
  } finally {
    await handle.close();
  }
}

async function loadJson(file) {
  return JSON.parse(await readBoundedText(file, MAXIMUM_JSON_BYTES));
}

export function fixture009EventCount(seedCount, opportunitiesPerSeed) {
  const count = seedCount * opportunitiesPerSeed * FIXTURE_009_ARMS.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAXIMUM_LEDGER_EVENTS) {
    throw new Error("Fixture 009 profile exceeds its event bound.");
  }
  return count;
}

export function fixture009RunProducts(seedCount, config) {
  const products = seedCount * seedCorrelationProducts(config);
  if (!Number.isSafeInteger(products) || products > MAXIMUM_RUN_CORRELATION_PRODUCTS) {
    throw new Error("Fixture 009 profile exceeds its correlation bound.");
  }
  return products;
}

const isSeed = (seed) => Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffff_ffff;

function validSeedDocument(document) {
  return exactKeys(document, ["schema", "partition", "seeds"])
    && document.schema === 1
    && document.partition === "development"
    && Array.isArray(document.seeds)
    && document.seeds.length > 0
    && document.seeds.every(isSeed)
    && new Set(document.seeds).size === document.seeds.length;
}

async function profileInputs(profile) {
  const configPath = path.join(fixtureRoot, "configs", `${profile}.json`);
  const seedsPath = path.join(fixtureRoot, "seeds", "development.json");
  const [config, seedDocument] = await Promise.all([loadJson(configPath), loadJson(seedsPath)]);
  validateFixture009Config(config);
  if (config.profile !== profile) throw new Error("Fixture 009 configuration profile disagrees with the request.");
  if (!validSeedDocument(seedDocument)) throw new Error("Fixture 009 development seed pack is invalid.");
  const seeds = profile === "smoke" ? seedDocument.seeds.slice(0, 2) : seedDocument.seeds;
  const events = fixture009EventCount(seeds.length, config.opportunities_per_seed);
  fixture009RunProducts(seeds.length, config);
  return { config, configPath, seeds, seedsPath, events };
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function outputPath(value) {
  const resolved = path.resolve(repositoryRoot, value);
  if (resolved === repositoryRoot || !isInside(repositoryRoot, resolved)) {
    throw new Error("Fixture 009 output must stay inside the repository.");
  }
  return resolved;
}

// Walks the existing components below the repository root: none may be a
// symbolic link, and each must resolve inside the repository. Missing trailing
// components are allowed; the runner creates them beneath verified parents.
async function assertSafeOutputPath(target) {
  const repositoryReal = await realpath(repositoryRoot);
  const components = path.relative(repositoryRoot, target).split(path.sep).filter(Boolean);
  let current = repositoryRoot;
  for (const component of components) {
    current = path.join(current, component);
    let information;
    try {
      information = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (information.isSymbolicLink()) throw new Error("Fixture 009 output refuses symbolic-link traversal.");
    if (!isInside(repositoryReal, await realpath(current))) {
      throw new Error("Fixture 009 output resolves outside the repository.");
    }
  }
}

async function safeOutputPath(value) {
  const resolved = outputPath(value);
  await assertSafeOutputPath(resolved);
  return resolved;
}

async function assertDirectoryEntry(current) {
  const information = await lstat(current);
  if (information.isSymbolicLink() || !information.isDirectory()) {
    throw new Error("Fixture 009 output refuses symbolic-link traversal and non-directory components.");
  }
}

async function ensureDirectory(current) {
  try {
    await mkdir(current);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

// Creates the missing components one at a time, as fixture-020's
// outputDirectory does, and refuses a link or non-directory at each. With
// fresh, the last component must be new: mkdir refuses an existing one.
async function createOutputDirectory(target, { fresh }) {
  const components = path.relative(repositoryRoot, target).split(path.sep).filter(Boolean);
  let current = repositoryRoot;
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    if (fresh && index === components.length - 1) await mkdir(current);
    else await ensureDirectory(current);
    await assertDirectoryEntry(current);
  }
}

// Node has no openat-style call, so a directory cannot be held across later
// path operations. The anchor binds a verified directory to its inode instead:
// its real path must equal its own path below the repository's real path, so
// no component is a link. assertAnchored repeats that test after the work and
// requires every file written there to still be the inode that was written.
export async function anchorDirectory(directory) {
  const relative = path.relative(repositoryRoot, directory);
  const [actual, repositoryReal] = await Promise.all([realpath(directory), realpath(repositoryRoot)]);
  if (actual !== path.join(repositoryReal, relative)) {
    throw new Error("Fixture 009 output does not resolve to its own path.");
  }
  const { dev, ino } = await lstat(directory);
  return Object.freeze({ dev, ino });
}

export async function assertAnchored(directory, anchor, written = []) {
  const changed = () => new Error("Fixture 009 output path changed during the run.");
  if (!sameFile(await anchorDirectory(directory), anchor)) throw changed();
  for (const { file, identity } of written) {
    if (identity === null) continue;
    const information = await lstat(file);
    if (!information.isFile() || !sameFile(information, identity)) throw changed();
  }
}

// Writes the whole buffer; each pass writes at least one byte, so the loop
// runs at most buffer.length times.
export async function writeFully(handle, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!(bytesWritten > 0)) throw new Error("Fixture 009 file write made no progress.");
    offset += bytesWritten;
  }
}

async function removeTemporary(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// Serializes inside the try, so a value that cannot be written still closes
// the handle; returns the written inode for assertAnchored.
async function writeSynced(handle, value) {
  try {
    await writeFully(handle, `${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
    const { dev, ino } = await handle.stat();
    return Object.freeze({ dev, ino });
  } finally {
    await handle.close();
  }
}

// Publishes complete JSON only: the body is written and synced under a private
// name, then hard-linked to the final name, which never replaces a file. The
// private name is removed on every path, failure included. Returns the
// published inode, or null when an identical file already stood there.
export async function writeJsonStable(file, value) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    const identity = await writeSynced(handle, value);
    try {
      await link(temporary, file);
      return identity;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (canonical(await loadJson(file)) !== canonical(value)) {
        throw new Error(`Refusing to replace non-identical ${path.basename(file)}.`, { cause: error });
      }
      return null;
    }
  } finally {
    await removeTemporary(temporary);
  }
}

function assertSourceExecution(environment) {
  if (assertExperimentExecutionEnvironment({ artifact: ARTIFACT, environment }) !== null) {
    throw new Error("Fixture 009 is distributed as source only; container execution is refused.");
  }
}

// The stale arm keeps the nominal operator; both calibrated arms take the
// calibration record only when it was received before the decision.
function armOperator(arm, episode) {
  if (arm === "stale-operator-point") return { calibrationUsed: false, operator: NOMINAL_OPERATOR };
  if (episode.calibration_record.receipt_s < episode.decision_s) {
    return { calibrationUsed: true, operator: episode.calibration_record };
  }
  return { calibrationUsed: false, operator: null };
}

function decisionFields(operator, lagSamples, config) {
  if (operator === null) {
    return {
      assumed_operator_version: null,
      assumed_spacing_m: null,
      assumed_temperature_c: null,
      estimated_azimuth_deg: null,
      abstained: true,
    };
  }
  return {
    assumed_operator_version: operator.operator_version,
    assumed_spacing_m: operator.spacing_m,
    assumed_temperature_c: operator.temperature_c,
    estimated_azimuth_deg: azimuthDegrees({
      lagSamples,
      sampleRateHz: config.sample_rate_hz,
      spacingM: operator.spacing_m,
      temperatureC: operator.temperature_c,
    }),
    abstained: false,
  };
}

function eventBody({ runId, chain, episode, arm, estimate, config }) {
  const { calibrationUsed, operator } = armOperator(arm, episode);
  const decision = decisionFields(operator, estimate.lag, config);
  return {
    schema: 1,
    contract_version: FIXTURE_009_EVENT_CONTRACT_VERSION,
    artifact: ARTIFACT,
    track: TRACK,
    run_id: runId,
    sequence: chain.sequence,
    seed: episode.seed,
    episode: episode.episode,
    arm,
    operator_family: episode.operator_family,
    true_operator_version: episode.true_operator.operator_version,
    true_lag_samples: episode.true_lag_samples,
    true_azimuth_deg: episode.true_azimuth_deg,
    estimated_lag_samples: estimate.lag,
    sample_rate_hz: config.sample_rate_hz,
    decision_s: episode.decision_s,
    calibration_receipt_s: episode.calibration_record.receipt_s,
    calibration_used: calibrationUsed,
    ...decision,
    samples_per_channel: config.samples_per_channel,
    channels: 2,
    lag_evaluations: estimate.evaluations,
    previous_hash: chain.previousHash,
  };
}

function episodeLines({ runId, chain, episode, config }) {
  const estimate = crossCorrelationLag({
    left: episode.left,
    right: episode.right,
    maxLagSamples: config.max_lag_samples,
  });
  const lines = [];
  for (const arm of FIXTURE_009_ARMS) {
    let event;
    try {
      event = buildFixture009Event(eventBody({ runId, chain, episode, arm, estimate, config }));
    } catch (error) {
      throw new Error(`Fixture 009 seed ${episode.seed} episode ${episode.episode} arm ${arm} has no valid decision.`, { cause: error });
    }
    assertFixture009Event(event, { previousHash: chain.previousHash, sequence: chain.sequence });
    lines.push(`${JSON.stringify(event)}\n`);
    chain.previousHash = event.record_sha256;
    chain.sequence += 1;
  }
  return lines.join("");
}

async function writeLedger(rawPath, inputs, runId) {
  const chain = { sequence: 0, previousHash: null };
  const handle = await open(rawPath, "wx", 0o600);
  try {
    for (const seed of inputs.seeds) {
      const episodes = generateOperatorShiftEpisodes({ seed, config: inputs.config });
      for (const episode of episodes) {
        await writeFully(handle, episodeLines({ runId, chain, episode, config: inputs.config }));
      }
    }
    await handle.sync();
    const { dev, ino } = await handle.stat();
    return { chain, identity: Object.freeze({ dev, ino }) };
  } finally {
    await handle.close();
  }
}

function runIdentity(source) {
  return Object.fromEntries(IDENTITY_KEYS.map((key) => [key, source[key]]));
}

function repositoryRelative(file) {
  return path.relative(repositoryRoot, file).replaceAll("\\", "/");
}

export async function executeFixture009({
  profile,
  output,
  command = profile === "smoke" ? "smoke" : "run",
  executionEnvironment = process.env,
  executionRuntime = process,
}) {
  assertSourceExecution(executionEnvironment);
  const inputs = await profileInputs(profile);
  const executionReceipt = createExperimentExecutionReceipt({
    artifact: ARTIFACT,
    command,
    profile,
    environment: executionEnvironment,
    runtime: executionRuntime,
  });
  const directory = await safeOutputPath(output);
  await createOutputDirectory(directory, { fresh: true });
  const anchor = await anchorDirectory(directory);
  const identity = runIdentity({
    schema: 1,
    artifact: ARTIFACT,
    track: TRACK,
    runner_version: FIXTURE_009_RUNNER_VERSION,
    generator_version: FIXTURE_009_GENERATOR_VERSION,
    event_contract_version: FIXTURE_009_EVENT_CONTRACT_VERSION,
    profile,
    config: inputs.config,
    seeds: inputs.seeds,
    arms: FIXTURE_009_ARMS,
  });
  const runId = sha256Hex(canonical(identity));
  const ledgerPath = path.join(directory, "raw-events.jsonl");
  const runPath = path.join(directory, "run.json");
  const ledger = await writeLedger(ledgerPath, inputs, runId);
  const run = {
    ...identity,
    run_id: runId,
    execution_receipt: executionReceipt,
    config_path: repositoryRelative(inputs.configPath),
    seeds_path: repositoryRelative(inputs.seedsPath),
    total_events: ledger.chain.sequence,
    terminal_record_sha256: ledger.chain.previousHash,
    ...RUN_AUTHORITY,
  };
  const runFile = await writeJsonStable(runPath, run);
  await assertAnchored(directory, anchor, [
    { file: ledgerPath, identity: ledger.identity },
    { file: runPath, identity: runFile },
  ]);
  return Object.freeze({ directory, run });
}

// Yields what text.split(/\r?\n/u).filter(Boolean) would, one line at a time,
// and refuses a line beyond the event bound before it is kept, so a ledger of
// line breaks never builds an array of its empty lines. Each pass moves start
// forward by at least one character, so the loop ends within text.length passes.
export function fixture009LedgerLines(text) {
  const lines = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const stop = newline !== -1 && end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (stop > start) {
      if (lines.length === MAXIMUM_LEDGER_EVENTS) throw new Error("Fixture 009 raw ledger exceeds its event bound.");
      lines.push(text.slice(start, stop));
    }
    start = end + 1;
  }
  return lines;
}

async function readValidatedEvents(directory) {
  const text = await readBoundedText(path.join(directory, "raw-events.jsonl"), MAXIMUM_LEDGER_BYTES);
  const lines = fixture009LedgerLines(text);
  const events = [];
  let previousHash = null;
  for (let sequence = 0; sequence < lines.length; sequence += 1) {
    if (Buffer.byteLength(lines[sequence], "utf8") > MAXIMUM_LEDGER_LINE_BYTES) {
      throw new Error("Fixture 009 raw ledger line exceeds its byte bound.");
    }
    const event = JSON.parse(lines[sequence]);
    assertFixture009Event(event, { previousHash, sequence });
    previousHash = event.record_sha256;
    events.push(event);
  }
  return { events, previousHash, rawSha256: sha256Hex(text) };
}

function assertRunAuthority(run) {
  const contradicted = Object.keys(RUN_AUTHORITY).find((key) => run[key] !== RUN_AUTHORITY[key]);
  if (contradicted !== undefined) {
    throw new Error(`Fixture 009 run record field ${contradicted} contradicts its non-result authority.`);
  }
}

function assertRunMatchesLedger(run, raw) {
  if (
    run.artifact !== ARTIFACT
    || run.track !== TRACK
    || run.run_id !== sha256Hex(canonical(runIdentity(run)))
    || run.run_id !== raw.events[0]?.run_id
    || run.total_events !== raw.events.length
    || run.terminal_record_sha256 !== raw.previousHash
    || raw.events.some((event) => event.run_id !== run.run_id)
  ) throw new Error("Fixture 009 run metadata disagree with the raw event ledger.");
}

// Event i must be seed i / (opportunities x arms), episode (i / arms) within
// that seed, arm i mod arms: the order writeLedger produces, derived from the
// frozen seeds, configuration and arm list of the run identity.
function assertFrozenPopulation(run, events) {
  if (!Array.isArray(run.seeds) || !run.seeds.every(isSeed) || canonical(run.arms) !== canonical(FIXTURE_009_ARMS)) {
    throw new Error("Fixture 009 run identity names an invalid seed list or arm list.");
  }
  validateFixture009Config(run.config);
  fixture009RunProducts(run.seeds.length, run.config);
  const armCount = FIXTURE_009_ARMS.length;
  const perSeed = run.config.opportunities_per_seed * armCount;
  if (events.length !== fixture009EventCount(run.seeds.length, run.config.opportunities_per_seed)) {
    throw new Error("Fixture 009 raw ledger does not cover the frozen episode population.");
  }
  const misplaced = events.findIndex((event, index) => (
    event.seed !== run.seeds[Math.floor(index / perSeed)]
    || event.episode !== Math.floor((index % perSeed) / armCount)
    || event.arm !== FIXTURE_009_ARMS[index % armCount]
  ));
  if (misplaced !== -1) throw new Error(`Fixture 009 raw event ${misplaced} breaks the frozen episode order.`);
  assertFrozenResources(run.config, events);
}

// Every arm must have spent exactly the frozen configuration's resources, so
// equal recorded totals cannot hide counters that disagree with the run.
function assertFrozenResources(config, events) {
  const evaluations = lagEvaluationCount(config.samples_per_channel, config.max_lag_samples);
  const drifted = events.findIndex((event) => (
    event.samples_per_channel !== config.samples_per_channel
    || event.sample_rate_hz !== config.sample_rate_hz
    || event.lag_evaluations !== evaluations
  ));
  if (drifted !== -1) throw new Error(`Fixture 009 raw event ${drifted} breaks the frozen resource counters.`);
}

function sumOf(rows, value) {
  return rows.reduce((sum, row) => sum + value(row), 0);
}

function familyMetrics(rows) {
  const decided = rows.filter((row) => !row.abstained);
  const errors = decided.map((row) => Math.abs(row.estimated_azimuth_deg - row.true_azimuth_deg));
  return {
    episodes: rows.length,
    decisions: decided.length,
    abstentions: rows.length - decided.length,
    abstention_rate: rows.length === 0 ? null : (rows.length - decided.length) / rows.length,
    mean_abs_azimuth_error_deg: errors.length === 0 ? null : sumOf(errors, (error) => error) / errors.length,
    max_abs_azimuth_error_deg: errors.length === 0 ? null : errors.reduce((maximum, error) => Math.max(maximum, error), 0),
    exact_lag_episodes: rows.filter((row) => row.estimated_lag_samples === row.true_lag_samples).length,
    samples: sumOf(rows, (row) => row.samples_per_channel * row.channels),
    lag_evaluations: sumOf(rows, (row) => row.lag_evaluations),
    calibration_records_used: rows.filter((row) => row.calibration_used).length,
  };
}

function armMetrics(events, arm) {
  const rows = events.filter((event) => event.arm === arm);
  return {
    all: familyMetrics(rows),
    by_family: Object.fromEntries(OPERATOR_FAMILIES.map((family) => [
      family,
      familyMetrics(rows.filter((row) => row.operator_family === family)),
    ])),
  };
}

const atLeast = (value, bound) => value !== null && value >= bound;
const atMost = (value, bound) => value !== null && value <= bound;

function localizesEveryEpisode(family, thresholds) {
  return family.episodes > 0
    && family.abstention_rate === 0
    && atMost(family.max_abs_azimuth_error_deg, thresholds.maximum_receipted_error_deg);
}

function equalAccounting(stale, calibrated, qualified) {
  return stale.samples === calibrated.samples
    && calibrated.samples === qualified.samples
    && stale.lag_evaluations === calibrated.lag_evaluations
    && calibrated.lag_evaluations === qualified.lag_evaluations
    && calibrated.calibration_records_used === qualified.calibration_records_used;
}

function computeChecks(metrics, thresholds) {
  const stale = metrics["stale-operator-point"];
  const calibrated = metrics["calibrated-cross-correlation"];
  const qualified = metrics["operator-qualified"];
  const late = "shifted-late-record";
  return {
    delay_estimator_recovers_true_lag: FIXTURE_009_ARMS.every((arm) => (
      metrics[arm].all.episodes > 0
      && metrics[arm].all.exact_lag_episodes >= thresholds.minimum_exact_lag_fraction * metrics[arm].all.episodes
    )),
    negative_control_exposes_operator_shift:
      atLeast(stale.by_family["shifted-recorded"].mean_abs_azimuth_error_deg, thresholds.minimum_stale_shift_error_deg)
      && atMost(stale.by_family.nominal.max_abs_azimuth_error_deg, thresholds.maximum_receipted_error_deg),
    calibrated_null_localizes_receipted_operators:
      localizesEveryEpisode(calibrated.by_family.nominal, thresholds)
      && localizesEveryEpisode(calibrated.by_family["shifted-recorded"], thresholds),
    late_calibration_forces_abstention:
      calibrated.by_family[late].abstention_rate === 1 && qualified.by_family[late].abstention_rate === 1,
    complete_mature_null_matches_proposed_composition: canonical(calibrated) === canonical(qualified),
    equal_evidence_accounting: equalAccounting(stale.all, calibrated.all, qualified.all),
  };
}

export async function computeFixture009Analysis(
  output,
  { executionEnvironment = process.env, executionRuntime = process } = {},
) {
  const directory = await safeOutputPath(output);
  const anchor = await anchorDirectory(directory);
  const [run, raw] = await Promise.all([
    loadJson(path.join(directory, "run.json")),
    readValidatedEvents(directory),
  ]);
  await assertAnchored(directory, anchor);
  assertRunAuthority(run);
  assertRunMatchesLedger(run, raw);
  assertFrozenPopulation(run, raw.events);
  assertCurrentExperimentExecutionIdentity(run.execution_receipt, {
    artifact: ARTIFACT,
    profile: run.profile,
    environment: executionEnvironment,
    runtime: executionRuntime,
  });
  const metrics = Object.fromEntries(FIXTURE_009_ARMS.map((arm) => [arm, armMetrics(raw.events, arm)]));
  const checks = computeChecks(metrics, FIXTURE_009_THRESHOLDS);
  return {
    schema: 1,
    artifact: ARTIFACT,
    track: TRACK,
    contract_version: FIXTURE_009_ANALYSIS_CONTRACT_VERSION,
    run_id: run.run_id,
    profile: run.profile,
    raw_events_sha256: raw.rawSha256,
    run_sha256: sha256Hex(canonical(run)),
    thresholds: FIXTURE_009_THRESHOLDS,
    metrics,
    checks,
    decision: Object.values(checks).every(Boolean) ? "diagnostic-pass" : "diagnostic-fail",
    claim_eligible: false,
    scientific_result: false,
    interpretation: "The stale operator must mislocalize shifted episodes, a calibration record received after the decision must force abstention, and the operator-qualified arm must not beat the complete calibrated null.",
  };
}

export async function analyzeFixture009(output, executionIdentity = {}) {
  const directory = await safeOutputPath(output);
  // The run directory analysed must still be the one published into: its
  // anchor is taken before the analysis and checked before and after the write.
  const runAnchor = await anchorDirectory(directory);
  const summary = await computeFixture009Analysis(directory, executionIdentity);
  await assertAnchored(directory, runAnchor);
  const analysisDirectory = await safeOutputPath(path.join(directory, "analysis"));
  await createOutputDirectory(analysisDirectory, { fresh: false });
  const anchor = await anchorDirectory(analysisDirectory);
  const summaryPath = path.join(analysisDirectory, "summary.json");
  const identity = await writeJsonStable(summaryPath, summary);
  await assertAnchored(analysisDirectory, anchor, [{ file: summaryPath, identity }]);
  await assertAnchored(directory, runAnchor);
  if (summary.decision !== "diagnostic-pass") throw new Error("Fixture 009 diagnostic rejection checks failed.");
  return summary;
}

export async function validateFixture009Output(output, executionIdentity = {}) {
  const directory = await safeOutputPath(output);
  const analysisDirectory = await safeOutputPath(path.join(directory, "analysis"));
  const anchor = await anchorDirectory(analysisDirectory);
  const [expected, stored] = await Promise.all([
    computeFixture009Analysis(directory, executionIdentity),
    loadJson(path.join(analysisDirectory, "summary.json")),
  ]);
  await assertAnchored(analysisDirectory, anchor);
  if (canonical(expected) !== canonical(stored)) {
    throw new Error("Fixture 009 stored analysis is not reproducible from raw events.");
  }
  return Object.freeze({ valid: true, run_id: stored.run_id, decision: stored.decision });
}

export async function prepareFixture009(profile) {
  const inputs = await profileInputs(profile);
  return Object.freeze({
    valid: true,
    artifact: ARTIFACT,
    track: TRACK,
    profile,
    seeds: inputs.seeds.length,
    opportunities_per_seed: inputs.config.opportunities_per_seed,
    events: inputs.events,
    measured_energy_required: false,
    claim_eligible: false,
  });
}

export async function main(argv = process.argv, executionEnvironment = process.env, executionRuntime = process) {
  const { action, options } = parseOptions(argv);
  assertSourceExecution(executionEnvironment);
  const executionIdentity = { executionEnvironment, executionRuntime };
  const execution = {
    profile: options.profile,
    output: options.output,
    command: action,
    executionEnvironment,
    executionRuntime,
  };
  if (action === "prepare") return prepareFixture009(options.profile);
  if (action === "run") return executeFixture009(execution);
  if (action === "smoke") {
    await executeFixture009(execution);
    await analyzeFixture009(options.output, executionIdentity);
  }
  if (action === "analyze") return analyzeFixture009(options.output, executionIdentity);
  return validateFixture009Output(options.output, executionIdentity);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error) => {
      process.stderr.write(`${error.stack ?? error.message}\n`);
      process.exitCode = 1;
    },
  );
}
