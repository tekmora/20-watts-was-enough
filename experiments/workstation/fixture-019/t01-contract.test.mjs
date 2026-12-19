import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalize, sha256Hex } from "../lib/checkpoint-ledger.mjs";
import * as contractModule from "./contract.mjs";
import * as t01ContractModule from "./t01-contract.mjs";
import * as tracksModule from "./tracks.mjs";
import { firstDevelopmentSeed, workerRequest } from "./test-helpers.mjs";

const { FIXTURE_019_CONTRACT_VERSION } = contractModule;
const { FIXTURE_019_DISPATCH_CONTRACT_VERSION, assertFixture019AnyRecord } = tracksModule;
const {
  FIXTURE_019_T01_CONTRACT_VERSION,
  assertFixture019T01Record,
  fixture019T01ScientificPayload,
} = t01ContractModule;

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));
const firstT01Seed = "5347053886154556311";

function wrapWithIntegrity(event, sequence = 0, previous = "0".repeat(64)) {
  const payload = canonicalize(event);
  return {
    ...event,
    integrity: {
      sequence,
      previous_sha256: previous,
      record_sha256: sha256Hex(`${previous}\n${payload}`),
    },
  };
}

function rehash(record) {
  const copy = structuredClone(record);
  const payload = canonicalize(fixture019T01ScientificPayload(copy));
  copy.integrity.record_sha256 = sha256Hex(`${copy.integrity.previous_sha256}\n${payload}`);
  return copy;
}

const cachedT01Record = wrapWithIntegrity(workerRequest({
  action: "simulate-fm-t01",
  seed: firstT01Seed,
  split: "development",
  regime: "base",
  replicate: 0,
}));

const cachedT02Record = wrapWithIntegrity(workerRequest({
  action: "simulate",
  seed: firstDevelopmentSeed,
  split: "development",
  cell: "base",
  replicate: 0,
}));

test("valid FM-T01 and FM-T02 records satisfy runtime dispatch and discriminated oneOf schema bindings", async () => {
  const schema = JSON.parse(await readFile(path.join(fixtureRoot, "output.schema.json"), "utf8"));
  const rootValidator = schema["x-runtime-validator"];
  const t02Validator = schema.$defs.fmT02Record["x-runtime-validator"];
  const t01Validator = schema.$defs.fmT01Record["x-runtime-validator"];

  assert.deepEqual(schema.oneOf, [
    { $ref: "#/$defs/fmT02Record" },
    { $ref: "#/$defs/fmT01Record" },
  ]);
  assert.equal(schema.$defs.fmT02Record.properties.protocol.const, "FM-T02-forecast");
  assert.equal(schema.$defs.fmT01Record.properties.protocol.const, "FM-T01-tail");
  assert.equal(rootValidator.module, "tracks.mjs");
  assert.equal(typeof tracksModule[rootValidator.export], "function");
  assert.equal(tracksModule[rootValidator.version_export], FIXTURE_019_DISPATCH_CONTRACT_VERSION);
  assert.equal(rootValidator.contract_version, FIXTURE_019_DISPATCH_CONTRACT_VERSION);
  assert.equal(contractModule[t02Validator.version_export], FIXTURE_019_CONTRACT_VERSION);
  assert.equal(t01ContractModule[t01Validator.version_export], FIXTURE_019_T01_CONTRACT_VERSION);
  assert.equal(t01Validator.contract_version, FIXTURE_019_T01_CONTRACT_VERSION);

  assertFixture019T01Record(cachedT01Record, { sequence: 0, previousHash: "0".repeat(64) });
  assertFixture019AnyRecord(cachedT01Record, { sequence: 0, previousHash: "0".repeat(64) });
  assertFixture019AnyRecord(cachedT02Record, { sequence: 0, previousHash: "0".repeat(64) });
  assert.equal(cachedT01Record.terminal_status, "ok");
  assert.equal(cachedT01Record.checks.independent_es_agreement, true);
});

