import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { percentile } from '../lib/percentile.mjs';
import { HarnessError } from './io.mjs';
import { validateReplayBounds } from './config.mjs';

const DISPATCH_BATCH = 64;

export function kubeTransport(document, { request = https.request, bounds } = {}) {
  const context = document.contexts?.find((c) => c.name === document['current-context'])?.context;
  const cluster = document.clusters?.find((c) => c.name === context?.cluster)?.cluster;
  const user = document.users?.find((u) => u.name === context?.user)?.user;
  if (!cluster?.['certificate-authority-data'] || !user?.['client-certificate-data'] || !user?.['client-key-data']
    || user.exec || user['auth-provider'] || cluster['insecure-skip-tls-verify']) throw new HarnessError('kubeconfig', 'embedded mTLS required');
  const server = new URL(cluster.server);
  if (server.protocol !== 'https:' || !['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname)) {
    throw new HarnessError('kubeconfig', 'VM loopback HTTPS required');
  }
  validateReplayBounds(bounds);
  const agent = new https.Agent({ keepAlive: true, maxSockets: bounds.replay_inflight, maxFreeSockets: 8 });
  const tls = { agent, ca: Buffer.from(cluster['certificate-authority-data'], 'base64'),
    cert: Buffer.from(user['client-certificate-data'], 'base64'), key: Buffer.from(user['client-key-data'], 'base64') };
  return Object.freeze({
    request: (method, path, body, timeoutMs = 10000) => jsonRequest(request, server, tls, { method, path, body, timeoutMs }),
    watch: (path, onEvent, timeoutMs, options) => watchRequest(request, server, { ...tls, agent: false }, path, onEvent, timeoutMs, options),
    close: () => agent.destroy(),
  });
}

function requestKind(method, path) {
  return path.includes('watch=true') ? 'binding-watch' : method === 'DELETE' ? 'delete' : 'pod';
}

export function apiFailure(method, kind, podName, response) {
  const body = response.body;
  const object = body !== null && typeof body === 'object' && !Array.isArray(body);
  const reason = object && typeof body.reason === 'string' ? body.reason.slice(0, 64) : null;
  const message = object && typeof body.message === 'string' ? body.message.slice(0, 512) : null;
  const error = new HarnessError('replay_api', `${method} ${kind} ${podName} rejected with ${response.code}: ${reason}`);
  Object.assign(error, { http_code: response.code, status_reason: reason, status_message: message,
    detail: `${method} ${kind} ${podName} code=${response.code} reason=${reason} message=${message}`.slice(0, 1024) });
  return error;
}

export function watchCaps(pods, bounds) {
  validateReplayBounds(bounds);
  if (!Number.isSafeInteger(pods) || pods < 0 || pods > 100000) throw new HarnessError('watch_cap', 'pod count');
  return { byteCap: Math.max(67108864, pods * bounds.watch_bytes_per_pod),
    eventCap: Math.max(1000000, pods * bounds.watch_events_per_pod) };
}

function openRequest(request, server, tls, method, path, timeoutMs, onResponse, reject, payload) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !path.startsWith('/')) throw new HarnessError('request_bounds', 'request deadline or path');
  const target = new URL(path, server);
  if (target.origin !== server.origin) throw new HarnessError('request_origin', 'API path escaped VM loopback');
  const started = performance.now();
  const req = request(target, { ...tls, method,
    headers: { 'content-type': 'application/json', ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }) },
    signal: AbortSignal.timeout(timeoutMs) }, onResponse);
  req.on('error', (cause) => {
    const detail = `${method} ${requestKind(method, path)} ${path} timeout_ms=${timeoutMs} elapsed_ms=${Math.max(0, performance.now() - started).toFixed(3)} cause.code=${cause.code ?? 'null'}`.slice(0, 1024);
    const error = new HarnessError('https', detail, { cause }); error.detail = detail; reject(error);
  });
  return req;
}

