// R38 verified sources and arm binaries; R55 VM document staging; R57 VM document content binding; NO_RESULT development code.
import { mkdir, chmod } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { VM_ROOT, VM_NODE, GUEST, EFFECTIVE_CONFIG, VM_DOCUMENT_FILES, clusterArgs, kwokConfig } from './vm-config.mjs';
import { deadline, readBounded, writeExclusive, sha256, HarnessError } from './io.mjs';
import { downloadPin } from './files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NFT_DEBS = ['libjansson4', 'libnftnl11', 'libnftables1', 'nftables'];
const OWN_FILES = ['config.mjs', 'config.identity.json', 'harness.config.json', 'io.mjs', 'process.mjs',
  'evidence.mjs', 'host-context.mjs', 'etcd-storage.mjs', 'files.mjs', 'guest.mjs', 'replay.mjs', 'cpu.mjs', 'vm-config.mjs', 'audit-metrics.mjs',
  'cgroup.mjs', 'arm-build.mjs', 'trace.mjs', 'plan.mjs', 'vm-run.mjs', 'vm-stage.mjs', 'calibrate.mjs', 'freeze.mjs', 'contract.mjs',
  'output.schema.json', 'seeds/confirmation.unavailable.json'];
const SHARED_FILES = ['canonical-json.mjs', 'exact-keys.mjs', 'percentile.mjs',
  'pcg64-dxsm.mjs', 'stream-seed.mjs', 'execution-receipt.mjs', 'output-lock.mjs', 'checkpoint-ledger.mjs'];

// stageSources stages bounded artifacts with guest read-back verification.
export async function stageSources(directory) {
  const entries = [];
  for (const [base, files] of [[HERE, OWN_FILES], [resolve(HERE, '../lib'), SHARED_FILES]]) {
    for (const file of files) {
      const path = resolve(base, file), bytes = await readBounded(path, 1048576);
      entries.push({ path, relative: `experiments/workstation/${base === HERE ? 'candidate-001' : 'lib'}/${file}`, sha256: sha256(bytes) });
    }
  }
  await writeExclusive(resolve(directory, 'source-manifest.json'), canonicalJson(entries.map(({ relative, sha256: digest }) => ({ path: relative, sha256: digest }))));
  return entries;
}

// stagePins stages bounded artifacts with guest read-back verification.
export async function stagePins(config, directory, download = downloadPin) {
  const pins = [];
  await deadline(() => mkdir(directory), 30000, 'pin directory');
  for (const [name, pin] of Object.entries(config.pins)) {
    const path = resolve(directory, name);
    await download(pin, path, { cap: config.bounds.pin_bytes });
    await deadline(() => chmod(path, 0o755), 30000, 'pin permissions');
    pins.push({ name, path, ...pin });
  }
  return pins;
}

// vmDocuments binds each host-staged VM document content to its canonical file name (R57).
export function vmDocuments(config, block) {
  return {
    'kwokctl.json': kwokConfig(),
    'audit-policy.json': config.audit_policy,
    'nodes.json': block.nodes,
    [EFFECTIVE_CONFIG.slice(VM_ROOT.length + 1)]: config,
  };
}

// stageVmDocuments verifies exact VM_DOCUMENT_FILES keys before writing in VM_DOCUMENT_FILES order (R57).
export async function stageVmDocuments(context, documents) {
  if (!exactKeys(documents, VM_DOCUMENT_FILES)) {
    throw new HarnessError('vm_documents', 'VM document keys must equal VM_DOCUMENT_FILES');
  }
  const { runner, name, directory } = context, write = context.write ?? writeExclusive;
  for (const file of VM_DOCUMENT_FILES) {
    const path = resolve(directory, `${name}-${file}`), target = `${VM_ROOT}/${file}`;
    const bytes = canonicalJson(documents[file]);
    await write(path, bytes);
    await runner('incus', ['file', 'push', '-p', '--mode', '0644', path, `${name}${target}`], { timeoutMs: 30000 });
    await runner('incus', ['exec', name, '--', 'sha256sum', '--check', '-'],
      { timeoutMs: 30000, input: `${sha256(bytes)}  ${target}\n` });
  }
}

