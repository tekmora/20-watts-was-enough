// R48 shard-cycle configuration boundary.
// R47 explicit stream phases, fault retention and conformance.
// R46 explicit-arm and accounting conformance; NO_RESULT development code.
// R39/R45 harness conformance; NO_RESULT development code.
// R38 NO_RESULT development conformance tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, validateConfig, validateEtcdStorage, withEtcdStorage } from './config.mjs';
import { readBounded } from './io.mjs';

const config = await loadConfig();
test('config: etcd storage enum and tmpfs MiB boundaries', () => {
  assert.equal(config.cluster.etcd_storage, 'tmpfs'); assert.equal(config.bounds.etcd_tmpfs_MiB, 3072);
  for (const storage of ['disk', 'tmpfs']) {
    for (const size of [512, 3072, 4096]) {
      assert.doesNotThrow(() => validateEtcdStorage({ etcd_storage: storage }, { etcd_tmpfs_MiB: size }));
    }
    assert.equal(withEtcdStorage(config, storage).cluster.etcd_storage, storage);
  }
  for (const storage of [undefined, null, '', 'TMPFS', 'other', 1]) {
    assert.throws(() => validateEtcdStorage({ etcd_storage: storage }, config.bounds), /cluster.etcd_storage/);
    assert.throws(() => validateConfig({ ...config, cluster: { ...config.cluster, etcd_storage: storage } }), /cluster.etcd_storage/);
  }
  for (const size of [511, 4097, 512.5, Number.MAX_SAFE_INTEGER, Infinity, '3072', null]) {
    assert.throws(() => validateEtcdStorage(config.cluster, { etcd_tmpfs_MiB: size }), /bounds.etcd_tmpfs_MiB/);
    assert.throws(() => validateConfig({ ...config, bounds: { ...config.bounds, etcd_tmpfs_MiB: size } }), /bounds.etcd_tmpfs_MiB/);
  }
  const override = withEtcdStorage(config, 'disk');
  assert.throws(() => validateConfig(override), /frozen parameters/);
  assert.throws(() => withEtcdStorage({ ...config, analysis: {} }, 'tmpfs'), /frozen parameters/);
  assert.equal(config.cluster.etcd_storage, 'tmpfs'); assert.ok(Object.isFrozen(override.cluster));
});
test('config: block-start bounds validate positive, negative and boundary values', async () => {
  const { validateBlockStartBounds } = await import('./config.mjs');
  assert.equal(config.bounds.block_start_psi_cpu_some_avg10_max, 30);
  assert.equal(config.bounds.block_start_mem_available_min_GiB, 12);
  const cases = [
    ['block_start_psi_cpu_some_avg10_max', [0, 30, 100], [-0.1, 100.1, NaN, Infinity, '30', null]],
    ['block_start_mem_available_min_GiB', [1, 12, 1024], [0, 1025, 1.5, NaN, Infinity, '12', null]],
  ];
  for (const [key, valid, invalid] of cases) {
    for (const value of valid) assert.doesNotThrow(() => validateBlockStartBounds({ ...config.bounds, [key]: value }));
    for (const value of invalid) {
      const bounds = { ...config.bounds, [key]: value };
      assert.throws(() => validateBlockStartBounds(bounds), new RegExp(`bounds.${key}`));
      assert.throws(() => validateConfig({ ...config, bounds }), new RegExp(`bounds.${key}`));
    }
    const missing = { ...config.bounds }; delete missing[key];
    assert.throws(() => validateConfig({ ...config, bounds: missing }), /config/);
  }
  assert.throws(() => validateConfig({ ...config, bounds: { ...config.bounds, extra: 1 } }), /config/);
});
test('config: frozen pins, units, missing and unknown keys, rates boundary', () => {
  assert.equal(config.vm.memory_GiB, 8);
  assert.equal(config.pins.kwokctl.version, 'v0.8.0');
  assert.ok(Object.isFrozen(config.pins.kwokctl));
  assert.throws(() => { config.grid.node_counts.push(1); }, TypeError);
  for (const mutate of [(v) => { v.extra = true; }, (v) => { delete v.bounds; },
    (v) => { v.bounds.cell_wall_s += 1; }, (v) => { v.pins.kwok.extra = 1; },
    (v) => { v.lambda_pods_s = [null, 1, 2]; }, (v) => { v.lambda_pods_s = [1, 2, 551]; }]) {
    const bad = structuredClone(config); mutate(bad);
    assert.throws(() => validateConfig(bad), /config/);
  }
  assert.deepEqual(validateConfig({ ...config, lambda_pods_s: [1, 2, 550] }).lambda_pods_s, [1, 2, 550]);
});
test('config: missing source refuses', async () => {
  await assert.rejects(loadConfig(new URL('./absent.json', import.meta.url)), /ENOENT/);
});
test('config: Debian pins are identity-bound, including a single changed digest byte', () => {
  assert.equal(validateConfig(config).pins.node.member_sha256.length, 64);
  for (const key of ['libjansson4', 'libnftnl11', 'libnftables1', 'nftables']) {
    assert.equal(config.pins[key].platform, 'amd64');
    assert.match(config.pins[key].url, /^https:\/\/snapshot\.debian\.org\/file\/[a-f0-9]{40}\//u);
    const bad = structuredClone(config);
    bad.pins[key].sha256 = (bad.pins[key].sha256[0] === '0' ? '1' : '0') + bad.pins[key].sha256.slice(1);
    assert.throws(() => validateConfig(bad), /frozen parameters/);
  }
});
test('config: manifest development seeds exactly match the frozen harness configuration', async () => {
  const seeds = JSON.parse((await readBounded(new URL('./seeds/development.json', import.meta.url), 4096)).toString());
  assert.deepEqual(seeds.seeds, config.seeds.development);
  assert.equal(seeds.partition, 'development');
  assert.equal(seeds.artifact, config.artifact);
});

test('config: replay and per-pod watch bounds reject zero, overflow and non-integers', async () => {
  const { validateReplayBounds } = await import('./config.mjs');
  assert.equal(config.bounds.replay_inflight, 512);
  assert.equal(Object.hasOwn(config.cluster, 'replay_inflight'), false);
  for (const cap of [1, 512, 1024]) assert.doesNotThrow(() => validateReplayBounds({ ...config.bounds, replay_inflight: cap }));
  for (const cap of [0, 1025, .5, Infinity]) {
    assert.throws(() => validateConfig({ ...config, bounds: { ...config.bounds, replay_inflight: cap } }), /bounds.replay_inflight/);
  }
  for (const key of ['watch_bytes_per_pod', 'watch_events_per_pod']) {
    for (const value of [0, -1, .5, Infinity, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => validateReplayBounds({ ...config.bounds, [key]: value }), /config/);
    }
    assert.doesNotThrow(() => validateReplayBounds({ ...config.bounds, [key]: 1 }));
  }
});

test('R38 config ports and UIDs: strongest boundaries', async () => {
  const { validateArmConfig } = await import('./config.mjs');
  const changed = (key, value) => {
    const c = structuredClone(config); c.arm.ports[key] = value; return c;
  };
  assert.doesNotThrow(() => validateArmConfig(changed('aggregator_agents', 32767)));
  for (const value of [32768, 1023, 10260, 10300, '10311']) {
    assert.throws(() => validateArmConfig(changed('aggregator_agents', value)), /arm.ports/u);
  }
  for (const value of [2004, 2001, 2108]) {
    const c = structuredClone(config); c.arm.uids.agent_base = value;
    assert.throws(() => validateArmConfig(c), /arm.uids/u);
  }
  const c = structuredClone(config); c.arms.push('A5');
  assert.throws(() => validateArmConfig(c), /arms/u);
});

test('R44 A4 config: epoch boundaries and exactly one key', async () => {
  const { validateArmConfig } = await import('./config.mjs');
  assert.deepEqual(config.arm.A4, { epoch: 1 });
  for (const epoch of [1, Number.MAX_SAFE_INTEGER]) {
    const c = structuredClone(config); c.arm.A4 = { epoch };
    assert.doesNotThrow(() => validateArmConfig(c));
  }
  for (const a4 of [null, {}, { epoch: 0 }, { epoch: -1 }, { epoch: 1.5 }, { epoch: '1' },
    { epoch: Number.MAX_SAFE_INTEGER + 1 }, { epoch: Infinity }, { epoch: 1, classes: config.pod_classes }]) {
    const c = structuredClone(config); c.arm.A4 = a4;
    assert.throws(() => validateArmConfig(c), /arm.A4/u);
  }
});

test('R38 config identity: committed canonical hash and every immutable key', async () => {
  const { configIdentity } = await import('./config.mjs');
  const identity = JSON.parse((await readBounded(new URL('./config.identity.json', import.meta.url), 4096)).toString());
  assert.equal(configIdentity(config), identity.sha256);
  for (const key of Object.keys(config).filter((key) => key !== 'lambda_pods_s')) {
    const changed = structuredClone(config); changed[key] = null;
    assert.notEqual(configIdentity(changed), identity.sha256, key);
  }
  assert.equal(configIdentity({ ...config, lambda_pods_s: [1, 2, 3] }), identity.sha256);
});

test('R38 every immutable nested leaf changes the canonical identity', async () => {
  const { configIdentity } = await import('./config.mjs'), original = configIdentity(config), queue = [[]];
  for (let step = 0; step < 4096 && queue.length; step += 1) {
    const path = queue.pop(), value = path.reduce((object, key) => object[key], config);
    if (path[0] === 'lambda_pods_s') continue;
    if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) queue.push([...path, key]);
      continue;
    }
    const changed = structuredClone(config), parent = path.slice(0, -1).reduce((object, key) => object[key], changed);
    parent[path.at(-1)] = value === null ? 1 : { altered: value };
    assert.notEqual(configIdentity(changed), original, path.join('.'));
  }
  assert.equal(queue.length, 0);
});

