// R49/R51 bounded guest and host command inventory; NO_RESULT development code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GUEST_COMMANDS, VM_ROOT } from './vm-config.mjs';
import { loadConfig } from './config.mjs';
import { readBounded, deadline, HarnessError } from './io.mjs';
import { opendir } from 'node:fs/promises';
import { armLaunchPlan } from './guest.mjs';
import { ARM_BINARY_NAMES } from './arm-build.mjs';

const HOST_MODULES = Object.freeze(['vm-stage.mjs', 'vm-run.mjs', 'evidence.mjs']);
const FORWARDERS = Object.freeze([
  Object.freeze({ module: 'guest.mjs', callee: 'runBounded', argument: 'file' }),
  Object.freeze({ module: 'process.mjs', callee: 'startBounded', argument: 'file' }),
  Object.freeze({ module: 'vm-stage.mjs', callee: 'exec', argument: '...args' }),
]);

function sourceTokens(source) {
  const pattern = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|=>|\.\.\.|[A-Za-z_$][\w$]*|[^\s]/gu;
  const tokens = [];
  for (let step = 0; step < source.length; step += 1) {
    const match = pattern.exec(source);
    if (!match) break;
    if (!match[0].startsWith('//') && !match[0].startsWith('/*')) tokens.push({ text: match[0], offset: match.index });
  }
  return tokens;
}

function relativeImports(tokens) {
  const paths = [];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index].text !== 'import') continue;
    for (let end = index + 1; end < tokens.length; end += 1) {
      const value = tokens[end].text;
      if ([';', '(', '.'].includes(value)) break;
      if (/^['"]\./u.test(value)) { paths.push(value.slice(1, -1)); break; }
    }
  }
  return paths;
}

async function guestSources() {
  const pending = [new URL('./guest.mjs', import.meta.url)], known = new Set(pending.map(String)), sources = [];
  try {
    for (let step = 0; step < 64 && pending.length > 0; step += 1) {
      const url = pending.shift(), source = (await readBounded(url, 4194304)).toString('utf8');
      const tokens = sourceTokens(source); sources.push({ url, source, tokens });
      for (const path of relativeImports(tokens)) {
        const target = new URL(path, url);
        if (known.has(String(target))) continue;
        if (known.size >= 64) throw new HarnessError('guest_command_scan', '64-module import cap');
        known.add(String(target)); pending.push(target);
      }
    }
    if (pending.length) throw new HarnessError('guest_command_scan', 'import walk incomplete');
    return sources;
  } catch (cause) { throw new HarnessError('guest_command_scan', 'guest import graph unavailable', { cause }); }
}

const word = (tokens, index) => tokens[index]?.text;

function spawnToken(tokens, index) {
  const value = word(tokens, index), previous = word(tokens, index - 1);
  if (!['run', 'start', 'command', 'runBounded', 'startBounded'].includes(value)) return false;
  if (word(tokens, index + 1) !== '(' || previous === 'function') return false;
  if (previous === '.') return ['run', 'start'].includes(value) && word(tokens, index - 2) === 'e';
  return true;
}

// Only matching delimiters are counted; strings, templates and comments are atomic tokens.
function matching(tokens, start, open, close, direction = 1) {
  let depth = 0;
  for (let step = 0; step < tokens.length; step += 1) {
    const index = start + step * direction, value = word(tokens, index);
    if (value === open) depth += 1;
    if (value === close && --depth === 0) return index;
  }
  assert.fail(`unclosed delimiter at ${start}`);
}

function expressionEnd(tokens, start) {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const value = word(tokens, index);
    if (depth === 0 && [',', ';', ')', ']', '}'].includes(value)) return index;
    if (['(', '[', '{'].includes(value)) depth += 1;
    if ([')', ']', '}'].includes(value)) depth -= 1;
  }
  return tokens.length;
}

function functionScope(tokens, index) {
  const open = tokens.findIndex((token, position) => position > index && token.text === '(');
  assert.ok(open > index, 'function parameters required');
  const close = matching(tokens, open, '(', ')'), body = close + 1;
  assert.equal(word(tokens, body), '{', 'function body required');
  return { parameter: word(tokens, open + 1), start: body, end: matching(tokens, body, '{', '}') };
}

function arrowScope(tokens, index) {
  let parameter = index - 1;
  if (word(tokens, parameter) === ')') parameter = matching(tokens, parameter, ')', '(', -1) + 1;
  const start = index + 1;
  const end = word(tokens, start) === '{' ? matching(tokens, start, '{', '}') : expressionEnd(tokens, start);
  return { parameter: word(tokens, parameter), start, end };
}

function functionScopes(tokens) {
  const scopes = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (word(tokens, index) === 'function') scopes.push(functionScope(tokens, index));
    if (word(tokens, index) === '=>') scopes.push(arrowScope(tokens, index));
  }
  return scopes;
}