function jsonRequest(request, server, tls, { method, path, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = openRequest(request, server, tls, method, path, timeoutMs, (response) => {
      const chunks = []; let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 67108864) response.destroy(new HarnessError('response_cap', 'API response exceeds cap'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ code: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }); }
        catch (cause) {
          if (response.statusCode >= 400) resolve({ code: response.statusCode, body: null });
          else reject(new HarnessError('response_json', 'API response invalid', { cause }));
        }
      });
    }, reject, payload);
    req.end(payload);
  });
}

function watchStream(request, server, tls, path, onEvent, state, timeoutMs) {
  return new Promise((resolve, reject) => {
    let pending = '', settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true; state.finish = null;
      if (error) { reject(error); state.req?.destroy(); } else resolve();
    };
    state.finish = finish;
    state.req = openRequest(request, server, tls, 'GET', path, timeoutMs, (response) => {
      if (response.statusCode !== 200) {
        watchFailure(response, path, finish); return;
      }
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        if (settled || state.stopped) return;
        try {
          state.bytes += Buffer.byteLength(chunk); pending += chunk;
          if (state.bytes > state.byteCap) throw new HarnessError('watch_cap', 'watch byte cap');
          const split = pending.split('\n'); pending = split.pop();
          if (Buffer.byteLength(pending) > 1048576) throw new HarnessError('watch_cap', 'watch line cap');
          for (const line of split) {
            if (++state.lines > state.eventCap || Buffer.byteLength(line) > 1048576) throw new HarnessError('watch_cap', 'watch event cap');
            const event = JSON.parse(line);
            if (event.type === 'ERROR') throw new HarnessError('watch_error', 'watch continuity lost');
            const version = event.object?.metadata?.resourceVersion;
            if (version !== undefined) state.version = version;
            if (event.type !== 'BOOKMARK') onEvent(event);
          }
        } catch (cause) { finish(cause); }
      });
      response.on('error', (error) => finish(state.stopped ? null : error));
      response.on('end', () => finish(pending && !state.stopped ? new HarnessError('watch_closed', 'incomplete watch event') : null));
    }, (error) => finish(state.stopped ? null : error));
    state.req.end();
  });
}

function statusBody(buffer) {
  try { return JSON.parse(buffer.toString('utf8')); }
  catch { return null; } // A non-JSON status body carries no reason or message.
}

function watchFailure(response, path, finish) {
  const chunks = []; let bytes = 0;
  response.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > 1048576) response.destroy(new HarnessError('response_cap', 'watch status body cap'));
    else chunks.push(chunk);
  });
  response.on('error', finish);
  response.on('end', () => {
    const error = apiFailure('GET', 'binding-watch', path, { code: response.statusCode, body: statusBody(Buffer.concat(chunks)) });
    error.code = 'watch_status'; finish(error);
  });
}

function watchRequest(request, server, tls, path, onEvent, timeoutMs, { deadlineMs = timeoutMs, now = () => performance.now(), byteCap = 67108864, eventCap = 1000000 } = {}) {
  const target = new URL(path, server);
  const state = { req: null, finish: null, stopped: false, bytes: 0, lines: 0, byteCap, eventCap,
    version: target.searchParams.get('resourceVersion'), resumes: 0 };
  const end = now() + deadlineMs;
  const done = (async () => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(deadlineMs) || deadlineMs <= 0 || !path.startsWith('/')) {
      throw new HarnessError('request_bounds', 'watch deadline or path');
    }
    if (target.origin !== server.origin) throw new HarnessError('request_origin', 'API path escaped VM loopback');
    if (![byteCap, eventCap].every((value) => Number.isSafeInteger(value) && value > 0)) throw new HarnessError('watch_cap', 'invalid watch caps');
    for (let stream = 0; stream <= 32; stream += 1) {
      if (now() >= end) throw new HarnessError('watch_closed', 'watch cell deadline');
      const resumed = new URL(path, server);
      resumed.searchParams.set('allowWatchBookmarks', 'true');
      if (state.version !== null) resumed.searchParams.set('resourceVersion', state.version);
      if (stream > 0) state.resumes += 1;
      await watchStream(request, server, tls, resumed.pathname + resumed.search, onEvent, state, timeoutMs);
      if (state.stopped) return;
    }
    throw new HarnessError('watch_closed', 'watch reopen cap (32)');
  })();
  return { done, get resumes() { return state.resumes; }, stop() {
    state.stopped = true; state.finish?.(); state.req?.destroy();
  } };
}

