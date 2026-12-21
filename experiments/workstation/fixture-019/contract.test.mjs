import assert from "node:assert/strict";
import test from "node:test";

import { canonicalize, sha256Hex } from "../lib/checkpoint-ledger.mjs";
import {
  assertFixture019Record,
  fixture019ScientificPayload,
} from "./contract.mjs";
import { firstDevelopmentSeed, runFixture019Python, workerRequest } from "./test-helpers.mjs";

function recordFor(cell = "base") {
  const event = workerRequest({
    action: "simulate",
    seed: firstDevelopmentSeed,
    split: "development",
    cell,
    replicate: 0,
  });
  const previous = "0".repeat(64);
  const payload = canonicalize(event);
  return {
    ...event,
    integrity: {
      sequence: 0,
      previous_sha256: previous,
      record_sha256: sha256Hex(`${previous}\n${payload}`),
    },
  };
}

test("independent evaluator, identities, and eta-zero boundary satisfy the runtime contract", () => {
  const base = recordFor("base");
  const zero = recordFor("eta-zero");
  assertFixture019Record(base, { sequence: 0, previousHash: "0".repeat(64) });
  assertFixture019Record(zero, { sequence: 0, previousHash: "0".repeat(64) });
  assert.equal(base.checks.independent_evaluator_agreement, true);
  assert.equal(base.checks.balance_and_sale_identities, true);
  assert.equal(zero.checks.eta_zero_boundary, true);
  assert.ok(Math.abs(
    zero.arms["one-pass"].delta_equity - zero.arms["full-fixed-point"].delta_equity,
  ) <= 1e-10);
});

test("runtime contract rejects tampering, unknown fields, invalid seeds, and broken chain links", () => {
  const cases = [];
  const changedLoss = structuredClone(recordFor());
  changedLoss.arms["one-pass"].forecast_loss += 0.01;
  cases.push(changedLoss);
  const unknown = structuredClone(recordFor());
  unknown.oracle_future_state = true;
  cases.push(unknown);
  const invalidSeed = structuredClone(recordFor());
  invalidSeed.seed_uint64 = "18446744073709551616";
  cases.push(invalidSeed);
  const brokenPrevious = structuredClone(recordFor());
  brokenPrevious.integrity.previous_sha256 = "a".repeat(64);
  cases.push(brokenPrevious);
  for (const value of cases) {
    assert.throws(
      () => assertFixture019Record(value, { sequence: 0, previousHash: "0".repeat(64) }),
      /Fixture 019/,
    );
  }
});

test("scientific payload strips only the integrity envelope", () => {
  const record = recordFor();
  const payload = fixture019ScientificPayload(record);
  assert.equal("integrity" in payload, false);
  assert.equal(payload.world_sha256, record.world_sha256);
  assert.equal(payload.resources.worker_cpu_ns, record.resources.worker_cpu_ns);
});

