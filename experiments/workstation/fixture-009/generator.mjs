// Fixture 009 track T4 renderer: a free-field, far-field white Gaussian source
// recorded by a two-microphone pair whose observation operator (spacing in
// metres, air temperature in degrees C) shifts between episodes. Times are in
// seconds from capture start; lags are whole samples, positive when the source
// reaches the left microphone first.
import { exactKeys } from "../lib/exact-keys.mjs";
import { mulberry32, normal } from "../lib/mulberry32.mjs";

export const FIXTURE_009_GENERATOR_VERSION = "fixture-009.t4-operator-shift-generator.v1";
export const NOMINAL_OPERATOR = Object.freeze({ operator_version: "pair-0.200m-20C", spacing_m: 0.2, temperature_c: 20 });
export const SHIFTED_OPERATORS = Object.freeze([
  Object.freeze({ operator_version: "pair-0.150m-35C", spacing_m: 0.15, temperature_c: 35 }),
  Object.freeze({ operator_version: "pair-0.250m-0C", spacing_m: 0.25, temperature_c: 0 }),
  Object.freeze({ operator_version: "pair-0.120m-10C", spacing_m: 0.12, temperature_c: 10 }),
]);
export const FIXTURE_009_OPERATORS = Object.freeze([NOMINAL_OPERATOR, ...SHIFTED_OPERATORS]);
export const OPERATOR_FAMILIES = Object.freeze(["nominal", "shifted-recorded", "shifted-late-record"]);

const CONFIG_KEYS = Object.freeze([
  "schema",
  "artifact",
  "profile",
  "opportunities_per_seed",
  "sample_rate_hz",
  "samples_per_channel",
  "max_true_lag_samples",
  "max_lag_samples",
  "sensor_noise_std",
  "late_record_delay_s",
]);

// Joint resource bounds: each field's own range admits combinations far beyond
// the run's budget. One seed's episodes keep both channels of every episode
// alive, so their bytes may use at most half of the smoke memory budget in
// experiments/workstation/manifests/fixture-009.json (134,217,728 bytes; a test
// binds the two), leaving the rest to the runtime and the ledger writer. The
// development seed (192 episodes, 34,650 products each) needs 6,652,800
// correlation products; the bound allows about twenty times that.
export const MAXIMUM_RETAINED_CHANNEL_BYTES = 67_108_864;
export const MAXIMUM_SEED_CORRELATION_PRODUCTS = 134_217_728;

