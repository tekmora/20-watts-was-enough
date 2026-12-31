// R39/R45 guest arm launch and accounting; R46; R47; R49; NO_RESULT development code.
import { access, chmod, chown, stat, rm, copyFile, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { armLeaseNames, armPorts, isArm, loadConfig } from './config.mjs';
import { traceIdentity, partitionTargetKey, requireArm } from './trace.mjs';
import { readBounded, writeExclusive, deadline, HarnessError } from './io.mjs';
import { startBounded, runBounded, stderrTail } from './process.mjs';
import { kubeTransport, createNodes, replayTrace, realClock } from './replay.mjs';
import { armUnits, schedulerConfig, nftRule, holderUid, VM_ROOT, VM_NODE, EFFECTIVE_CONFIG, GUEST_COMMANDS } from './vm-config.mjs';
import { setupCgroup, moveArmPids, sampleCgroup, cgroupAccounting } from './cgroup.mjs';
import { parseProcStat, armCpuCost } from './cpu.mjs';
import { copyAuditSegment } from './files.mjs';
import { etcdOffset, slowApplyCount } from './host-context.mjs';
import { prepareEtcdStorage, verifyEtcdStorage, etcdDbBytes } from './etcd-storage.mjs';

const GUEST_PATH = fileURLToPath(import.meta.url);
const io = (operation) => deadline(operation, 30000, 'guest filesystem');
const command = (file, argv, timeoutMs = 30000, options = {}) => runBounded(file, argv, { timeoutMs, ...options });
const guestConfig = () => loadConfig(EFFECTIVE_CONFIG, { allowEtcdStorageOverride: true });

async function guestApi(bounds) {
  return kubeTransport(JSON.parse((await readBounded(`${VM_ROOT}/kubeconfig.json`, 1048576)).toString('utf8')), { bounds });
}

// cleanupCell gives every arm the same empty pod and lease state before replay.
export async function cleanupCell(api, clock = realClock, config) {
  const deleted = await api.request('DELETE', '/api/v1/namespaces/default/pods', {
    apiVersion: 'v1', kind: 'DeleteOptions', gracePeriodSeconds: 0 }, 10000);
  if (deleted.code !== 200) throw new HarnessError('cleanup', 'deletecollection failed');
  const end = clock.now() + 60000;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await api.request('GET', '/api/v1/namespaces/default/pods?limit=1', undefined, Math.max(1, Math.ceil(Math.min(1000, end - clock.now()))));
    if (result.code === 200 && result.body.items.length === 0) break;
    if (attempt === 59 || clock.now() >= end) throw new HarnessError('cleanup_timeout', 'pods remain after 60 s');
    await clock.wait(Math.min(1000, Math.max(0, end - clock.now())));
  }
  for (const name of ['kube-scheduler', ...armLeaseNames(config)]) {
    const lease = await api.request('DELETE', `/apis/coordination.k8s.io/v1/namespaces/kube-system/leases/${name}`, undefined, 10000);
    if (![200, 404].includes(lease.code)) throw new HarnessError('cleanup', 'lease delete failed');
  }
}

const guestEffects = Object.freeze({ run: command, read: readBounded, write: writeExclusive,
  copy: (from, to) => io(() => copyFile(from, to)), owner: (path, uid) => io(() => chown(path, uid, 0)),
  mode: (path, mode) => io(() => chmod(path, mode)), clock: realClock });

function checkEphemeral(ports, range) {
  if (range.length !== 2 || !range.every(Number.isInteger) || range[0] < 1 || range[1] > 65535 || range[0] > range[1]
    || ports.some((port) => port >= range[0] && port <= range[1])) throw new HarnessError('arm_ports', 'ephemeral port overlap or invalid range');
}

function missingGuestCommands(names) {
  const detail = [...names].sort().join(',').slice(0, 1024);
  return Object.assign(new HarnessError('guest_command_missing', detail), { detail });
}

function guestSearchPath(env) {
  if (typeof env.PATH !== 'string' || env.PATH.length > 65536) throw missingGuestCommands(GUEST_COMMANDS);
  const paths = env.PATH.split(':');
  if (paths.length > 32 || paths.some((path) => path.length === 0)) throw missingGuestCommands(GUEST_COMMANDS);
  return paths;
}

async function executableRegularFile(path, effects) {
  try {
    await deadline(() => effects.access(path, constants.X_OK), 1000, 'guest command access');
    const info = await deadline(() => effects.stat(path), 1000, 'guest command stat');
    return info.isFile();
  } catch (cause) {
    if (['ENOENT', 'EACCES', 'ENOTDIR'].includes(cause.code)) return false;
    throw Object.assign(missingGuestCommands([path.slice(path.lastIndexOf('/') + 1)]), { cause });
  }
}

