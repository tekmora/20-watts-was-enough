// R38 offline reproducible arm build; NO_RESULT development code.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { configIdentity } from './config.mjs';
import { runBounded } from './process.mjs';
import { readBounded, writeExclusive, sha256, deadline, HarnessError } from './io.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// ARM_BUILD_DIRECTORY is the default host-side state location, shared by build and VM preflight.
export const ARM_BUILD_DIRECTORY = resolve(HERE, '../../../.workingdir/c001-arm-build');
export const ARM_DOWNLOAD = 'go -C experiments/workstation/candidate-001/arms mod download';
export const ARM_REFRESH = 'node experiments/workstation/candidate-001/arm-build.mjs --out .workingdir/c001-arm-build --write-config';
export const ARM_BINARY_NAMES = Object.freeze(['c001-replica', 'c001-agent', 'c001-aggregator']);
const io = (operation) => deadline(operation, 30000, 'arm build filesystem');

// checkBuildInfo validates the measured R38 go version -m fields, rejecting VCS provenance.
export function checkBuildInfo(text, expected) {
  const lines = text.toString().trimEnd().split('\n');
  if (lines.length > 4096 || !lines[0]?.endsWith(`: ${expected.go_version}`)) throw new HarnessError('arm_build_settings', 'Go version differs');
  const settings = {};
  for (const line of lines.slice(1)) {
    const match = line.match(/^\s+build\s+([^=\s]+)=(.*)$/u);
    if (!match) continue;
    if (Object.hasOwn(settings, match[1]) || match[1].startsWith('vcs.')) throw new HarnessError('arm_build_settings', 'duplicate or vcs.* setting');
    settings[match[1]] = match[2];
  }
  const fields = { GOOS: expected.goos, GOARCH: expected.goarch, GOAMD64: expected.goamd64,
    GOEXPERIMENT: expected.go_version.split('-X:')[1], CGO_ENABLED: String(expected.cgo_enabled), '-trimpath': 'true' };
  if (Object.entries(fields).some(([key, value]) => settings[key] !== value)) throw new HarnessError('arm_build_settings', 'build setting differs');
  return settings;
}

async function buildOnce(config, out, effects) {
  const directory = await io(() => effects.mkdtemp(resolve(out, 'build-'))), build = config.arm_build;
  const environment = ['CGO_ENABLED=0', 'GOPROXY=off', 'GOFLAGS=-p=4', 'GOTOOLCHAIN=local',
    `GOOS=${build.goos}`, `GOARCH=${build.goarch}`, `GOAMD64=${build.goamd64}`, `GOEXPERIMENT=${build.go_version.split('-X:')[1]}`];
  const options = { timeoutMs: 600000, outputCap: config.bounds.subprocess_output_bytes, cwd: resolve(HERE, 'arms') };
  await effects.run('env', [...environment, 'go', 'build', ...build.flags, '-o', `${directory}/`, './cmd/...'], options);
  const binaries = {}, settings = {};
  for (const name of ARM_BINARY_NAMES) {
    const path = resolve(directory, name);
    binaries[name] = sha256(await effects.read(path, config.bounds.pin_bytes));
    const result = await effects.run('go', ['version', '-m', path], { timeoutMs: 30000, outputCap: 1048576 });
    settings[name] = checkBuildInfo(result.stdout, build);
  }
  return { directory: basename(directory), binaries, settings };
}

// buildArms builds twice, compares independent outputs, and exclusively creates a build record.
export async function buildArms({ out, writeConfig = false }, dependencies = {}) {
  const effects = { run: runBounded, read: readBounded, mkdir, mkdtemp, write: writeExclusive,
    replace: (path, bytes) => deadline((signal) => writeFile(path, bytes, { signal }), 30000, 'build config write'), ...dependencies };
  const configPath = resolve(HERE, 'harness.config.json'), identityPath = resolve(HERE, 'config.identity.json');
  const config = JSON.parse((await effects.read(configPath, 65536)).toString());
  await io(() => effects.mkdir(out, { recursive: true }));
  const goSum = sha256(await effects.read(resolve(HERE, 'arms/go.sum'), 1048576));
  if (!writeConfig && goSum !== config.arm_build.go_sum) throw new HarnessError('arm_build_settings', 'go.sum differs');
  const first = await buildOnce(config, out, effects), second = await buildOnce(config, out, effects);
  if (canonicalJson(first.binaries) !== canonicalJson(second.binaries)) throw new HarnessError('arm_build_reproducibility', 'two build hashes differ');
  if (canonicalJson(first.settings) !== canonicalJson(second.settings)) throw new HarnessError('arm_build_settings', 'two build settings differ');
  if (!writeConfig && canonicalJson(first.binaries) !== canonicalJson(config.arm_build.binaries)) throw new HarnessError('arm_binary_mismatch', 'build differs from frozen hashes');
  const record = { schema: 1, authority: 'NO_RESULT', record: 'R38', go_sum: goSum, first, second };
  await effects.write(resolve(out, 'build-record.json'), canonicalJson(record));
  if (writeConfig) {
    config.arm_build.go_sum = goSum; config.arm_build.binaries = first.binaries;
    await effects.replace(configPath, `${JSON.stringify(config, null, 2)}\n`);
    await effects.replace(identityPath, `${JSON.stringify({ sha256: configIdentity(config) })}\n`);
  }
  return record;
}

// verifyArmBinaries compares the hash of each arm binary with the configuration.
// A missing, oversized or changed binary throws; the driver calls this before any
// VM operation.
export async function verifyArmBinaries(config, directory = ARM_BUILD_DIRECTORY, dependencies = {}) {
  const read = dependencies.read ?? readBounded;
  try {
    const record = JSON.parse((await read(resolve(directory, 'build-record.json'), 1048576)).toString());
    if (!/^build-[A-Za-z0-9]{6}$/u.test(record.first?.directory)) throw new HarnessError('arm_binary_mismatch', 'build directory identity');
    const entries = [];
    for (const name of ARM_BINARY_NAMES) {
      const path = resolve(directory, record.first.directory, name), digest = sha256(await read(path, config.bounds.pin_bytes));
      if (digest !== config.arm_build.binaries[name]) throw new HarnessError('arm_binary_mismatch', 'binary hash differs');
      entries.push({ name, path, sha256: digest });
    }
    return entries;
  } catch (cause) { throw new HarnessError('arm_binary_mismatch', 'arm binary preflight failed', { cause }); }
}

export function parseArgs(argv) {
  if (![2, 3].includes(argv.length) || argv[0] !== '--out' || !argv[1]
    || (argv.length === 3 && argv[2] !== '--write-config')) throw new HarnessError('cli', '--out <dir> [--write-config]');
  return { out: resolve(argv[1]), writeConfig: argv.length === 3 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildArms(parseArgs(process.argv.slice(2))).then((record) => {
    console.log(JSON.stringify({ first: record.first.binaries, second: record.second.binaries }));
  }).catch((error) => { console.error(`${error.code ?? 'arm_build'}: ${error.message}`); process.exitCode = 1; });
}
