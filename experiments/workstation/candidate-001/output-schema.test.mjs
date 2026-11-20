// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { readBounded, deadline } from './io.mjs';
import { hostContext, HOST_CONTEXT_KEYS } from './host-context.mjs';
const schema = JSON.parse((await readBounded(new URL('./output.schema.json', import.meta.url), 65536)).toString());

test('schema: closed per-cell records, metrics and nested cell identity', () => {
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.cell.additionalProperties, false);
  const metricSchema = schema.definitions.metrics;
  assert.equal(metricSchema.additionalProperties, false);
  assert.equal(schema.properties.authority.const, 'NO_RESULT');
  assert.ok(schema.required.includes('raw_segment_sha256'));
  assert.deepEqual(schema.properties.host_context, { $ref: '#/definitions/host_context' });
  assert.deepEqual([...schema.definitions.host_context.required].sort(), [...HOST_CONTEXT_KEYS].sort());
  for (const key of ['mem_available_GiB_start', 'mem_available_GiB_end']) {
    assert.deepEqual(schema.definitions.host_context.properties[key], { anyOf: [{ type: 'number', minimum: 0 }, { type: 'null' }] });
  }
});
test('schema: Ajv rejects extra, missing, negative, relabelled and incomplete success outputs', async (t) => {
  const root = new URL('../../../', import.meta.url);
  // A wrong root depth must fail here, not turn the Ajv check into a permanent skip.
  await deadline(() => lstat(new URL('package.json', root)), 1000, 'repository root');
  try { await deadline(() => lstat(new URL('node_modules', root)), 1000, 'schema dependency directory'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('node_modules absent in sandbox; host judge must validate with lib/ajv.mjs'); return;
  }
  const { createAjv } = await import('../lib/ajv.mjs');
  const validate = createAjv({ allErrors: true, strict: true }).compile(schema);
  const row = { schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT', run_id: '0123456789abcdef',
    cell_id: 'x', arm: 'A0', phase: 'development', seed: 101,
    cell: { id: 'x', n: 100, heterogeneity: 'homogeneous', lambda_pods_s: 25, replicas: 1, partition: false },
    status: 'not_run', reason: 'host_unavailable', config_sha256: 'a'.repeat(64), receipt_sha256: 'b'.repeat(64),
    trace_sha256: null, raw_segment_sha256: null, raw_segment_bytes: null, audit_offset_bytes: null, metrics: null, replay: null, host_context: hostContext(null, null) };
  assert.equal(validate(row), true, JSON.stringify(validate.errors));
  for (const mutate of [(v) => { v.extra = 1; }, (v) => { delete v.seed; }, (v) => { v.cell.extra = 1; },
    (v) => { v.authority = 'RESULT'; }, (v) => { v.status = 'completed'; }, (v) => { v.raw_segment_bytes = -1; },
    (v) => { v.host_context = null; }, (v) => { delete v.host_context.mem_available_GiB_start; }]) {
    const bad = structuredClone(row); mutate(bad); assert.equal(validate(bad), false);
  }
  const success = { ...row, status: 'completed', reason: null, trace_sha256: 'c'.repeat(64), raw_segment_sha256: 'd'.repeat(64),
    raw_segment_bytes: 0, audit_offset_bytes: 0,
    cpu_cgroup_s: 0, cpu_tick_s: 0, memory_peak_bytes: 0, pids_events_max: 0, cpu_method: 'tick', replay: { send_lag_p99_ms: 100, replay_lag: false }, metrics: {
      L50_ms: 1, L99_ms: 1, kappa: 0, g_adm: 0, leaderless_s: 0, c: 0,
      accepted_bindings: 1, rejected_bindings: 0, admission_rejects: 0, successful_placements: 1,
      pending: 0, lease_losses: 0, scheduler_cpu_s: 0, lease_role: 'leader', status: 'completed', faults: [] } };
  assert.equal(validate(success), true, JSON.stringify(validate.errors));
  const negative = structuredClone(success); negative.metrics.c = -1;
  assert.equal(validate(negative), false);
  const fault = structuredClone(success); fault.metrics.admission_rejects = 1;
  assert.equal(validate(fault), false);
});


test('R39 schema: append-only arms, lease role and bounded excerpt fields', () => {
  assert.deepEqual(schema.properties.arm.enum, ['A0', 'A1', 'A2', 'A3', 'A3f', 'A4', 'A4-noctx', 'A4-nogate']);
  assert.deepEqual(schema.definitions.metrics.properties.lease_role.enum, ['leader', 'no-leader', 'per-replica']);
  assert.equal(schema.properties.lease_excerpt_lines.anyOf[0].maximum, 4096);
  assert.equal(schema.properties.lease_excerpt_sha256.anyOf[0].pattern, '^[a-f0-9]{64}$');
});

test('R46 schema: nullable accounting and completed-only tick authority', () => {
  const keys = ['cpu_cgroup_s', 'cpu_tick_s', 'memory_peak_bytes', 'pids_events_max', 'cpu_method'];
  for (const key of keys.slice(0, 4)) {
    assert.equal(schema.properties[key].anyOf[0].minimum, 0);
    assert.equal(schema.properties[key].anyOf[1].type, 'null');
  }
  assert.equal(schema.properties.pids_events_max.anyOf[0].type, 'integer');
  assert.deepEqual(schema.properties.cpu_method.enum, ['tick', 'cgroup', null]);
  const completed = schema.allOf.find((rule) => rule.if?.properties?.status?.const === 'completed').then;
  assert.deepEqual(completed.required, keys);
  assert.deepEqual(completed.properties.cpu_method, { const: 'tick' });
  assert.deepEqual(completed.properties.pids_events_max, { const: 0 });
});
