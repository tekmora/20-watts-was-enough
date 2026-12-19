import https from 'node:https';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, rm, lstat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { deadline, HarnessError } from './io.mjs';

export async function hashFile(path, cap, timeoutMs = 30000) {
  if (!Number.isSafeInteger(cap) || cap < 1) throw new HarnessError('file_cap', 'invalid hash cap');
  const hash = createHash('sha256'); let bytes = 0;
  const input = createReadStream(path, { highWaterMark: 65536, signal: AbortSignal.timeout(timeoutMs) });
  try {
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > cap) throw new HarnessError('file_cap', 'hash input exceeds cap');
      hash.update(chunk);
    }
    return { sha256: hash.digest('hex'), bytes };
  } finally { input.destroy(); }
}

function downloadResponse(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { signal: AbortSignal.timeout(timeoutMs) }, resolve);
    req.on('error', reject);
  });
}

function validatePin(pin, cap, timeoutMs) {
  if (!/^https:\/\//u.test(pin.url) || !/^[a-f0-9]{64}$/u.test(pin.sha256) || !Number.isSafeInteger(cap) || cap < 1
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new HarnessError('pin', 'pin format or cap');
}

async function pinnedResponse(initialUrl, end, request) {
  let url = initialUrl, response = null;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    response = await request(url, Math.max(1, Math.ceil(end - performance.now())));
    if (![301, 302, 303, 307, 308].includes(response.statusCode)) break;
    response.destroy();
    url = new URL(response.headers.location, url).href;
    if (!url.startsWith('https:')) throw new HarnessError('pin_redirect', 'HTTPS required');
  }
  if (response?.statusCode !== 200) { response?.destroy(); throw new HarnessError('pin_download', 'download status or redirect bound'); }
  return response;
}

export async function downloadPin(pin, target, { cap = 536870912, timeoutMs = 300000,
  request = downloadResponse } = {}) {
  validatePin(pin, cap, timeoutMs);
  const end = performance.now() + timeoutMs;
  const response = await pinnedResponse(pin.url, end, request);
  let bytes = 0; const hash = createHash('sha256');
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > cap) { callback(new HarnessError('pin_cap', 'pin download exceeds cap')); return; }
    hash.update(chunk); callback(null, chunk);
  } });
  const partial = `${target}.partial`;
  const output = createWriteStream(partial, { flags: 'wx', mode: 0o700 });
  try {
    await pipeline(response, meter, output, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(end - performance.now()))) });
    if (hash.digest('hex') !== pin.sha256) throw new HarnessError('pin_mismatch', 'download SHA-256 mismatch');
    await deadline(() => link(partial, target), 30000, 'publish pinned download');
    await deadline(() => rm(partial), 30000, 'remove published partial');
    return target;
  } catch (error) {
    // Only this invocation's exclusive partial file may be removed.
    if (output.bytesWritten > 0) await deadline(() => rm(partial), 30000, 'remove failed download');
    throw error;
  }
}

export async function copyAuditSegment(source, target, offset, cap = 4294967296) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(cap) || cap < 1) throw new HarnessError('audit_offset', 'invalid offset or cap');
  const info = await deadline(() => lstat(source), 30000, 'audit stat');
  if (!info.isFile() || offset > info.size) throw new HarnessError('audit_offset', 'offset beyond audit file');
  if (info.size - offset > cap) throw new HarnessError('audit_cap', 'segment cap');
  if (offset === info.size) {
    await deadline((signal) => writeFile(target, '', { flag: 'wx', mode: 0o600, signal }), 30000, 'empty audit segment');
    return 0;
  }
  let bytes = 0;
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > cap ? new HarnessError('audit_cap', 'segment cap') : null, chunk);
  } });
  await pipeline(createReadStream(source, { start: offset, end: info.size - 1 }), meter,
    createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(30000) });
  return bytes;
}