test('R38 config fields: positive, negative and unknown-key tables', async () => {
  const { validateArmConfig } = await import('./config.mjs');
  const cases = [['workers', 512, 0], ['event_queue', 8192, 8193], ['max_events', 33554432, 33554433],
    ['cp_fraction', .5, 0], ['np_fraction', .04, 1.01], ['start_grace_s', 10, 0],
    ['rehash_log_max', 4096, 4097], ['counters_max_bytes', 1048576, 1048577]];
  for (const [key, valid, invalid] of cases) {
    const c = structuredClone(config); c.arm[key] = valid; assert.doesNotThrow(() => validateArmConfig(c));
    c.arm[key] = invalid; assert.throws(() => validateArmConfig(c), /config/u);
  }
  for (const path of [['arm'], ['arm', 'uids'], ['arm', 'ports'], ['arm_build'], ['A3'], ['run_order', 'arm_order']]) {
    const c = structuredClone(config), object = path.reduce((value, key) => value[key], c); object.unknown = 1;
    assert.throws(() => validateArmConfig(c), /config/u);
  }
});

test('R45 policy: exact arm names, unfiltered create and grid-derived maximum', async () => {
  const { validateLeasePolicy, armLeaseNames } = await import('./config.mjs');
  assert.deepEqual(armLeaseNames(config), ['c001-arm-s0', 'c001-arm-s1', 'c001-arm-s2', 'c001-arm-s3']);
  assert.doesNotThrow(() => validateLeasePolicy(config));
  const changes = [
    (c) => { c.audit_policy.rules.find((r) => r.verbs?.includes('update') && r.level === 'Request').resources[0].resourceNames.pop(); },
    (c) => { c.audit_policy.rules.find((r) => r.verbs?.includes('update') && r.level === 'Request').resources[0].resourceNames.push('c001-arm-s4'); },
    (c) => { c.audit_policy.rules = c.audit_policy.rules.filter((r) => !(r.level === 'Request' && r.verbs?.join() === 'create')); },
    (c) => { c.audit_policy.rules.find((r) => r.level === 'Request' && r.verbs?.join() === 'create').resources[0].resourceNames = ['kube-scheduler']; },
  ];
  for (const change of changes) {
    const c = structuredClone(config); change(c);
    assert.throws(() => validateLeasePolicy(c), { code: 'config' });
    assert.throws(() => validateConfig(c), { code: 'config' });
  }
  const smaller = structuredClone(config); smaller.grid.scenarios = [{ replicas: 2, partition: false }];
  assert.throws(() => validateLeasePolicy(smaller), { code: 'config' });
});

