// R48 timing and shard merge boundaries; R54 seeded keys; R55 allow-list and confirmation refusal; NO_RESULT synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { loadConfig } from './config.mjs';
import { selectBlocks, planSha256 } from './plan.mjs';
import { summarizeTiming, mergeShards, parseArgs } from './shard-merge.mjs';
import { VM_DOCUMENT_FILES, vmName } from './vm-config.mjs';
import { deadline, readBounded, writeExclusive, sha256 } from './io.mjs';

const config = { ...await loadConfig(), lambda_pods_s: [20, 50, 90] };
const io = (operation) => deadline(operation, 1000, 'R48 fixture filesystem');

async function fixture(t, cleanupMs = 1000) {
  const root = await io(() => mkdtemp(resolve(tmpdir(), 'c001-r48-')));
  t.after(() => deadline(() => rm(root, { recursive: true }), cleanupMs, 'R48 fixture cleanup'));
  return root;
}

function receiptFor(selection) {
  return { schema: 1, artifact: 'candidate-001', result_authority: 'NO_RESULT', profile: 'development',
    config_sha256: sha256(canonicalJson(config)), source_manifest_sha256: 'a'.repeat(64),
    vm_pin: config.vm.image_fingerprint, etcd_storage: config.cluster.etcd_storage,
    selection: { ...selection, plan_sha256: planSha256(config, 'development') } };
}

async function timingDirectory(root, n, maximum, kind = 'timing') {
  const directory = resolve(root, String(n)), selection = { kind: 'timing', n };
  await io(() => mkdir(resolve(directory, 'blocks'), { recursive: true }));
  const block = selectBlocks(config, 'development', selection)[0];
  const record = { ordinal: block.ordinal, n, heterogeneity: block.heterogeneity, seed: block.seed,
    started_unix_ms: 0, ended_unix_ms: 1000, wall_s: 1,
    units: block.run_units.map((unit, index) => ({ id: unit.id, status: 'completed', wall_s: index === 0 ? maximum : 1 })) };
  await writeExclusive(resolve(directory, 'execution-receipt.json'), canonicalJson(receiptFor({ kind, n })));
  await writeExclusive(resolve(directory, 'blocks', `${block.ordinal}.json`), canonicalJson(record));
  return directory;
}

async function timingDirectories(root, maximum) {
  const directories = [];
  for (const n of config.grid.node_counts) directories.push(await timingDirectory(root, n, maximum));
  return directories;
}

for (const above of [0, 1]) {
  test(`R48 timing: maximum unit gives cycle bound ${above ? 'one second above' : 'equal to'} budget`, async (t) => {
    const root = await fixture(t), units = 120;
    const maximum = ((config.bounds.total_wall_s + above) / 6 - config.bounds.block_setup_s) / units;
    const directories = await timingDirectories(root, maximum);
    const rows = await summarizeTiming({ directories, out: resolve(root, 'summary.json') }, { load: async () => config });
    assert.deepEqual(rows.map((row) => row.n), config.grid.node_counts);
    for (const row of rows) {
      assert.equal(row.unit_wall_max_s, maximum); assert.equal(row.units, units);
      assert.equal(row.cycle_bound_s, config.bounds.total_wall_s + above); assert.equal(row.fits, above === 0);
    }
  });
}
test('R48 timing: missing n, duplicate n, shard input and existing output refuse', async (t) => {
  const root = await fixture(t), directories = await timingDirectories(root, 1);
  const run = (dirs, out = resolve(root, 'out.json')) => summarizeTiming({ directories: dirs, out }, { load: async () => config });
  await assert.rejects(run(directories.slice(1)), /missing n/u);
  await assert.rejects(run([...directories, directories[0]]), /duplicate n/u);
  const shardRoot = resolve(root, 'shard'); await io(() => mkdir(shardRoot));
  const shard = await timingDirectory(shardRoot, config.grid.node_counts[0], 1, 'shard');
  await assert.rejects(run([shard, ...directories.slice(1)]), /selection kind/u);
  await run(directories);
  await assert.rejects(run(directories), (error) => {
    assert.equal(error.code, 'timing'); assert.equal(error.cause.code, 'EEXIST'); return true;
  });
  await assert.rejects(run([]), /directory count/u);
  await assert.rejects(run(Array(9).fill(directories[0])), /directory count/u);
});


