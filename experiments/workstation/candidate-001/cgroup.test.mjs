// R38 fake cgroupfs conformance; NO_RESULT development code; no host cgroup writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deadline, readBounded } from './io.mjs';
import { setupCgroup, moveArmPids, sampleCgroup, cgroupAccounting } from './cgroup.mjs';

async function fixture(t, overrides = {}) {
  const root = await deadline(() => mkdtemp(join(tmpdir(), 'c001-cgroup-')), 1000);
  t.after(() => deadline(() => rm(root, { recursive: true, force: true }), 1000));
  const scope = join(root, 'run.scope'), arms = join(scope, 'arms');
  await deadline(() => mkdir(arms, { recursive: true }), 1000);
  const files = { 'cgroup.controllers': 'cpu memory pids', 'arms/memory.max': 'max', 'arms/cpu.max': 'max 100000',
    'arms/cgroup.procs': '41\n42\n', 'arms/cpu.stat': 'usage_usec 1000000\nuser_usec 900000',
    'arms/memory.peak': '2048', 'arms/pids.events': 'max 0', ...overrides };
  for (const [path, value] of Object.entries(files)) {
    await deadline((signal) => writeFile(join(scope, path), value, { signal }), 1000);
  }
  const writes = [];
  return { root, arms, writes, io: { self: async () => Buffer.from('0::/run.scope\n'), pid: 40,
    mkdir: async (path) => { if (path !== arms) await deadline(() => mkdir(path), 1000); },
    write: async (path, value) => { writes.push({ path, value }); await deadline((signal) => writeFile(path, value, { signal }), 1000); } } };
}

test('R38 cgroup setup: delegated account-only subtree and PID moves', async (t) => {
  const f = await fixture(t), group = await setupCgroup(f.root, f.io);
  await moveArmPids(group, [41, 42], f.io);
  assert.deepEqual(f.writes.map(({ path, value }) => [path.slice(f.root.length), value]), [
    ['/run.scope/harness/cgroup.procs', '40'], ['/run.scope/cgroup.subtree_control', '+memory +pids'],
    ['/run.scope/arms/pids.max', '512'], ['/run.scope/arms/cgroup.procs', '41'], ['/run.scope/arms/cgroup.procs', '42']]);
  assert.ok(f.writes.every(({ path }) => !/\/(?:cpu\.max|memory\.(?:max|high)|cpuset[^/]*)$/u.test(path)));
  assert.equal((await readBounded(`${f.arms}/cpu.max`, 128)).toString(), 'max 100000');
});

test('R38 cgroup setup: missing pids and memory throttling refused', async (t) => {
  for (const fields of [{ 'cgroup.controllers': 'cpu memory' }, { 'cgroup.controllers': 'cpu pids' },
    { 'arms/memory.max': '1024' }, { 'arms/cpu.max': '10000 100000' }]) {
    const f = await fixture(t, fields);
    await assert.rejects(setupCgroup(f.root, f.io), { code: 'cgroup_setup' });
  }
});

test('R38 cgroup membership: exact set, mismatch, duplicate and empty refused', async (t) => {
  const f = await fixture(t), group = { arms: f.arms };
  assert.equal((await sampleCgroup(group, [42, 41])).usage_usec, 1000000);
  for (const pids of [[41], [41, 43], [41, 41], []]) {
    await assert.rejects(sampleCgroup(group, pids), { code: 'cgroup_membership' });
  }
});

test('R38 cgroup CPU: injected busy-child counters agree within five percent; tick remains authority', async (t) => {
  const f = await fixture(t), group = { arms: f.arms }, before = await sampleCgroup(group, [41, 42]);
  await deadline((signal) => writeFile(`${f.arms}/cpu.stat`, 'usage_usec 2020000', { signal }), 1000);
  const after = await sampleCgroup(group, [41, 42]), record = cgroupAccounting(before, after, 1);
  assert.ok(Math.abs(record.cpu_cgroup_s - record.cpu_tick_s) / record.cpu_tick_s <= .05);
  assert.equal(record.cpu_method, 'tick'); assert.equal(record.memory_peak_bytes, 2048);
  assert.throws(() => cgroupAccounting(before, { ...after, pids_events_max: 1 }, 1), { code: 'pids_cap' });
  assert.throws(() => cgroupAccounting(after, before, 1), { code: 'cgroup_accounting' });
});

test('R44 cgroup membership: post-drain subset still rejects foreign, duplicate and invalid PIDs', async () => {
  const cases = [
    ['41', [42], true], ['41\n42', [42], true], ['', [41, 42], true],
    ['41', [], false], ['41\n43', [42], false], ['41\n41', [42], false], ['0', [41, 42], false],
  ];
  for (const [text, exited, passes] of cases) {
    const files = { 'cgroup.procs': text, 'cpu.stat': 'usage_usec 10', 'memory.peak': '20', 'pids.events': 'max 0' };
    const read = async (path) => Buffer.from(files[path.split('/').at(-1)]);
    const sample = sampleCgroup({ arms: '/fixture' }, [41, 42], { read, exited: new Set(exited) });
    if (passes) assert.equal((await sample).usage_usec, 10);
    else await assert.rejects(sample, { code: 'cgroup_membership' });
  }
});
