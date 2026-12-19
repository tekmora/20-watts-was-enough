import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { nodeObject, podObject, createNodes, replayTrace as runReplay, lagSummary, kubeTransport as transport } from './replay.mjs';
import { loadConfig } from './config.mjs';
const replayBounds = (await loadConfig()).bounds;
const replayTrace = (trace, api, options) => runReplay(trace, api, { bounds: replayBounds, ...options });
const kubeTransport = (document, options) => transport(document, { bounds: replayBounds, ...options });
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
    assert.equal(calls[0].options.agent.maxSockets, 512); assert.ok(calls[0].options.signal);
    const observed = [], watch = api.watch('/api/v1/namespaces/default/pods?watch=true', (event) => observed.push(event), 100);
    await Promise.resolve(); await Promise.resolve();
    watch.stop(); await watch.done;
    assert.equal(observed[0].type, 'MODIFIED');
    await assert.rejects(api.request('GET', '/api', undefined, 0), /request_bounds/);
    await assert.rejects(api.request('GET', '//example.com/api', undefined, 100), /request_origin/);
  } finally { api.close(); }
});


test('replay: DELETE JSON framing preserves the next GET on one loopback keep-alive socket', { timeout: 10000 }, async () => {
  const sockets = new Set(), parsed = [], errors = []; let connections = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket); connections += 1;
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('close', () => sockets.delete(socket)); socket.on('error', (error) => errors.push(error));
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > 65536) { socket.destroy(); return; }
      for (let message = 0; message < 16; message += 1) {
        const end = pending.indexOf('\r\n\r\n'); if (end < 0) return;
        const head = pending.subarray(0, end).toString('utf8');
        if (!/^(DELETE|GET) \S+ HTTP\/1\.1\r\n/u.test(head)) {
          socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad'); return;
        }
        const length = Number(head.match(/\r\ncontent-length: (\d+)/iu)?.[1] ?? 0);
        if (pending.length < end + 4 + length) return;
        parsed.push({ head, body: pending.subarray(end + 4, end + 4 + length).toString('utf8') });
        pending = pending.subarray(end + 4 + length);
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\n{}');
      }
      socket.destroy(new Error('fixture message cap'));
    });
  });
  server.maxConnections = 1;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 }); let api;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const document = transportDocument(), port = server.address().port;
    document.clusters[0].cluster.server = `https://127.0.0.1:${port}`;
    api = kubeTransport(document, { request: (url, options, callback) => http.request({
      hostname: '127.0.0.1', port, method: options.method, path: url.pathname + url.search,
      headers: options.headers, signal: options.signal, agent }, callback) });
    const body = { kind: 'DeleteOptions', note: 'é🦠', gracePeriodSeconds: 0 }, payload = JSON.stringify(body);
    assert.equal((await api.request('DELETE', '/api/v1/namespaces/default/pods', body, 2000)).code, 200);
    assert.match(parsed[0].head, new RegExp(`\\r\\ncontent-length: ${Buffer.byteLength(payload)}(?:\\r\\n|$)`, 'iu'));
    assert.equal(parsed[0].body, payload);
    assert.equal((await api.request('GET', '/api/v1/namespaces/default/pods?limit=1', undefined, 2000)).code, 200);
    assert.match(parsed[1].head, /^GET \/api\/v1\/namespaces\/default\/pods\?limit=1 HTTP\/1\.1/u);
    assert.equal(parsed[1].body, ''); assert.equal(parsed.length, 2); assert.equal(connections, 1);
    assert.deepEqual(errors, []);
  } finally {
    api?.close(); agent.destroy();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('replay: every JSON body gets byte length, absent bodies omit it, serialisation occurs once', async () => {
  const calls = [];
  const api = kubeTransport(transportDocument(), { request: (_url, options, receive) => {
    const req = new EventEmitter(); req.end = (payload) => queueMicrotask(() => {
      calls.push({ options, payload });
      const response = new PassThrough(); response.statusCode = 200; receive(response); response.end('{}');
    }); return req;
  } });
  try {
    let serialisations = 0;
    const body = { toJSON() { serialisations += 1; return 'é'; } };
    for (const method of ['POST', 'PATCH', 'DELETE', 'GET']) {
      await api.request(method, '/api', body, 1000);
      assert.equal(calls.at(-1).options.headers['content-length'], Buffer.byteLength(calls.at(-1).payload));
    }
    assert.equal(serialisations, 4);
    await api.request('DELETE', '/api', null, 1000);
    assert.equal(calls.at(-1).options.headers['content-length'], 4);
    await api.request('GET', '/api', undefined, 1000);
    assert.equal(Object.hasOwn(calls.at(-1).options.headers, 'content-length'), false);
  } finally { api.close(); }
});

function watchFixture(streams) {
  const calls = [], requests = []; let index = 0, time = 0;
  const request = (url, options, receive) => {
    const response = new PassThrough(), req = new EventEmitter(); requests.push(req);
    const watching = url.searchParams.get('watch') === 'true';
    const script = watching ? streams[index++] : null;
    if (watching) { assert.ok(script, 'unexpected watch reopen'); calls.push({ url, options }); }
    response.statusCode = script?.status ?? (options.method === 'POST' ? 201 : 200);
    req.end = () => queueMicrotask(() => {
      receive(response);
      if (!watching) response.end(JSON.stringify({ metadata: { resourceVersion: '1' }, items: [] }));
      else {
        for (const chunk of script.chunks ?? [(script.events ?? []).map((event) => JSON.stringify(event) + '\n').join('')]) response.write(chunk);
        if (script.close || script.status >= 400) response.end();
      }
    });
    req.destroy = () => response.destroy(); return req;
  };
  const api = kubeTransport(transportDocument(), { request });
  const clock = { now: () => time, wall: () => '2026-11-19T12:00:00.000Z',
    wait: async (ms) => { await turn(); time += ms; } };
  return { api, calls, clock, close() { api.close(); for (const req of requests) req.destroy(); } };
}
function watchEvent(version, name = 'irrelevant', type = 'MODIFIED') {
  return { type, object: { metadata: { resourceVersion: version, name }, spec: { nodeName: 'n' } } };
}

test('replay: clean watch close resumes from the last event and completes placements', { timeout: 5000 }, async () => {
  const f = watchFixture([{ events: [watchEvent('2'), watchEvent('3')], close: true }, { events: [watchEvent('4', pod.name)] }]);
  try {
    const result = await replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .1, drain_s: 0 });
    assert.equal(f.calls.length, 2); assert.equal(f.calls[1].url.searchParams.get('resourceVersion'), '3');
    assert.ok(f.calls.every((c) => c.url.searchParams.get('allowWatchBookmarks') === 'true'));
    assert.ok(f.calls.every((c) => c.options.signal));
    assert.equal(result.watch_resumes, 1); assert.equal(result.placements[pod.name].nodeName, 'n');
  } finally { f.close(); }
});

