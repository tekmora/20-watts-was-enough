// R52 preflight PATH continuation and access/stat deadlines; R48 test round.
// R47 explicit stream phases, fault retention and conformance; R49/R50 guest defences.
// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
// R38 injected guest conformance; NO_RESULT development code. No guest commands execute.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { agentKubeconfigs, armRBAC, configureGuest, armLaunchPlan, schedulerExits, partitionHandler,
  startArms, stopSchedulers, runArm, runGuestCell, checkGuestCommands, reportGuestFailure, main } from './guest.mjs';
import { armUnits, GUEST_COMMANDS, VM_ROOT } from './vm-config.mjs';
import { constants } from 'node:fs';
import { HarnessError } from './io.mjs';
import { armCpuCost } from './cpu.mjs';
import { sampleCgroup } from './cgroup.mjs';

const config = await loadConfig();
const cluster = { name: 'fixture', cluster: { server: 'https://127.0.0.1:6443', 'certificate-authority-data': 'fixture' } };
const at = '2100-01-01T00:00:00.000Z';
function guestFake() {
  const writes = [], modes = [], owners = [], calls = [];
  return { writes, modes, owners, calls, env: { PATH: '/fixture/bin' },
    access: async () => {}, stat: async () => ({ isFile: () => true }),
    clock: { now: () => 0, wall: () => at, wait: async () => {} },
    read: async (path) => Buffer.from(path.endsWith('ip_local_port_range') ? '32768 60999' : JSON.stringify({ clusters: [cluster] })),
    write: async (path, bytes) => writes.push({ path, bytes }),
    mode: async (path, mode) => modes.push({ path, mode }), owner: async (path, uid) => owners.push({ path, uid }), copy: async () => {},
    run: async (file, argv, timeoutMs, options) => {
      calls.push({ file, argv, timeoutMs, options });
      return { stdout: Buffer.from(argv.includes('token') ? 'fixture.token.value' : JSON.stringify({ clusters: [cluster] })) };
    } };
}
function armTrace(arm = 'A1', replicas = 2) {
  return { arm, phase: 'development', seed: 101, trace_id: 250, scenario: 1,
    cell: { id: 'fixture', replicas, n: 100, heterogeneity: 'homogeneous' } };
}
test('R38 agent kubeconfigs: owner and mode 0600, token-only user, no aggregator file', async () => {
  const f = guestFake(), paths = await agentKubeconfigs('/fixture', config, f);
  assert.equal(paths.length, 4); assert.equal(f.writes.length, 4);
  for (let a = 0; a < 4; a += 1) {
    assert.deepEqual(f.modes[a], { path: paths[a], mode: 0o600 });
    assert.deepEqual(f.owners[a], { path: paths[a], uid: 2100 + a });
    const document = JSON.parse(f.writes[a].bytes);
    assert.deepEqual(document.clusters, [cluster]);
    assert.deepEqual(document.users, [{ name: `c001-agent-${a}`, user: { token: 'fixture.token.value' } }]);
    assert.ok(f.calls[a].argv.includes('780s'));
  }
  assert.ok(f.writes.every(({ path }) => /agent-[0-3]\.kubeconfig$/u.test(path)));
});
test('R38 guest configuration: identities and read-only RBAC, ephemeral range fail-closed', async () => {
  const f = guestFake(); await configureGuest(config, f);
  const users = f.calls.filter(({ file }) => file === 'useradd');
  assert.deepEqual(users.map(({ argv }) => argv.at(-1)), ['c001-s1', 'c001-s2', 'c001-s3', 'c001-s4', 'c001-a0', 'c001-a1', 'c001-a2', 'c001-a3', 'c001-g']);
  assert.ok(users.every(({ argv }) => argv.includes('/usr/sbin/nologin')));
  const rbac = armRBAC(); assert.equal(rbac.items.length, 3);
  assert.ok(rbac.items[1].rules.every((rule) => rule.verbs.join(',') === 'get,list,watch'));
  assert.ok(!JSON.stringify(rbac).includes('binding"'));
  for (const range of ['10300 60999', '0 5', 'bad', '32768 65536']) {
    const bad = guestFake(); bad.read = async () => Buffer.from(range);
    await assert.rejects(configureGuest(config, bad), { code: 'arm_ports' }); assert.equal(bad.calls.length, 0);
  }
});