function shardReceipt(index) {
  const blocks = selectBlocks(config, 'development', { kind: 'shard', index });
  return receiptFor({ kind: 'shard', index, n: null, ordinals: blocks.map((block) => block.ordinal),
    shard_blocks: blocks.length, shard_count: 4 });
}

function plannedRecords(receipt, status) {
  const blocks = selectBlocks(config, 'development', receipt.selection);
  return blocks.flatMap((block) => block.run_units.map((unit) => ({
    cell_id: unit.id, seed: block.seed, status, reason: status === 'completed' ? null : 'fixture_refusal',
    config_sha256: receipt.config_sha256, receipt_sha256: sha256(canonicalJson(receipt)) })));
}

async function writeRecord(directory, record, name = `${record.seed}-${record.cell_id}`) {
  await writeExclusive(resolve(directory, `${name}.metrics.json`), canonicalJson(record));
}

async function blockFixtures(directory, receipt, status) {
  await io(() => mkdir(resolve(directory, 'blocks')));
  const blocks = selectBlocks(config, 'development', receipt.selection);
  for (const block of blocks) {
    const record = { ordinal: block.ordinal, n: block.n, heterogeneity: block.heterogeneity, seed: block.seed,
      started_unix_ms: 0, ended_unix_ms: 1000, wall_s: 1,
      units: block.run_units.map((unit) => ({ id: unit.id, status, wall_s: 1 })) };
    await writeExclusive(resolve(directory, 'blocks', `${block.ordinal}.json`), canonicalJson(record));
  }
}

function blockVmName(shardIndex, blockOffset) {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(shardIndex, 0);
  bytes.writeUInt32BE(blockOffset, 4);
  return vmName(bytes);
}

async function writeVmDocuments(directory, name, files = VM_DOCUMENT_FILES) {
  for (const file of files) {
    await writeExclusive(resolve(directory, `${name}-${file}`), '{}');
  }
}

async function vmFixtures(directory, index, options) {
  const count = options.vmCount ?? (options.empty ? 0 : 6);
  const names = [];
  for (let offset = 0; offset < count; offset += 1) {
    const name = blockVmName(index, offset);
    await writeVmDocuments(directory, name);
    names.push(name);
  }
  return names;
}

async function smokeShapeAuxiliary(directory) {
  await io(() => mkdir(resolve(directory, 'cells')));
  await io(() => mkdir(resolve(directory, 'pins')));
  await writeExclusive(resolve(directory, 'source-manifest.json'), '[]');
}

const SHARD_DEFAULTS = Object.freeze({ status: 'completed', changeReceipt: () => {},
  changeRecords: () => {}, pretty: false, empty: false });

async function shardDirectory(root, index, options = {}) {
  const { status, changeReceipt, changeRecords, pretty, empty } = { ...SHARD_DEFAULTS, ...options };
  const name = options.name ?? `shard${index}`;
  const directory = resolve(root, name), receipt = shardReceipt(index);
  await io(() => mkdir(directory));
  changeReceipt(receipt);
  const records = empty ? [] : plannedRecords(shardReceipt(index), status);
  for (const record of records) {
    record.config_sha256 = receipt.config_sha256;
    record.receipt_sha256 = sha256(canonicalJson(receipt));
  }
  changeRecords(records, receipt);
  const bytes = pretty ? JSON.stringify(receipt, null, 2) : canonicalJson(receipt);
  await writeExclusive(resolve(directory, 'execution-receipt.json'), bytes);
  for (const record of records) await writeRecord(directory, record);
  await blockFixtures(directory, shardReceipt(index), empty ? 'not_run' : status);
  const vms = await vmFixtures(directory, index, options);
  return { directory, receipt, records, vms };
}

async function shardSet(t, options = {}) {
  const root = await fixture(t, 10000), inputs = [];
  for (let index = 0; index < 4; index += 1) inputs.push(await shardDirectory(root, index, options));
  return { root, inputs, directories: inputs.map((input) => input.directory), out: resolve(root, 'merged.json') };
}

function mergeFixture(f, directories = f.directories) {
  return mergeShards({ profile: 'development', directories, out: f.out }, { load: async () => config });
}

function refusal(reason) {
  return (error) => { assert.equal(error.code, 'shard_merge'); assert.equal(error.message, `shard_merge: ${reason}`); return true; };
}

