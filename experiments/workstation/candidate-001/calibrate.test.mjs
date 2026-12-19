import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { calibrate, parseCalibrationArgs } from './calibrate.mjs';
import { writeFreeze, freezeConfig } from './freeze.mjs';
import { planBlocks } from './plan.mjs';
import { loadConfig, withEtcdStorage } from './config.mjs';
import { deadline, readBounded, writeExclusive, sha256 } from './io.mjs';
const io = (operation) => deadline(operation, 1000, 'calibration test I/O');
const config = await loadConfig();
async function temporary() {
  await io(() => mkdir('.workingdir', { recursive: true }));
  return io(() => mkdtemp(resolve('.workingdir/candidate-001-calibration-')));
}
function measured(effective = config) {
  const receipt = { artifact: 'candidate-001', result_authority: 'NO_RESULT', profile: 'calibration',
    etcd_storage: effective.cluster.etcd_storage, config_sha256: sha256(canonicalJson(effective)),
    execution: createExperimentExecutionReceipt({ artifact: 'candidate-001', profile: 'calibration', command: 'vm-run', environment: {} }) };
  const outputs = planBlocks(config, 'calibration').flatMap((block) => block.cells.map((cell) => ({
    cell, seed: block.seed, phase: 'development', arm: 'A0', status: 'completed',
    metrics: { pending: 10, g_adm: 0 }, replay: { replay_lag: false }, receipt_sha256: sha256(canonicalJson(receipt)) })));
  return { receipt, outputs };
}
test('calibrate CLI: storage enum, default and closed arguments', () => {
  assert.deepEqual(parseCalibrationArgs(['--out', 'x']), { out: resolve('x') });
  for (const value of ['disk', 'tmpfs']) assert.equal(parseCalibrationArgs(['--out', 'x', '--etcd-storage', value]).etcdStorage, value);
  for (const args of [[], ['--out', ''], ['--out', 'x', '--etcd-storage'], ['--out', 'x', '--etcd-storage', 'other'],
    ['--out', 'x', '--more', 'tmpfs'], ['--out', 'x', '--etcd-storage', 'tmpfs', 'extra']]) {
    assert.throws(() => parseCalibrationArgs(args), /cli/);
  }
});
test('freeze: refuses storage override with specific code before recomputation', async () => {
  const directory = await temporary(), effective = withEtcdStorage(config, 'disk'), measurement = measured(effective);
  try {
    const record = await calibrate(directory, async (options) => {
      assert.equal(options.etcdStorage, 'disk'); return measurement;
    }, 'disk');
    assert.equal(record.config_sha256, measurement.receipt.config_sha256);
    assert.notEqual(record.config_sha256, sha256(canonicalJson(config)));
    assert.throws(() => freezeConfig(config, record, measurement.receipt, measurement.outputs), { code: 'etcd_storage_override' });
    assert.throws(() => freezeConfig(effective, record, measurement.receipt, measurement.outputs), { code: 'etcd_storage_override' });
    await writeExclusive(resolve(directory, 'execution-receipt.json'), canonicalJson(measurement.receipt));
    for (const row of measurement.outputs) await writeExclusive(resolve(directory, `${row.seed}-${row.cell.id}.metrics.json`), canonicalJson(row));
    await assert.rejects(writeFreeze(directory, resolve(directory, 'refused.json')), { code: 'etcd_storage_override' });
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('calibrate: explicit output record and source stability, incomplete and duplicate refusal', async () => {
  const directory = await temporary(), measurement = measured();
  try {
    const source = await readBounded(new URL('./harness.config.json', import.meta.url), 65536);
    const record = await calibrate(directory, async (options) => {
      assert.equal(options.profile, 'calibration'); return measurement;
    });
    assert.equal(record.authority, 'NO_RESULT'); assert.equal(record.lambda_pods_s.length, 3);
    const stored = JSON.parse((await readBounded(resolve(directory, 'calibration.json'), 65536)).toString());
    assert.deepEqual(stored, record);
    assert.equal(sha256(await readBounded(new URL('./harness.config.json', import.meta.url), 65536)), sha256(source));
    await assert.rejects(calibrate(directory, async () => measurement), /EEXIST/);
    await assert.rejects(calibrate(directory, async () => ({ ...measurement, outputs: [] })), /incomplete/);
  } finally { await io(() => rm(directory, { recursive: true })); }
});
test('freeze: recomputed receipt-bound proposal, unknown/tampered record and output reuse refusal', async () => {
  const directory = await temporary(), measurement = measured();
  try {
    const record = await calibrate(directory, async () => measurement);
    await writeExclusive(resolve(directory, 'execution-receipt.json'), canonicalJson(measurement.receipt));
    for (const row of measurement.outputs) {
      await writeExclusive(resolve(directory, `${row.seed}-${row.cell.id}.metrics.json`), canonicalJson(row));
    }
    const out = resolve(directory, 'frozen.config.json');
    const frozen = await writeFreeze(directory, out);
    assert.equal(frozen.cluster.etcd_storage, 'tmpfs');
    assert.deepEqual(frozen.lambda_pods_s, record.lambda_pods_s);
    const receipt = JSON.parse((await readBounded(`${out}.freeze.json`, 65536)).toString());
    assert.equal(receipt.config_sha256, sha256(canonicalJson(frozen)));
    await assert.rejects(writeFreeze(directory, out), /EEXIST/);
    await io(() => rm(resolve(directory, 'calibration.json')));
    await writeExclusive(resolve(directory, 'calibration.json'), canonicalJson({ ...record, extra: true }));
    await assert.rejects(writeFreeze(directory, resolve(directory, 'bad.json')), /does not match/);
  } finally { await io(() => rm(directory, { recursive: true })); }
});