function assertPlan(arm, replicas) {
  const trace = armTrace(arm, replicas), plan = armLaunchPlan(config, trace, at, '/fixture');
  assert.deepEqual(plan.map(({ role, index }) => ({ role, index })), armUnits(arm, replicas));
  for (const unit of plan) {
    const flag = (name) => unit.argv[unit.argv.indexOf(`--${name}`) + 1];
    assert.equal(flag('cell-start'), at); assert.equal(flag('cell-deadline'), '2100-01-01T00:01:00.000Z');
    assert.equal(flag('idle-timeout'), '180s'); assert.equal(flag('counters-max-bytes'), '1048576');
    assert.equal(unit.binary, `/opt/c001/bin/c001-${unit.role}`);
    if (unit.role === 'replica') {
      assert.equal(unit.uid, 2000 + unit.index); assert.equal(unit.hostname, `c001-s${unit.index}`);
      assert.equal(flag('index'), String(unit.index - 1)); assert.equal(flag('rehash-log-max'), '64');
      assert.equal(flag('kubeconfig'), `/opt/c001/scheduler-${unit.index}.kubeconfig`);
      assert.equal(flag('seed'), '101'); assert.equal(flag('trace-id'), '250'); assert.equal(flag('scenario'), '1');
    }
    if (unit.role === 'agent') {
      assert.equal(unit.uid, 2100 + unit.index); assert.equal(flag('listen'), `127.0.0.1:${10300 + unit.index}`);
    }
    if (unit.role === 'aggregator') { assert.equal(unit.uid, 2110); assert.ok(!unit.argv.includes('--kubeconfig')); }
  }
  return plan;
}
test('R38 launch flags and order: A1 r=2 and A4 r=4', () => {
  assert.equal(assertPlan('A1', 2).length, 6); assert.equal(assertPlan('A4', 4).length, 9);
});
test('R38 launch flags: each mechanism and development-only ablations', () => {
  for (const arm of ['A2', 'A3', 'A3f', 'A4-noctx', 'A4-nogate']) assertPlan(arm, 2);
  const trace = { ...armTrace('A4-noctx'), phase: 'confirmation' };
  assert.throws(() => armLaunchPlan(config, trace, at, '/fixture'), /development ablation/u);
});

test('R44 A4 launch classes: cell mixture order and epoch', () => {
  for (const [heterogeneity, expected] of [['homogeneous', '250:512'],
    ['heterogeneous', '100:256,250:512,500:1024,1000:4096']]) {
    const trace = armTrace('A4'); trace.cell.heterogeneity = heterogeneity;
    for (const unit of armLaunchPlan(config, trace, at, '/fixture')) {
      assert.equal(unit.argv[unit.argv.indexOf('--classes') + 1], expected);
      if (unit.role === 'aggregator') assert.ok(!unit.argv.includes('--epoch'));
      else assert.equal(unit.argv[unit.argv.indexOf('--epoch') + 1], '1');
    }
  }
});

test('R44 non-A4 launch flags: no classes or epoch', () => {
  for (const arm of ['A1', 'A2', 'A3', 'A3f']) {
    const plan = armLaunchPlan(config, armTrace(arm), at, '/fixture');
    assert.ok(plan.every(({ argv }) => !argv.includes('--classes')));
    assert.ok(plan.every(({ argv }) => !argv.includes('--epoch')));
  }
});

test('R38 runner launch: fake unshare, shared start barrier and PID identities', async () => {
  const f = guestFake(), calls = [], original = f.read;
  f.start = (file, argv, options) => {
    calls.push({ file, argv, options }); return { child: { pid: 99 }, done: Promise.resolve(), stop() {} };
  };
  f.read = async (path) => path.endsWith('.pid') ? Buffer.from(JSON.stringify({ parent: 100, process: 101 + calls.length })) : original(path);
  const result = await startArms(armTrace(), '/fixture', config, f);
  assert.equal(calls.length, 6); assert.equal(result.pids.length, 6); assert.equal(result.cellStart, '2100-01-01T00:00:10.000Z');
  assert.deepEqual(calls.map(({ argv }) => argv.slice(-3, -1)), [['agent', '0'], ['agent', '1'], ['agent', '2'], ['agent', '3'], ['replica', '1'], ['replica', '2']]);
  assert.ok(calls.every(({ file, argv, options }) => file === 'unshare' && argv.includes('--uts') && options.timeoutMs === 180000));
  const plan = JSON.parse(f.writes.find(({ path }) => path.endsWith('/launch.json')).bytes);
  assert.ok(plan.every(({ argv }) => argv.includes(result.cellStart)));
});

