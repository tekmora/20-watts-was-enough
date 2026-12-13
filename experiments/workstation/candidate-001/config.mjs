// R39/R45 frozen arm identities and bounds; R47; R48; NO_RESULT development code.
import { WILLIAMS_CYCLE } from './plan.mjs';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { readBounded, sha256, HarnessError } from './io.mjs';
import identity from './config.identity.json' with { type: 'json' };
import committed from './harness.config.json' with { type: 'json' };

// isArm checks membership in the frozen primary and development arm sets.
export function isArm(config, arm) {
  return [...config.arms, ...config.development_arms].includes(arm);
}

// COMMITTED_ETCD_STORAGE anchors the permitted development storage override.
export const COMMITTED_ETCD_STORAGE = committed.cluster.etcd_storage;

const CONFIG_KEYS = ['schema', 'artifact', 'authority', 'arms', 'pins', 'vm', 'cluster', 'scheduler',
  'audit_policy', 'node_classes', 'pod_classes', 'pod', 'arrivals', 'grid', 'calibration',
  'lambda_pods_s', 'analysis', 'primary', 'seeds', 'run_order', 'A3', 'arm', 'arm_build', 'development_arms', 'bounds', 'energy'];

function freezeTree(value) {
  const queue = [value];
  for (let step = 0; step < 10000 && queue.length > 0; step += 1) {
    const item = queue.pop();
    if (item && typeof item === 'object') { queue.push(...Object.values(item)); Object.freeze(item); }
  }
  if (queue.length) throw new HarnessError('config', 'configuration nesting cap');
  return value;
}

function validRates(rates) {
  if (!Array.isArray(rates) || rates.length !== 3) return false;
  if (rates.every((rate) => rate === null)) return true;
  return rates.every((rate, index) => Number.isSafeInteger(rate) && rate > 0 && rate <= 550
    && (index === 0 || rate > rates[index - 1]));
}

// validateReplayBounds validates or loads the frozen NO_RESULT configuration boundary.
export function validateReplayBounds(bounds) {
  for (const [key, maximum] of [['replay_inflight', 1024],
    ['watch_bytes_per_pod', Math.floor(Number.MAX_SAFE_INTEGER / 100000)],
    ['watch_events_per_pod', Math.floor(Number.MAX_SAFE_INTEGER / 100000)]]) {
    if (!Number.isSafeInteger(bounds?.[key]) || bounds[key] < 1 || bounds[key] > maximum) {
      throw new HarnessError('config', `invalid bounds.${key}`);
    }
  }
}

// validateEtcdStorage validates or loads the frozen NO_RESULT configuration boundary.
export function validateEtcdStorage(cluster, bounds) {
  if (!['disk', 'tmpfs'].includes(cluster?.etcd_storage)) throw new HarnessError('config', 'invalid cluster.etcd_storage');
  if (!Number.isSafeInteger(bounds?.etcd_tmpfs_MiB) || bounds.etcd_tmpfs_MiB < 512 || bounds.etcd_tmpfs_MiB > 4096) {
    throw new HarnessError('config', 'invalid bounds.etcd_tmpfs_MiB');
  }
}

// validateBlockStartBounds validates or loads the frozen NO_RESULT configuration boundary.
export function validateBlockStartBounds(bounds) {
  const psi = bounds?.block_start_psi_cpu_some_avg10_max;
  if (!Number.isFinite(psi) || psi < 0 || psi > 100) {
    throw new HarnessError('config', 'invalid bounds.block_start_psi_cpu_some_avg10_max');
  }
  const memory = bounds?.block_start_mem_available_min_GiB;
  if (!Number.isSafeInteger(memory) || memory < 1 || memory > 1024) {
    throw new HarnessError('config', 'invalid bounds.block_start_mem_available_min_GiB');
  }
}

// validateConfig validates or loads the frozen NO_RESULT configuration boundary.
export function validateConfig(value, { allowEtcdStorageOverride = false } = {}) {
  if (!exactKeys(value, CONFIG_KEYS)) throw new HarnessError('config', 'unknown or missing configuration keys');
  if (!exactKeys(value.bounds, Object.keys(committed.bounds))) throw new HarnessError('config', 'unknown or missing bounds keys');
  validateArmConfig(value);
  validateLeasePolicy(value);
  validateReplayBounds(value.bounds);
  validateEtcdStorage(value.cluster, value.bounds);
  validateBlockStartBounds(value.bounds);
  validateShardCycles(value);
  if (!validRates(value.lambda_pods_s)) throw new HarnessError('config', 'invalid frozen arrival rates');
  const immutable = { ...value };
  if (allowEtcdStorageOverride) immutable.cluster = { ...value.cluster, etcd_storage: COMMITTED_ETCD_STORAGE };
  if (configIdentity(immutable) !== identity.sha256) {
    throw new HarnessError('config', 'frozen parameters, units, keys or pins differ');
  }
  return freezeTree(structuredClone(value));
}