export const realClock = Object.freeze({ now: () => performance.now(),
  wait: (ms) => delay(Math.max(0, ms)), wall: () => new Date().toISOString() });

export function nodeObject(node) {
  if (!node?.name || !Number.isSafeInteger(node.cpu_m) || node.cpu_m <= 0 || node.memory_Mi <= 0 || node.pods_count <= 0) {
    throw new HarnessError('node', 'invalid node resources');
  }
  const capacity = { cpu: `${node.cpu_m}m`, memory: `${node.memory_Mi}Mi`, pods: String(node.pods_count) };
  return { apiVersion: 'v1', kind: 'Node', metadata: { name: node.name,
    annotations: { 'kwok.x-k8s.io/node': 'fake' }, labels: { type: 'kwok', 'kubernetes.io/hostname': node.name } },
    status: { capacity, allocatable: capacity } };
}

export function podObject(pod) {
  if (!pod?.name || !Number.isFinite(pod.cpu_m) || pod.cpu_m <= 0 || pod.memory_Mi <= 0) throw new HarnessError('pod', 'invalid pod');
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name: pod.name, namespace: 'default' },
    spec: { terminationGracePeriodSeconds: 0, containers: [{ name: 'fake', image: 'fake', resources: {
      requests: { cpu: `${pod.cpu_m}m`, memory: `${pod.memory_Mi}Mi` } } }] } };
}

function allocatableMatches(expected, observed) {
  const value = observed?.status?.allocatable;
  if (!value) throw new HarnessError('nodes_allocatable', 'Ready node has no allocatable');
  const cpu = String(value.cpu).match(/^(\d+)(m)?$/u);
  const memory = String(value.memory).match(/^(\d+)(Ki|Mi|Gi|Ti)?$/u);
  if (!cpu || !memory) throw new HarnessError('nodes_allocatable', 'unexpected quantity representation');
  const cpu_m = Number(cpu[1]) * (cpu[2] ? 1 : 1000);
  const memory_Mi = Number(memory[1]) * ({ Ki: 1 / 1024, Mi: 1, Gi: 1024, Ti: 1048576 }[memory[2]] ?? 1 / 1048576);
  if (cpu_m !== expected.cpu_m || memory_Mi !== expected.memory_Mi || Number(value.pods) !== expected.pods_count) {
    throw new HarnessError('nodes_allocatable', 'observed allocatable differs from frozen node set');
  }
}

async function nodesReady(nodes, api, timeoutMs) {
  const response = await api.request('GET', '/api/v1/nodes?limit=21000', undefined, timeoutMs);
  if (response.code !== 200 || response.body.metadata?.continue) throw new HarnessError('nodes_list', 'node list incomplete');
  const ready = new Map(response.body.items.filter((n) => n.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))
    .map((n) => [n.metadata.name, n]));
  if (!nodes.every((n) => ready.has(n.name))) return false;
  for (const node of nodes) allocatableMatches(node, ready.get(node.name));
  return true;
}

function validateNodeSetup(nodes, deadlineMs) {
  if (!nodes.length || nodes.length > 20000 || !Number.isFinite(deadlineMs) || deadlineMs <= 0) throw new HarnessError('nodes', 'bounds');
}

