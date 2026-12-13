// R38 partition port bounds; R55 VM names and document names; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.mjs';
import { EFFECTIVE_CONFIG, launchArgs, nftRule, VM_DOCUMENT_FILES, VM_NAME_PATTERN, vmName, VM_ROOT } from './vm-config.mjs';

const config = await loadConfig();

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

test('R55 VM_NAME_PATTERN: 16 lowercase hex digits accepted and 15, 17 and uppercase refused', () => {
  for (const valid of ['tw-c001-0000000000000000', 'tw-c001-0123456789abcdef', 'tw-c001-ffffffffffffffff']) {
    assert.equal(VM_NAME_PATTERN.test(valid), true);
    assert.equal(launchArgs(config, valid)[2], valid);
  }
  for (const invalid of ['tw-c001-0123456789abcde', 'tw-c001-0123456789abcdef0', 'tw-c001-0123456789ABCDEF',
    'tw-c001-0123456789abcdeF', 'tw-c001-0123456789abcdeg', 'tw-c002-0123456789abcdef', 'tw-c001-0123456789abcdef ', '']) {
    assert.equal(VM_NAME_PATTERN.test(invalid), false);
    assert.throws(() => launchArgs(config, invalid), { code: 'vm_name' });
  }
  for (const nonString of [null, undefined, 123, ['tw-c001-0123456789abcdef']]) {
    assert.throws(() => launchArgs(config, nonString), { code: 'vm_name' });
  }
});

test('R55 vmName and VM_DOCUMENT_FILES: eight-byte builder and frozen prepareVm document list', () => {
  assert.equal(vmName(Buffer.from('0123456789abcdef', 'hex')), 'tw-c001-0123456789abcdef');
  assert.equal(vmName(new Uint8Array(8)), 'tw-c001-0000000000000000');
  assert.equal(VM_NAME_PATTERN.test(vmName(Buffer.alloc(8, 0xfe))), true);
  for (const invalid of [Buffer.alloc(7), Buffer.alloc(9), new Uint8Array(0), '0123456789abcdef', [0, 1, 2, 3, 4, 5, 6, 7], null, undefined]) {
    assert.throws(() => vmName(invalid), { code: 'vm_name' });
  }
  assert.equal(Object.isFrozen(VM_DOCUMENT_FILES), true);
  assert.deepEqual(VM_DOCUMENT_FILES, ['kwokctl.json', 'audit-policy.json', 'nodes.json', EFFECTIVE_CONFIG.slice(VM_ROOT.length + 1)]);
  assert.equal(VM_DOCUMENT_FILES[3], 'effective-config.json');
});
