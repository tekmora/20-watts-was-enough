// R39 arm-free paired traces; R46; R47; NO_RESULT development code.
import { LabelSeededPcg64Dxsm } from '../lib/pcg64-dxsm.mjs';
import { formatStreamPreimage, formatSeedHex, uint32SeedBytes } from '../lib/stream-seed.mjs';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { sha256, HarnessError } from './io.mjs';

const STREAM_SCOPES = Object.freeze(['nodes', 'arrivals', 'classes', 'lifetimes', 'order', 'analysis', 'probe', 'shard']);

// stream: Creates a phase- and scope-labelled deterministic random stream.
export function stream(seed, scope, canonicalId, phase) {
  if (!STREAM_SCOPES.includes(scope)) throw new HarnessError('trace', 'unknown stream scope');
  if (canonicalId === undefined) throw new HarnessError('trace', 'canonical ID required');
  if (!['development', 'confirmation'].includes(phase)) throw new HarnessError('trace', 'explicit supported phase required');
  try {
    const label = formatStreamPreimage({ version: 'c001.v1', phase, protocol: 'cluster-placement',
      seedHex: formatSeedHex(uint32SeedBytes(seed)), scope, canonicalId,
      isValidProtocol: (value) => value === 'cluster-placement', validScopes: new Set(STREAM_SCOPES) });
    return new LabelSeededPcg64Dxsm(label);
  } catch (cause) { throw new HarnessError('trace', cause.message, { cause }); }
}

function uniform(rng) { return (Number(rng.nextUint64() >> 12n) + 0.5) / 4503599627370496; }
function exponential(rng, mean) { return -Math.log(uniform(rng)) * mean; }
function drawClass(classes, rng) {
  const value = uniform(rng);
  let cumulative = 0;
  for (let index = 0; index < classes.length; index += 1) {
    cumulative += classes[index].weight;
    if (value < cumulative) return classes[index];
  }
  return classes.at(-1);
}

// validateCell: Validates the frozen cell identity, scenario and workload capacity.
export function validateCell(config, cell) {
  const keys = ['id', 'n', 'heterogeneity', 'lambda_pods_s', 'replicas', 'partition'];
  if (!exactKeys(cell, keys) || !/^[a-z0-9-]{1,48}$/u.test(cell.id)) throw new HarnessError('trace', 'cell identity');
  if (!config.grid.node_counts.includes(cell.n)) throw new HarnessError('trace', 'node count');
  if (!config.grid.heterogeneity.includes(cell.heterogeneity)) throw new HarnessError('trace', 'unknown class');
  if (!config.grid.scenarios.some((s) => s.replicas === cell.replicas && s.partition === cell.partition)) {
    throw new HarnessError('trace', 'scenario');
  }
  if (!Number.isFinite(cell.lambda_pods_s) || cell.lambda_pods_s <= 0
    || cell.lambda_pods_s > config.arrivals.max_lambda_pods_s) throw new HarnessError('trace', 'bad lambda');
  capacityCheck(config, cell.lambda_pods_s, cell.heterogeneity);
  return cell;
}

// capacityCheck: Checks the reference-node workload capacity boundary.
export function capacityCheck(config, lambda, heterogeneity = 'homogeneous') {
  if (!Number.isFinite(lambda) || lambda <= 0) throw new HarnessError('capacity', 'bad lambda');
  const node = config.node_classes.homogeneous[0];
  const capacity = config.arrivals.capacity_fraction * config.arrivals.capacity_reference_nodes;
  const classes = config.pod_classes[heterogeneity];
  if (!classes) throw new HarnessError('capacity', 'unknown class');
  {
    for (const key of ['cpu_m', 'memory_Mi', 'pods_count']) {
      const mean = key === 'pods_count' ? 1 : classes.reduce((sum, item) => sum + item.weight * item[key], 0);
      if (lambda * config.arrivals.lifetime_mean_s * mean > capacity * node[key]) {
        throw new HarnessError('capacity', `capacity rule violated: ${key}`);
      }
    }
  }
  return true;
}

// nodeSet: Generates the seeded allocatable node resources.
export function nodeSet(config, { n, heterogeneity }, seed, phase) {
  if (!config.grid.node_counts.includes(n)) throw new HarnessError('trace', 'node count');
  const classes = config.node_classes[heterogeneity];
  if (!classes) throw new HarnessError('trace', 'unknown class');
  const rng = stream(seed, 'nodes', String(n + (heterogeneity === 'heterogeneous' ? 1 : 0)), phase);
  return Array.from({ length: n }, (_, index) => {
    const selected = drawClass(classes, rng);
    return { name: `c001-node-${index}`, cpu_m: selected.cpu_m,
      memory_Mi: selected.memory_Mi, pods_count: selected.pods_count };
  });
}

// generateTrace: Generates canonical arm-free workload bytes and their digest.
export function generateTrace(config, cell, seed, phase) {
  validateCell(config, cell);
  const id = String(traceIdentity(config, cell));
  const arrivals = stream(seed, 'arrivals', id, phase);
  const classes = stream(seed, 'classes', id, phase);
  const lifetimes = stream(seed, 'lifetimes', id, phase);
  const pods = [];
  let arrival_s = 0;
  for (let index = 0; index < config.bounds.trace_pods_count; index += 1) {
    arrival_s += exponential(arrivals, 1 / cell.lambda_pods_s);
    if (arrival_s >= config.arrivals.window_s) break;
    const selected = drawClass(config.pod_classes[cell.heterogeneity], classes);
    pods.push({ name: `c001-${cell.id}-${index}`, arrival_s,
      cpu_m: selected.cpu_m, memory_Mi: selected.memory_Mi,
      lifetime_s: -config.arrivals.lifetime_mean_s * Math.log(1 - uniform(lifetimes)
        * (1 - Math.exp(-config.arrivals.lifetime_cap_s / config.arrivals.lifetime_mean_s))) });
  }
  if (pods.length === config.bounds.trace_pods_count) throw new HarnessError('trace_cap', 'pod trace exhausted');
  const partition = cell.partition ? { start_s: config.grid.partition_start_s,
    end_s: config.grid.partition_start_s + config.grid.partition_duration_s,
    target: config.grid.partition_target_A0, partition_target_A0: config.grid.partition_target_A0,
    partition_target_later: config.grid.partition_target_later } : null;
  const trace = { schema: 1, seed, cell, nodes: nodeSet(config, cell, seed, phase), pods, partition };
  const json = canonicalJson(trace);
  return { trace, json, sha256: sha256(json) };
}

// traceIdentity supplies the same numerical stream identity to generation and arm launch.
export function traceIdentity(config, cell) {
  return config.grid.node_counts.indexOf(cell.n) * 100000
    + (cell.heterogeneity === 'heterogeneous' ? 50000 : 0) + Math.round(cell.lambda_pods_s * 10);
}

// partitionTargetKey selects the R46 arm-specific partition configuration key.
export function partitionTargetKey(arm) {
  return arm === 'A0' ? 'partition_target_A0' : 'partition_target_later';
}

// requireArm refuses an absent run arm before any guest or counter effects.
// Test: experiments/workstation/candidate-001/guest.test.mjs
// "R46 guest: missing arm refused before any effect"
// Test: experiments/workstation/candidate-001/vm-run.test.mjs
// "R46 counters: missing arm refused before any pull"
export function requireArm(arm) {
  if (typeof arm !== 'string' || arm.length === 0) throw new HarnessError('arm', 'explicit run arm required');
  return arm;
}
