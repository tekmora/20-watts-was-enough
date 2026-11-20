// R45 synthetic retained lease replay; R49/R50 refusal boundaries; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { armCounterRecord } from './vm-run.test.mjs';
import { loadConfig } from './config.mjs';
import { armUnits } from './vm-config.mjs';
import { replayLeaseMetrics } from './lease-replay.mjs';
import { writeExclusive, sha256, deadline, HarnessError } from './io.mjs';
const config = await loadConfig();
const at = (s) => new Date(Date.parse('2100-01-01T00:00:00Z') + s * 1000).toISOString();
function auditLease(index, duration) {
  return { kind: 'Event', apiVersion: 'audit.k8s.io/v1', stage: 'ResponseComplete', auditID: `lease-${index}`,
    stageTimestamp: at(0), verb: 'create', responseStatus: { code: 201 },
    objectRef: { resource: 'leases', namespace: 'kube-system', name: `c001-arm-s${index}` },
    requestObject: { spec: { holderIdentity: `c001-arm-s${index}_42`, renewTime: at(0), leaseDurationSeconds: duration } } };
}
async function replayFixture(directory) {
  const bytes = gzipSync([auditLease(0, 5), auditLease(1, 20)].map(JSON.stringify).join('\n') + '\n');
  await writeExclusive(resolve(directory, 'leases.jsonl.gz'), bytes);
  await writeExclusive(resolve(directory, 'replay.json'), JSON.stringify({ cell_start: at(0), start_timestamp: at(0), end_timestamp: at(10) }));
  for (const unit of armUnits('A1', 2)) {
    const record = armCounterRecord(unit.role, unit.role === 'replica' ? unit.index - 1 : unit.index);
    if (unit.role === 'replica' && unit.index === 2) record.role.rehash_log = [{ at: at(5.001), live: [1] }];
    await writeExclusive(resolve(directory, `counters-${unit.role}-${unit.index}.json`), JSON.stringify(record));
  }
  return { arm: 'A1', cell: { replicas: 2, partition: true }, lease_excerpt_sha256: sha256(bytes), lease_excerpt_lines: 2,
    metrics: { lease_losses: 1, leaderless_s: .001, lease_role: 'per-replica' } };
}
test('R45 replay: two-replica partition equals record; digest tampering refused', async () => {
  const directory = await deadline(() => mkdtemp(resolve(tmpdir(), 'c001-replay-')), 1000);
  try {
    const record = await replayFixture(directory);
    assert.deepEqual(await replayLeaseMetrics(directory, record, config), record.metrics);
    await assert.rejects(replayLeaseMetrics(directory, { ...record, lease_excerpt_sha256: '0'.repeat(64) }, config), { code: 'lease_excerpt_sha256' });
    await assert.rejects(replayLeaseMetrics(directory, { ...record, lease_excerpt_lines: 1 }, config), { code: 'lease_replay' });
    await assert.rejects(replayLeaseMetrics(directory, record, { ...config, bounds: { ...config.bounds, lease_writes_count: 1 } }), { code: 'lease_excerpt_cap' });
    await assert.rejects(replayLeaseMetrics(directory, record, { ...config, bounds: { ...config.bounds, audit_segment_bytes: 32 } }), { code: 'lease_replay' });
    await assert.rejects(replayLeaseMetrics(directory, { ...record, metrics: { ...record.metrics, leaderless_s: 1 } }, config), { code: 'lease_replay' });
  } finally { await deadline(() => rm(directory, { recursive: true }), 1000); }
});

test('R50 lease replay: unknown arm and null metrics refused before reading any file', async () => {
  const directory = await deadline(() => mkdtemp(resolve(tmpdir(), 'c001-replay-absent-')), 1000);
  await deadline(() => rm(directory, { recursive: true }), 1000);
  for (const record of [{ arm: 'unknown', metrics: {} }, { arm: 'A1', metrics: null }]) {
    await assert.rejects(replayLeaseMetrics(directory, record, config), (error) => {
      assert.ok(error instanceof HarnessError); assert.equal(error.code, 'lease_replay');
      assert.equal(error.message, 'lease_replay: record arm or metrics');
      assert.equal(error.cause, undefined); return true;
    });
  }
});
