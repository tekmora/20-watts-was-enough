// R45 bounded single-store lease evidence; NO_RESULT development code.
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { deadline, writeExclusive, HarnessError } from './io.mjs';
import { hashFile } from './files.mjs';
import committed from './harness.config.json' with { type: 'json' };
import { ETCD_LOG } from './host-context.mjs';
import { VM_ROOT, VM_NODE, GUEST } from './vm-config.mjs';

async function* auditLines(path, cap) {
  const input = createReadStream(path, { highWaterMark: 65536, signal: AbortSignal.timeout(30000) });
  let pending = Buffer.alloc(0), bytes = 0, index = 0;
  try {
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > cap) throw new HarnessError('audit_cap', 'excerpt byte cap');
      const data = Buffer.concat([pending, chunk]); let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        if (++index > 2000000 || end - start > 1048576) throw new HarnessError('audit_cap', 'excerpt line cap');
        const line = data.subarray(start, end + 1); start = end + 1;
        yield { line, event: JSON.parse(line.toString('utf8')), index };
      }
      pending = data.subarray(start);
      if (pending.length > 1048576) throw new HarnessError('audit_cap', 'excerpt line cap');
    }
    if (pending.length) {
      if (++index > 2000000) throw new HarnessError('audit_cap', 'excerpt event cap');
      yield { line: pending, event: JSON.parse(pending.toString('utf8')), index };
    }
  } finally { input.destroy(); }
}

const isLease = (event) => event.objectRef?.resource === 'leases' && event.objectRef.namespace === 'kube-system';
const isWrite = (event) => ['create', 'update', 'patch', 'delete', 'deletecollection'].includes(event.verb);

async function compressed(target, lines) {
  await writeExclusive(target, '');
  try {
    await pipeline(lines, createGzip(), createWriteStream(target, { flags: 'r+', mode: 0o600 }),
      { signal: AbortSignal.timeout(30000) });
  } catch (error) {
    await deadline(() => rm(target), 30000, 'remove owned partial excerpt');
    throw error;
  }
}

// leaseExcerpt: Retains verbatim kube-system lease events within the configured line cap.
export async function leaseExcerpt(raw, target, cap, lineCap = committed.bounds.lease_writes_count) {
  if (!Number.isSafeInteger(lineCap) || lineCap < 1 || lineCap > 4096) throw new HarnessError('lease_excerpt_cap', 'invalid lease line bound');
  let count = 0;
  async function* lines() {
    for await (const { line, event } of auditLines(raw, cap)) {
      if (!isLease(event)) continue;
      if (++count > lineCap) throw new HarnessError('lease_excerpt_cap', 'lease excerpt exceeds bounds.lease_writes_count');
      yield line;
    }
  }
  await compressed(target, lines());
  return { lease_excerpt_sha256: (await hashFile(target, cap + 1048576)).sha256, lease_excerpt_lines: count };
}

// failureExcerpt: Retains bounded audit errors, lease writes and the final event tail.
export async function failureExcerpt(raw, target, cap) {
  const selected = new Set(), tail = Array(2000), errors = new Set(), writes = new Set(); let total = 0;
  for await (const { event, index } of auditLines(raw, cap)) {
    total = index; tail[(index - 1) % 2000] = index;
    if (typeof event.auditID !== 'string' || event.auditID.length < 1 || event.auditID.length > 128) {
      throw new HarnessError('audit_event', 'excerpt auditID');
    }
    if (event.responseStatus?.code >= 400 && errors.size < 2000 && !errors.has(event.auditID)) {
      errors.add(event.auditID); selected.add(index);
    }
    if (event.objectRef?.resource === 'leases' && isWrite(event) && writes.size < 20000 && !writes.has(event.auditID)) {
      writes.add(event.auditID); selected.add(index);
    }
  }
  for (let i = 0; i < Math.min(total, 2000); i += 1) selected.add(tail[i]);
  async function* lines() {
    const ids = new Set();
    for await (const { line, event, index } of auditLines(raw, cap)) {
      if (!selected.has(index) || ids.has(event.auditID)) continue;
      ids.add(event.auditID); yield line;
    }
  }
  await compressed(target, lines());
}

// removeCellRaw: Removes only the collected run unit raw audit segment.
export async function removeCellRaw(context, cell, directory) {
  try { await deadline(() => rm(resolve(directory, 'raw.jsonl'), { force: true }), 30000, 'remove raw segment'); }
  finally {
    await context.runner('incus', ['exec', context.name, '--', VM_NODE, GUEST, 'remove-raw', `${VM_ROOT}/cells/${cell.id}`], { timeoutMs: 30000 });
  }
}

async function pullFailureRaw(context, cell, raw) {
  const path = `${VM_ROOT}/cells/${cell.id}/raw.jsonl`;
  const result = await context.runner('incus', ['exec', context.name, '--', 'stat', '-c', '%s', path],
    { timeoutMs: 10000, outputCap: 128 });
  const text = result.stdout.toString('utf8').trim();
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(Number(text))
    || Number(text) > context.config.bounds.audit_segment_bytes) throw new HarnessError('audit_cap', 'failed segment size');
  await context.runner('incus', ['file', 'pull', `${context.name}${path}`, raw], { timeoutMs: 30000 });
  await hashFile(raw, context.config.bounds.audit_segment_bytes);
}

// failureEvidence: Collects bounded failure artifacts without replacing the original failure.
export async function failureEvidence(context, cell, directory) {
  const evidence_errors = [], raw = resolve(directory, 'raw.jsonl');
  const attempt = async (label, operation) => {
    try { return await deadline(operation, 120000, label); }
    catch (error) { evidence_errors.push(`${label}:${String(error.code ?? 'unknown').slice(0, 64)}`); return null; }
  };
  await attempt('audit_pull', () => pullFailureRaw(context, cell, raw));
  await attempt('audit_excerpt', () => failureExcerpt(raw, resolve(directory, 'failure-audit.jsonl.gz'), context.config.bounds.audit_segment_bytes));
  await attempt('host_raw_remove', () => deadline(() => rm(raw, { force: true }), 30000, 'remove failed raw'));
  await attempt('guest_raw_remove', () => context.runner('incus', ['exec', context.name, '--', VM_NODE, GUEST,
    'remove-raw', `${VM_ROOT}/cells/${cell.id}`], { timeoutMs: 30000 }));
  const tails = {};
  for (const [key, path] of [['kube_apiserver_tail', '/root/.kwok/clusters/c001/logs/kube-apiserver.log'], ['etcd_tail', ETCD_LOG]]) {
    const result = await attempt(key, () => context.runner('incus', ['exec', context.name, '--', 'tail', '-c', '65536', path],
      { timeoutMs: 10000, outputCap: 131072 }));
    tails[key] = result ? result.stdout.subarray(0, 65536).toString('utf8') : null;
  }
  await attempt('logs_write', () => writeExclusive(resolve(directory, 'guest-logs.json'), JSON.stringify({ schema: 1, ...tails, evidence_errors })));
  return evidence_errors;
}
