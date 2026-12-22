import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { decodeCompactRows, encodeCompactRows, modelIdentity } from '../lib/dashboard.mjs';
import { COMPACT_DASHBOARD_MIN_ROWS, nativeSource, startNativeIntegration } from '../lib/native-host.mjs';

test('encodeCompactRows and decodeCompactRows round-trip all JSON value types losslessly including absent vs null and empty arrays', () => {
  assert.deepEqual(decodeCompactRows(encodeCompactRows([])), []);
  assert.throws(() => decodeCompactRows({ v: 2, n: 0, d: [], c: [] }), /Invalid compact rows/);

  const rows = [
    {
      id: 'req-1', conversationId: 'conv-a', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a',
      source: 'app', status: 'success', role: '', error: '', retries: 0, retryErrors: [],
      inputTokens: 1200, cacheReadTokens: 8000, outputTokens: 320, ttftMs: 1400, streamingMs: 2100,
      tps: 152.4, tpsMode: 'stream', accountEmail: 'user@example.com', costUsd: 0.042, isRemotePeer: false
    },
    {
      id: 'req-2', conversationId: 'conv-a', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a',
      source: 'app', status: 'success', role: '', error: '', retries: 0, retryErrors: [],
      inputTokens: 900, cacheReadTokens: 9100, outputTokens: 180, ttftMs: null, streamingMs: null,
      tps: null, tpsMode: null, accountEmail: 'user@example.com', costUsd: null
    },
    {
      id: 'req-3', conversationId: 'conv-b', model: 'Claude Opus 5.5 (Medium)',
      source: 'cli', status: 'error', role: 'planner', error: 'RATE_LIMITED', retries: 2, retryErrors: ['429', '503'],
      inputTokens: 500, cacheReadTokens: 0, outputTokens: 0, ttftMs: null, streamingMs: null,
      tps: null, tpsMode: null, accountEmail: '', costUsd: 0, apiProvider: 26, modelEnum: 1530, kind: 'compaction',
      nestedMeta: { ok: true, tags: ['x', 1] }
    },
    {
      id: 'req-4', conversationId: 'conv-a', model: 'Gemini 4 Neon (XHigh)', responseModel: null,
      source: 'app', status: 'success', role: '', error: '', retries: 0, retryErrors: [],
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 10, ttftMs: 300, streamingMs: 600,
      tps: 16.7, tpsMode: 'stream', accountEmail: 'user@example.com', costUsd: 0.001
    }
  ];

  const packed = encodeCompactRows(rows);
  const wire = JSON.parse(JSON.stringify(packed));
  const decoded = decodeCompactRows(wire);
  assert.deepEqual(decoded, rows);
  assert.equal(Object.hasOwn(decoded[1], 'isRemotePeer'), false);
  assert.equal(Object.hasOwn(decoded[2], 'responseModel'), false);
  assert.equal(Object.hasOwn(decoded[3], 'responseModel'), true);
  assert.equal(decoded[3].responseModel, null);
  assert.notEqual(decoded[0].retryErrors, decoded[1].retryErrors);
});

test('encodeCompactRows significantly shrinks repetitive dashboard datasets and skips unique IDs from string dictionary', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: `uuid-unique-${String(i).padStart(6, '0')}-${(i * 7919) % 99991}`,
    conversationId: `conv-${i % 20}`,
    projectName: `project-${i % 5}`,
    projectPath: `/workspace/long/project/directory/path/repo-${i % 5}`,
    model: i % 3 === 0 ? 'Gemini 4 Neon (XHigh)' : 'Gemini 4 Hydrogen (High)',
    responseModel: i % 3 === 0 ? 'gemini-neon-a' : 'gemini-hydrogen',
    source: 'app',
    role: '',
    status: i % 50 === 0 ? 'error' : 'success',
    error: i % 50 === 0 ? 'timeout' : '',
    retries: 0,
    retryErrors: [],
    inputTokens: 1000 + i,
    cacheReadTokens: 50000 + i * 10,
    outputTokens: 300 + (i % 100),
    thinkingTokens: 120,
    responseTokens: 180,
    ttftMs: 1200,
    streamingMs: 2400,
    durationMs: 3600,
    tpsDurationMs: 2400,
    tps: 125.5,
    wholeTps: 83.3,
    tpsMode: 'stream',
    timestampMs: 1_796_000_000_000 + i * 1000,
    accountEmail: 'alice@example.com',
    costUsd: 0.05
  }));
  const rawBytes = Buffer.byteLength(JSON.stringify(rows));
  const packed = encodeCompactRows(rows);
  const compactBytes = Buffer.byteLength(JSON.stringify(packed));
  assert.ok(compactBytes < rawBytes * 0.3, `expected >=70% shrinkage, got ${compactBytes} vs ${rawBytes}`);
  assert.equal(packed.d.some(s => s.startsWith('uuid-unique-')), false, 'unique IDs must not bloat string dictionary');
  assert.deepEqual(decodeCompactRows(JSON.parse(JSON.stringify(packed))), rows);
});