function forwards(scopes, index, argument) {
  const enclosing = scopes.filter(({ start, end }) => start <= index && index < end).at(-1);
  return enclosing?.parameter === argument;
}

function firstArgument(tokens, start) {
  const parts = []; let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const value = tokens[index].text;
    if (depth === 0 && [',', ')', ']'].includes(value)) break;
    if (['(', '[', '{'].includes(value)) depth += 1;
    if ([')', ']', '}'].includes(value)) depth -= 1;
    parts.push(value);
  }
  return parts.join('');
}

function siteAt(unit, index, callee, argument, forwarder) {
  const line = unit.source.slice(0, unit.tokens[index].offset).split('\n').length;
  return { module: unit.url.pathname.split('/').at(-1), line, callee, argument, forwarder };
}

function spawnSites(sources) {
  const sites = [];
  for (const unit of sources) {
    const { tokens } = unit, scopes = functionScopes(tokens);
    for (let index = 0; index < tokens.length; index += 1) {
      if (!spawnToken(tokens, index)) continue;
      const argument = firstArgument(tokens, index + 2);
      const member = word(tokens, index - 1) === '.' ? 'e.' : '';
      sites.push(siteAt(unit, index, member + word(tokens, index), argument, forwards(scopes, index, argument)));
    }
  }
  return sites;
}

