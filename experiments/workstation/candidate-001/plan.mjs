// R39 cell-major Williams planning; R46; R47; NO_RESULT development code.
import { canonicalJson } from '../lib/canonical-json.mjs';
import { stream } from './trace.mjs';
import { HarnessError, sha256 } from './io.mjs';

// calibrationGrid: Expands the bounded geometric calibration grid.
export function calibrationGrid(config) {
  const rule = config.calibration, rates = [];
  for (let k = 0; k < 32; k += 1) {
    const rate = rule.grid_start_pods_s * rule.grid_ratio ** k;
    if (rate > rule.grid_cap_pods_s) return rates;
    rates.push(rate);
  }
  throw new HarnessError('calibration', 'grid bound exceeded');
}

// permuteCells: Permutes cells deterministically from the block-labelled seed.
export function permuteCells(cells, seed, blockId, phase) {
  if (!Array.isArray(cells) || cells.length > CELL_CAP || !Number.isSafeInteger(blockId) || blockId < 0) {
    throw new HarnessError('plan', 'permutation bounds');
  }
  const result = [...cells], rng = stream(seed, 'order', String(blockId), phase);
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Number(rng.nextUint64() >> 11n) / 9007199254740992 * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// planCells: Builds and permutes rate/scenario cells for one block.
export function planCells(config, { n, heterogeneity, seed, phase }, rates = config.lambda_pods_s) {
  if (!config.grid.node_counts.includes(n) || !config.grid.heterogeneity.includes(heterogeneity)
    || !rates.length || rates.length > 32 || rates.some((v) => !(v > 0) || v > 550)) throw new HarnessError('plan', 'unfrozen rates or block');
  const cells = [];
  for (let rateIndex = 0; rateIndex < rates.length; rateIndex += 1) {
    for (let scenario = 0; scenario < config.grid.scenarios.length; scenario += 1) {
      const s = config.grid.scenarios[scenario];
      cells.push({ id: `n${n}-${heterogeneity === 'homogeneous' ? 'h0' : 'h1'}-l${rateIndex + 1}-s${scenario + 1}`,
        n, heterogeneity, lambda_pods_s: rates[rateIndex], replicas: s.replicas, partition: s.partition });
    }
  }
  return permuteCells(cells, seed, config.grid.node_counts.indexOf(n) * 2 + Number(heterogeneity === 'heterogeneous'), phase);
}

// CELL_CAP bounds the number of cells in any block.
export const CELL_CAP = 720;

// planBlocks: Builds A0 diagnostics or the full paired-arm run plan.
export function planBlocks(config, profile, { seeds: releasedSeeds } = {}) {
  if (['development', 'confirmation'].includes(profile)) return fullBlocks(config, profile, releasedSeeds);
  if (!['calibration', 'smoke'].includes(profile)) throw new HarnessError('profile', 'only development calibration or smoke; confirmation unavailable');
  const seeds = profile === 'calibration' ? config.seeds.development : config.seeds.development.slice(0, 1);
  return seeds.map((seed) => {
    const block = { n: 100, heterogeneity: 'homogeneous', seed, phase: 'development' };
    const cells = profile === 'calibration'
      ? planCells(config, block, calibrationGrid(config)).filter((c) => c.replicas === 1 && !c.partition)
      : planCells(config, block, [config.calibration.grid_start_pods_s]);
    return { ...block, cells, run_units: cells.map((cell, position) => ({ id: cell.id, arm: 'A0', position, cell })) };
  });
}

function validateCalibrationRow(config, row, grid, receipt) {
  const cell = row.cell ?? {};
  const expected = { phase: 'development', arm: 'A0', receipt_sha256: sha256(canonicalJson(receipt)) };
  const expectedCell = { n: 100, heterogeneity: 'homogeneous', replicas: 1, partition: false };
  const validIdentity = Object.entries(expected).every(([key, value]) => row[key] === value);
  const validCell = Object.entries(expectedCell).every(([key, value]) => cell[key] === value);
  if (!validIdentity || !validCell || !config.seeds.development.includes(row.seed) || !grid.includes(cell.lambda_pods_s)) {
    throw new HarnessError('calibration', 'cell identity or receipt mismatch');
  }
}

// calibrationResult: Derives eligible arrival rates from receipt-bound A0 calibration rows.
export function calibrationResult(config, outputs, receipt) {
  if (receipt?.result_authority !== 'NO_RESULT' || receipt.profile !== 'calibration'
    || receipt.artifact !== 'candidate-001') throw new HarnessError('calibration', 'receipt identity');
  const grid = calibrationGrid(config), expected = grid.length * config.seeds.development.length;
  if (outputs.length !== expected) throw new HarnessError('calibration', 'incomplete calibration');
  const identities = new Set();
  for (const row of outputs) {
    validateCalibrationRow(config, row, grid, receipt);
    identities.add(`${row.seed}:${row.cell.lambda_pods_s}`);
  }
  if (identities.size !== expected) throw new HarnessError('calibration', 'duplicate calibration cell');
  const eligible = grid.filter((rate) => outputs.filter((r) => r.cell.lambda_pods_s === rate).every((r) =>
    r.status === 'completed' && Number.isSafeInteger(r.metrics?.pending) && r.metrics.pending >= 0
    && r.metrics.pending <= config.analysis.eps_q_pods && r.metrics.g_adm === 0 && r.replay?.replay_lag === false));
  if (!eligible.length) throw new HarnessError('calibration', 'no qualifying rate');
  const mu0_pods_s = Math.max(...eligible);
  return { schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT', phase: 'development',
    mu0_pods_s, lambda_pods_s: config.calibration.lambda_fractions.map((f) => Math.floor(f * mu0_pods_s)),
    receipt_sha256: sha256(canonicalJson(receipt)), cells_sha256: sha256(canonicalJson(outputs)),
    config_sha256: sha256(canonicalJson({ ...config, lambda_pods_s: [null, null, null] })) };
}

// armOrder validates the configured six-symbol Williams square and rotates its row.
export function armOrder(config, block, position, phase) {
  validateWilliamsConfig(config);
  if (![block, position].every((v) => Number.isSafeInteger(v) && v >= 0 && v < CELL_CAP)
    || !['development', 'confirmation'].includes(phase)) throw new HarnessError('plan', 'Williams position or phase');
  const { arms, run_order: { arm_order: order } } = config;
  const row = (block + position) % 6;
  const result = order.first_row.map((symbol) => arms[(symbol + row) % 6]);
  if (phase === 'development') result.push(...config.development_arms);
  if (new Set(result).size !== result.length) throw new HarnessError('plan', 'duplicate arm');
  return result;
}

// planRunUnits expands permuted cells into paired, uniquely named arm runs.
export function planRunUnits(config, cells, block, phase) {
  if (!Array.isArray(cells) || cells.length > CELL_CAP) throw new HarnessError('plan', 'cell count');
  armOrder(config, block, 0, phase);
  const units = cells.flatMap((cell, position) => armOrder(config, block, position, phase)
    .map((arm) => ({ id: `${arm}-${cell.id}`, arm, position, cell })));
  if (new Set(units.map((unit) => unit.id)).size !== units.length) throw new HarnessError('plan', 'duplicate run unit');
  return units;
}

function fullBlocks(config, phase, releasedSeeds) {
  const seeds = phase === 'development' ? config.seeds.development : releasedSeeds;
  if (!Array.isArray(seeds) || seeds.length !== (phase === 'development' ? 3 : config.seeds.confirmation_count)
    || new Set(seeds).size !== seeds.length || seeds.some((s) => !Number.isSafeInteger(s) || s < 0 || s > 4294967295)
    || (phase === 'confirmation' && seeds.some((s) => config.seeds.development.includes(s)))) {
    throw new HarnessError('profile', 'confirmation unavailable without released seeds');
  }
  const blocks = config.grid.node_counts.flatMap((n) => config.grid.heterogeneity.flatMap((heterogeneity) =>
    seeds.map((seed) => ({ n, heterogeneity, seed, phase }))));
  return blocks.map((block, ordinal) => {
    const cells = planCells(config, block);
    return { ...block, cells, ordinal, phase, run_units: planRunUnits(config, cells, ordinal, phase) };
  });
}

function validateWilliamsConfig(config) {
  const { arms, run_order: { arm_order: order } } = config;
  if (!Array.isArray(arms) || arms.length !== 6 || new Set(arms).size !== 6 || order.rule !== 'williams-cell-major'
    || canonicalJson(order.first_row) !== canonicalJson([0, 1, 5, 2, 4, 3])) throw new HarnessError('plan', 'Williams six-symbol order');
}
