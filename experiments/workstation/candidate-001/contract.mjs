import { exactKeys } from '../lib/exact-keys.mjs';
import { HarnessError } from './io.mjs';
import { HOST_CONTEXT_KEYS } from './host-context.mjs';

export const CANDIDATE_001_CELL_CONTRACT_VERSION = 'candidate-001.a0-cell.v1';

const CELL_KEYS = ['id', 'n', 'heterogeneity', 'lambda_pods_s', 'replicas', 'partition'];
const RECORD_KEYS = ['schema', 'artifact', 'authority', 'run_id', 'cell_id', 'arm', 'phase', 'seed',
  'cell', 'status', 'reason', 'config_sha256', 'receipt_sha256', 'trace_sha256', 'raw_segment_sha256',
  'raw_segment_bytes', 'audit_offset_bytes', 'metrics', 'replay', 'host_context'];
const NULLABLE_METRICS = ['L50_ms', 'L99_ms', 'kappa', 'g_adm', 'leaderless_s', 'c'];
const COUNTS = ['accepted_bindings', 'rejected_bindings', 'admission_rejects', 'successful_placements', 'pending', 'lease_losses'];
const METRIC_KEYS = [...NULLABLE_METRICS, ...COUNTS, 'scheduler_cpu_s', 'lease_role', 'status', 'faults'];

function nonnegative(value) { return Number.isFinite(value) && value >= 0; }
function count(value) { return Number.isInteger(value) && value >= 0; }
function nullableNumber(value) { return value === null || nonnegative(value); }
function hash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function identity(value) { return typeof value === 'string' && /^[a-z0-9-]{1,48}$/.test(value); }
function text(value, min, max) {
  if (typeof value !== 'string' || value.length > max * 2) return false;
  const length = Array.from(value).length;
  return length >= min && length <= max;
}
function requireCell(valid) {
  if (!valid) throw new HarnessError('cell_contract', 'invalid candidate-001 cell');
}

function validCell(cell) {
  return exactKeys(cell, CELL_KEYS) && identity(cell.id) && [100, 1000, 5000, 20000].includes(cell.n)
    && ['homogeneous', 'heterogeneous'].includes(cell.heterogeneity)
    && Number.isFinite(cell.lambda_pods_s) && cell.lambda_pods_s > 0 && cell.lambda_pods_s <= 550
    && [1, 2, 4].includes(cell.replicas) && typeof cell.partition === 'boolean';
}

function validMetrics(metrics) {
  return exactKeys(metrics, METRIC_KEYS) && NULLABLE_METRICS.every((key) => nullableNumber(metrics[key]))
    && COUNTS.every((key) => count(metrics[key])) && nonnegative(metrics.scheduler_cpu_s)
    && ['leader', 'no-leader'].includes(metrics.lease_role)
    && ['completed', 'harness_fault'].includes(metrics.status)
    && Array.isArray(metrics.faults) && metrics.faults.length <= 200000
    && Array.from(metrics.faults).every((fault) => text(fault, 0, 256));
}

function validReplay(replay) {
  return exactKeys(replay, ['send_lag_p99_ms', 'replay_lag'])
    && nullableNumber(replay.send_lag_p99_ms) && typeof replay.replay_lag === 'boolean';
}

function validHostContext(context) {
  return exactKeys(context, HOST_CONTEXT_KEYS)
    && HOST_CONTEXT_KEYS.filter((key) => !['etcd_storage', 'etcd_db_bytes'].includes(key)).every((key) => nullableNumber(context[key]))
    && (context.etcd_db_bytes === null || (Number.isSafeInteger(context.etcd_db_bytes) && context.etcd_db_bytes >= 0))
    && [null, 'disk', 'tmpfs'].includes(context.etcd_storage);
}

function assertStatus(record) {
  const { status, reason, metrics, replay } = record;
  if (status === 'failed' || status === 'not_run') {
    requireCell(metrics === null && replay === null && text(reason, 1, 4096));
    return;
  }
  requireCell(validMetrics(metrics) && validReplay(replay)
    && hash(record.trace_sha256) && hash(record.raw_segment_sha256)
    && count(record.raw_segment_bytes) && count(record.audit_offset_bytes) && metrics.status === status);
  if (status === 'completed') {
    requireCell(reason === null && metrics.faults.length === 0 && metrics.admission_rejects === 0
      && (metrics.g_adm === 0 || metrics.g_adm === null));
  } else {
    requireCell(text(reason, 1, 4096) && metrics.faults.length >= 1);
  }
}

export function assertCandidate001Cell(record) {
  requireCell(exactKeys(record, RECORD_KEYS));
  requireCell(record.schema === 1 && record.artifact === 'candidate-001' && record.authority === 'NO_RESULT'
    && typeof record.run_id === 'string' && /^[a-f0-9]{16}$/.test(record.run_id)
    && identity(record.cell_id) && record.arm === 'A0' && record.phase === 'development'
    && [101, 202, 303].includes(record.seed) && validCell(record.cell)
    && ['completed', 'harness_fault', 'failed', 'not_run'].includes(record.status));
  requireCell((record.reason === null || text(record.reason, 1, 4096))
    && hash(record.config_sha256) && hash(record.receipt_sha256)
    && (record.trace_sha256 === null || hash(record.trace_sha256))
    && (record.raw_segment_sha256 === null || hash(record.raw_segment_sha256))
    && (record.raw_segment_bytes === null || (count(record.raw_segment_bytes) && record.raw_segment_bytes <= 4294967296))
    && (record.audit_offset_bytes === null || count(record.audit_offset_bytes)));
  requireCell(record.host_context === null || validHostContext(record.host_context));
  assertStatus(record);
}