function integerIn(minimum, maximum) {
  return (value) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

const CONFIG_FIELD_RULES = Object.freeze({
  schema: (value) => value === 1,
  artifact: (value) => value === "fixture-009",
  profile: (value) => value === "smoke" || value === "development",
  opportunities_per_seed: integerIn(12, 4096),
  sample_rate_hz: integerIn(8000, 192000),
  samples_per_channel: integerIn(256, 16384),
  max_true_lag_samples: integerIn(1, 64),
  max_lag_samples: integerIn(1, 16384),
  sensor_noise_std: (value) => Number.isFinite(value) && value > 0 && value <= 1,
  late_record_delay_s: (value) => Number.isFinite(value) && value > 0,
});

// Dry-air ideal-gas approximation; the renderer and every arm share it.
export function speedOfSoundMps(temperatureC) {
  if (!Number.isFinite(temperatureC) || temperatureC < -50 || temperatureC > 60) {
    throw new RangeError("Fixture 009 temperature is outside -50 to 60 degrees C.");
  }
  return 331.3 * Math.sqrt(1 + temperatureC / 273.15);
}

export function azimuthDegrees({ lagSamples, sampleRateHz, spacingM, temperatureC }) {
  if (!Number.isSafeInteger(lagSamples) || !(spacingM > 0) || !(sampleRateHz > 0)) {
    throw new TypeError("Fixture 009 azimuth inputs are invalid.");
  }
  const sine = (lagSamples * speedOfSoundMps(temperatureC)) / (spacingM * sampleRateHz);
  if (Math.abs(sine) > 1) {
    throw new RangeError("Fixture 009 lag exceeds the array aperture.");
  }
  return Math.asin(sine) * 180 / Math.PI;
}

function validCorrelationInputs(left, right, maxLagSamples) {
  return left instanceof Float64Array
    && right instanceof Float64Array
    && left.length === right.length
    && Number.isSafeInteger(maxLagSamples)
    && maxLagSamples >= 0
    && left.length > 2 * maxLagSamples;
}

function correlationAt(left, right, lag, maxLagSamples) {
  let sum = 0;
  for (let index = maxLagSamples; index < left.length - maxLagSamples; index += 1) {
    sum += left[index] * right[index + lag];
  }
  return sum;
}

// Identity-weighted generalized cross-correlation over a fixed window, so every
// candidate lag sums the same number of products.
export function crossCorrelationLag({ left, right, maxLagSamples }) {
  if (!validCorrelationInputs(left, right, maxLagSamples)) {
    throw new TypeError("Fixture 009 correlation inputs are invalid.");
  }
  let bestLag = -maxLagSamples;
  let bestSum = -Infinity;
  for (let lag = -maxLagSamples; lag <= maxLagSamples; lag += 1) {
    const sum = correlationAt(left, right, lag, maxLagSamples);
    if (sum > bestSum) {
      bestSum = sum;
      bestLag = lag;
    }
  }
  return Object.freeze({
    lag: bestLag,
    evaluations: lagEvaluationCount(left.length, maxLagSamples),
  });
}

function apertureHoldsForEveryOperator(config) {
  return FIXTURE_009_OPERATORS.every((operator) => (
    config.max_true_lag_samples * speedOfSoundMps(operator.temperature_c)
      / (operator.spacing_m * config.sample_rate_hz) < 1
  ));
}

// The correlation search must stay inside every registered operator's
// aperture, or an estimate at its edge would have no azimuth for some arm and
// stop the run while its ledger is written. azimuthDegrees decides it, so the
// check and the decision share one formula.
function searchStaysInsideEveryAperture(config) {
  return FIXTURE_009_OPERATORS.every((operator) => {
    try {
      azimuthDegrees({
        lagSamples: config.max_lag_samples,
        sampleRateHz: config.sample_rate_hz,
        spacingM: operator.spacing_m,
        temperatureC: operator.temperature_c,
      });
      return true;
    } catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  });
}

// A late calibration record must arrive after the decision. A delay too small
// to move the decision time in floating point would make it arrive exactly at
// the decision, which the event contract treats as not received either.
function lateRecordArrivesAfterDecision(config) {
  return calibrationReceiptS(config, "shifted-late-record") > config.samples_per_channel / config.sample_rate_hz;
}

// When an episode's calibration record is received: the late-record family's
// arrives late_record_delay_s after the decision at the end of the capture,
// every other family's before the capture starts. Rendering and analysis
// share this rule.
export function calibrationReceiptS(config, family) {
  const decisionS = config.samples_per_channel / config.sample_rate_hz;
  return family === "shifted-late-record" ? decisionS + config.late_record_delay_s : -1;
}

// Products one estimate sums: every candidate lag over the same fixed window.
export function lagEvaluationCount(samplesPerChannel, maxLagSamples) {
  return (2 * maxLagSamples + 1) * (samplesPerChannel - 2 * maxLagSamples);
}

// Bytes one seed's episodes keep alive: the left and right channel of each.
export function retainedChannelBytes(config) {
  return config.opportunities_per_seed * 2 * config.samples_per_channel * Float64Array.BYTES_PER_ELEMENT;
}

export function seedCorrelationProducts(config) {
  return config.opportunities_per_seed * lagEvaluationCount(config.samples_per_channel, config.max_lag_samples);
}

export function validateFixture009Config(config) {
  if (
    !exactKeys(config, CONFIG_KEYS)
    || !CONFIG_KEYS.every((key) => CONFIG_FIELD_RULES[key](config[key]))
    || config.max_true_lag_samples > config.max_lag_samples
    || config.samples_per_channel < 2 * config.max_lag_samples + 256
    || !apertureHoldsForEveryOperator(config)
    || !searchStaysInsideEveryAperture(config)
    || !lateRecordArrivesAfterDecision(config)
  ) throw new Error("Fixture 009 configuration is invalid.");
  if (
    retainedChannelBytes(config) > MAXIMUM_RETAINED_CHANNEL_BYTES
    || seedCorrelationProducts(config) > MAXIMUM_SEED_CORRELATION_PRODUCTS
  ) throw new Error("Fixture 009 configuration exceeds its resource budget.");
  return config;
}

function gaussianSamples(random, length, scale) {
  const samples = new Float64Array(length);
  for (let index = 0; index < length; index += 1) samples[index] = scale * normal(random);
  return samples;
}

function renderChannels(random, config, trueLag) {
  const offset = config.max_lag_samples;
  const source = gaussianSamples(random, config.samples_per_channel + 2 * offset, 1);
  const leftNoise = gaussianSamples(random, config.samples_per_channel, config.sensor_noise_std);
  const rightNoise = gaussianSamples(random, config.samples_per_channel, config.sensor_noise_std);
  const left = new Float64Array(config.samples_per_channel);
  const right = new Float64Array(config.samples_per_channel);
  for (let index = 0; index < config.samples_per_channel; index += 1) {
    left[index] = source[index + offset] + leftNoise[index];
    right[index] = source[index + offset - trueLag] + rightNoise[index];
  }
  return { left, right };
}

// Draw order is part of the frozen generator: family, shifted operator, lag,
// source, left noise, right noise.
function renderEpisode(random, config, seed, episode) {
  const family = OPERATOR_FAMILIES[Math.floor(random() * OPERATOR_FAMILIES.length)];
  const shiftedIndex = Math.floor(random() * SHIFTED_OPERATORS.length);
  const trueLag = Math.floor(random() * (2 * config.max_true_lag_samples + 1)) - config.max_true_lag_samples;
  const { left, right } = renderChannels(random, config, trueLag);
  const trueOperator = family === "nominal" ? NOMINAL_OPERATOR : SHIFTED_OPERATORS[shiftedIndex];
  const decisionS = config.samples_per_channel / config.sample_rate_hz;
  const receiptS = calibrationReceiptS(config, family);
  return Object.freeze({
    seed,
    episode,
    operator_family: family,
    true_operator: trueOperator,
    calibration_record: Object.freeze({ ...trueOperator, receipt_s: receiptS }),
    true_lag_samples: trueLag,
    true_azimuth_deg: azimuthDegrees({
      lagSamples: trueLag,
      sampleRateHz: config.sample_rate_hz,
      spacingM: trueOperator.spacing_m,
      temperatureC: trueOperator.temperature_c,
    }),
    decision_s: decisionS,
    left,
    right,
  });
}

export function generateOperatorShiftEpisodes({ seed, config }) {
  validateFixture009Config(config);
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error("Fixture 009 seed must be an unsigned 32-bit integer.");
  }
  const random = mulberry32(seed);
  return Object.freeze(Array.from(
    { length: config.opportunities_per_seed },
    (_, episode) => renderEpisode(random, config, seed, episode),
  ));
}