// withEtcdStorage validates or loads the frozen NO_RESULT configuration boundary.
export function withEtcdStorage(config, storage) {
  if (storage === undefined) return config;
  return validateConfig({ ...config, cluster: { ...config.cluster, etcd_storage: storage } }, { allowEtcdStorageOverride: true });
}

// loadConfig validates or loads the frozen NO_RESULT configuration boundary.
export async function loadConfig(path = new URL('./harness.config.json', import.meta.url), options) {
  const bytes = await readBounded(path, 65536);
  return validateConfig(JSON.parse(bytes.toString('utf8')), options);
}

// configIdentity is the single canonical frozen-configuration hash implementation.
export function configIdentity(config) {
  return sha256(canonicalJson({ ...config, lambda_pods_s: [null, null, null] }));
}

function requireConfig(valid, field) {
  if (!valid) throw new HarnessError('config', `invalid ${field}`);
}
function integer(value, min, max) { return Number.isSafeInteger(value) && value >= min && value <= max; }
function fraction(value) { return Number.isFinite(value) && value > 0 && value <= 1; }
function hash(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value); }

// armPorts returns the six bounded, distinct control ports (excluding the API port).
export function armPorts(arm) {
  return [...Array.from({ length: 4 }, (_, a) => arm.ports.agent_base + a),
    arm.ports.aggregator_replicas, arm.ports.aggregator_agents];
}
function validateArmIdentity(arm) {
  requireConfig(exactKeys(arm.uids, ['agent_base', 'aggregator']), 'arm.uids');
  const uids = [...Array.from({ length: 4 }, (_, a) => arm.uids.agent_base + a), arm.uids.aggregator];
  requireConfig(uids.every((uid) => integer(uid, 1000, 65534) && (uid < 2001 || uid > 2004))
    && new Set(uids).size === 5, 'arm.uids');
  requireConfig(exactKeys(arm.ports, ['agent_base', 'aggregator_replicas', 'aggregator_agents']), 'arm.ports');
  const ports = armPorts(arm);
  requireConfig(ports.every((port) => integer(port, 1024, 32767) && (port < 10260 || port > 10263))
    && new Set(ports).size === 6, 'arm.ports');
}
function validateArmBuild(build) {
  requireConfig(exactKeys(build, ['go_version', 'goos', 'goarch', 'goamd64', 'cgo_enabled', 'flags', 'go_sum', 'binaries']), 'arm_build');
  requireConfig(build.go_version === 'go1.27.4-X:nodwarf5' && build.goos === 'linux' && build.goarch === 'amd64'
    && build.goamd64 === 'v1' && build.cgo_enabled === 0, 'arm_build platform');
  requireConfig(Array.isArray(build.flags) && canonicalJson(build.flags) === canonicalJson(['-trimpath', '-buildvcs=false', '-mod=readonly']), 'arm_build.flags');
  requireConfig(hash(build.go_sum) && exactKeys(build.binaries, ['c001-replica', 'c001-agent', 'c001-aggregator'])
    && Object.values(build.binaries).every(hash), 'arm_build hashes');
}
function validateA3(a3) {
  requireConfig(exactKeys(a3, ['reinforcement', 'eta_fraction', 'decay', 'rho_fraction', 'window_s', 'initial_w', 'theta_w', 'warmup_s']), 'A3');
  requireConfig(a3.reinforcement === 'w + eta * (1 - w)' && a3.decay === '(1 - rho) * w', 'A3 functions');
  for (const key of ['eta_fraction', 'rho_fraction', 'initial_w', 'theta_w']) requireConfig(fraction(a3[key]), `A3.${key}`);
  requireConfig(integer(a3.window_s, 1, 60) && integer(a3.warmup_s, 0, 60), 'A3 times');
}
function validateA4(a4) {
  // No process restarts inside a cell: one epoch orders each reporter's sequence.
  requireConfig(exactKeys(a4, ['epoch']) && integer(a4.epoch, 1, Number.MAX_SAFE_INTEGER), 'arm.A4');
}

