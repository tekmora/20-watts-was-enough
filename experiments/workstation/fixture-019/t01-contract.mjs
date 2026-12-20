import { canonicalize, sha256Hex } from "../lib/checkpoint-ledger.mjs";
import { exactKeys } from "../lib/exact-keys.mjs";

export const FIXTURE_019_T01_CONTRACT_VERSION = "fixture-019.fm-t01-work-unit.v1";

export const FIXTURE_019_T01_DEPLOYABLE_ARMS = Object.freeze([
  "mean-variance",
  "empirical-var-099",
  "naive-tail-mean-099",
  "acerbi-tasche-es-0975",
  "acerbi-tasche-es-099",
  "gaussian-mc-es-099",
  "scenario-stress",
]);

export const FIXTURE_019_T01_ARMS = Object.freeze([
  ...FIXTURE_019_T01_DEPLOYABLE_ARMS,
  "oracle-es-099",
]);

const ROOT_KEYS = Object.freeze([
  "schema", "contract_version", "artifact", "protocol", "claim_id", "split", "regime",
  "replicate", "seed_uint64", "world_sha256", "generated_arrays_sha256", "numpy_version",
  "bit_generator", "parameters", "truth", "portfolios", "checks", "terminal_status",
  "resources", "units", "claim_eligible", "scientific_result", "measured_energy_present",
  "integrity",
]);

const PARAMETER_KEYS = Object.freeze([
  "channels", "fitting_rows", "evaluation_rows", "bootstrap_resamples", "gaussian_mc_draws",
  "rho", "jump_probability", "pareto_alpha", "pareto_scale", "safety_limit", "l_max",
  "abstention_charge", "tail_count_floor", "relative_width_limit",
  "tail_bootstrap_seed_uint64", "tail_bootstrap_indices_sha256",
  "gaussian_mc_seed_uint64", "gaussian_mc_draws_sha256",
  "generator_version", "estimators_version",
]);

const EXPECTED_PARAMETER_CONSTANTS = Object.freeze({
  channels: 32,
  fitting_rows: 30000,
  evaluation_rows: 100000,
  bootstrap_resamples: 1999,
  gaussian_mc_draws: 100000,
  rho: 0.15,
  jump_probability: 0.005,
  pareto_alpha: 3,
  pareto_scale: 4,
  safety_limit: 5,
  l_max: 125,
  abstention_charge: 2,
  tail_count_floor: 250,
  relative_width_limit: 0.25,
});

const ARM_KEYS = Object.freeze([
  "estimate", "upper_bound", "decision_width", "tail_count", "abstained", "decision",
  "false_safe", "false_unsafe", "abs_error", "scalar_loss", "score_assignment",
]);

const EXPECTED_UNITS = Object.freeze({
  portfolio_loss: "synthetic-loss-unit",
  risk_estimate: "synthetic-loss-unit",
  decision_width: "synthetic-loss-unit",
  scalar_loss: "decision-loss-unit",
  tail_count: "count",
  cpu: "ns",
  wall: "ns",
  memory: "B",
});

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function nonnegative(value) {
  return finite(value) && value >= 0;
}

function isSha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function assertUint64String(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) {
    throw new Error("Fixture 019 FM-T01 seed is not a canonical uint64 decimal string.");
  }
  if (BigInt(value) > 0xffff_ffff_ffff_ffffn) {
    throw new Error("Fixture 019 FM-T01 seed exceeds uint64.");
  }
}

const EXPECTED_IDENTITY_CONSTANTS = Object.freeze({
  schema: 1,
  contract_version: FIXTURE_019_T01_CONTRACT_VERSION,
  artifact: "fixture-019",
  protocol: "FM-T01-tail",
  claim_id: "C-1480",
  split: "development",
  regime: "base",
  bit_generator: "PCG64DXSM",
});

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function nullableFinite(value) {
  return value === null || finite(value);
}

function assertT01Identity(record) {
  assertUint64String(record.seed_uint64);
  for (const [key, expected] of Object.entries(EXPECTED_IDENTITY_CONSTANTS)) {
    if (record[key] !== expected) {
      throw new Error("Fixture 019 FM-T01 record identity is invalid.");
    }
  }
  const checks = [
    Number.isInteger(record.replicate),
    record.replicate >= 0,
    isSha256(record.world_sha256),
    isSha256(record.generated_arrays_sha256),
    nonEmptyString(record.numpy_version),
  ];
  if (!checks.every(Boolean)) throw new Error("Fixture 019 FM-T01 record identity is invalid.");
}

