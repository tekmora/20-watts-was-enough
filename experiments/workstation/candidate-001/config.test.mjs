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
