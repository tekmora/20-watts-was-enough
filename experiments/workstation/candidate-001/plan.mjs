import { canonicalJson } from '../lib/canonical-json.mjs';
import { stream } from './trace.mjs';
import { HarnessError, sha256 } from './io.mjs';

export function calibrationGrid(config) {
  const rule = config.calibration, rates = [];
  for (let k = 0; k < 32; k += 1) {
    const rate = rule.grid_start_pods_s * rule.grid_ratio ** k;
    if (rate > rule.grid_cap_pods_s) return rates;
    rates.push(rate);
  }
  throw new HarnessError('calibration', 'grid bound exceeded');
}

export function permuteCells(cells, seed, blockId) {
  if (!Array.isArray(cells) || cells.length > 720 || !Number.isSafeInteger(blockId) || blockId < 0) {
    throw new HarnessError('plan', 'permutation bounds');
  }
  const result = [...cells], rng = stream(seed, 'order', String(blockId));
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Number(rng.nextUint64() >> 11n) / 9007199254740992 * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function planCells(config, { n, heterogeneity, seed }, rates = config.lambda_pods_s) {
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
  return permuteCells(cells, seed, config.grid.node_counts.indexOf(n) * 2 + Number(heterogeneity === 'heterogeneous'));
}

export function planBlocks(config, profile) {
  if (!['calibration', 'smoke'].includes(profile)) throw new HarnessError('profile', 'only development calibration or smoke; confirmation unavailable');
  const seeds = profile === 'calibration' ? config.seeds.development : config.seeds.development.slice(0, 1);
  return seeds.map((seed) => {
    const block = { n: 100, heterogeneity: 'homogeneous', seed };
    const cells = profile === 'calibration'
      ? planCells(config, block, calibrationGrid(config)).filter((c) => c.replicas === 1 && !c.partition)
      : planCells(config, block, [config.calibration.grid_start_pods_s]);
    return { ...block, cells };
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
