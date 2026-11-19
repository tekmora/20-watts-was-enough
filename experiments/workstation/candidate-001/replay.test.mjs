import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { nodeObject, podObject, createNodes, replayTrace, lagSummary, kubeTransport } from './replay.mjs';
const pod = { name: 'c001-x-0', cpu_m: 250, memory_Mi: 512, arrival_s: 0, lifetime_s: .02 };
const node = { name: 'n', cpu_m: 32000, memory_Mi: 262144, pods_count: 110 };
function fixture({ lag = 0, code = 201, ready = true, empty = true } = {}) {
  let time = 0, observe, finish;
  const calls = [];
  const clock = { now: () => time, wait: async (ms) => { time += ms + lag; }, wall: () => '2026-11-19T12:00:00.000Z' };
  const api = { request: async (method, path, body, timeout) => {
    calls.push({ method, path, body, timeout });
    if (method === 'GET' && path.includes('/nodes')) return { code: 200, body: {
      items: ready ? [{ metadata: { name: 'n' }, status: { conditions: [{ type: 'Ready', status: 'True' }], allocatable: { cpu: '32', memory: '256Gi', pods: '110' } } }] : [] } };
    if (method === 'GET') return { code: 200, body: { metadata: { resourceVersion: '1' }, items: empty ? [] : [{}] } };
    if (method === 'POST' && path.includes('/pods')) observe?.({ type: 'MODIFIED', object: { metadata: { name: body.metadata.name, uid: 'u' }, spec: { nodeName: 'n' } } });
    return { code: method === 'DELETE' ? 200 : code, body: {} };
  }, watch: (_path, callback) => { observe = callback; return { done: new Promise((resolve) => { finish = resolve; }), stop: () => finish() }; } };
  return { clock, api, calls };
}
test('replay: native node/pod objects, KWOK identity and resource units', () => {
  assert.equal(nodeObject(node).metadata.annotations['kwok.x-k8s.io/node'], 'fake');
  assert.equal(nodeObject(node).status.allocatable.cpu, '32000m');
  assert.equal(podObject(pod).spec.containers[0].image, 'fake');
  assert.equal(podObject(pod).spec.terminationGracePeriodSeconds, 0);
  assert.throws(() => nodeObject({ ...node, cpu_m: 0 }), /node/);
  assert.throws(() => podObject({ ...pod, memory_Mi: 0 }), /pod/);
});
test('replay: nodes bounded, Ready wait, negative response and deadline', async () => {
  const f = fixture(); await createNodes([node], f.api, { clock: f.clock });
  assert.equal(f.calls[0].method, 'POST'); assert.ok(f.calls.every((c) => c.timeout > 0));
  const bad = fixture({ code: 409 });
  await assert.rejects(createNodes([node], bad.api, { clock: bad.clock }), /not accepted/);
  const unready = fixture({ ready: false });
  await assert.rejects(createNodes([node], unready.api, { clock: unready.clock, deadlineMs: 1 }), /Ready deadline/);
  await assert.rejects(createNodes([], f.api), /bounds/);
});
test('replay: monotonic arrival, observed bind deletion, partition and lag boundaries', async () => {
  const f = fixture(), partitions = [];
  const result = await replayTrace({ pods: [pod], partition: { start_s: .01, end_s: .03 } }, f.api,
    { clock: f.clock, window_s: .04, drain_s: 0, partition: async (active) => partitions.push(active) });
  assert.equal(result.send_lags[0].send_lag_ms, 0); assert.equal(result.replay_lag, false);
  assert.equal(result.placements[pod.name].nodeName, 'n'); assert.deepEqual(partitions, [true, false]);
  assert.equal(f.calls.filter((c) => c.method === 'DELETE').length, 1);
  assert.deepEqual(lagSummary([]), { send_lag_p99_ms: null, replay_lag: false });
  assert.equal(lagSummary([{ send_lag_ms: 100 }]).replay_lag, false);
  assert.equal(lagSummary([{ send_lag_ms: 100.01 }]).replay_lag, true);
  assert.throws(() => lagSummary([{ send_lag_ms: -1 }]), /lag/);
});
test('replay: API rejection, initial state, bad trace and final window edge', async () => {
  const f = fixture({ code: 409 });
  await assert.rejects(replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .04, drain_s: 0 }), /rejected/);
  const dirty = fixture({ empty: false });
  await assert.rejects(replayTrace({ pods: [pod] }, dirty.api, { clock: dirty.clock }), /begin empty/);
  await assert.rejects(replayTrace({ pods: [{ ...pod, arrival_s: 40 }] }, f.api), /bounds/);
  await assert.rejects(replayTrace({ pods: [{ ...pod, lifetime_s: 31 }] }, f.api), /bounds/);
  const edge = fixture();
  const result = await replayTrace({ pods: [{ ...pod, arrival_s: .039 }] }, edge.api,
    { clock: edge.clock, window_s: .04, drain_s: .01 });
  assert.equal(result.send_lags.length, 1);
});
test('replay: kubeconfig rejects non-VM endpoint and missing embedded material without network', () => {
  assert.throws(() => kubeTransport({}), /embedded mTLS/);
  const document = { 'current-context': 'c', contexts: [{ name: 'c', context: { cluster: 'c', user: 'u' } }],
    clusters: [{ name: 'c', cluster: { server: 'https://example.com', 'certificate-authority-data': 'YQ==' } }],
    users: [{ name: 'u', user: { 'client-certificate-data': 'YQ==', 'client-key-data': 'YQ==' } }] };
  assert.throws(() => kubeTransport(document), /loopback/);
  document.clusters[0].cluster.server = 'https://127.0.0.1:6443';
  const api = kubeTransport(document, { request: () => { throw Error('no network'); } });
  assert.equal(typeof api.watch, 'function'); api.close();
});

