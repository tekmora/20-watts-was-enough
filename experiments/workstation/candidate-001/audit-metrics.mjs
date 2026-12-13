// R39 per-replica lease and Binding writer metrics; R46/R53; NO_RESULT development code.
import { createReadStream } from 'node:fs';
import { percentile } from '../lib/percentile.mjs';
import { HarnessError } from './io.mjs';
import { requireArm } from './trace.mjs';

const DEFAULT_LIMITS = { byteCap: 4294967296, lineCap: 1048576, eventCap: 2000000, timeoutMs: 30000 };
const STAGES = new Set(['RequestReceived', 'ResponseStarted', 'ResponseComplete', 'Panic']);

// timestampNs: Parses canonical audit wall time with nanosecond precision.
export function timestampNs(text) {
  const match = typeof text === 'string' && text.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/u);
  if (!match || !Number.isFinite(Date.parse(`${match[1]}Z`))
    || new Date(`${match[1]}Z`).toISOString().slice(0, 19) !== match[1]) throw new HarnessError('audit_timestamp', 'invalid timestamp');
  return BigInt(Date.parse(`${match[1]}Z`)) * 1000000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

function validResponseCode(code) { return Number.isInteger(code) && code >= 100 && code <= 599; }

function validateAuditEnvelope(event) {
  if (event.kind !== 'Event' || event.apiVersion !== 'audit.k8s.io/v1' || typeof event.auditID !== 'string' || !event.auditID.length || event.auditID.length > 128
    || !validResponseCode(event.responseStatus?.code)) throw new HarnessError('audit_event', 'malformed event');
}

function normalizeEvent(event) {
  if (!event || !STAGES.has(event.stage)) throw new HarnessError('audit_stage', 'unknown stage');
  if (event.stage !== 'ResponseComplete') return null;
  validateAuditEnvelope(event);
  const ref = event.objectRef ?? {};
  return { id: event.auditID, time: timestampNs(event.stageTimestamp), verb: event.verb,
    resource: ref.resource, namespace: ref.namespace, name: ref.name || event.requestObject?.metadata?.name, subresource: ref.subresource ?? '',
    ...auditActor(event), code: event.responseStatus.code, lease: auditLease(event) };
}

class JsonlReader {
  constructor(limits) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }; this.bytes = 0; this.lines = 0;
    this.pending = Buffer.alloc(0); this.events = []; this.ids = new Set();
    if (Object.values(this.limits).some((v) => !Number.isSafeInteger(v) || v <= 0)) {
      throw new HarnessError('audit_cap', 'invalid reader bounds');
    }
  }
  line(bytes) {
    if (++this.lines > this.limits.eventCap || bytes.length > this.limits.lineCap) throw new HarnessError('audit_cap', 'line cap');
    if (!bytes.length) throw new HarnessError('audit_json', `empty line ${this.lines}`);
    let event;
    try { event = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)); }
    catch (cause) { throw new HarnessError('audit_json', `malformed line ${this.lines}`, { cause }); }
    const normalized = normalizeEvent(event);
    if (!normalized) return;
    if (this.ids.has(normalized.id)) throw new HarnessError('audit_duplicate', 'duplicate auditID');
    this.ids.add(normalized.id); this.events.push(normalized);
  }
  feed(chunk) {
    this.bytes += chunk.length;
    if (this.bytes > this.limits.byteCap) throw new HarnessError('audit_cap', 'byte cap');
    const data = Buffer.concat([this.pending, chunk]);
    let start = 0;
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 10) continue;
      this.line(data.subarray(start, index)); start = index + 1;
    }
    this.pending = Buffer.from(data.subarray(start));
    if (this.pending.length > this.limits.lineCap) throw new HarnessError('audit_cap', 'line cap');
  }
  finish() { if (this.pending.length) this.line(this.pending); return this.events; }
}

// parseAuditText: Parses bounded audit JSONL with stage and identity checks.
export function parseAuditText(text, limits = {}) {
  const reader = new JsonlReader(limits); reader.feed(Buffer.from(text)); return reader.finish();
}

