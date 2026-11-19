import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';
import { parseArgs, runBlock, deleteVm, saveCell, runProfile } from './vm-run.mjs';
import { launchArgs, clusterArgs, kwokConfig, schedulerConfig, nftRule, holderUid } from './vm-config.mjs';
import { planBlocks } from './plan.mjs';
import { prepareVm, stageSources, stagePins } from './vm-stage.mjs';
import { HarnessError, deadline, writeExclusive } from './io.mjs';
const config = await loadConfig();
const name = 'tw-c001-0123456789abcdef';
const block = planBlocks(config, 'smoke')[0];
const io = (operation) => deadline(operation, 1000, 'test filesystem');
for (const action of ['analyze', 'validate']) {
  test(`VM CLI: unimplemented ${action} exits nonzero before execution`, () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./vm-run.mjs', import.meta.url)), action],
      { timeout: 5000, maxBuffer: 65536, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`${action}: not implemented in the harness slice`));
    assert.equal(result.stdout, '');
  });
}
async function temporary() {
  await io(() => mkdir('.workingdir', { recursive: true }));
  return io(() => mkdtemp(resolve('.workingdir/candidate-001-test-')));
}
function context() {
  const calls = [], saved = [];
  let launches = 0;
  const runner = async (file, argv, options) => {
    calls.push({ file, argv, options });
    if (argv[0] === 'launch') launches += 1;
    return { stdout: Buffer.from(argv[0] === 'list' ? JSON.stringify(launches ? [{ name }] : []) : argv.includes('user.tw-c001-owner') ? name.slice(8) : ''), stderr: Buffer.alloc(0), code: 0 };
  };
  return { calls, saved, runner, name, config, clock: { now: () => 0, wait: async () => {} }, end: 172800000,
    directory: '/unused-in-fake', runId: '0123456789abcdef', configHash: 'a'.repeat(64), receiptHash: 'b'.repeat(64), outputs: [] };
}
test('VM config: pinned launch argv, binary-only cluster, scheduler profile and UID partition', () => {
  const launch = launchArgs(config, name);
  assert.ok(launch.includes('--vm')); assert.ok(launch.includes('limits.memory=8GiB'));
  assert.equal(launch[1], `images:${config.vm.image_fingerprint}`);
  const cluster = clusterArgs(config);
  for (const flag of ['--disable-kube-scheduler', '--disable-qps-limits', '--kube-audit-policy']) assert.ok(cluster.includes(flag));
  for (let i = 0; i < cluster.length; i += 1) if (cluster[i].endsWith('-binary')) assert.match(cluster[i + 1], /^\/opt\/c001\/bin\//);
  assert.equal(kwokConfig().options.kubectlBinary, '/opt/c001/bin/kubectl');
  const scheduler = schedulerConfig(config);
  assert.equal(scheduler.clientConnection.qps, 5000); assert.equal(scheduler.leaderElection.leaseDuration, '15s');
  assert.deepEqual(scheduler.profiles, [{ schedulerName: 'default-scheduler' }]);
  assert.match(nftRule(2002, 6443), /meta skuid 2002 tcp dport 6443 drop/);
  assert.equal(holderUid('c001-s4_uuid', 4), 2004);
  assert.throws(() => nftRule(0, 6443), /UID/);
  assert.throws(() => nftRule(2001, 65536), /port/);
  assert.throws(() => holderUid('unmapped', 4), /holder/);
  assert.throws(() => holderUid('c001-s4_uuid', 2), /holder/);
  assert.throws(() => launchArgs(config, '../other'), /identity/);
});
test('VM CLI: closed flags; confirmation, missing output and extra arguments refuse', () => {
  assert.equal(parseArgs(['--profile', 'smoke', '--out', 'x']).profile, 'smoke');
  assert.equal(parseArgs(['--profile', 'calibration', '--out', 'x']).out, resolve('x'));
  for (const args of [[], ['--profile', 'confirmation', '--out', 'x'], ['--profile', 'smoke', '--out', ''],
    ['--profile', 'smoke', '--out', 'x', '--more']]) assert.throws(() => parseArgs(args), /cli/);
});
test('VM block: fake success and teardown; no incus executed', async () => {
  const c = context(), executed = [];
  await runBlock(block, c, { prepare: async () => {}, cell: async (_ctx, _block, cell) => executed.push(cell.id),
    save: async () => assert.fail('unexpected failure') });
  assert.equal(executed.length, 5); assert.equal(c.calls.at(-1).argv[0], 'delete');
  assert.ok(c.calls.every((call) => call.options.timeoutMs > 0));
});
test('VM block: one launch retry, setup not_run, no cell retries, poisoned block and wall refusal', async () => {
  const c = context(), base = c.runner; let tries = 0;
  c.runner = async (file, argv, options) => {
    if (argv[0] === 'launch' && ++tries === 1) throw new HarnessError('launch_failed', 'planted');
    return base(file, argv, options);
  };
  const saves = [];
  await runBlock(block, c, { prepare: async () => { throw new HarnessError('pin_mismatch', 'planted'); },
    cell: async () => assert.fail('cell must not run'), save: async (...args) => saves.push(args.slice(4)) });
  assert.equal(tries, 2); assert.equal(saves.length, 5);
  assert.ok(saves.every(([status, reason]) => status === 'not_run' && reason === 'pin_mismatch'));
  const failed = context(), states = []; let cells = 0;
  await runBlock(block, failed, { prepare: async () => {}, cell: async () => { cells += 1; throw new HarnessError('planted_failure', 'planted'); },
    save: async (...args) => states.push(args.slice(4)) });
  assert.equal(cells, 1); assert.deepEqual(states[0], ['failed', 'planted_failure']);
  assert.ok(states.slice(1).every(([status]) => status === 'not_run'));
  const bounded = [];
  await runBlock(block, context(), { prepare: async () => {}, cell: async () => { throw new HarnessError('subprocess_timeout', 'planted bound'); },
    save: async (...args) => bounded.push(args.slice(4)) });
  assert.deepEqual(bounded[0], ['not_run', 'subprocess_timeout']);
  const expired = context(); expired.end = 179999;
  const skipped = [];
  await runBlock(block, expired, { prepare: async () => {}, cell: async () => assert.fail('wall budget'),
    save: async (...args) => skipped.push(args[4]) });
  assert.deepEqual(skipped, Array(5).fill('not_run'));
});
test('VM teardown refuses wrong identity and reports deletion failure', async () => {
  await assert.rejects(deleteVm(async () => assert.fail('must not call'), 'other-vm'), /delete refused/);
  const c = context();
  c.runner = async (_file, argv) => {
    if (argv[0] === 'list') return { stdout: Buffer.from(JSON.stringify([{ name }])) };
    if (argv[0] === 'delete') throw new Error('planted delete failure');
    if (argv.includes('user.tw-c001-owner')) return { stdout: Buffer.from(name.slice(8)) };
    return { stdout: Buffer.alloc(0) };
  };
  await assert.rejects(runBlock(block, c, { prepare: async () => {}, cell: async () => {} }), /teardown_failed/);
});
test('VM staging: every pushed pin and source checked; tar member and Node identity verified', async () => {
  const directory = await temporary(), c = context();
  try {
    c.directory = directory; c.sources = await stageSources(directory);
    assert.ok(c.sources.some((source) => source.relative === 'experiments/workstation/candidate-001/contract.mjs'));
    c.pins = Object.entries(config.pins).map(([key, pin]) => ({ ...pin, name: key, path: '/fake-pinned-input' }));
    c.runner = async (file, argv, options) => {
      c.calls.push({ file, argv, options });
      const text = argv.includes('volatile.base_image') ? config.vm.image_fingerprint : argv.includes('--version') ? 'v26.13.0' : '';
      return { stdout: Buffer.from(text) };
    };
    await prepareVm(c, { ...block, nodes: [] });
    const checks = c.calls.filter((call) => call.argv.includes('sha256sum'));
    assert.equal(checks.length, c.pins.length + c.sources.length + 4);
    assert.ok(checks.every((call) => /^[a-f0-9]{64}  \/opt\/c001\//u.test(call.options.input)));
    assert.ok(c.calls.some((call) => call.argv.includes('/opt/c001/bin/etcd.tar.gz')));
    const bad = { ...c, runner: async () => ({ stdout: Buffer.from('wrong-image') }) };
    await assert.rejects(prepareVm(bad, { ...block, nodes: [] }), /image_mismatch/);
    const pinDir = resolve(directory, 'fake-download');
    await assert.rejects(stagePins(config, pinDir, async () => { throw new HarnessError('pin_mismatch', 'planted'); }), /pin_mismatch/);
    const staged = await stagePins(config, resolve(directory, 'pins-pass'), async (_pin, path) => writeExclusive(path, 'fake-download'));
    assert.equal(staged.length, 8);
    await assert.rejects(stageSources(directory), /EEXIST/);
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('VM output: exclusive retained records, NO_RESULT and cancelled writes', async () => {
  const directory = await temporary(), c = { ...context(), directory };
  try {
    const row = await saveCell(c, block, block.cells[0], null, 'not_run', 'host_unavailable');
    assert.equal(row.authority, 'NO_RESULT'); assert.equal(c.outputs.length, 1);
    await assert.rejects(saveCell(c, block, block.cells[0], null, 'not_run', 'duplicate'), /EEXIST/);
    await assert.rejects(saveCell({ ...c, signal: AbortSignal.abort() }, block, block.cells[1], null, 'failed', 'x'), /late cell/);
    const loaded = JSON.parse(await io(() => readFile(resolve(directory, `${block.seed}-${block.cells[0].id}.metrics.json`), 'utf8')));
    assert.equal(loaded.reason, 'host_unavailable');
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('VM output: invalid record refused before writing any file', async () => {
  const directory = await temporary(), c = { ...context(), directory };
  try {
    await assert.rejects(saveCell(c, block, block.cells[0], { authority: 'RESULT' }, 'not_run', 'host_unavailable'), /cell_contract/);
    assert.deepEqual(await io(() => readdir(directory)), []);
    assert.deepEqual(c.outputs, []);
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('VM profile: pin failure records all planned cells with no VM call; output reuse refuses', async () => {
  const parent = await temporary(), out = resolve(parent, 'run');
  try {
    const result = await runProfile({ profile: 'smoke', out }, { pins: async () => { throw new HarnessError('pin_mismatch', 'planted'); },
      runner: async () => assert.fail('no incus'), blockRunner: async () => assert.fail('no block') });
    assert.equal(result.outputs.length, 5); assert.ok(result.outputs.every((r) => r.status === 'not_run'));
    assert.equal(result.receipt.execution.result_authority, 'NO_RESULT');
    assert.equal(result.outputs[0].receipt_sha256.length, 64);
    await assert.rejects(runProfile({ profile: 'smoke', out }), /EEXIST/);
  } finally { await io(() => rm(parent, { recursive: true })); }
});

test('VM teardown: independent owner marker required even for an exact name', async () => {
  const calls = [];
  const runner = async (_file, argv) => {
    calls.push(argv);
    return { stdout: Buffer.from(argv[0] === 'list' ? JSON.stringify([{ name }]) : 'foreign-owner') };
  };
  await assert.rejects(deleteVm(runner, name), /vm_ownership/);
  assert.equal(calls.some((argv) => argv[0] === 'delete'), false);
});

test('VM cell: guest bound failure survives the Incus exit wrapper', async () => {
  const directory = await temporary(), c = { ...context(), directory };
  try {
    await io(() => mkdir(resolve(directory, 'cells')));
    const original = c.runner;
    c.runner = async (file, argv, options) => {
      if (argv.includes('cell')) throw new HarnessError('subprocess_exit', 'guest command failed');
      if (argv[0] === 'file' && argv[1] === 'pull') {
        await writeExclusive(argv.at(-1), JSON.stringify({ schema: 1, code: 'subprocess_output_cap', cause_code: null }));
        return { stdout: Buffer.alloc(0) };
      }
      return original(file, argv, options);
    };
    await runBlock({ ...block, cells: block.cells.slice(0, 1) }, c, { prepare: async () => {} });
    assert.equal(c.outputs[0].status, 'not_run');
    assert.equal(c.outputs[0].reason, 'subprocess_output_cap');
    assert.equal(c.calls.at(-1).argv[0], 'delete');
  } finally { await io(() => rm(directory, { recursive: true })); }
});
