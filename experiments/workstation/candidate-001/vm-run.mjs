// R39/R45 arm binary preflight, counters pull and delegated guest scope; R46; R47; R48; R55; NO_RESULT development code.
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { acquireLock } from '../lib/output-lock.mjs';
import { createExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { isArm, loadConfig, withEtcdStorage } from './config.mjs';
import { assertCandidate001Cell } from './contract.mjs';
import { realClock } from './replay.mjs';
import { readAudit, computeMetrics, timestampNs } from './audit-metrics.mjs';
import { armCpuCost } from './cpu.mjs';
import { generateTrace, nodeSet, partitionTargetKey, requireArm } from './trace.mjs';
import { CELL_CAP, WILLIAMS_CYCLE, planBlocks, selectBlocks, planSha256 } from './plan.mjs';
import { armUnits, launchArgs, vmName, VM_NAME_PATTERN, VM_ROOT, VM_NODE, GUEST } from './vm-config.mjs';
import { prepareVm, stagePins, stageSources } from './vm-stage.mjs';
import { verifyArmBinaries } from './arm-build.mjs';
import { runBounded } from './process.mjs';
import { hashFile } from './files.mjs';
import { sampleHost, hostContext, blockStartRefusal } from './host-context.mjs';
import { leaseExcerpt, failureEvidence, removeCellRaw } from './evidence.mjs';
import { deadline, readBounded, writeExclusive, sha256, HarnessError } from './io.mjs';

// parseArgs enforces the bounded NO_RESULT VM execution boundary.
export function parseArgs(argv) {
  const flags = readFlags(argv);
  if (!['calibration', 'smoke', 'development'].includes(flags['--profile']) || !flags['--out']) {
    throw new HarnessError('cli', 'profile and output required; confirmation unavailable without released seeds');
  }
  const selection = parseSelection(flags);
  const result = { profile: flags['--profile'], out: resolve(flags['--out']) };
  if (flags['--etcd-storage'] !== undefined) {
    if (!['disk', 'tmpfs'].includes(flags['--etcd-storage'])) throw new HarnessError('cli', 'etcd storage');
    result.etcdStorage = flags['--etcd-storage'];
  }
  if (selection !== undefined) result.selection = selection;
  return result;
}

function readFlags(argv) {
  if (argv.length > 10 || argv.length % 2 !== 0) throw new HarnessError('cli', '--profile calibration|smoke|development --out <new-directory>: flag pairs required');
  const flags = {}, allowed = ['--profile', '--out', '--etcd-storage', '--shard', '--timing-n'];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!allowed.includes(flag) || Object.hasOwn(flags, flag) || !argv[index + 1]) throw new HarnessError('cli', 'unknown, repeated or empty flag');
    flags[flag] = argv[index + 1];
  }
  return flags;
}

function parseSelection(flags) {
  const chosen = ['--shard', '--timing-n'].filter((flag) => Object.hasOwn(flags, flag));
  if (flags['--profile'] !== 'development') {
    if (chosen.length) throw new HarnessError('cli', 'selection requires development');
    return undefined;
  }
  if (chosen.length !== 1) throw new HarnessError('cli', 'exactly one shard or timing selection required');
  const value = flags[chosen[0]];
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new HarnessError('cli', 'strict unsigned integer required');
  return chosen[0] === '--shard' ? { kind: 'shard', index: Number(value) } : { kind: 'timing', n: Number(value) };
}

function errorReason(error) { return error instanceof HarnessError ? error.code : (error.code ?? 'operational_failure'); }

function reportFailure(id, error) {
  const fields = { id: String(id).slice(0, 128), code: String(errorReason(error)).slice(0, 64),
    message: String(error.message).slice(0, 1000), guest_cause_code: error.guest_cause_code == null ? null : String(error.guest_cause_code).slice(0, 64),
    detail: typeof error.detail === 'string' ? error.detail.slice(0, 1024) : null,
    stderr_tail: String(error.stderr_tail ?? '').slice(-2000) };
  let line = JSON.stringify(fields);
  for (let trim = 0; trim < 3 && line.length > 4096; trim += 1) {
    fields.detail = fields.detail === null ? null : fields.detail.slice(0, Math.floor(fields.detail.length / 2));
    fields.message = fields.message.slice(0, Math.floor(fields.message.length / 2));
    fields.stderr_tail = fields.stderr_tail.slice(Math.ceil(fields.stderr_tail.length / 2));
    line = JSON.stringify(fields);
  }
  console.error(line);
}

