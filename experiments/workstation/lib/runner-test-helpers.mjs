import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { canonicalize, sha256Hex } from "./checkpoint-ledger.mjs";

const defaultTemporaryRoot = path.join(process.cwd(), "tmp");

const maxCleanupFixtures = 32;
const maxRejectedOptions = 16;

export function syntheticProcessCounters(overrides = {}) {
  return async () => ({ peak_resident_bytes: 1, current_resident_bytes: 1,
    bytes_read: 0, bytes_written: 0, counter_mode: "synthetic-test-counters", ...overrides });
}

export async function temporaryOutput(prefix) {
  await mkdir(defaultTemporaryRoot, { recursive: true });
  const parent = await mkdtemp(path.join(defaultTemporaryRoot, prefix));
  return Object.freeze({ parent, output: path.join(parent, "run") });
}

export async function cleanup(...fixtures) {
  assert.ok(fixtures.length <= maxCleanupFixtures, `cleanup accepts at most ${maxCleanupFixtures} fixtures`);
  for (const fixture of fixtures) {
    assert.ok(fixture.parent.startsWith(defaultTemporaryRoot));
    await rm(fixture.parent, { recursive: true, force: true });
  }
}

export async function assertResumeMatchesUninterruptedExecution({
  execute,
  resumed,
  complete,
  maxWorkUnits = 7,
  extraChecks = () => {},
}) {
  const resumedOutput = resumed.output;
  const completeOutput = complete.output;
  const partial = await execute({
    profile: "smoke",
    output: resumedOutput,
    maxWorkUnits,
  });
  assert.equal(partial.complete, false);
  extraChecks(partial);
  const finished = await execute({
    profile: "smoke",
    output: resumedOutput,
    resume: true,
  });
  assert.equal(finished.complete, true);
  extraChecks(finished);
  await execute({ profile: "smoke", output: completeOutput });
  assert.equal(
    await readFile(path.join(resumedOutput, "raw-events.jsonl"), "utf8"),
    await readFile(path.join(completeOutput, "raw-events.jsonl"), "utf8"),
  );
  assert.equal(
    await readFile(path.join(resumedOutput, "checkpoint.json"), "utf8"),
    await readFile(path.join(completeOutput, "checkpoint.json"), "utf8"),
  );
}

export async function assertCliExecutionRejections({
  main,
  confirmationPattern,
  rejectedOptions = [["--seeds", "private.json"]],
}) {
  await assert.rejects(
    () => main(["node", "runner.mjs", "confirmation", "--profile", "development"]),
    confirmationPattern,
  );
  await assert.rejects(
    () => main(["node", "runner.mjs", "smoke", "--profile", "smoke"]),
    /requires --output/,
  );
  assert.ok(
    rejectedOptions.length <= maxRejectedOptions,
    `at most ${maxRejectedOptions} rejected options`,
  );
  for (const option of rejectedOptions) {
    await assert.rejects(
      () => main(["node", "runner.mjs", "prepare", "--profile", "smoke", ...option]),
      /Unknown or duplicate/,
    );
  }
}

export async function assertCliOptionRejections(main) {
  await assert.rejects(
    () => main(["node", "runner.mjs", "smoke", "--profile", "smoke"]),
    /requires --output/,
  );
  await assert.rejects(
    () => main(["node", "runner.mjs", "prepare", "--profile", "smoke", "--oracle", "yes"]),
    /Unknown or duplicate/,
  );
}

export function releaseEnvironment(artifact = "fixture-019") {
  return {
    EXPERIMENT_ARTIFACT: artifact,
    EXPERIMENT_IMAGE_NAME: `ghcr.io/tekmora/20-watts-was-enough-${artifact}`,
    EXPERIMENT_IMAGE_VERSION: "v1.2.3",
    EXPERIMENT_SOURCE_REVISION: "a".repeat(40),
    EXPERIMENT_RESULT_AUTHORITY: "NO_RESULT",
    EXPERIMENT_IMAGE_DIGEST: `sha256:${"b".repeat(64)}`,
  };
}

export function releaseIdentityMismatches(environment) {
  return [
    { ...environment, EXPERIMENT_IMAGE_NAME: `${environment.EXPERIMENT_IMAGE_NAME}-other` },
    { ...environment, EXPERIMENT_IMAGE_VERSION: "v1.2.4" },
    { ...environment, EXPERIMENT_SOURCE_REVISION: "c".repeat(40) },
    { ...environment, EXPERIMENT_IMAGE_DIGEST: `sha256:${"d".repeat(64)}` },
  ];
}