test('R38 binary runner: fake start observes uid, hostname, argv and retained parent', async () => {
  const f = guestFake(), trace = armTrace(), directory = '/opt/c001/cells/fixture';
  const plan = armLaunchPlan(config, trace, at, directory), unit = plan[0], starts = [];
  f.read = async () => Buffer.from(JSON.stringify(plan));
  f.start = (file, argv, options) => { starts.push({ file, argv, options }); return { child: { pid: 123 }, done: Promise.resolve({ code: 0 }), stop() {} }; };
  await runArm(unit.role, unit.index, unit.pidFile, { ...f, parentPid: 122 });
  assert.equal(starts[0].options.uid, 2100); assert.equal(starts[0].file, unit.binary); assert.deepEqual(starts[0].argv, unit.argv);
  assert.ok(f.calls.some(({ file, argv }) => file === 'hostname' && argv[0] === 'c001-a0'));
  assert.deepEqual(JSON.parse(f.writes.find(({ path }) => path === unit.pidFile).bytes), { parent: 122, process: 123 });
});

test('R38 schedulerExits: isolated replica exact partition boundary accepted', async () => {
  const unit = { role: 'replica', index: 1 }, partition = [{ active: true, uid: 2001, at }];
  const record = { code: 1, signal: null, at };
  const exits = await schedulerExits('/fixture', 2, partition, { arm: 'A1', units: [unit], read: async () => Buffer.from(JSON.stringify(record)) });
  assert.equal(exits.length, 1); assert.equal(exits[0].code, 1);
});
test('R38 schedulerExits: early replica, agent exit one and any exit three refused', async () => {
  const partition = [{ active: true, uid: 2001, at }];
  const cases = [
    [{ role: 'replica', index: 1 }, 1, '2099-12-31T23:59:59.999Z'],
    [{ role: 'agent', index: 0 }, 1, at], [{ role: 'aggregator', index: 0 }, 1, at],
    [{ role: 'replica', index: 1 }, 3, at], [{ role: 'replica', index: 2 }, 1, at],
  ];
  for (const [unit, code, timestamp] of cases) {
    await assert.rejects(schedulerExits('/fixture', 2, partition, { arm: 'A4', units: [unit],
      read: async () => Buffer.from(JSON.stringify({ code, signal: null, at: timestamp })) }), { code: `arm_exit_${code}` });
  }
});
test('R38 stop: SIGTERM precedes at most six seconds and SIGKILL group cleanup', async () => {
  let now = 0; const signals = [], waits = [];
  await stopSchedulers({ pids: [{ parent: 41, process: 42, pidFile: '/fixture' }], workers: [] }, {
    clock: { now: () => now, wait: async (ms) => { waits.push(ms); now += ms; } },
    read: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, kill: (pid, signal) => signals.push({ pid, signal }) });
  assert.deepEqual(signals, [{ pid: -42, signal: 'SIGTERM' }, { pid: -42, signal: 'SIGKILL' }]);
  assert.equal(now, 6000); assert.equal(waits.length, 60);
});
test('R38 partition: arms isolate replica one without lease read; A0 keeps lease holder', async () => {
  for (const arm of ['A0', 'A1']) {
    const f = guestFake(), reads = [];
    const api = { request: async (...args) => { reads.push(args); return { code: 200, body: { spec: { holderIdentity: 'c001-s2_uuid' } } }; } };
    const handler = await partitionHandler(api, 2, { arm, config, ...f }); await handler.apply(true); await handler.apply(false);
    assert.equal(reads.length, arm === 'A0' ? 1 : 0);
    assert.equal(handler.events[0].uid, arm === 'A0' ? 2002 : 2001);
    const rule = f.calls[0].options.input; assert.ok(rule.includes(arm === 'A0' ? '{ 6443 }' : '{ 6443, 10300, 10301, 10302, 10303, 10310, 10311 }'));
  }
});

