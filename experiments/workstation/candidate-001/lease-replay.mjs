// R45 single-store lease metric replay; R47; NO_RESULT development code.
import { isArm } from './config.mjs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { parseAuditText, timestampNs, leaseMetrics, perReplicaLeaseMetrics } from './audit-metrics.mjs';
import { armUnits } from './vm-config.mjs';
import { validateArmCounters } from './vm-run.mjs';
import { readBounded, sha256, HarnessError } from './io.mjs';

async function replayCounters(directory, record, config, replay) {
  const records = [];
  for (const unit of armUnits(record.arm, record.cell.replicas)) {
    const bytes = await readBounded(resolve(directory, `counters-${unit.role}-${unit.index}.json`), config.arm.counters_max_bytes);
    const counters = validateArmCounters(JSON.parse(bytes.toString('utf8')), unit, record.arm, config, replay.cell_start, record.cell.replicas);
    if (unit.role === 'replica') records.push(counters);
  }
  return records;
}

async function excerptEvents(directory, record, config) {
  const cap = config.bounds.audit_segment_bytes;
  const bytes = await readBounded(resolve(directory, 'leases.jsonl.gz'), cap + 1048576);
  if (sha256(bytes) !== record.lease_excerpt_sha256) throw new HarnessError('lease_excerpt_sha256', 'lease excerpt digest mismatch');
  const text = new TextDecoder('utf8', { fatal: true }).decode(gunzipSync(bytes, { maxOutputLength: cap }));
  const lines = text.length === 0 ? 0 : text.split('\n').length - Number(text.endsWith('\n'));
  if (lines > config.bounds.lease_writes_count) throw new HarnessError('lease_excerpt_cap', 'lease excerpt line cap');
  if (lines !== record.lease_excerpt_lines) throw new HarnessError('lease_replay', 'lease excerpt line count mismatch');
  return parseAuditText(text, { byteCap: cap, lineCap: config.bounds.audit_line_bytes,
    eventCap: config.bounds.lease_writes_count, timeoutMs: config.bounds.io_timeout_ms });
}

// replayLeaseMetrics verifies retained bytes, replays the frozen law and checks record equality.
export async function replayLeaseMetrics(directory, record, config) {
  try {
    if (!isArm(config, record.arm) || !record.metrics) {
      throw new HarnessError('lease_replay', 'record arm or metrics');
    }
    const events = await excerptEvents(directory, record, config);
    const replay = JSON.parse((await readBounded(resolve(directory, 'replay.json'), 67108864)).toString('utf8'));
    const start = timestampNs(replay.start_timestamp), end = timestampNs(replay.end_timestamp);
    const metrics = record.arm === 'A0' ? leaseMetrics(events, start, end)
      : perReplicaLeaseMetrics(events, await replayCounters(directory, record, config, replay), start, end);
    for (const key of ['lease_losses', 'leaderless_s', 'lease_role']) {
      if (metrics[key] !== record.metrics[key]) throw new HarnessError('lease_replay', `record ${key} mismatch`);
    }
    return metrics;
  } catch (cause) {
    if (cause instanceof HarnessError) throw cause;
    throw new HarnessError('lease_replay', 'retained lease replay failed', { cause });
  }
}