export async function assertReleaseExecutionRequiresDigest({
  execute,
  main,
  environment,
  output,
}) {
  await assert.rejects(
    () => execute(),
    /requires EXPERIMENT_IMAGE_DIGEST/u,
  );
  await assert.rejects(
    () => main(
      ["node", "runner.mjs", "prepare", "--profile", "smoke"],
      environment,
    ),
    /requires EXPERIMENT_IMAGE_DIGEST/u,
  );
  await assert.rejects(() => readFile(path.join(output, "run.json")), /ENOENT/u);
}

export async function assertDeterministicSmokeExecution(execute, leftOutput, rightOutput) {
  await execute({ profile: "smoke", output: leftOutput });
  await execute({ profile: "smoke", output: rightOutput });
  assert.equal(
    await readFile(path.join(leftOutput, "raw-events.jsonl"), "utf8"),
    await readFile(path.join(rightOutput, "raw-events.jsonl"), "utf8"),
  );
}

export async function corruptRawEventsFirstRow(
  directory,
  mutate = (record) => {
    record.loss += 0.1;
  },
) {
  const rawPath = path.join(directory, "raw-events.jsonl");
  const rows = (await readFile(rawPath, "utf8")).trimEnd().split("\n");
  const first = JSON.parse(rows[0]);
  mutate(first);
  rows[0] = JSON.stringify(first);
  await writeFile(rawPath, `${rows.join("\n")}\n`);
}

export async function swapJsonlRows(file, indexA = 0, indexB = 1) {
  const rows = (await readFile(file, "utf8")).trimEnd().split("\n");
  if (indexA < 0 || indexB < 0 || indexA >= rows.length || indexB >= rows.length) {
    throw new RangeError("swapJsonlRows index out of range");
  }
  const temp = rows[indexA];
  rows[indexA] = rows[indexB];
  rows[indexB] = temp;
  await writeFile(file, `${rows.join("\n")}\n`);
}

export async function duplicateJsonlRow(file, index = 0) {
  const content = await readFile(file, "utf8");
  const rows = content.trimEnd().split("\n");
  if (index < 0 || index >= rows.length) {
    throw new RangeError("duplicateJsonlRow index out of range");
  }
  await writeFile(file, `${content}${rows[index]}\n`);
}

export async function tearJsonlFile(file, bytes = 1) {
  const raw = await readFile(file, "utf8");
  if (bytes <= 0 || bytes > raw.length) {
    throw new RangeError("tearJsonlFile byte count out of range");
  }
  await writeFile(file, raw.slice(0, -bytes));
}

export function rehashCheckpoint(checkpoint, {
  hash = sha256Hex,
  canonical = canonicalize,
} = {}) {
  const body = { ...checkpoint };
  delete body.checkpoint_sha256;
  checkpoint.checkpoint_sha256 = hash(canonical(body));
  return checkpoint;
}

export async function writeRehashedCheckpoint(checkpointPath, mutateOrCheckpoint, options = {}) {
  let checkpoint;
  if (typeof mutateOrCheckpoint === "function") {
    checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    mutateOrCheckpoint(checkpoint);
  } else {
    checkpoint = mutateOrCheckpoint;
  }
  const rehashed = rehashCheckpoint(checkpoint, options);
  await writeFile(checkpointPath, `${JSON.stringify(rehashed, null, 2)}\n`);
  return rehashed;
}

export async function assertCheckpointSchemaRejections({
  checkpointPath,
  assertRejection,
  mutations = [
    (checkpoint) => { checkpoint.claim_eligible = true; },
    (checkpoint) => { checkpoint.records = String(checkpoint.records); },
  ],
  hash = sha256Hex,
  canonical = canonicalize,
}) {
  const original = JSON.parse(await readFile(checkpointPath, "utf8"));
  for (const mutate of mutations) {
    const checkpoint = structuredClone(original);
    mutate(checkpoint);
    await writeRehashedCheckpoint(checkpointPath, checkpoint, { hash, canonical });
    await assertRejection();
  }
}

export async function cleanupSymlinkFixture({ junction, parent, outside }) {
  if (junction) {
    await unlink(junction).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
  if (parent) await rm(parent, { recursive: true, force: true });
  if (outside) await rm(outside, { recursive: true, force: true });
}
