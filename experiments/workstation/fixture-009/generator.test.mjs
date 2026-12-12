import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  MAXIMUM_RETAINED_CHANNEL_BYTES,
  OPERATOR_FAMILIES,
  azimuthDegrees,
  crossCorrelationLag,
  generateOperatorShiftEpisodes,
  lagEvaluationCount,
  retainedChannelBytes,
  seedCorrelationProducts,
  speedOfSoundMps,
  validateFixture009Config,
} from "./generator.mjs";

const config = {
  schema: 1,
  artifact: "fixture-009",
  profile: "smoke",
  opportunities_per_seed: 48,
  sample_rate_hz: 48000,
  samples_per_channel: 1024,
  max_true_lag_samples: 12,
  max_lag_samples: 17,
  sensor_noise_std: 0.1,
  late_record_delay_s: 1,
};

function episodeToComparable(ep) {
  return {
    seed: ep.seed,
    episode: ep.episode,
    operator_family: ep.operator_family,
    true_operator: ep.true_operator,
    calibration_record: ep.calibration_record,
    true_lag_samples: ep.true_lag_samples,
    true_azimuth_deg: ep.true_azimuth_deg,
    decision_s: ep.decision_s,
    left: Array.from(ep.left),
    right: Array.from(ep.right),
  };
}

// Everything an episode renders, without the seed label it was asked for.
function renderedContent(ep) {
  const comparable = episodeToComparable(ep);
  delete comparable.seed;
  return comparable;
}

test("same seed gives deep-equal episodes; different seed differs", () => {
  const a = generateOperatorShiftEpisodes({ seed: 1709, config });
  const b = generateOperatorShiftEpisodes({ seed: 1709, config });
  const c = generateOperatorShiftEpisodes({ seed: 2713, config });
  for (let i = 0; i < a.length; i++) {
    assert.deepEqual(episodeToComparable(a[i]), episodeToComparable(b[i]));
  }
  assert.notDeepEqual(renderedContent(a[0]), renderedContent(c[0]));
});

test("crossCorrelationLag recovers true lag for seeds 1709 and 2713", () => {
  for (const seed of [1709, 2713]) {
    const episodes = generateOperatorShiftEpisodes({ seed, config });
    for (const ep of episodes) {
      const result = crossCorrelationLag({ left: ep.left, right: ep.right, maxLagSamples: config.max_lag_samples });
      assert.equal(result.lag, ep.true_lag_samples, `seed ${seed} episode ${ep.episode}`);
      assert.equal(result.evaluations, 35 * 990);
    }
  }
});

test("all three families occur for seed 1709; receipt_s ordering is correct", () => {
  const episodes = generateOperatorShiftEpisodes({ seed: 1709, config });
  const families = new Set(episodes.map((ep) => ep.operator_family));
  assert.deepEqual(
    [...families].sort(),
    [...OPERATOR_FAMILIES].sort(),
  );
  for (const ep of episodes) {
    if (ep.operator_family === "shifted-late-record") {
      assert.ok(ep.calibration_record.receipt_s > ep.decision_s);
    } else {
      assert.ok(ep.calibration_record.receipt_s < ep.decision_s);
    }
  }
});

test("azimuthDegrees: zero lag is zero; known value; aperture violation", () => {
  assert.equal(azimuthDegrees({ lagSamples: 0, sampleRateHz: 48000, spacingM: 0.2, temperatureC: 20 }), 0);
  const expected = Math.asin(10 * 331.3 * Math.sqrt(1 + 20 / 273.15) / 9600) * 180 / Math.PI;
  const actual = azimuthDegrees({ lagSamples: 10, sampleRateHz: 48000, spacingM: 0.2, temperatureC: 20 });
  assert.ok(Math.abs(actual - expected) < 1e-12);
  assert.throws(
    () => azimuthDegrees({ lagSamples: 100, sampleRateHz: 48000, spacingM: 0.12, temperatureC: 10 }),
    /aperture/,
  );
});

test("speed of sound follows the dry-air law and refuses temperatures outside its range", () => {
  assert.equal(speedOfSoundMps(0), 331.3);
  assert.ok(Math.abs(speedOfSoundMps(20) - 343.21) < 0.01);
  assert.throws(() => speedOfSoundMps(61), /outside -50 to 60/);
  assert.throws(() => speedOfSoundMps(Number.NaN), /outside -50 to 60/);
});

