import { writeFile, lstat } from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { createHash } from 'node:crypto';

export class HarnessError extends Error {
  constructor(code, message, options) { super(`${code}: ${message}`, options); this.code = code; }
}

export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export async function deadline(operation, timeoutMs = 30000, label = 'I/O') {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new HarnessError('bounds', label);
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(() => operation(controller.signal)),
      new Promise((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(new HarnessError('timeout', label));
      }, timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

export async function readBounded(path, maxBytes, timeoutMs = 30000) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new HarnessError('bounds', 'read cap');
  const info = await deadline(() => lstat(path), timeoutMs, 'stat input');
  if (!info.isFile() || info.size > maxBytes) throw new HarnessError('input_cap', 'input file');
  const chunks = []; let length = 0;
  const input = createReadStream(path, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    signal: AbortSignal.timeout(timeoutMs), highWaterMark: 65536 });
  try {
    for await (const chunk of input) {
      length += chunk.length;
      if (length > maxBytes) throw new HarnessError('input_cap', 'input grew during read');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally { input.destroy(); }
}

export async function writeExclusive(path, bytes, timeoutMs = 30000) {
  return deadline((signal) => writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal }), timeoutMs, 'write output');
}