function cellFake(arm) {
  const f = guestFake(), writes = f.writes, events = [], trace = armTrace(arm);
  delete trace.arm;
  let monotonic = 0;
  Object.assign(f, { config, arm, cgroupRoot: '/fake-cgroup',
    clock: { now: () => monotonic, wall: () => at, wait: async (ms) => { monotonic += ms; } },
    read: async (path) => {
      if (path === '/trace') return Buffer.from(JSON.stringify(trace));
      if (path.endsWith('.pid.exit')) return Buffer.from(JSON.stringify({ code: 0, signal: null, at }));
      return Buffer.from(JSON.stringify({ clusters: [cluster] }));
    }, mkdir: async () => {}, stat: async () => ({ size: 0 }), etcdOffset: async () => 0,
    slowApplyCount: async () => 0, etcdDbBytes: async () => 1, copyAudit: async () => {},
    api: async () => ({ close() { events.push('api-close'); } }), cleanup: async () => {},
    run: async (file, argv) => {
      f.calls.push({ file, argv }); return { stdout: Buffer.from('systemd 257 (fixture)\n') };
    },
    setupGroup: async (root) => { assert.equal(root, '/fake-cgroup'); events.push('setup'); return {}; },
    movePids: async (_group, pids) => { assert.equal(pids.length, armUnits(arm, 2).length); events.push('move'); },
    groupSample: async () => ({ usage_usec: monotonic * 1000, memory_peak_bytes: 4096, pids_events_max: 0 }),
    sample: async (pids) => pids.map(({ parent }) => ({ pid: parent, start_ticks: '1', cpu_s: monotonic / 1000 })),
    replay: async () => { events.push('replay'); monotonic += 1000; return { start_timestamp: at }; },
    stop: async () => { events.push('stop'); } });
  const start = async () => ({ workers: [], pids: armUnits(arm, 2).map(({ role, index }, i) => ({
    parent: 100 + i, process: 200 + i, pidFile: `/opt/c001/cells/fixture/${role}-${index}.pid` })) });
  f.startA0 = start; f.startArm = start;
  return { f, writes, events };
}
test('R38 guest cell: injected A0 and arm paths share delegated CPU accounting and cleanup', async () => {
  for (const arm of ['A0', 'A1']) {
    const { f, writes, events } = cellFake(arm); await runGuestCell('/trace', f);
    assert.deepEqual(f.calls[0], { file: 'systemctl', argv: ['--version'] });
    assert.deepEqual(events, ['setup', 'move', 'replay', 'stop', 'api-close']);
    const replay = JSON.parse(writes.find(({ path }) => path.endsWith('replay.json')).bytes);
    assert.equal(replay.cpu_method, 'tick'); assert.equal(replay.cpu_cgroup_s, 1); assert.equal(replay.memory_peak_bytes, 4096);
  }
});

test('R49 guest command list: frozen, unique and exact reviewed names', () => {
  assert.ok(Object.isFrozen(GUEST_COMMANDS));
  assert.deepEqual([...GUEST_COMMANDS].sort(), ['chown', 'dpkg', 'findmnt', 'getconf', 'hostname', 'mkdir', 'mount', 'nft',
    'sha256sum', 'stat', 'systemctl', 'systemd-run', 'tail', 'tar', 'true', 'unshare', 'useradd']);
});

test('R51 guest main dispatches preflight alone and refuses a missing PATH command', async () => {
  const f = guestFake(); f.runtime = { version: 'v26.13.0', platform: 'linux', getuid: () => 0 };
  f.read = async () => assert.fail('preflight must not read configuration');
  await main(['preflight'], f);
  f.access = async (path) => {
    if (path.endsWith('/unshare')) throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' });
  };
  await assert.rejects(main(['preflight'], f), { code: 'guest_command_missing', detail: 'unshare' });
  assert.deepEqual(f.calls, []); assert.deepEqual(f.writes, []);
});