test("generation refuses seeds outside the unsigned 32-bit range", () => {
  assert.throws(() => generateOperatorShiftEpisodes({ seed: -1, config }), /unsigned 32-bit/);
  assert.throws(() => generateOperatorShiftEpisodes({ seed: 2 ** 32, config }), /unsigned 32-bit/);
  assert.equal(generateOperatorShiftEpisodes({ seed: 0xffff_ffff, config }).length, 48);
});

test("validateFixture009Config accepts both checked-in profiles at their bounds", () => {
  assert.equal(validateFixture009Config({ ...config }).profile, "smoke");
  assert.equal(validateFixture009Config({ ...config, profile: "development", opportunities_per_seed: 192 }).opportunities_per_seed, 192);
  assert.equal(validateFixture009Config({ ...config, samples_per_channel: 290 }).samples_per_channel, 290);
});

test("validateFixture009Config bounds the joint memory and correlation work of one seed", () => {
  assert.equal(lagEvaluationCount(1024, 40), 76464);
  assert.equal(retainedChannelBytes(config), 786432);
  assert.equal(seedCorrelationProducts({ ...config, opportunities_per_seed: 192 }), 6652800);
  // 4,096 episodes of 16,384 samples would keep 1 GiB of channels alive.
  assert.throws(
    () => validateFixture009Config({ ...config, opportunities_per_seed: 4096, samples_per_channel: 16384, max_lag_samples: 17 }),
    /exceeds its resource budget/,
  );
  // Exactly at the memory bound passes; one more sample per channel does not.
  const atBound = { ...config, opportunities_per_seed: 512, samples_per_channel: 8192, max_lag_samples: 12 };
  assert.equal(retainedChannelBytes(atBound), MAXIMUM_RETAINED_CHANNEL_BYTES);
  assert.equal(validateFixture009Config(atBound), atBound);
  assert.throws(() => validateFixture009Config({ ...atBound, samples_per_channel: 8193 }), /exceeds its resource budget/);
  // Memory at its bound, but 146 million correlation products for one seed.
  assert.throws(
    () => validateFixture009Config({ ...config, opportunities_per_seed: 256, samples_per_channel: 16384, max_lag_samples: 17 }),
    /exceeds its resource budget/,
  );
});

test("the retained-channel bound is half the manifest's smoke memory budget", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifests/fixture-009.json", import.meta.url), "utf8"));
  assert.equal(manifest.hardware.smoke.memory_bytes, 2 * MAXIMUM_RETAINED_CHANNEL_BYTES);
});

test("validateFixture009Config rejects invalid configs", () => {
  assert.throws(() => validateFixture009Config(null), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, opportunities_per_seed: 11 }), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, extra_key: 1 }), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, max_lag_samples: 11 }), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, samples_per_channel: 289 }), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, max_true_lag_samples: 20 }), /configuration is invalid/);
  assert.throws(() => validateFixture009Config({ ...config, profile: "confirmation" }), /configuration is invalid/);
});

test("validateFixture009Config keeps the correlation search inside every registered aperture", () => {
  // 0.12 m at 10 degrees C spans 17.08 samples at 48 kHz and 68.3 at 192 kHz.
  assert.equal(validateFixture009Config({ ...config }).max_lag_samples, 17);
  assert.throws(() => validateFixture009Config({ ...config, max_lag_samples: 18 }), /configuration is invalid/);
  assert.equal(validateFixture009Config({ ...config, sample_rate_hz: 192000, max_lag_samples: 68 }).max_lag_samples, 68);
  assert.throws(
    () => validateFixture009Config({ ...config, sample_rate_hz: 192000, max_lag_samples: 69 }),
    /configuration is invalid/,
  );
});

test("validateFixture009Config refuses a late-record delay that does not move the decision time", () => {
  assert.equal(validateFixture009Config({ ...config }).late_record_delay_s, 1);
  assert.throws(() => validateFixture009Config({ ...config, late_record_delay_s: 1e-20 }), /configuration is invalid/);
});

test("crossCorrelationLag throws for invalid inputs", () => {
  assert.throws(
    () => crossCorrelationLag({ left: new Float64Array(10), right: new Float64Array(11), maxLagSamples: 2 }),
    /correlation inputs/,
  );
  assert.throws(
    () => crossCorrelationLag({ left: new Float64Array(80), right: new Float64Array(80), maxLagSamples: 40 }),
    /correlation inputs/,
  );
});
