// Runtime contract of one hash-chained Fixture 009 track T4 raw event: one
// (episode, arm) localization decision. Checks run in a fixed order (shape,
// fields, hash, chain, semantics) so every rejection names its first cause.
import { createHash } from "node:crypto";

import { canonicalJson } from "../lib/canonical-json.mjs";
import { exactKeys } from "../lib/exact-keys.mjs";
import {
  FIXTURE_009_OPERATORS,
  NOMINAL_OPERATOR,
  OPERATOR_FAMILIES,
  azimuthDegrees,
} from "./generator.mjs";

export const FIXTURE_009_EVENT_CONTRACT_VERSION = "fixture-009.t4-raw-event.v1";
export const FIXTURE_009_ARMS = Object.freeze([
  "stale-operator-point",
  "calibrated-cross-correlation",
  "operator-qualified",
]);
export const FIXTURE_009_EVENT_KEYS = Object.freeze([
  "schema",
  "contract_version",
  "artifact",
  "track",
  "run_id",
  "sequence",
  "seed",
  "episode",
  "arm",
  "operator_family",
  "true_operator_version",
  "true_lag_samples",
  "true_azimuth_deg",
  "estimated_lag_samples",
  "sample_rate_hz",
  "decision_s",
  "calibration_receipt_s",
  "calibration_used",
  "assumed_operator_version",
  "assumed_spacing_m",
  "assumed_temperature_c",
  "estimated_azimuth_deg",
  "abstained",
  "samples_per_channel",
  "channels",
  "lag_evaluations",
  "previous_hash",
  "record_sha256",
]);

const OPERATORS_BY_VERSION = new Map(FIXTURE_009_OPERATORS.map((operator) => [operator.operator_version, operator]));
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

const isDigest = (value) => typeof value === "string" && DIGEST_PATTERN.test(value);
const isBoolean = (value) => typeof value === "boolean";
const isPositiveFinite = (value) => Number.isFinite(value) && value > 0;
const isRegistryVersion = (value) => OPERATORS_BY_VERSION.has(value);
const nullOr = (predicate) => (value) => value === null || predicate(value);
const safeIntegerAtLeast = (minimum) => (value) => Number.isSafeInteger(value) && value >= minimum;
const oneOf = (values) => {
  const allowed = new Set(values);
  return (value) => allowed.has(value);
};

const FIELD_RULES = Object.freeze({
  schema: (value) => value === 1,
  contract_version: (value) => value === FIXTURE_009_EVENT_CONTRACT_VERSION,
  artifact: (value) => value === "fixture-009",
  track: (value) => value === "T4",
  run_id: isDigest,
  sequence: safeIntegerAtLeast(0),
  seed: (value) => Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff,
  episode: safeIntegerAtLeast(0),
  arm: oneOf(FIXTURE_009_ARMS),
  operator_family: oneOf(OPERATOR_FAMILIES),
  true_operator_version: isRegistryVersion,
  true_lag_samples: Number.isSafeInteger,
  true_azimuth_deg: Number.isFinite,
  estimated_lag_samples: Number.isSafeInteger,
  sample_rate_hz: safeIntegerAtLeast(1),
  decision_s: isPositiveFinite,
  calibration_receipt_s: Number.isFinite,
  calibration_used: isBoolean,
  assumed_operator_version: nullOr(isRegistryVersion),
  assumed_spacing_m: nullOr(isPositiveFinite),
  assumed_temperature_c: nullOr(Number.isFinite),
  estimated_azimuth_deg: nullOr(Number.isFinite),
  abstained: isBoolean,
  samples_per_channel: safeIntegerAtLeast(1),
  channels: (value) => value === 2,
  lag_evaluations: safeIntegerAtLeast(1),
  previous_hash: nullOr(isDigest),
  record_sha256: isDigest,
});

const DECISION_FIELDS = Object.freeze([
  "assumed_operator_version",
  "assumed_spacing_m",
  "assumed_temperature_c",
  "estimated_azimuth_deg",
]);

