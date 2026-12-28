// R38 build seams; NO_RESULT development code. No compiler or network used here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, basename } from 'node:path';
import { ARM_BUILD_DIRECTORY, buildArms, checkBuildInfo, parseArgs, verifyArmBinaries } from './arm-build.mjs';
import { loadConfig } from './config.mjs';
import { readBounded, sha256, deadline } from './io.mjs';

const base = await loadConfig();
function info(build, override = '') {
  return `binary: ${build.go_version}\n\tbuild\tGOOS=linux\n\tbuild\tGOARCH=amd64\n\tbuild\tGOAMD64=v1\n\tbuild\tGOEXPERIMENT=nodwarf5\n\tbuild\tCGO_ENABLED=0\n\tbuild\t-trimpath=true\n${override}`;
}
async function fixture(t, { differ = false, settings = '' } = {}) {
  const parent = await deadline(() => mkdtemp(join(tmpdir(), 'c001-build-')), 1000);
  t.after(() => deadline(() => rm(parent, { recursive: true, force: true }), 1000));
  const config = structuredClone(base), calls = [];
  config.arm_build.go_sum = sha256('sum');
  for (const key of Object.keys(config.arm_build.binaries)) config.arm_build.binaries[key] = sha256(key);
  let builds = 0;
  return { parent, calls, config, effects: {
    read: async (path) => {
      if (path.endsWith('harness.config.json')) return Buffer.from(JSON.stringify(config));
      if (path.endsWith('go.sum')) return Buffer.from('sum');
      return Buffer.from(basename(path) + (differ && builds === 2 ? '-changed' : ''));
    },
    run: async (file, argv, options) => {
      calls.push({ file, argv, options }); assert.ok(options.timeoutMs > 0 && options.outputCap > 0);
      if (file === 'env') { builds += 1; return { stdout: Buffer.alloc(0) }; }
      return { stdout: Buffer.from(info(config.arm_build, settings)) };
    } } };
}

const refreshCommand = 'node experiments/workstation/candidate-001/arm-build.mjs --out .workingdir/c001-arm-build --write-config';

test('R38 arm-build: Renovate and the lock failure give the same runnable command', async () => {
  const path = fileURLToPath(new URL('../../../renovate.json', import.meta.url));
  const rules = JSON.parse(await readBounded(path, 1048576)).packageRules;
  const rule = rules.find((r) => r.matchFileNames?.includes('experiments/workstation/candidate-001/arms/go.mod'));
  assert.ok(rule.description.includes(refreshCommand));
  const args = parseArgs(refreshCommand.split(' ').slice(2));
  assert.equal(args.writeConfig, true);
  assert.equal(args.out, ARM_BUILD_DIRECTORY);
  assert.throws(() => parseArgs(['--write-config']), /--out/);
});

test('R38 arm-build: the recorded go.sum hash matches the tracked module lock', async () => {
  const goSum = await readBounded(fileURLToPath(new URL('./arms/go.sum', import.meta.url)), 1048576);
  assert.equal(base.arm_build.go_sum, sha256(goSum), `arms/go.sum changed: move any existing .workingdir/c001-arm-build aside, then run ${refreshCommand} from the repository root`);
});

test('R38 arm-build: equal builds write exclusive record with complete build arguments', async (t) => {
  const f = await fixture(t), record = await buildArms({ out: f.parent }, f.effects);
  assert.deepEqual(record.first.binaries, record.second.binaries);
  assert.equal(JSON.parse((await readBounded(join(f.parent, 'build-record.json'), 65536)).toString()).go_sum, sha256('sum'));
  assert.equal(f.calls.filter(({ file }) => file === 'env').length, 2);
  for (const call of f.calls.filter(({ file }) => file === 'env')) {
    for (const flag of ['CGO_ENABLED=0', 'GOFLAGS=-p=4', '-trimpath', '-buildvcs=false', '-mod=readonly', './cmd/...']) assert.ok(call.argv.includes(flag));
  }
  await assert.rejects(buildArms({ out: f.parent }, f.effects), { code: 'EEXIST' });
});
test('R38 arm-build: differing SHA256 refused', async (t) => {
  const f = await fixture(t, { differ: true });
  await assert.rejects(buildArms({ out: f.parent }, f.effects), { code: 'arm_build_reproducibility' });
  await assert.rejects(readBounded(join(f.parent, 'build-record.json'), 65536), { code: 'ENOENT' });
});
test('R38 arm-build: differing metadata and VCS settings refused', async (t) => {
  for (const field of ['GOOS=windows', 'vcs.revision=abc']) {
    const f = await fixture(t, { settings: `\tbuild\t${field}\n` });
    await assert.rejects(buildArms({ out: f.parent }, f.effects), { code: 'arm_build_settings' });
  }
  assert.throws(() => checkBuildInfo(info(base.arm_build).replace('GOAMD64=v1', 'GOAMD64=v2'), base.arm_build), /arm_build_settings/u);
});
test('R38 binary preflight: missing and mismatched binary refused', async () => {
  const record = { first: { directory: 'build-abcdef' } };
  const read = async (path) => Buffer.from(path.endsWith('build-record.json') ? JSON.stringify(record) : 'wrong');
  await assert.rejects(verifyArmBinaries(base, '/fixture', { read }), { code: 'arm_binary_mismatch' });
  await assert.rejects(verifyArmBinaries(base, '/fixture', { read: async () => { throw new Error('missing'); } }), { code: 'arm_binary_mismatch' });
});

test('R38 write-config: hashes derive from builds and identity uses the exported function', async (t) => {
  const { configIdentity } = await import('./config.mjs'), f = await fixture(t), replacements = [];
  f.effects.replace = async (path, bytes) => replacements.push({ path, value: JSON.parse(bytes) });
  const record = await buildArms({ out: f.parent, writeConfig: true }, f.effects);
  assert.equal(replacements.length, 2);
  assert.deepEqual(replacements[0].value.arm_build.binaries, record.first.binaries);
  assert.equal(replacements[0].value.arm_build.go_sum, sha256('sum'));
  assert.equal(replacements[1].value.sha256, configIdentity(replacements[0].value));
});