function assertT01Parameters(parameters) {
  if (!exactKeys(parameters, PARAMETER_KEYS)) {
    throw new Error("Fixture 019 FM-T01 parameters have missing or unknown fields.");
  }
  for (const [key, expected] of Object.entries(EXPECTED_PARAMETER_CONSTANTS)) {
    if (parameters[key] !== expected) {
      throw new Error(`Fixture 019 FM-T01 parameter ${key} does not match frozen contract.`);
    }
  }
  assertUint64String(parameters.tail_bootstrap_seed_uint64);
  assertUint64String(parameters.gaussian_mc_seed_uint64);
  const validStrings = isSha256(parameters.tail_bootstrap_indices_sha256)
    && isSha256(parameters.gaussian_mc_draws_sha256)
    && typeof parameters.generator_version === "string"
    && parameters.generator_version.length > 0
    && typeof parameters.estimators_version === "string"
    && parameters.estimators_version.length > 0;
  if (!validStrings) throw new Error("Fixture 019 FM-T01 parameter digests or versions are invalid.");
}

function assertT01TruthPortfolio(entry, terminalStatus) {
  const keys = ["es_0975", "es_099", "var_0975", "var_099"];
  if (!exactKeys(entry, keys)) throw new Error("Fixture 019 FM-T01 truth entry has invalid fields.");
  if (terminalStatus !== "ok") {
    if (keys.some((key) => entry[key] !== null && !finite(entry[key]))) {
      throw new Error("Fixture 019 FM-T01 failed-gate truth must be finite or null.");
    }
    return;
  }
  const coherent = keys.every((key) => finite(entry[key]))
    && entry.es_0975 + 1e-12 >= entry.var_0975
    && entry.es_099 + 1e-12 >= entry.var_099;
  if (!coherent) throw new Error("Fixture 019 FM-T01 truth violates finite or ES>=VaR contract.");
}

function assertT01Truth(truth, terminalStatus) {
  if (!exactKeys(truth, ["equal", "concentrated"])) {
    throw new Error("Fixture 019 FM-T01 truth portfolios are incomplete.");
  }
  assertT01TruthPortfolio(truth.equal, terminalStatus);
  assertT01TruthPortfolio(truth.concentrated, terminalStatus);
}

function assertOracleArm(arm, truthEs099) {
  if (!exactKeys(arm, ARM_KEYS)) throw new Error("Fixture 019 FM-T01 oracle arm has invalid fields.");
  const expectedEstimate = truthEs099;
  const expectedError = truthEs099 === null ? null : 0;
  const checks = [
    arm.estimate === expectedEstimate,
    arm.upper_bound === null,
    arm.decision_width === null,
    Number.isInteger(arm.tail_count),
    arm.tail_count >= 0,
    arm.abstained === false,
    arm.decision === "oracle-excluded",
    arm.false_safe === null,
    arm.false_unsafe === null,
    arm.abs_error === expectedError,
    arm.scalar_loss === null,
    arm.score_assignment === "oracle-ceiling-excluded",
  ];
  if (!checks.every(Boolean)) {
    throw new Error("Fixture 019 FM-T01 oracle arm violates exclusion contract.");
  }
}

function assertHardGateArm(arm, terminalStatus) {
  const checks = [
    terminalStatus === "hard_gate_failed",
    nullableFinite(arm.estimate),
    nullableFinite(arm.upper_bound),
    nullableFinite(arm.decision_width),
    arm.abs_error === null || nonnegative(arm.abs_error),
    arm.abstained === false,
    arm.decision === "hard_gate_failed",
    arm.false_safe === true,
    arm.false_unsafe === false,
    arm.scalar_loss === 125,
  ];
  if (!checks.every(Boolean)) {
    throw new Error("Fixture 019 FM-T01 hard-gate arm violates adverse contract.");
  }
}

const SAFETY_LIMIT = 5;
const L_MAX = 125;
const ABSTENTION_CHARGE = 2;
const TAIL_COUNT_FLOOR = 250;
const RELATIVE_WIDTH_LIMIT = 0.25;
const RELATIVE_TOLERANCE = 1e-12;

function relClose(actual, expected) {
  if (!finite(actual) || !finite(expected)) return false;
  const scale = Math.max(Math.abs(expected), RELATIVE_TOLERANCE);
  return Math.abs(actual - expected) <= RELATIVE_TOLERANCE * scale;
}