// deleteVm enforces the bounded NO_RESULT VM execution boundary (R38/R55).
export async function deleteVm(runner, name) {
  if (typeof name !== 'string' || !VM_NAME_PATTERN.test(name)) throw new HarnessError('vm_name', 'delete refused');
  const listed = await runner('incus', ['list', name, '--format', 'json'], { timeoutMs: 10000 });
  const matches = JSON.parse(listed.stdout.toString()).filter((v) => v.name === name);
  if (matches.length > 1) throw new HarnessError('teardown', 'ambiguous VM identity');
  if (matches.length === 0) return;
  const marker = await runner('incus', ['config', 'get', name, 'user.tw-c001-owner'], { timeoutMs: 10000 });
  if (marker.stdout.toString().trim() !== name.slice(8)) throw new HarnessError('vm_ownership', 'VM owner marker mismatch; deletion refused');
  await runner('incus', ['delete', name, '--force'], { timeoutMs: 60000 });
}

async function launchVm(context) {
  for (let attempt = 0; attempt <= context.config.bounds.vm_launch_retries_count; attempt += 1) {
    try { await context.runner('incus', launchArgs(context.config, context.name), { timeoutMs: 300000 }); return; }
    catch (error) {
      await deleteVm(context.runner, context.name);
      if (attempt === context.config.bounds.vm_launch_retries_count) throw error;
    }
  }
}

async function waitAgent(context) {
  for (let poll = 0; poll < 180; poll += 1) {
    try { await context.runner('incus', ['exec', context.name, '--', 'true'], { timeoutMs: 1000 }); return; }
    catch (error) { if (poll === 179) throw new HarnessError('agent_timeout', 'VM agent unavailable', { cause: error }); }
    await context.clock.wait(1000);
  }
}

function boundedRunner(runner, clock, end, signal) {
  return (file, argv, options) => {
    const remaining = end - clock.now();
    if (signal?.aborted || remaining <= 0) throw new HarnessError('wall_budget', 'setup or total deadline');
    return runner(file, argv, { ...options, signal, timeoutMs: Math.max(1, Math.min(options.timeoutMs, Math.floor(remaining))) });
  };
}

function cellFailureStatus(error, started) {
  const bounds = new Set(['timeout', 'subprocess_timeout', 'subprocess_output_cap', 'wall_budget',
    'audit_cap', 'input_cap', 'file_cap', 'replay_steps', 'trace_cap', 'watch_cap', 'response_cap', 'ENOMEM', 'ENOSPC']);
  return !started && (bounds.has(error.code) || bounds.has(error.guest_cause_code)) ? 'not_run' : 'failed';
}

async function saveCellFailure(error, context, block, planned, diagnostic, save) {
  if (diagnostic.started) {
    diagnostic.end ??= await context.sample();
    error.evidence_errors = await failureEvidence(context, planned, diagnostic.directory);
    await failedReplayCount(context, diagnostic);
  }
  reportFailure(planned.id, error);
  const payload = { host_context: hostContext(diagnostic.start ?? context.blockStart,
    diagnostic.end, diagnostic.etcdCount, diagnostic.replay) };
  await save(context, block, planned, payload, cellFailureStatus(error, diagnostic.started), errorReason(error));
}

async function runCells(block, context, cell, save) {
  let healthy = true;
  for (const planned of block.run_units) {
    const started = context.clock.now();
    const result = await runPlanned(block, context, planned, cell, save, healthy);
    healthy = result.healthy;
    context.unitTimes.push({ id: planned.id, status: result.status, wall_s: (context.clock.now() - started) / 1000 });
  }
}

async function runPlanned(block, context, planned, cell, save, healthy) {
  const { config, clock } = context, remaining = context.end - clock.now();
  if (!healthy || remaining < config.bounds.cell_wall_s * 1000) {
    await save(context, block, planned, { host_context: hostContext(context.blockStart, null) },
      'not_run', healthy ? 'total_wall_budget' : 'block_failed');
    return { healthy, status: 'not_run' };
  }
  const diagnostic = { started: false };
  try {
    const cellEnd = clock.now() + config.bounds.cell_wall_s * 1000;
    const outcome = await deadline((signal) => cell({ ...context, signal, diagnostic,
      runner: boundedRunner(context.runner, clock, cellEnd, signal) }, block, planned),
    config.bounds.cell_wall_s * 1000, 'cell wall deadline');
    if (outcome?.status === 'harness_fault') {
      await failureEvidence(context, planned, diagnostic.directory);
      await save(context, block, planned, outcome.payload, outcome.status, outcome.reason);
    }
    return { healthy, status: unitStatus(outcome, context.outputs) };
  } catch (error) {
    await saveCellFailure(error, context, block, planned, diagnostic, save);
    return { healthy: false, status: cellFailureStatus(error, diagnostic.started) };
  }
}

const DEFAULT_BLOCK_OPERATIONS = Object.freeze({ prepare: prepareVm, cell: executeCell, save: saveCell });