// readAudit: Streams an audit file within byte, line, event and time bounds.
export async function readAudit(path, limits = {}) {
  const reader = new JsonlReader(limits);
  const input = createReadStream(path, { highWaterMark: 65536,
    signal: AbortSignal.timeout(reader.limits.timeoutMs) });
  try {
    for await (const chunk of input) reader.feed(chunk);
    return reader.finish();
  } catch (cause) {
    if (cause instanceof HarnessError) throw cause;
    throw new HarnessError('audit_io', 'audit read failed', { cause });
  } finally { input.destroy(); }
}

function eventOrder(a, b) { return a.time < b.time ? -1 : a.time > b.time ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }

// leaseWrite classifies R53 holder and release writes before window filtering.
function leaseWrite(event) {
  const spec = event.lease;
  if (typeof spec?.holderIdentity !== 'string' || !Number.isSafeInteger(spec.leaseDurationSeconds) || spec.leaseDurationSeconds <= 0) {
    throw new HarnessError('lease', 'missing lease requestObject.spec');
  }
  const renew = timestampNs(spec.renewTime);
  if (spec.holderIdentity === '') return { ...event, release: true, holder: null, renew };
  return { ...event, renew, acquire: timestampNs(spec.acquireTime ?? spec.renewTime),
    expiry: renew + BigInt(spec.leaseDurationSeconds) * 1000000000n, holder: spec.holderIdentity };
}

// leaseWrites validates every R53 write and retains the existing inclusive window filter.
function leaseWrites(events, end) {
  const writes = events.filter((e) => e.resource === 'leases' && e.name === 'kube-scheduler'
    && e.namespace === 'kube-system' && ['create', 'update'].includes(e.verb) && e.code >= 200 && e.code < 300)
    .sort(eventOrder);
  const result = [];
  for (const event of writes) {
    const write = leaseWrite(event);
    if (write.renew <= end && write.time <= end) result.push(write);
  }
  return result;
}

// firstAcquisition excludes R53 releases and clips the earliest acquisition to the window.
function firstAcquisition(writes, start) {
  const holders = writes.filter((write) => !write.release);
  if (!holders.length) return null;
  const acquire = holders.reduce((earliest, write) => write.acquire < earliest ? write.acquire : earliest, holders[0].acquire);
  return acquire > start ? acquire : start;
}

// coverageGap sweeps renew time then audit order; R53 releases only clamp the frontier.
function coverageGap(writes, start, end) {
  const first = firstAcquisition(writes, start);
  if (first === null) return null;
  let covered = first, gap = 0n;
  for (const write of [...writes].sort((a, b) => a.renew < b.renew ? -1 : a.renew > b.renew ? 1 : eventOrder(a, b))) {
    const left = write.renew < first ? first : write.renew;
    if (write.release) { covered = covered > left ? left : covered; continue; }
    const right = write.expiry > end ? end : write.expiry;
    if (right <= covered) continue;
    if (left > covered) gap += left - covered;
    covered = right;
  }
  if (covered < end) gap += end - covered;
  return Number(gap) / 1e9;
}

// holderChanges ignores R53 releases without resetting the last holder.
function holderChanges(writes, start) {
  let holder = null, losses = 0;
  for (const write of writes) {
    if (write.release) continue;
    if (holder !== null && holder !== write.holder && write.time >= start) losses += 1;
    holder = write.holder;
  }
  return losses;
}

// leaseMetrics: Retains the A0 coverage and holder-change metric law.
export function leaseMetrics(events, start, end, role = 'leader') {
  if (end < start || !['leader', 'no-leader'].includes(role)) throw new HarnessError('lease', 'window or role');
  if (role === 'no-leader') return { leaderless_s: 0, lease_losses: 0, lease_role: role };
  const writes = leaseWrites(events, end);
  return { leaderless_s: coverageGap(writes, start, end), lease_losses: holderChanges(writes, start), lease_role: role };
}

function releasePod(state, name) {
  const record = state.pods.get(name);
  if (!record?.consumed) return;
  const node = state.remaining.get(record.node);
  node.cpu_m += record.cpu_m; node.memory_Mi += record.memory_Mi; node.pods_count += 1;
  record.consumed = false;
}

