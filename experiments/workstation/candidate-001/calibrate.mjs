import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { assertExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { loadConfig, withEtcdStorage } from './config.mjs';
import { calibrationResult } from './plan.mjs';
import { runProfile } from './vm-run.mjs';
import { writeExclusive, HarnessError } from './io.mjs';

export function parseCalibrationArgs(argv) {
  if (![2, 4].includes(argv.length) || argv[0] !== '--out' || !argv[1]
    || (argv.length === 4 && (argv[2] !== '--etcd-storage' || !['disk', 'tmpfs'].includes(argv[3])))) {
    throw new HarnessError('cli', 'calibrate --out <new-directory> [--etcd-storage disk|tmpfs]');
  }
  return { out: resolve(argv[1]), ...(argv.length === 4 ? { etcdStorage: argv[3] } : {}) };
}

export async function calibrate(out, run = runProfile, etcdStorage) {
  const config = withEtcdStorage(await loadConfig(), etcdStorage);
  const { receipt, outputs } = await run({ profile: 'calibration', out: resolve(out), ...(etcdStorage === undefined ? {} : { etcdStorage }) });
  assertExperimentExecutionReceipt(receipt.execution, { artifact: 'candidate-001', profile: 'calibration' });
  const record = calibrationResult(config, outputs, receipt);
  await writeExclusive(resolve(out, 'calibration.json'), canonicalJson(record));
  return record;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const { out, etcdStorage } = parseCalibrationArgs(argv);
  calibrate(out, runProfile, etcdStorage).catch((error) => { console.error(error.code ?? error.message); process.exitCode = 1; });
}
