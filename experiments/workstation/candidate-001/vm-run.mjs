import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { acquireLock } from '../lib/output-lock.mjs';
import { createExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { loadConfig, withEtcdStorage } from './config.mjs';
import { assertCandidate001Cell } from './contract.mjs';
import { realClock } from './replay.mjs';
import { readAudit, computeMetrics, timestampNs } from './audit-metrics.mjs';
import { cpuCost } from './cpu.mjs';
import { generateTrace, nodeSet } from './trace.mjs';
import { planBlocks } from './plan.mjs';
import { launchArgs, VM_ROOT, VM_NODE, GUEST } from './vm-config.mjs';
import { prepareVm, stagePins, stageSources } from './vm-stage.mjs';
import { runBounded } from './process.mjs';
import { hashFile } from './files.mjs';
import { sampleHost, hostContext, blockStartRefusal } from './host-context.mjs';
import { leaseExcerpt, failureEvidence, removeCellRaw } from './evidence.mjs';
import { deadline, readBounded, writeExclusive, sha256, HarnessError } from './io.mjs';

export function parseArgs(argv) {
  if (![4, 6].includes(argv.length) || argv[0] !== '--profile' || argv[2] !== '--out'
    || (argv.length === 6 && (argv[4] !== '--etcd-storage' || !['disk', 'tmpfs'].includes(argv[5])))
    || !['calibration', 'smoke'].includes(argv[1]) || !argv[3]) {
    throw new HarnessError('cli', '--profile calibration|smoke --out <new-directory> [--etcd-storage disk|tmpfs]; confirmation unavailable without freeze and seed release');
  }
  return { profile: argv[1], out: resolve(argv[3]), ...(argv.length === 6 ? { etcdStorage: argv[5] } : {}) };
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

export async function deleteVm(runner, name) {
  if (!/^tw-c001-[a-f0-9]{16}$/u.test(name)) throw new HarnessError('vm_name', 'delete refused');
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

function cellFailureStatus(error) {
  const bounds = new Set(['timeout', 'subprocess_timeout', 'subprocess_output_cap', 'wall_budget',
    'audit_cap', 'input_cap', 'file_cap', 'replay_steps', 'trace_cap', 'watch_cap', 'response_cap', 'ENOMEM', 'ENOSPC']);
  return bounds.has(error.code) || bounds.has(error.guest_cause_code) ? 'not_run' : 'failed';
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
  await save(context, block, planned, payload, cellFailureStatus(error), errorReason(error));
}

async function runCells(block, context, cell, save) {
  const { config, clock } = context;
  let healthy = true;
  for (const planned of block.cells) {
    const remaining = context.end - clock.now();
    if (!healthy || remaining < config.bounds.cell_wall_s * 1000) {
      await save(context, block, planned, { host_context: hostContext(context.blockStart, null) },
        'not_run', healthy ? 'total_wall_budget' : 'block_failed'); continue;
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
    } catch (error) {
      healthy = false;
      await saveCellFailure(error, context, block, planned, diagnostic, save);
    }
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
    await prepare(setupContext, { ...block, nodes: nodeSet(config, block, block.seed) }); ready = true;
    await runCells(block, context, cell, save);
  } catch (error) {
    if (ready) throw error;
    reportFailure(block.id ?? `n${block.n}-${block.heterogeneity}-seed${block.seed}`, error);
    for (const planned of block.cells) await save(context, block, planned,
      { host_context: hostContext(context.blockStart, null) }, 'not_run', errorReason(error));
    return { ready, reason: errorReason(error) };
  }
  return { ready, reason: null };
}

// Admitted blocks always attempt teardown; refusal never touches a VM.
export async function runBlock(block, context, operations = {}) {
  const sample = operations.sample ?? context.sample ?? sampleHost;
  const start = await sample();
  context = { ...context, sample, blockStart: start };
  const refusal = blockStartRefusal(start, context.config.bounds);
  if (refusal !== null) {
    reportFailure(block.id ?? `n${block.n}-${block.heterogeneity}-seed${block.seed}`, new HarnessError('host_contention', refusal));
    const save = operations.save ?? saveCell;
    for (const planned of block.cells) await save(context, block, planned,
      { host_context: hostContext(start, null) }, 'not_run', 'host_contention');
    return { ready: false, reason: 'host_contention' };
  }
  const attempt = await attemptBlock(block, context, operations).then((value) => ({ value }), (error) => ({ error }));
  try { await deleteVm(context.runner, context.name); }
  catch (error) { throw new HarnessError('teardown_failed', `VM ${context.name} requires cleanup`, { cause: error }); }
  if ('error' in attempt) throw attempt.error;
  return attempt.value;
}

export async function collectCell(context, cell, directory) {
  const guestDirectory = `${VM_ROOT}/cells/${cell.id}`;
  for (const file of ['replay.json', 'raw.jsonl']) await context.runner('incus',
    ['file', 'pull', `${context.name}${guestDirectory}/${file}`, resolve(directory, file)], { timeoutMs: 60000 });
  const rawPath = resolve(directory, 'raw.jsonl');
  const raw = await hashFile(rawPath, context.config.bounds.audit_segment_bytes);
  const replay = JSON.parse((await readBounded(resolve(directory, 'replay.json'), 67108864)).toString());
  const events = await readAudit(rawPath, { byteCap: context.config.bounds.audit_segment_bytes });
  let excerpt = { lease_excerpt_sha256: null, lease_excerpt_lines: null }, leaseFault = false;
  try { excerpt = await leaseExcerpt(rawPath, resolve(directory, 'leases.jsonl.gz'), context.config.bounds.audit_segment_bytes); }
  catch (error) { if (error.code !== 'lease_excerpt_cap') throw error; leaseFault = true; }
  await writeExclusive(resolve(directory, 'raw-segment.json'), canonicalJson({ ...raw, ...excerpt }));
  return { replay, events, raw, leaseFault };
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

export async function raiseGuestFailure(context, cell, directory, original) {
  const path = resolve(directory, 'guest-failure.json');
  try {
    await context.runner('incus', ['file', 'pull', `${context.name}${VM_ROOT}/failure-${cell.id}.json`, path], { timeoutMs: 10000 });
  } catch (cause) { throw new HarnessError('guest_failure_unavailable', 'guest failure record unavailable', { cause }); }
  let record;
  try { record = JSON.parse((await readBounded(path, 8192)).toString()); }
  catch (cause) { throw new HarnessError('guest_failure_invalid', 'invalid guest failure JSON', { cause }); }
  if (!exactKeys(record, ['schema', 'code', 'cause_code', 'detail']) || record.schema !== 2
    || typeof record.code !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(record.code)
    || !(record.cause_code === null || (typeof record.cause_code === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(record.cause_code)))
    || !(record.detail === null || (typeof record.detail === 'string' && record.detail.length <= 1024))) throw new HarnessError('guest_failure_invalid', 'invalid guest failure record');
  const error = new HarnessError(record.code, 'VM cell failed', { cause: original });
  error.guest_cause_code = record.cause_code; error.detail = record.detail;
  error.stderr_tail = original.stderr_tail;
  throw error;
}

async function executeCell(context, block, cell) {
  const directory = resolve(context.directory, 'cells', `${block.seed}-${cell.id}`);
  await deadline(() => mkdir(directory), 30000, 'cell directory');
  const generated = generateTrace(context.config, cell, block.seed);
  const path = resolve(directory, 'trace.json'); await writeExclusive(path, generated.json);
  const remote = `${VM_ROOT}/traces/${cell.id}.json`;
  await context.runner('incus', ['file', 'push', '-p', path, `${context.name}${remote}`], { timeoutMs: 30000 });
  await context.runner('incus', ['exec', context.name, '--', 'sha256sum', '--check', '-'],
    { timeoutMs: 30000, input: `${generated.sha256}  ${remote}\n` });
  const diagnostic = context.diagnostic ?? {};
  Object.assign(diagnostic, { directory, cellId: cell.id, start: await context.sample(), started: true });
  try {
    try {
      await context.runner('incus', ['exec', context.name, '--', VM_NODE, GUEST, 'cell', remote],
        { timeoutMs: context.config.bounds.cell_wall_s * 1000 });
    } finally { diagnostic.end = await context.sample(); }
  } catch (error) {
    if (error.code !== 'subprocess_exit') throw error;
    await raiseGuestFailure(context, cell, directory, error);
  }
  return finishCell(context, block, cell, directory, generated, diagnostic);
}

async function finishCell(context, block, cell, directory, generated, diagnostic) {
  const { replay, events, raw, leaseFault } = await collectCell(context, cell, directory);
  diagnostic.etcdCount = validSlowCount(replay.etcd_slow_apply_count);
  diagnostic.replay = replay;
  const result = computeMetrics(events, { trace: generated.trace, placements: replay.placements, expectedCreates: replay.created_names,
    start_ns: timestampNs(replay.start_timestamp), end_ns: timestampNs(replay.end_timestamp) });
  Object.assign(result.metrics, cpuCost(replay.before, replay.after, result.metrics.successful_placements));
  if (leaseFault) { result.metrics.status = 'harness_fault'; result.metrics.faults.push('lease_excerpt_cap'); }
  await writeExclusive(resolve(directory, 'pods.jsonl.gz'), gzipSync(result.records.map((r) => canonicalJson(r)).join('\n') + '\n'));
  const payload = { metrics: result.metrics, replay: { send_lag_p99_ms: replay.send_lag_p99_ms,
    replay_lag: replay.replay_lag }, host_context: hostContext(diagnostic.start, diagnostic.end, diagnostic.etcdCount, replay),
    raw_segment_sha256: raw.sha256, audit_offset_bytes: replay.audit_offset,
    raw_segment_bytes: raw.bytes, trace_sha256: generated.sha256 };
  const reason = leaseFault ? 'lease_excerpt_cap' : 'audit_consistency_or_admission_fault';
  if (result.metrics.status === 'harness_fault') return { payload, status: 'harness_fault', reason };
  await removeCellRaw(context, cell, directory);
  return saveCell(context, block, cell, payload, 'completed', null);
}

export async function saveCell(context, block, cell, payload, status, reason) {
  if (context.signal?.aborted) throw new HarnessError('cancelled', 'late cell write refused');
  const record = { schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT', run_id: context.runId,
    cell_id: cell.id, arm: 'A0', phase: 'development', seed: block.seed, cell, status, reason,
    config_sha256: context.configHash, receipt_sha256: context.receiptHash,
    trace_sha256: null, raw_segment_sha256: null, raw_segment_bytes: null, audit_offset_bytes: null,
    metrics: null, replay: null, host_context: hostContext(context.blockStart, null), ...payload };
  const path = resolve(context.directory, `${block.seed}-${cell.id}.metrics.json`);
  assertCandidate001Cell(record);
  await writeExclusive(path, canonicalJson(record));
  context.outputs.push(record);
  return record;
}

const DEFAULT_PROFILE_OPERATIONS = Object.freeze({ runner: runBounded, pins: stagePins,
  sources: stageSources, blockRunner: runBlock, clock: realClock, sample: sampleHost });

export async function runProfile({ profile, out, etcdStorage }, operations) {
  const { runner, pins, sources, blockRunner, clock, sample } = { ...DEFAULT_PROFILE_OPERATIONS, ...operations };
  const config = withEtcdStorage(await loadConfig(), etcdStorage), blocks = planBlocks(config, profile);
  await deadline(() => mkdir(dirname(out), { recursive: true }), 30000, 'output parent');
  const lock = await acquireLock(out, 'candidate-001');
  try {
    await deadline(() => mkdir(out), 30000, 'new output directory');
    const runId = randomBytes(8).toString('hex'), outputs = [];
    const receipt = { schema: 1, artifact: 'candidate-001', profile, result_authority: 'NO_RESULT',
      execution: createExperimentExecutionReceipt({ artifact: 'candidate-001', command: 'vm-run', profile }),
      run_id: runId, config_sha256: sha256(canonicalJson(config)), etcd_storage: config.cluster.etcd_storage, source_manifest_sha256: null,
      bounds: config.bounds, energy: config.energy, vm_pin: config.vm.image_fingerprint };
    await sources(out);
    receipt.source_manifest_sha256 = (await hashFile(resolve(out, 'source-manifest.json'), 1048576)).sha256;
    const context = { runner, clock, config, sample, directory: out, runId, outputs,
      configHash: receipt.config_sha256, receiptHash: sha256(canonicalJson(receipt)),
      end: clock.now() + config.bounds.total_wall_s * 1000 };
    await writeExclusive(resolve(out, 'execution-receipt.json'), canonicalJson(receipt));
    await deadline(() => mkdir(resolve(out, 'cells')), 30000, 'cells directory');
    let pinned;
    try {
      if (process.platform !== 'linux' || process.arch !== 'x64') throw new HarnessError('host_platform', 'Linux amd64 Incus host required');
      pinned = await pins(config, resolve(out, 'pins'));
    }
    catch (error) {
      const payload = { host_context: hostContext(await sample(), null) };
      for (const block of blocks) for (const cell of block.cells) await saveCell(context, block, cell, payload, 'not_run', errorReason(error));
      return { receipt, outputs };
    }
    const sourceEntries = await sourceEntriesFromManifest(out);
    for (const block of blocks) await blockRunner(block, { ...context, name: `tw-c001-${randomBytes(8).toString('hex')}`, pins: pinned, sources: sourceEntries });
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