function acceptBinding(state, event) {
  state.accepted += 1;
  const record = state.pods.get(event.name);
  if (record?.create === undefined || event.time < record.create) { state.faults.push(`binding-before-or-without-create:${event.name}`); return; }
  if (record.binding !== undefined) { state.faults.push(`duplicate-binding:${event.name}`); return; }
  record.binding = event.time;
  record.node = state.placements[event.name]?.nodeName;
  const node = state.remaining.get(record.node);
  if (!node) { state.faults.push(`missing-binding-target:${event.name}`); return; }
  const exceeds = node.cpu_m < record.cpu_m || node.memory_Mi < record.memory_Mi || node.pods_count < 1;
  if (exceeds) { state.admission += 1; record.admission_reject = true; return; }
  node.cpu_m -= record.cpu_m; node.memory_Mi -= record.memory_Mi; node.pods_count -= 1;
  record.consumed = true; record.successful = true;
  record.latency_ms = Number(event.time - record.create) / 1e6;
}

function acceptedDelete(event) { return event.verb === 'delete' && event.code >= 200 && event.code < 300; }
function acceptedCreate(event) { return event.verb === 'create' && event.code === 201; }

function handlePodEvent(state, event) {
  if (event.subresource === 'binding' && event.verb === 'create') {
    if (event.code === 201) acceptBinding(state, event);
    else state.rejected += 1;
    return;
  }
  if (event.subresource) return;
  if (acceptedDelete(event)) { releasePod(state, event.name); return; }
  if (!acceptedCreate(event)) return;
  const record = state.pods.get(event.name);
  if (!record) { state.faults.push(`unknown-pod-create:${event.name}`); return; }
  if (record.create !== undefined) state.faults.push(`duplicate-create:${event.name}`);
  else record.create = event.time;
}

function replayPodEvents(state, events, start, end) {
  for (const event of [...events].sort(eventOrder)) {
    if (event.time < start || event.time > end || event.resource !== 'pods' || event.namespace !== 'default') continue;
    handlePodEvent(state, event);
  }
}

function verifyExpectedCreates(state, events, names) {
  if (names === null) return;
  if (!Array.isArray(names) || names.length > 100000) throw new HarnessError('metrics', 'expected create count');
  const observed = new Set(events.filter((event) => event.resource === 'pods' && event.namespace === 'default'
    && !event.subresource && acceptedCreate(event)).map((event) => event.name));
  for (const name of names) {
    if (!state.pods.has(name)) throw new HarnessError('metrics', 'unexpected replay pod');
    if (!observed.has(name)) state.faults.push(`missing-create:${name}`);
  }
}

function validateMetricBounds(trace, start, end) {
  if (end <= start || trace.pods.length > 100000 || trace.nodes.length > 20000) throw new HarnessError('metrics', 'window or trace bounds');
}

// computeMetrics: Replays pod events with arm-specific lease and writer checks.
export function computeMetrics(events, { trace, placements, start_ns, end_ns, arm, leaseRole = arm === 'A0' ? 'leader' : 'per-replica', expectedCreates = null, rehashLogs = [], writerUser = 'kwok-admin' }) {
  requireArm(arm);
  validateMetricBounds(trace, start_ns, end_ns);
  const state = { pods: new Map(trace.pods.map((p) => [p.name, { ...p }])),
    remaining: new Map(trace.nodes.map((n) => [n.name, { ...n }])), placements,
    accepted: 0, rejected: 0, admission: 0, faults: [] };
  if (state.pods.size !== trace.pods.length || state.remaining.size !== trace.nodes.length) throw new HarnessError('metrics', 'duplicate trace identity');
  checkBindingWriter(state, events, trace, arm, writerUser);
  verifyExpectedCreates(state, events, expectedCreates);
  replayPodEvents(state, events, start_ns, end_ns);
  const records = podRecords(state);
  const latencies = records.filter((p) => p.successful).map((p) => p.latency_ms);
  const lease = selectedLeaseMetrics(events, rehashLogs, start_ns, end_ns, arm, leaseRole, state.faults);
  checkA0Faults(state, arm, lease);
  return { metrics: { L50_ms: percentile(latencies, .5), L99_ms: percentile(latencies, .99),
    kappa: state.accepted ? state.rejected / state.accepted * 1000 : null,
    g_adm: state.accepted ? state.admission / state.accepted * 1000 : null,
    accepted_bindings: state.accepted, rejected_bindings: state.rejected, admission_rejects: state.admission,
    successful_placements: latencies.length, pending: records.length - latencies.length,
    ...lease, status: state.faults.length ? 'harness_fault' : 'completed', faults: state.faults }, records };
}

