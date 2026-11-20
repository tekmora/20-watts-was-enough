// R46 explicit-arm and accounting conformance; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProcStat, cpuCost } from './cpu.mjs';
const stat = (u, s = 2, cu = 3, cs = 4) => `123 (a (long) comm)) S 1 2 3 4 5 6 7 8 9 10 ${u} ${s} ${cu} ${cs} 0 0 0 0 42`;
test('cpu: spaces and parens; all four tick fields, units and zero boundary', () => {
  const a = parseProcStat(stat(1), 100), b = parseProcStat(stat(101), 100);
  assert.equal(a.comm, 'a (long) comm)'); assert.equal(a.ticks, 10);
  assert.equal(a.cpu_s, .1); assert.equal(a.start_ticks, '42');
  assert.deepEqual(cpuCost([a], [b], 2), { scheduler_cpu_s: 1, c: .5 });
  assert.deepEqual(cpuCost([a], [a], 0), { scheduler_cpu_s: 0, c: null });
  assert.equal(parseProcStat(stat(0, 0, 0, 0), 1).cpu_s, 0);
});
test('cpu: malformed, overflow, clock, identity and regression fail closed', () => {
  for (const input of ['garbage', '1 (x) R', stat('bad'), stat('-1'), stat('9007199254740992'), 'x'.repeat(65537)]) {
    assert.throws(() => parseProcStat(input, 100), /cpu/);
  }
  assert.throws(() => parseProcStat(stat(1), 0), /CLK_TCK/);
  const a = parseProcStat(stat(1), 100), b = parseProcStat(stat(2), 100);
  assert.throws(() => cpuCost([], [], 0), /sample set/);
  assert.throws(() => cpuCost([a], [b], -1), /count/);
  assert.throws(() => cpuCost([b], [a], 1), /regressed/);
  assert.throws(() => cpuCost([a], [{ ...b, pid: 124 }], 1), /identity/);
  assert.throws(() => cpuCost([a], [{ ...b, start_ticks: '43' }], 1), /identity/);
  assert.throws(() => cpuCost([a, a], [b, b], 1), /identity/);
});

test('R46 arm CPU: legacy batched result, zero and maximum process boundary', async () => {
  const { armCpuCost } = await import('./cpu.mjs');
  for (const size of [1, 8, 9]) {
    const before = Array.from({ length: size }, (_, pid) => ({ pid, start_ticks: '42', cpu_s: .25 }));
    const after = before.map((sample) => ({ ...sample, cpu_s: 1.75 }));
    const old = cpuCost(before.slice(0, 8), after.slice(0, 8), 3).scheduler_cpu_s
      + (size === 9 ? cpuCost(before.slice(8), after.slice(8), 3).scheduler_cpu_s : 0);
    assert.deepEqual(armCpuCost(before, after, 3), { scheduler_cpu_s: old, c: old / 3 });
    assert.deepEqual(armCpuCost(before, before, 0), { scheduler_cpu_s: 0, c: null });
  }
  assert.throws(() => armCpuCost([], [], 0), { code: 'cpu' });
  assert.throws(() => armCpuCost(Array(10), Array(10), 0), { code: 'cpu' });
});
