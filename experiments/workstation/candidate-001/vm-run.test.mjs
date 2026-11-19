import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { resolve, posix } from 'node:path';
import { loadConfig } from './config.mjs';
import { parseArgs, runBlock, deleteVm, saveCell, runProfile } from './vm-run.mjs';
import { launchArgs, clusterArgs, kwokConfig, schedulerConfig, nftRule, holderUid } from './vm-config.mjs';
import { planBlocks } from './plan.mjs';
import { prepareVm, stageSources, stagePins } from './vm-stage.mjs';
import { HarnessError, deadline, writeExclusive } from './io.mjs';
import { runReplica, reportGuestFailure } from './guest.mjs';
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
    c.runner = stagingRunner(c);
    await prepareVm(c, { ...block, nodes: [] });
    const checks = c.calls.filter((call) => call.argv.includes('sha256sum'));
    assert.equal(checks.length, c.pins.length + c.sources.length + 5);
    assert.ok(checks.every((call) => /^[a-f0-9]{64}  \/opt\/c001\//u.test(call.options.input)));
    assert.ok(c.calls.some((call) => call.argv.includes('/opt/c001/bin/etcd.tar.gz')));
    for (const key of ['libjansson4', 'libnftnl11', 'libnftables1', 'nftables']) {
      assert.ok(c.calls.some((call) => call.argv[0] === 'file' && call.argv.includes(`${name}/opt/c001/bin/${key}.deb`)));
      assert.ok(checks.some((call) => call.options.input === `${config.pins[key].sha256}  /opt/c001/bin/${key}.deb\n`));
    }
    const bad = { ...c, runner: async () => ({ stdout: Buffer.from('wrong-image') }) };
    await assert.rejects(prepareVm(bad, { ...block, nodes: [] }), /image_mismatch/);
    const pinDir = resolve(directory, 'fake-download');
    await assert.rejects(stagePins(config, pinDir, async () => { throw new HarnessError('pin_mismatch', 'planted'); }), /pin_mismatch/);
    const staged = await stagePins(config, resolve(directory, 'pins-pass'), async (_pin, path) => writeExclusive(path, 'fake-download'));
    assert.equal(staged.length, Object.keys(config.pins).length);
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
  const logs = [], originalError = console.error;
  console.error = (line) => logs.push(line);
  try {
    await io(() => mkdir(resolve(directory, 'cells')));
    const original = c.runner;
    c.runner = async (file, argv, options) => {
      if (argv.includes('cell')) {
        const error = new HarnessError('subprocess_exit', 'guest command failed'); error.stderr_tail = 'guest diagnostic tail'; throw error;
      }
      if (argv[0] === 'file' && argv[1] === 'pull') {
        await writeExclusive(argv.at(-1), JSON.stringify({ schema: 1, code: 'subprocess_output_cap', cause_code: 'ENOENT' }));
        return { stdout: Buffer.alloc(0) };
      }
      return original(file, argv, options);
    };
    await runBlock({ ...block, cells: block.cells.slice(0, 1) }, c, { prepare: async () => {} });
    assert.equal(c.outputs[0].status, 'not_run');
    assert.equal(c.outputs[0].reason, 'subprocess_output_cap');
    assert.equal(JSON.parse(logs[0]).stderr_tail, 'guest diagnostic tail');
    assert.equal(JSON.parse(logs[0]).guest_cause_code, 'ENOENT');
    assert.equal(c.calls.at(-1).argv[0], 'delete');
  } finally { console.error = originalError; await io(() => rm(directory, { recursive: true })); }
});

function stagingRunner(c, { nodeVersion = config.pins.node.version, nftVersion = 'nftables v1.1.3 (Commodore Bullmoose)' } = {}) {
  const dirs = new Set(['/']);
  return async (file, argv, options) => {
    c.calls.push({ file, argv, options });
    const cwd = argv.indexOf('--cwd'), command = argv.slice(argv.indexOf('--') + 1);
    if (cwd >= 0 && !dirs.has(argv[cwd + 1])) {
      const error = new HarnessError('subprocess_exit', 'cwd does not exist'); error.exit_code = 127; throw error;
    }
    if (argv[0] === 'exec' && command[0] === 'mkdir') {
      for (const path of command.slice(2)) {
        let current = path;
        for (let parent = 0; parent < 16 && current !== '/'; parent += 1) { dirs.add(current); current = posix.dirname(current); }
      }
    }
    const text = argv.includes('volatile.base_image') ? config.vm.image_fingerprint
      : command[0] === '/opt/c001/node/bin/node' && command[1] === '--version' ? nodeVersion
      : command[0] === 'nft' && command[1] === '--version' ? nftVersion : '';
    return { stdout: Buffer.from(text) };
  };
}

