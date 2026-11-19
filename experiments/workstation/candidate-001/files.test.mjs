import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { readBounded, writeExclusive, sha256, deadline } from './io.mjs';
import { hashFile, downloadPin, copyAuditSegment } from './files.mjs';
import { startBounded, runBounded, stderrTail } from './process.mjs';
const io = (operation) => deadline(operation, 1000, 'test I/O');
async function temporary() {
  await io(() => mkdir('.workingdir', { recursive: true }));
  return io(() => mkdtemp(resolve('.workingdir/candidate-001-files-')));
}
function response(data, statusCode = 200, location) {
  return Object.assign(Readable.from([Buffer.from(data)]), { statusCode, headers: { location } });
}
test('files: bounded exclusive reads/writes and positive/negative/boundary SHA checks', async () => {
  const dir = await temporary(), path = resolve(dir, 'bytes');
  try {
    await writeExclusive(path, 'abcd');
    assert.equal((await readBounded(path, 4)).toString(), 'abcd');
    assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.throws(() => sha256(undefined), TypeError);
    await assert.rejects(readBounded(path, 3), /input_cap/);
    await assert.rejects(readBounded(path, 0), /read cap/);
    await assert.rejects(writeExclusive(path, 'overwrite'), /EEXIST/);
    assert.deepEqual(await hashFile(path, 4), { bytes: 4, sha256: sha256('abcd') });
    await assert.rejects(hashFile(path, 3), /file_cap/);
    await assert.rejects(hashFile(path, 0), /invalid hash/);
    assert.equal(await deadline(async () => 42, 100), 42);
    await assert.rejects(deadline(() => new Promise(() => {}), 1), /timeout/);
    await assert.rejects(deadline(async () => 42, 0), /bounds/);
  } finally { await io(() => rm(dir, { recursive: true })); }
});
test('files: pin mismatch, HTTPS redirects, size cap and existing evidence refusal', async () => {
  const dir = await temporary(), pin = { url: 'https://fixture.invalid/x', sha256: sha256('pinned') };
  const options = { request: async () => response('pinned'), cap: 6 };
  try {
    const target = resolve(dir, 'pin');
    assert.equal(await downloadPin(pin, target, options), target);
    assert.equal((await readBounded(target, 6)).toString(), 'pinned');
    await assert.rejects(downloadPin(pin, target, options), /EEXIST/);
    await assert.rejects(downloadPin(pin, resolve(dir, 'wrong'), { request: async () => response('wrong') }), /pin_mismatch/);
    await assert.rejects(downloadPin(pin, resolve(dir, 'large'), { ...options, cap: 5 }), /pin_cap/);
    let count = 0;
    await downloadPin(pin, resolve(dir, 'redirect'), { request: async () => ++count === 1
      ? response('', 302, 'https://fixture.invalid/next') : response('pinned') });
    assert.equal(count, 2);
    await assert.rejects(downloadPin(pin, resolve(dir, 'loop'), { request: async () => response('', 302, pin.url) }), /redirect bound/);
    await assert.rejects(downloadPin(pin, resolve(dir, 'plain'), { request: async () => response('', 302, 'http://fixture.invalid') }), /HTTPS required/);
    await assert.rejects(downloadPin({ ...pin, sha256: 'bad' }, resolve(dir, 'bad')), /pin format/);
    assert.equal((await io(() => readFile(target, 'utf8'))), 'pinned');
  } finally { await io(() => rm(dir, { recursive: true })); }
});
test('files: audit byte offset, empty segment, cap, malformed bounds and exclusive output', async () => {
  const dir = await temporary(), source = resolve(dir, 'audit');
  try {
    await writeExclusive(source, 'old\nnew\n');
    assert.equal(await copyAuditSegment(source, resolve(dir, 'segment'), 4, 4), 4);
    assert.equal((await readBounded(resolve(dir, 'segment'), 4)).toString(), 'new\n');
    assert.equal(await copyAuditSegment(source, resolve(dir, 'empty'), 8, 1), 0);
    await assert.rejects(copyAuditSegment(source, resolve(dir, 'cap'), 0, 4), /audit_cap/);
    await assert.rejects(copyAuditSegment(source, resolve(dir, 'bad'), -1), /audit_offset/);
    await assert.rejects(copyAuditSegment(source, resolve(dir, 'segment'), 0), /EEXIST/);
  } finally { await io(() => rm(dir, { recursive: true })); }
});
function fakeProcess(action) {
  const child = Object.assign(new EventEmitter(), { pid: 123456789, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const calls = [], kills = []; let closed = false;
  child.once('close', () => { closed = true; });
  const spawnImpl = (file, argv, options) => { calls.push({ file, argv, options }); queueMicrotask(() => action(child)); return child; };
  const killImpl = (_child, signal) => { kills.push(signal);
    if (!closed) queueMicrotask(() => { if (!closed) child.emit('close', null, signal); }); };
  return { child, calls, kills, options: { timeoutMs: 50, outputCap: 4, spawnImpl, killImpl } };
}
test('subprocess: shell-free argv, combined output boundary and nonzero exit', async () => {
  const good = fakeProcess((c) => { c.stdout.write('12'); c.stderr.write('34'); c.emit('close', 0, null); });
  const result = await runBounded('/fake', ['literal $(text)'], good.options);
  assert.equal(result.stdout.toString(), '12'); assert.equal(good.calls[0].options.shell, false);
  assert.equal(good.calls[0].options.detached, true); assert.ok(good.kills.includes('SIGKILL'));
  const bad = fakeProcess((c) => c.emit('close', 1, null));
  await assert.rejects(runBounded('/fake', [], bad.options), /subprocess_exit/);
  assert.throws(() => startBounded('/fake', [], { timeoutMs: 0 }), /bounds/);
});
test('subprocess: output cap kills group, cancellation, spawn failure, timeout and expected stop', async () => {
  const big = fakeProcess((c) => { c.stdout.write('123'); c.stderr.write('45'); });
  await assert.rejects(runBounded('/fake', [], big.options), /subprocess_output_cap/);
  assert.deepEqual(big.kills, ['SIGKILL', 'SIGKILL']);
  const slow = fakeProcess(() => {});
  await assert.rejects(runBounded('/fake', [], { ...slow.options, timeoutMs: 1 }), /subprocess_timeout/);
  const missing = fakeProcess((c) => { c.emit('error', new Error('planted')); c.emit('close', -1, null); });
  await assert.rejects(runBounded('/fake', [], missing.options), /subprocess_spawn/);
  const cancelled = fakeProcess(() => {});
  await assert.rejects(runBounded('/fake', [], { ...cancelled.options, signal: AbortSignal.abort() }), /subprocess_cancelled/);
  const stopped = fakeProcess(() => {}), process = startBounded('/fake', [], stopped.options);
  process.stop(); await process.done;
  assert.ok(stopped.kills.includes('SIGTERM'));
});

test('subprocess: duplicate close events cannot repeat cleanup', async () => {
  const f = fakeProcess((c) => { c.emit('close', 0, null); c.emit('close', 0, null); });
  await runBounded('/fake', [], f.options);
  assert.deepEqual(f.kills, ['SIGKILL']);
});

test('subprocess: real nonzero child retains the last 2000 stderr bytes; success has no tail', { timeout: 15000 }, async () => {
  for (const bytes of [0, 1999, 2000, 5000]) {
    const text = bytes ? 'x'.repeat(Math.max(0, bytes - 4)) + 'TAIL'.slice(0, bytes) : '';
    await assert.rejects(runBounded(process.execPath,
      ['-e', `process.stderr.write(${JSON.stringify(text)}, () => { process.exitCode = 3; });`],
      { timeoutMs: 2000, outputCap: 10000 }), (error) => {
      assert.equal(error.code, 'subprocess_exit'); assert.equal(error.exit_code, 3);
      assert.equal(error.stderr_tail, text.slice(-2000));
      assert.ok(Buffer.byteLength(error.stderr_tail) <= 2000);
      return true;
    });
  }
  const good = await runBounded(process.execPath, ['-e', 'process.stderr.write("success")'], { timeoutMs: 2000 });
  assert.equal(good.code, 0); assert.equal(good.stderr.toString(), 'success');
  assert.equal(Object.hasOwn(good, 'stderr_tail'), false);
  assert.equal(stderrTail('é'.repeat(1000)), 'é'.repeat(1000));
  assert.ok(Buffer.byteLength(stderrTail('🦠'.repeat(1000) + 'TAIL')) <= 2000);
  assert.ok(stderrTail(Buffer.alloc(5000, 255)).endsWith('\ufffd'));
  assert.ok(Buffer.byteLength(stderrTail(Buffer.alloc(5000, 255))) <= 2000);
});