test('R48 merge: four clean shards preserve every R54 seeded key and canonical receipt hash', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { pretty: true });
  for (const directory of f.directories) await smokeShapeAuxiliary(directory);
  const index = await mergeFixture(f);
  assert.equal(f.inputs.every((input) => input.vms.length === 6), true);
  assert.equal(index.schema, 1); assert.equal(index.profile, 'development');
  assert.equal(index.plan_sha256, planSha256(config, 'development'));
  assert.deepEqual(index.shards, f.directories.map((final, shard) => ({ index: shard, final, superseded: [] })));
  const expected = f.inputs.flatMap((input, shard) => input.records.map((record) => ({ id: `${record.seed}-${record.cell_id}`,
    shard, status: 'completed', reason: null, record: resolve(input.directory, `${record.seed}-${record.cell_id}.metrics.json`) })));
  assert.deepEqual(index.units, expected);
  assert.equal(new Set(index.units.map((unit) => unit.id)).size, expected.length);
  assert.deepEqual(JSON.parse((await readBounded(f.out, 4194304)).toString()), index);
});

const receiptPlants = [
  ['profile', (receipt) => { receipt.profile = 'confirmation'; }],
  ['selection kind', (receipt) => { receipt.selection.kind = 'timing'; }],
  ...['config_sha256', 'source_manifest_sha256', 'vm_pin', 'etcd_storage'].map((key) =>
    [key, (receipt) => { receipt[key] = 'planted'; }]),
  ...['plan_sha256', 'shard_blocks', 'shard_count'].map((key) =>
    [key, (receipt) => { receipt.selection[key] = 'planted'; }]),
];
for (const [reason, changeReceipt] of receiptPlants) {
  test(`R48 merge refuses receipt ${reason}`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t), planted = await shardDirectory(f.root, 1, { name: 'planted', changeReceipt });
    await assert.rejects(mergeFixture(f, [f.directories[0], planted.directory, ...f.directories.slice(2)]), refusal(reason));
  });
}

const recordPlants = [
  ['record receipt_sha256', (records) => { records[0].receipt_sha256 = 'b'.repeat(64); }],
  ['record config_sha256', (records) => { records[0].config_sha256 = 'b'.repeat(64); }],
  ['record outside shard', (records) => { records[0].seed = 4294967295; }],
  ['record status', (records) => { records[0].status = 'invalid'; }],
  ['record reason', (records) => { records[0].reason = 1; }],
];
for (const [reason, changeRecords] of recordPlants) {
  test(`R48 merge refuses ${reason}`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t), planted = await shardDirectory(f.root, 0, { name: 'planted', changeRecords });
    await assert.rejects(mergeFixture(f, [planted.directory, ...f.directories.slice(1)]), refusal(reason));
  });
}

test('R48 merge refuses two records with one seeded key', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), [first, second] = f.inputs[0].records;
  const target = resolve(f.directories[0], `${second.seed}-${second.cell_id}.metrics.json`);
  await io(() => writeFile(target, canonicalJson(first)));
  await assert.rejects(mergeFixture(f), refusal('duplicate unit record'));
});

test('R54 merge refuses a key planned for another shard', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), input = f.inputs[0], foreign = f.inputs[1].records[0];
  const record = { ...foreign, receipt_sha256: sha256(canonicalJson(input.receipt)) };
  await io(() => rm(resolve(input.directory, `${input.records[0].seed}-${input.records[0].cell_id}.metrics.json`)));
  await writeRecord(input.directory, record);
  await assert.rejects(mergeFixture(f), refusal('record outside shard'));
});

for (const status of ['completed', 'failed', 'harness_fault', 'not_run']) {
  test(`R48 merge retains final invocation ${status} without retrying outcomes`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t, { status }), index = await mergeFixture(f);
    assert.ok(index.units.every((unit) => unit.status === status));
    assert.equal(index.shards[0].final, status === 'not_run' ? null : f.directories[0]);
    if (status === 'not_run') assert.deepEqual(index.shards[0].superseded, [f.directories[0]]);
  });
}

for (const empty of [false, true]) {
  test(`R48 merge accepts wholly not-run ${empty ? 'empty' : 'recorded'} invocation then final rerun`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t), prior = await shardDirectory(f.root, 0, { name: 'prior', status: 'not_run', empty });
    const index = await mergeFixture(f, [prior.directory, ...f.directories]);
    assert.deepEqual(index.shards[0], { index: 0, final: f.directories[0], superseded: [prior.directory] });
  });
}

