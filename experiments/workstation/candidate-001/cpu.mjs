// R46 shared bounded tick accounting; NO_RESULT development code.
import { HarnessError } from './io.mjs';

function statFields(text) {
  if (typeof text !== 'string' || text.length > 65536) throw new HarnessError('cpu', 'stat input cap');
  const start = text.indexOf('('), end = text.lastIndexOf(')');
  if (start < 1 || end <= start || !/^\d+ $/u.test(text.slice(0, start))) throw new HarnessError('cpu', 'malformed comm');
  const fields = text.slice(end + 1).trim().split(/\s+/u);
  if (fields.length < 20 || !/^[A-Za-z]$/u.test(fields[0]) || !/^\d+$/u.test(fields[19])) throw new HarnessError('cpu', 'short stat record');
  return { fields, pid: Number(text.slice(0, start).trim()), comm: text.slice(start + 1, end) };
}

function tickCount(fields) {
  const ticks = [11, 12, 13, 14].map((index) => {
    if (!/^\d+$/u.test(fields[index])) throw new HarnessError('cpu', 'invalid CPU ticks');
    return BigInt(fields[index]);
  }).reduce((sum, value) => sum + value, 0n);
  if (ticks > BigInt(Number.MAX_SAFE_INTEGER)) throw new HarnessError('cpu', 'tick overflow');
  return Number(ticks);
}

export function parseProcStat(text, clkTck) {
  if (!Number.isSafeInteger(clkTck) || clkTck <= 0) throw new HarnessError('cpu', 'invalid CLK_TCK');
  const { fields, pid, comm } = statFields(text), ticks = tickCount(fields);
  return { pid, comm, ticks, cpu_s: ticks / clkTck,
    children_cpu_s: Number(BigInt(fields[13]) + BigInt(fields[14])) / clkTck, start_ticks: fields[19] };
}

function validateSamples(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length < 1 || before.length > 8
    || before.length !== after.length) throw new HarnessError('cpu', 'process sample set');
}

export function cpuCost(before, after, successfulPlacements) {
  if (!Number.isSafeInteger(successfulPlacements) || successfulPlacements < 0) throw new HarnessError('cpu', 'placement count');
  validateSamples(before, after);
  const identities = new Set();
  const delta = before.reduce((sum, sample, index) => {
    const next = after[index];
    if (sample.pid !== next.pid || sample.start_ticks !== next.start_ticks || identities.has(sample.pid)) {
      throw new HarnessError('cpu', 'process identity changed');
    }
    identities.add(sample.pid);
    const seconds = next.cpu_s - sample.cpu_s;
    if (!Number.isFinite(seconds) || seconds < 0) throw new HarnessError('cpu', 'counter regressed');
    return sum + seconds;
  }, 0);
  return { scheduler_cpu_s: delta, c: successfulPlacements === 0 ? null : delta / successfulPlacements };
}

// armCpuCost reuses tick validation in bounded batches, including all nine A4 processes.
export function armCpuCost(before, after, successes) {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length < 1 || before.length > 9
    || before.length !== after.length || new Set(before.map((sample) => sample.pid)).size !== before.length) {
    throw new HarnessError('cpu', 'invalid arm sample set');
  }
  let total = 0;
  for (let index = 0; index < before.length; index += 8) {
    total += cpuCost(before.slice(index, index + 8), after.slice(index, index + 8), successes).scheduler_cpu_s;
  }
  return { scheduler_cpu_s: total, c: successes === 0 ? null : total / successes };
}
