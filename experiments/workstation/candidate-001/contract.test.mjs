// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { assertCandidate001Cell, CANDIDATE_001_CELL_CONTRACT_VERSION } from './contract.mjs';
import { readBounded, deadline } from './io.mjs';
import { HOST_CONTEXT_KEYS, hostContext } from './host-context.mjs';

const row = { schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT', run_id: '0123456789abcdef',
  cell_id: 'x', arm: 'A0', phase: 'development', seed: 101,
  cell: { id: 'x', n: 100, heterogeneity: 'homogeneous', lambda_pods_s: 25, replicas: 1, partition: false },
  status: 'not_run', reason: 'host_unavailable', config_sha256: 'a'.repeat(64), receipt_sha256: 'b'.repeat(64),
  trace_sha256: null, raw_segment_sha256: null, raw_segment_bytes: null, audit_offset_bytes: null, metrics: null, replay: null, host_context: hostContext(null, null) };
const success = { ...structuredClone(row), status: 'completed', reason: null, trace_sha256: 'c'.repeat(64),
  raw_segment_sha256: 'd'.repeat(64), raw_segment_bytes: 0, audit_offset_bytes: 0,
  cpu_cgroup_s: 0, cpu_tick_s: 0, memory_peak_bytes: 0, pids_events_max: 0, cpu_method: 'tick',
  replay: { send_lag_p99_ms: 100, replay_lag: false }, metrics: {
    L50_ms: 1, L99_ms: 1, kappa: 0, g_adm: 0, leaderless_s: 0, c: 0,
    accepted_bindings: 1, rejected_bindings: 0, admission_rejects: 0, successful_placements: 1,
    pending: 0, lease_losses: 0, scheduler_cpu_s: 0, lease_role: 'leader', status: 'completed', faults: [] } };
const fault = { ...structuredClone(success), status: 'harness_fault', reason: 'audit_fault',
  cpu_cgroup_s: null, cpu_tick_s: null, memory_peak_bytes: null, pids_events_max: null, cpu_method: null,
  metrics: { ...success.metrics, status: 'harness_fault', faults: ['audit_fault'], admission_rejects: 1, g_adm: 1000 } };
const fixtures = [
  ['not_run', row, true], ['completed with zero raw bytes', success, true], ['harness_fault', fault, true],
  ['failed', { ...row, status: 'failed' }, true],
  ['null root', null, false], ['array root', [], false],
];
function fixture(name, base, mutate, valid = false) {
  assert.ok(fixtures.length < 256, 'bounded contract fixture matrix');
  const value = structuredClone(base); mutate(value); fixtures.push([name, value, valid]);
}
fixture('extra key', row, (v) => { v.extra = 1; });
for (const key of Object.keys(row)) fixture(`missing ${key}`, row, (v) => { delete v[key]; });
fixture('extra cell key', row, (v) => { v.cell.extra = 1; });
fixture('authority RESULT', row, (v) => { v.authority = 'RESULT'; });
fixture('wrong artifact', row, (v) => { v.artifact = 'candidate-002'; });
fixture('wrong schema', row, (v) => { v.schema = 2; });
fixture('wrong arm', row, (v) => { v.arm = 'A5'; });
fixture('wrong phase', row, (v) => { v.phase = 'confirmation'; });
fixture('wrong seed', row, (v) => { v.seed = 404; });
fixture('wrong status', row, (v) => { v.status = 'ready'; });
fixture('completed without metrics', success, (v) => { v.metrics = null; });
fixture('completed without replay', success, (v) => { v.replay = null; });
fixture('null cell', row, (v) => { v.cell = null; });
fixture('array metrics', success, (v) => { v.metrics = []; });
fixture('array replay', success, (v) => { v.replay = []; });
fixture('negative raw_segment_bytes', row, (v) => { v.raw_segment_bytes = -1; });
fixture('raw byte maximum', success, (v) => { v.raw_segment_bytes = 4294967296; }, true);
fixture('raw byte overflow', success, (v) => { v.raw_segment_bytes = 4294967297; });
fixture('fractional raw bytes', success, (v) => { v.raw_segment_bytes = 0.5; });
fixture('negative audit offset', success, (v) => { v.audit_offset_bytes = -1; });
for (const key of ['config_sha256', 'receipt_sha256', 'trace_sha256', 'raw_segment_sha256']) {
  fixture(`invalid ${key}`, success, (v) => { v[key] = 'z'.repeat(64); });
  fixture(`short ${key}`, success, (v) => { v[key] = 'a'.repeat(63); });
  fixture(`null ${key}`, success, (v) => { v[key] = null; });
}
fixture('invalid run id', row, (v) => { v.run_id = 'A'.repeat(16); });
fixture('invalid cell id', row, (v) => { v.cell_id = 'X'; });
fixture('long cell id', row, (v) => { v.cell_id = 'x'.repeat(49); });
for (const key of Object.keys(row.cell)) fixture(`missing cell.${key}`, row, (v) => { delete v.cell[key]; });
for (const [key, value] of [['id', 'X'], ['n', 99], ['heterogeneity', 'other'], ['lambda_pods_s', 0],
  ['lambda_pods_s', 551], ['replicas', 3], ['partition', 0]]) {
  fixture(`invalid cell.${key} ${value}`, row, (v) => { v.cell[key] = value; });
}
fixture('cell upper boundary', row, (v) => { Object.assign(v.cell,
  { id: 'x'.repeat(48), n: 20000, heterogeneity: 'heterogeneous', lambda_pods_s: 550, replicas: 4, partition: true }); v.cell_id = v.cell.id; }, true);
