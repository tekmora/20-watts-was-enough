import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { calibrationGrid, permuteCells, planCells, planBlocks, calibrationResult } from './plan.mjs';
import { freezeConfig } from './freeze.mjs';
import { createExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { sha256 } from './io.mjs';
const config = await loadConfig();
const receipt = { artifact: 'candidate-001', profile: 'calibration', result_authority: 'NO_RESULT',
  etcd_storage: config.cluster.etcd_storage,
  execution: createExperimentExecutionReceipt({ artifact: 'candidate-001', command: 'vm-run', profile: 'calibration', environment: {} }) };
function rows() {
  return planBlocks(config, 'calibration').flatMap((block) => block.cells.map((cell) => ({
    seed: block.seed, cell, phase: 'development', arm: 'A0', status: 'completed', metrics: { pending: 0, g_adm: 0 },
    replay: { replay_lag: false }, receipt_sha256: sha256(canonicalJson(receipt)) })));
}
test('plan: calibration grid, development identities and 120-cell full design', () => {
  const grid = calibrationGrid(config);
  assert.equal(grid.length, 8); assert.equal(grid[0], 25); assert.ok(grid.at(-1) <= 550);
  const blocks = planBlocks(config, 'calibration');
  assert.equal(blocks.length, 3); assert.equal(blocks[0].cells.length, 8);
  assert.ok(blocks.every((b) => b.cells.every((c) => c.replicas === 1 && !c.partition)));
  const full = config.grid.node_counts.flatMap((n) => config.grid.heterogeneity.flatMap((heterogeneity) =>
    planCells(config, { n, heterogeneity, seed: 101 }, [20, 50, 90])));
  assert.equal(full.length, 120);
  assert.equal(full.filter((c) => c.id.includes('-l3-') && c.replicas > 1 && !c.partition).length, 16);
  assert.equal(planBlocks(config, 'smoke')[0].cells.length, 5);
});
test('plan: deterministic permutation, no omissions, refusals and empty boundary', () => {
  const cells = [1, 2, 3, 4, 5, 6, 7, 8];
  assert.deepEqual(permuteCells(cells, 101, 0), permuteCells(cells, 101, 0));
  assert.deepEqual(permuteCells(cells, 101, 0).toSorted(), cells);
  assert.deepEqual(permuteCells([], 101, 0), []);
  assert.throws(() => permuteCells(Array(721), 101, 0), /bounds/);
  assert.throws(() => planCells(config, { n: 100, heterogeneity: 'homogeneous', seed: 101 }), /unfrozen/);
  assert.throws(() => planBlocks(config, 'confirmation'), /confirmation unavailable/);
  assert.throws(() => calibrationGrid({ calibration: { grid_start_pods_s: 1, grid_ratio: 1, grid_cap_pods_s: 550 } }), /bound/);
});
test('calibration: all three development seeds, epsilon boundary and explicit freeze only', () => {
  const outputs = rows();
  const record = calibrationResult(config, outputs, receipt);
  assert.deepEqual(config.lambda_pods_s, [null, null, null]);
  assert.equal(record.mu0_pods_s, calibrationGrid(config).at(-1));
  const frozen = freezeConfig(config, record, receipt, outputs);
  assert.deepEqual(frozen.lambda_pods_s, record.lambda_pods_s);
  assert.equal(frozen.bounds.cell_wall_s, config.bounds.cell_wall_s);
  const atMax = outputs.filter((o) => o.cell.lambda_pods_s === record.mu0_pods_s);
  atMax[0].metrics.pending = 10;
  assert.equal(calibrationResult(config, outputs, receipt).mu0_pods_s, record.mu0_pods_s);
  atMax[0].metrics.pending = 11;
  assert.ok(calibrationResult(config, outputs, receipt).mu0_pods_s < record.mu0_pods_s);
});
test('calibration: incomplete, relabelled, duplicate, failed, lagged and tampered records refuse', () => {
  assert.throws(() => calibrationResult(config, [], receipt), /incomplete/);
  assert.throws(() => calibrationResult(config, rows(), { ...receipt, profile: 'confirmation' }), /receipt/);
  const duplicate = rows(); duplicate[1] = duplicate[0];
  assert.throws(() => calibrationResult(config, duplicate, receipt), /duplicate/);
  const wrong = rows(); wrong[0].phase = 'confirmation';
  assert.throws(() => calibrationResult(config, wrong, receipt), /identity/);
  const failed = rows().map((r) => ({ ...r, status: 'failed' }));
  assert.throws(() => calibrationResult(config, failed, receipt), /no qualifying/);
  assert.throws(() => calibrationResult(config, rows().map((r) => ({ ...r, replay: { replay_lag: true } })), receipt), /no qualifying/);
  const record = calibrationResult(config, rows(), receipt);
  assert.throws(() => freezeConfig(config, { ...record, mu0_pods_s: 550 }, receipt, rows()), /does not match/);
  const frozen = freezeConfig(config, record, receipt, rows());
  assert.throws(() => freezeConfig(frozen, record, receipt, rows()), /already frozen/);
});
