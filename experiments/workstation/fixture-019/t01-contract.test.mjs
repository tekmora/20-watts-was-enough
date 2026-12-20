import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAjv } from "../lib/ajv.mjs";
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

  const compilableSchema = { ...schema };
  delete compilableSchema.$schema;
  const validateSchema = createAjv({ allErrors: true }).compile(compilableSchema);
  assert.equal(validateSchema(cachedT01Record), true, JSON.stringify(validateSchema.errors));
  assert.equal(validateSchema(cachedT02Record), true, JSON.stringify(validateSchema.errors));
  assert.equal(validateSchema({ ...cachedT01Record, protocol: "FM-T02-forecast" }), false);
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

test("output.schema.json uint64String pattern accepts 0..uint64_max without leading zeros and rejects max+1", async () => {
  const schema = JSON.parse(await readFile(path.join(fixtureRoot, "output.schema.json"), "utf8"));
  const pattern = new RegExp(schema.$defs.uint64String.pattern, "u");
  const accepted = [
    "0",
    "1",
    "42",
    "9999999999999999999",
    "10000000000000000000",
    "17999999999999999999",
    "18446744073709551614",
    "18446744073709551615",
  ];
  const rejected = [
    "18446744073709551616",
    "18446744073709551619",
    "18446744073709551620",
    "18446744073709551700",
    "18446744100000000000",
    "19000000000000000000",
    "20000000000000000000",
    "99999999999999999999",
    "184467440737095516150",
    "00",
    "01",
    "01844674407370955161",
    "",
    "-1",
    "\u0661",
  ];
  for (const valid of accepted) assert.equal(pattern.test(valid), true, `expected valid: ${valid}`);
  for (const invalid of rejected) assert.equal(pattern.test(invalid), false, `expected invalid: ${invalid}`);
  assert.equal(schema.$defs.fmT01Record.properties.seed_uint64.$ref, "#/$defs/uint64String");
  assert.equal(schema.$defs.fmT02Record.properties.seed_uint64.$ref, "#/$defs/uint64String");
});

function scoreArmFromInputs({ estimate, upper_bound, decision_width, tail_count }, truthEs099) {
  const widthLimit = 0.25 * Math.max(Math.abs(estimate), 1e-12);
  const abstained = tail_count < 250 || decision_width > widthLimit;
  const isSafe = !abstained && upper_bound <= 5;
  const false_safe = isSafe && truthEs099 > 5;
  const false_unsafe = !isSafe && truthEs099 <= 5;
  const abs_error = Math.abs(estimate - truthEs099);
  const base = (false_safe ? 100 : 0) + (false_unsafe ? 5 : 0) + Math.min(20, abs_error);
  return {
    estimate,
    upper_bound,
    decision_width,
    tail_count,
    abstained,
    decision: isSafe ? "safe" : "unsafe",
    false_safe,
    false_unsafe,
    abs_error,
    scalar_loss: Math.min(125, base + (abstained ? 2 : 0)),
    score_assignment: abstained ? "abstain-unsafe-fallback-plus-charge" : "ordinary",
  };
}

function buildConcentratedVariant(truthEs099, meanVarianceInputs, overrides = {}) {
  const rec = structuredClone(cachedT01Record);
  rec.truth.concentrated.es_099 = truthEs099;
  rec.truth.concentrated.var_099 = Math.min(rec.truth.concentrated.var_099, truthEs099);
  rec.portfolios.concentrated["oracle-es-099"].estimate = truthEs099;
  for (const armName of t01ContractModule.FIXTURE_019_T01_DEPLOYABLE_ARMS) {
    const baseArm = armName === "mean-variance" ? meanVarianceInputs : rec.portfolios.concentrated[armName];
    rec.portfolios.concentrated[armName] = scoreArmFromInputs(baseArm, truthEs099);
  }
  Object.assign(rec.portfolios.concentrated["mean-variance"], overrides);
  return rehash(rec);
}

function buildHardGateVariant() {
  const hardGateRecord = structuredClone(cachedT01Record);
  hardGateRecord.terminal_status = "hard_gate_failed";
  hardGateRecord.checks.independent_es_agreement = false;
  Object.assign(hardGateRecord.portfolios.concentrated["mean-variance"], {
    abstained: false,
    decision: "hard_gate_failed",
    false_safe: true,
    false_unsafe: false,
    scalar_loss: 125,
    score_assignment: "lmax-hard-gate",
  });
  return rehash(hardGateRecord);
}