test("staged fallback always restarts the full funding model", () => {
  const source = String.raw`
import json
from generator import generate_world
from simulator import forecast_arms

world = generate_world("6050310934014137086", 0.35)
disabled = forecast_arms(world, eta=0.1, funding_enabled=False)
enabled = forecast_arms(world, eta=0.1, funding_enabled=True)
print(json.dumps({
    "fallback_disabled_cell": disabled["staged-liquidation-fallback"],
    "fallback_enabled_cell": enabled["staged-liquidation-fallback"],
    "ordinary_disabled": disabled["full-fixed-point"],
    "ordinary_enabled": enabled["full-fixed-point"],
}, sort_keys=True))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));

  assert.deepEqual(result.fallback_disabled_cell, result.fallback_enabled_cell);
  assert.equal(result.fallback_disabled_cell.funding_triggered, true);
  assert.equal(result.fallback_disabled_cell.funding_call_executed, true);
  assert.equal(result.fallback_disabled_cell.funding_call_count, 1);
  assert.equal(result.fallback_disabled_cell.rounds, 34);
  assert.ok(Math.abs(result.fallback_disabled_cell.delta_equity - 209.46388) < 1e-5);
  assert.equal(result.ordinary_disabled.funding_triggered, false);
  assert.equal(result.ordinary_enabled.funding_triggered, true);
});

const T02_SEED_IDENTITY_FIELDS = Object.freeze([
  "seed_uint64",
  "world_sha256",
  "generated_arrays_sha256",
  "bit_generator",
  "contract_version",
  "protocol",
  "cell",
  "split",
  "replicate",
  "parameters",
  "terminal_status",
  "claim_id",
  "schema",
  "numpy_version",
]);

const T02_BOOLEAN_CHECK_FIELDS = Object.freeze([
  "independent_evaluator_agreement",
  "balance_and_sale_identities",
  "eta_zero_boundary",
  "funding_call_exactly_once",
]);

const T02_DIFFERENCE_CHECK_FIELDS = Object.freeze([
  "independent_max_price_difference",
  "independent_max_liability_difference",
]);

function t02IdentityDigest(record) {
  const identity = Object.fromEntries(
    T02_SEED_IDENTITY_FIELDS.map((field) => [field, record[field]]),
  );
  return sha256Hex(canonicalize(identity));
}

function assertValidT02Checks(checks) {
  assert.deepEqual(
    Object.keys(checks).sort(),
    [...T02_BOOLEAN_CHECK_FIELDS, ...T02_DIFFERENCE_CHECK_FIELDS].sort(),
  );
  for (const field of T02_BOOLEAN_CHECK_FIELDS) {
    assert.equal(checks[field], true, `expected checks.${field} to be true`);
  }
  for (const field of T02_DIFFERENCE_CHECK_FIELDS) {
    const value = checks[field];
    assert.equal(typeof value, "number", `expected checks.${field} to be a number`);
    assert.ok(
      Number.isFinite(value) && value >= 0 && value < 1e-9,
      `expected checks.${field} to be finite and < 1e-9, got ${String(value)}`,
    );
  }
}

test("FM-T01 and FM-T02 validate_seed reject non-ASCII digits while preserving valid ASCII seeds and FM-T02 outputs", () => {
  const source = String.raw`
import json
from generator import validate_seed as validate_t02
from t01_generator import validate_seed as validate_t01

valid = ["0", "1", "18446744073709551615"]
invalid = ["\u0661", "1\u0661", "\uff11", "01", "1\n", "18446744073709551616", "-1", ""]
accepted = {s: [validate_t01(s), validate_t02(s)] for s in valid}
rejected = {}
for idx, bad in enumerate(invalid):
    r01, r02 = False, False
    try:
        validate_t01(bad)
    except ValueError:
        r01 = True
    try:
        validate_t02(bad)
    except ValueError:
        r02 = True
    rejected[str(idx)] = [r01, r02]
print(json.dumps({"accepted": accepted, "rejected": rejected}))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.deepEqual(result.accepted["0"], [0, 0]);
  assert.deepEqual(result.accepted["1"], [1, 1]);
  assert.equal(Object.values(result.rejected).every(([left, right]) => left && right), true);
  assert.throws(() => workerRequest({
    action: "simulate-fm-t01",
    seed: "\u0661",
    split: "development",
    regime: "base",
    replicate: 0,
  }));
  assert.throws(() => workerRequest({
    action: "simulate",
    seed: "\u0661",
    split: "development",
    cell: "base",
    replicate: 0,
  }));
  const validT02 = workerRequest({
    action: "simulate",
    seed: "1",
    split: "development",
    cell: "base",
    replicate: 1,
  });
  assert.equal(
    t02IdentityDigest(validT02),
    "41df9daf333f5430fbd0e4fc8dbd1b05e65465bd44085aa6be2eeb8df65402eb",
  );
  assertValidT02Checks(validT02.checks);
});