for (const status of ['completed', 'failed', 'harness_fault']) {
  test(`R48 merge refuses final ${status} invocation plus rerun`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t), prior = await shardDirectory(f.root, 0, { name: 'prior', status });
    await assert.rejects(mergeFixture(f, [prior.directory, ...f.directories]), refusal('final invocation rerun'));
  });
}

test('R48 merge refuses wholly not-run invocation after a final invocation', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), rerun = await shardDirectory(f.root, 0, { name: 'rerun', status: 'not_run' });
  await assert.rejects(mergeFixture(f, [...f.directories, rerun.directory]), refusal('final invocation rerun'));
});

test('R48 merge reports missing planned unit as not_run shard_incomplete', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), record = f.inputs[0].records[0], id = `${record.seed}-${record.cell_id}`;
  await io(() => rm(resolve(f.directories[0], `${id}.metrics.json`)));
  const index = await mergeFixture(f);
  assert.deepEqual(index.units.find((unit) => unit.id === id),
    { id, shard: 0, status: 'not_run', reason: 'shard_incomplete', record: null });
  assert.equal(index.units.length, f.inputs.flatMap((input) => input.records).length);
});

test('R48 merge lists every wholly not-run invocation in input order with final null', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { status: 'not_run' });
  const second = await shardDirectory(f.root, 0, { name: 'second', empty: true });
  const third = await shardDirectory(f.root, 0, { name: 'third', status: 'not_run' });
  const index = await mergeFixture(f, [f.directories[0], second.directory, ...f.directories.slice(1), third.directory]);
  assert.deepEqual(index.shards[0], { index: 0, final: null,
    superseded: [f.directories[0], second.directory, third.directory] });
  assert.ok(index.units.every((unit) => unit.status === 'not_run' && unit.record === null));
});

test('R48 merge accepts an invocation with no record as wholly not run', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true }), index = await mergeFixture(f);
  assert.ok(index.shards.every((shard) => shard.final === null));
  assert.ok(index.units.every((unit) => unit.status === 'not_run' && unit.reason === 'shard_incomplete'));
});

test('R48 merge refuses missing shard index', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  await assert.rejects(mergeFixture(f, f.directories.slice(1)), refusal('missing shard'));
});

test('R48 merge bounds zero, 64 and 65 directories and refuses existing output', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await assert.rejects(mergeFixture(f, []), refusal('directory count'));
  await assert.rejects(mergeFixture(f, Array(65).fill(f.directories[0])), refusal('directory count'));
  const directories = [...f.directories];
  for (let index = 0; index < 60; index += 1) {
    directories.push((await shardDirectory(f.root, 0, { name: `extra${index}`, empty: true })).directory);
  }
  assert.equal((await mergeFixture(f, directories)).shards[0].superseded.length, 61);
  const bytes = await readBounded(f.out, 4194304);
  await assert.rejects(mergeFixture(f), (error) => {
    assert.equal(error.code, 'shard_merge'); assert.equal(error.cause.code, 'EEXIST'); return true;
  });
  assert.deepEqual(await readBounded(f.out, 4194304), bytes);
});

test('R48 merge wraps malformed and oversized receipt inputs', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true }), path = resolve(f.directories[0], 'execution-receipt.json');
  for (const bytes of ['{', ' '.repeat(1048577)]) {
    await io(() => writeFile(path, bytes));
    await assert.rejects(mergeFixture(f), { code: 'shard_merge' });
  }
});

for (const [name, argv] of [
  ['missing profile', ['merge', '--out', 'out', 'dir']],
  ['repeated out', ['merge', '--profile', 'development', '--out', 'out', '--out', 'other', 'dir']],
  ['unknown flag', ['merge', '--profile', 'development', '--other', 'out', 'dir']],
  ['smoke profile', ['merge', '--profile', 'smoke', '--out', 'out', 'dir']],
  ['missing out value', ['merge', '--profile', 'development', 'dir', '--out']],
  ['missing directory', ['merge', '--profile', 'development', '--out', 'out']],
  ['repeated profile', ['merge', '--profile', 'development', '--profile', 'development', '--out', 'out', 'dir']],
]) {
  test(`R48 merge CLI refuses ${name}`, () => { assert.throws(() => parseArgs(argv), { code: 'shard_merge' }); });
}