test('replay: BOOKMARK advances resume version without observing a binding', { timeout: 5000 }, async () => {
  const f = watchFixture([{ events: [watchEvent('7', pod.name, 'BOOKMARK')], close: true }, { events: [] }]);
  try {
    const result = await replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .1, drain_s: 0 });
    assert.equal(f.calls[1].url.searchParams.get('resourceVersion'), '7');
    assert.deepEqual(result.placements, {}); assert.equal(result.watch_resumes, 1);
  } finally { f.close(); }
});

test('replay: watch refuses HTTP 410/non-200, ERROR events and malformed partial lines', { timeout: 5000 }, async () => {
  for (const [script, code] of [[{ status: 410 }, 'watch_status'], [{ status: 503 }, 'watch_status'],
    [{ events: [{ type: 'ERROR', object: { code: 410 } }] }, 'watch_error'], [{ chunks: ['{"type":'], close: true }, 'watch_closed']]) {
    const f = watchFixture([{ events: [watchEvent('2')], close: true }, script]);
    try {
      await assert.rejects(replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .1, drain_s: 0 }),
        (error) => error.code === code);
      assert.equal(f.calls.length, 2);
    } finally { f.close(); }
  }
});

test('replay: 32 clean closes resume; the 33rd close faults at the per-cell cap', { timeout: 5000 }, async () => {
  for (const closes of [0, 32, 33]) {
    const streams = Array.from({ length: closes }, (_, i) => ({ events: [watchEvent(String(i + 2))], close: true }));
    streams.push({ events: [watchEvent('100', pod.name)] });
    const f = watchFixture(streams);
    try {
      const run = replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .1, drain_s: 0 });
      if (closes === 33) await assert.rejects(run, (error) => error.code === 'watch_closed');
      else { const result = await run; assert.equal(result.watch_resumes, closes); assert.ok(result.placements[pod.name]); }
      assert.equal(f.calls.length, Math.min(closes + 1, 33));
    } finally { f.close(); }
  }
});