test('VM staging: missing cwd fails with exit 127; prepare creates root before cwd calls', async () => {
  const directory = await temporary(), c = { ...context(), directory, pins: [], sources: [] };
  try {
    c.runner = stagingRunner(c);
    await assert.rejects(c.runner('incus', ['exec', name, '--cwd', '/opt/c001', '--', 'mkdir', '-p', '/opt/c001/bin'],
      { timeoutMs: 1000 }), (error) => error.exit_code === 127);
    c.calls.length = 0;
    await prepareVm(c, { ...block, nodes: [] });
    assert.deepEqual(c.calls[0].argv.slice(0, 5), ['exec', name, '--', 'mkdir', '-p']);
    assert.ok(c.calls.slice(1).some((call) => call.argv.includes('--cwd')));
    const nodeTar = c.calls.find((call) => call.argv.includes('/opt/c001/bin/node.tar.gz'));
    assert.deepEqual(nodeTar.argv.slice(nodeTar.argv.indexOf('--') + 1), ['tar', '-xzf', '/opt/c001/bin/node.tar.gz',
      '-C', '/opt/c001/node', '--strip-components=1', config.pins.node.member]);
    assert.ok(c.calls.some((call) => call.options.input === `${config.pins.node.member_sha256}  /opt/c001/node/bin/node\n`));
    const dpkg = c.calls.find((call) => call.argv.includes('dpkg'));
    assert.deepEqual(dpkg.argv.slice(dpkg.argv.indexOf('dpkg')), ['dpkg', '-i', ...['libjansson4', 'libnftnl11', 'libnftables1', 'nftables']
      .map((key) => `/opt/c001/bin/${key}.deb`)]);
    assert.equal(dpkg.options.timeoutMs, 120000);
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('VM staging: wrong Node and nft versions refuse, including prefix near-match', async () => {
  for (const [versions, code] of [[{ nodeVersion: 'v26.13.1' }, 'node_mismatch'],
    [{ nftVersion: 'nftables v1.1.2' }, 'nft_mismatch'], [{ nftVersion: 'nftables v1.1.30' }, 'nft_mismatch']]) {
    const c = { ...context(), pins: [], sources: [] }; c.runner = stagingRunner(c, versions);
    await assert.rejects(prepareVm(c, { ...block, nodes: [] }), (error) => error.code === code);
    assert.equal(c.calls.some((call) => call.argv.includes('configure')), false);
  }
});

test('VM staging: extracted Node member mismatch refuses before cluster configuration', async () => {
  const c = { ...context(), pins: [], sources: [] }, original = stagingRunner(c);
  c.runner = async (file, argv, options) => {
    if (options.input === `${config.pins.node.member_sha256}  /opt/c001/node/bin/node\n`) throw new HarnessError('pin_mismatch', 'node member');
    return original(file, argv, options);
  };
  await assert.rejects(prepareVm(c, { ...block, nodes: [] }), /pin_mismatch: node member/u);
  assert.equal(c.calls.some((call) => call.argv.includes('configure')), false);
});

test('VM CLI: failure prints code and message on one line', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./vm-run.mjs', import.meta.url)), '--invalid'],
    { timeout: 5000, maxBuffer: 65536, encoding: 'utf8' });
  assert.ifError(result.error); assert.equal(result.status, 1);
  assert.match(result.stderr, /^cli: .*--profile calibration\|smoke/u);
  assert.equal(result.stderr.trimEnd().split('\n').length, 1);
});

test('VM failures: one bounded stderr line identifies setup/cell, cause, message and tail', async () => {
  const logs = [], original = console.error;
  console.error = (line) => logs.push(line);
  try {
    for (const setup of [true, false]) {
      const c = context(), error = new HarnessError('subprocess_exit', 'scheduler failed\nlast line');
      error.guest_cause_code = 'watch_error'; error.stderr_tail = 'diagnostic tail';
      await runBlock(block, c, { prepare: async () => { if (setup) throw error; },
        cell: async () => { throw error; }, save: async () => {} });
      const line = logs.at(-1), record = JSON.parse(line);
      assert.ok(line.length <= 4096); assert.equal(line.includes('\n'), false);
      assert.equal(record.id, setup ? 'n100-homogeneous-seed101' : block.cells[0].id);
      assert.equal(record.code, 'subprocess_exit'); assert.equal(record.guest_cause_code, 'watch_error');
      assert.match(record.message, /scheduler failed/); assert.equal(record.stderr_tail, 'diagnostic tail');
    }
    assert.equal(logs.length, 2);
    const error = new HarnessError('big', '\n'.repeat(5000)); error.stderr_tail = '\n'.repeat(5000) + 'TAIL';
    await runBlock(block, context(), { prepare: async () => { throw error; }, save: async () => {} });
    assert.ok(logs.at(-1).length <= 4096); assert.equal(logs.at(-1).includes('\n'), false);
    const bounded = JSON.parse(logs.at(-1));
    assert.equal(bounded.guest_cause_code, null); assert.ok(bounded.stderr_tail.endsWith('TAIL'));
    assert.equal(bounded.code, 'big'); assert.ok(bounded.message.length > 0);
    const exitCode = process.exitCode;
    try { await reportGuestFailure([], new HarnessError('watch_error', 'diagnostic\n' + 'x'.repeat(5000))); }
    finally { process.exitCode = exitCode; }
    assert.match(logs.at(-1), /^watch_error: .*diagnostic/u); assert.ok(logs.at(-1).length < 2100);
    assert.equal(logs.at(-1).includes('\n'), false);
  } finally { console.error = original; }
});

test('VM replica: scheduler failure retains bounded stderr, success omits tail, invalid invocation refuses', async () => {
  for (const failed of [true, false]) {
    const writes = new Map(), error = new HarnessError('subprocess_exit', 'exit 1');
    error.exit_code = 1; error.signal = null; error.stderr_tail = 'x'.repeat(5000) + 'TAIL';
    const run = runReplica(1, '/opt/c001/cells/fake/replica-1.pid', {
      run: async () => {}, clock: { wait: async () => {} },
      start: () => ({ child: { pid: 100 }, done: failed ? Promise.reject(error) : Promise.resolve(), stop() {} }),
      write: async (path, value) => writes.set(path, JSON.parse(value)),
    });
    if (failed) await assert.rejects(run, /subprocess_exit/); else await run;
    const record = writes.get('/opt/c001/cells/fake/replica-1.pid.exit');
    assert.equal(record.code, failed ? 1 : 0);
    if (failed) { assert.equal(record.stderr_tail.length, 2000); assert.ok(record.stderr_tail.endsWith('TAIL')); }
    else assert.equal(Object.hasOwn(record, 'stderr_tail'), false);
  }
  await assert.rejects(runReplica(0, '/invalid'), /invalid replica/);
});