async function attemptBlock(block, context, operations) {
  const { prepare, cell, save } = { ...DEFAULT_BLOCK_OPERATIONS, ...operations };
  const { config, clock } = context;
  let ready = false;
  try {
    const setupContext = { ...context, runner: boundedRunner(context.runner, clock,
      Math.min(context.end, clock.now() + config.bounds.block_setup_s * 1000)) };
    await launchVm(setupContext); await waitAgent(setupContext);
    await prepare(setupContext, { ...block, nodes: nodeSet(config, block, block.seed, block.phase) }); ready = true;
    await runCells(block, context, cell, save);
  } catch (error) {
    if (ready) throw error;
    reportFailure(block.id ?? `n${block.n}-${block.heterogeneity}-seed${block.seed}`, error);
    await saveNotRun(block, context, save, { host_context: hostContext(context.blockStart, null) }, errorReason(error));
    return { ready, reason: errorReason(error) };
  }
  return { ready, reason: null };
}

// runBlock attempts to delete the VM of an admitted block after its cells. A
// refused block start launches and deletes no VM. The tests do not show that the
// deletion comes after the cells, or that it follows a failed block.
// Test: "VM block: fake success and teardown; no incus executed"
// Test: "VM teardown refuses wrong identity and reports deletion failure"
// Test: "VM block-start refusal: every planned cell saved with context, no launch or deletion"
export async function runBlock(block, context, operations = {}) {
  validatePlanUnits(block, context.config);
  const started = { now: context.clock.now(), unix: Date.parse(context.clock.wall()) };
  const sample = operations.sample ?? context.sample ?? sampleHost;
  context = { ...context, sample, unitTimes: [] };
  try {
    context.blockStart = await sample();
    const refusal = blockStartRefusal(context.blockStart, context.config.bounds);
    if (refusal !== null) {
      await saveBlockRefusal(block, context, operations, context.blockStart, refusal);
      return { ready: false, reason: 'host_contention' };
    }
    return await admittedBlock(block, context, operations);
  } finally {
    const write = context.writeBlock ?? writeBlockTime;
    await write(block, context, started);
  }
}

async function admittedBlock(block, context, operations) {
  const attempt = await attemptBlock(block, context, operations).then((value) => ({ value }), (error) => ({ error }));
  try { await deleteVm(context.runner, context.name); }
  catch (cause) { throw new HarnessError('teardown_failed', `VM ${context.name} requires cleanup`, { cause }); }
  if ('error' in attempt) throw attempt.error;
  return attempt.value;
}

async function writeBlockTime(block, context, started) {
  const ended = { now: context.clock.now(), unix: Date.parse(context.clock.wall()) };
  const ordinal = block.ordinal ?? context.config.seeds.development.indexOf(block.seed);
  const record = { ordinal, n: block.n, heterogeneity: block.heterogeneity, seed: block.seed,
    started_unix_ms: started.unix, ended_unix_ms: ended.unix, wall_s: (ended.now - started.now) / 1000, units: context.unitTimes };
  try {
    await deadline(() => mkdir(resolve(context.directory, 'blocks'), { recursive: true }), 30000, 'blocks directory');
    await writeExclusive(resolve(context.directory, 'blocks', `${ordinal}.json`), canonicalJson(record));
  } catch (cause) { throw new HarnessError('block_time', 'exclusive block time write failed', { cause }); }
}

async function saveNotRun(block, context, save, payload, reason) {
  for (const planned of block.run_units) {
    const started = context.clock.now();
    await save(context, block, planned, payload, 'not_run', reason);
    context.unitTimes.push({ id: planned.id, status: 'not_run', wall_s: (context.clock.now() - started) / 1000 });
  }
}

// collectCell enforces the bounded NO_RESULT VM execution boundary.
export async function collectCell(context, cell, directory, dependencies = {}) {
  const e = { read: readBounded, hash: hashFile, audit: readAudit, excerpt: leaseExcerpt, write: writeExclusive, counters: collectCounters, ...dependencies };
  const guestDirectory = `${VM_ROOT}/cells/${cell.id}`;
  for (const file of ['replay.json', 'raw.jsonl']) await context.runner('incus',
    ['file', 'pull', `${context.name}${guestDirectory}/${file}`, resolve(directory, file)], { timeoutMs: 60000 });
  const rawPath = resolve(directory, 'raw.jsonl');
  const raw = await e.hash(rawPath, context.config.bounds.audit_segment_bytes);
  const replay = JSON.parse((await e.read(resolve(directory, 'replay.json'), 67108864)).toString());
  const counters = await e.counters(context, cell, directory, replay);
  const events = await e.audit(rawPath, { byteCap: context.config.bounds.audit_segment_bytes });
  let excerpt = { lease_excerpt_sha256: null, lease_excerpt_lines: null }, leaseFault = false;
  try { excerpt = await e.excerpt(rawPath, resolve(directory, 'leases.jsonl.gz'), context.config.bounds.audit_segment_bytes,
    context.config.bounds.lease_writes_count); }
  catch (error) { if (error.code !== 'lease_excerpt_cap') throw error; leaseFault = true; }
  await e.write(resolve(directory, 'raw-segment.json'), canonicalJson({ ...raw, ...excerpt }));
  return { replay, events, raw, leaseFault, counters, excerpt };
}

