// R48 bounded shard merges and timing summaries; R54 seeded keys; R55 allow-list and confirmation refusal; NO_RESULT diagnostics.
import { opendir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { loadConfig, withEtcdStorage } from './config.mjs';
import { planBlocks, selectBlocks, planSha256, WILLIAMS_CYCLE } from './plan.mjs';
import { VM_DOCUMENT_FILES, VM_NAME_PATTERN } from './vm-config.mjs';
import { HarnessError, readBounded, writeExclusive, sha256, deadline } from './io.mjs';

function requireTiming(valid, reason) {
  if (!valid) throw new HarnessError('timing', reason);
}

async function readJson(path) {
  return JSON.parse((await readBounded(path, 1048576)).toString('utf8'));
}

function timingReceipt(receipt, config) {
  requireTiming(receipt.profile === 'development', 'profile');
  requireTiming(receipt.selection?.kind === 'timing', 'selection kind');
  const effective = withEtcdStorage(config, receipt.etcd_storage);
  requireTiming(receipt.config_sha256 === sha256(canonicalJson(effective)), 'config_sha256');
  requireTiming(receipt.selection.plan_sha256 === planSha256(effective, receipt.profile), 'plan_sha256');
  requireTiming(receipt.vm_pin === effective.vm.image_fingerprint, 'vm_pin');
  return selectBlocks(effective, receipt.profile, receipt.selection)[0];
}

function nonnegative(value) { return Number.isFinite(value) && value >= 0; }

function validateTime(record, block) {
  for (const key of ['ordinal', 'n', 'heterogeneity', 'seed']) requireTiming(record[key] === block[key], `block ${key}`);
  requireTiming(nonnegative(record.wall_s), 'block wall_s');
  requireTiming(Array.isArray(record.units) && record.units.length === block.run_units.length, 'block units');
  for (let index = 0; index < record.units.length; index += 1) {
    const unit = record.units[index];
    requireTiming(unit.id === block.run_units[index].id && nonnegative(unit.wall_s), 'unit identity or wall_s');
    requireTiming(['completed', 'failed', 'harness_fault', 'not_run'].includes(unit.status), 'unit status');
  }
}

function timingRow(record, config) {
  const unit_wall_max_s = Math.max(...record.units.map((unit) => unit.wall_s)), units = record.units.length;
  const cycle_bound_s = WILLIAMS_CYCLE * config.run_order.shard_cycles
    * (config.bounds.block_setup_s + units * unit_wall_max_s);
  requireTiming(Number.isFinite(cycle_bound_s), 'cycle bound overflow');
  return { n: record.n, wall_s: record.wall_s, units, unit_wall_max_s, cycle_bound_s,
    fits: cycle_bound_s <= config.bounds.total_wall_s };
}

function sameTimingIdentity(first, receipt) {
  for (const key of ['config_sha256', 'source_manifest_sha256', 'vm_pin', 'etcd_storage']) {
    requireTiming(first[key] === receipt[key], key);
  }
}

async function timingInputs(directories, config) {
  const rows = new Map();
  let first;
  for (const directory of directories) {
    const receipt = await readJson(resolve(directory, 'execution-receipt.json'));
    const block = timingReceipt(receipt, config);
    first ??= receipt;
    sameTimingIdentity(first, receipt);
    requireTiming(!rows.has(block.n), 'duplicate n');
    const record = await readJson(resolve(directory, 'blocks', `${block.ordinal}.json`));
    validateTime(record, block);
    rows.set(block.n, timingRow(record, config));
  }
  requireTiming(rows.size === config.grid.node_counts.length, 'missing n');
  return config.grid.node_counts.map((n) => rows.get(n));
}

// summarizeTiming bounds each cycle by the slowest measured unit at each configured n.
export async function summarizeTiming({ directories, out }, operations = {}) {
  try {
    requireTiming(Array.isArray(directories) && directories.length >= 1 && directories.length <= 8, 'directory count');
    const load = operations.load ?? loadConfig, config = await load();
    const rows = await timingInputs(directories, config);
    await writeExclusive(out, canonicalJson(rows));
    return rows;
  } catch (cause) {
    if (cause instanceof HarnessError && cause.code === 'timing') throw cause;
    throw new HarnessError('timing', 'summary input or exclusive output', { cause });
  }
}

const MERGE_IDENTITY = Object.freeze(['config_sha256', 'source_manifest_sha256', 'vm_pin', 'etcd_storage']);
const MERGE_SELECTION = Object.freeze(['plan_sha256', 'shard_blocks', 'shard_count']);
const STATUSES = Object.freeze(['completed', 'failed', 'harness_fault', 'not_run']);
const INVOCATION_AUXILIARY = Object.freeze(['execution-receipt.json', 'blocks', 'cells', 'pins', 'source-manifest.json']);
const METRICS_SUFFIX = '.metrics.json';

function requireMerge(valid, reason) {
  if (!valid) throw new HarnessError('shard_merge', reason);
}

function sameMergeIdentity(first, receipt) {
  for (const key of MERGE_IDENTITY) requireMerge(first[key] === receipt[key], key);
  for (const key of MERGE_SELECTION) requireMerge(first.selection[key] === receipt.selection[key], key);
}

async function mergeReceipts(profile, directories) {
  const inputs = [], seen = new Set();
  for (const directory of directories) {
    requireMerge(!seen.has(resolve(directory)), 'duplicate directory');
    seen.add(resolve(directory));
    const receipt = await readJson(resolve(directory, 'execution-receipt.json'));
    requireMerge(receipt.profile === profile, 'profile');
    requireMerge(receipt.selection?.kind === 'shard', 'selection kind');
    inputs.push({ directory: resolve(directory), receipt });
    sameMergeIdentity(inputs[0].receipt, receipt);
  }
  return inputs;
}

function mergePlan(config, profile, receipt) {
  const effective = withEtcdStorage(config, receipt.etcd_storage);
  requireMerge(receipt.config_sha256 === sha256(canonicalJson(effective)), 'config_sha256');
  requireMerge(receipt.vm_pin === effective.vm.image_fingerprint, 'vm_pin');
  const blocks = planBlocks(effective, profile), size = WILLIAMS_CYCLE * effective.run_order.shard_cycles;
  requireMerge(receipt.selection.plan_sha256 === planSha256(effective, profile), 'plan_sha256');
  requireMerge(receipt.selection.shard_blocks === size, 'shard_blocks');
  requireMerge(receipt.selection.shard_count === blocks.length / size, 'shard_count');
  return { config: effective, size, count: blocks.length / size };
}

async function directoryEntries(path, bound, reason) {
  const directory = await deadline(() => opendir(path, { bufferSize: 1 }), 30000, 'merge directory open');
  const entries = [];
  try {
    for (let index = 0; index < bound; index += 1) {
      const entry = await deadline(() => directory.read(), 30000, 'merge directory entry');
      if (entry === null) return entries;
      entries.push(entry.name);
    }
  } finally { await deadline(() => directory.close(), 30000, 'merge directory close'); }
  throw new HarnessError('shard_merge', reason);
}

function shardUnits(blocks) {
  return blocks.flatMap((block) => block.run_units.map((unit) => `${block.seed}-${unit.id}`));
}

function invocationPlan(input, profile, plan) {
  const blocks = selectBlocks(plan.config, profile, input.receipt.selection);
  requireMerge(Array.isArray(input.receipt.selection.ordinals)
    && canonicalJson(input.receipt.selection.ordinals) === canonicalJson(blocks.map((block) => block.ordinal)), 'shard ordinals');
  return blocks;
}

function mergeRecord(record, input, planned, records, path) {
  requireMerge(record.receipt_sha256 === sha256(canonicalJson(input.receipt)), 'record receipt_sha256');
  requireMerge(record.config_sha256 === input.receipt.config_sha256, 'record config_sha256');
  const id = `${record.seed}-${record.cell_id}`;
  requireMerge(planned.has(id), 'record outside shard');
  requireMerge(!records.has(id), 'duplicate unit record');
  requireMerge(STATUSES.includes(record.status), 'record status');
  requireMerge(record.reason === null || typeof record.reason === 'string', 'record reason');
  records.set(id, { status: record.status, reason: record.reason, record: path });
}

function parseVmDocument(name) {
  const file = VM_DOCUMENT_FILES.find((candidate) => name.endsWith(`-${candidate}`));
  if (!file) return null;
  const vm = name.slice(0, -(file.length + 1));
  return VM_NAME_PATTERN.test(vm) ? { vm, file } : null;
}

function recordVmDocument(vms, { vm, file }) {
  const files = vms.get(vm) ?? new Set();
  files.add(file);
  vms.set(vm, files);
}

function checkVmDocuments(vms, shardBlocks) {
  requireMerge(vms.size <= shardBlocks, 'vm documents');
  for (const files of vms.values()) {
    requireMerge(files.size === VM_DOCUMENT_FILES.length, 'vm documents');
  }
}

function classifyInvocationEntries(entries, planned, shardBlocks) {
  const metrics = [], vms = new Map();
  for (const name of entries) {
    if (INVOCATION_AUXILIARY.includes(name)) continue;
    if (name.endsWith(METRICS_SUFFIX)) {
      requireMerge(planned.has(name.slice(0, -METRICS_SUFFIX.length)), 'record outside shard');
      metrics.push(name);
      continue;
    }
    const document = parseVmDocument(name);
    requireMerge(document !== null, 'invocation entry');
    recordVmDocument(vms, document);
  }
  checkVmDocuments(vms, shardBlocks);
  return metrics;
}

async function invocationRecords(input, planned, shardBlocks) {
  const bound = planned.size + VM_DOCUMENT_FILES.length * shardBlocks + INVOCATION_AUXILIARY.length + 1;
  const entries = await directoryEntries(input.directory, bound, 'invocation entry');
  const metrics = classifyInvocationEntries(entries, planned, shardBlocks), records = new Map();
  for (const name of metrics) {
    const path = resolve(input.directory, name);
    mergeRecord(await readJson(path), input, planned, records, path);
  }
  return records;
}

function validateMergeBlock(record, block) {
  for (const key of ['ordinal', 'n', 'heterogeneity', 'seed']) requireMerge(record[key] === block[key], 'block identity');
  requireMerge(nonnegative(record.wall_s), 'block wall_s');
  requireMerge(Array.isArray(record.units) && record.units.length <= block.run_units.length, 'block units');
  for (let index = 0; index < record.units.length; index += 1) {
    const unit = record.units[index];
    requireMerge(unit.id === block.run_units[index].id, 'block unit identity');
    requireMerge(STATUSES.includes(unit.status) && nonnegative(unit.wall_s), 'block unit status or wall_s');
  }
}

async function blockEntries(directory, bound) {
  try { return await directoryEntries(directory, bound, 'block outside shard'); }
  catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  }
}

