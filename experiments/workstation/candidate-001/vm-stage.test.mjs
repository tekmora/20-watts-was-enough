// R38 source and binary staging seams; R51; R55 VM document order; R57 VM document content binding; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { loadConfig } from './config.mjs';
import { prepareVm, stageSources, stageVmDocuments, vmDocuments } from './vm-stage.mjs';
import { deadline, readBounded, sha256, writeExclusive, HarnessError } from './io.mjs';
import { VM_DOCUMENT_FILES, VM_NODE, GUEST, kwokConfig, vmName } from './vm-config.mjs';

const config = await loadConfig();
async function fixture(t) {
  const directory = await deadline(() => mkdtemp(join(tmpdir(), 'c001-stage-')), 1000);
  t.after(() => deadline(() => rm(directory, { recursive: true, force: true }), 1000));
  const calls = [], armBinaries = Object.entries(config.arm_build.binaries).map(([name, sha256]) => ({ name, sha256, path: `/fixture/${name}` }));
  return { calls, directory, config, armBinaries, sources: [], pins: [], name: vmName(Buffer.from('0123456789abcdef', 'hex')),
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

test('R51 staging: preflight is the first guest node step, after sources and before documents and storage', async (t) => {
  const f = await fixture(t);
  f.sources = [{ path: '/fixture/guest.mjs', relative: 'guest.mjs', sha256: 'fixture' }];
  await prepareVm(f, { nodes: [] });
  const steps = f.calls.filter(({ argv }) => argv.includes(VM_NODE) && argv.includes(GUEST));
  assert.equal(steps[0].argv.at(-1), 'preflight');
  const preflight = f.calls.indexOf(steps[0]);
  const source = f.calls.findIndex(({ options }) => options.input === 'fixture  /opt/c001/guest.mjs\n');
  const document = f.calls.findIndex(({ argv }) => argv.at(-1).endsWith('/kwokctl.json'));
  const storage = f.calls.findIndex(({ argv }) => argv.at(-1) === 'storage-prepare');
  assert.equal(preflight, source + 1);
  assert.ok(preflight < document); assert.ok(preflight < storage);
});

test('R55 staging: prepareVm writes VM_DOCUMENT_FILES in exact order on disk', async (t) => {
  const f = await fixture(t), written = [];
  f.write = async (path, bytes) => { written.push(basename(path)); return writeExclusive(path, bytes); };
  await prepareVm(f, { nodes: [] });
  const expected = VM_DOCUMENT_FILES.map((file) => `${f.name}-${file}`);
  assert.deepEqual(written, expected);
  const onDisk = await deadline(() => readdir(f.directory), 1000);
  assert.deepEqual([...onDisk].sort(), [...expected].sort());
});

// withoutKey returns a shallow copy of documents without the named key.
function withoutKey(documents, omitted) {
  return Object.fromEntries(Object.entries(documents).filter(([key]) => key !== omitted));
}

test('R57 staging: prepareVm binds each written VM document by file name', async (t) => {
  const f = await fixture(t), nodes = [{ apiVersion: 'v1', kind: 'Node', metadata: { name: 'c001-node-0' } }];
  const written = [];
  f.write = async (path, bytes) => { written.push(basename(path)); return writeExclusive(path, bytes); };
  await prepareVm(f, { nodes });
  const expected = {
    'kwokctl.json': kwokConfig(),
    'audit-policy.json': f.config.audit_policy,
    'nodes.json': nodes,
    'effective-config.json': f.config,
  };
  for (const [file, source] of Object.entries(expected)) {
    const local = join(f.directory, `${f.name}-${file}`), remote = `/opt/c001/${file}`;
    const bytes = (await readBounded(local, 1048576)).toString('utf8');
    assert.equal(bytes, canonicalJson(source));
    assert.ok(f.calls.some(({ argv }) => argv[0] === 'file' && argv.at(-2) === local && argv.at(-1) === `${f.name}${remote}`));
    assert.ok(f.calls.some(({ argv, options }) => argv.includes('--check') && options.input === `${sha256(bytes)}  ${remote}\n`));
  }
  assert.deepEqual(written, Object.keys(expected).map((file) => `${f.name}-${file}`));
});

test('R57 staging: missing, extra, unknown or non-object VM document map refuses before any write', async (t) => {
  const f = await fixture(t), written = [];
  f.write = async (path, bytes) => { written.push(basename(path)); return writeExclusive(path, bytes); };
  const valid = vmDocuments(f.config, { nodes: [] });
  const invalid = [
    withoutKey(valid, 'kwokctl.json'),
    withoutKey(valid, 'effective-config.json'),
    {},
    { ...valid, 'extra.json': {} },
    { ...withoutKey(valid, 'kwokctl.json'), 'kwok.json': valid['kwokctl.json'] },
    { ...withoutKey(valid, 'effective-config.json'), 'effective.json': valid['effective-config.json'] },
    null,
    undefined,
    [...VM_DOCUMENT_FILES],
  ];
  for (const candidate of invalid) {
    await assert.rejects(stageVmDocuments(f, candidate),
      (error) => error instanceof HarnessError && error.code === 'vm_documents');
  }
  assert.deepEqual(written, []);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await deadline(() => readdir(f.directory), 1000), []);
});