function requiredArmAbstention(arm) {
  const widthLimit = RELATIVE_WIDTH_LIMIT * Math.max(Math.abs(arm.estimate), RELATIVE_TOLERANCE);
  return arm.tail_count < TAIL_COUNT_FLOOR || arm.decision_width > widthLimit;
}

function expectedArmDecision(arm, abstained) {
  if (abstained) return "unsafe";
  return arm.upper_bound <= SAFETY_LIMIT ? "safe" : "unsafe";
}

function expectedArmScalarLoss(absError, falseSafe, falseUnsafe, abstained) {
  const penalty = Number(falseSafe) * 100 + Number(falseUnsafe) * 5;
  const charge = Number(abstained) * ABSTENTION_CHARGE;
  return Math.min(L_MAX, penalty + Math.min(20, absError) + charge);
}

function assertOrdinaryOrAbstainedArm(arm, truthEs099) {
  const scalarChecks = [
    finite(truthEs099),
    finite(arm.estimate),
    finite(arm.upper_bound),
    finite(arm.decision_width),
    arm.decision_width >= -RELATIVE_TOLERANCE,
    nonnegative(arm.abs_error),
    finite(arm.scalar_loss),
    arm.scalar_loss >= 0,
    arm.scalar_loss <= L_MAX,
  ];
  if (!scalarChecks.every(Boolean)) {
    throw new Error("Fixture 019 FM-T01 deployable arm violates scoring or decision contract.");
  }
  const shouldAbstain = requiredArmAbstention(arm);
  const decision = expectedArmDecision(arm, shouldAbstain);
  const isSafe = decision === "safe";
  const falseSafe = isSafe && truthEs099 > SAFETY_LIMIT;
  const falseUnsafe = !isSafe && truthEs099 <= SAFETY_LIMIT;
  const absError = Math.abs(arm.estimate - truthEs099);
  const scalarLoss = expectedArmScalarLoss(absError, falseSafe, falseUnsafe, shouldAbstain);
  const assignment = shouldAbstain ? "abstain-unsafe-fallback-plus-charge" : "ordinary";
  const scoringChecks = [
    arm.abstained === shouldAbstain,
    arm.score_assignment === assignment,
    arm.decision === decision,
    arm.false_safe === falseSafe,
    arm.false_unsafe === falseUnsafe,
    relClose(arm.abs_error, absError),
    relClose(arm.scalar_loss, scalarLoss),
  ];
  if (!scoringChecks.every(Boolean)) {
    throw new Error("Fixture 019 FM-T01 deployable arm violates scoring or decision contract.");
  }
}

function assertDeployableArm(arm, truthEs099, terminalStatus) {
  if (!exactKeys(arm, ARM_KEYS)) throw new Error("Fixture 019 FM-T01 arm has missing or unknown fields.");
  const validFlags = Number.isInteger(arm.tail_count)
    && arm.tail_count >= 0
    && typeof arm.abstained === "boolean"
    && typeof arm.false_safe === "boolean"
    && typeof arm.false_unsafe === "boolean"
    && !(arm.false_safe && arm.false_unsafe);
  if (!validFlags) throw new Error("Fixture 019 FM-T01 deployable arm flags are invalid.");
  if (arm.score_assignment === "lmax-hard-gate") {
    assertHardGateArm(arm, terminalStatus);
    return;
  }
  assertOrdinaryOrAbstainedArm(arm, truthEs099);
}

function assertT01Portfolios(portfolios, truth, terminalStatus) {
  if (!exactKeys(portfolios, ["equal", "concentrated"])) {
    throw new Error("Fixture 019 FM-T01 portfolio registry is incomplete.");
  }
  for (const pname of ["equal", "concentrated"]) {
    const group = portfolios[pname];
    if (!exactKeys(group, FIXTURE_019_T01_ARMS)) {
      throw new Error(`Fixture 019 FM-T01 arm registry for ${pname} is incomplete.`);
    }
    const truthEs099 = truth[pname].es_099;
    for (const armName of FIXTURE_019_T01_DEPLOYABLE_ARMS) {
      assertDeployableArm(group[armName], truthEs099, terminalStatus);
    }
    assertOracleArm(group["oracle-es-099"], truthEs099);
  }
}