async function guestCommandPresent(name, paths, effects) {
  for (let index = 0; index < paths.length; index += 1) {
    if (await executableRegularFile(`${paths[index]}/${name}`, effects)) return true;
  }
  return false;
}

// checkGuestCommands checks staged-source preflight and the configureGuest second barrier.
export async function checkGuestCommands({ access: accessFile = access, stat: statFile = stat, env = process.env } = {}) {
  const paths = guestSearchPath(env), missing = [], effects = { access: accessFile, stat: statFile };
  for (const name of GUEST_COMMANDS) {
    if (!await guestCommandPresent(name, paths, effects)) missing.push(name);
  }
  if (missing.length) throw missingGuestCommands(missing);
}

// configureGuest installs R38 replica and read-only agent identities inside the guest only.
export async function configureGuest(config, dependencies = {}) {
  await checkGuestCommands(dependencies);
  const e = { ...guestEffects, ...dependencies }; config ??= await guestConfig();
  const range = (await e.read('/proc/sys/net/ipv4/ip_local_port_range', 128)).toString().trim().split(/\s+/u).map(Number);
  checkEphemeral([...armPorts(config.arm), 10260, 10261, 10262, 10263], range);
  const result = await e.run(`${VM_ROOT}/bin/kubectl`, ['--kubeconfig', `${VM_ROOT}/kubeconfig.yaml`,
    'config', 'view', '--raw', '--flatten', '--minify', '-o', 'json']);
  await e.write(`${VM_ROOT}/kubeconfig.json`, result.stdout);
  for (let replica = 1; replica <= 4; replica += 1) await configureReplica(replica, config, e);
  for (let agent = 0; agent < 4; agent += 1) await addUser(`c001-a${agent}`, config.arm.uids.agent_base + agent, e);
  await addUser('c001-g', config.arm.uids.aggregator, e);
  const resources = armRBAC();
  await e.run(`${VM_ROOT}/bin/kubectl`, ['--kubeconfig', `${VM_ROOT}/kubeconfig.yaml`, 'apply', '-f', '-'],
    30000, { input: JSON.stringify(resources) });
}

async function addUser(name, uid, e) {
  await e.run('useradd', ['--uid', String(uid), '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', name]);
}
async function configureReplica(replica, config, e) {
  await addUser(`c001-s${replica}`, 2000 + replica, e);
  const kubeconfig = `${VM_ROOT}/scheduler-${replica}.kubeconfig`;
  await e.copy(`${VM_ROOT}/kubeconfig.json`, kubeconfig);
  await e.owner(kubeconfig, 2000 + replica); await e.mode(kubeconfig, 0o600);
  const path = `${VM_ROOT}/scheduler-${replica}.json`;
  await e.write(path, JSON.stringify(schedulerConfig(config, kubeconfig)));
  await e.owner(path, 2000 + replica);
}

// armRBAC contains read authority only; agents cannot create pods/binding.
export function armRBAC() {
  return { apiVersion: 'v1', kind: 'List', items: [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'c001-agent', namespace: 'kube-system' } },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'c001-arm-read' }, rules: [
      { apiGroups: [''], resources: ['nodes', 'pods'], verbs: ['get', 'list', 'watch'] },
      { apiGroups: ['coordination.k8s.io'], resources: ['leases'], verbs: ['get', 'list', 'watch'] }] },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name: 'c001-arm-read' },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'c001-arm-read' },
      subjects: [{ kind: 'ServiceAccount', name: 'c001-agent', namespace: 'kube-system' }] }] };
}

// agentKubeconfigs creates one token-only, mode-0600 configuration per agent; none for the aggregator.
export async function agentKubeconfigs(directory, config, dependencies = {}) {
  const e = { ...guestEffects, ...dependencies };
  const document = JSON.parse((await e.read(`${VM_ROOT}/kubeconfig.json`, 1048576)).toString());
  if (document.clusters?.length !== 1) throw new HarnessError('arm_kubeconfig', 'one flattened guest cluster required');
  const paths = [];
  for (let agent = 0; agent < 4; agent += 1) {
    const token = await e.run(`${VM_ROOT}/bin/kubectl`, ['--kubeconfig', `${VM_ROOT}/kubeconfig.yaml`,
      'create', 'token', 'c001-agent', '--namespace', 'kube-system', '--duration', `${config.bounds.cell_wall_s + 600}s`]);
    const value = token.stdout.toString().trim();
    if (!value || value.length > 1048576 || /\s/u.test(value)) throw new HarnessError('arm_kubeconfig', 'invalid guest token output');
    const name = `c001-agent-${agent}`, path = `${directory}/agent-${agent}.kubeconfig`;
    const kubeconfig = { apiVersion: 'v1', kind: 'Config', clusters: document.clusters,
      users: [{ name, user: { token: value } }], contexts: [{ name, context: { cluster: document.clusters[0].name, user: name } }], 'current-context': name };
    await e.write(path, JSON.stringify(kubeconfig));
    await e.mode(path, 0o600); await e.owner(path, config.arm.uids.agent_base + agent); paths.push(path);
  }
  return paths;
}

