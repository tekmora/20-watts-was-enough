// R47 explicit stream phases, fault retention and conformance.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { formatSeedHex, uint32SeedBytes } from '../lib/stream-seed.mjs';
import { stream } from './trace.mjs';

// NO_RESULT: cross-language construction checks, not placement measurements.
test('c001 streams: frozen labels, raw draws and midpoint uniforms regenerate exactly', async () => {
  const tuples = [
    { seed: 0, phase: 'development', scope: 'order', canonicalID: '0' },
    { seed: 1, phase: 'development', scope: 'probe', canonicalID: '10025043' },
    { seed: 4294967295, phase: 'confirmation', scope: 'probe', canonicalID: '25000032' },
    { seed: 0, phase: 'confirmation', scope: 'shard', canonicalID: '9' },
  ];
  const regenerated = tuples.map((tuple) => {
    const { seed, phase, scope, canonicalID } = tuple;
    const rng = stream(seed, scope, canonicalID, phase);
    const raw = Array.from({ length: 4 }, () => rng.nextUint64());
    return { ...tuple,
      label: `c001.v1|${phase}|cluster-placement|${formatSeedHex(uint32SeedBytes(seed))}|${scope}|${canonicalID}`,
      uint64: raw.map(String),
      uniform: raw.map((x) => (Number(x >> 12n) + 0.5) / 4503599627370496) };
  });
  const frozen = JSON.parse(await readFile(new URL('./testdata/c001-stream-vectors.json', import.meta.url),
    { encoding: 'utf8', signal: AbortSignal.timeout(10000) }));
  assert.deepEqual(regenerated, frozen);
});

test('c001 arm stream scopes: pairing, isolation and validation', () => {
  for (const scope of ['order', 'probe', 'shard']) {
    assert.equal(stream(1, scope, '99', 'development').nextUint64(), stream(1, scope, '99', 'development').nextUint64());
  }
  assert.notEqual(stream(1, 'probe', '99', 'development').nextUint64(), stream(1, 'shard', '99', 'development').nextUint64());
  assert.notEqual(stream(1, 'probe', '99', 'development').nextUint64(), stream(1, 'probe', '100', 'development').nextUint64());
  assert.throws(() => stream(1, 'probe', '01', 'development'), /canonical ID/);
  assert.throws(() => stream(1, 'probe', '0', 'unknown'), /phase/);
  assert.throws(() => stream(1, 'unknown', '0', 'development'), /scope/);
});