async function failedReplayCount(context, diagnostic) {
  const path = resolve(diagnostic.directory, 'failure-replay.json');
  try {
    await context.runner('incus', ['file', 'pull', `${context.name}${VM_ROOT}/cells/${diagnostic.cellId}/replay.json`, path], { timeoutMs: 10000 });
    const replay = JSON.parse((await readBounded(path, 67108864)).toString());
    diagnostic.etcdCount = validSlowCount(replay.etcd_slow_apply_count);
    diagnostic.replay = replay;
  } catch { diagnostic.etcdCount ??= null; }
}

function validSlowCount(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }

// raiseGuestFailure enforces the bounded NO_RESULT VM execution boundary.
export async function raiseGuestFailure(context, cell, directory, original) {
  const path = resolve(directory, 'guest-failure.json');
  try {
    await context.runner('incus', ['file', 'pull', `${context.name}${VM_ROOT}/failure-${cell.id}.json`, path], { timeoutMs: 10000 });
  } catch (cause) { throw new HarnessError('guest_failure_unavailable', 'guest failure record unavailable', { cause }); }
  let record;
  try { record = JSON.parse((await readBounded(path, 8192)).toString()); }
  catch (cause) { throw new HarnessError('guest_failure_invalid', 'invalid guest failure JSON', { cause }); }
  validateGuestFailure(record);
  const error = new HarnessError(record.code, 'VM cell failed', { cause: original });
  error.guest_cause_code = record.cause_code; error.detail = record.detail;
  error.stderr_tail = original.stderr_tail;
  throw error;
}

function nullableGuestFailureField(value, valid) { return value === null || valid(value); }
function guestFailureCode(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value); }
function guestFailureDetail(value) { return typeof value === 'string' && value.length <= 1024; }
function validateGuestFailure(record) {
  if (!exactKeys(record, ['schema', 'code', 'cause_code', 'detail']) || record.schema !== 2
    || !guestFailureCode(record.code) || !nullableGuestFailureField(record.cause_code, guestFailureCode)
    || !nullableGuestFailureField(record.detail, guestFailureDetail)) {
    throw new HarnessError('guest_failure_invalid', 'invalid guest failure record');
  }
}

async function executeCell(context, block, unit) {
  const cell = unit.cell;
  context = { ...context, arm: unit.arm };
  const directory = resolve(context.directory, 'cells', `${block.seed}-${unit.id}`);
  await deadline(() => mkdir(directory), 30000, 'cell directory');
  const generated = generateTrace(context.config, cell, block.seed, block.phase);
  const path = resolve(directory, 'trace.json'); await writeExclusive(path, generated.json);
  const remote = `${VM_ROOT}/traces/${unit.id}.json`;
  await context.runner('incus', ['file', 'push', '-p', path, `${context.name}${remote}`], { timeoutMs: 30000 });
  await context.runner('incus', ['exec', context.name, '--', 'sha256sum', '--check', '-'],
    { timeoutMs: 30000, input: `${generated.sha256}  ${remote}\n` });
  const diagnostic = context.diagnostic ?? {};
  Object.assign(diagnostic, { directory, cellId: unit.id, start: await context.sample(), started: true });
  try {
    try {
      await context.runner('incus', ['exec', context.name, '--', 'systemd-run', '--scope', '--quiet', '--collect', '--unit',
        `c001-run-${context.runId}-${block.seed}-${unit.id}`, '-p', 'Delegate=yes', '--', VM_NODE, GUEST, 'cell', remote, context.arm, unit.id],
        { timeoutMs: context.config.bounds.cell_wall_s * 1000 });
    } finally { diagnostic.end = await context.sample(); }
  } catch (error) {
    if (error.code !== 'subprocess_exit') throw error;
    await raiseGuestFailure(context, unit, directory, error);
  }
  return finishCell(context, block, unit, directory, generated, diagnostic);
}

async function finishCell(context, block, unit, directory, generated, diagnostic) {
  const { cell, arm } = unit;
  const { replay, events, raw, leaseFault, counters, excerpt } = await collectCell(context, { ...cell, id: unit.id }, directory);
  diagnostic.etcdCount = validSlowCount(replay.etcd_slow_apply_count);
  diagnostic.replay = replay;
  const result = computeMetrics(events, { trace: generated.trace, placements: replay.placements, expectedCreates: replay.created_names,
    start_ns: timestampNs(replay.start_timestamp), end_ns: timestampNs(replay.end_timestamp), arm,
    rehashLogs: counters.filter(({ record }) => record.command === 'c001-replica') });
  Object.assign(result.metrics, armCpuCost(replay.before, replay.after, result.metrics.successful_placements));
  const reason = cellFaultReason(result.metrics, replay, leaseFault);
  await writeExclusive(resolve(directory, 'pods.jsonl.gz'), gzipSync(result.records.map((r) => canonicalJson(r)).join('\n') + '\n'));
  const payload = { ...recordAccounting(replay, result.metrics.status), ...excerpt, ...aggregateCounters(counters), metrics: result.metrics, replay: { send_lag_p99_ms: replay.send_lag_p99_ms,
    replay_lag: replay.replay_lag }, host_context: hostContext(diagnostic.start, diagnostic.end, diagnostic.etcdCount, replay),
    raw_segment_sha256: raw.sha256, audit_offset_bytes: replay.audit_offset,
    raw_segment_bytes: raw.bytes, trace_sha256: generated.sha256 };
  if (result.metrics.status === 'harness_fault') return { payload, status: 'harness_fault', reason };
  await removeCellRaw(context, unit, directory);
  return saveCell(context, block, unit, payload, 'completed', null);
}