async function invocationBlocks(input, blocks) {
  const entries = await blockEntries(resolve(input.directory, 'blocks'), blocks.length + 2);
  if (entries === null) return null;
  const planned = new Map(blocks.map((block) => [`${block.ordinal}.json`, block])), statuses = new Map();
  for (const name of entries) {
    requireMerge(planned.has(name), 'block outside shard');
    const block = planned.get(name), record = await readJson(resolve(input.directory, 'blocks', name));
    validateMergeBlock(record, block);
    for (const unit of record.units) statuses.set(`${block.seed}-${unit.id}`, unit.status);
  }
  return statuses;
}

function reconcileBlockStatuses(records, blockStatuses) {
  if (blockStatuses === null) return;
  for (const [id, status] of blockStatuses) {
    const record = records.get(id);
    requireMerge(record === undefined || record.status === status, 'block and record status disagree');
  }
}

function retainInvocation(shards, input, records, units, blockStatuses = null) {
  const index = input.receipt.selection.index, prior = shards.get(index);
  requireMerge(!prior?.final, 'final invocation rerun');
  const superseded = prior?.superseded ?? [];
  reconcileBlockStatuses(records, blockStatuses);
  const final = [...records.values()].some((record) => record.status !== 'not_run')
    || [...(blockStatuses?.values() ?? [])].some((status) => status !== 'not_run');
  if (!final) superseded.push(input.directory);
  shards.set(index, { index, final: final ? input.directory : null, superseded, records, units });
}