test('dashboard RPC negotiates compactRows cleanly, preserves legacy plain rows, and caches encoded output per dataVersion', async t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-compact-rpc-'));
  const portFile = join(app, 'DevToolsActivePort');
  writeFileSync(portFile, '54999');
  const origin = 'https://127.0.0.1:54999';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  const errors = [];
  const sampleCount = COMPACT_DASHBOARD_MIN_ROWS + 4;
  const requests = Array.from({ length: sampleCount }, (_, i) => ({
    id: `req-${i}`, conversationId: `conv-${i % 4}`, model: 'Gemini 4 Neon (XHigh)',
    responseModel: 'gemini-neon-a', timestampMs: 1_796_000_000_000 + i * 100,
    status: 'success', inputTokens: 100, cacheReadTokens: 400, outputTokens: 50,
    thinkingTokens: 20, responseTokens: 30, retries: 0, retryErrors: []
  }));
  const replies = new Map();
  let receive;
  let seq = 0;
  const host = startNativeIntegration({
    dataDir: app, portFile, platform: process.platform,
    env: { ANTIGRAVITY_USER_DATA_DIR: app, ANTIGRAVITY_APP_DATA_DIR: app, HOME: app, USERPROFILE: app },
    wsl: false,
    settings: { get: () => ({ enabled: true, includeCliUsage: false, includeSafetyMonitor: false }) },
    parseSessionData: () => ({}),
    remoteTelemetry: {
      resolveConnection: hostName => ({ host: hostName, configFile: '' }),
      async dashboard() { return { requests, errors, days: [{ day: '2026-12-05', requests: sampleCount }] }; },
      async close() {}
    },
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, sshKind: 'ssh', sshHost: 'compact-box' } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    await host();
    rmSync(app, { recursive: true, force: true });
  });
  await host.ready;

  const rpc = async params => {
    const id = ++seq;
    await receive({ method: 'Runtime.bindingCalled', params: {
      name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...params, id, method: 'dashboard' })
    } });
    return replies.get(id);
  };

  const legacy = await rpc({ force: false });
  assert.equal(Array.isArray(legacy.requests), true);
  assert.equal(legacy.requests.length, sampleCount);
  assert.equal(legacy.compactRequests, undefined);

  const compact = await rpc({ force: false, compactRows: true });
  assert.equal(compact.requests, undefined);
  assert.equal(compact.compactRequests?.v, 1);
  assert.equal(compact.compactRequests?.n, sampleCount);
  assert.deepEqual(decodeCompactRows(compact.compactRequests), legacy.requests);

  const unchanged = await rpc({ force: false, compactRows: true, knownDataVersion: compact.dataVersion });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.compactRequests, undefined);
  assert.equal(unchanged.requests, undefined);
});

