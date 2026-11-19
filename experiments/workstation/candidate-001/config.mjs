import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { readBounded, sha256, HarnessError } from './io.mjs';
import identity from './config.identity.json' with { type: 'json' };

const CONFIG_KEYS = ['schema', 'artifact', 'authority', 'arms', 'pins', 'vm', 'cluster', 'scheduler',
  'audit_policy', 'node_classes', 'pod_classes', 'pod', 'arrivals', 'grid', 'calibration',
  'lambda_pods_s', 'analysis', 'primary', 'seeds', 'run_order', 'A3_unused', 'bounds', 'energy'];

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

export function validateReplayBounds(bounds) {
  for (const [key, maximum] of [['replay_inflight', 1024],
    ['watch_bytes_per_pod', Math.floor(Number.MAX_SAFE_INTEGER / 100000)],
    ['watch_events_per_pod', Math.floor(Number.MAX_SAFE_INTEGER / 100000)]]) {
    if (!Number.isSafeInteger(bounds?.[key]) || bounds[key] < 1 || bounds[key] > maximum) {
      throw new HarnessError('config', `invalid bounds.${key}`);
    }
  }
}

export function validateConfig(value) {
  if (!exactKeys(value, CONFIG_KEYS)) throw new HarnessError('config', 'unknown or missing configuration keys');
  validateReplayBounds(value.bounds);
  if (!validRates(value.lambda_pods_s)) throw new HarnessError('config', 'invalid frozen arrival rates');
  const immutable = { ...value, lambda_pods_s: [null, null, null] };
  if (sha256(canonicalJson(immutable)) !== identity.sha256) {
    throw new HarnessError('config', 'frozen parameters, units, keys or pins differ');
  }
  return freezeTree(structuredClone(value));
}

export async function loadConfig(path = new URL('./harness.config.json', import.meta.url)) {
  const bytes = await readBounded(path, 65536);
  return validateConfig(JSON.parse(bytes.toString('utf8')));
}