// prepareVm stages bounded artifacts with guest read-back verification (R38/R55/R57).
export async function prepareVm(context, block) {
  const { runner, name, config, sources, armBinaries } = context;
  if (!Array.isArray(armBinaries) || armBinaries.length !== 3) throw new HarnessError('arm_binary_mismatch', 'three preflight binaries required');
  const run = (args, timeoutMs = 30000) => runner('incus', args, { timeoutMs });
  const guest = (args, timeoutMs = 30000) => run(['exec', name, '--cwd', VM_ROOT, '--', ...args], timeoutMs);
  const push = (source, target, mode = '0644') => run(['file', 'push', '-p', '--mode', mode, source, `${name}${target}`]);
  await run(['exec', name, '--', 'mkdir', '-p', `${VM_ROOT}/bin`, `${VM_ROOT}/node`, `${VM_ROOT}/traces`, `${VM_ROOT}/cells`]);
  const image = await run(['config', 'get', name, 'volatile.base_image']);
  if (image.stdout.toString().trim() !== config.vm.image_fingerprint) throw new HarnessError('image_mismatch', 'VM base fingerprint');
  await pushPins(context, push);
  for (const binary of armBinaries) {
    const target = `${VM_ROOT}/bin/${binary.name}`;
    await push(binary.path, target, '0755');
    await runner('incus', ['exec', name, '--', 'sha256sum', '--check', '-'],
      { timeoutMs: 30000, input: `${binary.sha256}  ${target}\n` });
    await guest(['chown', '0:0', target]);
  }
  await unpackPins(context, guest);
  for (const source of sources) {
    await push(source.path, `${VM_ROOT}/${source.relative}`);
    await runner('incus', ['exec', name, '--', 'sha256sum', '--check', '-'],
      { timeoutMs: 30000, input: `${source.sha256}  ${VM_ROOT}/${source.relative}\n` });
  }
  // Before staged-source preflight, mkdir, sha256sum, chown, tar and dpkg have only static inventory coverage.
  await guest([VM_NODE, GUEST, 'preflight']);
  await stageVmDocuments(context, vmDocuments(config, block));
  await storageStep(guest, 'storage-prepare');
  await guest([`${VM_ROOT}/bin/kwokctl`, ...clusterArgs(config)], config.bounds.block_setup_s * 1000);
  await storageStep(guest, 'storage-verify');
  await guest([VM_NODE, GUEST, 'configure']);
  await guest([VM_NODE, GUEST, 'setup-nodes', `${VM_ROOT}/nodes.json`], config.bounds.block_setup_s * 1000);
}

async function pushPins({ pins, runner, name }, push) {
  for (const pin of pins) {
    const suffix = NFT_DEBS.includes(pin.name) ? '.deb' : { etcd: '.tar.gz', node: '.tar.gz' }[pin.name] ?? '';
    const target = `${VM_ROOT}/bin/${pin.name}${suffix}`;
    await push(pin.path, target, '0755');
    await runner('incus', ['exec', name, '--', 'sha256sum', '--check', '-'],
      { timeoutMs: 30000, input: `${pin.sha256}  ${target}\n` });
  }
}

async function storageStep(guest, mode) {
  try { await guest([VM_NODE, GUEST, mode], 60000); }
  catch (cause) {
    if (/^etcd_storage_mismatch:/mu.test(cause.stderr_tail ?? '')) {
      throw new HarnessError('etcd_storage_mismatch', 'guest storage setup verification failed', { cause });
    }
    throw cause;
  }
}

async function unpackPins(context, guest) {
  const { config, runner, name } = context;
  const check = (digest, path) => runner('incus', ['exec', name, '--', 'sha256sum', '--check', '-'],
    { timeoutMs: 30000, input: `${digest}  ${path}\n` });
  await guest(['tar', '-xzf', `${VM_ROOT}/bin/etcd.tar.gz`, '-C', `${VM_ROOT}/bin`, '--strip-components=1', config.pins.etcd.member]);
  // Tar source and extracted member must have different names.
  await check(config.pins.etcd.member_sha256, `${VM_ROOT}/bin/etcd`);
  await guest(['tar', '-xzf', `${VM_ROOT}/bin/node.tar.gz`, '-C', `${VM_ROOT}/node`, '--strip-components=1', config.pins.node.member]);
  await check(config.pins.node.member_sha256, VM_NODE);
  const version = await guest([VM_NODE, '--version']);
  if (version.stdout.toString().trim() !== config.pins.node.version) throw new HarnessError('node_mismatch', 'VM replay Node version');
  await guest(['dpkg', '-i', ...NFT_DEBS.map((key) => `${VM_ROOT}/bin/${key}.deb`)], 120000);
  const nft = await guest(['nft', '--version']);
  const expected = `v${config.pins.nftables.version.split('-')[0]}`;
  if (!nft.stdout.toString().split(/\s+/u).includes(expected)) throw new HarnessError('nft_mismatch', `VM nftables version requires ${expected}`);
}