test('replay: measured lag flag, 64-request bound and lost watch fail closed', async () => {
  const late = fixture({ lag: 150 });
  const lagged = await replayTrace({ pods: [{ ...pod, arrival_s: .001 }] }, late.api,
    { clock: late.clock, window_s: .8, drain_s: 0 });
  assert.equal(lagged.replay_lag, true); assert.ok(lagged.send_lag_p99_ms > 100);
  const f = fixture(), base = f.api.request; let active = 0, peak = 0;
  f.api.request = async (...args) => {
    active += 1; peak = Math.max(peak, active);
    try { return await base(...args); } finally { active -= 1; }
  };
  const many = Array.from({ length: 100 }, (_, i) => ({ ...pod, name: `c001-many-${i}` }));
  assert.equal((await replayTrace({ pods: many }, f.api, { clock: f.clock, window_s: .04, drain_s: .04 })).send_lags.length, 100);
  assert.ok(peak <= 64); assert.ok(peak > 1);
  const broken = fixture(); broken.api.watch = () => ({ done: Promise.reject(new Error('planted watch failure')), stop() {} });
  await assert.rejects(replayTrace({ pods: [pod] }, broken.api, { clock: broken.clock, window_s: .04, drain_s: 0 }), /watch failure/);
});
test('replay: Ready node allocatable mismatch refuses', async () => {
  const f = fixture();
  await assert.rejects(createNodes([{ ...node, cpu_m: 8000 }], f.api, { clock: f.clock }), /nodes_allocatable/);
});

function transportDocument() {
  return { 'current-context': 'c', contexts: [{ name: 'c', context: { cluster: 'c', user: 'u' } }],
    clusters: [{ name: 'c', cluster: { server: 'https://127.0.0.1:6443', 'certificate-authority-data': 'YQ==' } }],
    users: [{ name: 'u', user: { 'client-certificate-data': 'YQ==', 'client-key-data': 'YQ==' } }] };
}

test('replay: HTTPS request/stream adapter, deadlines and VM-origin boundary without sockets', async () => {
  const calls = [];
  const request = (url, options, receive) => {
    const response = new PassThrough(), req = new EventEmitter(); response.statusCode = 200;
    calls.push({ url, options });
    req.end = () => queueMicrotask(() => {
      receive(response);
      if (url.searchParams.get('watch') === 'true') response.write('{"type":"MODIFIED","object":{}}\n');
      else response.end('{"ok":true}');
    });
    req.destroy = () => { response.destroy(); queueMicrotask(() => req.emit('error', new Error('stopped'))); };
    return req;
  };
  const api = kubeTransport(transportDocument(), { request });
  try {
    const result = await api.request('GET', '/api/v1/nodes', undefined, 100);
    assert.equal(result.code, 200); assert.deepEqual(result.body, { ok: true });
    assert.equal(calls[0].options.agent.maxSockets, 64); assert.ok(calls[0].options.signal);
    const observed = [], watch = api.watch('/api/v1/namespaces/default/pods?watch=true', (event) => observed.push(event), 100);
    await Promise.resolve(); await Promise.resolve();
    watch.stop(); await watch.done;
    assert.equal(observed[0].type, 'MODIFIED');
    await assert.rejects(api.request('GET', '/api', undefined, 0), /request_bounds/);
    await assert.rejects(api.request('GET', '//example.com/api', undefined, 100), /request_origin/);
  } finally { api.close(); }
});