test('replay: watch line and event caps survive a stream reopen', { timeout: 10000 }, async () => {
  const chunk = '{"type":"BOOKMARK","object":{}}\n'.repeat(500001);
  for (const streams of [[{ chunks: [chunk], close: true }, { chunks: [chunk] }], [{ chunks: ['x'.repeat(1048577)] }]]) {
    const f = watchFixture(streams);
    try {
      const watch = f.api.watch('/api/v1/pods?watch=true&resourceVersion=1', () => assert.fail('bookmark'), 5000);
      await assert.rejects(watch.done, (error) => error.code === 'watch_cap');
      watch.stop(); assert.ok(f.calls.length <= 2);
    } finally { f.close(); }
  }
});


test('replay: clean close at the cell deadline cannot reopen; stop prevents reopens', { timeout: 5000 }, async () => {
  for (const stop of [false, true]) {
    const f = watchFixture([{ events: [watchEvent('2')], close: true }]);
    try {
      let time = 0, watch;
      watch = f.api.watch('/api/v1/pods?watch=true&resourceVersion=1', () => {
        if (stop) watch.stop(); else time = 10;
      }, 1000, { deadlineMs: 10, now: () => time });
      if (stop) await watch.done;
      else await assert.rejects(watch.done, (error) => error.code === 'watch_closed' && /deadline/u.test(error.message));
      assert.equal(f.calls.length, 1); assert.equal(watch.resumes, 0);
    } finally { f.close(); }
  }
});

test('replay: watch preserves origin and deadline validation without making a request', async () => {
  const api = kubeTransport(transportDocument(), { request: () => assert.fail('must refuse before request') });
  try {
    for (const [path, timeout, code] of [['//example.com/api', 1000, 'request_origin'], ['/api', 0, 'request_bounds']]) {
      const watch = api.watch(path, () => {}, timeout);
      await assert.rejects(watch.done, (error) => error.code === code);
      assert.equal(watch.resumes, 0); watch.stop();
    }
  } finally { api.close(); }
});


test('replay: watch byte cap is per cell, including the exact 64 MiB boundary', { timeout: 15000 }, async () => {
  const base = { type: 'BOOKMARK', object: {}, padding: '' };
  const padding = 'x'.repeat(1048576 - Buffer.byteLength(JSON.stringify(base)) - 1);
  const line = JSON.stringify({ ...base, padding }) + '\n';
  assert.equal(Buffer.byteLength(line), 1048576);
  const f = watchFixture([{ chunks: [line.repeat(32)], close: true }, { chunks: [line.repeat(32), ' '] }]);
  try {
    const watch = f.api.watch('/api/v1/pods?watch=true&resourceVersion=1', () => assert.fail('bookmark'), 10000);
    await assert.rejects(watch.done, (error) => error.code === 'watch_cap' && /byte cap/u.test(error.message));
    assert.equal(f.calls.length, 2); assert.equal(watch.resumes, 1); watch.stop();
  } finally { f.close(); }
});

test('replay: configured slow-request cap reaches 512 and request 513 waits', { timeout: 5000 }, async () => {
  for (const cap of [1, 3, 512]) {
    const f = fixture(), base = f.api.request, releases = [];
    let active = 0, peak = 0, sent = 0, observed = false, released = false;
    f.api.request = async (...args) => {
      if (args[0] === 'GET') return base(...args);
      sent += 1; active += 1; peak = Math.max(peak, active);
      if (!released) await new Promise((resolve) => releases.push(resolve));
      active -= 1; return { code: 201, body: {} };
    };
    const watchBase = f.api.watch;
    f.api.watch = (...args) => { const watch = watchBase(...args); return { done: watch.done,
      stop() { for (const release of releases) release(); watch.stop(); } }; };
    const wait = f.clock.wait;
    f.clock.wait = async (ms) => {
      if (active === cap && !observed) {
        observed = true; assert.equal(sent, cap, 'extra request waits at cap');
        await Promise.resolve(); assert.equal(sent, cap);
        released = true; for (const release of releases) release();
      }
      await wait(ms);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    };
    const pods = Array.from({ length: cap + 1 }, (_, i) => ({ ...pod, name: `slow-${i}` }));
    const result = await replayTrace({ pods }, f.api, { clock: f.clock, window_s: .2, drain_s: 0,
      bounds: { replay_inflight: cap, watch_bytes_per_pod: 65536, watch_events_per_pod: 16 } });
    assert.equal(peak, cap); assert.equal(observed, true); assert.equal(sent, cap + 1);
    assert.equal(result.created_names.length, cap + 1);
  }
});

