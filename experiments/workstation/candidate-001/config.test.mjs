import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, validateConfig } from './config.mjs';
import { readBounded } from './io.mjs';

const config = await loadConfig();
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