// bindingWriterFault checks every Binding create and every c001-agent write, including denials.
export function bindingWriterFault(events, arm, replicas, writerUser) {
  if (events.length > 2000000 || !Number.isSafeInteger(replicas) || replicas < 1 || replicas > 4
    || typeof writerUser !== 'string' || !writerUser.length) throw new HarnessError('binding_writer', 'writer bounds');
  return events.some((event) => {
    if (event.username === 'system:serviceaccount:kube-system:c001-agent'
      && ['create', 'update', 'patch', 'delete'].includes(event.verb)) return true;
    if (event.resource !== 'pods' || event.subresource !== 'binding' || event.verb !== 'create') return false;
    const agent = arm === 'A0' ? /^kube-scheduler\//u.test(event.userAgent ?? '')
      : Array.from({ length: replicas }, (_, i) => `c001-replica-${i}`).includes(event.userAgent);
    return event.username !== writerUser || !agent;
  });
}

function replicaLogs(records) {
  if (!Array.isArray(records) || records.length < 1 || records.length > 4) throw new HarnessError('lease', 'replica counter bounds');
  const logs = records.map((entry) => entry.record ?? entry);
  const indices = logs.map((entry) => entry.index).sort((a, b) => a - b);
  if (!indices.every((index, i) => index === i)) throw new HarnessError('lease', 'replica indices');
  return logs.map(normalizedReplicaLog);
}

function normalizedReplicaLog(entry) {
  if (!['A1', 'A2', 'A3', 'A3f', 'A4', 'A4-noctx', 'A4-nogate'].includes(entry.arm)) throw new HarnessError('lease', 'per-replica counters');
  const role = entry.role;
  if (!Array.isArray(role?.rehash_log) || role.rehash_log.length > 4096
    || !Number.isSafeInteger(role.rehash_log_dropped) || role.rehash_log_dropped < 0) throw new HarnessError('lease', 'rehash bounds');
  if (role.rehash_log_dropped > 0) throw new HarnessError('rehash_log_overflow', 'replica rehash entries dropped');
  return { index: entry.index, log: role.rehash_log.map((r) => {
    if (!Array.isArray(r.live) || r.live.length > 4 || !r.live.every((v, i) => Number.isInteger(v)
      && v >= 0 && v < 4 && (i === 0 || v > r.live[i - 1]))) throw new HarnessError('lease', 'rehash live set');
    return { at: timestampNs(r.at), live: r.live };
  }).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0) };

}

function replicaWrites(events, replicas, end) {
  const buckets = Array.from({ length: replicas }, () => []);
  for (const event of events) {
    if (!isReplicaLease(event) || event.time > end) continue;
    const index = Number(event.name.at(-1)), spec = event.lease;
    validateReplicaLease(spec, index, replicas);
    const renew = timestampNs(spec.renewTime);
    if (renew <= end) buckets[index].push({ ...event, renew, expiry: renew + BigInt(spec.leaseDurationSeconds) * 1000000000n });
  }
  return buckets.map((bucket) => bucket.sort(eventOrder));
}

function rehashedAt(logs, buckets, slot, expiry, end) {
  const peers = logs.filter(({ index }) => index !== slot && buckets[index].some((write) =>
    write.time <= expiry && write.renew <= expiry && write.expiry > expiry));
  if (!peers.length) return end;
  return peers.reduce((latest, peer) => {
    const first = peer.log.find((entry) => entry.at >= expiry && !entry.live.includes(slot));
    const at = first?.at ?? end;
    return at > latest ? at : latest;
  }, expiry);
}