// validateArmConfig validates each R38 field independently of the frozen identity.
export function validateArmConfig(value) {
  requireConfig(canonicalJson(value.arms) === canonicalJson(['A0', 'A1', 'A2', 'A3', 'A3f', 'A4']), 'arms');
  requireConfig(canonicalJson(value.development_arms) === canonicalJson(['A4-noctx', 'A4-nogate']), 'development_arms');
  const arm = value.arm;
  requireConfig(exactKeys(arm, ['agents', 'uids', 'ports', 'workers', 'event_queue', 'max_events', 'cp_fraction', 'np_fraction',
    'A4', 'start_grace_s', 'rehash_log_max', 'counters_max_bytes']), 'arm');
  requireConfig(arm.agents === 4, 'arm.agents'); validateArmIdentity(arm);
  for (const [key, min, max] of [['workers', 1, 512], ['event_queue', 1, 8192], ['max_events', 1, 33554432],
    ['start_grace_s', 1, 60], ['rehash_log_max', 1, 4096], ['counters_max_bytes', 1, 1048576]]) {
    requireConfig(integer(arm[key], min, max), `arm.${key}`);
  }
  requireConfig(fraction(arm.cp_fraction) && fraction(arm.np_fraction), 'arm fractions');
  validateA4(arm.A4); validateA3(value.A3); validateArmBuild(value.arm_build);
  requireConfig(integer(value.bounds.api_request_timeout_ms, 1, 60000), 'bounds.api_request_timeout_ms');
  requireConfig(integer(value.bounds.lease_writes_count, 1, 4096), 'bounds.lease_writes_count');
  const order = value.run_order.arm_order;
  requireConfig(exactKeys(order, ['rule', 'first_row']) && order.rule === 'williams-cell-major'
    && canonicalJson(order.first_row) === canonicalJson([0, 1, 5, 2, 4, 3]), 'run_order.arm_order');
}

// armLeaseNames derives all replica lease names from the scenario grid.
export function armLeaseNames(config) {
  const values = config.grid?.scenarios?.map((scenario) => scenario.replicas);
  requireConfig(Array.isArray(values) && values.length > 0 && values.length <= 32
    && values.every((v) => integer(v, 1, 4)), 'grid replicas');
  return Array.from({ length: Math.max(...values) }, (_, i) => `c001-arm-s${i}`);
}

// validateLeasePolicy checks R45 create coverage and the exact grid-derived update names.
export function validateLeasePolicy(config) {
  const rules = config.audit_policy?.rules;
  requireConfig(Array.isArray(rules) && rules.length <= 64, 'audit_policy');
  const leaseRules = rules.flatMap((rule, index) => (rule.resources ?? []).filter((resource) =>
    resource.group === 'coordination.k8s.io' && resource.resources?.includes('leases'))
    .map((resource) => ({ rule, resource, index })));
  const creates = leaseRules.find(({ rule, resource }) => rule.level === 'Request'
    && canonicalJson(rule.verbs ?? null) === canonicalJson(['create'])
    && canonicalJson(rule.namespaces ?? null) === canonicalJson(['kube-system']) && !Object.hasOwn(resource, 'resourceNames'));
  const updates = leaseRules.find(({ rule }) => rule.level === 'Request' && rule.verbs?.includes('update')
    && canonicalJson(rule.namespaces ?? null) === canonicalJson(['kube-system']));
  requireConfig(creates && updates && creates.index < updates.index, 'audit_policy lease create rule');
  const expected = ['kube-scheduler', ...armLeaseNames(config)];
  requireConfig(canonicalJson(updates.resource.resourceNames ?? null) === canonicalJson(expected), 'audit_policy lease names');
}


function validateShardCycles(config) {
  const cycles = config.run_order?.shard_cycles;
  requireConfig(Number.isSafeInteger(cycles) && cycles > 0, 'run_order.shard_cycles');
  const size = WILLIAMS_CYCLE * cycles, grid = config.grid.node_counts.length * config.grid.heterogeneity.length;
  requireConfig(Number.isSafeInteger(size) && grid * config.seeds.development.length % size === 0
    && grid * config.seeds.confirmation_count % size === 0, 'run_order.shard_cycles divisibility');
}