export async function createNodes(nodes, api, { clock = realClock, deadlineMs = 1800000 } = {}) {
  validateNodeSetup(nodes, deadlineMs);
  const end = clock.now() + deadlineMs;
  const pool = Array(32).fill(Promise.resolve());
  for (let i = 0; i < nodes.length; i += 1) {
    const slot = i % 32;
    pool[slot] = pool[slot].then(async () => {
      if (clock.now() >= end) throw new HarnessError('nodes_timeout', 'create nodes');
      const response = await api.request('POST', '/api/v1/nodes', nodeObject(nodes[i]), Math.max(1, Math.ceil(Math.min(10000, end - clock.now()))));
      if (response.code !== 201) throw new HarnessError('nodes_create', 'node create not accepted');
    });
  }
  await Promise.all(pool);
  for (let poll = 0; poll < 1800 && clock.now() < end; poll += 1) {
    if (await nodesReady(nodes, api, Math.max(1, Math.ceil(Math.min(10000, end - clock.now()))))) return;
    await clock.wait(Math.min(1000, end - clock.now()));
  }
  throw new HarnessError('nodes_timeout', 'Ready deadline');
}

export function lagSummary(records, thresholdMs = 100) {
  if (!Array.isArray(records) || records.length > 100000 || !Number.isFinite(thresholdMs) || thresholdMs < 0
    || records.some((r) => !Number.isFinite(r.send_lag_ms) || r.send_lag_ms < 0)) throw new HarnessError('lag', 'invalid lag records');
  const p99 = percentile(records.map((r) => r.send_lag_ms), .99);
  return { send_lag_p99_ms: p99, replay_lag: p99 !== null && p99 > thresholdMs };
}

function observeBinding(state, event, clock, start) {
  const pod = event.object;
  const name = pod?.metadata?.name, nodeName = pod?.spec?.nodeName;
  if (!nodeName || !state.byName.has(name) || state.placements[name]) return;
  const spec = state.byName.get(name), observed_ms = clock.now() - start;
  state.placements[name] = { nodeName, observed_bind_ms: observed_ms, uid: pod.metadata.uid ?? null };
  const deletion = { name, due_ms: start + observed_ms + spec.lifetime_s * 1000 };
  let left = 0, right = state.deletions.length;
  for (let step = 0; step < 32 && left < right; step += 1) {
    const mid = Math.floor((left + right) / 2);
    if (state.deletions[mid].due_ms < deletion.due_ms) left = mid + 1;
    else right = mid;
  }
  state.deletions.splice(left, 0, deletion);
}

function dispatchRequest(state, api, clock, method, path, body, record = null) {
  if (state.inflight.size >= state.inflightCap) throw new HarnessError('replay_inflight', 'in-flight cap');
  if (record) state.lags.push({ name: record.name, send_lag_ms: Math.max(0, clock.now() - record.due_ms) });
  const task = api.request(method, path, body, 10000).then((response) => {
    const accepted = method === 'POST' ? response.code === 201 : [200, 202].includes(response.code);
    if (!accepted) throw apiFailure(method, requestKind(method, path), record?.name ?? path.split('/').at(-1), response);
    if (method === 'POST') state.created.add(body.metadata.name);
  }).catch((error) => { state.failure ??= error; });
  state.inflight.add(task);
  void task.finally(() => state.inflight.delete(task));
}

async function partitionStep(state, trace, elapsed, partition) {
  if (!trace.partition) return;
  if (!state.partitionStarted && elapsed >= trace.partition.start_s * 1000) {
    state.partitionStarted = true; await partition(true);
  }
  if (!state.partitionEnded && elapsed >= trace.partition.end_s * 1000) {
    state.partitionEnded = true; await partition(false);
  }
}

function dispatchArrivals(state, trace, api, clock, start, index) {
  for (let sent = 0; sent < DISPATCH_BATCH && index < trace.pods.length && state.inflight.size < state.inflightCap; sent += 1) {
    const pod = trace.pods[index], due_ms = start + pod.arrival_s * 1000;
    if (clock.now() < due_ms) break;
    dispatchRequest(state, api, clock, 'POST', '/api/v1/namespaces/default/pods', podObject(pod), { name: pod.name, due_ms });
    index += 1;
  }
  return index;
}

function dispatchDeletes(state, api, clock) {
  for (let sent = 0; sent < DISPATCH_BATCH && state.deletions.length && state.inflight.size < state.inflightCap; sent += 1) {
    if (state.deletions[0].due_ms > clock.now()) break;
    const deletion = state.deletions.shift();
    dispatchRequest(state, api, clock, 'DELETE', `/api/v1/namespaces/default/pods/${deletion.name}`,
      { apiVersion: 'v1', kind: 'DeleteOptions', gracePeriodSeconds: 0 });
  }
}

