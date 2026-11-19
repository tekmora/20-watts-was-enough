import { spawn } from 'node:child_process';
import { HarnessError } from './io.mjs';

export function stderrTail(bytes) {
  const utf8 = Buffer.from(Buffer.from(bytes).subarray(-2000).toString('utf8'));
  let start = Math.max(0, utf8.length - 2000);
  for (let skip = 0; skip < 3 && start < utf8.length && (utf8[start] & 0xc0) === 0x80; skip += 1) start += 1;
  return utf8.subarray(start).toString('utf8');
}

function killGroup(child, signal) {
  if (!Number.isInteger(child.pid) || child.pid <= 1) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function validateCommand(file, argv, timeoutMs, outputCap) {
  if (typeof file !== 'string' || !file || !Array.isArray(argv) || argv.some((a) => typeof a !== 'string')
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(outputCap) || outputCap < 1) {
    throw new HarnessError('subprocess_bounds', 'invalid command or bounds');
  }
}

export function startBounded(file, argv, options) {
  const { timeoutMs, outputCap, input, spawnImpl, uid, gid, cwd, killImpl, signal: abortSignal } = {
    outputCap: 67108864, spawnImpl: spawn, killImpl: killGroup, ...options };
  validateCommand(file, argv, timeoutMs, outputCap);
  const child = spawnImpl(file, argv, { shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'], uid, gid, cwd });
  let expectedStop = false, failure = null, total = 0;
  const chunks = { stdout: [], stderr: [] };
  const stop = (error) => { failure ??= error; killImpl(child, 'SIGKILL'); };
  const done = new Promise((resolve, reject) => {
    const abort = () => stop(new HarnessError('subprocess_cancelled', 'command cancelled'));
    abortSignal?.addEventListener('abort', abort, { once: true });
    if (abortSignal?.aborted) abort();
    const timer = setTimeout(() => stop(new HarnessError('subprocess_timeout', 'command deadline')), timeoutMs);
    child.on('error', (cause) => { failure = new HarnessError('subprocess_spawn', `${file}: command start failed`, { cause }); });
    for (const channel of ['stdout', 'stderr']) child[channel].on('data', (chunk) => {
      total += chunk.length;
      if (total > outputCap) stop(new HarnessError('subprocess_output_cap', 'combined output cap'));
      else chunks[channel].push(chunk);
    });
    child.stdin.on('error', (cause) => { if (cause.code !== 'EPIPE') stop(new HarnessError('subprocess_stdin', 'input failed', { cause })); });
    child.once('close', (code, signal) => {
      clearTimeout(timer); abortSignal?.removeEventListener('abort', abort);
      // No descendants survive successful or failed completion of an owned process group.
      killImpl(child, 'SIGKILL');
      if (failure) reject(failure);
      else if (code !== 0 && !expectedStop) {
        const error = new HarnessError('subprocess_exit', `${file}: exit ${code}, signal ${signal}`);
        error.exit_code = code; error.signal = signal;
        error.stderr_tail = stderrTail(Buffer.concat(chunks.stderr));
        reject(error);
      }
      else resolve({ stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr), code, signal });
    });
    child.stdin.end(input);
  });
  return { child, done, stop() { expectedStop = true; killImpl(child, 'SIGTERM'); } };
}

export async function runBounded(file, argv, options) { return startBounded(file, argv, options).done; }