for (const profile of ['development', 'confirmation']) {
  test(`R48 merge CLI accepts ${profile} and flags in either order`, () => {
    const expected = { command: 'merge', profile, out: resolve('out'), directories: [resolve('dir')] };
    assert.deepEqual(parseArgs(['merge', '--profile', profile, '--out', 'out', 'dir']), expected);
    assert.deepEqual(parseArgs(['merge', 'dir', '--out', 'out', '--profile', profile]), expected);
  });
}

test('R48 timing CLI retains timing command and strict flags', () => {
  assert.deepEqual(parseArgs(['timing', '--out', 'out', 'dir']),
    { command: 'timing', out: resolve('out'), directories: [resolve('dir')] });
  for (const argv of [['timing', '--out', 'out', '--out', 'out', 'dir'],
    ['timing', '--out', 'out', '--profile', 'development', 'dir'], ['timing', '--unknown', 'out', 'dir']]) {
    assert.throws(() => parseArgs(argv), { code: 'timing' });
  }
});


async function changeJson(path, change) {
  const record = JSON.parse((await readBounded(path, 1048576)).toString());
  change(record);
  await io(() => writeFile(path, canonicalJson(record)));
}

test('R48 merge refuses duplicate input directory', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await assert.rejects(mergeFixture(f, [...f.directories, f.directories[0]]), refusal('duplicate directory'));
});

test('R48 merge reads bounded auxiliary entries beside a complete shard', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  await io(() => mkdir(resolve(f.directories[0], 'cells')));
  await io(() => mkdir(resolve(f.directories[0], 'pins')));
  await writeExclusive(resolve(f.directories[0], 'source-manifest.json'), '[]');
  assert.equal((await mergeFixture(f)).shards[0].final, f.directories[0]);
});

test('R48 merge refuses unknown invocation entry', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await writeExclusive(resolve(f.directories[0], 'unknown.json'), '{}');
  await assert.rejects(mergeFixture(f), refusal('invocation entry'));
});

test('R48 merge refuses shard ordinal substitution', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await changeJson(resolve(f.directories[0], 'execution-receipt.json'), (receipt) => { receipt.selection.ordinals = [6]; });
  await assert.rejects(mergeFixture(f), refusal('shard ordinals'));
});

const blockPlants = [
  ['block identity', (record) => { record.seed += 1; }],
  ['block wall_s', (record) => { record.wall_s = -1; }],
  ['block units', (record) => { record.units.push(record.units[0]); }],
  ['block unit identity', (record) => { record.units[0].id = 'foreign'; }],
  ['block unit status or wall_s', (record) => { record.units[0].wall_s = -1; }],
];
for (const [reason, change] of blockPlants) {
  test(`R48 merge refuses ${reason}`, { timeout: 30000 }, async (t) => {
    const f = await shardSet(t, { empty: true });
    await changeJson(resolve(f.directories[0], 'blocks/0.json'), change);
    await assert.rejects(mergeFixture(f), refusal(reason));
  });
}

test('R48 merge refuses a block outside its shard', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await writeExclusive(resolve(f.directories[0], 'blocks/99.json'), '{}');
  await assert.rejects(mergeFixture(f), refusal('block outside shard'));
});

test('R48 merge permits missing block files after interruption', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await io(() => rm(resolve(f.directories[0], 'blocks'), { recursive: true }));
  assert.equal((await mergeFixture(f)).shards[0].final, null);
});

test('R48 merge treats block-file progress without record files as final', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  const prior = await shardDirectory(f.root, 0, { name: 'prior', status: 'completed', changeRecords: (records) => { records.length = 0; } });
  await assert.rejects(mergeFixture(f, [prior.directory, ...f.directories]), refusal('final invocation rerun'));
});

test('R48 merge refuses a block unit status that disagrees with its record', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { status: 'failed', changeRecords: (records) => {
    records[0].status = 'completed'; records[0].reason = null;
  } });
  await assert.rejects(mergeFixture(f), refusal('block and record status disagree'));
});

test('R48 merge keeps not_run block files without records rerunnable', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  const prior = await shardDirectory(f.root, 0, { name: 'prior', status: 'not_run', empty: true });
  const index = await mergeFixture(f, [prior.directory, ...f.directories]);
  assert.deepEqual(index.shards[0].superseded, [prior.directory]);
});

test('R48 merge CLI rejects single-dash unknown flags', () => {
  assert.throws(() => parseArgs(['merge', '--profile', 'development', '--out', 'out', '-x']), { code: 'shard_merge' });
});

