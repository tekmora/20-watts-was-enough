// R46 explicit-arm and accounting conformance; R53 A0 release law; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseAuditText, readAudit, timestampNs, perReplicaLeaseMetrics, bindingWriterFault, leaseMetrics, computeMetrics } from './audit-metrics.mjs';
import { HarnessError } from './io.mjs';
const fixture = new URL('./fixtures/audit-probe-sample.jsonl', import.meta.url);
const sample = (await readFile(fixture, { encoding: 'utf8', signal: AbortSignal.timeout(1000) })).trim().split('\n').map(JSON.parse);
const t = (seconds) => `2026-11-19T11:31:${String(20 + seconds).padStart(2, '0')}.000000Z`;
const event = (index, seconds, id, name = 'p001', changes = {}) => ({ ...structuredClone(sample[index]),
  auditID: id, stageTimestamp: t(seconds), objectRef: { ...sample[index].objectRef, name }, ...changes });
const parse = (events) => parseAuditText(events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
const trace = { nodes: [{ name: 'n', cpu_m: 1000, memory_Mi: 1024, pods_count: 1 }],
  pods: ['p001', 'p002', 'p003'].map((name) => ({ name, cpu_m: 1000, memory_Mi: 1024 })) };
const options = { arm: 'A0', trace, placements: { p001: { nodeName: 'n' }, p002: { nodeName: 'n' }, p003: { nodeName: 'n' } },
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
  const armEvents = events.map((e) => e.objectRef.subresource === 'binding' ? { ...e, userAgent: 'c001-replica-0' } : e);
  assert.equal(run(armEvents, { arm: 'A1', rehashLogs: replicaCounters(1) }).metrics.status, 'completed');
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

// r53Time extends the existing fixture clock across minute boundaries without losing milliseconds.
const r53Time = (seconds) => new Date(Date.parse(t(0)) + seconds * 1000).toISOString();
// r53Lease builds bounded synthetic audit writes through the existing event helper.
function r53Lease(seconds, id, holder, duration = 5, changes = {}) {
  const stamp = r53Time(seconds);
  return event(2, 0, id, 'kube-scheduler', { stageTimestamp: stamp,
    requestObject: { spec: { holderIdentity: holder, renewTime: stamp, acquireTime: stamp, leaseDurationSeconds: duration } }, ...changes });
}
// r53Metrics exercises parsing and the public A0 metric surface with an inclusive window.
const r53Metrics = (events, end = 20) => leaseMetrics(parse(events), timestampNs(t(0)), timestampNs(r53Time(end)));

test('R53 d: smoke shape ignores release 1.268 s after window end and a failed renewal', () => {
  const writes = [r53Lease(1.009, 's1-a', 's1', 15), r53Lease(6.009, 's1-b', 's1', 15),
    r53Lease(10.009, 's1-c', 's1', 15), r53Lease(28.915, 's2-acquire', 's2', 15),
    r53Lease(30.479, 's1-timeout', 's1', 15, { responseStatus: { code: 504 }, requestObject: {} })];
  const expected = { leaderless_s: 19.991, lease_losses: 1, lease_role: 'leader' };
  assert.deepEqual(r53Metrics(writes, 60), expected);
  assert.deepEqual(r53Metrics([...writes, r53Lease(61.268, 'stop', '', 1)], 60), expected);
});

const r53CoverageCases = [
  ['e: in-window release clamps coverage', [r53Lease(1, 'a', 's1'), r53Lease(3, 'b', '', 1), r53Lease(7, 'c', 's2')], 12, 1],
  ['e: no release preserves coverage', [r53Lease(1, 'a', 's1'), r53Lease(7, 'c', 's2')], 9, 1],
  ['c: release then same holder has no loss', [r53Lease(1, 'a', 's1'), r53Lease(3, 'b', '', 1), r53Lease(7, 'c', 's1')], 12, 0],
  ['b: only releases have no acquisition', [r53Lease(2, 'a', '', 1), r53Lease(3, 'b', '', 1)], null, 0],
  ['b: release before first acquisition cannot move coverage earlier',
    [r53Lease(0, 'release', '', 1), r53Lease(1, 'a', 's1'), r53Lease(7, 'c', 's2')], 9, 1],
  ['a: one space remains a holder', [r53Lease(1, 'space', ' ')], 14, 0],
  ['b: release beyond frontier adds no coverage', [r53Lease(1, 'a', 's1'), r53Lease(8, 'b', '', 10), r53Lease(10, 'c', 's2')], 9, 1],
];
for (const [name, events, gap, losses] of r53CoverageCases) {
  test(`R53 ${name}`, () => {
    assert.deepEqual(r53Metrics(events), { leaderless_s: gap, lease_losses: losses, lease_role: 'leader' });
    assert.deepEqual(r53Metrics(events.toReversed()), r53Metrics(events));
  });
}

for (const [name, releaseID, releaseTime, acquireTime, gap] of [
  ['auditID release first', 'a-release', 3, 3, 12],
  ['auditID release last', 'z-release', 3, 3, 17],
  ['audit time release first', 'z-release', 4, 5, 12],
  ['audit time release last', 'a-release', 5, 4, 17],
]) {
  test(`R53 b: equal renew instants use ${name} in either input order`, () => {
    const release = r53Lease(3, releaseID, '', 1, { stageTimestamp: t(releaseTime) });
    const acquire = r53Lease(3, 'm-acquire', 's2', 5, { stageTimestamp: t(acquireTime) });
    const writes = [r53Lease(1, 'first', 's1'), release, acquire];
    const expected = { leaderless_s: gap, lease_losses: 1, lease_role: 'leader' };
    assert.deepEqual(r53Metrics(writes), expected);
    assert.deepEqual(r53Metrics(writes.toReversed()), expected);
  });
}

for (const verb of ['create', 'update']) {
  test(`R53 a: 2xx ${verb} release needs no acquireTime and adds no duration coverage`, () => {
    const release = r53Lease(3, 'release', '', 100, { verb, responseStatus: { code: 201 },
      requestObject: { spec: { holderIdentity: '', renewTime: t(3), leaseDurationSeconds: 100 } } });
    assert.deepEqual(r53Metrics([r53Lease(1, 'first', 's1'), release]),
      { leaderless_s: 17, lease_losses: 0, lease_role: 'leader' });
  });
}

for (const [name, spec] of [
  ['missing spec', undefined], ['null spec', null], ['missing holder', {}],
  ['null holder', { holderIdentity: null }], ['non-string holder', { holderIdentity: 1 }],
  ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', undefined].map((duration) =>
    [`bad release duration ${String(duration)}`, { holderIdentity: '', leaseDurationSeconds: duration }]),
]) {
  test(`R53 a: ${name} refused before window filtering`, () => {
    const invalid = r53Lease(21, 'bad', '', 1, { requestObject: { spec: { renewTime: t(21), leaseDurationSeconds: 1, ...spec } } });
    if (spec == null) invalid.requestObject = { spec };
    assert.throws(() => r53Metrics([invalid]), (error) => error instanceof HarnessError
      && error.code === 'lease' && error.message === 'lease: missing lease requestObject.spec');
  });
}

test('R53 a: release renewTime must parse even after window end', () => {
  const release = r53Lease(21, 'bad-time', '', 1);
  release.requestObject.spec.renewTime = 'invalid';
  assert.throws(() => r53Metrics([release]), (error) => error instanceof HarnessError && error.code === 'audit_timestamp');
});

test('R53 e: release renew at end and end plus 1 ns preserve nanosecond boundaries', () => {
  const atEnd = r53Lease(20, 'release', '', 1);
  const after = '2026-11-19T11:31:40.000000001Z';
  const held = r53Lease(1, 'holder', 's1', 30);
  assert.deepEqual(r53Metrics([held, atEnd]), { leaderless_s: 0, lease_losses: 0, lease_role: 'leader' });
  const release = structuredClone(atEnd); release.requestObject.spec.renewTime = after;
  assert.deepEqual(r53Metrics([held, release]), r53Metrics([held]));
  assert.equal(timestampNs(parse([atEnd])[0].lease.renewTime), timestampNs(t(20)));
  assert.equal(timestampNs(parse([release])[0].lease.renewTime), timestampNs(t(20)) + 1n);
});

test('R53 e: release audit time at end is included and end plus 1 ns is excluded', () => {
  const held = r53Lease(1, 'holder', 's1', 30);
  const takeover = r53Lease(3, 'a-takeover', 's2', 5, { stageTimestamp: t(20) });
  const release = r53Lease(3, 'z-release', '', 1, { stageTimestamp: t(20) });
  assert.deepEqual(r53Metrics([held, takeover, release]), { leaderless_s: 17, lease_losses: 1, lease_role: 'leader' });
  release.stageTimestamp = '2026-11-19T11:31:40.000000001Z';
  assert.deepEqual(r53Metrics([held, takeover, release]), { leaderless_s: 0, lease_losses: 1, lease_role: 'leader' });
});

test('R53 f: per-replica empty holder still raises HarnessError lease', () => {
  const write = replicaLease(0, 1); write.lease.holderIdentity = '';
  assert.throws(() => perReplicaLeaseMetrics([write], replicaCounters(1), 0n, ns(20)),
    (error) => error instanceof HarnessError && error.code === 'lease');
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

test('audit: lease excerpt preserves verbatim lines, all verbs/codes and replayed lease metrics', { timeout: 10000 }, async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { gunzipSync } = await import('node:zlib');
  const { deadline, writeExclusive, sha256 } = await import('./io.mjs');
  const { leaseExcerpt } = await import('./evidence.mjs');
  const directory = await deadline(() => mkdtemp(resolve(tmpdir(), 'c001-leases-')), 1000);
  try {
    const lease = (seconds, id, holder) => event(2, seconds, id, 'kube-scheduler', {
      requestObject: { spec: { holderIdentity: holder, renewTime: t(seconds), acquireTime: t(seconds), leaseDurationSeconds: 5 } } });
    const fixtures = [sample, [lease(1, 'a', 's1'), lease(4, 'b', 's1'), lease(12, 'c', 's2')],
      [lease(1, 'a', 's1'), { ...lease(4, 'b', 's1'), verb: 'get', responseStatus: { code: 404 } },
        { ...lease(12, 'c', 's2'), verb: 'delete', responseStatus: { code: 500 } }]];
    for (const [index, events] of fixtures.entries()) {
      const raw = resolve(directory, `raw-${index}`), target = resolve(directory, `leases-${index}.gz`);
      const lines = events.map((event) => JSON.stringify(event)); await writeExclusive(raw, lines.join('\n') + '\n');
      const result = await leaseExcerpt(raw, target, 67108864);
      const bytes = await readFile(target, { signal: AbortSignal.timeout(1000) }), excerpt = gunzipSync(bytes);
      const excerptPath = resolve(directory, `excerpt-${index}`); await writeExclusive(excerptPath, excerpt);
      const expected = events.filter((e) => e.objectRef.resource === 'leases' && e.objectRef.namespace === 'kube-system');
      assert.equal(excerpt.toString(), expected.map(JSON.stringify).join('\n') + (expected.length ? '\n' : ''));
      assert.equal(result.lease_excerpt_lines, expected.length); assert.equal(result.lease_excerpt_sha256, sha256(bytes));
      await assert.rejects(leaseExcerpt(raw, target, 67108864), { code: 'EEXIST' });
      assert.equal(sha256(await readFile(target, { signal: AbortSignal.timeout(1000) })), result.lease_excerpt_sha256);
      assert.deepEqual(leaseMetrics(await readAudit(excerptPath), options.start_ns, options.end_ns),
        leaseMetrics(await readAudit(raw), options.start_ns, options.end_ns));
    }
    const raw = resolve(directory, 'cap'), target = resolve(directory, 'cap.gz');
    const line = JSON.stringify(lease(1, 'boundary', 's1')) + '\n';
    await writeExclusive(raw, line.repeat(4096));
    assert.equal((await leaseExcerpt(raw, target, 67108864)).lease_excerpt_lines, 4096);
    await deadline(() => rm(target), 1000); await deadline(() => rm(raw), 1000);
    await writeExclusive(raw, line.repeat(4097));
    await assert.rejects(leaseExcerpt(raw, target, 67108864), (error) => error.code === 'lease_excerpt_cap');
    await assert.rejects(readFile(target, { signal: AbortSignal.timeout(1000) }), { code: 'ENOENT' });
  } finally { await deadline(() => rm(directory, { recursive: true }), 1000); }
});


const ns = (seconds) => BigInt(Math.round(seconds * 1e9));
const wall = (seconds) => new Date(seconds * 1000).toISOString();
function replicaCounters(count, entries = {}) {
  return Array.from({ length: count }, (_, index) => ({ arm: 'A1', index,
    role: { rehash_log_dropped: 0, rehash_log: entries[index] ?? [] } }));
}
function replicaLease(index, renew, duration = 5, id = `${index}-${renew}`) {
  return { id, time: ns(renew), resource: 'leases', namespace: 'kube-system', name: `c001-arm-s${index}`,
    verb: 'update', code: 200, lease: { holderIdentity: `c001-arm-s${index}_42`, renewTime: wall(renew), leaseDurationSeconds: duration } };
}
const rehash = (at, live) => ({ at: wall(at), live });
const leaseCases = [
  ['no expiry', [replicaLease(0, 0, 20)], replicaCounters(1), 10, 0, 0],
  ['rehash one ms later', [replicaLease(0, 0), replicaLease(1, 0, 20)], replicaCounters(2, { 1: [rehash(5.001, [1])] }), 10, 1, .001],
  ['before expiry ignored', [replicaLease(0, 0), replicaLease(1, 0, 20)], replicaCounters(2, { 1: [rehash(4.999, [1])] }), 10, 1, 5],
  ['no rehash to window end', [replicaLease(0, 0)], replicaCounters(1), 10, 1, 5],
  ['overlapping intervals once', [replicaLease(0, 0), replicaLease(0, 8, 20), replicaLease(1, 1)], replicaCounters(2), 10, 2, 5],
  ['nested intervals once', [replicaLease(0, 0), replicaLease(1, 1)], replicaCounters(2), 10, 2, 5],
  ['expiry at window end', [replicaLease(0, 0)], replicaCounters(1), 5, 0, 0],
  ['latest live peer', [replicaLease(0, 0), replicaLease(1, 0, 20), replicaLease(2, 0, 20)],
    replicaCounters(3, { 1: [rehash(5.001, [1, 2])], 2: [rehash(7, [1, 2])] }), 10, 1, 2],
  ['next write before rehash', [replicaLease(0, 0), replicaLease(0, 6, 20)], replicaCounters(1), 10, 1, 1],
];
for (const [name, events, logs, end, losses, seconds] of leaseCases) {
  test(`R39 per-replica: ${name}`, () => {
    const result = perReplicaLeaseMetrics(events, logs, 0n, ns(end));
    assert.equal(result.lease_losses, losses); assert.equal(result.leaderless_s, seconds);
    assert.equal(result.lease_role, 'per-replica');
  });
}
test('R39 per-replica: A0 counters refused and dropped rehash faults the cell', () => {
  const a0 = replicaCounters(1); a0[0].arm = 'A0';
  assert.throws(() => perReplicaLeaseMetrics([], a0, 0n, ns(10)), { code: 'lease' });
  const logs = replicaCounters(1); logs[0].role.rehash_log_dropped = 1;
  assert.throws(() => perReplicaLeaseMetrics([], logs, 0n, ns(10)), { code: 'rehash_log_overflow' });
  assert.ok(run([], { arm: 'A1', rehashLogs: logs }).metrics.faults.includes('rehash_log_overflow'));
});
test('R39 writer: identities, denied agent Bindings and all agent write verbs', () => {
  const bind = { resource: 'pods', subresource: 'binding', verb: 'create', code: 403,
    username: 'system:serviceaccount:kube-system:c001-agent', userAgent: 'c001-replica-0' };
  assert.equal(bindingWriterFault([bind], 'A1', 2, 'kwok-admin'), true);
  for (const verb of ['create', 'update', 'patch', 'delete']) {
    assert.equal(bindingWriterFault([{ ...bind, resource: 'leases', subresource: '', verb }], 'A1', 2, 'kwok-admin'), true);
  }
  for (const [arm, userAgent] of [['A0', 'kube-scheduler/v1.36.6'], ['A4', 'c001-replica-1']]) {
    assert.equal(bindingWriterFault([{ ...bind, username: 'kwok-admin', userAgent }], arm, 2, 'kwok-admin'), false);
    assert.equal(bindingWriterFault([{ ...bind, username: 'foreign', userAgent }], arm, 2, 'kwok-admin'), true);
  }
  const raw = event(1, 2, 'agent-denied', 'p001', { responseStatus: { code: 403 }, user: { username: bind.username } });
  const result = run([raw]); assert.equal(result.metrics.status, 'harness_fault');
  assert.ok(result.metrics.faults.includes('binding_writer'));
});


test('R45 create audit: collection name comes from the request object', () => {
  const make = (seconds, id) => event(2, seconds, id, 'kube-scheduler', {
    requestObject: { metadata: { name: 'kube-scheduler' }, spec: { holderIdentity: 's1',
      renewTime: t(seconds), acquireTime: t(0), leaseDurationSeconds: 15 } } });
  const create = { ...make(0, 'create'), verb: 'create', responseStatus: { code: 201 },
    objectRef: { resource: 'leases', namespace: 'kube-system', name: '' } };
  const renewal = make(2, 'renew');
  assert.equal(leaseMetrics(parse([create, renewal]), timestampNs(t(0)), timestampNs(t(10))).leaderless_s, 0);
  assert.equal(leaseMetrics(parse([renewal]), timestampNs(t(0)), timestampNs(t(10))).leaderless_s, 2);
});


test('R39 per-replica: prior expiry gap clips to window without an in-window loss', () => {
  const events = [replicaLease(0, 0), replicaLease(1, 0, 20)];
  const result = perReplicaLeaseMetrics(events, replicaCounters(2), ns(6), ns(8));
  assert.equal(result.lease_losses, 0); assert.equal(result.leaderless_s, 2);
  const recovered = replicaCounters(2, { 1: [rehash(5.001, [1])] });
  assert.equal(perReplicaLeaseMetrics(events, recovered, ns(6), ns(8)).leaderless_s, 0);
});

for (const [label, stamp, gap] of [
  ['1 ns before expiry ignored', '1970-01-01T00:00:04.999999999Z', 5],
  ['exact expiry counted', '1970-01-01T00:00:05.000000000Z', 0],
  ['1 ns after expiry leaves 1 ns gap', '1970-01-01T00:00:05.000000001Z', 1e-9],
]) {
  test(`R46 rehash: ${label}`, () => {
    const events = [replicaLease(0, 0), replicaLease(1, 0, 20)];
    const logs = replicaCounters(2, { 1: [{ at: stamp, live: [1] }] });
    const result = perReplicaLeaseMetrics(events, logs, 0n, ns(10));
    assert.equal(result.lease_losses, 1); assert.equal(result.leaderless_s, gap);
  });
}
test('R46 metrics: explicit arm required', () => {
  const missing = { ...options }; delete missing.arm;
  assert.throws(() => computeMetrics([], missing), { code: 'arm' });
});
