import { chmod, chown, stat, rm, copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { readBounded, writeExclusive, deadline, HarnessError } from './io.mjs';
import { startBounded, runBounded, stderrTail } from './process.mjs';
import { kubeTransport, createNodes, replayTrace, realClock } from './replay.mjs';
import { schedulerConfig, nftRule, holderUid, VM_ROOT, VM_NODE, EFFECTIVE_CONFIG } from './vm-config.mjs';
import { parseProcStat } from './cpu.mjs';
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

async function cleanupCell(api) {
  const deleted = await api.request('DELETE', '/api/v1/namespaces/default/pods', {
    apiVersion: 'v1', kind: 'DeleteOptions', gracePeriodSeconds: 0 }, 10000);
  if (deleted.code !== 200) throw new HarnessError('cleanup', 'deletecollection failed');
  const end = realClock.now() + 60000;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = await api.request('GET', '/api/v1/namespaces/default/pods?limit=1', undefined, Math.max(1, Math.ceil(Math.min(1000, end - realClock.now()))));
    if (result.code === 200 && result.body.items.length === 0) break;
    if (attempt === 59 || realClock.now() >= end) throw new HarnessError('cleanup_timeout', 'pods remain after 60 s');
    await realClock.wait(Math.min(1000, Math.max(0, end - realClock.now())));
  }
  const lease = await api.request('DELETE', '/apis/coordination.k8s.io/v1/namespaces/kube-system/leases/kube-scheduler', undefined, 10000);
  if (![200, 404].includes(lease.code)) throw new HarnessError('cleanup', 'lease delete failed');
}

async function configureGuest() {
  const config = await guestConfig();
  const result = await command(`${VM_ROOT}/bin/kubectl`, ['--kubeconfig', `${VM_ROOT}/kubeconfig.yaml`,
    'config', 'view', '--raw', '--flatten', '--minify', '-o', 'json']);
  // Generated VM-only material; never reads a host kubeconfig.
  await writeExclusive(`${VM_ROOT}/kubeconfig.json`, result.stdout);
  for (let replica = 1; replica <= 4; replica += 1) {
    await command('useradd', ['--uid', String(2000 + replica), '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', `c001-s${replica}`]);
    const kubeconfig = `${VM_ROOT}/scheduler-${replica}.kubeconfig`;
    await io(() => copyFile(`${VM_ROOT}/kubeconfig.json`, kubeconfig));
    await io(() => chown(kubeconfig, 2000 + replica, 0));
    await io(() => chmod(kubeconfig, 0o600));
    const path = `${VM_ROOT}/scheduler-${replica}.json`;
    await writeExclusive(path, JSON.stringify(schedulerConfig(config, kubeconfig)));
    await io(() => chown(path, 2000 + replica, 0));
  }
}

async function sampleCpu(pids) {
  const ticks = Number((await command('getconf', ['CLK_TCK'])).stdout.toString().trim());
  const records = [];
  for (const identity of pids) {
    const read = async (pid) => parseProcStat((await readBounded(`/proc/${pid}/stat`, 65536)).toString(), ticks);
    let parent = await read(identity.parent), child = null;
    try { child = await read(identity.scheduler); }
    catch (error) { if (error.code !== 'ENOENT') throw error; parent = await read(identity.parent); }
    records.push({ ...parent, cpu_s: parent.children_cpu_s + (child?.cpu_s ?? 0) });
  }
  return records;
}

async function waitSchedulerPid(pidFile, state) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (state.error) throw state.error;
    try { return JSON.parse((await readBounded(pidFile, 128)).toString()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (attempt === 99) throw new HarnessError('scheduler_start', 'PID deadline');
    await realClock.wait(100);
  }
}

async function startSchedulers(replicas, directory, config) {
  const workers = [], pids = [];
  try {
    for (let replica = 1; replica <= replicas; replica += 1) {
      const pidFile = `${directory}/replica-${replica}.pid`;
      const worker = startBounded('unshare', ['--uts', '--fork', '--kill-child=SIGKILL', VM_NODE, GUEST_PATH, 'replica', String(replica), pidFile],
        { timeoutMs: config.bounds.cell_wall_s * 1000 });
      const state = { worker, error: null };
      state.settled = worker.done.catch((error) => { state.error = error; });
      workers.push(state);
      pids.push(await waitSchedulerPid(pidFile, state));
    }
    if (pids.some((p) => !Number.isSafeInteger(p.parent) || !Number.isSafeInteger(p.scheduler) || p.parent <= 1 || p.scheduler <= 1)) throw new HarnessError('scheduler_pid', 'invalid PID');
    return { workers, pids };
  } catch (error) { await stopSchedulers({ workers, pids }); throw error; }
}

