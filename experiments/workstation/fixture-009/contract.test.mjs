import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createAjv } from "../lib/ajv.mjs";
import {
  FIXTURE_009_EVENT_CONTRACT_VERSION,
  FIXTURE_009_EVENT_KEYS,
  assertFixture009Event,
  assertFixture009Record,
  buildFixture009Event,
} from "./contract.mjs";
import { NOMINAL_OPERATOR, SHIFTED_OPERATORS, azimuthDegrees } from "./generator.mjs";

const RECORDED = SHIFTED_OPERATORS[0];
const OTHER = SHIFTED_OPERATORS[1];
const DECISION_S = 1024 / 48000;
const LATE_RECEIPT_S = DECISION_S + 1;
const ABSTENTION = Object.freeze({
  abstained: true,
  calibration_used: false,
  assumed_operator_version: null,
  assumed_spacing_m: null,
  assumed_temperature_c: null,
  estimated_azimuth_deg: null,
});

function azimuth(lagSamples, operator) {
  return azimuthDegrees({
    lagSamples,
    sampleRateHz: 48000,
    spacingM: operator.spacing_m,
    temperatureC: operator.temperature_c,
  });
}

function assumed(operator) {
  return {
    assumed_operator_version: operator.operator_version,
    assumed_spacing_m: operator.spacing_m,
    assumed_temperature_c: operator.temperature_c,
    estimated_azimuth_deg: azimuth(7, operator),
  };
}

function event(overrides = {}) {
  return buildFixture009Event({
    schema: 1,
    contract_version: FIXTURE_009_EVENT_CONTRACT_VERSION,
    artifact: "fixture-009",
    track: "T4",
    run_id: "a".repeat(64),
    sequence: 0,
    seed: 1709,
    episode: 3,
    arm: "calibrated-cross-correlation",
    operator_family: "shifted-recorded",
    true_operator_version: RECORDED.operator_version,
    true_lag_samples: 7,
    true_azimuth_deg: azimuth(7, RECORDED),
    estimated_lag_samples: 7,
    sample_rate_hz: 48000,
    decision_s: DECISION_S,
    calibration_receipt_s: -1,
    calibration_used: true,
    ...assumed(RECORDED),
    abstained: false,
    samples_per_channel: 1024,
    channels: 2,
    lag_evaluations: 81 * 944,
    previous_hash: null,
    ...overrides,
  });
}

test("raw events bind exact content, sequence, and previous hash", () => {
  const first = event();
  assert.equal(assertFixture009Event(first, { previousHash: null, sequence: 0 }), first);
  const second = event({ sequence: 1, previous_hash: first.record_sha256 });
  assert.equal(assertFixture009Record(second, { previousHash: first.record_sha256, sequence: 1 }), second);
  assert.throws(() => assertFixture009Event(second, { previousHash: "b".repeat(64), sequence: 1 }), /hash chain/);
  assert.throws(() => assertFixture009Event(second, { previousHash: first.record_sha256, sequence: 5 }), /not contiguous/);
  assert.equal(Object.keys(first).join(","), FIXTURE_009_EVENT_KEYS.join(","));
});

test("an explicit null predecessor is compared, so a genesis event cannot name one", () => {
  const forged = event({ previous_hash: "c".repeat(64) });
  assert.throws(() => assertFixture009Event(forged, { previousHash: null, sequence: 0 }), /hash chain/);
  assert.equal(assertFixture009Event(forged), forged);
});

test("altered content, unknown fields, and invalid field values are refused", () => {
  const original = event();
  assert.throws(() => assertFixture009Event({ ...original, estimated_lag_samples: 8 }), /hash does not match/);
  assert.throws(() => assertFixture009Event({ ...original, extra: 1 }), /missing or unknown/);
  assert.throws(() => assertFixture009Event(event({ channels: 3 })), /field channels/);
  assert.throws(() => assertFixture009Event(null), /missing or unknown/);
});

test("seed field accepts the unsigned 32-bit bounds and nothing beyond", () => {
  assert.equal(assertFixture009Event(event({ seed: 0 })).seed, 0);
  assert.equal(assertFixture009Event(event({ seed: 0xffff_ffff })).seed, 0xffff_ffff);
  assert.throws(() => assertFixture009Event(event({ seed: 2 ** 32 })), /field seed/);
  assert.throws(() => assertFixture009Event(event({ seed: -1 })), /field seed/);
});

