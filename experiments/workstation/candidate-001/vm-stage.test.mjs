// R38 source and binary staging seams; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.mjs';
import { prepareVm, stageSources } from './vm-stage.mjs';
import { deadline } from './io.mjs';

const config = await loadConfig();
async function fixture(t) {
  const directory = await deadline(() => mkdtemp(join(tmpdir(), 'c001-stage-')), 1000);
  t.after(() => deadline(() => rm(directory, { recursive: true, force: true }), 1000));
  const calls = [], armBinaries = Object.entries(config.arm_build.binaries).map(([name, sha256]) => ({ name, sha256, path: `/fixture/${name}` }));
  return { calls, directory, config, armBinaries, sources: [], pins: [], name: 'tw-c001-0123456789abcdef',
    runner: async (file, argv, options) => {
      calls.push({ file, argv, options });
      const text = argv.includes('volatile.base_image') ? config.vm.image_fingerprint
        : argv.includes('--version') && argv.includes('/opt/c001/node/bin/node') ? config.pins.node.version
        : argv.includes('nft') && argv.includes('--version') ? 'nftables v1.1.3' : '';
      return { stdout: Buffer.from(text) };
    } };
}
test('R38 staging: every binary is mode 0755, root-owned and hash checked before configure', async (t) => {
  const f = await fixture(t); await prepareVm(f, { nodes: [] });
  for (const binary of f.armBinaries) {
    const target = `/opt/c001/bin/${binary.name}`, push = f.calls.find(({ argv }) => argv[0] === 'file' && argv.at(-1).endsWith(target));
    assert.ok(push.argv.includes('0755'));
    assert.ok(f.calls.some(({ argv, options }) => argv.includes('--check') && options.input === `${binary.sha256}  ${target}\n`));
    assert.ok(f.calls.some(({ argv }) => argv.includes('chown') && argv.slice(-2).join(' ') === `0:0 ${target}`));
  }
  const configure = f.calls.findIndex(({ argv }) => argv.at(-1) === 'configure');
  assert.ok(configure > f.calls.findIndex(({ argv }) => argv.includes('chown')));
  const sources = await stageSources(f.directory);
  for (const name of ['cgroup.mjs', 'arm-build.mjs']) assert.ok(sources.some(({ relative }) => relative.endsWith(`/${name}`)));
});
test('R38 staging: a binary read-back failure prevents cluster configuration', async (t) => {
  const f = await fixture(t), original = f.runner;
  f.runner = async (file, argv, options) => {
    if (options.input?.endsWith('/c001-agent\n')) throw new Error('planted checksum failure');
    return original(file, argv, options);
  };
  await assert.rejects(prepareVm(f, { nodes: [] }), /planted checksum failure/u);
  assert.ok(!f.calls.some(({ argv }) => argv.at(-1) === 'configure'));
});