test('R49 preflight: all commands executable regular files, later PATH entries searched', async () => {
  const calls = [], f = guestFake(); f.env.PATH = '/absent:/fixture/bin';
  f.access = async (path, mode) => {
    calls.push(path); assert.equal(mode, constants.X_OK);
    if (path.startsWith('/absent/')) throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' });
  };
  await checkGuestCommands(f);
  assert.equal(calls.length, GUEST_COMMANDS.length * 2);
  assert.deepEqual(calls.filter((path) => path.startsWith('/fixture/bin/')).map((path) => path.split('/').at(-1)).sort(), [...GUEST_COMMANDS].sort());
});

test('R49 preflight: duplicate PATH matches accepted once per command; 32 entries accepted', async () => {
  for (const entries of [2, 32]) {
    const calls = [], f = guestFake(); f.env.PATH = Array(entries).fill('/fixture/bin').join(':');
    f.access = async (path) => { calls.push(path); };
    await checkGuestCommands(f);
    assert.deepEqual(calls, GUEST_COMMANDS.map((name) => `/fixture/bin/${name}`));
  }
});

test('R49 preflight: sorted missing detail precedes even effective configuration loading', async () => {
  const f = guestFake();
  f.access = async () => { throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' }); };
  await assert.rejects(configureGuest(undefined, f), (error) => {
    assert.ok(error instanceof HarnessError); assert.equal(error.code, 'guest_command_missing');
    assert.equal(error.detail, [...GUEST_COMMANDS].sort().join(',')); return true;
  });
  assert.deepEqual(f.calls, []); assert.deepEqual(f.writes, []);
});

test('R49 preflight: missing, directory and non-executable commands refused before setup', async (t) => {
  for (const kind of ['missing', 'directory', 'non-executable']) {
    await t.test(kind, async () => {
      const f = guestFake(), effects = [];
      f.access = async (path) => {
        if (path.endsWith('/nft') && kind !== 'directory') {
          throw Object.assign(new Error('fixture unavailable'), { code: kind === 'missing' ? 'ENOENT' : 'EACCES' });
        }
      };
      f.stat = async (path) => ({ isFile: () => !(kind === 'directory' && path.endsWith('/nft')) });
      f.read = async () => { effects.push('read'); return Buffer.from('32768 60999'); };
      await assert.rejects(configureGuest(config, f), (error) => {
        assert.ok(error instanceof HarnessError); assert.equal(error.code, 'guest_command_missing');
        assert.equal(error.detail, 'nft'); return true;
      });
      assert.deepEqual(effects, []); assert.deepEqual(f.calls, []); assert.deepEqual(f.writes, []);
    });
  }
});

test('R49 preflight: empty, absent, trailing-empty and over-32 PATH refused without I/O', async () => {
  for (const path of ['', undefined, '/fixture/bin:', Array(33).fill('/fixture/bin').join(':')]) {
    const f = guestFake(); f.env = { PATH: path };
    f.access = async () => assert.fail('invalid PATH must not access files');
    f.stat = async () => assert.fail('invalid PATH must not stat files');
    await assert.rejects(checkGuestCommands(f), (error) => {
      assert.ok(error instanceof HarnessError); assert.equal(error.code, 'guest_command_missing');
      assert.equal(error.detail, [...GUEST_COMMANDS].sort().join(',')); assert.ok(error.detail.length <= 1024); return true;
    });
  }
});

test('R50 guest failure detail: 1024 retained, 1025 truncated, non-string null', async (t) => {
  const exitCode = process.exitCode, writes = [];
  t.mock.method(console, 'error', () => {});
  try {
    for (const [detail, expected] of [['x'.repeat(1024), 'x'.repeat(1024)], ['y'.repeat(1025), 'y'.repeat(1024)], [42, null], [null, null]]) {
      const error = new HarnessError('fixture_failure', 'fixture'); error.detail = detail;
      await reportGuestFailure(['cell', `${VM_ROOT}/traces/fixture.json`], error,
        { write: async (path, bytes) => { writes.push({ path, record: JSON.parse(bytes) }); } });
      assert.equal(writes.at(-1).path, `${VM_ROOT}/failure-fixture.json`);
      assert.equal(writes.at(-1).record.code, 'fixture_failure');
      assert.equal(writes.at(-1).record.detail, expected);
    }
    assert.equal(writes.length, 4);
  } finally { process.exitCode = exitCode; }
});
test('R38 guest cell: cgroup refusal persists failure-safe replay and closes acquired resources', async () => {
  const { f, writes, events } = cellFake('A1');
  f.groupSample = async () => { throw Object.assign(new Error('membership'), { code: 'cgroup_membership' }); };
  await assert.rejects(runGuestCell('/trace', f), { code: 'cgroup_membership' });
  assert.ok(events.includes('stop') && events.includes('api-close')); assert.ok(writes.some(({ path }) => path.endsWith('replay.json')));
});

test('R38 binary runners: A1 r=2 and A4 r=4 launch argv, uid and hostname in order', async () => {
  for (const [arm, replicas] of [['A1', 2], ['A4', 4]]) {
    const plan = armLaunchPlan(config, armTrace(arm, replicas), at, '/opt/c001/cells/fixture');
    const f = guestFake(), starts = [], hosts = [];
    f.read = async (path) => Buffer.from(JSON.stringify(path.endsWith('launch.json') ? plan : { parent: 121, process: 122 }));
    f.run = async (file, argv) => { if (file === 'hostname') hosts.push(argv[0]); return { stdout: Buffer.alloc(0) }; };
    f.start = (file, argv, options) => { starts.push({ file, argv, uid: options.uid }); return { child: { pid: 123 }, done: Promise.resolve({ code: 0 }), stop() {} }; };
    for (const unit of plan) await runArm(unit.role, unit.index, unit.pidFile, f);
    assert.deepEqual(starts, plan.map(({ binary, argv, uid }) => ({ file: binary, argv, uid })));
    assert.deepEqual(hosts, plan.map(({ hostname }) => hostname));
  }
});

test('R38 schedulerExits: default role set includes every A4 agent and aggregator', async () => {
  const paths = [];
  const result = await schedulerExits('/fixture', 4, [], { arm: 'A4', read: async (path) => {
    paths.push(path); return Buffer.from(JSON.stringify({ code: 0, signal: null, at }));
  } });
  assert.equal(result.length, 9); assert.ok(paths.includes('/fixture/aggregator-0.pid.exit'));
  assert.ok(paths.includes('/fixture/agent-3.pid.exit'));
});

test('R44 start barrier: early and equal walls replay at cell start', async () => {
  for (const early of [0, 1]) {
    const { f, events } = cellFake('A1'), start = f.startArm, waits = [];
    let wall = Date.parse(at) - early;
    f.clock = { now: () => 0, wall: () => new Date(wall).toISOString(),
      wait: async (ms) => { waits.push(ms); wall += ms; } };
    f.startArm = async (...args) => ({ ...await start(...args), cellStart: at });
    await runGuestCell('/trace', f);
    assert.ok(events.includes('replay')); assert.deepEqual(waits, [early]);
  }
});

test('R44 start barrier: one ms late refuses before CPU, cgroup sample or replay', async () => {
  const { f, events } = cellFake('A1'), start = f.startArm, calls = [];
  f.startArm = async (...args) => ({ ...await start(...args), cellStart: at });
  f.movePids = async () => { f.clock.wall = () => '2100-01-01T00:00:00.001Z'; };
  f.sample = async () => { calls.push('cpu'); return []; };
  f.groupSample = async () => { calls.push('cgroup'); return {}; };
  await assert.rejects(runGuestCell('/trace', f), { code: 'arm_start_late' });
  assert.deepEqual(calls, []); assert.ok(!events.includes('replay'));
  assert.ok(events.includes('stop') && events.includes('api-close'));
});

function membershipCell(options) {
  const { f, events } = cellFake('A1'), read = f.read, replay = f.replay, wait = f.clock.wait;
  const waits = [], reads = []; let drained = false, grace = 0;
  f.clock.wait = async (ms) => { waits.push(ms); grace += ms; await wait(ms); };
  f.setupGroup = async () => ({ arms: '/fixture/arms' });
  f.groupSample = (group, pids, sampling = {}) => sampleCgroup(group, pids, { read: f.read, ...sampling });
  f.replay = async (...args) => { await args[2].partition(true); drained = true; return replay(...args); };
  f.read = async (path) => {
    reads.push(path);
    if (path.endsWith('cgroup.procs')) return Buffer.from(membershipText(options, drained));
    if (path.endsWith('cpu.stat')) return Buffer.from(`usage_usec ${Number(drained) * 1000000}`);
    if (path.endsWith('memory.peak')) return Buffer.from('4096');
    if (path.endsWith('pids.events')) return Buffer.from('max 0');
    if (!path.endsWith('replica-1.pid.exit')) return read(path);
    if (grace < options.recordAfter) throw Object.assign(new Error('fixture record pending'), { code: 'ENOENT' });
    return Buffer.from(JSON.stringify({ code: 1, signal: null, at }));
  };
  return { f, events, waits, reads };
}

function membershipText({ absent, foreign, preMissing }, drained) {
  const missing = preMissing || (drained && absent);
  const pids = [200, 201, 202, 203, 204, 205].filter((pid) => !(missing && pid === 204));
  if (drained && foreign) pids.push(999);
  return pids.join('\n');
}

test('R44 post-drain membership: permitted exits, pending records and foreign PIDs', async (t) => {
  const cases = [
    ['isolated replica absent with record', { absent: true, recordAfter: 0 }, true, []],
    ['exited replica still listed', { recordAfter: 0 }, true, []],
    ['absent without record after recheck', { absent: true, recordAfter: Infinity }, false, [1000]],
    ['record appears within recheck', { absent: true, recordAfter: 1000 }, true, [1000]],
    ['foreign PID', { foreign: true, recordAfter: 0 }, false, []],
  ];
  for (const [name, options, passes, waits] of cases) {
    await t.test(name, async () => {
      const fixture = membershipCell(options);
      if (passes) await runGuestCell('/trace', fixture.f);
      else await assert.rejects(runGuestCell('/trace', fixture.f), { code: 'cgroup_membership' });
      assert.deepEqual(fixture.waits, waits); assert.ok(fixture.events.includes('replay'));
      const records = fixture.reads.filter((path) => path.endsWith('replica-1.pid.exit'));
      assert.equal(records.length, 1 + Number(passes) + waits.length);
    });
  }
});

test('R44 pre-replay membership: absent PID refused even with exit record', async () => {
  const { f, events, waits } = membershipCell({ preMissing: true, recordAfter: 0 });
  await assert.rejects(runGuestCell('/trace', f), { code: 'cgroup_membership' });
  assert.ok(!events.includes('replay')); assert.deepEqual(waits, []);
});

test('R45 cleanup: all grid leases deleted, 404 accepted and 500 refused', async () => {
  const { cleanupCell } = await import('./guest.mjs');
  for (const code of [200, 404, 500]) {
    const names = [], api = { request: async (method, path, _body, timeout) => {
      assert.ok(timeout > 0);
      if (!path.includes('/leases/')) return { code: 200, body: { items: [] } };
      names.push(path.split('/').at(-1)); return { code };
    } };
    if (code === 500) await assert.rejects(cleanupCell(api, guestFake().clock, config), { code: 'cleanup' });
    else {
      await cleanupCell(api, guestFake().clock, config);
      assert.deepEqual(names, ['kube-scheduler', 'c001-arm-s0', 'c001-arm-s1', 'c001-arm-s2', 'c001-arm-s3']);
    }
  }
});
test('R39 partition targets: arm selection and arm-free trace run-unit directory', async () => {
  const { partitionTarget } = await import('./guest.mjs');
  const partition = { partition_target_A0: config.grid.partition_target_A0, partition_target_later: config.grid.partition_target_later };
  assert.equal(partitionTarget(config, { partition }, 'A0'), 'current-lease-holder');
  assert.equal(partitionTarget(config, { partition }, 'A4'), 'replica-1');
  const { f, writes } = cellFake('A1'), original = f.read;
  f.arm = 'A4'; f.unitId = 'A4-fixture';
  f.read = async (path) => {
    if (path !== '/trace') return original(path);
    const trace = JSON.parse((await original(path)).toString()); delete trace.arm;
    return Buffer.from(JSON.stringify(trace));
  };
  await runGuestCell('/trace', f);
  assert.ok(writes.some(({ path }) => path === '/opt/c001/cells/A4-fixture/replay.json'));
});

test('R46 guest: missing arm refused before any effect', async () => {
  const { observeCell } = await import('./guest.mjs');
  const e = { run: async () => assert.fail('no guest effect') };
  await assert.rejects(observeCell({}, '/unused', config, e, {}, '/unused'), { code: 'arm' });
  await assert.rejects(partitionHandler({}, 1, { config, read: async () => assert.fail('no read') }), { code: 'arm' });
  await assert.rejects(schedulerExits('/unused', 1, [], { read: async () => assert.fail('no read') }), { code: 'arm' });
});
test('R46 guest trace: only CLI arm; stored arm and confirmation phase refused', async () => {
  const { guestRunTrace } = await import('./guest.mjs');
  const stored = armTrace('A0'); delete stored.arm; delete stored.phase;
  const result = guestRunTrace(stored, config, 'A2');
  assert.equal(result.arm, 'A2'); assert.equal(result.phase, 'development');
  assert.equal(guestRunTrace({ ...stored, phase: 'development' }, config, 'A0').phase, 'development');
  for (const arm of ['A0', 'A2', undefined, null]) {
    assert.throws(() => guestRunTrace({ ...stored, arm }, config, 'A2'), { code: 'arm' });
  }
  assert.throws(() => guestRunTrace({ ...stored, phase: 'confirmation' }, config, 'A0'), { code: 'phase' });
  assert.throws(() => guestRunTrace(stored, config), { code: 'arm' });
  assert.throws(() => guestRunTrace(stored, config, 'unknown'), { code: 'arm' });
});


test('R47 guest tick sum: replay equals nonzero before-after CPU cost', async () => {
  for (const arm of ['A0', 'A1', 'A4-nogate']) {
    const { f, writes } = cellFake(arm);
    await runGuestCell('/trace', f);
    const replay = JSON.parse(writes.find(({ path }) => path.endsWith('/replay.json')).bytes);
    const expected = armCpuCost(replay.before, replay.after, 0).scheduler_cpu_s;
    assert.ok(expected > 0);
    assert.equal(replay.cpu_tick_s, expected);
    assert.ok(replay.cpu_tick_s > 0);
  }
});


test('R52 EACCES: later PATH executable remains visible', async () => {
  const f = guestFake(), seen = [];
  f.env.PATH = '/fixture/a:/fixture/b';
  f.access = async (path) => {
    seen.push(path);
    if (path === '/fixture/a/nft') throw Object.assign(new Error('denied'), { code: 'EACCES' });
  };
  await checkGuestCommands(f);
  assert.ok(seen.includes('/fixture/a/nft')); assert.ok(seen.includes('/fixture/b/nft'));
});
test('R52 EIO: immediate refusal preserves cause and skips later PATH', async () => {
  const f = guestFake(), seen = [], cause = Object.assign(new Error('I/O'), { code: 'EIO' });
  f.env.PATH = '/fixture/a:/fixture/b';
  f.access = async (path) => { seen.push(path); if (path.endsWith('/nft')) throw cause; };
  await assert.rejects(checkGuestCommands(f), (error) => {
    assert.equal(error.code, 'guest_command_missing'); assert.equal(error.detail, 'nft');
    assert.equal(error.cause, cause); return true;
  });
  assert.ok(seen.includes('/fixture/a/nft')); assert.ok(!seen.includes('/fixture/b/nft'));
});
for (const effect of ['access', 'stat']) {
  test(`R52 ${effect}: never-settling nft check has a deadline`, { timeout: 5000 }, async () => {
    const f = guestFake(), original = f[effect];
    f[effect] = (path, ...args) => path.endsWith('/nft') ? new Promise(() => {}) : original(path, ...args);
    await assert.rejects(checkGuestCommands(f), (error) => {
      assert.equal(error.code, 'guest_command_missing'); assert.equal(error.detail, 'nft');
      assert.equal(error.cause.code, 'timeout'); return true;
    });
  });
}
