import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { deadline, readBounded } from './io.mjs';
import { KWOK_WORKDIR } from './vm-config.mjs';

export const HOST_CONTEXT_KEYS = ['load1_start', 'load1_end',
  'psi_cpu_some_avg10_start', 'psi_cpu_some_avg10_end',
  'psi_io_some_avg10_start', 'psi_io_some_avg10_end',
  'psi_io_full_avg10_start', 'psi_io_full_avg10_end', 'mem_available_GiB_start', 'mem_available_GiB_end',
  'etcd_slow_apply_count', 'etcd_db_bytes', 'etcd_storage'];
export const ETCD_LOG = `${KWOK_WORKDIR}/logs/etcd.log`;

function number(text) {
  if (typeof text !== 'string' || !/^\d+(?:\.\d+)?$/u.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function pressure(text, kind) {
  if (typeof text !== 'string') return null;
  const line = text.split('\n').find((value) => value.startsWith(`${kind} `));
  return number(line?.match(/^(?:some|full) avg10=(\S+) avg60=\S+ avg300=\S+ total=\d+$/u)?.[1]);
}

export function parseHostSample(load, cpu, io, meminfo) {
  const available = number(meminfo?.match(/^MemAvailable:[ \t]+(\d+)[ \t]+kB[ \t]*$/mu)?.[1]);
  return { load1: number(load?.split(/\s/u)[0]), psi_cpu_some_avg10: pressure(cpu, 'some'),
    psi_io_some_avg10: pressure(io, 'some'), psi_io_full_avg10: pressure(io, 'full'),
    mem_available_GiB: available === null ? null : available / 1048576 };
}

export async function sampleHost(read = readBounded) {
  const values = [];
  for (const path of ['/proc/loadavg', '/proc/pressure/cpu', '/proc/pressure/io', '/proc/meminfo']) {
    try { values.push((await read(path, 4096, 1000)).toString('utf8')); }
    catch { values.push(null); } // Missing readings stay explicit; block admission fails closed.
  }
  return parseHostSample(...values);
}

export function blockStartRefusal(sample, bounds) {
  const psi = sample?.psi_cpu_some_avg10, memory = sample?.mem_available_GiB;
  if (!Number.isFinite(psi) || psi > bounds.block_start_psi_cpu_some_avg10_max) {
    return `psi_cpu_some_avg10=${psi}; maximum=${bounds.block_start_psi_cpu_some_avg10_max}`;
  }
  if (!Number.isFinite(memory) || memory < bounds.block_start_mem_available_min_GiB) {
    return `mem_available_GiB=${memory}; minimum=${bounds.block_start_mem_available_min_GiB}`;
  }
  return null;
}

export function hostContext(start, end, count = null, replay = null) {
  const observation = replay ?? {}, bytes = observation.etcd_db_bytes;
  const result = { etcd_slow_apply_count: count,
    etcd_db_bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
    etcd_storage: ['disk', 'tmpfs'].includes(observation.etcd_storage) ? observation.etcd_storage : null };
  for (const key of ['load1', 'psi_cpu_some_avg10', 'psi_io_some_avg10', 'psi_io_full_avg10', 'mem_available_GiB']) {
    result[`${key}_start`] = start?.[key] ?? null; result[`${key}_end`] = end?.[key] ?? null;
  }
  return result;
}

export async function etcdOffset(path = ETCD_LOG) {
  try { return (await deadline(() => stat(path), 1000, 'etcd log stat')).size; }
  catch { return null; }
}

export async function slowApplyCount(offset, path = ETCD_LOG) {
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  const end = await etcdOffset(path);
  if (end === null || end < offset || end - offset > 67108864) return null;
  if (end === offset) return 0;
  const input = createReadStream(path, { start: offset, end: end - 1,
    highWaterMark: 65536, signal: AbortSignal.timeout(30000) });
  let pending = '', bytes = 0, count = 0;
  try {
    for await (const chunk of input) {
      bytes += chunk.length; if (bytes > 67108864) return null;
      const lines = (pending + chunk.toString('utf8')).split('\n'); pending = lines.pop();
      if (Buffer.byteLength(pending) > 1048576) return null;
      count += lines.filter((line) => line.includes('"msg":"apply request took too long"')).length;
    }
    return count + Number(pending.includes('"msg":"apply request took too long"'));
  } catch { return null; }
  finally { input.destroy(); }
}