function assertT01Checks(checks, terminalStatus) {
  const keys = [
    "weights_nonnegative_and_unit_sum",
    "es_at_least_var",
    "finite_estimates",
    "independent_es_agreement",
    "independent_es_max_difference",
  ];
  if (!exactKeys(checks, keys) || !new Set(["ok", "hard_gate_failed"]).has(terminalStatus)) {
    throw new Error("Fixture 019 FM-T01 checks or terminal_status have invalid fields.");
  }
  const bools = [
    checks.weights_nonnegative_and_unit_sum,
    checks.es_at_least_var,
    checks.finite_estimates,
    checks.independent_es_agreement,
  ];
  const diffValid = nonnegative(checks.independent_es_max_difference)
    || (checks.independent_es_max_difference === null && terminalStatus === "hard_gate_failed");
  if (bools.some((val) => typeof val !== "boolean") || !diffValid) {
    throw new Error("Fixture 019 FM-T01 check values are invalid.");
  }
  const allPassed = bools.every(Boolean);
  if (terminalStatus === "ok" && (!allPassed || checks.independent_es_max_difference > 1e-9)) {
    throw new Error("Fixture 019 FM-T01 ok status disagrees with checks.");
  }
}

function assertT01Units(units) {
  if (!exactKeys(units, Object.keys(EXPECTED_UNITS))) {
    throw new Error("Fixture 019 FM-T01 unit registry is incomplete.");
  }
  for (const [key, expected] of Object.entries(EXPECTED_UNITS)) {
    if (units[key] !== expected) {
      throw new Error(`Fixture 019 FM-T01 unit ${key} is invalid.`);
    }
  }
}

function assertT01ResourcesAndUnits(record) {
  const resourceKeys = [
    "worker_cpu_ns", "worker_wall_ns", "worker_peak_rss_bytes", "modeled_energy_j", "measured_energy_j",
  ];
  if (!exactKeys(record.resources, resourceKeys)) {
    throw new Error("Fixture 019 FM-T01 resource or authority boundary is invalid.");
  }
  const rss = record.resources.worker_peak_rss_bytes;
  const checks = [
    nonnegative(record.resources.worker_cpu_ns),
    nonnegative(record.resources.worker_wall_ns),
    rss === null || nonnegative(rss),
    record.resources.modeled_energy_j === null,
    record.resources.measured_energy_j === null,
    record.claim_eligible === false,
    record.scientific_result === false,
    record.measured_energy_present === false,
  ];
  if (!checks.every(Boolean)) {
    throw new Error("Fixture 019 FM-T01 resource or authority boundary is invalid.");
  }
  assertT01Units(record.units);
}

function assertT01Integrity(record, { sequence, previousHash }) {
  const integrity = record.integrity;
  if (!exactKeys(integrity, ["sequence", "previous_sha256", "record_sha256"])) {
    throw new Error("Fixture 019 FM-T01 integrity envelope is invalid.");
  }
  const checks = [
    Number.isInteger(integrity.sequence),
    integrity.sequence >= 0,
    isSha256(integrity.previous_sha256),
    isSha256(integrity.record_sha256),
  ];
  if (!checks.every(Boolean)) throw new Error("Fixture 019 FM-T01 integrity values are invalid.");
  if (sequence !== null && integrity.sequence !== sequence) {
    throw new Error("Fixture 019 FM-T01 sequence is not contiguous.");
  }
  if (previousHash !== null && integrity.previous_sha256 !== previousHash) {
    throw new Error("Fixture 019 FM-T01 previous hash is incorrect.");
  }
  let canonicalPayload;
  try {
    canonicalPayload = canonicalize(fixture019T01ScientificPayload(record));
  } catch {
    throw new Error("Fixture 019 FM-T01 record contains non-canonical JSON values.");
  }
  const expected = sha256Hex(`${integrity.previous_sha256}\n${canonicalPayload}`);
  if (integrity.record_sha256 !== expected) {
    throw new Error("Fixture 019 FM-T01 record hash is invalid.");
  }
}

export function fixture019T01ScientificPayload(record) {
  const payload = { ...record };
  delete payload.integrity;
  return payload;
}

export function fixture019T01WorkKey(record) {
  return `${record.split}|${record.regime}|${record.replicate}|${record.seed_uint64}`;
}

export function assertFixture019T01Record(record, { sequence = null, previousHash = null } = {}) {
  if (!exactKeys(record, ROOT_KEYS)) {
    throw new Error("Fixture 019 FM-T01 record has missing or unknown fields.");
  }
  assertT01Integrity(record, { sequence, previousHash });
  assertT01Identity(record);
  assertT01Parameters(record.parameters);
  assertT01Checks(record.checks, record.terminal_status);
  assertT01Truth(record.truth, record.terminal_status);
  assertT01Portfolios(record.portfolios, record.truth, record.terminal_status);
  assertT01ResourcesAndUnits(record);
  return record;
}
