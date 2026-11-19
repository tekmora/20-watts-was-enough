import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { exactKeys } from '../lib/exact-keys.mjs';
import { loadConfig, validateConfig, COMMITTED_ETCD_STORAGE } from './config.mjs';
import { calibrationResult, planBlocks } from './plan.mjs';
import { readBounded, writeExclusive, sha256, HarnessError } from './io.mjs';
import { assertExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';

export function freezeConfig(config, record, receipt, outputs) {
  assertExperimentExecutionReceipt(receipt.execution, { artifact: 'candidate-001', profile: 'calibration' });
  if (receipt.etcd_storage !== COMMITTED_ETCD_STORAGE || config.cluster.etcd_storage !== COMMITTED_ETCD_STORAGE) {
    throw new HarnessError('etcd_storage_override', 'calibration storage differs from committed configuration');
  }
  const calculated = calibrationResult(config, outputs, receipt);
  if (!exactKeys(record, Object.keys(calculated)) || canonicalJson(record) !== canonicalJson(calculated)) {
    throw new HarnessError('freeze', 'calibration record does not match retained cells and receipt');
  }
  if (!config.lambda_pods_s.every((v) => v === null)) throw new HarnessError('freeze', 'configuration already frozen');
  return validateConfig({ ...config, lambda_pods_s: record.lambda_pods_s });
}

export async function writeFreeze(from, out) {
  const config = await loadConfig();
  const readJson = async (name) => JSON.parse((await readBounded(resolve(from, name), 67108864)).toString());
  const record = await readJson('calibration.json'), receipt = await readJson('execution-receipt.json');
  const outputs = [];
  for (const block of planBlocks(config, 'calibration')) {
    for (const cell of block.cells) outputs.push(await readJson(`${block.seed}-${cell.id}.metrics.json`));
  }
  const frozen = freezeConfig(config, record, receipt, outputs);
  // Reviewable proposed config: source replacement is a separate reviewed action.
  await writeExclusive(out, canonicalJson(frozen));
  await writeExclusive(`${out}.freeze.json`, canonicalJson({ schema: 1, artifact: 'candidate-001', authority: 'NO_RESULT',
    calibration_sha256: sha256(canonicalJson(record)), config_sha256: sha256(canonicalJson(frozen)),
    receipt_sha256: record.receipt_sha256 }));
  return frozen;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length !== 4 || argv[0] !== '--from' || argv[2] !== '--out') throw new HarnessError('cli', 'freeze --from <calibration-dir> --out <new-config-file>');
  writeFreeze(argv[1], resolve(argv[3])).catch((error) => { console.error(error.code ?? error.message); process.exitCode = 1; });
}