test('replay: rejected Status details are bounded; non-object bodies carry nulls', async () => {
  for (const body of [{ reason: 'InternalError', message: 'm'.repeat(600) }, null, [], 'bad', 3]) {
    const f = fixture(), base = f.api.request;
    f.api.request = async (...args) => args[0] === 'POST' ? { code: 500, body } : base(...args);
    await assert.rejects(replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .04, drain_s: 0 }), (error) => {
      assert.equal(error.code, 'replay_api'); assert.equal(error.http_code, 500);
      assert.equal(error.status_reason, body?.reason ?? null);
      assert.equal(error.status_message, body?.message?.slice(0, 512) ?? null);
      assert.match(error.message, /POST pod c001-x-0 rejected with 500/); assert.ok(error.detail.length <= 1024); return true;
    });
  }
  const { apiFailure } = await import('./replay.mjs');
  assert.equal(apiFailure('DELETE', 'delete', pod.name, { code: 500, body: { reason: 'r'.repeat(65) } }).status_reason.length, 64);
});

test('replay: https failures identify operation, deadline, elapsed time and cause', async () => {
  const api = kubeTransport(transportDocument(), { bounds: replayBounds, request: (_url, options) => {
    assert.equal(options.agent.maxSockets, 512); assert.equal(options.agent.maxFreeSockets, 8);
    const request = new EventEmitter(); request.end = () => queueMicrotask(() => {
      const cause = new Error('timeout'); cause.code = 'ABORT_ERR'; request.emit('error', cause);
    }); return request;
  } });
  try {
    await assert.rejects(api.request('DELETE', '/api/v1/pods/p', {}, 10000), (error) => {
      assert.equal(error.code, 'https'); assert.match(error.detail, /DELETE delete .*\/p timeout_ms=10000 elapsed_ms=\d+\.\d+ cause.code=ABORT_ERR/);
      assert.ok(error.detail.length <= 1024); return true;
    });
  } finally { api.close(); }
});

function bookmarkLine(bytes) {
  const base = { type: 'BOOKMARK', object: {}, padding: '' };
  return JSON.stringify({ ...base, padding: 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(base)) - 1) }) + '\n';
}

test('replay: watch caps scale with trace; configured byte cap passes exactly and fails at cap+1', { timeout: 15000 }, async () => {
  const { watchCaps } = await import('./replay.mjs');
  const bounds = { replay_inflight: 512, watch_bytes_per_pod: 65536, watch_events_per_pod: 16 };
  assert.deepEqual(watchCaps(0, bounds), { byteCap: 67108864, eventCap: 1000000 });
  assert.deepEqual(watchCaps(100000, bounds), { byteCap: 6553600000, eventCap: 1600000 });
  const caps = watchCaps(1025, bounds); assert.equal(caps.byteCap, 1025 * 65536);
  const line = bookmarkLine(1048576), chunks = [line.repeat(64), bookmarkLine(65536)];
  for (const extra of [false, true]) {
    const f = watchFixture([{ chunks: extra ? [...chunks, ' '] : chunks }]);
    try {
      const watch = f.api.watch('/api/v1/pods?watch=true', () => assert.fail('bookmark'), 10000, caps);
      if (extra) await assert.rejects(watch.done, (error) => error.code === 'watch_cap' && /byte/u.test(error.message));
      else { await turn(); watch.stop(); await watch.done; }
      watch.stop(); assert.equal(f.calls.length, 1);
    } finally { f.close(); }
  }
  const f = fixture(); let seen;
  f.api.watch = (_path, _receive, _timeout, options) => { seen = options; return { done: Promise.resolve(), stop() {} }; };
  await replayTrace({ pods: [pod] }, f.api, { clock: f.clock, window_s: .04, drain_s: 0, bounds });
  assert.equal(seen.byteCap, 67108864); assert.equal(seen.eventCap, 1000000);
});