function mergedUnits(shard) {
  return shard.units.map((id) => {
    const record = shard.final ? shard.records.get(id) : undefined;
    return { id, shard: shard.index, ...(record ?? { status: 'not_run', reason: 'shard_incomplete', record: null }) };
  });
}

async function mergedIndex(profile, inputs, config) {
  const receipt = inputs[0].receipt, plan = mergePlan(config, profile, receipt), shards = new Map();
  for (const input of inputs) {
    const blocks = invocationPlan(input, profile, plan), units = shardUnits(blocks);
    const records = await invocationRecords(input, new Set(units), plan.size);
    const blockStatuses = await invocationBlocks(input, blocks);
    retainInvocation(shards, input, records, units, blockStatuses);
  }
  const ordered = [];
  for (let index = 0; index < plan.count; index += 1) {
    requireMerge(shards.has(index), 'missing shard');
    ordered.push(shards.get(index));
  }
  const identity = Object.fromEntries(MERGE_IDENTITY.map((key) => [key, receipt[key]]));
  return { schema: 1, profile, ...identity, plan_sha256: receipt.selection.plan_sha256,
    shard_blocks: plan.size, shard_count: plan.count,
    shards: ordered.map(({ index, final, superseded }) => ({ index, final, superseded })), units: ordered.flatMap(mergedUnits) };
}