// saveCell enforces the bounded NO_RESULT VM execution boundary.
export async function saveCell(context, block, unit, payload, status, reason) {
  validatePlanUnit(unit, context.config);
  const { cell, arm } = unit;
  if (context.signal?.aborted) throw new HarnessError('cancelled', 'late cell write refused');
  const record = { schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT', run_id: context.runId,
    cell_id: unit.id, phase: 'development', seed: block.seed, cell, status, reason,
    config_sha256: context.configHash, receipt_sha256: context.receiptHash,
    trace_sha256: null, raw_segment_sha256: null, raw_segment_bytes: null, audit_offset_bytes: null,
    lease_excerpt_sha256: null, lease_excerpt_lines: null, message_counts: null, message_bytes: null, rehash_passes: null,
    partition_target: cell.partition ? context.config.grid[partitionTargetKey(arm)] : null,
    ...nullAccounting(), metrics: null, replay: null, host_context: hostContext(context.blockStart, null), ...payload, arm };
  const path = resolve(context.directory, `${block.seed}-${unit.id}.metrics.json`);
  assertCandidate001Cell(record, context.config);
  await writeExclusive(path, canonicalJson(record));
  context.outputs.push(record);
  return record;
}

const DEFAULT_PROFILE_OPERATIONS = Object.freeze({ runner: runBounded, pins: stagePins,
  sources: stageSources, binaries: verifyArmBinaries, blockRunner: runBlock, clock: realClock, sample: sampleHost, load: loadConfig });

// runProfile enforces the bounded NO_RESULT VM execution boundary.
export async function runProfile({ profile, out, etcdStorage, selection }, operations) {
  const { runner, pins, sources, binaries, blockRunner, clock, sample, load } = { ...DEFAULT_PROFILE_OPERATIONS, ...operations };
  const config = withEtcdStorage(await load(), etcdStorage);
  const blocks = selection === undefined ? planBlocks(config, profile) : selectBlocks(config, profile, selection);
  if (profile === 'development' && selection === undefined) throw new HarnessError('plan', 'development selection required');
  await deadline(() => mkdir(dirname(out), { recursive: true }), 30000, 'output parent');
  const lock = await acquireLock(out, 'candidate-001');
  try {
    await deadline(() => mkdir(out), 30000, 'new output directory');
    const runId = randomBytes(8).toString('hex'), outputs = [];
    const receipt = { schema: 1, artifact: 'candidate-001', profile, result_authority: 'NO_RESULT',
      execution: createExperimentExecutionReceipt({ artifact: 'candidate-001', command: 'vm-run', profile }),
      run_id: runId, config_sha256: sha256(canonicalJson(config)), etcd_storage: config.cluster.etcd_storage, source_manifest_sha256: null,
      bounds: config.bounds, energy: config.energy, vm_pin: config.vm.image_fingerprint,
      selection: receiptSelection(config, profile, selection, blocks) };
    await sources(out);
    receipt.source_manifest_sha256 = (await hashFile(resolve(out, 'source-manifest.json'), 1048576)).sha256;
    const context = { runner, clock, config, sample, directory: out, runId, outputs,
      configHash: receipt.config_sha256, receiptHash: sha256(canonicalJson(receipt)),
      end: clock.now() + config.bounds.total_wall_s * 1000 };
    await writeExclusive(resolve(out, 'execution-receipt.json'), canonicalJson(receipt));
    await deadline(() => mkdir(resolve(out, 'cells')), 30000, 'cells directory');
    let pinned, armBinaries;
    try {
      if (process.platform !== 'linux' || process.arch !== 'x64') throw new HarnessError('host_platform', 'Linux amd64 Incus host required');
      armBinaries = await binaries(config);
      pinned = await pins(config, resolve(out, 'pins'));
    }
    catch (error) {
      const payload = { host_context: hostContext(await sample(), null) };
      for (const block of blocks) await preflightRefusal(block, context, payload, errorReason(error));
      return { receipt, outputs };
    }
    const sourceEntries = await sourceEntriesFromManifest(out);
    for (const block of blocks) await blockRunner(block, { ...context, name: vmName(randomBytes(8)), pins: pinned, sources: sourceEntries, armBinaries });
    return { receipt, outputs };
  } finally { await lock.release(); }
}

