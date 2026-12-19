// R55 shared VM name builder and delete guard boundaries.
// R48 selection receipts and per-block time files.
// R47 explicit stream phases, fault retention and conformance.
// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
// R38 NO_RESULT development conformance tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, posix } from 'node:path';
import { loadConfig, withEtcdStorage } from './config.mjs';
import { parseArgs, runBlock, deleteVm, saveCell, runProfile } from './vm-run.mjs';
import { launchArgs, clusterArgs, kwokConfig, schedulerConfig, nftRule, holderUid, ETCD_DATA_DIR, EFFECTIVE_CONFIG, VM_NAME_PATTERN } from './vm-config.mjs';
import { prepareEtcdStorage, verifyEtcdStorage, etcdDbBytes } from './etcd-storage.mjs';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { planBlocks } from './plan.mjs';
import { prepareVm, stageSources, stagePins } from './vm-stage.mjs';
import { HarnessError, deadline, writeExclusive, sha256 } from './io.mjs';
import { runReplica, reportGuestFailure } from './guest.mjs';
import { hostContext, HOST_CONTEXT_KEYS } from './host-context.mjs';
const config = await loadConfig();
const armBinaries = Object.entries(config.arm_build.binaries).map(([name, sha256]) => ({ name, sha256, path: `/fixture/${name}` }));
const name = 'tw-c001-0123456789abcdef';
const block = planBlocks(config, 'smoke')[0];
const io = (operation) => deadline(operation, 1000, 'test filesystem');
const startSample = { load1: 20, psi_cpu_some_avg10: 30, psi_io_some_avg10: 2, psi_io_full_avg10: 1, mem_available_GiB: 12 };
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
  return io(() => mkdtemp(resolve(tmpdir(), 'candidate-001-test-')));
}
function context() {
  const calls = [], saved = [];
  let launches = 0;
  const runner = async (file, argv, options) => {
    calls.push({ file, argv, options });
    if (argv[0] === 'launch') launches += 1;
    return { stdout: Buffer.from(argv[0] === 'list' ? JSON.stringify(launches ? [{ name }] : []) : argv.includes('user.tw-c001-owner') ? name.slice(8) : ''), stderr: Buffer.alloc(0), code: 0 };
  };
  return { calls, saved, runner, name, config, armBinaries, sample: async () => ({ ...startSample }), clock: { now: () => 0, wall: () => '2100-01-01T00:00:00.000Z', wait: async () => {} }, end: 172800000,
    directory: '/unused-in-fake', writeBlock: async () => {}, runId: '0123456789abcdef', configHash: 'a'.repeat(64), receiptHash: 'b'.repeat(64), outputs: [] };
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
  assert.match(nftRule(2002, [6443]), /meta skuid 2002 tcp dport \{ 6443 \} drop/);
  assert.equal(holderUid('c001-s4_uuid', 4), 2004);
  assert.throws(() => nftRule(0, [6443]), /UID/);
  assert.throws(() => nftRule(2001, [65536]), /port/);
  assert.throws(() => holderUid('unmapped', 4), /holder/);
  assert.throws(() => holderUid('c001-s4_uuid', 2), /holder/);
  assert.throws(() => launchArgs(config, '../other'), /identity/);
});
test('VM CLI: closed flags; confirmation, missing output and extra arguments refuse', () => {
  assert.equal(parseArgs(['--profile', 'smoke', '--out', 'x']).profile, 'smoke');
  assert.equal(parseArgs(['--profile', 'development', '--out', 'x', '--shard', '0']).profile, 'development');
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
test('VM block-start gate: PSI and memory positive, negative, null and equality boundaries', async () => {
  const { blockStartRefusal } = await import('./host-context.mjs');
  assert.equal(blockStartRefusal(startSample, config.bounds), null);
  assert.equal(blockStartRefusal({ ...startSample, psi_cpu_some_avg10: 0, mem_available_GiB: 64 }, config.bounds), null);
  for (const [key, value] of [['psi_cpu_some_avg10', 30.01], ['psi_cpu_some_avg10', null],
    ['mem_available_GiB', 11.999], ['mem_available_GiB', null]]) {
    assert.match(blockStartRefusal({ ...startSample, [key]: value }, config.bounds), new RegExp(`${key}=${value}`));
  }
  assert.match(blockStartRefusal(startSample, { ...config.bounds, block_start_psi_cpu_some_avg10_max: 29 }), /psi_cpu/);
  assert.match(blockStartRefusal(startSample, { ...config.bounds, block_start_mem_available_min_GiB: 13 }), /mem_available/);
});
test('VM block-start refusal: every planned cell saved with context, no launch or deletion', async () => {
  const directory = await temporary(), c = { ...context(), directory }, logs = [], original = console.error;
  const sample = { ...startSample, psi_cpu_some_avg10: 30.01 }; let samples = 0;
  console.error = (line) => logs.push(JSON.parse(line));
  try {
    const result = await runBlock({ ...block, id: 'refused-block' }, c, {
      sample: async () => { samples += 1; return sample; },
      prepare: async () => assert.fail('no prepare'), cell: async () => assert.fail('no cell'),
    });
    assert.deepEqual(result, { ready: false, reason: 'host_contention' });
    assert.equal(samples, 1); assert.deepEqual(c.calls, []);
    assert.equal(c.outputs.length, block.cells.length);
    for (const [index, row] of c.outputs.entries()) {
      assert.deepEqual(row.cell, block.cells[index]);
      assert.equal(row.status, 'not_run'); assert.equal(row.reason, 'host_contention');
      assert.deepEqual(row.host_context, hostContext(sample, null));
    }
    assert.equal(logs.length, 1); assert.equal(logs[0].id, 'refused-block');
    assert.equal(logs[0].code, 'host_contention'); assert.match(logs[0].message, /psi_cpu_some_avg10=30.01/);
  } finally { console.error = original; await io(() => rm(directory, { recursive: true })); }
});
test('VM profile: refusal resamples and continues to later blocks', async () => {
  const parent = await temporary(), out = resolve(parent, 'run'), c = context();
  const blocks = planBlocks(config, 'calibration'), executed = [], original = console.error;
  let samples = 0; console.error = () => {};
  try {
    const result = await runProfile({ profile: 'calibration', out }, {
      binaries: async () => armBinaries, pins: async () => [], runner: c.runner, clock: c.clock,
      sample: async () => ({ ...startSample, psi_cpu_some_avg10: samples++ === 0 ? 31 : 30 }),
      blockRunner: (planned, ctx) => runBlock(planned, { ...ctx, name }, {
        prepare: async () => {}, cell: async (cellCtx, b, cell) => {
          executed.push(b.seed); await saveCell(cellCtx, b, cell, null, 'not_run', 'fixture');
        },
      }),
    });
    assert.equal(samples, blocks.length); assert.equal(blocks.length, 3);
    const first = result.outputs.filter((row) => row.seed === blocks[0].seed);
    assert.equal(first.length, blocks[0].cells.length);
    assert.ok(first.every((row) => row.reason === 'host_contention' && row.host_context.psi_cpu_some_avg10_start === 31));
    assert.deepEqual([...new Set(executed)], blocks.slice(1).map((b) => b.seed));
    assert.equal(c.calls.filter((call) => call.argv[0] === 'launch').length, blocks.length - 1);
    assert.equal(c.calls.filter((call) => call.argv[0] === 'delete').length, blocks.length - 1);
  } finally { console.error = original; await io(() => rm(parent, { recursive: true })); }
});
test('VM block: one launch retry, setup not_run, no cell retries, poisoned block and wall refusal', async () => {
  const c = context(), base = c.runner; let tries = 0;
  c.runner = async (file, argv, options) => {
    if (argv[0] === 'launch' && ++tries === 1) throw new HarnessError('launch_failed', 'planted');
    return base(file, argv, options);
  };
  const saves = [];
  await runBlock(block, c, { prepare: async () => { throw new HarnessError('pin_mismatch', 'planted'); },
    cell: async () => assert.fail('cell must not run'), save: async (...args) => {
      assert.deepEqual(args[3].host_context, hostContext(startSample, null)); saves.push(args.slice(4));
    } });
  assert.equal(tries, 2); assert.equal(saves.length, 5);
  assert.ok(saves.every(([status, reason]) => status === 'not_run' && reason === 'pin_mismatch'));
  const failed = context(), states = []; let cells = 0;
  await runBlock(block, failed, { prepare: async () => {}, cell: async () => { cells += 1; throw new HarnessError('planted_failure', 'planted'); },
    save: async (...args) => {
      assert.deepEqual(args[3].host_context, hostContext(startSample, null)); states.push(args.slice(4));
    } });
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
    assert.equal(checks.length, c.pins.length + c.sources.length + c.armBinaries.length + 6);
    assert.ok(checks.every((call) => /^[a-f0-9]{64} {2}\/opt\/c001\//u.test(call.options.input)));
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
    const row = await saveCell(c, block, block.run_units[0], null, 'not_run', 'host_unavailable');
    assert.equal(row.authority, 'NO_RESULT'); assert.equal(c.outputs.length, 1);
    assert.deepEqual(Object.keys(row.host_context).sort(), [...HOST_CONTEXT_KEYS].sort());
    await assert.rejects(saveCell(c, block, block.run_units[0], null, 'not_run', 'duplicate'), /EEXIST/);
    await assert.rejects(saveCell({ ...c, signal: AbortSignal.abort() }, block, block.run_units[1], null, 'failed', 'x'), /late cell/);
    const loaded = JSON.parse(await io(() => readFile(resolve(directory, `${block.seed}-${block.cells[0].id}.metrics.json`), 'utf8')));
    assert.equal(loaded.reason, 'host_unavailable');
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('VM output: invalid record refused before writing any file', async () => {
  const directory = await temporary(), c = { ...context(), directory };
  try {
    await assert.rejects(saveCell(c, block, block.run_units[0], { authority: 'RESULT' }, 'not_run', 'host_unavailable'), /cell_contract/);
    assert.deepEqual(await io(() => readdir(directory)), []);
    assert.deepEqual(c.outputs, []);
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('VM profile: pin failure records all planned cells with no VM call; output reuse refuses', async () => {
  const parent = await temporary(), out = resolve(parent, 'run');
  try {
    const result = await runProfile({ profile: 'smoke', out }, { binaries: async () => armBinaries, pins: async () => { throw new HarnessError('pin_mismatch', 'planted'); },
      runner: async () => assert.fail('no incus'), blockRunner: async () => assert.fail('no block'), sample: context().sample });
    assert.equal(result.outputs.length, 5); assert.ok(result.outputs.every((r) => r.status === 'not_run'));
    assert.equal(result.receipt.execution.result_authority, 'NO_RESULT');
    assert.equal(result.outputs[0].receipt_sha256.length, 64);
    assert.ok(result.outputs.every((row) => JSON.stringify(row.host_context) === JSON.stringify(hostContext(startSample, null))));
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
        await writeExclusive(argv.at(-1), JSON.stringify({ schema: 2, code: 'subprocess_output_cap', cause_code: 'ENOENT', detail: 'DELETE delete p code=500 reason=InternalError' }));
        return { stdout: Buffer.alloc(0) };
      }
      return original(file, argv, options);
    };
    await runBlock({ ...block, cells: block.cells.slice(0, 1), run_units: block.run_units.slice(0, 1) }, c, { prepare: async () => {} });
    assert.equal(c.outputs[0].status, 'failed'); // started cell: bound code no longer maps to not_run
    assert.equal(c.outputs[0].reason, 'subprocess_output_cap');
    assert.equal(JSON.parse(logs[0]).stderr_tail, 'guest diagnostic tail');
    assert.equal(JSON.parse(logs[0]).guest_cause_code, 'ENOENT');
    assert.equal(c.calls.at(-1).argv[0], 'delete');
  } finally { console.error = originalError; await io(() => rm(directory, { recursive: true })); }
});

function addStagingDirectories(dirs, command) {
  for (const path of command.slice(2)) {
    let current = path;
    for (let parent = 0; parent < 16 && current !== '/'; parent += 1) {
      dirs.add(current); current = posix.dirname(current);
    }
  }
}

function stagingVersion(argv, command, nodeVersion, nftVersion) {
  if (argv.includes('volatile.base_image')) return config.vm.image_fingerprint;
  if (command[0] === '/opt/c001/node/bin/node' && command[1] === '--version') return nodeVersion;
  if (command[0] === 'nft' && command[1] === '--version') return nftVersion;
  return '';
}

function stagingRunner(c, { nodeVersion = config.pins.node.version, nftVersion = 'nftables v1.1.3 (Commodore Bullmoose)' } = {}) {
  const dirs = new Set(['/']);
  return async (file, argv, options) => {
    c.calls.push({ file, argv, options });
    const cwd = argv.indexOf('--cwd'), command = argv.slice(argv.indexOf('--') + 1);
    if (cwd >= 0 && !dirs.has(argv[cwd + 1])) {
      const error = new HarnessError('subprocess_exit', 'cwd does not exist'); error.exit_code = 127; throw error;
    }
    if (argv[0] === 'exec' && command[0] === 'mkdir') addStagingDirectories(dirs, command);
    return { stdout: Buffer.from(stagingVersion(argv, command, nodeVersion, nftVersion)) };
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

test('VM failure record: schema 2 and bounded detail accepted; old or malformed records rejected', async () => {
  const { raiseGuestFailure } = await import('./vm-run.mjs');
  const parent = await temporary();
  try {
    const valid = { schema: 2, code: 'replay_api', cause_code: null, detail: 'd'.repeat(1024) };
    for (const [i, record] of [valid, { ...valid, detail: null }, { ...valid, schema: 1 },
      { ...valid, detail: 'd'.repeat(1025) }, { ...valid, extra: true }, { ...valid, cause_code: 5 }].entries()) {
      const directory = resolve(parent, String(i)); await io(() => mkdir(directory));
      const c = { ...context(), runner: async (_file, argv) => {
        await writeExclusive(argv.at(-1), JSON.stringify(record)); return { stdout: Buffer.alloc(0) };
      } };
      await assert.rejects(raiseGuestFailure(c, block.cells[0], directory, new Error('wrapper')), (error) => {
        assert.equal(error.code, i < 2 ? 'replay_api' : 'guest_failure_invalid');
        if (i < 2) assert.equal(error.detail, record.detail); return true;
      });
    }
  } finally { await io(() => rm(parent, { recursive: true })); }
});

function failedAuditFixture() {
  const record = (id, extra = {}) => ({ auditID: id, verb: 'create', objectRef: { resource: 'pods' }, responseStatus: { code: 201 }, ...extra });
  const events = [record('server-error', { responseStatus: { code: 500 } }),
    ...['create', 'update', 'patch', 'delete'].map((verb) => record(`lease-${verb}`, { verb,
      objectRef: { resource: 'leases', namespace: 'kube-system' } })),
    ...Array.from({ length: 3000 }, (_, i) => record(`other-${i}`))];
  return { events, raw: events.map((event) => JSON.stringify(event)).join('\n') + '\n' };
}

test('VM failed-cell evidence: raw pulled, selection retained in file order, tails fail without masking cause', { timeout: 10000 }, async () => {
  const { gunzipSync } = await import('node:zlib');
  const directory = await temporary(), c = { ...context(), directory }, fixture = failedAuditFixture();
  const originalLog = console.error, logs = []; console.error = (line) => logs.push(line);
  let pulled = false, removed = false;
  try {
    await io(() => mkdir(resolve(directory, 'cells')));
    const base = c.runner;
    c.runner = async (file, argv, options) => {
      if (argv.includes('cell')) throw new HarnessError('subprocess_exit', 'original failure');
      if (argv.includes('stat')) return { stdout: Buffer.from(String(Buffer.byteLength(fixture.raw))) };
      if (argv[0] === 'file' && argv[1] === 'pull') {
        if (argv[2].endsWith('raw.jsonl')) { pulled = true; await writeExclusive(argv.at(-1), fixture.raw); }
        else await writeExclusive(argv.at(-1), JSON.stringify(argv[2].endsWith('replay.json') ? { etcd_slow_apply_count: 7, etcd_db_bytes: 8192, etcd_storage: 'tmpfs' }
          : { schema: 2, code: 'replay_api', cause_code: null, detail: 'POST pod p code=500 reason=InternalError' }));
        return { stdout: Buffer.alloc(0) };
      }
      if (argv.includes('remove-raw')) { removed = true; return { stdout: Buffer.alloc(0) }; }
      if (argv.includes('tail')) {
        if (argv.at(-1).endsWith('etcd.log')) throw new HarnessError('subprocess_timeout', 'tail deadline');
        return { stdout: Buffer.from([0x61, 0xff]) };
      }
      return base(file, argv, options);
    };
    await runBlock({ ...block, cells: block.cells.slice(0, 1), run_units: block.run_units.slice(0, 1) }, c, { prepare: async () => {} });
    const cellDir = resolve(directory, 'cells', `${block.seed}-${block.cells[0].id}`);
    const retained = gunzipSync(await io(() => readFile(resolve(cellDir, 'failure-audit.jsonl.gz')))).toString('utf8');
    const expected = [...fixture.events.slice(0, 5), ...fixture.events.slice(-2000)].map(JSON.stringify).join('\n') + '\n';
    assert.equal(retained, expected); assert.equal(pulled, true); assert.equal(removed, true);
    await assert.rejects(io(() => readFile(resolve(cellDir, 'raw.jsonl'))), { code: 'ENOENT' });
    const guest = JSON.parse(await io(() => readFile(resolve(cellDir, 'guest-logs.json'), 'utf8')));
    assert.equal(guest.schema, 1); assert.equal(guest.kube_apiserver_tail, 'a\ufffd'); assert.equal(guest.etcd_tail, null);
    assert.ok(guest.evidence_errors.includes('etcd_tail:subprocess_timeout'));
    assert.equal(c.outputs[0].reason, 'replay_api'); assert.equal(c.outputs[0].status, 'failed');
    assert.equal(c.outputs[0].host_context.etcd_slow_apply_count, 7);
    assert.equal(c.outputs[0].host_context.etcd_db_bytes, 8192); assert.equal(c.outputs[0].host_context.etcd_storage, 'tmpfs');
    assert.match(JSON.parse(logs[0]).detail, /reason=InternalError/);
  } finally { console.error = originalLog; await io(() => rm(directory, { recursive: true })); }
});

test('VM host context: load/PSI allow-list, missing files and malformed numbers become null', async () => {
  const { parseHostSample, sampleHost, hostContext, HOST_CONTEXT_KEYS } = await import('./host-context.mjs');
  const cpu = 'some avg10=17.46 avg60=22.11 avg300=20.28 total=123\n';
  const ioPressure = 'some avg10=18.00 avg60=20.11 avg300=9.28 total=12\nfull avg10=6.70 avg60=4.11 avg300=2.28 total=3\n';
  const start = parseHostSample('37.23 35.00 34.00 1/32 123\n', cpu, ioPressure);
  assert.deepEqual(start, { load1: 37.23, psi_cpu_some_avg10: 17.46, psi_io_some_avg10: 18, psi_io_full_avg10: 6.7, mem_available_GiB: null });
  const absent = await sampleHost(async (_path, cap, timeoutMs) => {
    assert.equal(cap, 4096); assert.equal(timeoutMs, 1000); throw new Error('missing');
  });
  assert.ok(Object.values(absent).every((value) => value === null));
  for (const value of ['NaN', 'Infinity', '-1', '1garbage', '1e999', '1e2', '']) {
    const sample = parseHostSample(`${value} rest`, cpu.replace('17.46', value), ioPressure.replace('18.00', value).replace('6.70', value));
    assert.ok(Object.values(sample).every((number) => number === null));
  }
  const record = hostContext(start, absent, 0);
  assert.deepEqual(Object.keys(record).sort(), [...HOST_CONTEXT_KEYS].sort());
  assert.equal(record.load1_start, 37.23); assert.equal(record.load1_end, null);
  assert.equal(record.etcd_slow_apply_count, 0);
});

test('VM host memory: bounded meminfo reads, valid, missing and garbage MemAvailable', async () => {
  const { sampleHost, parseHostSample } = await import('./host-context.mjs');
  for (const [meminfo, expected] of [['MemTotal: 99999999 kB\nMemAvailable:   12582912 kB\n', 12],
    ['MemAvailable: 13107200 kB\n', 12.5], ['MemAvailable: 0 kB\n', 0],
    ['MemTotal: 12582912 kB\n', null], ['MemAvailable: garbage kB\n', null],
    ['MemAvailable: 12 GiB\n', null], ['MemAvailable: -1 kB\n', null],
    ['MemAvailable: 1.5 kB\n', null], ['MemAvailable: 12 kB garbage\n', null]]) {
    const paths = [];
    const sample = await sampleHost(async (path, cap, timeoutMs) => {
      paths.push(path); assert.equal(cap, 4096); assert.equal(timeoutMs, 1000);
      return Buffer.from(path === '/proc/meminfo' ? meminfo : '');
    });
    assert.equal(paths.length, 4); assert.equal(paths.at(-1), '/proc/meminfo');
    assert.equal(sample.mem_available_GiB, expected);
    assert.equal(parseHostSample(null, null, null, meminfo).mem_available_GiB, expected);
    const context = hostContext(sample, sample);
    assert.equal(context.mem_available_GiB_start, expected); assert.equal(context.mem_available_GiB_end, expected);
  }
});

test('VM etcd context: appended range only, missing, rotated and over-cap logs return null', async () => {
  const { etcdOffset, slowApplyCount } = await import('./host-context.mjs');
  const { appendFile, truncate } = await import('node:fs/promises');
  const directory = await temporary(), path = resolve(directory, 'etcd.log');
  const slow = '{"msg":"apply request took too long"}\n';
  try {
    assert.equal(await etcdOffset(path), null); assert.equal(await slowApplyCount(null, path), null);
    await writeExclusive(path, slow); const offset = await etcdOffset(path);
    assert.equal(await slowApplyCount(offset, path), 0);
    await io(() => appendFile(path, slow + 'ordinary\n' + slow));
    assert.equal(await slowApplyCount(offset, path), 2);
    await io(() => truncate(path, offset - 1)); assert.equal(await slowApplyCount(offset, path), null);
    await io(() => truncate(path, offset + 67108865)); assert.equal(await slowApplyCount(offset, path), null);
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('VM guest failure writer: schema 2 preserves and bounds API and https detail', async () => {
  const original = console.error, exitCode = process.exitCode, writes = [];
  console.error = () => {};
  try {
    for (const detail of ['DELETE delete p code=500 reason=InternalError', 'x'.repeat(1025), null]) {
      const error = new HarnessError('replay_api', 'failed'); error.detail = detail;
      await reportGuestFailure(['cell', '/opt/c001/traces/fixture.json'], error,
        { write: async (path, value) => writes.push({ path, record: JSON.parse(value) }) });
      const value = writes.at(-1); assert.equal(value.path, '/opt/c001/failure-fixture.json');
      assert.deepEqual(Object.keys(value.record), ['schema', 'code', 'cause_code', 'detail']);
      assert.equal(value.record.schema, 2); assert.equal(value.record.detail, detail?.slice(0, 1024) ?? null);
    }
  } finally { console.error = original; process.exitCode = exitCode; }
});

test('VM collection: raw metadata binds compressed lease excerpt before host/guest cleanup', async () => {
  const { collectCell } = await import('./vm-run.mjs');
  const { removeCellRaw } = await import('./evidence.mjs');
  const { sha256 } = await import('./io.mjs');
  const directory = await temporary(), c = { ...context(), arm: 'A0' }, cell = block.cells[0]; let removed = false;
  const fixture = await readFile(new URL('./fixtures/audit-probe-sample.jsonl', import.meta.url), { signal: AbortSignal.timeout(1000) });
  c.runner = async (_file, argv) => {
    if (argv[0] === 'file') await writeExclusive(argv.at(-1), argv[2].endsWith('raw.jsonl') ? fixture : '{}');
    if (argv.includes('remove-raw')) removed = true;
    return { stdout: Buffer.alloc(0) };
  };
  try {
    const value = await collectCell(c, cell, directory); assert.equal(value.leaseFault, false);
    const metadata = JSON.parse(await readFile(resolve(directory, 'raw-segment.json'), { signal: AbortSignal.timeout(1000) }));
    assert.equal(metadata.sha256, sha256(fixture)); assert.equal(metadata.bytes, fixture.length);
    const compressed = await readFile(resolve(directory, 'leases.jsonl.gz'), { signal: AbortSignal.timeout(1000) });
    assert.equal(metadata.lease_excerpt_sha256, sha256(compressed)); assert.equal(metadata.lease_excerpt_lines, 2);
    await removeCellRaw(c, cell, directory); assert.equal(removed, true);
    await assert.rejects(readFile(resolve(directory, 'raw.jsonl'), { signal: AbortSignal.timeout(1000) }), { code: 'ENOENT' });
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('VM failure excerpts: category caps, auditID deduplication and last-2000 boundary', { timeout: 10000 }, async () => {
  const { failureExcerpt } = await import('./evidence.mjs');
  const { gunzipSync } = await import('node:zlib');
  const directory = await temporary(), raw = resolve(directory, 'raw'), target = resolve(directory, 'excerpt.gz');
  try {
    const record = (auditID, resource, verb, code) => ({ auditID, objectRef: { resource, namespace: 'other' }, verb, responseStatus: { code } });
    const errors = Array.from({ length: 2001 }, (_, i) => record(`error-${i}`, 'pods', 'create', 500));
    const leases = Array.from({ length: 20001 }, (_, i) => record(`lease-${i}`, 'leases', 'update', 200));
    const ordinary = Array.from({ length: 2000 }, (_, i) => record(`tail-${i}`, 'pods', 'get', 200));
    const events = [errors[0], ...errors, leases[0], ...leases, ...ordinary];
    await writeExclusive(raw, events.map(JSON.stringify).join('\n') + '\n');
    await failureExcerpt(raw, target, 67108864);
    const retained = gunzipSync(await readFile(target, { signal: AbortSignal.timeout(1000) })).toString().trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(retained.map((event) => event.auditID), [...errors.slice(0, 2000), ...leases.slice(0, 20000), ...ordinary].map((event) => event.auditID));
    assert.equal(new Set(retained.map((event) => event.auditID)).size, 24000);
    await assert.rejects(failureExcerpt(raw, resolve(directory, 'tiny.gz'), 1), /audit_cap/);
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('VM lease cap: bounds.lease_writes_count plus one lease events save harness_fault and failure evidence without masking reason', { timeout: 20000 }, async () => {
  const { writeFile } = await import('node:fs/promises');
  const directory = await temporary(), c = { ...context(), directory };
  const sample = (await readFile(new URL('./fixtures/audit-probe-sample.jsonl', import.meta.url),
    { encoding: 'utf8', signal: AbortSignal.timeout(1000) })).trimEnd().split('\n').map(JSON.parse)[2];
  const raw = Array.from({ length: config.bounds.lease_writes_count + 1 }, (_, i) => JSON.stringify({ ...sample, auditID: `lease-${i}` })).join('\n') + '\n';
  const cpu = [{ pid: 1, start_ticks: '1', cpu_s: 0 }];
  const replay = { placements: {}, created_names: [], start_timestamp: '2026-11-19T11:40:23Z',
    end_timestamp: '2026-11-19T11:41:23Z', before: cpu, after: cpu, cpu_tick_s: 0,
    send_lag_p99_ms: 0, replay_lag: false, audit_offset: 0, etcd_slow_apply_count: 10, etcd_db_bytes: 0, etcd_storage: 'disk' };
  let removed = false; const base = c.runner;
  c.runner = async (file, argv, options) => {
    if (argv[0] === 'file' && argv[1] === 'pull') {
      await io(() => writeFile(argv.at(-1), argv[2].endsWith('raw.jsonl') ? raw : JSON.stringify(replay)));
      return { stdout: Buffer.alloc(0) };
    }
    if (argv.includes('stat')) return { stdout: Buffer.from(String(Buffer.byteLength(raw))) };
    if (argv.includes('tail')) throw new HarnessError('subprocess_timeout', 'tail deadline');
    if (argv.includes('remove-raw')) removed = true;
    return base(file, argv, options);
  };
  try {
    await io(() => mkdir(resolve(directory, 'cells')));
    await runBlock({ ...block, cells: block.cells.slice(0, 1), run_units: block.run_units.slice(0, 1) }, c, { prepare: async () => {} });
    const row = c.outputs[0], cellDir = resolve(directory, 'cells', `${block.seed}-${block.cells[0].id}`);
    assert.equal(row.status, 'harness_fault'); assert.equal(row.reason, 'lease_excerpt_cap');
    assert.ok(row.metrics.faults.includes('lease_excerpt_cap')); assert.equal(row.host_context.etcd_slow_apply_count, 10);
    assert.equal(row.host_context.etcd_db_bytes, 0); assert.equal(row.host_context.etcd_storage, 'disk');
    assert.equal(removed, true); await assert.rejects(readFile(resolve(cellDir, 'raw.jsonl'), { signal: AbortSignal.timeout(1000) }), { code: 'ENOENT' });
    const files = await io(() => readdir(cellDir)); assert.ok(files.includes('failure-audit.jsonl.gz')); assert.ok(!files.includes('leases.jsonl.gz'));
    const logs = JSON.parse(await readFile(resolve(cellDir, 'guest-logs.json'), { signal: AbortSignal.timeout(1000) }));
    assert.ok(logs.evidence_errors.includes('etcd_tail:subprocess_timeout'));
  } finally { await io(() => rm(directory, { recursive: true })); }
});

function storageFixture({ filesystem = 'tmpfs', pids = ['42'], args = [`--data-dir=${ETCD_DATA_DIR}`], entries = null } = {}) {
  const calls = [];
  return { calls,
    run: async (file, argv, options) => {
      calls.push({ file, argv, options });
      assert.ok(options.timeoutMs > 0);
      return { stdout: Buffer.from(file === 'findmnt' ? `${filesystem}\n` : '') };
    },
    open: async (path) => {
      assert.equal(path, '/proc'); let index = 0;
      return { read: async () => index < (entries ?? pids.length)
        ? { name: pids[index++] ?? 'non-pid' } : null, close: async () => {} };
    },
    read: async (path, cap, timeoutMs) => {
      assert.ok(cap <= 65536); assert.equal(timeoutMs, 1000);
      if (/^\/proc\/[1-9][0-9]*\/comm$/u.test(path)) return Buffer.from('etcd\n');
      assert.equal(path, `/proc/${pids[0]}/cmdline`);
      return Buffer.from(['etcd', ...args, ''].join('\0'));
    },
  };
}

test('VM CLI: storage override binds effective config, receipt and every cell without changing workload', async () => {
  const parent = await temporary(), results = [];
  try {
    for (const storage of [undefined, 'disk', 'tmpfs']) {
      const options = parseArgs(['--profile', 'smoke', '--out', resolve(parent, storage ?? 'default'),
        ...(storage ? ['--etcd-storage', storage] : [])]);
      if (storage) assert.equal(options.etcdStorage, storage);
      results.push(await runProfile(options, { binaries: async () => armBinaries, pins: async (effective) => {
        assert.equal(effective.cluster.etcd_storage, storage ?? 'tmpfs'); throw new HarnessError('pin_mismatch', 'fixture');
      }, runner: async () => assert.fail('no VM') }));
      const { receipt, outputs } = results.at(-1);
      assert.equal(receipt.etcd_storage, storage ?? 'tmpfs');
      assert.equal(receipt.config_sha256, sha256(canonicalJson(withEtcdStorage(config, storage))));
      assert.ok(outputs.every((row) => row.config_sha256 === receipt.config_sha256 && row.receipt_sha256 === sha256(canonicalJson(receipt))));
      const stored = JSON.parse(await io(() => readFile(resolve(options.out, 'execution-receipt.json'), 'utf8')));
      assert.deepEqual(stored, receipt);
    }
    assert.notEqual(results[0].receipt.config_sha256, results[1].receipt.config_sha256);
    assert.equal(results[0].receipt.config_sha256, results[2].receipt.config_sha256);
    assert.deepEqual(results[0].outputs.map((row) => row.cell), results[2].outputs.map((row) => row.cell));
    for (const suffix of [['--etcd-storage'], ['--etcd-storage', 'other'], ['--etcd-storage', 'tmpfs', 'extra']]) {
      assert.throws(() => parseArgs(['--profile', 'smoke', '--out', 'x', ...suffix]), /cli/);
    }
  } finally { await io(() => rm(parent, { recursive: true })); }
});

test('VM storage plan: tmpfs mount precedes create; filesystem and process checks follow ready; disk never mounts', async () => {
  const parent = await temporary();
  try {
    for (const storage of ['tmpfs', 'disk']) {
      const directory = resolve(parent, storage); await io(() => mkdir(directory));
      const c = { ...context(), directory, config: withEtcdStorage(config, storage), pins: [], sources: [] };
      const original = stagingRunner(c), fixture = storageFixture({ filesystem: storage === 'tmpfs' ? 'tmpfs' : 'ext4' });
      const run = async (file, argv, options) => { c.calls.push({ file, argv, options }); return fixture.run(file, argv, options); };
      c.runner = async (file, argv, options) => {
        const result = await original(file, argv, options);
        if (argv.includes('storage-prepare')) await prepareEtcdStorage(c.config, run);
        if (argv.includes('storage-verify')) await verifyEtcdStorage(c.config, { ...fixture, run });
        return result;
      };
      await prepareVm(c, { ...block, nodes: [] });
      const create = c.calls.findIndex((call) => call.argv.includes('/opt/c001/bin/kwokctl'));
      const mount = c.calls.findIndex((call) => call.file === 'mount');
      const finds = c.calls.flatMap((call, index) => call.file === 'findmnt' ? [index] : []);
      assert.ok(create >= 0); assert.ok(c.calls[create].argv.includes('--wait'));
      assert.ok(finds.at(-1) > create);
      assert.equal(c.calls[create + 1].argv.at(-1), 'storage-verify');
      if (storage === 'tmpfs') {
        assert.ok(mount >= 0 && mount < finds[0] && finds[0] < create);
        assert.deepEqual(c.calls[mount].argv, ['-t', 'tmpfs', '-o', 'size=3072m,mode=0700', 'tmpfs', ETCD_DATA_DIR]);
      } else { assert.equal(mount, -1); assert.equal(finds.length, 1); }
      const staged = JSON.parse(await io(() => readFile(resolve(directory, `${name}-effective-config.json`), 'utf8')));
      assert.deepEqual(staged, c.config);
      assert.ok(c.calls.some((call) => call.options.input === `${sha256(canonicalJson(c.config))}  ${EFFECTIVE_CONFIG}\n`));
    }
  } finally { await io(() => rm(parent, { recursive: true })); }
});

test('VM storage mismatch: missing mount, wrong directory, zero/multiple processes and failed reads refuse', async () => {
  const tmpfs = withEtcdStorage(config, 'tmpfs');
  await assert.rejects(prepareEtcdStorage(tmpfs, storageFixture({ filesystem: 'ext4' }).run), { code: 'etcd_storage_mismatch' });
  const unavailable = storageFixture().run;
  await assert.rejects(prepareEtcdStorage(tmpfs, async (file, ...args) => {
    if (file === 'findmnt') throw new HarnessError('subprocess_exit', 'findmnt failed');
    return unavailable(file, ...args);
  }), { code: 'etcd_storage_mismatch' });
  for (const options of [{ filesystem: 'ext4' }, { filesystem: '' }, { filesystem: 'tmpfs\next4' },
    { pids: [] }, { pids: ['42', '43'] }, { args: ['--data-dir=/other'] }, { args: [] },
    { args: [`--data-dir=${ETCD_DATA_DIR}`, '--data-dir=/other'] }, { args: ['--data-dir', ETCD_DATA_DIR] }]) {
    await assert.rejects(verifyEtcdStorage(tmpfs, storageFixture(options)), { code: 'etcd_storage_mismatch' });
  }
  const disk = withEtcdStorage(config, 'disk');
  await assert.rejects(verifyEtcdStorage(disk, storageFixture()), { code: 'etcd_storage_mismatch' });
  for (const key of ['run', 'read', 'open']) {
    const fixture = storageFixture(); fixture[key] = async () => { throw Object.assign(new Error('fixture'), { code: 'EACCES' }); };
    await assert.rejects(verifyEtcdStorage(tmpfs, fixture), { code: 'etcd_storage_mismatch' });
  }
  for (const filesystem of ['ext4', 'xfs']) await verifyEtcdStorage(disk, storageFixture({ filesystem }));
  await verifyEtcdStorage(tmpfs, storageFixture());
});

test('VM storage process scan: 65536-read cap, last EOF boundary and transient process exit', async () => {
  const tmpfs = withEtcdStorage(config, 'tmpfs');
  await verifyEtcdStorage(tmpfs, storageFixture({ entries: 65535 }));
  await assert.rejects(verifyEtcdStorage(tmpfs, storageFixture({ entries: 65536 })), { code: 'etcd_storage_mismatch' });
  const fixture = storageFixture({ pids: ['1', '42'] }), read = fixture.read;
  fixture.read = async (path, ...bounds) => {
    if (path === '/proc/1/comm') throw Object.assign(new Error('exited'), { code: 'ENOENT' });
    if (path.endsWith('/cmdline')) return Buffer.from(`etcd\0--data-dir=${ETCD_DATA_DIR}\0`);
    return read(path, ...bounds);
  };
  await verifyEtcdStorage(tmpfs, fixture);
});

test('VM storage setup failure: guest mismatch code survives wrapper and prevents cells', async () => {
  const directory = await temporary(), c = { ...context(), directory, pins: [], sources: [] }, base = stagingRunner(context());
  const lifecycle = c.runner;
  const original = console.error; console.error = () => {};
  try {
    c.runner = async (file, argv, options) => {
      if (argv[0] === 'exec' && argv.at(-1) === 'storage-verify') {
        const error = new HarnessError('subprocess_exit', 'guest failed'); error.stderr_tail = 'etcd_storage_mismatch: wrong filesystem\n'; throw error;
      }
      if (argv[0] === 'exec' || argv[0] === 'file' || (argv[0] === 'config' && argv.includes('volatile.base_image'))) return base(file, argv, options);
      return lifecycle(file, argv, options);
    };
    const saved = [];
    const outcome = await runBlock(block, c, { cell: async () => assert.fail('setup failed'), save: async (...args) => saved.push(args.slice(4)) });
    assert.equal(outcome.reason, 'etcd_storage_mismatch'); assert.equal(saved.length, block.cells.length);
    assert.ok(saved.every(([status, reason]) => status === 'not_run' && reason === 'etcd_storage_mismatch'));
    assert.ok(c.calls.some((call) => call.argv[0] === 'delete'));
  } finally { console.error = original; await io(() => rm(directory, { recursive: true })); }
});

test('VM etcd diagnostics: bounded db stat, absent files and malformed replay fields are null-safe', async () => {
  const { hostContext } = await import('./host-context.mjs');
  for (const size of [0, 8192, Number.MAX_SAFE_INTEGER]) {
    assert.equal(await etcdDbBytes(async (path) => {
      assert.equal(path, `${ETCD_DATA_DIR}/member/snap/db`); return { size, isFile: () => true };
    }), size);
  }
  assert.equal(await etcdDbBytes(async () => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); }), null);
  assert.equal(await etcdDbBytes(async () => ({ size: 1, isFile: () => false })), null);
  for (const value of [-1, .5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await etcdDbBytes(async () => ({ size: value, isFile: () => true })), null);
    assert.equal(hostContext(null, null, null, { etcd_db_bytes: value, etcd_storage: 'invalid' }).etcd_db_bytes, null);
  }
  for (const replay of [undefined, null, {}, { etcd_db_bytes: 1, etcd_storage: 'invalid' }]) {
    assert.equal(hostContext(null, null, null, replay).etcd_storage, null);
  }
  assert.deepEqual([hostContext(null, null, 0).etcd_db_bytes, hostContext(null, null, 0).etcd_storage], [null, null]);
});

test('VM tmpfs ENOSPC before cell start: cell remains not_run with and without guest cause wrapper', async () => {
  const original = console.error; console.error = () => {};
  try {
    for (const wrapped of [false, true]) {
      const error = new HarnessError(wrapped ? 'replay_api' : 'ENOSPC', 'tmpfs full');
      if (wrapped) error.guest_cause_code = 'ENOSPC';
      const saved = [];
      await runBlock(block, { ...context(), config: withEtcdStorage(config, 'tmpfs') }, { prepare: async () => {},
        cell: async () => { throw error; }, save: async (...args) => saved.push(args.slice(4)) });
      assert.deepEqual(saved[0], ['not_run', wrapped ? 'replay_api' : 'ENOSPC']);
    }
  } finally { console.error = original; }
});

test('VM cell: bound code is not_run before the cell starts and failed once it started', async () => {
  const original = console.error; console.error = () => {};
  const directory = await temporary();
  try {
    for (const started of [false, true]) {
      const saved = [];
      await runBlock(block, context(), { prepare: async () => {},
        cell: async (ctx) => {
          ctx.diagnostic.started = started; ctx.diagnostic.directory = directory;
          throw new HarnessError('audit_cap', 'audit cap');
        },
        save: async (...args) => saved.push(args.slice(4)) });
      assert.deepEqual(saved[0], [started ? 'failed' : 'not_run', 'audit_cap']);
    }
  } finally { console.error = original; await io(() => rm(directory, { recursive: true })); }
});

test('VM storage: default and disk preserve base workload bytes, cell order and cluster arguments', async () => {
  const { generateTrace } = await import('./trace.mjs');
  const base = structuredClone(config);
  delete base.cluster.etcd_storage; delete base.bounds.etcd_tmpfs_MiB;
  delete base.bounds.block_start_psi_cpu_some_avg10_max; delete base.bounds.block_start_mem_available_min_GiB;
  const disk = withEtcdStorage(config, 'disk');
  for (const profile of ['calibration', 'smoke']) {
    const blocks = planBlocks(config, profile);
    assert.deepEqual(blocks, planBlocks(base, profile)); assert.deepEqual(blocks, planBlocks(disk, profile));
    for (const block of blocks) {
      for (const cell of [block.cells[0], block.cells.at(-1)]) {
        const expected = generateTrace(base, cell, block.seed, 'development').json;
        assert.equal(generateTrace(config, cell, block.seed, 'development').json, expected);
        assert.equal(generateTrace(disk, cell, block.seed, 'development').json, expected);
      }
    }
  }
  assert.deepEqual(clusterArgs(config), clusterArgs(base)); assert.deepEqual(clusterArgs(disk), clusterArgs(base));
});

test('R38 binary mismatch: every cell not_run and no VM call', async () => {
  const parent = await temporary();
  try {
    for (const message of ['missing', 'hash differs']) {
      const calls = [];
      const result = await runProfile({ profile: 'smoke', out: resolve(parent, message.replace(' ', '-')) }, {
        binaries: async () => { throw new HarnessError('arm_binary_mismatch', message); },
        pins: async () => assert.fail('no download after mismatch'), sample: context().sample,
        runner: async (...args) => { calls.push(args); assert.fail('no VM call'); }, blockRunner: async () => assert.fail('no block') });
      assert.equal(calls.length, 0); assert.equal(result.outputs.length, block.cells.length);
      assert.ok(result.outputs.every((row) => row.arm === 'A0' && row.status === 'not_run' && row.reason === 'arm_binary_mismatch'));
    }
  } finally { await io(() => rm(parent, { recursive: true })); }
});

function armCounterRecord(role, index, arm = 'A1') {
  const zeros = (keys) => Object.fromEntries(keys.map((key) => [key, 0]));
  const fields = {
    replica: [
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
    ],
    agent: [
      'core', 'protocol_faults', 'peer_rebinds', 'offers_sent', 'offers_undeliverable', 'accepts_stale',
      'pod_bound_foreign', 'node_changes_ignored', 'owner_releases', 'context_accepted', 'context_refused', 'reports_sent',
      'reports_deferred'
    ],
    aggregator: [
      'core', 'protocol_faults', 'peer_rebinds', 'observed', 'ignored', 'codes_sent',
      'codes_denied', 'codes_undeliverable'
    ],
  };
  const body = zeros(fields[role]);
  body.protocol_faults = {};
  const bind = () => zeros(['Accepted', 'APIRejected', 'AmbiguousElsewhere', 'AmbiguousUnbound', 'AmbiguousParked']);
  const cores = { replica: bind(), agent: { AgentRejects: {}, ...zeros(['OfferCancels', 'OfferExpiries', 'Offers', 'Accepts']) },
    aggregator: Object.fromEntries(['ReplicaToAggregator', 'AgentToAggregator', 'AggregatorToAgent'].map((key) => [key, zeros(['Count', 'Bytes'])])) };
  body.core = cores[role];
  if (role === 'replica') { body.bind = bind(); body.rehash_log = []; }
  return { schema: 'c001.arm-counters.v1', command: `c001-${role}`, arm, index,
    start: { informers_synced_at: role === 'aggregator' ? null : '2100-01-01T00:00:00Z', peers_closed_at_start: 0 },
    stop: { reason: 'requested-stop', at: '2100-01-01T00:01:00Z' }, role: body,
    api: role === 'aggregator' ? null : Object.fromEntries(['Get', 'List', 'Watch', 'Create', 'Update', 'Other'].map((key) => [key, zeros(['Requests', 'RequestBytes', 'ResponseBytes'])])),
    informers: role === 'aggregator' ? {} : Object.fromEntries(['nodes', 'leases', 'pods'].map((key) => [key, zeros(['IgnoredNodes', 'RefusedNodes', 'UnsupportedPods', 'SkippedLeases'])])), wire: {},
    executor: zeros(['events', 'queue_max', 'producer_waits', 'jobs', 'not_leading_drops', 'rpc_stale', 'admit_transport', 'release_undeliverable']) };
}

test('R38 counters: readiness faults and closed schema, malformed, oversized or absent files', async () => {
  const { validateArmCounters, collectCounters } = await import('./vm-run.mjs');
  const unit = { role: 'agent', index: 0 }, start = '2100-01-01T00:00:00Z';
  assert.equal(validateArmCounters(armCounterRecord('agent', 0), unit, 'A1', config, start, 2).index, 0);
  for (const fields of [{ peers_closed_at_start: 1 }, { informers_synced_at: '2100-01-01T00:00:00.001Z' }, { informers_synced_at: '2100-01-01T00:00:00.000000001Z' }]) {
    const record = armCounterRecord('agent', 0); Object.assign(record.start, fields);
    assert.throws(() => validateArmCounters(record, unit, 'A1', config, start, 2), { code: 'arm_start_late' });
  }
  for (const record of [{}, { ...armCounterRecord('agent', 0), extra: 1 }, { ...armCounterRecord('agent', 0), index: 1 }]) {
    assert.throws(() => validateArmCounters(record, unit, 'A1', config, start, 2), { code: 'counters_missing' });
  }
  const directory = await temporary();
  try {
    const c = { ...context(), arm: 'A1' };
    for (const content of [null, '{}', 'x'.repeat(config.arm.counters_max_bytes + 1)]) {
      c.runner = async (_file, argv) => {
        if (argv[0] === 'file' && content === null) throw new HarnessError('missing', 'fixture missing');
        if (argv[0] === 'file') await writeExclusive(argv.at(-1), content);
        return { stdout: Buffer.alloc(0) };
      };
      const target = resolve(directory, String(content?.length ?? 0)); await io(() => mkdir(target));
      await assert.rejects(collectCounters(c, block.cells[0], target, { cell_start: start }), { code: 'counters_missing' });
    }
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('R38 counters pull: each role file has SHA256 guest read-back', async () => {
  const { collectCounters } = await import('./vm-run.mjs');
  const directory = await temporary(), c = { ...context(), arm: 'A4' }, calls = [];
  c.runner = async (_file, argv, options) => {
    calls.push({ argv, options });
    if (argv[0] === 'file') {
      const match = argv[2].match(/counters-(replica|agent|aggregator)-([0-4])\.json$/u);
      await writeExclusive(argv.at(-1), JSON.stringify(armCounterRecord(match[1], Number(match[2]) - Number(match[1] === 'replica'), 'A4')));
    }
    return { stdout: Buffer.alloc(0) };
  };
  try {
    const records = await collectCounters(c, { ...block.cells[0], replicas: 4 }, directory, { cell_start: '2100-01-01T00:00:00Z' });
    assert.equal(records.length, 9); assert.equal(calls.length, 18);
    assert.ok(records.every((record, i) => calls[i * 2 + 1].options.input.startsWith(`${record.sha256}  /opt/c001/cells/`)));
  } finally { await io(() => rm(directory, { recursive: true })); }
});

test('R38 tick accounting: all nine A4 processes, identity and regression guards', async () => {
  const { armCpuCost } = await import('./cpu.mjs');
  const before = Array.from({ length: 9 }, (_, i) => ({ pid: 100 + i, start_ticks: '1', cpu_s: 0 }));
  const after = before.map((record) => ({ ...record, cpu_s: 1 }));
  assert.deepEqual(armCpuCost(before, after, 3), { scheduler_cpu_s: 9, c: 3 });
  assert.equal(armCpuCost(before, after, 0).c, null);
  const duplicate = structuredClone(before); duplicate[8] = duplicate[0];
  assert.throws(() => armCpuCost(duplicate, after, 3), /cpu/u);
  assert.throws(() => armCpuCost(after, before, 3), /cpu/u);
});

test('R38 counters schema: unknown nested fields refused', async () => {
  const { validateArmCounters } = await import('./vm-run.mjs');
  const record = armCounterRecord('agent', 0); record.role.unknown = 0;
  assert.throws(() => validateArmCounters(record, { role: 'agent', index: 0 }, 'A1', config, '2100-01-01T00:00:00Z', 2), { code: 'counters_missing' });
});

test('R39 VM: cell-major run units execute in plan order and records keep the arm', async () => {
  const { planRunUnits } = await import('./plan.mjs');
  const run_units = planRunUnits(config, block.cells.slice(0, 1), 1, 'development'), executed = [];
  const { tmpdir } = await import('node:os');
  const c = context(), directory = await io(() => mkdtemp(resolve(tmpdir(), 'c001-r39-')));
  try {
    await runBlock({ ...block, run_units }, { ...c, directory }, { prepare: async () => {}, cell: async (ctx, b, unit) => {
      executed.push(unit.id); await saveCell(ctx, b, unit, null, 'not_run', 'fixture');
    } });
    assert.deepEqual(executed, run_units.map((unit) => unit.id));
    assert.deepEqual(c.outputs.map((row) => row.arm), run_units.map((unit) => unit.arm));
    assert.ok(c.outputs.every((row) => row.cell === run_units[0].cell));
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('R39 counters: wire snapshots sum per channel with rehash passes', async () => {
  const { aggregateCounters } = await import('./vm-run.mjs');
  const channels = ['ReplicaAgent', 'AgentReplica', 'ReplicaAggregator', 'AgentAggregator', 'AggregatorAgent'];
  const snapshot = Object.fromEntries(channels.map((key) => [key, { Sent: 1, Received: 2, SentBytes: 3, ReceivedBytes: 4, Refused: 5 }]));
  const result = aggregateCounters([{ record: { command: 'c001-replica', role: { rehash_passes: 7 }, wire: { a: snapshot, b: snapshot } } }]);
  assert.equal(result.rehash_passes, 7);
  for (const channel of channels) {
    assert.deepEqual(result.message_counts[channel], { sent: 2, received: 4, refused: 10 });
    assert.deepEqual(result.message_bytes[channel], { sent: 6, received: 8 });
  }
});

// armCounterRecord shares the synthetic R38 counter fixture with retained lease replay tests.
export { armCounterRecord };

test('R46 saveCell: payload cannot override the unit arm', async () => {
  const directory = await temporary(), c = { ...context(), directory };
  try {
    const record = await saveCell(c, block, block.run_units[0], { arm: 'A2' }, 'not_run', 'fixture');
    assert.equal(record.arm, 'A0');
    const bytes = await io(() => readFile(resolve(directory, `${block.seed}-${record.cell_id}.metrics.json`), 'utf8'));
    assert.equal(JSON.parse(bytes).arm, 'A0');
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('R46 plan: missing run_units or unit arm or cell refused before any VM call', async () => {
  const missingUnits = { ...block }; delete missingUnits.run_units;
  const missingArm = { ...block.run_units[0] }; delete missingArm.arm;
  const missingCell = { ...block.run_units[0] }; delete missingCell.cell;
  for (const planned of [missingUnits, { ...block, run_units: [missingArm] }, { ...block, run_units: [missingCell] }]) {
    const c = context();
    await assert.rejects(runBlock(planned, c, { prepare: async () => assert.fail('no prepare') }), { code: 'plan_unit', status: 'harness_fault' });
    assert.equal(c.calls.length, 0); assert.equal(c.outputs.length, 0);
  }
});
test('R46 counters: missing arm refused before any pull', async () => {
  const { collectCounters } = await import('./vm-run.mjs');
  const c = context();
  await assert.rejects(collectCounters(c, block.cells[0], '/unused', {}), { code: 'arm' });
  assert.equal(c.calls.length, 0);
  assert.deepEqual(await collectCounters({ ...c, arm: 'A0' }, block.cells[0], '/unused', {}), []);
});

function accountingFixture(c, tick, leaseCount = 1) {
  const start = '2100-01-01T00:00:00Z', end = '2100-01-01T00:00:01Z';
  const cpu = { pid: 100, start_ticks: '1', cpu_s: 0 };
  const replay = { before: [cpu], after: [{ ...cpu, cpu_s: 1 }], cpu_tick_s: tick, cpu_cgroup_s: 1.25,
    memory_peak_bytes: 4096, pids_events_max: 0, cpu_method: 'tick', placements: {}, created_names: [],
    start_timestamp: start, end_timestamp: end, audit_offset: 0, send_lag_p99_ms: 0, replay_lag: false };
  const event = { kind: 'Event', apiVersion: 'audit.k8s.io/v1', stage: 'ResponseComplete',
    auditID: 'lease', stageTimestamp: start, verb: 'create', responseStatus: { code: 201 },
    objectRef: { resource: 'leases', namespace: 'kube-system', name: 'kube-scheduler' },
    requestObject: { spec: { holderIdentity: 's1', renewTime: start, leaseDurationSeconds: 15 } } };
  const raw = Array.from({ length: leaseCount }, (_, index) => JSON.stringify({ ...event, auditID: `lease-${index}` })).join('\n') + '\n';
  const base = c.runner;
  return async (file, argv, options) => {
    if (argv[0] === 'file' && argv[1] === 'pull') {
      const { writeFile } = await import('node:fs/promises');
      await io(() => writeFile(argv.at(-1), argv[2].endsWith('raw.jsonl') ? raw : JSON.stringify(replay)));
      return { stdout: Buffer.alloc(0) };
    }
    if (argv.includes('stat')) return { stdout: Buffer.from(String(Buffer.byteLength(raw))) };
    return base(file, argv, options);
  };
}
for (const [tick, status, reason] of [[1, 'completed', null], [2, 'harness_fault', 'cpu_accounting']]) {
  test(`R46 finishCell: tick ${tick} yields ${status} with accounting fields`, async () => {
    const directory = await temporary(), c = { ...context(), directory };
    c.runner = accountingFixture(c, tick);
    try {
      await io(() => mkdir(resolve(directory, 'cells')));
      await runBlock({ ...block, run_units: block.run_units.slice(0, 1) }, c, { prepare: async () => {} });
      const row = c.outputs[0];
      assert.equal(row.status, status); assert.equal(row.reason, reason);
      assert.equal(row.metrics.scheduler_cpu_s, 1);
      const keys = ['cpu_cgroup_s', 'cpu_tick_s', 'memory_peak_bytes', 'pids_events_max', 'cpu_method'];
      const expected = status === 'completed' ? [1.25, 1, 4096, 0, 'tick'] : [null, null, null, null, null];
      assert.deepEqual(keys.map((key) => row[key]), expected);
      if (status === 'harness_fault') assert.ok(row.metrics.faults.includes('cpu_accounting'));
    } finally { await io(() => rm(directory, { recursive: true })); }
  });
}


for (const phase of ['confirmation', undefined, 'x']) {
  test(`R47 block phase: ${phase} refused before sampling or VM calls`, async () => {
    const c = context(); let samples = 0;
    c.sample = async () => { samples += 1; return startSample; };
    const planned = { ...block, phase };
    if (phase === undefined) delete planned.phase;
    await assert.rejects(runBlock(planned, c), { code: 'plan_unit', status: 'harness_fault' });
    assert.equal(samples, 0); assert.deepEqual(c.calls, []); assert.deepEqual(c.outputs, []);
  });
}
test('R47 run-unit cap: cap accepted and cap plus one refused before VM calls', async () => {
  const { CELL_CAP } = await import('./plan.mjs');
  const cap = CELL_CAP * (config.arms.length + config.development_arms.length);
  const c = context(), run_units = Array(cap).fill(block.run_units[0]); let saved = 0;
  const result = await runBlock({ ...block, run_units }, c, {
    sample: async () => ({ ...startSample, psi_cpu_some_avg10: 31 }), save: async () => { saved += 1; } });
  assert.equal(result.reason, 'host_contention'); assert.equal(saved, cap); assert.deepEqual(c.calls, []);
  await assert.rejects(runBlock({ ...block, run_units: [...run_units, run_units[0]] }, c), { code: 'plan_unit', status: 'harness_fault' });
  assert.deepEqual(c.calls, []); assert.equal(saved, cap);
});
test('R47 cell faults: CPU then lease cap both retained with first reason', async () => {
  const directory = await temporary();
  const c = { ...context(), directory, config: { ...config, bounds: { ...config.bounds, lease_writes_count: 1 } } };
  c.runner = accountingFixture(c, 2, 2);
  try {
    await io(() => mkdir(resolve(directory, 'cells')));
    await runBlock({ ...block, run_units: block.run_units.slice(0, 1) }, c, { prepare: async () => {} });
    const row = c.outputs[0];
    assert.equal(row.status, 'harness_fault'); assert.equal(row.reason, 'cpu_accounting');
    assert.deepEqual(row.metrics.faults, ['cpu_accounting', 'lease_excerpt_cap']);
  } finally { await io(() => rm(directory, { recursive: true })); }
});


for (const kind of ['shard', 'timing-n']) {
  test(`R48 CLI: ${kind} accepts reordered flags and strict integer`, () => {
    const value = kind === 'shard' ? '0' : '100';
    const args = [`--${kind}`, value, '--out', 'x', '--etcd-storage', 'disk', '--profile', 'development'];
    const result = parseArgs(args);
    assert.equal(result.etcdStorage, 'disk');
    assert.deepEqual(result.selection, kind === 'shard' ? { kind, index: 0 } : { kind: 'timing', n: 100 });
    for (const invalid of ['01', '-1', '+1', '1.5', '1e2', '9007199254740992']) {
      const bad = [...args]; bad[1] = invalid;
      assert.throws(() => parseArgs(bad), { code: 'cli' });
    }
    for (const profile of ['smoke', 'calibration']) {
      const bad = [...args]; bad[7] = profile;
      assert.throws(() => parseArgs(bad), { code: 'cli' });
    }
  });
}
test('R48 CLI: both selections, repeated flags, absent selection and unknown flags refuse', () => {
  const base = ['--profile', 'development', '--out', 'x'];
  for (const extra of [[], ['--shard', '0', '--timing-n', '100'], ['--shard', '0', '--shard', '1'],
    ['--shard', '0', '--other', '1'], ['--shard', '0', '--out', 'y']]) {
    assert.throws(() => parseArgs([...base, ...extra]), { code: 'cli' });
  }
});
for (const refused of [false, true]) {
  test(`R48 block times: ${refused ? 'host-contention refusal' : 'run'} writes exclusive ordered times`, async () => {
    const directory = await temporary(), c = { ...context(), directory, writeBlock: undefined };
    let now = 0;
    c.clock = { now: () => now, wall: () => new Date(4102444800000 + now).toISOString(), wait: async () => {} };
    const sample = async () => { now += 1000; return { ...startSample, psi_cpu_some_avg10: refused ? 31 : 30 }; };
    const save = async () => { now += 2000; };
    const cell = async () => { now += 3000; return { status: 'completed' }; };
    try {
      await runBlock({ ...block, ordinal: 3 }, c, { prepare: async () => {}, sample, cell, save });
      const time = JSON.parse(await io(() => readFile(resolve(directory, 'blocks/3.json'), 'utf8')));
      assert.equal(time.ordinal, 3); assert.equal(time.n, block.n); assert.equal(time.seed, block.seed);
      assert.equal(time.heterogeneity, block.heterogeneity); assert.equal(time.started_unix_ms, 4102444800000);
      assert.equal(time.ended_unix_ms, 4102444800000 + now); assert.equal(time.wall_s, now / 1000);
      assert.deepEqual(time.units, block.run_units.map((unit) => ({ id: unit.id,
        status: refused ? 'not_run' : 'completed', wall_s: refused ? 2 : 3 })));
      await assert.rejects(runBlock({ ...block, ordinal: 3 }, c, { prepare: async () => {}, sample, cell, save }), { code: 'block_time' });
    } finally { await io(() => rm(directory, { recursive: true })); }
  });
}
for (const preflightFails of [false, true]) {
  test(`R48 profile shard: ${preflightFails ? 'preflight refusal' : 'run'} retains only selected blocks`, async () => {
    const parent = await temporary(), out = resolve(parent, 'run'), frozen = { ...config, lambda_pods_s: [20, 50, 90] };
    const executed = [], c = context(), selection = { kind: 'shard', index: 2 };
    try {
      const result = await runProfile({ profile: 'development', out, selection }, {
        load: async () => frozen, sources: async (dir) => writeExclusive(resolve(dir, 'source-manifest.json'), '[]'),
        binaries: async () => { if (preflightFails) throw new HarnessError('arm_binary_mismatch', 'fixture'); return armBinaries; },
        pins: async () => [], runner: async () => assert.fail('no VM'), clock: c.clock, sample: c.sample,
        blockRunner: async (planned) => executed.push(planned.ordinal),
      });
      assert.deepEqual(result.receipt.selection.ordinals, [12, 13, 14, 15, 16, 17]);
      assert.equal(result.receipt.selection.shard_blocks, 6); assert.equal(result.receipt.selection.shard_count, 4);
      assert.equal(result.receipt.selection.kind, 'shard'); assert.equal(result.receipt.selection.index, 2);
      assert.equal(result.receipt.selection.n, null);
      const { planSha256 } = await import('./plan.mjs');
      assert.equal(result.receipt.selection.plan_sha256, planSha256(frozen, 'development'));
      if (preflightFails) {
        assert.equal(result.outputs.length, 720); assert.ok(result.outputs.every((row) => row.status === 'not_run'));
        assert.ok(result.outputs.every((row) => row.cell.n === frozen.grid.node_counts[2]));
        assert.deepEqual(executed, []);
      } else assert.deepEqual(executed, [12, 13, 14, 15, 16, 17]);
    } finally { await io(() => rm(parent, { recursive: true })); }
  });
}

test('R55 VM names: runProfile builds distinct VM_NAME_PATTERN names and deleteVm enforces boundaries', async () => {
  for (const invalid of ['tw-c001-0123456789abcde', 'tw-c001-0123456789abcdef0', 'tw-c001-0123456789ABCDEF', null, 123]) {
    await assert.rejects(deleteVm(async () => assert.fail('must not call'), invalid), { code: 'vm_name' });
  }
  const parent = await temporary(), out = resolve(parent, 'run'), names = [], c = context();
  try {
    await runProfile({ profile: 'calibration', out }, {
      sources: async (dir) => writeExclusive(resolve(dir, 'source-manifest.json'), '[]'),
      binaries: async () => armBinaries, pins: async () => [],
      runner: async () => assert.fail('no VM'), clock: c.clock, sample: c.sample,
      blockRunner: async (_planned, ctx) => { names.push(ctx.name); },
    });
    assert.equal(names.length, 3);
    assert.equal(new Set(names).size, 3);
    assert.equal(names.every((vm) => VM_NAME_PATTERN.test(vm)), true);
  } finally { await io(() => rm(parent, { recursive: true })); }
});
