import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { generateTrace, nodeSet, capacityCheck, stream, validateCell } from './trace.mjs';
const config = await loadConfig();
const cell = { id: 'test', n: 100, heterogeneity: 'homogeneous', lambda_pods_s: 25, replicas: 1, partition: false };

test('trace: byte stability, pairing, phases, W edges and truncated lifetimes', () => {
  const a = generateTrace(config, cell, 101), b = generateTrace(config, cell, 101);
  assert.equal(a.json, b.json); assert.equal(a.sha256, b.sha256);
  assert.notEqual(a.sha256, generateTrace(config, cell, 202).sha256);
  assert.ok(a.trace.pods.every((p) => p.arrival_s > 0 && p.arrival_s < 40 && p.lifetime_s > 0 && p.lifetime_s <= 30));
  assert.equal(a.trace.partition, null);
  assert.notEqual(stream(101, 'analysis').nextUint64(), stream(101, 'analysis', '0', 'confirmation').nextUint64());
  assert.throws(() => stream(101, 'unknown'), /scope/);
  assert.throws(() => stream(-1, 'analysis'), /seed/);
  assert.throws(() => stream(1, 'analysis', '01'), /canonical ID/);
});
test('trace: maximum lambda and node count, seeded classes, partition boundaries', () => {
  assert.equal(generateTrace(config, { ...cell, lambda_pods_s: 550 }, 101).trace.nodes.length, 100);
  assert.equal(nodeSet(config, { n: 20000, heterogeneity: 'heterogeneous' }, 101).length, 20000);
  const largest = generateTrace(config, { ...cell, n: 20000, lambda_pods_s: 550 }, 101).trace;
  assert.equal(largest.nodes.length, 20000); assert.ok(largest.pods.at(-1).arrival_s < 40);
  assert.throws(() => capacityCheck(config, 550, 'heterogeneous'), /capacity/);
  assert.deepEqual(nodeSet(config, cell, 101), nodeSet(config, cell, 101));
  const p = generateTrace(config, { ...cell, replicas: 2, partition: true }, 101).trace.partition;
  assert.deepEqual(p, { start_s: 10, end_s: 30, target: 'current-lease-holder' });
});
test('trace: bad lambda, capacity violation, unknown class, arm input refuses', () => {
  for (const lambda_pods_s of [0, -1, NaN, Infinity, 550.01]) {
    assert.throws(() => generateTrace(config, { ...cell, lambda_pods_s }, 101), /lambda/);
  }
  assert.equal(capacityCheck(config, 550), true);
  assert.throws(() => capacityCheck(config, 551), /capacity/);
  assert.throws(() => capacityCheck(config, 0), /lambda/);
  assert.throws(() => generateTrace(config, { ...cell, arm: 'A0' }, 101), /identity/);
  assert.throws(() => validateCell(config, { ...cell, heterogeneity: 'unknown' }), /class/);
  assert.throws(() => nodeSet(config, { ...cell, n: 99 }, 101), /node count/);
  assert.throws(() => nodeSet(config, { ...cell, heterogeneity: 'unknown' }, 101), /class/);
  assert.throws(() => validateCell(config, { ...cell, replicas: 1, partition: true }), /scenario/);
  const crowded = structuredClone(config); crowded.pod_classes.homogeneous[0].cpu_m = 10000;
  assert.throws(() => capacityCheck(crowded, 550), /cpu_m/);
  assert.throws(() => generateTrace({ ...config, bounds: { ...config.bounds, trace_pods_count: 1 } }, cell, 101), /trace_cap/);
});