test('native-ui loadDashboard sends compactRows when codec is present, unpacks compactRequests/compactErrors, and keeps nativeSource valid', async () => {
  const bundle = nativeSource('https://127.0.0.1:54999', []);
  assert.doesNotThrow(() => new vm.Script(bundle));
  assert.match(bundle, /encodeCompactRows,decodeCompactRows/);

  const uiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const attrs = new Set();
  const node = () => ({ dataset: {}, isConnected: false, append(c) { c.isConnected = true; }, setAttribute() {}, addEventListener() {}, remove() { this.isConnected = false; } });
  const document = {
    readyState: 'complete', head: node(), body: node(),
    documentElement: { toggleAttribute(n, f) { if (f === undefined ? !attrs.has(n) : f) attrs.add(n); else attrs.delete(n); }, removeAttribute(n) { attrs.delete(n); }, hasAttribute(n) { return attrs.has(n); } },
    createElement: () => node(), addEventListener() {}, querySelectorAll: () => [], querySelector: () => null
  };
  let env;
  const dashReqs = [];
  const sampleReqs = [{ id: 'c-1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', status: 'success', retryErrors: [] }];
  const sampleErrs = [{ id: 'e-1', model: 'Gemini 4 Neon (XHigh)', status: 'error', error: 'boom', retryErrors: [] }];
  const ctx = vm.createContext({
    document, location: { pathname: '/' }, AbortController,
    React: { createElement() { return {}; } }, ReactDOM: { createRoot() { throw new Error('no root'); } }, HC() {},
    __agyNativeAdapter: { wrap() {}, installPage: () => true, capabilities: () => ({ email: 'a@example.com' }) },
    __agyAccounts: { resolveCurrentAccount: () => null },
    __agyDashboard: { decodeCompactRows },
    __agyInitialSettings: { enabled: true },
    __agyPanels: value => { env = value; return { Page: () => null, dispose() {} }; },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    __agyPowertoolsHost: raw => {
      const req = JSON.parse(raw);
      if (req.method === 'dashboard') {
        dashReqs.push(req);
        queueMicrotask(() => ctx.__agyPowertoolsReceive(req.id, {
          dataVersion: 7, fxRate: 7.2, totalRequests: 1, totalErrors: 1, accountEmails: ['a@example.com'], days: [],
          compactRequests: encodeCompactRows(sampleReqs),
          compactErrors: encodeCompactRows(sampleErrs)
        }));
        return;
      }
      queueMicrotask(() => ctx.__agyPowertoolsReceive(req.id, { enabled: true }));
    }
  });
  vm.runInContext(uiSource, ctx);
  await new Promise(resolve => setImmediate(resolve));
  const res = await env.loadDashboard(false, { refreshQuota: false });
  assert.equal(dashReqs[0].compactRows, true);
  assert.equal(Object.hasOwn(res, 'compactRequests'), false);
  assert.equal(Object.hasOwn(res, 'compactErrors'), false);
  assert.deepEqual(res.requests, sampleReqs);
  assert.deepEqual(res.errors, sampleErrs);
  ctx.__agyPowertools.dispose();
});

test('decodeCompactRows avoids property deletion so decoded rows keep V8 fast properties, and modelIdentity returns isolated copies', async () => {
  const { spawnSync } = await import('node:child_process');
  const rows = [
    { id: 'r1', model: 'Gemini 4 Neon (XHigh)', optionalNum: 42, optionalStr: 'alpha', sharedStr: 'common' },
    { id: 'r2', model: 'Gemini 4 Neon (XHigh)', optionalNum: 7, sharedStr: 'common' },
    { id: 'r3', model: 'Claude Opus 5.5 (High)', optionalStr: 'alpha', sharedStr: 'common' },
    { id: 'r4', model: 'Gemini 4 Neon (XHigh)', optionalNum: 9, optionalStr: 'beta', sharedStr: 'common' }
  ];
  const packed = encodeCompactRows(rows);
  const decoded = decodeCompactRows(packed);
  assert.deepEqual(decoded, rows);
  assert.deepEqual(decoded.map(r => Object.keys(r)), rows.map(r => Object.keys(r)));

  const fastCheck = spawnSync(process.execPath, [
    '--allow-natives-syntax',
    '--input-type=module',
    '-e',
    `import { encodeCompactRows, decodeCompactRows } from './lib/dashboard.mjs';
     const rows = [
       { id: 'a', num: 1, tag: 'x', extra: 'y' },
       { id: 'b', num: 2, tag: 'x' },
       { id: 'c', tag: 'x', extra: 'y' }
     ];
     const out = decodeCompactRows(encodeCompactRows(rows));
     for (const r of out) { if (!%HasFastProperties(r)) process.exit(2); }`
  ], { cwd: new URL('..', import.meta.url), windowsHide: true });
  assert.equal(fastCheck.status, 0, 'decoded rows with omitted columns must remain in V8 fast-property mode');

  const first = modelIdentity('Gemini 4 Neon (Extra High)');
  first.id = 'mutated';
  first.effort = 'mutated';
  assert.deepEqual(modelIdentity('Gemini 4 Neon (Extra High)'), { id: 'gemini-neon', effort: 'xhigh' });
});