async function sourceEntriesFromManifest(out) {
  const manifest = JSON.parse((await readBounded(resolve(out, 'source-manifest.json'), 1048576)).toString());
  return manifest.map((entry) => ({ relative: entry.path, sha256: entry.sha256,
    path: resolve(dirname(fileURLToPath(import.meta.url)), '../../..', entry.path) }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && ['analyze', 'validate'].includes(argv[0])) {
    console.error(`${argv[0]}: not implemented in the harness slice`);
    process.exitCode = 1;
  } else {
    Promise.resolve().then(() => runProfile(parseArgs(argv))).then(({ outputs }) => {
      if (outputs.some((r) => r.status !== 'completed')) process.exitCode = 1;
    }).catch((error) => { console.error(`${errorReason(error)}: ${error.message}`); process.exitCode = 1; });
  }
}

function count(value) { return Number.isSafeInteger(value) && value >= 0; }
// R37 role JSON allow-lists; source: arms/internal/driver/*Counters, extended by R38.
const ROLE_KEYS = Object.freeze({
  replica: Object.freeze([
    'core', 'protocol_faults', 'peer_rebinds', 'rehash_log', 'rehash_log_dropped', 'placed_a2',
    'commit_calls', 'reports_sent', 'reports_deferred', 'reports_undeliverable', 'pods_unclassed', 'view_refused',
    'bind', 'placed_created', 'placed_reconciled', 'stopped_409', 'dropped', 'elsewhere',
    'pending_retries', 'pending_deadline', 'pending_binder_error', 'deleted', 'bound_by_other', 'ownership_lost',
    'ownership_gained', 'parked_entries', 'probes', 'enqueues_sent', 'enqueues_undeliverable', 'enqueues_refused',
    'admit_results_stale', 'offers_received', 'offers_orphaned', 'accepts_sent', 'accept_results_stale', 'cancels_sent',
    'releases_sent', 'messages_undeliverable', 'requeues', 'bind_calls', 'reconcile_calls', 'reconcile_errors',
    'calls_waited', 'call_queue_max', 'call_wait_total', 'calls_dropped_at_deadline', 'call_results_stale', 'pods_tracked',
    'pods_tracked_max', 'pods_refused', 'pods_invalid', 'events_held', 'internal_errors', 'node_changes_ignored',
    'rehash_passes'
  ]),
  agent: Object.freeze([
    'core', 'protocol_faults', 'peer_rebinds', 'offers_sent', 'offers_undeliverable', 'accepts_stale',
    'pod_bound_foreign', 'node_changes_ignored', 'owner_releases', 'context_accepted', 'context_refused', 'reports_sent',
    'reports_deferred'
  ]),
  aggregator: Object.freeze([
    'core', 'protocol_faults', 'peer_rebinds', 'observed', 'ignored', 'codes_sent',
    'codes_denied', 'codes_undeliverable'
  ]),
});
const BIND_KEYS = Object.freeze(['Accepted', 'APIRejected', 'AmbiguousElsewhere', 'AmbiguousUnbound', 'AmbiguousParked']);
function countersTime(value) {
  try { return timestampNs(value); } catch (cause) {
    if (cause.code === 'audit_timestamp') return null;
    throw cause;
  }
}
function numbers(value, keys) {
  return exactKeys(value, keys) && Object.values(value).every(count);
}
function counterMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length <= 128 && Object.values(value).every(count);
}
function coreCounters(core, role) {
  if (role === 'replica') return numbers(core, BIND_KEYS);
  if (role === 'agent') return exactKeys(core, ['AgentRejects', 'OfferCancels', 'OfferExpiries', 'Offers', 'Accepts'])
    && counterMap(core.AgentRejects) && ['OfferCancels', 'OfferExpiries', 'Offers', 'Accepts'].every((key) => count(core[key]));
  return exactKeys(core, ['ReplicaToAggregator', 'AgentToAggregator', 'AggregatorToAgent'])
    && Object.values(core).every((value) => numbers(value, ['Count', 'Bytes']));
}
function apiCounters(record, role) {
  if (role === 'aggregator') return record.api === null && exactKeys(record.informers, []);
  return exactKeys(record.api, ['Get', 'List', 'Watch', 'Create', 'Update', 'Other'])
    && Object.values(record.api).every((value) => numbers(value, ['Requests', 'RequestBytes', 'ResponseBytes']))
    && exactKeys(record.informers, ['nodes', 'leases', 'pods'])
    && Object.values(record.informers).every((value) => numbers(value, ['IgnoredNodes', 'RefusedNodes', 'UnsupportedPods', 'SkippedLeases']));
}
function wireCounters(wire) {
  const channels = ['ReplicaAgent', 'AgentReplica', 'ReplicaAggregator', 'AgentAggregator', 'AggregatorAgent'];
  if (wire === null || typeof wire !== 'object' || Array.isArray(wire) || Object.keys(wire).length > 7) return false;
  return Object.entries(wire).every(([key, value]) => /^(?:replica_agent|agent_replica|replica_aggregator|agent_aggregator|aggregator_agent)(?:\/[0-3])?$/u.test(key)
    && exactKeys(value, [...channels, 'RefusedConnections']) && count(value.RefusedConnections)
    && channels.every((channel) => numbers(value[channel], ['Sent', 'Received', 'SentBytes', 'ReceivedBytes', 'Refused'])));
}
function liveSet(live, replicas) {
  return Array.isArray(live) && live.length <= replicas
    && live.every((value, j) => count(value) && value < replicas && (j === 0 || value > live[j - 1]));
}
function validRehash(role, config, replicas) {
  const log = role.rehash_log;
  if (!Array.isArray(log) || log.length > config.arm.rehash_log_max || !count(role.rehash_log_dropped)) return false;
  return log.every((entry, i) => exactKeys(entry, ['at', 'live']) && countersTime(entry.at) !== null
    && (i === 0 || countersTime(entry.at) >= countersTime(log[i - 1].at)) && liveSet(entry.live, replicas));
}
function requireCounters(valid) {
  if (!valid) throw new HarnessError('counters_missing', 'invalid arm counters schema');
}
function countersIdentity(record, unit, arm) {
  requireCounters(exactKeys(record, ['schema', 'command', 'arm', 'index', 'stop', 'start', 'role', 'api', 'informers', 'wire', 'executor']));
  requireCounters(record.schema === 'c001.arm-counters.v1' && record.command === `c001-${unit.role}` && record.arm === arm
    && record.index === (unit.role === 'replica' ? unit.index - 1 : unit.index));
  requireCounters(exactKeys(record.stop, ['reason', 'at']) && typeof record.stop.reason === 'string' && record.stop.reason.length <= 4096
    && countersTime(record.stop.at) !== null);
}
function countersPayload(record, unit, config, replicas) {
  requireCounters(numbers(record.executor, ['events', 'queue_max', 'producer_waits', 'jobs', 'not_leading_drops', 'rpc_stale', 'admit_transport', 'release_undeliverable']));
  requireCounters(exactKeys(record.role, ROLE_KEYS[unit.role]));
  const scalarKeys = ROLE_KEYS[unit.role].filter((key) => !['core', 'protocol_faults', 'rehash_log', 'bind'].includes(key));
  requireCounters(scalarKeys.every((key) => count(record.role[key])) && counterMap(record.role.protocol_faults));
  requireCounters(coreCounters(record.role.core, unit.role) && apiCounters(record, unit.role) && wireCounters(record.wire));
  if (unit.role === 'replica') requireCounters(numbers(record.role.bind, BIND_KEYS) && validRehash(record.role, config, replicas));
}

