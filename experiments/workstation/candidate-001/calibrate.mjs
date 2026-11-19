import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { assertExperimentExecutionReceipt } from '../lib/execution-receipt.mjs';
import { loadConfig } from './config.mjs';
import { calibrationResult } from './plan.mjs';
import { runProfile } from './vm-run.mjs';
import { writeExclusive, HarnessError } from './io.mjs';

export async function calibrate(out, run = runProfile) {
  const config = await loadConfig();
  const { receipt, outputs } = await run({ profile: 'calibration', out: resolve(out) });
  assertExperimentExecutionReceipt(receipt.execution, { artifact: 'candidate-001', profile: 'calibration' });
  const record = calibrationResult(config, outputs, receipt);
  await writeExclusive(resolve(out, 'calibration.json'), canonicalJson(record));
  return record;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length !== 2 || argv[0] !== '--out') throw new HarnessError('cli', 'calibrate --out <new-directory>');
  calibrate(argv[1]).catch((error) => { console.error(error.code ?? error.message); process.exitCode = 1; });
}