// mergeShards retains whole-shard invocation history and receipt-bound seeded unit records (R48/R54/R55).
export async function mergeShards({ profile, directories, out }, operations = {}) {
  try {
    requireMerge(['development', 'confirmation'].includes(profile), 'profile');
    requireMerge(profile === 'development', 'released seeds');
    requireMerge(Array.isArray(directories) && directories.length >= 1 && directories.length <= 64, 'directory count');
    const inputs = await mergeReceipts(profile, directories), load = operations.load ?? loadConfig;
    const index = await mergedIndex(profile, inputs, await load());
    await writeExclusive(out, canonicalJson(index));
    return index;
  } catch (cause) {
    if (cause instanceof HarnessError && cause.code === 'shard_merge') throw cause;
    throw new HarnessError('shard_merge', 'merge input or exclusive output', { cause });
  }
}

function cliFlags(argv, code) {
  const flags = {}, directories = [];
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('-')) { directories.push(resolve(value)); continue; }
    if (!['--out', '--profile'].includes(value) || Object.hasOwn(flags, value)) throw new HarnessError(code, 'CLI unknown or repeated flag');
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) throw new HarnessError(code, 'CLI flag value');
    flags[value] = next; index += 1;
  }
  return { flags, directories };
}

// parseArgs accepts bounded merge or timing inputs with unique flags in any order.
export function parseArgs(argv) {
  const merge = argv[0] === 'merge', code = merge ? 'shard_merge' : 'timing';
  if (argv.length < 4 || argv.length > 69 || !['merge', 'timing'].includes(argv[0])) throw new HarnessError(code, 'CLI argument count or command');
  const { flags, directories } = cliFlags(argv, code), maximum = merge ? 64 : 8;
  if (!flags['--out'] || directories.length < 1 || directories.length > maximum) throw new HarnessError(code, 'CLI output or directories');
  if (merge) {
    requireMerge(['development', 'confirmation'].includes(flags['--profile']), 'CLI profile');
    return { command: 'merge', profile: flags['--profile'], out: resolve(flags['--out']), directories };
  }
  requireTiming(!Object.hasOwn(flags, '--profile'), 'CLI timing profile');
  return { command: 'timing', out: resolve(flags['--out']), directories };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => {
    const args = parseArgs(process.argv.slice(2));
    return args.command === 'merge' ? mergeShards(args) : summarizeTiming(args);
  }).catch((error) => {
    console.error(`${error.code}: ${error.message}`); process.exitCode = 1;
  });
}