fixture('reason 4096', row, (v) => { v.reason = 'x'.repeat(4096); }, true);
fixture('reason 4097', row, (v) => { v.reason = 'x'.repeat(4097); });
fixture('Unicode reason 4096', row, (v) => { v.reason = '😀'.repeat(4096); }, true);
fixture('Unicode reason 4097', row, (v) => { v.reason = '😀'.repeat(4097); });
fixture('empty reason', row, (v) => { v.reason = ''; });
fixture('null not_run reason', row, (v) => { v.reason = null; });
fixture('completed with reason', success, (v) => { v.reason = 'fault'; });
fixture('harness_fault without reason', fault, (v) => { v.reason = null; });
fixture('harness_fault without faults', fault, (v) => { v.metrics.faults = []; });
fixture('completed with faults', success, (v) => { v.metrics.faults = ['fault']; });
fixture('completed with admission rejects', success, (v) => { v.metrics.admission_rejects = 1; });
fixture('completed with admission rate', success, (v) => { v.metrics.g_adm = 1; });
fixture('metrics status mismatch', success, (v) => { v.metrics.status = 'harness_fault'; });
fixture('extra metric key', success, (v) => { v.metrics.extra = 1; });
for (const key of Object.keys(success.metrics)) {
  fixture(`missing metrics.${key}`, success, (v) => { delete v.metrics[key]; });
}
for (const key of ['L50_ms', 'L99_ms', 'kappa', 'g_adm', 'leaderless_s', 'c', 'scheduler_cpu_s',
  'accepted_bindings', 'rejected_bindings', 'admission_rejects', 'successful_placements', 'pending', 'lease_losses']) {
  fixture(`negative metrics.${key}`, success, (v) => { v.metrics[key] = -1; });
}
fixture('nullable metrics', success, (v) => {
  for (const key of ['L50_ms', 'L99_ms', 'kappa', 'g_adm', 'leaderless_s', 'c']) v.metrics[key] = null;
}, true);
fixture('fractional metric count', success, (v) => { v.metrics.pending = 0.5; });
fixture('infinite metric', success, (v) => { v.metrics.c = Infinity; });
fixture('NaN metric', success, (v) => { v.metrics.scheduler_cpu_s = NaN; });
fixture('invalid lease role', success, (v) => { v.metrics.lease_role = 'follower'; });
fixture('fault text 256', fault, (v) => { v.metrics.faults = ['x'.repeat(256)]; }, true);
fixture('fault text 257', fault, (v) => { v.metrics.faults = ['x'.repeat(257)]; });
fixture('fault count 200000', fault, (v) => { v.metrics.faults = Array(200000).fill(''); }, true);
fixture('fault count 200001', fault, (v) => { v.metrics.faults = Array(200001).fill(''); });
fixture('non-string fault', fault, (v) => { v.metrics.faults = [1]; });
fixture('sparse faults', fault, (v) => { v.metrics.faults = Array(1); });
fixture('not_run with metrics', row, (v) => { v.metrics = success.metrics; });
fixture('failed with replay', { ...row, status: 'failed' }, (v) => { v.replay = success.replay; });
fixture('extra replay key', success, (v) => { v.replay.extra = 1; });
fixture('missing replay lag', success, (v) => { delete v.replay.replay_lag; });
fixture('missing replay send lag', success, (v) => { delete v.replay.send_lag_p99_ms; });
fixture('negative replay send lag', success, (v) => { v.replay.send_lag_p99_ms = -1; });
fixture('null replay send lag', success, (v) => { v.replay.send_lag_p99_ms = null; }, true);
fixture('nonboolean replay lag', success, (v) => { v.replay.replay_lag = 0; });

