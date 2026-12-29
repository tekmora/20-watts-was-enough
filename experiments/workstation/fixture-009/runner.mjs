// Fixture 009 track T4 smoke runner: renders operator-shift episodes, runs
// one shared cross-correlation delay estimate per episode through three arms,
// writes a hash-chained raw ledger, and recomputes every diagnostic check from
// that ledger. Source execution only; every output carries NO_RESULT.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, opendir, stat, unlink } from "node:fs/promises";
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
  calibrationReceiptS,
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
// wider numbers. With the run record's event count it also binds the ledger
// read: that many lines of this bound, each with a carriage return and a line
// feed. Analysis streams the ledger in chunks of LEDGER_CHUNK_BYTES.
const MAXIMUM_LEDGER_LINE_BYTES = 2048;
const LEDGER_CHUNK_BYTES = 65536;
const MAXIMUM_JSON_BYTES = 1048576;
// The development run needs 26,611,200 correlation products (four seeds); the
// run bound allows about forty times that. Each seed's own memory and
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

// O_NONBLOCK lets the open of a FIFO return, and the descriptor check below looks
// for a regular file. O_NOFOLLOW makes the open of a symbolic link fail with ELOOP.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const ROOT_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;
const DESCRIPTORS = "/proc/self/fd";
const CHANGE_FIELDS = Object.freeze(["dev", "ino", "size", "mtimeMs", "ctimeMs"]);

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;

// Node 26.13 has no openat-style call. On Linux a path through
// /proc/self/fd/<fd>/ resolves inside the directory that descriptor holds,
// whatever later happens to that directory's path. File operations below the
// repository root use such names; the root itself is opened by path. Where
// /proc/self/fd is absent, run and analysis are refused. The tests cover that
// refusal, the ledger write and its removal, not every other operation.
// Test: "run and analysis refuse by name where /proc/self/fd is absent"
// Test: "a parent swapped to a link during the ledger write leaves no file outside the repository"
const descriptorEntry = (handle, name) => `${DESCRIPTORS}/${handle.fd}/${name}`;
const NO_DESCRIPTOR_BINDING = "Fixture 009 binds every file to a verified directory descriptor through "
  + "/proc/self/fd, which this platform lacks; every Fixture 009 command is refused.";

async function assertDescriptorBinding(handle) {
  const refusal = (cause) => new Error(NO_DESCRIPTOR_BINDING, { cause });
  let entry;
  try {
    entry = await stat(`${DESCRIPTORS}/${handle.fd}`);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw refusal(error);
    throw error;
  }
  if (!sameFile(entry, await handle.stat())) throw refusal();
}

// Runs body with a bound directory and closes its descriptor on every path.
async function withBound(binding, body) {
  const bound = await binding;
  try {
    return await body(bound);
  } finally {
    await bound.handle.close();
  }
}