test('R54 confirmation merge refuses absent released seed input', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  for (const directory of f.directories) {
    await changeJson(resolve(directory, 'execution-receipt.json'), (receipt) => { receipt.profile = 'confirmation'; });
  }
  await assert.rejects(mergeShards({ profile: 'confirmation', directories: f.directories, out: f.out }, { load: async () => config }),
    refusal('released seeds'));
});

test('R55 merge refuses a fifth document name for one VM', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  await writeExclusive(resolve(f.directories[0], `${f.inputs[0].vms[0]}-fifth.json`), '{}');
  await assert.rejects(mergeFixture(f), refusal('invocation entry'));
});

test('R55 merge refuses a VM name with three documents', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  await io(() => rm(resolve(f.directories[0], `${f.inputs[0].vms[0]}-${VM_DOCUMENT_FILES[3]}`)));
  await assert.rejects(mergeFixture(f), refusal('vm documents'));
});

test('R55 merge refuses shard_blocks + 1 VM names', { timeout: 30000 }, async (t) => {
  for (const empty of [true, false]) {
    const f = await shardSet(t);
    const planted = await shardDirectory(f.root, 0, { name: `planted-${empty}`, empty, vmCount: 7,
      changeRecords: (records) => { records.splice(0, 5); } });
    await assert.rejects(mergeFixture(f, [planted.directory, ...f.directories.slice(1)]), refusal('vm documents'));
  }
});

test('R55 merge refuses a VM name with 15 hex digits', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), planted = await shardDirectory(f.root, 0, { name: 'planted', vmCount: 5 });
  await writeVmDocuments(planted.directory, 'tw-c001-0123456789abcde');
  await assert.rejects(mergeFixture(f, [planted.directory, ...f.directories.slice(1)]), refusal('invocation entry'));
});

test('R55 merge refuses VM names with 17 hex digits or uppercase hex', { timeout: 30000 }, async (t) => {
  for (const [offset, invalid] of ['tw-c001-0123456789abcdef0', 'tw-c001-0123456789ABCDEF'].entries()) {
    const f = await shardSet(t), planted = await shardDirectory(f.root, 0, { name: `planted-${offset}`, vmCount: 5 });
    await writeVmDocuments(planted.directory, invalid);
    await assert.rejects(mergeFixture(f, [planted.directory, ...f.directories.slice(1)]), refusal('invocation entry'));
  }
});

test('R55 merge refuses a .metrics.json name outside the shard before reading bytes', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t), foreign = f.inputs[1].records[0];
  const outside = resolve(f.directories[0], `${foreign.seed}-${foreign.cell_id}.metrics.json`);
  await writeExclusive(outside, '{unreadable non-json');
  await assert.rejects(mergeFixture(f), refusal('record outside shard'));
});

test('R55 merge refuses one entry past the listing bound', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t);
  await smokeShapeAuxiliary(f.directories[0]);
  await writeExclusive(resolve(f.directories[0], '999-past-bound-1.metrics.json'), '{}');
  await assert.rejects(mergeFixture(f), refusal('invocation entry'));
  await writeExclusive(resolve(f.directories[0], '999-past-bound-2.metrics.json'), '{}');
  await assert.rejects(mergeFixture(f), refusal('invocation entry'));
});

test('R55 merge ignores VM document bytes and omits VM documents from merged index', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true, vmCount: 6 });
  await io(() => writeFile(resolve(f.directories[0], `${f.inputs[0].vms[0]}-${VM_DOCUMENT_FILES[0]}`), '{not-json'));
  const index = await mergeFixture(f);
  assert.deepEqual(Object.keys(index), ['schema', 'profile', 'config_sha256', 'source_manifest_sha256',
    'vm_pin', 'etcd_storage', 'plan_sha256', 'shard_blocks', 'shard_count', 'shards', 'units']);
});

test('R55 confirmation merge refuses with released seeds while unknown profile refuses with profile', { timeout: 30000 }, async (t) => {
  const f = await shardSet(t, { empty: true });
  await assert.rejects(mergeShards({ profile: 'confirmation', directories: f.directories, out: f.out }, { load: async () => config }),
    refusal('released seeds'));
  await assert.rejects(mergeShards({ profile: 'smoke', directories: f.directories, out: f.out }, { load: async () => config }),
    refusal('profile'));
});