function countersReady(record, unit, cellStart) {
  requireCounters(exactKeys(record.start, ['informers_synced_at', 'peers_closed_at_start']) && count(record.start.peers_closed_at_start));
  if (unit.role === 'aggregator') requireCounters(record.api === null && record.start.informers_synced_at === null);
  else requireCounters(exactKeys(record.informers, ['nodes', 'leases', 'pods']) && record.api !== null
    && countersTime(record.start.informers_synced_at) !== null);
  requireCounters(countersTime(cellStart) !== null);
  const lateSync = unit.role !== 'aggregator' && countersTime(record.start.informers_synced_at) > countersTime(cellStart);
  if (record.start.peers_closed_at_start > 0 || lateSync) throw new HarnessError('arm_start_late', 'arm not ready at cell start');
}

// validateArmCounters checks R37(i)/R38 identities, bounded counters and start readiness.
export function validateArmCounters(record, unit, arm, config, cellStart, replicas) {
  requireCounters(exactKeys(unit, ['role', 'index']) && Object.hasOwn(ROLE_KEYS, unit.role));
  countersIdentity(record, unit, arm); countersPayload(record, unit, config, replicas); countersReady(record, unit, cellStart);
  return record;
}

// collectCounters pulls every expected arm file and verifies the guest bytes after pull.
export async function collectCounters(context, cell, directory, replay, dependencies = {}) {
  const arm = requireArm(context.arm);
  if (arm === 'A0') return [];
  const read = dependencies.read ?? readBounded, records = [];
  for (const unit of armUnits(arm, cell.replicas)) {
    const file = `counters-${unit.role}-${unit.index}.json`, remote = `${VM_ROOT}/cells/${cell.id}/${file}`;
    try {
      await context.runner('incus', ['file', 'pull', `${context.name}${remote}`, resolve(directory, file)], { timeoutMs: 30000 });
      const bytes = await read(resolve(directory, file), context.config.arm.counters_max_bytes);
      await context.runner('incus', ['exec', context.name, '--', 'sha256sum', '--check', '-'],
        { timeoutMs: 30000, input: `${sha256(bytes)}  ${remote}\n` });
      const record = validateArmCounters(JSON.parse(bytes.toString()), unit, arm, context.config, replay.cell_start, cell.replicas);
      records.push({ file, sha256: sha256(bytes), record });
    } catch (cause) {
      if (cause.code === 'arm_start_late') throw cause;
      throw new HarnessError('counters_missing', 'missing or invalid arm counters', { cause });
    }
  }
  return records;
}

