// R48 profile shard selection and whole-plan identity.
// R54 released-seed options retain confirmation plan identity.
// R47 explicit stream phases, fault retention and conformance.
// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { armOrder, planRunUnits, calibrationGrid, permuteCells, planCells, planBlocks, calibrationResult } from './plan.mjs';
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
    planCells(config, { n, heterogeneity, seed: 101, phase: 'development' }, [20, 50, 90])));
  assert.equal(full.length, 120);
  assert.equal(full.filter((c) => c.id.includes('-l3-') && c.replicas > 1 && !c.partition).length, 16);
  assert.equal(planBlocks(config, 'smoke')[0].cells.length, 5);
});
test('plan: deterministic permutation, no omissions, refusals and empty boundary', () => {
  const cells = [1, 2, 3, 4, 5, 6, 7, 8];
  assert.deepEqual(permuteCells(cells, 101, 0, 'development'), permuteCells(cells, 101, 0, 'development'));
  assert.deepEqual(permuteCells(cells, 101, 0, 'development').toSorted(), cells);
  assert.deepEqual(permuteCells([], 101, 0, 'development'), []);
  assert.throws(() => permuteCells(Array(721), 101, 0, 'development'), /bounds/);
  assert.throws(() => planCells(config, { n: 100, heterogeneity: 'homogeneous', seed: 101, phase: 'development' }), /unfrozen/);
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


test('R39 Williams: 24 and 48 blocks balance positions and ordered carryover', () => {
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  for (const blocks of [24, 48]) {
    const positions = Array.from({ length: 6 }, () => Object.fromEntries(config.arms.map((arm) => [arm, 0])));
    const pairs = new Map();
    for (let b = 0; b < blocks; b += 1) {
      const cells = planCells(frozen, { n: 100, heterogeneity: 'homogeneous', seed: 101, phase: 'development' });
      const units = planRunUnits(frozen, cells, b, 'confirmation');
      assert.equal(units.length, 90); assert.equal(new Set(units.map((u) => u.id)).size, 90);
      for (let p = 0; p < 15; p += 1) {
        const arms = units.slice(p * 6, p * 6 + 6).map((u) => u.arm);
        for (let i = 0; i < 6; i += 1) positions[i][arms[i]] += 1;
        for (let i = 0; i < 5; i += 1) { const key = `${arms[i]}:${arms[i + 1]}`; pairs.set(key, (pairs.get(key) ?? 0) + 1); }
      }
    }
    assert.ok(positions.every((row) => Object.values(row).every((n) => n === blocks * 2.5)));
    assert.equal(pairs.size, 30); assert.ok([...pairs.values()].every((n) => n === blocks * 2.5));
  }
});

test('R39 Williams: block ordinal, development ablations and invalid orders', () => {
  assert.deepEqual(armOrder(config, 1, 0, 'confirmation'), ['A1', 'A2', 'A0', 'A3', 'A4', 'A3f']);
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  const development = planBlocks(frozen, 'development');
  assert.equal(development.length, 24); assert.ok(development.every((b) => b.run_units.length === 120));
  assert.ok(development.every((b) => b.run_units[7].arm === 'A4-nogate' && b.run_units[6].arm === 'A4-noctx'));
  const confirmation = planBlocks(frozen, 'confirmation', { seeds: [1, 2, 3, 4, 5, 6] });
  assert.equal(confirmation.length, 48); assert.ok(confirmation.every((b) => b.run_units.length === 90));
  for (const arms of [[...config.arms, 'A5'], ['A0', 'A1', 'A2', 'A3', 'A4', 'A4']]) {
    assert.throws(() => armOrder({ ...config, arms }, 0, 0), { code: 'plan' });
  }
  const run_order = { ...config.run_order, arm_order: { rule: 'williams-cell-major', first_row: [0, 1, 2, 3, 4, 5] } };
  assert.throws(() => armOrder({ ...config, run_order }, 0, 0), { code: 'plan' });
});

for (const profile of ['calibration', 'smoke']) {
  test(`R46 ${profile}: explicit A0 run units retain cell ids and positions`, () => {
    for (const block of planBlocks(config, profile)) {
      assert.deepEqual(block.run_units, block.cells.map((cell, position) => ({ id: cell.id, arm: 'A0', position, cell })));
      assert.equal(new Set(block.run_units.map((unit) => unit.id)).size, block.cells.length);
    }
  });
}
test('R46 Williams: explicit phase required', () => {
  assert.throws(() => armOrder(config, 0, 0), { code: 'plan' });
  assert.throws(() => planRunUnits(config, [], 0), { code: 'plan' });
  assert.deepEqual(planRunUnits(config, [], 0, 'development'), []);
});


test('R47 plan: every block carries its explicit stream phase', () => {
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  for (const profile of ['calibration', 'smoke', 'development', 'confirmation']) {
    const blocks = planBlocks(frozen, profile, { seeds: [1, 2, 3, 4, 5, 6] });
    const phase = profile === 'confirmation' ? profile : 'development';
    assert.ok(blocks.length > 0);
    assert.ok(blocks.every((block) => block.phase === phase), profile);
    assert.deepEqual(blocks[0].cells, planCells(frozen, blocks[0],
      profile === 'calibration' ? calibrationGrid(config) : profile === 'smoke' ? [25] : frozen.lambda_pods_s)
      .filter((cell) => profile !== 'calibration' || (cell.replicas === 1 && !cell.partition)));
  }
});
test('R47 permutation: required phase and cell cap boundaries', async () => {
  const { CELL_CAP } = await import('./plan.mjs');
  for (const phase of [undefined, 'x']) assert.throws(() => permuteCells([], 101, 0, phase), { code: 'trace' });
  assert.equal(permuteCells(Array(CELL_CAP).fill(1), 101, 0, 'development').length, CELL_CAP);
  assert.throws(() => permuteCells(Array(CELL_CAP + 1), 101, 0, 'development'), { code: 'plan' });
  assert.equal(armOrder(config, CELL_CAP - 1, CELL_CAP - 1, 'development').length, 8);
  assert.throws(() => armOrder(config, CELL_CAP, 0, 'development'), { code: 'plan' });
  const cells = Array.from({ length: CELL_CAP }, (_, id) => ({ id: String(id) }));
  assert.equal(planRunUnits(config, cells, 0, 'development').length, CELL_CAP * 8);
  assert.throws(() => planRunUnits(config, [...cells, { id: 'extra' }], 0, 'development'), { code: 'plan' });
});


test('R48 selection: four whole-cycle shards, timing grid and refusals', async () => {
  const { selectBlocks } = await import('./plan.mjs');
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  for (let index = 0; index < 4; index += 1) {
    const blocks = selectBlocks(frozen, 'development', { kind: 'shard', index });
    assert.deepEqual(blocks.map((b) => b.ordinal), Array.from({ length: 6 }, (_, i) => index * 6 + i));
    for (let position = 0; position < 15; position += 1) {
      const rows = blocks.map((b) => armOrder(config, b.ordinal, position, 'confirmation').join(','));
      assert.equal(new Set(rows).size, 6);
    }
  }
  for (const n of config.grid.node_counts) {
    const blocks = selectBlocks(frozen, 'development', { kind: 'timing', n });
    assert.equal(blocks.length, 1); assert.equal(blocks[0].n, n);
    assert.equal(blocks[0].heterogeneity, config.grid.heterogeneity[0]);
    assert.equal(blocks[0].seed, config.seeds.development[0]);
  }
  for (const selection of [{ kind: 'shard', index: 4 }, { kind: 'shard', index: -1 },
    { kind: 'timing', n: 7 }, { kind: 'other' }]) {
    assert.throws(() => selectBlocks(frozen, 'development', selection), { code: 'plan' });
  }
  for (const profile of ['smoke', 'calibration']) {
    assert.throws(() => selectBlocks(frozen, profile, { kind: 'shard', index: 0 }), { code: 'plan' });
  }
});
test('R48 plan hash: full canonical profile independent of shard selection', async () => {
  const { selectBlocks, planSha256 } = await import('./plan.mjs');
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  const whole = planBlocks(frozen, 'development').map(({ ordinal, n, heterogeneity, seed, phase, run_units }) =>
    ({ ordinal, n, heterogeneity, seed, phase, run_units: run_units.map((u) => u.id) }));
  const expected = sha256(canonicalJson(whole));
  for (let index = 0; index < 4; index += 1) {
    const selection = { kind: 'shard', index };
    assert.equal(selectBlocks(frozen, 'development', selection).length, 6);
    assert.equal(planSha256(frozen, 'development', selection), expected);
  }
  const changed = { ...frozen, seeds: { ...frozen.seeds, development: [102, 202, 303] } };
  assert.notEqual(planSha256(changed, 'development'), expected);
});

test('R54 confirmation: released seeds select eight six-block shards with one plan hash', async () => {
  const { selectBlocks, planSha256 } = await import('./plan.mjs');
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] }, options = { seeds: [1, 2, 3, 4, 5, 6] };
  const whole = planBlocks(frozen, 'confirmation', options);
  const expected = sha256(canonicalJson(whole.map(({ ordinal, n, heterogeneity, seed, phase, run_units }) =>
    ({ ordinal, n, heterogeneity, seed, phase, run_units: run_units.map((unit) => unit.id) }))));
  for (let index = 0; index < 8; index += 1) {
    const blocks = selectBlocks(frozen, 'confirmation', { kind: 'shard', index }, options);
    assert.deepEqual(blocks, whole.slice(index * 6, (index + 1) * 6));
    assert.equal(blocks.length, 6); assert.equal(planSha256(frozen, 'confirmation', options), expected);
  }
  assert.notEqual(planSha256(frozen, 'confirmation', { seeds: [7, 8, 9, 10, 11, 12] }), expected);
  assert.throws(() => selectBlocks(frozen, 'confirmation', { kind: 'shard', index: 8 }, options), { code: 'plan' });
});

test('R54 confirmation: selection and whole-plan hash refuse without released seeds', async () => {
  const { selectBlocks, planSha256 } = await import('./plan.mjs');
  const frozen = { ...config, lambda_pods_s: [20, 50, 90] };
  assert.throws(() => selectBlocks(frozen, 'confirmation', { kind: 'shard', index: 0 }), /confirmation unavailable/u);
  assert.throws(() => planSha256(frozen, 'confirmation'), /confirmation unavailable/u);
});