test("FM-T01 contract enforces abs_error, false_safe, false_unsafe, and scalar_loss against portfolio truth", () => {
  const validFalseSafeCap = buildConcentratedVariant(6.0, {
    estimate: 30.0, upper_bound: 4.5, decision_width: 1.0, tail_count: 300,
  });
  assertFixture019T01Record(validFalseSafeCap, { sequence: 0, previousHash: "0".repeat(64) });
  assert.equal(validFalseSafeCap.portfolios.concentrated["mean-variance"].scalar_loss, 120);

  const validAbstainedFalseUnsafe = buildConcentratedVariant(4.5, {
    estimate: 4.0, upper_bound: 4.2, decision_width: 2.0, tail_count: 300,
  });
  assertFixture019T01Record(validAbstainedFalseUnsafe, { sequence: 0, previousHash: "0".repeat(64) });
  assert.equal(validAbstainedFalseUnsafe.portfolios.concentrated["mean-variance"].scalar_loss, 7.5);
  assertFixture019T01Record(buildHardGateVariant(), { sequence: 0, previousHash: "0".repeat(64) });

  const invalidVariants = [
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.2, decision_width: 0.5, tail_count: 300 }, {
      abs_error: 0.6, scalar_loss: 0.6,
    }),
    buildConcentratedVariant(6.0, { estimate: 4.0, upper_bound: 4.5, decision_width: 0.5, tail_count: 300 }, {
      false_safe: false, scalar_loss: 2.0,
    }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 5.5, decision_width: 0.5, tail_count: 300 }, {
      false_unsafe: false, scalar_loss: 0.5,
    }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.2, decision_width: 2.0, tail_count: 300 }, {
      scalar_loss: 5.5,
    }),
    buildConcentratedVariant(6.0, { estimate: 30.0, upper_bound: 4.5, decision_width: 1.0, tail_count: 300 }, {
      scalar_loss: 124.0,
    }),
  ];
  for (const invalid of invalidVariants) {
    assert.throws(
      () => assertFixture019T01Record(invalid, { sequence: 0, previousHash: "0".repeat(64) }),
      /Fixture 019 FM-T01/,
    );
  }
});

test("FM-T01 contract derives required abstention from tail_count and relative width boundaries", () => {
  const validBoundaryCases = [
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 5.0, decision_width: 1.0, tail_count: 250 }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 5.001, decision_width: 1.0, tail_count: 250 }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.0, decision_width: 0.5, tail_count: 249 }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.0, decision_width: 1.0001, tail_count: 250 }),
  ];
  for (const valid of validBoundaryCases) {
    assertFixture019T01Record(valid, { sequence: 0, previousHash: "0".repeat(64) });
  }
  assert.equal(validBoundaryCases[0].portfolios.concentrated["mean-variance"].abstained, false);
  assert.equal(validBoundaryCases[0].portfolios.concentrated["mean-variance"].decision, "safe");
  assert.equal(validBoundaryCases[1].portfolios.concentrated["mean-variance"].abstained, false);
  assert.equal(validBoundaryCases[1].portfolios.concentrated["mean-variance"].decision, "unsafe");
  assert.equal(validBoundaryCases[2].portfolios.concentrated["mean-variance"].abstained, true);
  assert.equal(validBoundaryCases[3].portfolios.concentrated["mean-variance"].abstained, true);

  const mismatchedAbstention = [
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.0, decision_width: 0.5, tail_count: 249 }, {
      abstained: false,
      decision: "safe",
      false_safe: false,
      false_unsafe: false,
      scalar_loss: 0.5,
      score_assignment: "ordinary",
    }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.0, decision_width: 1.0001, tail_count: 250 }, {
      abstained: false,
      decision: "safe",
      false_safe: false,
      false_unsafe: false,
      scalar_loss: 0.5,
      score_assignment: "ordinary",
    }),
    buildConcentratedVariant(4.5, { estimate: 4.0, upper_bound: 4.0, decision_width: 1.0, tail_count: 250 }, {
      abstained: true,
      decision: "unsafe",
      false_safe: false,
      false_unsafe: true,
      scalar_loss: 7.5,
      score_assignment: "abstain-unsafe-fallback-plus-charge",
    }),
  ];
  for (const invalid of mismatchedAbstention) {
    assert.throws(
      () => assertFixture019T01Record(invalid, { sequence: 0, previousHash: "0".repeat(64) }),
      /Fixture 019 FM-T01/,
    );
  }
});
