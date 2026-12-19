import { opendir, stat } from 'node:fs/promises';
import { deadline, readBounded, HarnessError } from './io.mjs';
import { runBounded } from './process.mjs';
import { ETCD_DATA_DIR } from './vm-config.mjs';
import { validateEtcdStorage } from './config.mjs';

async function checkFilesystem(config, run) {
  let result;
  try { result = await run('findmnt', ['-n', '-o', 'FSTYPE', '--target', ETCD_DATA_DIR], { timeoutMs: 10000 }); }
  catch (cause) { throw new HarnessError('etcd_storage_mismatch', 'cannot read etcd filesystem', { cause }); }
  const type = result.stdout?.toString().trim() ?? '';
  if (!/^[a-zA-Z0-9._-]+$/u.test(type) || (type === 'tmpfs') !== (config.cluster.etcd_storage === 'tmpfs')) {
    throw new HarnessError('etcd_storage_mismatch', 'etcd filesystem differs from effective configuration');
  }
}

export async function prepareEtcdStorage(config, run = runBounded) {
  validateEtcdStorage(config.cluster, config.bounds);
  if (config.cluster.etcd_storage === 'disk') return;
  await run('mkdir', ['-p', ETCD_DATA_DIR], { timeoutMs: 10000 });
  await run('mount', ['-t', 'tmpfs', '-o', `size=${config.bounds.etcd_tmpfs_MiB}m,mode=0700`, 'tmpfs', ETCD_DATA_DIR], { timeoutMs: 10000 });
  await checkFilesystem(config, run);
}

async function etcdPid(read, open) {
  return deadline(async (signal) => {
    const directory = await open('/proc');
    const matches = [];
    try {
      for (let scanned = 0; scanned < 65536; scanned += 1) {
        if (signal.aborted) throw new HarnessError('etcd_storage_mismatch', 'etcd process scan deadline');
        const entry = await deadline(() => directory.read(), 1000, 'etcd process entry');
        if (!entry) {
          if (matches.length !== 1) throw new HarnessError('etcd_storage_mismatch', 'expected exactly one etcd process');
          return matches[0];
        }
        if (!/^[1-9][0-9]{0,9}$/u.test(entry.name)) continue;
        try {
          if ((await read(`/proc/${entry.name}/comm`, 128, 1000)).toString().trimEnd() === 'etcd') matches.push(entry.name);
        } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
        if (matches.length > 1) throw new HarnessError('etcd_storage_mismatch', 'multiple etcd processes');
      }
      throw new HarnessError('etcd_storage_mismatch', 'etcd process scan cap');
    } finally { await deadline(() => directory.close(), 1000, 'etcd process directory close'); }
  }, 30000, 'etcd process scan');
}

export async function verifyEtcdStorage(config, { run = runBounded, read = readBounded, open = opendir } = {}) {
  try {
    validateEtcdStorage(config.cluster, config.bounds);
    await checkFilesystem(config, run);
    const pid = await etcdPid(read, open);
    const args = (await read(`/proc/${pid}/cmdline`, 65536, 1000)).toString().split('\0');
    const paths = args.filter((arg) => arg === '--data-dir' || arg.startsWith('--data-dir='));
    if (paths.length !== 1 || paths[0] !== `--data-dir=${ETCD_DATA_DIR}`) {
      throw new HarnessError('etcd_storage_mismatch', 'running etcd data directory differs');
    }
  } catch (cause) {
    if (cause.code === 'etcd_storage_mismatch') throw cause;
    throw new HarnessError('etcd_storage_mismatch', 'cannot verify etcd storage', { cause });
  }
}

export async function etcdDbBytes(statFile = stat) {
  try {
    const info = await deadline(() => statFile(`${ETCD_DATA_DIR}/member/snap/db`), 1000, 'etcd db stat');
    return info.isFile() && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : null;
  } catch { return null; }
}