function literalArgument(argument) {
  const match = String(argument).match(/^(['"])([^'"\\]*)\1$/u);
  return match ? match[2] : null;
}

function arrayElements(tokens, start) {
  assert.equal(word(tokens, start), '[', 'literal command array required');
  const end = matching(tokens, start, '[', ']'), elements = [];
  for (let index = start + 1; index < end;) {
    const argument = firstArgument(tokens, index);
    assert.ok(argument.length > 0, 'nonempty array argument required');
    elements.push(argument);
    index += sourceTokens(argument).length + 1;
  }
  return elements;
}

function execSite(unit, index, scopes) {
  const args = arrayElements(unit.tokens, index - 1);
  const separator = literalArgument(args[2]) === '--cwd' ? 4 : 2;
  assert.equal(literalArgument(args[separator]), '--', 'incus exec boundary required');
  const argument = args[separator + 1];
  assert.ok(argument, 'incus exec command required');
  const forwarder = argument.startsWith('...') && forwards(scopes, index, argument.slice(3));
  return siteAt(unit, index, 'exec', argument, forwarder);
}

function hostSites(sources) {
  const sites = [];
  for (const unit of sources) {
    const { tokens } = unit, scopes = functionScopes(tokens);
    for (let index = 0; index < tokens.length; index += 1) {
      if (literalArgument(word(tokens, index)) === 'exec') sites.push(execSite(unit, index, scopes));
      if (word(tokens, index) !== 'guest' || word(tokens, index + 1) !== '(') continue;
      const [argument] = arrayElements(tokens, index + 2);
      sites.push(siteAt(unit, index, 'guest', argument, false));
    }
  }
  return sites;
}

async function candidateSources() {
  const directory = await deadline(() => opendir(new URL('.', import.meta.url)), 1000, 'command inventory directory');
  const sources = [];
  try {
    for (let step = 0; step <= 128; step += 1) {
      const entry = await deadline(() => directory.read(), 1000, 'command inventory entry');
      if (!entry) return sources;
      assert.ok(step < 128, '128-entry candidate directory cap');
      if (!entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs')) continue;
      const url = new URL(entry.name, import.meta.url), source = (await readBounded(url, 4194304)).toString('utf8');
      sources.push({ url, source, tokens: sourceTokens(source) });
    }
  } finally { await deadline(() => directory.close(), 1000, 'command inventory close'); }
  assert.fail('candidate directory incomplete');
}

function assertRoutes(sources) {
  for (const { url, tokens } of sources) {
    const module = url.pathname.split('/').at(-1);
    if (module !== 'process.mjs') assert.ok(!tokens.some(({ text }) => literalArgument(text) === 'node:child_process'), `${module}: child_process route`);
    if (!HOST_MODULES.includes(module)) assert.ok(!tokens.some(({ text }) => literalArgument(text) === 'exec'), `${module}: unscanned exec route`);
  }
}

function assertForwarders(sites, expected = FORWARDERS) {
  const identities = sites.filter((site) => site.forwarder).map(({ module, callee, argument }) => ({ module, callee, argument }));
  const key = (site) => JSON.stringify(site);
  assert.deepEqual(identities.map(key).sort(), expected.map(key).sort(), 'exact forwarder sites required');
}

function bareNames(sites) {
  const names = new Set();
  for (const site of sites) {
    const literal = literalArgument(site.argument);
    if (literal === null) continue;
    assert.match(literal, /^[a-z0-9][a-z0-9-]*$/u, `bare PATH command required: ${site.module}:${site.line}`);
    names.add(literal);
  }
  return [...names].sort();
}

function assertStaged(site, config) {
  if (site.forwarder) return;
  if (site.module === 'guest.mjs' && site.callee === 'e.start' && site.argument === 'unit.binary') return;
  if (HOST_MODULES.includes(site.module) && site.argument === 'VM_NODE') return;
  const match = site.argument.match(/^`\$\{VM_ROOT\}\/bin\/([a-z0-9-]+)`$/u);
  assert.ok(match, `unresolved guest spawn: ${site.module}:${site.line} ${site.argument}`);
  assert.ok(Object.hasOwn(config.pins, match[1]), `unstaged binary: ${match[1]}`);
  assert.ok(`${VM_ROOT}/bin/${match[1]}`.startsWith(`${VM_ROOT}/`));
}

const guest = spawnSites(await guestSources()), candidates = await candidateSources();
const host = hostSites(candidates.filter(({ url }) => HOST_MODULES.includes(url.pathname.split('/').at(-1))));

test('R49 guest bare spawns equal the frozen command inventory across relative imports', (t) => {
  const guestBare = bareNames(guest), hostBare = bareNames(host);
  t.diagnostic(`guest bare: ${guestBare.join(', ')}`); t.diagnostic(`host bare: ${hostBare.join(', ')}`);
  assert.deepEqual([...new Set([...guestBare, ...hostBare])].sort(), [...GUEST_COMMANDS].sort());
});

test('R49 guest non-literal spawns must resolve to staged absolute VM_ROOT paths', async (t) => {
  const config = await loadConfig(), dynamic = [...guest, ...host].filter((site) => literalArgument(site.argument) === null);
  assertForwarders([...guest, ...host]);
  for (const site of dynamic) {
    t.diagnostic(`${site.module}:${site.line} ${site.callee}(${site.argument}, ...) forwarder=${site.forwarder}`);
    assertStaged(site, config);
  }
});

test('R51 spawn routes stay inside process and the three host exec modules', () => {
  assertRoutes(candidates);
});

test('R51 forwarder allowlist rejects absent sites and unreviewed arrow or function forwarders', () => {
  assert.ok(Object.isFrozen(FORWARDERS)); assert.ok(FORWARDERS.every(Object.isFrozen));
  assert.throws(() => assertForwarders([...guest, ...host], [...FORWARDERS,
    { module: 'guest.mjs', callee: 'runBounded', argument: 'absent' }]), /exact forwarder sites/u);
  for (const source of ['const relay = (path, argv) => runBounded(path, argv);',
    'function relay(path, argv) { return startBounded(path, argv); }']) {
    const sites = spawnSites([{ url: new URL('./guest.mjs', import.meta.url), source, tokens: sourceTokens(source) }]);
    assert.equal(sites.length, 1); assert.equal(sites[0].forwarder, true);
    assert.throws(() => assertForwarders(sites), /exact forwarder sites/u);
  }
});

test('R51 scan recognizes every reviewed spawn callee and excludes definitions and keys', () => {
  const source = `function run(file) {} const e = { run: command, start: startBounded }; other.run('ignored');
    run('one'); start('two'); command('three'); runBounded('four'); startBounded('five'); e.run('six'); e.start('seven');`;
  const sites = spawnSites([{ url: new URL('./guest.mjs', import.meta.url), source, tokens: sourceTokens(source) }]);
  assert.deepEqual(sites.map(({ callee }) => callee), ['run', 'start', 'command', 'runBounded', 'startBounded', 'e.run', 'e.start']);
  assert.deepEqual(bareNames(sites), ['five', 'four', 'one', 'seven', 'six', 'three', 'two']);
  assert.throws(() => bareNames([{ argument: "'/usr/bin/lsblk'", module: 'fixture', line: 1 }]), /bare PATH command/u);
});

test('R51 launch plan binaries equal the frozen build names for every configured arm and role', async () => {
  const config = await loadConfig(), roles = new Set();
  assert.ok(Object.isFrozen(ARM_BINARY_NAMES)); assert.equal(ARM_BINARY_NAMES.length, 3);
  for (const arm of [...config.arms, ...config.development_arms].filter((name) => name !== 'A0')) {
    for (const replicas of new Set(config.grid.scenarios.map((scenario) => scenario.replicas))) {
      const trace = { arm, phase: 'development', seed: 101, trace_id: 250, scenario: 1,
        cell: { id: 'fixture', replicas, n: 100, heterogeneity: 'homogeneous' } };
      for (const unit of armLaunchPlan(config, trace, '2100-01-01T00:00:00.000Z', '/fixture')) {
        assert.equal(unit.binary, `${VM_ROOT}/bin/c001-${unit.role}`);
        assert.ok(ARM_BINARY_NAMES.some((name) => unit.binary === `${VM_ROOT}/bin/${name}`)); roles.add(unit.role);
      }
    }
  }
  assert.deepEqual([...roles].sort(), ['agent', 'aggregator', 'replica']);
});
