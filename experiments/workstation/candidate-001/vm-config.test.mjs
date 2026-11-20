// R38 partition port bounds; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nftRule } from './vm-config.mjs';

test('R38 nftRule: one and eight unique ports accepted', () => {
  for (const ports of [[6443], [6443, 10300, 10301, 10302, 10303, 10310, 10311, 32767]]) {
    assert.match(nftRule(2001, ports), /meta skuid 2001 tcp dport \{ /u);
    assert.ok(nftRule(2004, ports).includes(`{ ${ports.join(', ')} } drop`));
  }
});
test('R38 nftRule: zero and nine ports refused', () => {
  for (const ports of [[], Array.from({ length: 9 }, (_, i) => 10300 + i), [1, 1], [0], [65536], null]) {
    assert.throws(() => nftRule(2001, ports), { code: 'partition' });
  }
});
test('R38 nftRule: agent and aggregator UIDs refused', () => {
  for (const uid of [2000, 2005, 2100, 2101, 2103, 2110, 2001.5]) {
    assert.throws(() => nftRule(uid, [6443]), { code: 'partition' });
  }
});
