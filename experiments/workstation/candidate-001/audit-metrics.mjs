import { createReadStream } from 'node:fs';
import { percentile } from '../lib/percentile.mjs';
import { HarnessError } from './io.mjs';

const DEFAULT_LIMITS = { byteCap: 4294967296, lineCap: 1048576, eventCap: 2000000, timeoutMs: 30000 };
const STAGES = new Set(['RequestReceived', 'ResponseStarted', 'ResponseComplete', 'Panic']);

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
    resource: ref.resource, namespace: ref.namespace, name: ref.name, subresource: ref.subresource ?? '',
    code: event.responseStatus.code, lease: event.requestObject?.spec ?? null };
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

export function parseAuditText(text, limits = {}) {
  const reader = new JsonlReader(limits); reader.feed(Buffer.from(text)); return reader.finish();
}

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

function leaseWrites(events, end) {
  const writes = events.filter((e) => e.resource === 'leases' && e.name === 'kube-scheduler'
    && e.namespace === 'kube-system' && ['create', 'update'].includes(e.verb) && e.code >= 200 && e.code < 300)
    .sort(eventOrder);
  const result = [];
  for (const event of writes) {
    const spec = event.lease;
    if (!spec?.holderIdentity || !Number.isSafeInteger(spec.leaseDurationSeconds) || spec.leaseDurationSeconds <= 0) {
      throw new HarnessError('lease', 'missing lease requestObject.spec');
    }
    const renew = timestampNs(spec.renewTime), acquire = timestampNs(spec.acquireTime ?? spec.renewTime);
    if (renew <= end && event.time <= end) result.push({ ...event, renew, acquire,
      expiry: renew + BigInt(spec.leaseDurationSeconds) * 1000000000n, holder: spec.holderIdentity });
  }
  return result;
}

function coverageGap(writes, start, end) {
  if (!writes.length) return null;
  const firstAcquire = writes.reduce((earliest, w) => w.acquire < earliest ? w.acquire : earliest, writes[0].acquire);
  const first = firstAcquire > start ? firstAcquire : start;
  let covered = first, gap = 0n;
  for (const write of [...writes].sort((a, b) => a.renew < b.renew ? -1 : 1)) {
    const left = write.renew < first ? first : write.renew;
    const right = write.expiry > end ? end : write.expiry;
    if (right <= covered) continue;
    if (left > covered) gap += left - covered;
    covered = right;
  }
  if (covered < end) gap += end - covered;
  return Number(gap) / 1e9;
}

function holderChanges(writes, start) {
  let holder = null, losses = 0;
  for (const write of writes) {
    if (holder !== null && holder !== write.holder && write.time >= start) losses += 1;
    holder = write.holder;
  }
  return losses;
}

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

export function computeMetrics(events, { trace, placements, start_ns, end_ns, arm = 'A0', leaseRole = 'leader', expectedCreates = null }) {
  validateMetricBounds(trace, start_ns, end_ns);
  const state = { pods: new Map(trace.pods.map((p) => [p.name, { ...p }])),
    remaining: new Map(trace.nodes.map((n) => [n.name, { ...n }])), placements,
    accepted: 0, rejected: 0, admission: 0, faults: [] };
  if (state.pods.size !== trace.pods.length || state.remaining.size !== trace.nodes.length) throw new HarnessError('metrics', 'duplicate trace identity');
  verifyExpectedCreates(state, events, expectedCreates);
  replayPodEvents(state, events, start_ns, end_ns);
  const records = [...state.pods.values()].filter((p) => p.create !== undefined).map((p) => ({
    name: p.name, create_ns: String(p.create), binding_ns: p.binding === undefined ? null : String(p.binding),
    node: p.node ?? null, successful: p.successful === true,
    admission_reject: p.admission_reject === true, latency_ms: p.latency_ms ?? null }));
  const latencies = records.filter((p) => p.successful).map((p) => p.latency_ms);
  const lease = leaseMetrics(events, start_ns, end_ns, leaseRole);
  if (lease.leaderless_s === null) state.faults.push('no-lease-acquired');
  if (arm === 'A0' && state.admission > 0) state.faults.push('A0-admission-reject');
  return { metrics: { L50_ms: percentile(latencies, .5), L99_ms: percentile(latencies, .99),
    kappa: state.accepted ? state.rejected / state.accepted * 1000 : null,
    g_adm: state.accepted ? state.admission / state.accepted * 1000 : null,
    accepted_bindings: state.accepted, rejected_bindings: state.rejected, admission_rejects: state.admission,
    successful_placements: latencies.length, pending: records.length - latencies.length,
    ...lease, status: state.faults.length ? 'harness_fault' : 'completed', faults: state.faults }, records };
}