test('R46 policy: lease create after update is refused', async () => {
  const { validateLeasePolicy } = await import('./config.mjs');
  const c = structuredClone(config), rules = c.audit_policy.rules;
  const create = rules.findIndex((rule) => rule.level === 'Request' && rule.verbs?.join() === 'create');
  const update = rules.findIndex((rule) => rule.level === 'Request' && rule.verbs?.includes('update'));
  assert.ok(create < update); assert.doesNotThrow(() => validateLeasePolicy(c));
  [rules[create], rules[update]] = [rules[update], rules[create]];
  assert.throws(() => validateLeasePolicy(c), { code: 'config' });
});


test('R47 arm membership: all configured arms and rejected identities', async () => {
  const { isArm } = await import('./config.mjs');
  for (const arm of [...config.arms, ...config.development_arms]) assert.equal(isArm(config, arm), true, arm);
  for (const arm of ['A9', '', undefined, null]) assert.equal(isArm(config, arm), false);
});


test('R48 config: shard cycles positive integer and divisibility', () => {
  assert.equal(config.run_order.shard_cycles, 1);
  assert.doesNotThrow(() => validateConfig(config));
  for (const shard_cycles of [0, 5, 1.5, -1, '1', Number.MAX_SAFE_INTEGER]) {
    const value = { ...config, run_order: { ...config.run_order, shard_cycles } };
    assert.throws(() => validateConfig(value), { code: 'config' });
  }
});