async function boundDirectory(handle, target) {
  try {
    const { dev, ino } = await handle.stat();
    return Object.freeze({ handle, target, identity: Object.freeze({ dev, ino }) });
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function directoryRefusal(error) {
  if (error.code !== "ELOOP" && error.code !== "ENOTDIR") return error;
  return new Error("Fixture 009 refuses symbolic-link traversal and non-directory components.", { cause: error });
}

// POSIX has no call that creates a directory and returns its descriptor, so
// another directory can be put in its place between mkdir and open. A fresh
// run directory must therefore be empty, owned by this process's user and
// closed to group and others, as mkdir(0o700) leaves it: a directory planted
// by any other user is refused. A process of the same user can plant a
// matching one; such a process can also edit this runner, so the runner does
// not claim to stop it.
// Test: "a fresh run directory must be empty, owned by this user and closed to others"
// Test: "a fresh run directory replaced between its creation and its opening is refused"
export function assertFreshDirectory(information, firstEntry, uid) {
  if (information.uid !== uid || (information.mode & 0o077) !== 0 || firstEntry !== null) {
    throw new Error("Fixture 009 refuses a run directory it did not create.");
  }
}

const trustedOwner = (owner, uid) => owner === uid || owner === 0;

// Renaming an entry needs write permission on the directory that holds it,
// so only users who can write that directory can move the entry. A holder
// must belong to this process's user or root and be closed to group and
// other writes, unless it is sticky and the entry belongs to one of them:
// in a sticky directory nobody else can rename an entry they do not own.
// entry is null when the holder is checked before its entry exists. POSIX
// ACLs are not read. Processes of this user stay trusted; they can also
// edit this runner.
export function assertRenameGuarded(holder, entry, uid) {
  const othersWrite = (holder.mode & 0o022) !== 0;
  const sticky = (holder.mode & 0o1000) !== 0;
  if (
    !trustedOwner(holder.uid, uid)
    || (othersWrite && !sticky)
    || (othersWrite && entry !== null && !trustedOwner(entry.uid, uid))
  ) throw new Error("Fixture 009 refuses a path that another user could rename.");
}

// The directories above the repository root are named by path: they are the
// anchors every walk starts from. Each one, with the entry below it on the
// way to the root, must pass the rename guard. The loop runs once per
// component of the root's path.
async function assertRepositoryRenameGuarded(uid) {
  const depth = repositoryRoot.split(path.sep).filter(Boolean).length;
  let entry = repositoryRoot;
  for (let index = 0; index < depth; index += 1) {
    assertRenameGuarded(await lstat(path.dirname(entry)), await lstat(entry), uid);
    entry = path.dirname(entry);
  }
}

// Reads at most one entry, so a planted directory of any size costs one read.
async function firstEntryOf(directory) {
  const listing = await opendir(descriptorEntry(directory.handle, "."));
  try {
    return await listing.read();
  } finally {
    await listing.close();
  }
}

async function assertFresh(bound) {
  try {
    assertFreshDirectory(await bound.handle.stat(), await firstEntryOf(bound), process.getuid());
  } catch (error) {
    await bound.handle.close();
    throw error;
  }
}

// Opens component inside parent through parent's descriptor. With create, a
// missing component is made there first; with fresh, it must not exist yet
// and the directory opened must be the one this call made. Every binding goes
// through here. The rename guard sees parent a second time with its opened
// entry, for the sticky case. The first check comes before anything is made in
// parent, so a run below a directory that other users can write, and that is
// not sticky, is refused. The tests do not cover the second check.
// Test: "a fresh run directory replaced between its creation and its opening is refused"
// Test: "the rename guard admits only holders no other user can write"
// Test: "a run below a directory other users can write is refused before it writes"
async function bindChild(parent, component, { create = false, fresh = false } = {}) {
  const uid = process.getuid();
  const holder = await parent.handle.stat();
  assertRenameGuarded(holder, null, uid);
  const entry = descriptorEntry(parent.handle, component);
  let handle;
  try {
    if (create && fresh) await mkdir(entry, 0o700);
    else if (create) await ensureDirectory(entry);
    handle = await open(entry, DIRECTORY_FLAGS);
  } catch (error) {
    throw directoryRefusal(error);
  }
  const bound = await boundDirectory(handle, path.join(parent.target, component));
  try {
    assertRenameGuarded(holder, await bound.handle.stat(), uid);
  } catch (error) {
    await bound.handle.close();
    throw error;
  }
  if (fresh) await assertFresh(bound);
  return bound;
}

// Binds target below the repository root: the root is opened by path and
// checked for descriptor binding, then each component through its parent's
// descriptor, each holder passing the rename guard in bindChild.
// Intermediate descriptors are closed; the caller closes the returned one.
export async function bindDirectory(target, { create = false, fresh = false } = {}) {
  if (!isInside(repositoryRoot, target)) throw new Error("Fixture 009 refuses a path outside the repository.");
  const components = path.relative(repositoryRoot, target).split(path.sep).filter(Boolean);
  const uid = process.getuid();
  await assertRepositoryRenameGuarded(uid);
  let current = await boundDirectory(await open(repositoryRoot, ROOT_FLAGS), repositoryRoot);
  try {
    await assertDescriptorBinding(current.handle);
    for (const [index, component] of components.entries()) {
      const last = index === components.length - 1;
      const parent = current;
      current = await bindChild(parent, component, { create, fresh: fresh && last });
      await parent.handle.close();
    }
    return current;
  } catch (error) {
    await current.handle.close();
    throw error;
  }
}

// Walks the path again and requires the directory bound at the start: a
// directory renamed away keeps its descriptor, so this is where that is
// refused. Every written file must still be the inode that was written; the
// test covers one written file.
// Test: "a bound output refuses a replaced file, a replaced directory, and a link"
export async function assertBound(bound, written = []) {
  const changed = (cause) => new Error("Fixture 009 output path changed during the run.", { cause });
  let again;
  try {
    again = await bindDirectory(bound.target);
  } catch (error) {
    throw changed(error);
  }
  await again.handle.close();
  if (!sameFile(again.identity, bound.identity)) throw changed();
  for (const { name, identity } of written) {
    if (identity === null) continue;
    const information = await lstat(descriptorEntry(bound.handle, name));
    if (!information.isFile() || !sameFile(information, identity)) throw changed();
  }
}

// A same-size rewrite still moves mtime or ctime, so equal sizes alone do not
// pass: the descriptor's identity and times must not move during the read.
export function assertUnchangedFile(before, after, name) {
  if (CHANGE_FIELDS.some((field) => before[field] !== after[field])) {
    throw new Error(`Fixture 009 ${name} changed while it was read.`);
  }
}

// Opens name inside a bound directory and checks the opened descriptor: it
// must be a regular file, still named by that entry.
async function openRegularFile(directory, name) {
  const file = descriptorEntry(directory.handle, name);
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
async function readBoundedText(directory, name, maximumBytes) {
  const { handle, information } = await openRegularFile(directory, name);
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

async function loadJson(directory, name) {
  return JSON.parse(await readBoundedText(directory, name, MAXIMUM_JSON_BYTES));
}

// Reads one repository input through its bound directory.
function loadInputJson(file) {
  return withBound(bindDirectory(path.dirname(file)), (directory) => loadJson(directory, path.basename(file)));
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
  const [config, seedDocument] = await Promise.all([loadInputJson(configPath), loadInputJson(seedsPath)]);
  validateFixture009Config(config);
  if (config.profile !== profile) throw new Error("Fixture 009 configuration profile disagrees with the request.");
  if (!validSeedDocument(seedDocument)) throw new Error("Fixture 009 development seed pack is invalid.");
  const seeds = profile === "smoke" ? seedDocument.seeds.slice(0, 2) : seedDocument.seeds;
  const events = fixture009EventCount(seeds.length, config.opportunities_per_seed);
  fixture009RunProducts(seeds.length, config);
  return { config, configPath, seeds, seedsPath, events };
}

// True when target is root or lies below it. Only ".." itself or a first
// component ".." followed by a separator leaves root; a child whose name just
// begins with two dots, such as "..scratch", stays inside.
export function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (
    relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function outputPath(value) {
  const resolved = path.resolve(repositoryRoot, value);
  if (resolved === repositoryRoot || !isInside(repositoryRoot, resolved)) {
    throw new Error("Fixture 009 output must stay inside the repository.");
  }
  return resolved;
}

async function ensureDirectory(current) {
  try {
    await mkdir(current);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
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
// the handle; returns the written inode for assertBound.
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
// private name is removed on every path, failure included. Every name lies in
// the bound directory. The published name is recorded in written as soon as
// its link succeeds, so a refused step removes it even when the private name
// cannot be removed. Returns the published inode, or null when an identical
// file already stood there; that file is not this step's and is not recorded.
// The tests cover the cleanup, not the sync, the null case or the returned inode.
// Test: "a JSON write that fails leaves no temporary file, and a retry publishes"
// Test: "a run record whose private name cannot be removed goes with its refused run"
export async function writeJsonStable(directory, name, value, written = []) {
  const temporary = descriptorEntry(directory.handle, `${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    const identity = await writeSynced(handle, value);
    try {
      await link(temporary, descriptorEntry(directory.handle, name));
      written.push({ name, identity });
      return identity;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (canonical(await loadJson(directory, name)) !== canonical(value)) {
        throw new Error(`Refusing to replace non-identical ${name}.`, { cause: error });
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

async function writeLedger(directory, inputs, runId, written) {
  const chain = { sequence: 0, previousHash: null };
  const handle = await open(descriptorEntry(directory.handle, "raw-events.jsonl"), "wx", 0o600);
  try {
    // Recorded before the first write, so removeWritten knows a partial ledger.
    const { dev, ino } = await handle.stat();
    const identity = Object.freeze({ dev, ino });
    written.push({ name: "raw-events.jsonl", identity });
    for (const seed of inputs.seeds) {
      const episodes = generateOperatorShiftEpisodes({ seed, config: inputs.config });
      for (const episode of episodes) {
        await writeFully(handle, episodeLines({ runId, chain, episode, config: inputs.config }));
      }
    }
    await handle.sync();
    return { chain, identity };
  } finally {
    await handle.close();
  }
}

function runIdentity(source) {
  return Object.fromEntries(IDENTITY_KEYS.map((key) => [key, source[key]]));
}

// The run id hashes the identity fields only, so a record and its ledger agree
// on it whatever else the record carries.
export function fixture009RunId(record) {
  return sha256Hex(canonical(runIdentity(record)));
}

function repositoryRelative(file) {
  return path.relative(repositoryRoot, file).replaceAll("\\", "/");
}

function frozenRunIdentity(profile, inputs) {
  return runIdentity({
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
}

// Removes the files a refused step created, through the directory's
// descriptor, which still reaches a directory moved out of the repository
// during the step. The inode is compared before the unlink; no test covers a
// name that holds another file. written holds at most the two files one step
// publishes. Every entry is attempted, so one failed removal does not keep the
// others; the failures are returned together. The test sees an attempt for each
// file, not the full list of failures.
// Test: "a refused run tries to remove every file it wrote and reports each failure"
async function removeWritten(directory, written) {
  const failures = [];
  for (const { name, identity } of written) {
    if (identity === null) continue;
    const entry = descriptorEntry(directory.handle, name);
    try {
      const information = await lstat(entry);
      // eslint-disable-next-line fs-safety/check-then-use -- Rollback must compare the directory entry with the published inode before unlinking it.
      if (information.isFile() && sameFile(information, identity)) await unlink(entry);
    } catch (error) {
      if (error.code !== "ENOENT") failures.push(error);
    }
  }
  return failures;
}

// Runs one publishing step; when it fails, the files it recorded in written
// are removed before the failure is passed on, with every removal failure.
// keep is asked first: when it answers true, the step's files stay and only
// the failure is passed on.
async function publishOrRemove(directory, publish, keep = async () => false) {
  const written = [];
  try {
    return await publish(written);
  } catch (error) {
    if (await keep()) throw error;
    const failures = await removeWritten(directory, written);
    if (failures.length > 0) {
      throw new AggregateError([error, ...failures], "Fixture 009 could not remove the files of a refused step.", { cause: error });
    }
    throw error;
  }
}

// Writes the ledger and the run record into the bound run directory, then
// requires the directory and both files to still be the ones written; a
// refused run attempts to remove both. The tests do not cover a replaced file here.
// Test: "a run record whose private name cannot be removed goes with its refused run"
// Test: "a parent swapped to a link during the ledger write leaves no file outside the repository"
function publishRun(directory, inputs, identity, executionReceipt) {
  return publishOrRemove(directory, async (written) => {
    const runId = fixture009RunId(identity);
    const ledger = await writeLedger(directory, inputs, runId, written);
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
    await writeJsonStable(directory, "run.json", run, written);
    await assertBound(directory, written);
    return run;
  });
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
  const directory = outputPath(output);
  const identity = frozenRunIdentity(profile, inputs);
  const run = await withBound(
    bindDirectory(directory, { create: true, fresh: true }),
    (bound) => publishRun(bound, inputs, identity, executionReceipt),
  );
  return Object.freeze({ directory, run });
}

// Splits ledger bytes into lines as text.split(/\r?\n/u).filter(Boolean)
// would, one chunk at a time: a line may span chunks, a blank line is dropped
// without being kept, a line whose bytes pass maximumLineBytes is refused,
// and so is a line beyond maximumLines.
// A line feed byte never occurs inside a multi-byte UTF-8 sequence, so each
// line is split from the bytes first and then decoded as strict UTF-8,
// keeping a leading byte order mark so such a line fails to parse. The
// splitter copies what it keeps, so a caller may reuse its chunk buffer.
// The tests use lines far past the byte bound, not one byte past it.
// Test: "the ledger splitter gives the same lines whatever the chunk boundaries"
// Test: "ledger lines split like split-and-filter, and a line beyond the event bound is refused"
// Test: "the ledger splitter keeps a leading byte order mark in its line"
// Test: "analysis refuses a ledger line that starts with a byte order mark"
// Test: "analysis refuses a ledger line above its byte bound before parsing it"
// Test: "smoke analyses and validates the run it published"
export function createFixture009LineSplitter({ maximumLines, maximumLineBytes, onLine }) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let parts = [];
  let pending = 0;
  let emitted = 0;
  const tooLong = () => new Error("Fixture 009 raw ledger line exceeds its byte bound.");
  // One byte of room past the bound holds a carriage return that is dropped.
  function keep(slice) {
    if (slice.length === 0) return;
    pending += slice.length;
    if (pending > maximumLineBytes + 1) throw tooLong();
    parts.push(Buffer.from(slice));
  }
  // A line ended by a line feed drops one carriage return, as /\r?\n/ does.
  function close(ended) {
    let bytes = Buffer.concat(parts, pending);
    parts = [];
    pending = 0;
    if (ended && bytes.length > 0 && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, -1);
    if (bytes.length === 0) return;
    if (bytes.length > maximumLineBytes) throw tooLong();
    if (emitted === maximumLines) throw new Error("Fixture 009 raw ledger exceeds its event bound.");
    emitted += 1;
    onLine(decoder.decode(bytes));
  }
  return Object.freeze({
    // Each pass moves start past one line feed or ends the chunk, so the loop
    // ends within chunk.length passes.
    push(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline === -1) {
          keep(chunk.subarray(start));
          return;
        }
        keep(chunk.subarray(start, newline));
        close(true);
        start = newline + 1;
      }
    },
    end() {
      close(false);
    },
  });
}

export function fixture009LedgerLines(text) {
  const lines = [];
  const splitter = createFixture009LineSplitter({
    maximumLines: MAXIMUM_LEDGER_EVENTS,
    maximumLineBytes: Number.MAX_SAFE_INTEGER,
    onLine: (line) => lines.push(line),
  });
  splitter.push(Buffer.from(text, "utf8"));
  splitter.end();
  return lines;
}

// Streams the ledger: its hash and every line check run chunk by chunk, so
// memory holds one chunk, one open line and the events kept, which the
// splitter caps at maximumEvents. A file larger than maximumEvents lines of
// the line bound is refused by its size. The test covers that refusal, not the
// memory use or the event cap.
// Test: "analysis refuses a ledger padded past its run's byte bound before reading it"
async function readValidatedEvents(directory, maximumEvents) {
  const name = "raw-events.jsonl";
  const maximumBytes = maximumEvents * (MAXIMUM_LEDGER_LINE_BYTES + 2);
  const changed = () => new Error(`Fixture 009 ${name} changed while it was read.`);
  const { handle, information } = await openRegularFile(directory, name);
  try {
    if (information.size > maximumBytes) throw new Error(`Fixture 009 ${name} exceeds its ${maximumBytes}-byte bound.`);
    const events = [];
    let previousHash = null;
    const splitter = createFixture009LineSplitter({
      maximumLines: maximumEvents,
      maximumLineBytes: MAXIMUM_LEDGER_LINE_BYTES,
      onLine: (line) => {
        const event = JSON.parse(line);
        assertFixture009Event(event, { previousHash, sequence: events.length });
        previousHash = event.record_sha256;
        events.push(event);
      },
    });
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(LEDGER_CHUNK_BYTES);
    // Every read either adds a byte or ends the file, and a read past the size
    // the file had when opened throws, so the loop ends within size + 1 reads.
    let total = 0;
    while (total <= information.size) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > information.size) throw changed();
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      splitter.push(chunk);
    }
    splitter.end();
    if (total !== information.size) throw changed();
    assertUnchangedFile(information, await handle.stat(), name);
    return { events, previousHash, rawSha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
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
    || run.run_id !== fixture009RunId(run)
    || run.run_id !== raw.events[0]?.run_id
    || run.total_events !== raw.events.length
    || run.terminal_record_sha256 !== raw.previousHash
    || raw.events.some((event) => event.run_id !== run.run_id)
  ) throw new Error("Fixture 009 run metadata disagree with the raw event ledger.");
}

// Event i must be seed i / (opportunities x arms), episode (i / arms) within
// that seed, arm i mod arms: the order writeLedger produces, derived from the
// frozen seeds, configuration and arm list of the run identity. The seed list
// must be free of repeats, as execution requires, or the same deterministic
// episodes would be counted twice.
function assertFrozenPopulation(run, events) {
  if (
    !Array.isArray(run.seeds)
    || !run.seeds.every(isSeed)
    || new Set(run.seeds).size !== run.seeds.length
    || canonical(run.arms) !== canonical(FIXTURE_009_ARMS)
  ) {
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
  assertSharedObservations(events);
  assertFrozenResources(run.config, events);
}

// The fields one episode's observation gives every arm; the decision fields
// (calibration_used, assumed_*, estimated_azimuth_deg, abstained) stay
// arm-specific. eventBody writes these once per episode for all arms.
const SHARED_OBSERVATION_FIELDS = Object.freeze([
  "operator_family",
  "true_operator_version",
  "true_lag_samples",
  "true_azimuth_deg",
  "estimated_lag_samples",
  "sample_rate_hz",
  "decision_s",
  "calibration_receipt_s",
  "samples_per_channel",
  "channels",
  "lag_evaluations",
]);

// Each arm of an episode must have evaluated the same observation, so no arm
// can be scored on another episode's lag while every per-family metric stays
// the same. The order check has already put the arms of one episode next to
// each other, in FIXTURE_009_ARMS order.
function assertSharedObservations(events) {
  const armCount = FIXTURE_009_ARMS.length;
  const differing = events.findIndex((event, index) => {
    const first = events[index - (index % armCount)];
    return SHARED_OBSERVATION_FIELDS.some((field) => event[field] !== first[field]);
  });
  if (differing !== -1) {
    throw new Error(`Fixture 009 raw event ${differing} disagrees with its episode's shared observation.`);
  }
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
  // The generator draws true lags within max_true_lag_samples and the search
  // covers max_lag_samples; a recorded lag past either bound was not produced
  // by this configuration. Both bounds themselves are valid.
  const outside = events.findIndex((event) => (
    Math.abs(event.true_lag_samples) > config.max_true_lag_samples
    || Math.abs(event.estimated_lag_samples) > config.max_lag_samples
  ));
  if (outside !== -1) throw new Error(`Fixture 009 raw event ${outside} records a lag outside its frozen configuration.`);
  // The contract only orders a receipt against the decision, so a late receipt
  // that rounds back onto the decision passes it; the configuration and the
  // episode's family give the one receipt time the renderer writes.
  const mistimed = events.findIndex((event) => (
    event.calibration_receipt_s !== calibrationReceiptS(config, event.operator_family)
  ));
  if (mistimed !== -1) {
    throw new Error(`Fixture 009 raw event ${mistimed} records a calibration receipt time outside its frozen configuration.`);
  }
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

// The ledger may hold at most the events the run record's seeds and
// configuration produce, so analysis keeps no more than that; for a record
// too damaged to name them this throws, and the caller reads the ledger only
// afterwards. assertFrozenPopulation checks the seeds and the order later.
function ledgerEventBound(run) {
  if (!Array.isArray(run?.seeds)) {
    throw new Error("Fixture 009 run identity names an invalid seed list or arm list.");
  }
  validateFixture009Config(run.config);
  return fixture009EventCount(run.seeds.length, run.config.opportunities_per_seed);
}

// Reads the run record, then the ledger it bounds, through the bound run
// directory and requires that directory to still stand at its path once both
// are read. When the caller published the run itself, the record read must be
// that run.
async function analyseBound(
  directory,
  { executionEnvironment = process.env, executionRuntime = process, published = null } = {},
) {
  const run = await loadJson(directory, "run.json");
  const raw = await readValidatedEvents(directory, ledgerEventBound(run));
  await assertBound(directory);
  if (published !== null && canonical(run) !== canonical(published)) {
    throw new Error("Fixture 009 analysed run is not the run this command published.");
  }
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

export function computeFixture009Analysis(output, executionIdentity = {}) {
  return withBound(bindDirectory(outputPath(output)), (directory) => analyseBound(directory, executionIdentity));
}

// True while every binding still leads to the directory bound for it. A walk
// that fails for any reason answers false, so a caller that keeps files only
// on true still fails closed.
async function stillBound(...bindings) {
  try {
    for (const binding of bindings) await assertBound(binding);
    return true;
  } catch {
    return false;
  }
}

// The analysis directory is made through the run directory's descriptor, so it
// can only lie inside the run directory that was read. The summary and then the
// run directory are checked while the analysis directory is held.
async function publishSummary(run, summary) {
  await withBound(bindChild(run, "analysis", { create: true }), (analysis) => publishOrRemove(
    analysis,
    async (written) => {
      // The summary is recorded only once its private name is gone: an
      // identical summary can be accepted by another analysis of the same run,
      // so a complete summary stays when only the private name's removal fails.
      // run.json is recorded as soon as it is linked, because a fresh run
      // directory has a single writer and its ledger goes with a refused run.
  // The test covers the summary that stays, not when either file is recorded.
      // Test: "a summary whose private name cannot be removed stays for the analyses that accepted it"
      written.push({ name: "summary.json", identity: await writeJsonStable(analysis, "summary.json", summary) });
      await assertBound(analysis, written);
      await assertBound(run);
    },
    // A refused step keeps a complete summary while the run and analysis paths
    // still lead to the directories bound here: the summary lies inside the
    // repository, and another analysis of the same run may already have
    // accepted it. A move, or a walk that fails, removes it. The tests do not
  // tell the two paths apart.
    // Test: "a summary stays when a final check fails while both paths still hold"
    // Test: "a run directory moved out of the repository while its summary is published keeps no summary there"
    () => stillBound(analysis, run),
  ));
}

export async function analyzeFixture009(output, executionIdentity = {}) {
  // The run directory analysed must still stand at its path before the
  // summary is published into it, and after.
  const summary = await withBound(bindDirectory(outputPath(output)), async (run) => {
    const computed = await analyseBound(run, executionIdentity);
    await assertBound(run);
    await publishSummary(run, computed);
    return computed;
  });
  if (summary.decision !== "diagnostic-pass") throw new Error("Fixture 009 diagnostic rejection checks failed.");
  return summary;
}

// The state of each file validation reads, taken through its directory's
// descriptor. A write moves ctime and a replacement moves the inode, so equal
// states before the first read and after the comparison mean no file
// changed at any point in between, after its own read included.
function fileStates(entries) {
  return Promise.all(entries.map(async ([directory, name]) => {
    const information = await lstat(descriptorEntry(directory.handle, name));
    if (!information.isFile()) throw new Error(`Fixture 009 refuses non-regular file ${name}.`);
    return { name, information };
  }));
}

async function assertFilesUnchanged(before, entries) {
  const after = await fileStates(entries);
  before.forEach(({ name, information }, index) => assertUnchangedFile(information, after[index].information, name));
}

async function validateBound(run, executionIdentity) {
  return withBound(bindChild(run, "analysis"), async (analysis) => {
    const files = [[analysis, "summary.json"], [run, "run.json"], [run, "raw-events.jsonl"]];
    const before = await fileStates(files);
    const stored = await loadJson(analysis, "summary.json");
    const expected = await analyseBound(run, executionIdentity);
    await assertBound(analysis);
    if (canonical(expected) !== canonical(stored)) {
      throw new Error("Fixture 009 stored analysis is not reproducible from raw events.");
    }
    await assertFilesUnchanged(before, files);
    // Descriptors keep reading a directory that moved, so both paths are
    // walked again after the last file check: a run directory moved during
    // validation is refused, as a fresh validation would refuse it. The test does
  // not tell the two walks apart.
    // Test: "validation refuses a run directory moved after its files were checked"
    await assertBound(analysis);
    await assertBound(run);
    return Object.freeze({ valid: true, run_id: stored.run_id, decision: stored.decision });
  });
}

export function validateFixture009Output(output, executionIdentity = {}) {
  return withBound(bindDirectory(outputPath(output)), (run) => validateBound(run, executionIdentity));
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

// Formats a failure for stderr. An AggregateError from a refused step lists
// the refusal and then every removal failure, each with its code and path
// when the error carries them, so the operator sees why a file stayed. The
// test does not cover the order.
// Test: "the CLI error text lists the refusal and every removal failure"
export function formatFixture009Error(error) {
  const describe = (entry) => [
    entry?.stack ?? String(entry?.message ?? entry),
    ...(entry?.code ? [`code: ${entry.code}`] : []),
    ...(entry?.path ? [`path: ${entry.path}`] : []),
  ].join("\n");
  if (!(error instanceof AggregateError)) return describe(error);
  return [
    describe(error),
    ...error.errors.map((entry, index) => `error ${index + 1} of ${error.errors.length}:\n${describe(entry)}`),
  ].join("\n");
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
  let checked = executionIdentity;
  if (action === "smoke") {
    // Analysis and validation must read the very run this command published.
    const { run } = await executeFixture009(execution);
    checked = { ...executionIdentity, published: run };
    await analyzeFixture009(options.output, checked);
  }
  if (action === "analyze") return analyzeFixture009(options.output, checked);
  return validateFixture009Output(options.output, checked);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
    (error) => {
      process.stderr.write(`${formatFixture009Error(error)}\n`);
      process.exitCode = 1;
    },
  );
}