// aggregateCounters sums each wire channel once per process and replica rehash passes.
export function aggregateCounters(counters) {
  if (!Array.isArray(counters) || counters.length > 9) throw new HarnessError('counters_missing', 'counter aggregate cap');
  const channels = ['ReplicaAgent', 'AgentReplica', 'ReplicaAggregator', 'AgentAggregator', 'AggregatorAgent'];
  const message_counts = Object.fromEntries(channels.map((channel) => [channel, { sent: 0, received: 0, refused: 0 }]));
  const message_bytes = Object.fromEntries(channels.map((channel) => [channel, { sent: 0, received: 0 }]));
  let rehash_passes = 0;
  for (const { record } of counters) {
    if (record.command === 'c001-replica') rehash_passes += record.role.rehash_passes;
    for (const snapshot of Object.values(record.wire)) {
      for (const channel of channels) {
        const value = snapshot[channel], counts = message_counts[channel], bytes = message_bytes[channel];
        counts.sent += value.Sent; counts.received += value.Received; counts.refused += value.Refused;
        bytes.sent += value.SentBytes; bytes.received += value.ReceivedBytes;
      }
    }
  }
  const values = [rehash_passes, ...Object.values(message_counts).flatMap(Object.values), ...Object.values(message_bytes).flatMap(Object.values)];
  if (!values.every((v) => Number.isSafeInteger(v) && v >= 0)) throw new HarnessError('counters_missing', 'counter aggregate overflow');
  return { message_counts, message_bytes, rehash_passes };
}

function validatePlanUnits(block, config) {
  if (block.phase !== 'development') throw planUnitFault('development phase required; confirmation execution unavailable');
  const cap = CELL_CAP * (config.arms.length + config.development_arms.length);
  if (!Array.isArray(block.run_units) || block.run_units.length > cap) throw planUnitFault('bounded run_units required');
  for (const unit of block.run_units) validatePlanUnit(unit, config);
}

function validatePlanUnit(unit, config) {
  if (!unit || !unit.cell || !isArm(config, unit.arm)) {
    throw planUnitFault('explicit arm and cell required');
  }
}

async function saveBlockRefusal(block, context, operations, start, refusal) {
  reportFailure(block.id ?? `n${block.n}-${block.heterogeneity}-seed${block.seed}`, new HarnessError('host_contention', refusal));
  const save = operations.save ?? saveCell;
  await saveNotRun(block, context, save, { host_context: hostContext(start, null) }, 'host_contention');
}

function cellFaultReason(metrics, replay, leaseFault) {
  const faults = [];
  if (replay.cpu_tick_s !== metrics.scheduler_cpu_s) faults.push('cpu_accounting');
  if (leaseFault) faults.push('lease_excerpt_cap');
  metrics.faults.push(...faults);
  if (faults.length > 0) metrics.status = 'harness_fault';
  return faults[0] ?? 'audit_consistency_or_admission_fault';
}

function recordAccounting(replay, status) {
  if (status !== 'completed') return nullAccounting();
  const { cpu_cgroup_s, cpu_tick_s, memory_peak_bytes, pids_events_max, cpu_method } = replay;
  return { cpu_cgroup_s, cpu_tick_s, memory_peak_bytes, pids_events_max, cpu_method };
}

function planUnitFault(message) {
  const error = new HarnessError('plan_unit', message);
  error.status = 'harness_fault';
  return error;
}

function nullAccounting() {
  return { cpu_cgroup_s: null, cpu_tick_s: null, memory_peak_bytes: null, pids_events_max: null, cpu_method: null };
}


function receiptSelection(config, profile, selection, blocks) {
  const shard_blocks = WILLIAMS_CYCLE * config.run_order.shard_cycles;
  const full = planBlocks(config, profile);
  return { kind: selection?.kind ?? 'all', index: selection?.index ?? null, n: selection?.n ?? null,
    ordinals: blocks.map((block, index) => block.ordinal ?? index), shard_blocks,
    shard_count: full.length / shard_blocks, plan_sha256: planSha256(config, profile) };
}


function unitStatus(outcome, outputs) {
  return outcome?.status ?? outputs.at(-1)?.status ?? 'completed';
}


async function preflightRefusal(block, context, payload, reason) {
  const started = { now: context.clock.now(), unix: Date.parse(context.clock.wall()) };
  context = { ...context, unitTimes: [] };
  await saveNotRun(block, context, saveCell, payload, reason);
  await writeBlockTime(block, context, started);
}