const contextKeys = HOST_CONTEXT_KEYS;
fixture('null host context', row, (v) => { v.host_context = null; });
fixture('array host context', row, (v) => { v.host_context = []; });
fixture('sampled host context zero boundary', row, (v) => { v.host_context = Object.fromEntries(contextKeys.map((key) => [key, key === 'etcd_storage' ? 'disk' : 0])); }, true);
for (const storage of ['disk', 'tmpfs', null]) {
  fixture(`etcd storage ${storage}`, row, (v) => { v.host_context = { ...Object.fromEntries(contextKeys.map((key) => [key, null])), etcd_storage: storage, etcd_db_bytes: 9007199254740991 }; }, true);
}
for (const [key, values] of [['etcd_storage', ['other', '', 1, {}]], ['etcd_db_bytes', [-1, .5, '1', 9007199254740992]]]) {
  for (const value of values) fixture(`invalid ${key} ${value}`, row, (v) => {
    v.host_context = { ...Object.fromEntries(contextKeys.map((field) => [field, null])), [key]: value };
  });
}
fixture('sampled host context null fields', success, (v) => { v.host_context = Object.fromEntries(contextKeys.map((key) => [key, null])); }, true);
for (const value of [-1, Infinity, '1', [], {}]) {
  fixture(`invalid host context ${String(value)}`, row, (v) => { v.host_context = { ...Object.fromEntries(contextKeys.map((key) => [key, key === 'etcd_storage' ? 'disk' : 1])), load1_start: value }; });
}
fixture('host context unknown key', row, (v) => { v.host_context = { ...Object.fromEntries(contextKeys.map((key) => [key, null])), extra: 1 }; });
fixture('host context missing key', row, (v) => { v.host_context = Object.fromEntries(contextKeys.slice(1).map((key) => [key, null])); });
for (const key of ['mem_available_GiB_start', 'mem_available_GiB_end']) {
  fixture(`missing host context ${key}`, row, (v) => { delete v.host_context[key]; });
  fixture(`fractional host context ${key}`, row, (v) => { v.host_context[key] = 12.5; }, true);
  for (const value of [-1, Infinity, '12', {}]) {
    fixture(`invalid host context ${key} ${String(value)}`, row, (v) => { v.host_context[key] = value; });
  }
}