test("FM-T01 contract refuses key mutations across root and nested objects", () => {
  const mutations = [
    (rec) => { rec.extra_root = 1; },
    (rec) => { delete rec.regime; },
    (rec) => { rec.parameters.extra_param = 1; },
    (rec) => { delete rec.parameters.rho; },
    (rec) => { rec.truth.equal.extra = 0; },
    (rec) => { delete rec.portfolios.concentrated["oracle-es-099"]; },
    (rec) => { rec.portfolios.equal["mean-variance"].extra_metric = 0; },
    (rec) => { delete rec.checks.es_at_least_var; },
    (rec) => { rec.resources.joules = 1; },
    (rec) => { rec.units.carbon = "g"; },
    (rec) => { rec.integrity.extra = "x"; },
  ];
  for (const mutate of mutations) {
    const candidate = structuredClone(cachedT01Record);
    mutate(candidate);
    const target = candidate.integrity ? rehash(candidate) : candidate;
    assert.throws(
      () => assertFixture019T01Record(target, { sequence: 0, previousHash: "0".repeat(64) }),
      /Fixture 019 FM-T01/,
    );
  }
});

test("FM-T01 contract refuses invalid values, oracle decision leakage, and authority violations", () => {
  const mutations = [
    (rec) => { rec.contract_version = "fixture-019.fm-t01-work-unit.v0"; },
    (rec) => { rec.protocol = "FM-T01-wrong"; },
    (rec) => { rec.claim_id = "C-1481"; },
    (rec) => { rec.split = "confirmation"; },
    (rec) => { rec.regime = "transfer-a"; },
    (rec) => { rec.seed_uint64 = "18446744073709551616"; },
    (rec) => { rec.parameters.safety_limit = 6; },
    (rec) => { rec.portfolios.equal["oracle-es-099"].decision = "safe"; },
    (rec) => { rec.portfolios.equal["oracle-es-099"].scalar_loss = 0; },
    (rec) => {
      const arm = rec.portfolios.concentrated["acerbi-tasche-es-099"];
      arm.abstained = true;
      arm.score_assignment = "abstain-unsafe-fallback-plus-charge";
      arm.decision = "safe";
    },
    (rec) => {
      const arm = rec.portfolios.concentrated["mean-variance"];
      arm.score_assignment = "lmax-hard-gate";
      arm.decision = "hard_gate_failed";
      arm.false_safe = true;
      arm.false_unsafe = false;
      arm.scalar_loss = 125;
    },
    (rec) => { rec.checks.independent_es_agreement = false; },
    (rec) => { rec.claim_eligible = true; },
    (rec) => { rec.scientific_result = true; },
    (rec) => { rec.measured_energy_present = true; },
  ];
  for (const mutate of mutations) {
    const candidate = structuredClone(cachedT01Record);
    mutate(candidate);
    const rehashed = rehash(candidate);
    assert.throws(
      () => assertFixture019AnyRecord(rehashed, { sequence: 0, previousHash: "0".repeat(64) }),
      /Fixture 019/,
    );
  }
});

test("FM-T01 contract refuses unhashed payload tampering and broken chain metadata", () => {
  const tamperedLoss = structuredClone(cachedT01Record);
  tamperedLoss.portfolios.concentrated["mean-variance"].scalar_loss += 0.5;
  assert.throws(
    () => assertFixture019T01Record(tamperedLoss, { sequence: 0, previousHash: "0".repeat(64) }),
    /record hash is invalid/,
  );

  const wrongSequence = structuredClone(cachedT01Record);
  assert.throws(
    () => assertFixture019T01Record(wrongSequence, { sequence: 1, previousHash: "0".repeat(64) }),
    /sequence is not contiguous/,
  );

  const wrongPrev = structuredClone(cachedT01Record);
  assert.throws(
    () => assertFixture019T01Record(wrongPrev, { sequence: 0, previousHash: "f".repeat(64) }),
    /previous hash is incorrect/,
  );
});