async function stopSchedulers({ workers, pids }) {
  for (const identity of pids) {
    if (!Number.isSafeInteger(identity.scheduler) || identity.scheduler <= 1) continue;
    try { process.kill(-identity.scheduler, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  for (const state of workers) state.worker.stop();
  await Promise.all(workers.map((state) => state.settled));
}

export async function runReplica(replica, pidFile, { run = command, start = startBounded, write = writeExclusive, clock = realClock } = {}) {
  if (!Number.isInteger(replica) || replica < 1 || replica > 4 || !pidFile.startsWith(`${VM_ROOT}/cells/`)) {
    throw new HarnessError('replica', 'invalid replica invocation');
  }
  await run('hostname', [`c001-s${replica}`]);
  const worker = start(`${VM_ROOT}/bin/kube-scheduler`, ['--config', `${VM_ROOT}/scheduler-${replica}.json`,
    '--secure-port', String(10259 + replica), '--bind-address', '127.0.0.1'], { timeoutMs: 180000, uid: 2000 + replica, gid: 2000 + replica });
  let exit = null;
  const settled = worker.done.then(
    () => write(`${pidFile}.exit`, JSON.stringify({ replica, code: 0, signal: null, at: new Date().toISOString() })),
    (error) => { exit = error.code; return write(`${pidFile}.exit`, JSON.stringify({
      replica, code: error.exit_code ?? null, signal: error.signal ?? null, reason: error.code,
      stderr_tail: stderrTail(error.stderr_tail ?? ''), at: new Date().toISOString() })); });
  const observed = settled.catch((error) => { exit = error.code ?? 'scheduler_record_failure'; });
  await write(pidFile, JSON.stringify({ parent: process.pid, scheduler: worker.child.pid }));
  // Parent remains alive: reaped scheduler CPU is retained in cutime/cstime.
  for (let step = 0; step < 1800; step += 1) await clock.wait(100);
  worker.stop(); await observed;
  if (exit) throw new HarnessError(exit, 'scheduler terminated');
}

async function partitionHandler(api, replicas) {
  const document = JSON.parse((await readBounded(`${VM_ROOT}/kubeconfig.json`, 1048576)).toString());
  const port = Number(new URL(document.clusters[0].cluster.server).port || 443);
  let isolated = false, uid = null;
  const events = [];
  const apply = async (active) => {
    if (active) {
      const lease = await api.request('GET', '/apis/coordination.k8s.io/v1/namespaces/kube-system/leases/kube-scheduler', undefined, 1000);
      if (lease.code !== 200) throw new HarnessError('partition_holder', 'lease read failed');
      uid = holderUid(lease.body.spec?.holderIdentity, replicas);
      await command('nft', ['-f', '-'], 1000, { input: nftRule(uid, port) }); isolated = true;
    } else if (isolated) {
      await command('nft', ['delete', 'table', 'inet', 'c001'], 1000); isolated = false;
    }
    events.push({ active, uid, at: new Date().toISOString() });
  };
  return { apply, events };
}

async function schedulerExits(directory, replicas, partitionEvents) {
  const exits = [], isolated = partitionEvents.find((event) => event.active);
  for (let replica = 1; replica <= replicas; replica += 1) {
    let record;
    try { record = JSON.parse((await readBounded(`${directory}/replica-${replica}.pid.exit`, 16384)).toString()); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (['subprocess_output_cap', 'subprocess_timeout'].includes(record.reason)) throw new HarnessError(record.reason, 'scheduler process bound');
    if (isolated?.uid !== 2000 + replica || record.code !== 1 || record.signal !== null
      || Date.parse(record.at) < Date.parse(isolated.at)) throw new HarnessError('scheduler_exit', 'unexpected scheduler termination');
    exits.push(record);
  }
  return exits;
}

async function runGuestCell(tracePath) {
  const config = await guestConfig(), trace = JSON.parse((await readBounded(tracePath, 67108864)).toString());
  const directory = `${VM_ROOT}/cells/${trace.cell.id}`;
  await io(() => mkdir(directory));
  const etcdStart = await etcdOffset();
  let api, offset = null, schedulers, failure, result = {};
  try {
    api = await guestApi(config.bounds);
    await cleanupCell(api);
    offset = (await io(() => stat(`${VM_ROOT}/audit.jsonl`))).size;
    schedulers = await startSchedulers(trace.cell.replicas, directory, config);
    const before = await sampleCpu(schedulers.pids);
    const partition = await partitionHandler(api, trace.cell.replicas);
    const replay = await replayTrace(trace, api, { partition: partition.apply, bounds: config.bounds });
    const after = await sampleCpu(schedulers.pids);
    if (schedulers.workers.some((w) => w.error)) throw new HarnessError('scheduler_exit', 'scheduler exited during cell');
    const exits = await schedulerExits(directory, trace.cell.replicas, partition.events);
    result = { ...replay, before, after, exits, partition_events: partition.events, audit_offset: offset };
  } catch (error) { failure = error; }
  finally {
    result.etcd_slow_apply_count = await slowApplyCount(etcdStart);
    result.etcd_db_bytes = await etcdDbBytes();
    result.etcd_storage = config.cluster.etcd_storage;
    for (const operation of [() => schedulers && stopSchedulers(schedulers), () => api?.close(),
      () => writeExclusive(`${directory}/replay.json`, JSON.stringify(result)),
      () => offset !== null && copyAuditSegment(`${VM_ROOT}/audit.jsonl`, `${directory}/raw.jsonl`, offset, config.bounds.audit_segment_bytes)]) {
      try { await operation(); } catch (error) { failure ??= error; }
    }
  }
  if (failure) throw failure;
}

async function setupGuestNodes(path) {
  const nodes = JSON.parse((await readBounded(path, 67108864)).toString());
  const config = await guestConfig(), api = await guestApi(config.bounds);
  try { return await createNodes(nodes, api); } finally { api.close(); }
}

function guestCell(path) {
  if (!/^\/opt\/c001\/traces\/[a-z0-9-]{1,48}\.json$/u.test(path)) throw new HarnessError('guest_cli', 'trace path');
  return runGuestCell(path);
}

function removeRaw(path) {
  if (!/^\/opt\/c001\/cells\/[a-z0-9-]{1,48}$/u.test(path)) throw new HarnessError('guest_cli', 'cell path');
  return io(() => rm(`${path}/raw.jsonl`));
}

async function main(argv) {
  if (process.version !== 'v26.13.0' || process.platform !== 'linux' || process.getuid() !== 0) throw new HarnessError('guest', 'pinned Node in root VM required');
  const [mode, arg, extra] = argv;
  const operations = { configure: configureGuest, 'setup-nodes': () => setupGuestNodes(arg),
    'storage-prepare': async () => prepareEtcdStorage(await guestConfig()),
    'storage-verify': async () => verifyEtcdStorage(await guestConfig()),
    cell: () => guestCell(arg), replica: () => runReplica(Number(arg), extra), 'remove-raw': () => removeRaw(arg) };
  if (!Object.hasOwn(operations, mode)) throw new HarnessError('guest_cli', 'unknown command');
  return operations[mode]();
}

export async function reportGuestFailure(argv, error, { write = writeExclusive } = {}) {
  const code = error.code ?? 'guest_failure';
  const match = argv[1]?.match(/^\/opt\/c001\/traces\/([a-z0-9-]{1,48})\.json$/u);
  if (argv[0] === 'cell' && match) {
    try { await write(`${VM_ROOT}/failure-${match[1]}.json`, JSON.stringify({
      schema: 2, code, cause_code: error.cause?.code ?? null, detail: typeof error.detail === 'string' ? error.detail.slice(0, 1024) : null })); }
    catch (cause) { console.error(`guest_failure_record:${cause.code ?? 'unknown'}`); }
  }
  console.error(`${code}: ${String(error.message).slice(0, 2000)}`.replace(/[\r\n]/gu, ' ')); process.exitCode = 1;
}

if (process.argv[1] === GUEST_PATH) {
  const argv = process.argv.slice(2);
  main(argv).catch((error) => reportGuestFailure(argv, error));
}
