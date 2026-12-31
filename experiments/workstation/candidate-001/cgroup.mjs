// R38 delegated-scope accounting; NO_RESULT development code. Never throttles CPU or memory.
// Test: "R38 cgroup setup: delegated account-only subtree and PID moves"
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { deadline, readBounded, HarnessError } from './io.mjs';

const filesystem = Object.freeze({ read: readBounded,
  write: (path, value) => deadline((signal) => writeFile(path, value, { signal }), 30000, 'cgroup write'),
  mkdir: (path) => deadline(() => mkdir(path), 30000, 'cgroup directory') });

function groupPath(root, membership) {
  const match = membership.trim().match(/^0::(\/[^\n]*)$/u);
  if (!match || match[1].split('/').includes('..')) throw new HarnessError('cgroup_setup', 'unified scope path required');
  const path = resolve(root, `.${match[1]}`), child = relative(resolve(root), path);
  if (!child || child.startsWith('..') || isAbsolute(child)) throw new HarnessError('cgroup_setup', 'delegated child scope required');
  return path;
}

async function unthrottled(arms, io) {
  if ((await io.read(`${arms}/memory.max`, 128)).toString().trim() !== 'max') {
    throw new HarnessError('cgroup_setup', 'arms memory.max must be max');
  }
  try {
    const value = (await io.read(`${arms}/cpu.max`, 128)).toString().trim();
    if (!/^max(?: [1-9][0-9]*)?$/u.test(value)) throw new HarnessError('cgroup_setup', 'arms cpu.max must be max');
  } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
}

// setupCgroup creates one accounting subtree beneath the calling delegated scope.
export async function setupCgroup(root = '/sys/fs/cgroup', dependencies = {}) {
  const io = { ...filesystem, self: () => readBounded('/proc/self/cgroup', 4096), pid: process.pid, ...dependencies };
  try {
    if (!isAbsolute(root) || !Number.isSafeInteger(io.pid) || io.pid <= 1) throw new HarnessError('cgroup_setup', 'root or PID');
    const scope = groupPath(root, (await io.self()).toString()), arms = `${scope}/arms`, harness = `${scope}/harness`;
    const controllers = (await io.read(`${scope}/cgroup.controllers`, 4096)).toString().trim().split(/\s+/u);
    if (!['memory', 'pids'].every((key) => controllers.includes(key))) throw new HarnessError('cgroup_setup', 'memory and pids controllers required');
    await io.mkdir(harness); await io.mkdir(arms);
    await io.write(`${harness}/cgroup.procs`, String(io.pid));
    await io.write(`${scope}/cgroup.subtree_control`, '+memory +pids');
    await io.write(`${arms}/pids.max`, '512');
    await unthrottled(arms, io);
    return { root, scope, arms, harness };
  } catch (cause) { throw new HarnessError('cgroup_setup', 'delegated scope setup refused', { cause }); }
}

function pidSet(pids) {
  if (!Array.isArray(pids) || pids.length < 1 || pids.length > 9
    || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 1) || new Set(pids).size !== pids.length) {
    throw new HarnessError('cgroup_membership', 'invalid arm PID set');
  }
  return [...pids].sort((a, b) => a - b);
}

// moveArmPids moves only binary PIDs, leaving Node runners in harness/.
export async function moveArmPids(group, pids, dependencies = {}) {
  const io = { ...filesystem, ...dependencies };
  try { for (const pid of pidSet(pids)) await io.write(`${group.arms}/cgroup.procs`, String(pid)); }
  catch (cause) { throw new HarnessError('cgroup_setup', 'move arm PID failed', { cause }); }
}

function scalar(text, key, code) {
  const lines = text.toString().trim().split('\n');
  const values = key === null ? lines : lines.filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1));
  if (values.length !== 1 || !/^[0-9]+$/u.test(values[0]) || !Number.isSafeInteger(Number(values[0]))) {
    throw new HarnessError(code, `invalid ${key ?? 'scalar'} accounting`);
  }
  return Number(values[0]);
}

function checkMembership(observed, expected, exited) {
  const actual = observed.length === 0 ? [] : pidSet(observed);
  if (actual.some((pid) => !expected.includes(pid))) {
    throw new HarnessError('cgroup_membership', 'foreign arm PID membership');
  }
  const missingPids = expected.filter((pid) => !actual.includes(pid) && !exited.has(pid));
  if (missingPids.length) {
    const error = new HarnessError('cgroup_membership', 'arm PID absent without exit record');
    error.missingPids = missingPids;
    throw error;
  }
}

// sampleCgroup requires exact membership unless supplied post-drain exit-record PIDs.
export async function sampleCgroup(group, pids, dependencies = {}) {
  const io = { ...filesystem, ...dependencies };
  try {
    const text = (await io.read(`${group.arms}/cgroup.procs`, 4096)).toString().trim();
    const observed = text ? text.split('\n').map(Number) : [];
    checkMembership(observed, pidSet(pids), dependencies.exited ?? new Set());
    return { usage_usec: scalar(await io.read(`${group.arms}/cpu.stat`, 4096), 'usage_usec', 'cgroup_accounting'),
      memory_peak_bytes: scalar(await io.read(`${group.arms}/memory.peak`, 128), null, 'cgroup_accounting'),
      pids_events_max: scalar(await io.read(`${group.arms}/pids.events`, 4096), 'max', 'cgroup_accounting') };
  } catch (cause) {
    if (cause instanceof HarnessError) throw cause;
    throw new HarnessError('cgroup_accounting', 'accounting read failed', { cause });
  }
}

// cgroupAccounting retains tick authority until the R38 A0 smoke comparison succeeds.
export function cgroupAccounting(before, after, cpuTickS) {
  const delta = after.usage_usec - before.usage_usec;
  if (!Number.isSafeInteger(delta) || delta < 0 || !Number.isFinite(cpuTickS) || cpuTickS < 0) {
    throw new HarnessError('cgroup_accounting', 'CPU counter regressed or invalid ticks');
  }
  if (after.pids_events_max > 0) throw new HarnessError('pids_cap', 'arms pids.events max is nonzero');
  return { cpu_cgroup_s: delta / 1000000, cpu_tick_s: cpuTickS, memory_peak_bytes: after.memory_peak_bytes,
    pids_events_max: after.pids_events_max, cpu_method: 'tick' };
}
