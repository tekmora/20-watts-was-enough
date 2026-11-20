// R47 explicit stream phases, fault retention and conformance.
// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { generateTrace, nodeSet, capacityCheck, stream, validateCell } from './trace.mjs';
const config = await loadConfig();
const cell = { id: 'test', n: 100, heterogeneity: 'homogeneous', lambda_pods_s: 25, replicas: 1, partition: false };

test('trace: byte stability, pairing, phases, W edges and truncated lifetimes', () => {
  const a = generateTrace(config, cell, 101, 'development'), b = generateTrace(config, cell, 101, 'development');
  assert.equal(a.json, b.json); assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.sha256, generateTrace(config, cell, 202, 'development').sha256);
  assert.ok(a.trace.pods.every((p) => p.arrival_s > 0 && p.arrival_s < 40 && p.lifetime_s > 0 && p.lifetime_s <= 30));
  assert.equal(a.trace.partition, null);
  assert.notEqual(stream(101, 'analysis', '0', 'development').nextUint64(), stream(101, 'analysis', '0', 'confirmation').nextUint64());
  assert.throws(() => stream(101, 'unknown', '0', 'development'), /scope/);
  assert.throws(() => stream(-1, 'analysis', '0', 'development'), /seed/);
  assert.throws(() => stream(1, 'analysis', '01', 'development'), /canonical ID/);
});
test('trace: maximum lambda and node count, seeded classes, partition boundaries', () => {
  assert.equal(generateTrace(config, { ...cell, lambda_pods_s: 550 }, 101, 'development').trace.nodes.length, 100);
  assert.equal(nodeSet(config, { n: 20000, heterogeneity: 'heterogeneous' }, 101, 'development').length, 20000);
  const largest = generateTrace(config, { ...cell, n: 20000, lambda_pods_s: 550 }, 101, 'development').trace;
  assert.equal(largest.nodes.length, 20000); assert.ok(largest.pods.at(-1).arrival_s < 40);
  assert.throws(() => capacityCheck(config, 550, 'heterogeneous'), /capacity/);
  assert.deepEqual(nodeSet(config, cell, 101, 'development'), nodeSet(config, cell, 101, 'development'));
  const p = generateTrace(config, { ...cell, replicas: 2, partition: true }, 101, 'development').trace.partition;
  assert.deepEqual(p, { start_s: 10, end_s: 30, target: 'current-lease-holder', partition_target_A0: 'current-lease-holder', partition_target_later: 'replica-1' });
});
test('trace: bad lambda, capacity violation, unknown class, arm input refuses', () => {
  for (const lambda_pods_s of [0, -1, NaN, Infinity, 550.01]) {
    assert.throws(() => generateTrace(config, { ...cell, lambda_pods_s }, 101, 'development'), /lambda/);
  }
  assert.equal(capacityCheck(config, 550), true);
  assert.throws(() => capacityCheck(config, 551), /capacity/);
  assert.throws(() => capacityCheck(config, 0), /lambda/);
  assert.throws(() => generateTrace(config, { ...cell, arm: 'A0' }, 101, 'development'), /identity/);
  assert.throws(() => validateCell(config, { ...cell, heterogeneity: 'unknown' }), /class/);
  assert.throws(() => nodeSet(config, { ...cell, n: 99 }, 101, 'development'), /node count/);
  assert.throws(() => nodeSet(config, { ...cell, heterogeneity: 'unknown' }, 101, 'development'), /class/);
  assert.throws(() => validateCell(config, { ...cell, replicas: 1, partition: true }), /scenario/);
  const crowded = structuredClone(config); crowded.pod_classes.homogeneous[0].cpu_m = 10000;
  assert.throws(() => capacityCheck(crowded, 550), /cpu_m/);
  assert.throws(() => generateTrace({ ...config, bounds: { ...config.bounds, trace_pods_count: 1 } }, cell, 101, 'development'), /trace_cap/);
});


test('R39 trace: A0 and A4 pair identical arm-free JSON and sha256', () => {
  const paired = { ...cell, replicas: 2, partition: true };
  const a0 = generateTrace(config, paired, 101, 'development'), a4 = generateTrace(config, paired, 101, 'development');
  assert.equal(a0.json, a4.json); assert.equal(a0.sha256, a4.sha256);
  assert.equal(Object.hasOwn(a0.trace, 'arm'), false);
  assert.equal(a0.trace.partition.partition_target_A0, config.grid.partition_target_A0);
  assert.equal(a0.trace.partition.partition_target_later, config.grid.partition_target_later);
});

test('R46 partition key: A0 and every configured later arm', async () => {
  const { partitionTargetKey } = await import('./trace.mjs');
  const cases = [['A0', 'partition_target_A0'], ...[...config.arms, ...config.development_arms]
    .filter((arm) => arm !== 'A0').map((arm) => [arm, 'partition_target_later'])];
  assert.equal(cases.length, 8);
  for (const [arm, key] of cases) assert.equal(partitionTargetKey(arm), key, arm);
});

// R47 pins the pre-change development trace bytes.
test('R47 trace: base development digest unchanged', () => {
  assert.equal(generateTrace(config, cell, 101, 'development').sha256, '87dc28c9f992cb18890d49515d27c00ab61f5d6c525019968f3690c3c3d1d95a');
});


test('R47 stream: canonical id and supported phase are required', () => {
  for (const args of [[1, 'analysis'], [1, 'analysis', undefined, 'development'],
    [1, 'analysis', '0'], [1, 'analysis', '0', 'x'], [1, 'analysis', '0', 'transfer']]) {
    assert.throws(() => stream(...args), { code: 'trace' });
  }
  for (const phase of ['development', 'confirmation']) assert.equal(typeof stream(1, 'analysis', '0', phase).nextUint64(), 'bigint');
});
test('R47 trace callers: missing and invalid phase refused', () => {
  for (const phase of [undefined, 'x']) {
    assert.throws(() => nodeSet(config, cell, 101, phase), { code: 'trace' });
    assert.throws(() => generateTrace(config, cell, 101, phase), { code: 'trace' });
  }
  assert.notEqual(generateTrace(config, cell, 101, 'development').sha256,
    generateTrace(config, cell, 101, 'confirmation').sha256);
});