test('contract: concrete version', () => {
  assert.equal(CANDIDATE_001_CELL_CONTRACT_VERSION, 'candidate-001.a0-cell.v1');
});
for (const [name, value, valid] of fixtures) {
  test(`contract: ${name}`, () => {
    if (valid) assert.doesNotThrow(() => assertCandidate001Cell(value));
    else assert.throws(() => assertCandidate001Cell(value), /cell_contract: invalid candidate-001 cell/);
  });
}
test('contract: strict Ajv and runtime agree on every fixture', async (t) => {
  const root = new URL('../../../', import.meta.url);
  // A wrong root depth must fail here, not turn the agreement check into a permanent skip.
  await deadline(() => lstat(new URL('package.json', root)), 1000, 'repository root');
  try { await deadline(() => lstat(new URL('node_modules', root)), 1000, 'schema dependency directory'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('node_modules absent in sandbox; host judge must validate with lib/ajv.mjs'); return;
  }
  const schema = JSON.parse((await readBounded(new URL('./output.schema.json', import.meta.url), 65536)).toString());
  const { createAjv } = await import('../lib/ajv.mjs');
  const validate = createAjv({ allErrors: true, strict: true }).compile(schema);
  for (const [name, value, valid] of fixtures) {
    let accepted = true;
    try { assertCandidate001Cell(value); } catch { accepted = false; }
    assert.equal(validate(value), valid, `${name}: ${JSON.stringify(validate.errors)}`);
    assert.equal(accepted, valid, name);
  }
});


test('R39 contract: configured arms, legacy enums and per-replica role', async () => {
  const { loadConfig } = await import('./config.mjs'), config = await loadConfig();
  for (const arm of [...config.arms, ...config.development_arms]) {
    const record = structuredClone(success); record.arm = arm; record.cell_id = `${arm}-${record.cell.id}`;
    record.metrics.lease_role = arm === 'A0' ? 'leader' : 'per-replica';
    assert.doesNotThrow(() => assertCandidate001Cell(record));
  }
  assert.throws(() => assertCandidate001Cell({ ...row, arm: 'outside' }), { code: 'cell_contract' });
  const bad = structuredClone(success); bad.metrics.lease_role = 'per-replica';
  assert.throws(() => assertCandidate001Cell(bad), { code: 'cell_contract' });
  const legacy = structuredClone(success); legacy.metrics.lease_role = 'no-leader';
  assert.doesNotThrow(() => assertCandidate001Cell(legacy));
  for (const lines of [0, config.bounds.lease_writes_count]) {
    assert.doesNotThrow(() => assertCandidate001Cell({ ...success, lease_excerpt_sha256: 'a'.repeat(64), lease_excerpt_lines: lines }));
  }
  for (const lines of [-1, .5, config.bounds.lease_writes_count + 1]) {
    assert.throws(() => assertCandidate001Cell({ ...success, lease_excerpt_lines: lines }), { code: 'cell_contract' });
  }
});

test('R46 accounting: completed fields required; faults and not_run nullable', () => {
  assert.doesNotThrow(() => assertCandidate001Cell(success));
  for (const key of ['cpu_cgroup_s', 'cpu_tick_s', 'memory_peak_bytes', 'pids_events_max', 'cpu_method']) {
    const missing = { ...success }; delete missing[key];
    assert.throws(() => assertCandidate001Cell(missing), { code: 'cell_contract' });
    assert.throws(() => assertCandidate001Cell({ ...success, [key]: null }), { code: 'cell_contract' });
  }
  for (const patch of [{ pids_events_max: 1 }, { pids_events_max: .5 }, { cpu_method: 'cgroup' },
    { cpu_tick_s: -1 }, { memory_peak_bytes: -1 }, { cpu_cgroup_s: Infinity }]) {
    assert.throws(() => assertCandidate001Cell({ ...success, ...patch }), { code: 'cell_contract' });
  }
  const nulls = { cpu_cgroup_s: null, cpu_tick_s: null, memory_peak_bytes: null, pids_events_max: null, cpu_method: null };
  assert.doesNotThrow(() => assertCandidate001Cell({ ...row, ...nulls }));
  assert.doesNotThrow(() => assertCandidate001Cell({ ...fault, ...nulls }));
  assert.throws(() => assertCandidate001Cell({ ...row, ...nulls, cpu_method: 'tick' }), { code: 'cell_contract' });
});
for (const [arm, cell_id, valid] of [
  ['A2', 'A3-x', false], ['A0', 'x', true], ['A2', 'x', false], ['A0', 'A0-x', true],
  ['A2', 'A2-x', true], ['unknown', 'unknown-x', false],
]) {
  test(`R46 cell id: ${arm} ${cell_id} ${valid}`, () => {
    const value = { ...row, arm, cell_id };
    if (valid) assert.doesNotThrow(() => assertCandidate001Cell(value));
    else assert.throws(() => assertCandidate001Cell(value), { code: 'cell_contract' });
  });
}