async function replayLoop(state, trace, api, clock, start, end, partition) {
  let index = 0;
  for (let step = 0; step < 1000000 && clock.now() < end; step += 1) {
    if (state.failure) throw state.failure;
    await partitionStep(state, trace, clock.now() - start, partition);
    index = dispatchArrivals(state, trace, api, clock, start, index);
    dispatchDeletes(state, api, clock);
    await clock.wait(Math.min(5, end - clock.now()));
  }
  if (clock.now() < end) throw new HarnessError('replay_steps', 'replay step cap');
  if (index < trace.pods.length) throw new HarnessError('replay_unsent', 'arrivals not sent before end');
  await Promise.all(state.inflight);
  if (state.failure) throw state.failure;
}

function validPodTime(pod, previous, window_s) {
  if (!(pod.arrival_s >= 0 && pod.arrival_s < window_s)) return false;
  if (!(pod.lifetime_s > 0 && pod.lifetime_s <= 30)) return false;
  return !previous || pod.arrival_s >= previous.arrival_s;
}

function validateReplayTrace(trace, window_s, drain_s) {
  if (!Array.isArray(trace.pods) || trace.pods.length > 100000) throw new HarnessError('replay_trace', 'pod count bounds');
  if (!(window_s > 0) || !(drain_s >= 0) || window_s + drain_s > 60) throw new HarnessError('replay_trace', 'observation bounds');
  if (trace.pods.some((pod, i) => !validPodTime(pod, trace.pods[i - 1], window_s))) {
    throw new HarnessError('replay_trace', 'trace time bounds');
  }
}

function missingPartition() { throw new HarnessError('partition', 'partition handler required'); }

export async function replayTrace(trace, api, options) {
  const { clock, window_s, drain_s, partition, bounds } = { clock: realClock, window_s: 40, drain_s: 20,
    partition: missingPartition, ...options };
  validateReplayBounds(bounds);
  validateReplayTrace(trace, window_s, drain_s);
  const listed = await api.request('GET', '/api/v1/namespaces/default/pods?limit=1', undefined, 10000);
  if (listed.code !== 200 || !listed.body.metadata?.resourceVersion || listed.body.items.length) {
    throw new HarnessError('replay_initial', 'cell must begin empty with resourceVersion');
  }
  const state = { byName: new Map(trace.pods.map((p) => [p.name, p])), placements: {}, deletions: [],
    inflightCap: bounds.replay_inflight, inflight: new Set(), created: new Set(), lags: [], failure: null, partitionStarted: false, partitionEnded: false };
  const start = clock.now(), start_timestamp = clock.wall(), end = start + (window_s + drain_s) * 1000;
  const watch = api.watch(`/api/v1/namespaces/default/pods?watch=true&resourceVersion=${encodeURIComponent(listed.body.metadata.resourceVersion)}&allowWatchBookmarks=true&timeoutSeconds=180`,
    (event) => observeBinding(state, event, clock, start), 180000, { deadlineMs: end - clock.now(), now: () => clock.now(), ...watchCaps(trace.pods.length, bounds) });
  const watchDone = watch.done.catch((error) => { state.failure ??= error; });
  let outcome;
  try {
    await replayLoop(state, trace, api, clock, start, end, partition);
    outcome = { value: { start_timestamp, end_timestamp: new Date(Date.parse(start_timestamp) + (window_s + drain_s) * 1000).toISOString(),
      watch_resumes: watch.resumes ?? 0, placements: state.placements, created_names: [...state.created].sort(), send_lags: state.lags, ...lagSummary(state.lags) } };
  } catch (error) {
    outcome = { error }; // Rethrown after cleanup; a watch failure takes precedence, as before.
  }
  watch.stop(); await watchDone;
  await Promise.all(state.inflight);
  if (state.partitionStarted && !state.partitionEnded) await partition(false);
  if (state.failure) throw state.failure;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
