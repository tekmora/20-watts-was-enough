import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseAuditText, readAudit, timestampNs, leaseMetrics, computeMetrics } from './audit-metrics.mjs';
const fixture = new URL('./fixtures/audit-probe-sample.jsonl', import.meta.url);
const sample = (await readFile(fixture, { encoding: 'utf8', signal: AbortSignal.timeout(1000) })).trim().split('\n').map(JSON.parse);
const t = (seconds) => `2026-11-19T11:31:${String(20 + seconds).padStart(2, '0')}.000000Z`;
const event = (index, seconds, id, name = 'p001', changes = {}) => ({ ...structuredClone(sample[index]),
  auditID: id, stageTimestamp: t(seconds), objectRef: { ...sample[index].objectRef, name }, ...changes });
const parse = (events) => parseAuditText(events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
const trace = { nodes: [{ name: 'n', cpu_m: 1000, memory_Mi: 1024, pods_count: 1 }],
  pods: ['p001', 'p002', 'p003'].map((name) => ({ name, cpu_m: 1000, memory_Mi: 1024 })) };
const options = { trace, placements: { p001: { nodeName: 'n' }, p002: { nodeName: 'n' }, p003: { nodeName: 'n' } },
  start_ns: timestampNs(t(0)), end_ns: timestampNs(t(30)), leaseRole: 'no-leader' };
const run = (events, extra = {}) => computeMetrics(parse(events), { ...options, ...extra });

test('audit: preserved real fixture, precise timestamps, percentile and rejection denominator', async () => {
  assert.equal((await readAudit(fixture)).length, 4);
  const real = computeMetrics(parseAuditText(sample.slice(0, 2).map(JSON.stringify).join('\n')),
    { ...options, start_ns: timestampNs('2026-11-19T11:31:20Z'), end_ns: timestampNs('2026-11-19T11:32:00Z') });
  assert.equal(real.metrics.L50_ms, 52.795); assert.equal(real.metrics.g_adm, 0);
  assert.equal(timestampNs(t(1)) - timestampNs(t(0)), 1000000000n);
  assert.equal(timestampNs('2026-11-19T11:31:20.000000001Z') - timestampNs(t(0)), 1n);
  const result = run([event(0, 1, 'a'), event(1, 2, 'b'),
    event(1, 3, 'c', 'p001', { responseStatus: { code: 409 } })]);
  assert.equal(result.metrics.L99_ms, 1000); assert.equal(result.metrics.kappa, 1000);
  assert.equal(result.metrics.pending, 0); assert.equal(result.metrics.accepted_bindings, 1);
  assert.equal(result.metrics.status, 'completed');
});
test('audit: duplicate accepted bindings, missing create, bind before create and missing node fault', () => {
  assert.match(run([event(0, 1, 'a'), event(1, 2, 'b'), event(1, 3, 'c')]).metrics.faults.join(), /duplicate-binding/);
  assert.match(run([event(1, 2, 'b')]).metrics.faults.join(), /without-create/);
  assert.match(run([event(1, 1, 'a'), event(0, 2, 'b')]).metrics.faults.join(), /without-create/);
  assert.match(run([event(0, 1, 'a'), event(1, 2, 'b')], { placements: {} }).metrics.faults.join(), /target/);
  assert.equal(run([event(0, 1, 'a')]).metrics.pending, 1);
  assert.equal(run([]).metrics.L99_ms, null); assert.equal(run([]).metrics.kappa, null);
});
test('audit: input order independent, timestamp ties use auditID, admission rejection and delete release', () => {
  const creates = [event(0, 1, 'a'), event(0, 1, 'b', 'p002'), event(0, 1, 'c', 'p003')];
  const binds = [event(1, 2, 'd'), event(1, 2, 'e', 'p002')];
  const deleted = event(0, 3, 'f', 'p001', { verb: 'delete', responseStatus: { code: 200 } });
  const events = [...creates, ...binds, deleted, event(1, 4, 'g', 'p003')];
  const result = run(events);
  assert.deepEqual(run(events.toReversed()), result);
  assert.equal(result.metrics.admission_rejects, 1);
  assert.equal(result.metrics.successful_placements, 2); assert.equal(result.metrics.pending, 1);
  assert.equal(result.metrics.g_adm, 1000 / 3); assert.equal(result.metrics.status, 'harness_fault');
  assert.equal(result.records[1].admission_reject, true);
  assert.equal(run(events, { arm: 'A1' }).metrics.status, 'completed');
});
test('audit: lease interval union, gap, holder changes and no-leader role', () => {
  const lease = (seconds, id, holder, duration = 5) => event(2, seconds, id, 'kube-scheduler', {
    requestObject: { spec: { holderIdentity: holder, renewTime: t(seconds), acquireTime: t(seconds), leaseDurationSeconds: duration } } });
  const events = parse([lease(1, 'a', 's1'), lease(4, 'b', 's1'), lease(12, 'c', 's2')]);
  const m = leaseMetrics(events, timestampNs(t(0)), timestampNs(t(20)));
  assert.equal(m.leaderless_s, 6); assert.equal(m.lease_losses, 1);
  assert.deepEqual(leaseMetrics([], 0n, 0n, 'no-leader'), { leaderless_s: 0, lease_losses: 0, lease_role: 'no-leader' });
  assert.equal(leaseMetrics([], 0n, 1n).leaderless_s, null);
  assert.throws(() => leaseMetrics([], 2n, 1n), /window/);
  assert.throws(() => leaseMetrics([], 0n, 1n, 'bad'), /role/);
  assert.throws(() => leaseMetrics(parse([event(2, 1, 'x', 'kube-scheduler', { requestObject: {} })]),
    timestampNs(t(0)), timestampNs(t(20))), /spec/);
});
test('audit: malformed JSON, unknown stage, byte/line/event caps and duplicate identity', async () => {
  assert.throws(() => parseAuditText('{bad}\n'), /audit_json/);
  assert.throws(() => parse([event(0, 1, 'a', 'p001', { stage: 'Mystery' })]), /audit_stage/);
  const text = JSON.stringify(sample[0]);
  assert.throws(() => parseAuditText(text, { byteCap: 10 }), /byte cap/);
  assert.throws(() => parseAuditText(text, { lineCap: 10 }), /line cap/);
  assert.equal(parseAuditText(text, { byteCap: Buffer.byteLength(text), lineCap: Buffer.byteLength(text) }).length, 1);
  assert.throws(() => parseAuditText(text + '\n' + text, { eventCap: 1 }), /line cap/);
  assert.throws(() => parseAuditText(text + '\n' + text), /audit_duplicate/);
  assert.throws(() => parseAuditText('\n'), /empty line/);
  assert.throws(() => timestampNs('bad'), /timestamp/);
  assert.throws(() => parseAuditText(text, { byteCap: 0 }), /bounds/);
  assert.equal(parse([event(0, 1, 'a', 'p001', { stage: 'RequestReceived' })]).length, 0);
  await assert.rejects(readAudit(new URL('./absent.jsonl', import.meta.url)), /audit_io/);
  assert.throws(() => computeMetrics([], { ...options, end_ns: options.start_ns }), /window/);
});

test('audit: accepted replay creates missing from audit cannot appear as zero pending success', () => {
  const missing = run([], { expectedCreates: ['p001'] });
  assert.equal(missing.metrics.status, 'harness_fault');
  assert.deepEqual(missing.metrics.faults, ['missing-create:p001']);
  assert.equal(run([event(0, 1, 'a')], { expectedCreates: ['p001'] }).metrics.status, 'completed');
  assert.throws(() => run([], { expectedCreates: ['unknown'] }), /unexpected replay/);
});