test("a calibration record received after the decision cannot be used", () => {
  assert.throws(
    () => assertFixture009Event(event({ operator_family: "shifted-late-record", calibration_receipt_s: LATE_RECEIPT_S })),
    /received after its decision/,
  );
});

test("abstention and the assumed operator must agree", () => {
  assert.throws(() => assertFixture009Event(event({ abstained: true })), /abstention and assumed operator/);
});

test("assumed operator fields must match the operator registry", () => {
  assert.throws(() => assertFixture009Event(event({ assumed_spacing_m: 0.2 })), /operator registry/);
});

test("stale-operator arm decides with the nominal operator and no calibration", () => {
  assert.throws(() => assertFixture009Event(event({ arm: "stale-operator-point" })), /stale-operator arm/);
  const stale = event({ arm: "stale-operator-point", calibration_used: false, ...assumed(NOMINAL_OPERATOR) });
  assert.equal(assertFixture009Event(stale), stale);
});

test("calibrated arms abstain exactly when no receipted calibration exists", () => {
  assert.throws(() => assertFixture009Event(event({ ...ABSTENTION, calibration_used: true })), /exactly when/);
  assert.throws(() => assertFixture009Event(event(ABSTENTION)), /exactly when/);
  assert.throws(
    () => assertFixture009Event(event({
      operator_family: "shifted-late-record",
      calibration_receipt_s: LATE_RECEIPT_S,
      calibration_used: false,
    })),
    /exactly when/,
  );
  const late = { ...ABSTENTION, operator_family: "shifted-late-record", calibration_receipt_s: LATE_RECEIPT_S };
  assert.equal(assertFixture009Event(event(late)).abstained, true);
  assert.equal(assertFixture009Event(event({ ...late, arm: "operator-qualified" })).arm, "operator-qualified");
});

test("a calibrated decision assumes the recorded operator", () => {
  assert.throws(() => assertFixture009Event(event(assumed(OTHER))), /assume the recorded operator/);
});

test("estimated azimuth must follow the assumed operator exactly", () => {
  const original = event();
  assert.throws(
    () => assertFixture009Event(event({ estimated_azimuth_deg: original.estimated_azimuth_deg + 1e-9 })),
    /estimated azimuth/,
  );
  assert.throws(
    () => assertFixture009Event(event({ estimated_lag_samples: 100, estimated_azimuth_deg: 0 })),
    /estimated azimuth/,
  );
});

test("family, true azimuth, decision time, and receipt time bind to the true operator", () => {
  assert.throws(() => assertFixture009Event(event({ operator_family: "nominal" })), /operator family disagrees with the true operator/);
  assert.throws(() => assertFixture009Event(event({ true_azimuth_deg: 1 })), /true azimuth/);
  assert.throws(() => assertFixture009Event(event({ decision_s: 0.5 })), /decision time/);
  assert.throws(() => assertFixture009Event(event({ calibration_receipt_s: 2 })), /calibration receipt time/);
});

test("output schema accepts contract-valid events and refuses unknown or mistyped fields", async () => {
  const schema = JSON.parse(await readFile(new URL("./output.schema.json", import.meta.url), "utf8"));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, [...FIXTURE_009_EVENT_KEYS]);
  assert.deepEqual(Object.keys(schema.properties), [...FIXTURE_009_EVENT_KEYS]);
  delete schema.$schema;
  const validate = createAjv({ allErrors: true }).compile(schema);
  const stale = event({ arm: "stale-operator-point", calibration_used: false, ...assumed(NOMINAL_OPERATOR) });
  const late = event({ ...ABSTENTION, operator_family: "shifted-late-record", calibration_receipt_s: LATE_RECEIPT_S });
  for (const valid of [event(), stale, late]) {
    assertFixture009Event(valid);
    assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  }
  assert.equal(validate({ ...event(), extra: 1 }), false);
  assert.equal(validate({ ...event(), channels: 1 }), false);
  assert.equal(validate({ ...event(), assumed_operator_version: "pair-unknown" }), false);
});