// sampleCpu includes reaped binary time from the live runner, excluding runner CPU.
export async function sampleCpu(pids, dependencies = {}) {
  const e = { ...guestEffects, ...dependencies };
  const ticks = Number((await e.run('getconf', ['CLK_TCK'])).stdout.toString().trim());
  const records = [];
  for (const identity of pids) {
    const read = async (pid) => parseProcStat((await e.read(`/proc/${pid}/stat`, 65536)).toString(), ticks);
    let parent = await read(identity.parent), child = null;
    try { child = await read(identity.process ?? identity.scheduler); }
    catch (error) { if (error.code !== 'ENOENT') throw error; parent = await read(identity.parent); }
    records.push({ ...parent, cpu_s: parent.children_cpu_s + (child?.cpu_s ?? 0) });
  }
  return records;
}

async function waitSchedulerPid(pidFile, state, e = guestEffects) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (state.error) throw state.error;
    try { return JSON.parse((await e.read(pidFile, 128)).toString()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (attempt === 99) throw new HarnessError('scheduler_start', 'PID deadline');
    await e.clock.wait(100);
  }
}

// startSchedulers preserves the A0 executable path and runner identity.
export async function startSchedulers(replicas, directory, config, dependencies = {}) {
  const e = { ...guestEffects, start: startBounded, ...dependencies };
  const workers = [], pids = [];
  try {
    for (let replica = 1; replica <= replicas; replica += 1) {
      const pidFile = `${directory}/replica-${replica}.pid`;
      const worker = e.start('unshare', ['--uts', '--fork', '--kill-child=SIGKILL', VM_NODE, GUEST_PATH, 'replica', String(replica), pidFile],
        { timeoutMs: config.bounds.cell_wall_s * 1000 });
      const state = { worker, error: null };
      state.settled = worker.done.catch((error) => { state.error = error; });
      workers.push(state);
      pids.push({ ...await waitSchedulerPid(pidFile, state, e), pidFile });
    }
    if (pids.some((p) => !Number.isSafeInteger(p.parent) || !Number.isSafeInteger(p.scheduler) || p.parent <= 1 || p.scheduler <= 1)) throw new HarnessError('scheduler_pid', 'invalid PID');
    return { workers, pids };
  } catch (error) { await stopSchedulers({ workers, pids }, e); throw error; }
}