// A lag outside the aperture, or a temperature outside the speed-of-sound
// range, has no azimuth, so it can match no recorded azimuth.
function recomputedAzimuth(lagSamples, sampleRateHz, spacingM, temperatureC) {
  try {
    return azimuthDegrees({ lagSamples, sampleRateHz, spacingM, temperatureC });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function trueAzimuthHolds(record) {
  const operator = OPERATORS_BY_VERSION.get(record.true_operator_version);
  return record.true_azimuth_deg
    === recomputedAzimuth(record.true_lag_samples, record.sample_rate_hz, operator.spacing_m, operator.temperature_c);
}

function assumedOperatorHolds(record) {
  if (record.abstained) return true;
  const operator = OPERATORS_BY_VERSION.get(record.assumed_operator_version);
  return record.assumed_spacing_m === operator.spacing_m && record.assumed_temperature_c === operator.temperature_c;
}

function staleArmHolds(record) {
  return !record.calibration_used
    && !record.abstained
    && record.assumed_operator_version === NOMINAL_OPERATOR.operator_version;
}

function calibratedArmHolds(record) {
  const receipted = record.calibration_receipt_s < record.decision_s;
  return record.calibration_used === receipted && record.abstained === !receipted;
}

function estimatedAzimuthHolds(record) {
  return record.abstained || record.estimated_azimuth_deg === recomputedAzimuth(
    record.estimated_lag_samples,
    record.sample_rate_hz,
    record.assumed_spacing_m,
    record.assumed_temperature_c,
  );
}

const SEMANTIC_RULES = Object.freeze([
  [(record) => (record.operator_family === "nominal") === (record.true_operator_version === NOMINAL_OPERATOR.operator_version),
    "Fixture 009 operator family disagrees with the true operator."],
  [trueAzimuthHolds, "Fixture 009 true azimuth disagrees with the true operator."],
  [(record) => record.decision_s === record.samples_per_channel / record.sample_rate_hz,
    "Fixture 009 decision time disagrees with the capture length."],
  [(record) => (record.operator_family === "shifted-late-record") === (record.calibration_receipt_s >= record.decision_s),
    "Fixture 009 operator family disagrees with the calibration receipt time."],
  [(record) => DECISION_FIELDS.every((key) => (record[key] === null) === record.abstained),
    "Fixture 009 abstention and assumed operator disagree."],
  [assumedOperatorHolds, "Fixture 009 assumed operator disagrees with the operator registry."],
  [(record) => !record.calibration_used || record.calibration_receipt_s < record.decision_s,
    "Fixture 009 event used a calibration record received after its decision."],
  [(record) => record.arm !== "stale-operator-point" || staleArmHolds(record),
    "Fixture 009 stale-operator arm must use the nominal operator without calibration."],
  [(record) => record.arm === "stale-operator-point" || calibratedArmHolds(record),
    "Fixture 009 calibrated arm must abstain exactly when no receipted calibration exists."],
  [(record) => !record.calibration_used || record.assumed_operator_version === record.true_operator_version,
    "Fixture 009 calibrated decision must assume the recorded operator."],
  [estimatedAzimuthHolds, "Fixture 009 estimated azimuth disagrees with the assumed operator."],
]);

export function fixture009RecordHash(body) {
  return createHash("sha256").update(canonicalJson(body, { label: "Fixture 009 event" })).digest("hex");
}

export function buildFixture009Event(body) {
  return Object.freeze({ ...body, record_sha256: fixture009RecordHash(body) });
}

// An omitted (undefined) position skips its check; null is a value: it names
// the genesis predecessor and is compared like any hash.
function assertChainPosition(record, previousHash, sequence) {
  if (sequence !== undefined && record.sequence !== sequence) {
    throw new Error("Fixture 009 event sequence is not contiguous.");
  }
  if (previousHash !== undefined && record.previous_hash !== previousHash) {
    throw new Error("Fixture 009 hash chain is broken.");
  }
}

export function assertFixture009Event(record, { previousHash, sequence } = {}) {
  if (!exactKeys(record, FIXTURE_009_EVENT_KEYS)) {
    throw new Error("Fixture 009 event has missing or unknown fields.");
  }
  const invalidField = FIXTURE_009_EVENT_KEYS.find((key) => !FIELD_RULES[key](record[key]));
  if (invalidField !== undefined) {
    throw new Error(`Fixture 009 event field ${invalidField} violates its runtime contract.`);
  }
  const { record_sha256: digest, ...body } = record;
  if (digest !== fixture009RecordHash(body)) throw new Error("Fixture 009 event hash does not match its content.");
  assertChainPosition(record, previousHash, sequence);
  const broken = SEMANTIC_RULES.find(([holds]) => !holds(record));
  if (broken !== undefined) throw new Error(broken[1]);
  return record;
}

export const assertFixture009Record = assertFixture009Event;