function replicaIntervals(buckets, logs, start, end) {
  const intervals = []; let losses = 0;
  for (let slot = 0; slot < buckets.length; slot += 1) {
    const writes = buckets[slot];
    for (let i = 0; i < writes.length; i += 1) {
      const expiry = writes[i].expiry, next = writes[i + 1];
      if (expiry >= end || (next && next.time <= expiry)) continue;
      if (expiry >= start) losses += 1;
      const rehash = rehashedAt(logs, buckets, slot, expiry, end);
      const interval = clippedRecovery(expiry, next, rehash, start, end);
      if (interval) intervals.push(interval);
    }
  }
  return { intervals, losses };
}

function intervalSeconds(intervals) {
  let covered = 0n, right = -1n;
  for (const [left, end] of intervals.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
    if (end <= right) continue;
    covered += end - (left > right ? left : right); right = end;
  }
  return Number(covered) / 1e9;
}

// perReplicaLeaseMetrics measures R39 expiry losses and the union of bucket recovery gaps.
export function perReplicaLeaseMetrics(events, rehashLogs, start, end) {
  if (!Array.isArray(events) || events.length > 2000000 || typeof start !== 'bigint' || typeof end !== 'bigint'
    || end < start) throw new HarnessError('lease', 'per-replica window bounds');
  const logs = replicaLogs(rehashLogs), buckets = replicaWrites(events, logs.length, end);
  const { intervals, losses } = replicaIntervals(buckets, logs, start, end);
  return { lease_losses: losses, leaderless_s: intervalSeconds(intervals), lease_role: 'per-replica' };
}

function selectedLeaseMetrics(events, logs, start, end, arm, role, faults) {
  try { return arm === 'A0' ? leaseMetrics(events, start, end, role) : perReplicaLeaseMetrics(events, logs, start, end); }
  catch (cause) {
    if (cause.code !== 'rehash_log_overflow') throw cause;
    faults.push(cause.code);
    return { lease_role: 'per-replica', lease_losses: 0, leaderless_s: null };
  }
}

function isReplicaLease(event) {
  return event.resource === 'leases' && event.namespace === 'kube-system' && /^c001-arm-s[0-3]$/u.test(event.name)
    && ['create', 'update'].includes(event.verb) && event.code >= 200 && event.code < 300;
}
function validateReplicaLease(spec, index, replicas) {
  if (index >= replicas || !spec?.holderIdentity?.startsWith(`c001-arm-s${index}_`)
    || !Number.isSafeInteger(spec.leaseDurationSeconds) || spec.leaseDurationSeconds < 1) throw new HarnessError('lease', 'replica lease spec');
}

function clippedRecovery(expiry, next, rehash, start, end) {
  const right = next && next.time < rehash ? next.time : rehash;
  const left = expiry > start ? expiry : start;
  return right > left ? [left, right < end ? right : end] : null;
}

function auditActor(event) {
  return { username: event.user?.username ?? null, userAgent: event.userAgent ?? null };
}

function auditLease(event) { return event.requestObject?.spec ?? null; }

function podRecords(state) {
  return [...state.pods.values()].filter((p) => p.create !== undefined).map((p) => ({
    name: p.name, create_ns: String(p.create), binding_ns: p.binding === undefined ? null : String(p.binding),
    node: p.node ?? null, successful: p.successful === true,
    admission_reject: p.admission_reject === true, latency_ms: p.latency_ms ?? null }));
}

function checkBindingWriter(state, events, trace, arm, writerUser) {
  if (bindingWriterFault(events, arm, trace.cell?.replicas ?? 4, writerUser)) state.faults.push('binding_writer');
}

function checkA0Faults(state, arm, lease) {
  if (arm === 'A0' && lease.leaderless_s === null) state.faults.push('no-lease-acquired');
  if (arm === 'A0' && state.admission > 0) state.faults.push('A0-admission-reject');
}