// stopSchedulers requests clean binary shutdown, waits at most six seconds, then kills owned groups.
export async function stopSchedulers({ workers, pids }, dependencies = {}) {
  const e = { ...guestEffects, kill: (pid, signal) => process.kill(pid, signal), ...dependencies };
  const signal = (pid, value) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new HarnessError('arm_pid', 'unsafe process group');
    try { e.kill(-pid, value); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  for (const identity of pids) signal(identity.process ?? identity.scheduler, 'SIGTERM');
  const end = e.clock.now() + 6000;
  for (let poll = 0; poll < 60 && e.clock.now() < end; poll += 1) {
    const exits = await Promise.all(pids.map((p) => exitExists(p, e)));
    if (exits.every(Boolean)) break;
    await e.clock.wait(Math.min(100, Math.max(0, end - e.clock.now())));
  }
  for (const identity of pids) signal(identity.process ?? identity.scheduler, 'SIGKILL');
  for (const state of workers) state.worker.stop();
  await deadline(() => Promise.all(workers.map((state) => state.settled)), 1000, 'runner shutdown');
}
async function exitExists(identity, e) {
  if (!identity.pidFile) return false;
  try { await e.read(`${identity.pidFile}.exit`, 16384); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function validateReplicaInvocation(replica, pidFile) {
  if (!Number.isInteger(replica) || replica < 1 || replica > 4 || typeof pidFile !== 'string'
    || !pidFile.startsWith(`${VM_ROOT}/cells/`)) throw new HarnessError('replica', 'invalid replica invocation');
}

// runReplica retains the A0 scheduler runner and its reaped child tick sums.
export async function runReplica(replica, pidFile, dependencies = {}) {
  const e = { ...guestEffects, start: startBounded, ...dependencies };
  const { run, start, write } = e, clock = { ...realClock, ...e.clock };
  validateReplicaInvocation(replica, pidFile);
  await run('hostname', [`c001-s${replica}`]);
  const worker = start(`${VM_ROOT}/bin/kube-scheduler`, ['--config', `${VM_ROOT}/scheduler-${replica}.json`,
    '--secure-port', String(10259 + replica), '--bind-address', '127.0.0.1'], { timeoutMs: 180000, uid: 2000 + replica, gid: 2000 + replica });
  let exit = null;
  const settled = worker.done.then(
    () => write(`${pidFile}.exit`, JSON.stringify({ replica, code: 0, signal: null, at: clock.wall() })),
    (error) => { exit = error.code; return write(`${pidFile}.exit`, JSON.stringify({
      replica, code: error.exit_code ?? null, signal: error.signal ?? null, reason: error.code,
      stderr_tail: stderrTail(error.stderr_tail ?? ''), at: clock.wall() })); });
  const observed = settled.catch((error) => { exit = error.code ?? 'scheduler_record_failure'; });
  await write(pidFile, JSON.stringify({ parent: process.pid, scheduler: worker.child.pid }));
  // Parent remains alive: reaped scheduler CPU is retained in cutime/cstime.
  for (let step = 0; step < 1800; step += 1) await clock.wait(100);
  worker.stop(); await observed;
  if (exit) throw new HarnessError(exit, 'scheduler terminated');
}

// partitionHandler isolates only replica UIDs; arms never consult the A0 election lease.
// Test: "R38 partition: arms isolate replica one without lease read; A0 keeps lease holder"
// Test: experiments/workstation/candidate-001/vm-run.test.mjs
// "VM config: pinned launch argv, binary-only cluster, scheduler profile and UID partition"
export async function partitionHandler(api, replicas, { arm, config, ...dependencies } = {}) {
  requireArm(arm);
  const e = { ...guestEffects, ...dependencies }, clock = e.clock;
  const document = JSON.parse((await e.read(`${VM_ROOT}/kubeconfig.json`, 1048576)).toString());
  const port = Number(new URL(document.clusters[0].cluster.server).port || 443);
  const ports = arm === 'A0' ? [port] : [port, ...armPorts(config.arm)];
  let isolated = false, uid = null;
  const events = [];
  const apply = async (active) => {
    if (events.length >= 2) throw new HarnessError('partition', 'partition transition bound');
    if (active) {
      uid = 2001;
      if (arm === 'A0') {
        const lease = await api.request('GET', '/apis/coordination.k8s.io/v1/namespaces/kube-system/leases/kube-scheduler', undefined, 1000);
        if (lease.code !== 200) throw new HarnessError('partition_holder', 'lease read failed');
        uid = holderUid(lease.body.spec?.holderIdentity, replicas);
      }
      await e.run('nft', ['-f', '-'], 1000, { input: nftRule(uid, ports) }); isolated = true;
    } else if (isolated) { await e.run('nft', ['delete', 'table', 'inet', 'c001'], 1000); isolated = false; }
    events.push({ active, uid, at: clock.wall() });
  };
  return { apply, events };
}

function cleanExit(record, stoppedAt) {
  if (record.code !== 0 || record.signal !== null || !Number.isFinite(Date.parse(record.at))) return false;
  return stoppedAt === null || Date.parse(record.at) >= Date.parse(stoppedAt);
}
function partitionExit(record, unit, isolated, arm) {
  if (unit.role !== 'replica' || isolated?.uid !== 2000 + unit.index || record.code !== 1 || record.signal !== null) return false;
  if (arm !== 'A0' && unit.index !== 1) return false;
  const at = Date.parse(record.at);
  return Number.isFinite(at) && at >= Date.parse(isolated.at);
}
async function readExit(path, optional, read) {
  try { return JSON.parse((await read(path, 16384)).toString()); }
  catch (cause) {
    if (cause.code === 'ENOENT' && optional) return null;
    throw new HarnessError('arm_exit_missing', 'exit record missing or invalid', { cause });
  }
}

function validateExit(record, unit, isolated, arm, stoppedAt) {
  if (!cleanExit(record, stoppedAt) && !partitionExit(record, unit, isolated, arm)) {
    throw new HarnessError(arm === 'A0' ? 'scheduler_exit' : `arm_exit_${record.code}`, 'unexpected process termination');
  }
}

// schedulerExits validates exact role/slot exit records at the partition boundary.
export async function schedulerExits(directory, replicas, partitionEvents, options = {}) {
  const arm = requireArm(options.arm);
  const { read = readBounded, units = armUnits(arm, replicas), stoppedAt = null } = options;
  const exits = [], isolated = partitionEvents.find((event) => event.active);
  for (const unit of units) {
    const record = await readExit(`${directory}/${unit.role}-${unit.index}.pid.exit`, arm === 'A0' && stoppedAt === null, read);
    if (record === null) continue;
    validateExit(record, unit, isolated, arm, stoppedAt);
    exits.push(record);
  }
  return exits;
}

const cellEffects = Object.freeze({ ...guestEffects, api: guestApi, cleanup: cleanupCell,
  mkdir: (path) => io(() => mkdir(path)), stat: (path) => io(() => stat(path)),
  etcdOffset, slowApplyCount, etcdDbBytes, copyAudit: copyAuditSegment, replay: replayTrace,
  startA0: startSchedulers, startArm: startArms, stop: stopSchedulers, sample: sampleCpu,
  setupGroup: setupCgroup, movePids: moveArmPids, groupSample: sampleCgroup });

async function waitCellStart(cellStart, clock) {
  if (!cellStart) return;
  const remaining = Date.parse(cellStart) - Date.parse(clock.wall());
  if (remaining < 0) throw new HarnessError('arm_start_late', 'arm PID placement exceeded cell start');
  await clock.wait(remaining);
}

async function exitedArmPids(identities, e) {
  const exited = new Set();
  for (const identity of identities) {
    if (await exitExists(identity, e)) exited.add(identity.process ?? identity.scheduler);
  }
  return exited;
}

// Missing post-drain PIDs need records; retry their record reads once after 1 s.
async function sampleAfterDrain(group, pids, identities, e) {
  const exited = await exitedArmPids(identities, e);
  try { return await e.groupSample(group, pids, { exited }); }
  catch (cause) {
    if (cause.code !== 'cgroup_membership' || !cause.missingPids) throw cause;
    await e.clock.wait(1000);
    const pending = identities.filter((p) => cause.missingPids.includes(p.process ?? p.scheduler));
    const written = await exitedArmPids(pending, e);
    return e.groupSample(group, pids, { exited: new Set([...exited, ...written]) });
  }
}

// observeCell samples the explicit arm using the shared R46 tick accounting.
export async function observeCell(trace, directory, config, e, state, cgroupRoot) {
  const arm = requireArm(trace.arm);
  const version = (await e.run('systemctl', ['--version'])).stdout.toString().split('\n')[0];
  if (!/^systemd 257(?:[ .(]|$)/u.test(version)) throw new HarnessError('cgroup_setup', 'systemd version requires source review');
  const group = await e.setupGroup(cgroupRoot);
  state.api = await e.api(config.bounds); const api = state.api; await e.cleanup(api, e.clock, config);
  state.offset = (await e.stat(`${VM_ROOT}/audit.jsonl`)).size;
  state.schedulers = arm === 'A0' ? await e.startA0(trace.cell.replicas, directory, config, e)
    : await e.startArm(trace, directory, config, e);
  const schedulers = state.schedulers;
  const pids = schedulers.pids.map((p) => p.process ?? p.scheduler);
  await e.movePids(group, pids);
  const partition = await partitionHandler(api, trace.cell.replicas, { arm, config, ...e });
  await waitCellStart(schedulers.cellStart, e.clock);
  const before = await e.sample(schedulers.pids), groupBefore = await e.groupSample(group, pids);
  const replay = await e.replay(trace, api, { clock: e.clock, partition: partition.apply, bounds: config.bounds });
  const groupAfter = await sampleAfterDrain(group, pids, schedulers.pids, e), after = await e.sample(schedulers.pids);
  const tick = armCpuCost(before, after, 0).scheduler_cpu_s;
  const result = { ...replay, before, after, partition_events: partition.events, audit_offset: state.offset,
    cell_start: schedulers.cellStart ?? replay.start_timestamp, systemd_version: version, ...cgroupAccounting(groupBefore, groupAfter, tick) };
  const stoppedAt = e.clock.wall(); await e.stop(schedulers, e); schedulers.stopped = true;
  result.exits = await schedulerExits(directory, trace.cell.replicas, partition.events,
    { arm, read: e.read, units: armUnits(arm, trace.cell.replicas), stoppedAt });
  return result;
}

// runGuestCell executes one run unit with injected guest, process, clock and cgroup effects.
export async function runGuestCell(tracePath, dependencies = {}) {
  const e = { ...cellEffects, ...dependencies }, config = dependencies.config ?? await guestConfig();
  const trace = guestRunTrace(JSON.parse((await e.read(tracePath, 67108864)).toString()), config, dependencies.arm);
  const directory = guestCellDirectory(trace, dependencies);
  await e.mkdir(directory); await e.mode(directory, 0o1777);
  const etcdStart = await e.etcdOffset();
  const state = { api: null, offset: null, schedulers: null };
  let failure, result = {};
  try {
    result = await observeCell(trace, directory, config, e, state, dependencies.cgroupRoot ?? '/sys/fs/cgroup');
  } catch (error) { failure = error; }
  const operations = cellFinalizers(e, state, result, etcdStart, config, directory);
  for (const operation of operations) { try { await operation(); } catch (error) { failure ??= error; } }
  if (failure) throw failure;
}

async function setupGuestNodes(path) {
  const nodes = JSON.parse((await readBounded(path, 67108864)).toString());
  const config = await guestConfig(), api = await guestApi(config.bounds);
  try { return await createNodes(nodes, api); } finally { api.close(); }
}

function guestCell(path, arm, unitId) {
  if (!/^\/opt\/c001\/traces\/[A-Za-z0-9-]{1,64}\.json$/u.test(path)) throw new HarnessError('guest_cli', 'trace path');
  return runGuestCell(path, { arm, unitId });
}

function removeRaw(path) {
  if (!/^\/opt\/c001\/cells\/[A-Za-z0-9-]{1,64}$/u.test(path)) throw new HarnessError('guest_cli', 'cell path');
  return io(() => rm(`${path}/raw.jsonl`));
}

export async function main(argv, dependencies = {}) {
  const runtime = dependencies.runtime ?? process;
  if (runtime.version !== 'v26.13.0' || runtime.platform !== 'linux' || runtime.getuid() !== 0) throw new HarnessError('guest', 'pinned Node in root VM required');
  const [mode, arg, extra] = argv;
  const operations = { preflight: () => checkGuestCommands(dependencies), configure: configureGuest, 'setup-nodes': () => setupGuestNodes(arg),
    'storage-prepare': async () => prepareEtcdStorage(await guestConfig()),
    'storage-verify': async () => verifyEtcdStorage(await guestConfig()),
    cell: () => guestCell(arg, extra, argv[3]), 'arm-runner': () => runArm(arg, Number(extra), argv[3]), replica: () => runReplica(Number(arg), extra), 'remove-raw': () => removeRaw(arg) };
  if (!Object.hasOwn(operations, mode)) throw new HarnessError('guest_cli', 'unknown command');
  return operations[mode]();
}

function guestFailureRecord(error, code) {
  return { schema: 2, code, cause_code: error.cause?.code ?? null,
    detail: typeof error.detail === 'string' ? error.detail.slice(0, 1024) : null };
}

async function writeGuestFailure(path, error, code, write) {
  try { await write(path, JSON.stringify(guestFailureRecord(error, code))); }
  catch (cause) { console.error(`guest_failure_record:${cause.code ?? 'unknown'}`); }
}

// reportGuestFailure preserves the guest fault classification without exposing configuration.
export async function reportGuestFailure(argv, error, { write = writeExclusive } = {}) {
  const code = error.code ?? 'guest_failure';
  const match = argv[1]?.match(/^\/opt\/c001\/traces\/([A-Za-z0-9-]{1,64})\.json$/u);
  if (argv[0] === 'cell' && match) {
    await writeGuestFailure(`${VM_ROOT}/failure-${match[1]}.json`, error, code, write);
  }
  console.error(`${code}: ${String(error.message).slice(0, 2000)}`.replace(/[\r\n]/gu, ' ')); process.exitCode = 1;
}

if (process.argv[1] === GUEST_PATH) {
  const argv = process.argv.slice(2);
  main(argv).catch((error) => reportGuestFailure(argv, error));
}

function commonArmFlags(config, trace, start, directory, unit) {
  const deadlineAt = new Date(Date.parse(start) + (config.arrivals.window_s + config.arrivals.drain_s) * 1000).toISOString();
  return ['--arm', trace.arm, '--cell-start', start, '--cell-deadline', deadlineAt,
    '--idle-timeout', `${config.bounds.cell_wall_s}s`, '--max-events', String(config.arm.max_events),
    '--event-queue', String(config.arm.event_queue), '--counters-max-bytes', String(config.arm.counters_max_bytes),
    '--counters-out', `${directory}/counters-${unit.role}-${unit.index}.json`];
}
function contextualFlags(config, trace, role) {
  const a4 = config.arm.A4;
  const classes = config.pod_classes[trace.cell.heterogeneity];
  const flags = ['--classes', classes.map((c) => `${c.cpu_m}:${c.memory_Mi}`).join(',')];
  if (role !== 'aggregator') flags.push('--epoch', String(a4.epoch), '--aggregator',
    `127.0.0.1:${config.arm.ports[role === 'replica' ? 'aggregator_replicas' : 'aggregator_agents']}`);
  return flags;
}
function replicaFlags(config, trace) {
  const addresses = Array.from({ length: 4 }, (_, a) => `127.0.0.1:${config.arm.ports.agent_base + a}`);
  const flags = ['--agents', addresses.join(','), '--request-timeout', `${config.bounds.request_timeout_ms}ms`,
    '--workers', String(config.arm.workers), '--max-pods', String(config.bounds.trace_pods_count),
    '--seed', String(trace.seed), '--phase', trace.phase, '--trace-id', String(trace.trace_id), '--scenario', String(trace.scenario),
    '--rehash-log-max', String(config.arm.rehash_log_max)];
  if (trace.arm === 'A2' || trace.arm.startsWith('A4')) flags.push('--cp', String(config.arm.cp_fraction), '--np', String(config.arm.np_fraction));
  if (['A3', 'A3f'].includes(trace.arm)) {
    for (const [flag, key] of [['eta', 'eta_fraction'], ['rho', 'rho_fraction'], ['window-s', 'window_s'],
      ['w0', 'initial_w'], ['theta-w', 'theta_w'], ['warmup-s', 'warmup_s']]) flags.push(`--${flag}`, String(config.A3[key]));
  }
  return flags;
}

function unitFlags(config, trace, cellStart, directory, unit) {
  const { role, index } = unit, argv = commonArmFlags(config, trace, cellStart, directory, unit);
  if (role === 'aggregator') argv.push('--listen-replicas', `127.0.0.1:${config.arm.ports.aggregator_replicas}`,
    '--listen-agents', `127.0.0.1:${config.arm.ports.aggregator_agents}`);
  else {
    argv.push('--index', String(role === 'replica' ? index - 1 : index), '--nodes', String(trace.cell.n),
      '--replicas', String(trace.cell.replicas), '--api-request-timeout', `${config.bounds.api_request_timeout_ms}ms`,
      '--kubeconfig', role === 'replica' ? `${VM_ROOT}/scheduler-${index}.kubeconfig` : `${directory}/agent-${index}.kubeconfig`);
    if (role === 'agent') argv.push('--listen', `127.0.0.1:${config.arm.ports.agent_base + index}`);
    else argv.push(...replicaFlags(config, trace));
  }
  if (trace.arm.startsWith('A4')) argv.push(...contextualFlags(config, trace, role));
  return argv;
}
function unitIdentity(unit, config, directory) {
  const { role, index } = unit;
  const identities = { replica: [2000 + index, `c001-s${index}`], agent: [config.arm.uids.agent_base + index, `c001-a${index}`],
    aggregator: [config.arm.uids.aggregator, 'c001-g'] };
  const [uid, hostname] = identities[role];
  return { ...unit, uid, hostname, binary: `${VM_ROOT}/bin/c001-${role}`, pidFile: `${directory}/${role}-${index}.pid` };
}

function validateArmTiming(trace, cellStart) {
  if (trace.arm === 'A0' || !['development', 'confirmation'].includes(trace.phase)
    || !Number.isSafeInteger(trace.trace_id) || trace.trace_id < 0 || !Number.isInteger(trace.scenario)
    || trace.scenario < 0 || trace.scenario > 9 || !Number.isFinite(Date.parse(cellStart))) throw new HarnessError('arm', 'invalid arm run identity');
}

// armLaunchPlan produces bounded role-specific binaries, UIDs, hostnames and exact flag lists.
export function armLaunchPlan(config, trace, cellStart, directory) {
  const units = armUnits(trace.arm, trace.cell.replicas);
  validateArmTiming(trace, cellStart);
  if (config.development_arms.includes(trace.arm) && trace.phase !== 'development') throw new HarnessError('arm', 'development ablation in confirmation');
  return units.map((unit) => ({ ...unitIdentity(unit, config, directory), argv: unitFlags(config, trace, cellStart, directory, unit) }));
}

// startArms spawns bounded runners then publishes a shared start barrier after the last runner spawn.
export async function startArms(trace, directory, config, dependencies = {}) {
  const e = { ...guestEffects, start: startBounded, ...dependencies }, workers = [], pids = [];
  armLaunchPlan(config, trace, e.clock.wall(), directory);
  await agentKubeconfigs(directory, config, e);
  try {
    const units = armUnits(trace.arm, trace.cell.replicas);
    for (const unit of units) {
      const worker = e.start('unshare', ['--uts', '--fork', '--kill-child=SIGKILL', VM_NODE, GUEST_PATH,
        'arm-runner', unit.role, String(unit.index), `${directory}/${unit.role}-${unit.index}.pid`],
      { timeoutMs: config.bounds.cell_wall_s * 1000, outputCap: config.bounds.subprocess_output_bytes });
      const state = { worker, error: null };
      state.settled = worker.done.catch((error) => { state.error = error; }); workers.push(state);
    }
    const cellStart = new Date(Date.parse(e.clock.wall()) + config.arm.start_grace_s * 1000).toISOString();
    const plan = armLaunchPlan(config, trace, cellStart, directory);
    await e.write(`${directory}/launch.json`, JSON.stringify(plan));
    for (let i = 0; i < plan.length; i += 1) {
      const identity = await waitSchedulerPid(plan[i].pidFile, workers[i], e);
      if (![identity.parent, identity.process].every((pid) => Number.isSafeInteger(pid) && pid > 1)) throw new HarnessError('arm_pid', 'invalid process PID');
      pids.push({ ...identity, pidFile: plan[i].pidFile });
    }
    return { workers, pids, cellStart };
  } catch (error) { await stopSchedulers({ workers, pids }, e); throw error; }
}

async function readLaunch(pidFile, e) {
  const directory = pidFile.slice(0, pidFile.lastIndexOf('/'));
  for (let poll = 0; poll < 1800; poll += 1) {
    try {
      const plan = JSON.parse((await e.read(`${directory}/launch.json`, 65536)).toString());
      if (!Array.isArray(plan) || plan.length < 1 || plan.length > 9) throw new HarnessError('arm_runner', 'launch plan cap');
      return plan;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await e.clock.wait(100);
  }
  throw new HarnessError('arm_start_late', 'launch barrier deadline');
}

// runArm holds the same live-parent tick accounting boundary as runReplica.
export async function runArm(role, index, pidFile, dependencies = {}) {
  const e = { ...guestEffects, start: startBounded, parentPid: process.pid, ...dependencies };
  const safePath = /^\/opt\/c001\/cells\/[A-Za-z0-9-]{1,64}\/(?:replica-[1-4]|agent-[0-3]|aggregator-0)\.pid$/u;
  if (!safePath.test(pidFile) || !pidFile.endsWith(`/${role}-${index}.pid`)) throw new HarnessError('arm_runner', 'invalid runner invocation');
  const plan = await readLaunch(pidFile, e), position = plan.findIndex((u) => u.role === role && u.index === index), unit = plan[position];
  if (!unit || unit.pidFile !== pidFile) throw new HarnessError('arm_runner', 'runner absent from launch plan');
  if (position > 0) await waitSchedulerPid(plan[position - 1].pidFile, {}, e);
  await e.run('hostname', [unit.hostname]);
  const worker = e.start(unit.binary, unit.argv, { timeoutMs: 180000, uid: unit.uid, gid: unit.uid });
  const finish = (code, signal, extra = {}) => e.write(`${pidFile}.exit`, JSON.stringify({ role, index, code, signal, at: e.clock.wall(), ...extra }));
  const settled = worker.done.then((result) => finish(result.code ?? 0, result.signal ?? null),
    (error) => finish(error.exit_code ?? null, error.signal ?? null, { reason: error.code, stderr_tail: stderrTail(error.stderr_tail ?? '') }));
  const outcome = settled.then(() => null, (error) => error);
  await e.write(pidFile, JSON.stringify({ parent: e.parentPid, process: worker.child.pid }));
  for (let step = 0; step < 1800; step += 1) await e.clock.wait(100);
  worker.stop(); const error = await outcome;
  if (error) throw new HarnessError('arm_runner', 'exit recording failed', { cause: error });
}

// partitionTarget selects the recorded arm-specific target without changing trace bytes.
export function partitionTarget(config, trace, arm) {
  if (!trace.partition) return null;
  const key = partitionTargetKey(arm);
  const target = trace.partition[key];
  if (target !== config.grid[key]) throw new HarnessError('partition', 'trace partition target mismatch');
  return target;
}

// guestRunTrace derives trace identity while requiring the CLI arm and development phase.
export function guestRunTrace(stored, config, requestedArm) {
  if (Object.hasOwn(stored, 'arm')) throw new HarnessError('arm', 'stored trace must be arm-free');
  if (Object.hasOwn(stored, 'phase') && stored.phase !== 'development') throw new HarnessError('phase', 'development trace required');
  const arm = requireArm(requestedArm);
  if (!isArm(config, arm)) throw new HarnessError('arm', 'unknown run arm');
  const trace = { ...stored, arm, phase: 'development', trace_id: stored.trace_id ?? traceIdentity(config, stored.cell),
    scenario: stored.scenario ?? config.grid.scenarios.findIndex((s) => s.replicas === stored.cell.replicas && s.partition === stored.cell.partition) };
  if (trace.partition) trace.partition = { ...trace.partition, target: partitionTarget(config, trace, arm) };
  return trace;
}

function cellFinalizers(e, state, result, etcdStart, config, directory) {
  return [async () => { result.etcd_slow_apply_count = await e.slowApplyCount(etcdStart); },
    async () => { result.etcd_db_bytes = await e.etcdDbBytes(); result.etcd_storage = config.cluster.etcd_storage; },
    () => state.schedulers && !state.schedulers.stopped && e.stop(state.schedulers, e), () => state.api?.close(),
    () => e.write(`${directory}/replay.json`, JSON.stringify(result)),
    () => state.offset !== null && e.copyAudit(`${VM_ROOT}/audit.jsonl`, `${directory}/raw.jsonl`, state.offset, config.bounds.audit_segment_bytes)];
}

function guestCellDirectory(trace, dependencies) {
  const unitId = dependencies.unitId ?? trace.cell.id;
  if (!/^[A-Za-z0-9-]{1,64}$/u.test(unitId)) throw new HarnessError('arm', 'run unit id');
  return `${VM_ROOT}/cells/${unitId}`;
}
