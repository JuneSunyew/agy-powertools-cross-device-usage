import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { aggregateSubagentTotals, estimateRequestsCost, shortSubagentModel, summarizeSubagentSession } from '../lib/subagents.mjs';
import { parseSessionData } from '../sidecars/inspector/main.mjs';
import { startNativeIntegration, nativeBundleHash } from '../lib/native-host.mjs';

test('shortSubagentModel, summarizeSubagentSession, and aggregateSubagentTotals compute accurate subagent metrics', () => {
  assert.equal(shortSubagentModel('Gemini 4 Hydrogen (High)'), 'Hydrogen');
  assert.equal(shortSubagentModel('Gemini 4 Neon (XHigh)'), 'Neon');
  assert.equal(shortSubagentModel('Gemini 4 Krypton (High)'), 'Krypton');
  assert.equal(shortSubagentModel('Gemini 5 Nova'), 'Nova');
  assert.equal(shortSubagentModel('Gemini 3.8 Flash (High)'), '3.8 Flash');
  assert.equal(shortSubagentModel('gemini-3.8-flash'), '3.8 Flash');
  assert.equal(shortSubagentModel('Gemini 4.5 Flash Lite'), '4.5 Flash Lite');
  assert.equal(shortSubagentModel('Gemini 3.1 Pro (Medium)'), '3.1 Pro');
  assert.equal(shortSubagentModel('Claude Sonnet 4.5 (Thinking)'), 'Sonnet 4.5');
  assert.equal(shortSubagentModel('Orchestrator (Argon)'), 'Orchestrator');
  assert.equal(shortSubagentModel('DeepSeek R2 (High)'), 'DeepSeek R2');
  assert.equal(shortSubagentModel('未知模型'), '');

  const rates = [
    { model: 'gemini-hydrogen', input: 0.5, output: 3, cache: 0.05 },
    { model: 'gemini-neon', input: 3, output: 15, cache: 0.15 }
  ];
  assert.ok(estimateRequestsCost([{ model: 'Gemini 4 Neon (High)', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 }], rates) === 3);
  assert.equal(estimateRequestsCost([], rates), 0);
  assert.equal(estimateRequestsCost([{ model: 'unknown-model', inputTokens: 1000, outputTokens: 100 }], rates), null);
  const s1 = summarizeSubagentSession({
    conversationId: 'sub-1',
    modelName: 'Gemini 4 Hydrogen (High)',
    contextWindow: { usedTokens: 25600, maxTokens: 512000, usedPercent: 5, categories: [] },
    telemetry: { totalTokens: 78500, inputTokens: 25600, cacheReadTokens: 49150, outputTokens: 3750, cacheHitPercent: 65.7, requestCount: 4, errorCount: 0, toolCount: 3, tps: 54.8 },
    requests: [{ model: 'Gemini 4 Hydrogen (High)', inputTokens: 25600, cacheReadTokens: 49150, outputTokens: 3750 }]
  }, rates);
  assert.equal(s1.shortModel, 'Hydrogen');
  assert.ok(s1.costUsd > 0.02 && s1.costUsd < 0.03);

  const s2 = summarizeSubagentSession({
    conversationId: 'sub-2',
    modelName: 'Gemini 4 Neon (High)',
    contextWindow: { usedTokens: 12000, maxTokens: 1000000, usedPercent: 1.2, categories: [] },
    telemetry: { totalTokens: 21000, inputTokens: 10000, cacheReadTokens: 10000, outputTokens: 1000, cacheHitPercent: 50, requestCount: 2, errorCount: 1, toolCount: 2, tps: 42 },
    requests: [{ model: 'Gemini 4 Neon (High)', inputTokens: 10000, cacheReadTokens: 10000, outputTokens: 1000 }]
  }, rates);

  const totals = aggregateSubagentTotals([s1, s2]);
  assert.equal(totals.count, 2);
  assert.equal(totals.totalTokens, 99500);
  assert.equal(totals.requestCount, 6);
  assert.equal(totals.errorCount, 1);
  assert.equal(totals.toolCount, 5);
  assert.equal(totals.cacheHitPercent, 62.4);
  assert.ok(totals.costUsd > s1.costUsd);
});

test('parseSessionData aggregates tokens, cache hit rate, and tool count for SYSTEM_MESSAGE-rooted subagents', () => {
  const appData = mkdtempSync(join(tmpdir(), 'agy-subagent-parse-'));
  const prevDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
  try {
    const subId = 'subagent-001';
    const logsDir = join(appData, 'brain', subId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const lines = [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'You are a browser subagent', created_at: '2026-11-21T00:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 500, tool_calls: [{ name: 'webview_browser', args: {} }], created_at: '2026-11-21T00:00:01Z' },
      { step_index: 2, type: 'GENERIC', content: 'Created At: 2026-11-21T00:00:02Z\nCompleted At: 2026-11-21T00:00:05Z\npage loaded', created_at: '2026-11-21T00:00:02Z' },
      { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 300, tool_calls: [{ name: 'send_message', args: {} }], created_at: '2026-11-21T00:00:06Z' },
      { step_index: 4, type: 'GENERIC', content: 'Created At: 2026-11-21T00:00:07Z\nCompleted At: 2026-11-21T00:00:08Z\nsent', created_at: '2026-11-21T00:00:07Z' }
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');

    const parsed = parseSessionData(subId, { includeSessions: false, strict: true });
    assert.equal(parsed.conversationId, subId);
    assert.equal(parsed.turns.length, 0);
    assert.equal(parsed.telemetry.stepCount, 5);
    assert.equal(parsed.telemetry.inputTokens, 15000);
    assert.equal(parsed.telemetry.cacheReadTokens, 10000);
    assert.equal(parsed.telemetry.outputTokens, 800);
    assert.equal(parsed.telemetry.totalTokens, 25800);
    assert.equal(parsed.telemetry.cacheHitPercent, 40);
    assert.equal(parsed.telemetry.toolCount, 2);
    assert.equal(parsed.telemetry.toolTimeMs, 4000);
  } finally {
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevDir;
    rmSync(appData, { recursive: true, force: true });
  }
});

test('native-client subagents helper collects direct and nested subagents and clicks native subagent-node on openSubagent', () => {
  let clickedId = '';
  const summaries = {
    'main-1': { status: 1, stepCount: 10, trajectoryMetadata: { parentConversationId: '', rootConversationId: 'main-1', nestingDepth: 0 } },
    'sub-a': { status: 2, killed: false, stepCount: 6, summary: 'Browse page', trajectoryMetadata: { parentConversationId: 'main-1', rootConversationId: 'main-1', nestingDepth: 1, createdAt: { seconds: '200' }, subagentSpec: { typeName: 'browser', role: 'X Post Reader' } } },
    'sub-b': { status: 1, killed: true, stepCount: 4, summary: 'Child worker', trajectoryMetadata: { parentConversationId: 'sub-a', rootConversationId: '', nestingDepth: 2, createdAt: { seconds: '250' }, subagentSpec: { typeName: 'research', role: 'Doc Scanner' } } },
    'other-sub': { status: 1, stepCount: 2, trajectoryMetadata: { parentConversationId: 'main-2', rootConversationId: 'main-2', nestingDepth: 1 } }
  };
  const nodeA = { dataset: { cascadeId: 'sub-a' }, click() { clickedId = 'sub-a'; } };
  const store = { getState: () => ({ trajectorySummaries: { summaries } }), dispatch() {} };
  const rootEl = { '__reactFiber$fixture': { tag: 10, type: {}, memoizedProps: { value: { store } }, return: null } };
  const ctx = vm.createContext({
    document: {
      querySelector: () => rootEl,
      querySelectorAll: sel => sel.includes('subagent-node') ? [nodeA] : []
    }
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), ctx);
  const adapter = ctx.__agyNativeAdapter;

  const list = adapter.subagents('main-1');
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'sub-a');
  assert.equal(list[0].title, 'X Post Reader');
  assert.equal(list[0].status, 'running');
  assert.equal(list[1].id, 'sub-b');
  assert.equal(list[1].depth, 2);
  assert.equal(list[1].status, 'killed');

  assert.equal(adapter.openSubagent('sub-a'), true);
  assert.equal(clickedId, 'sub-a');
});

test('subagent stats sync prioritizes open composer, visible DOM nodes, and running workers beyond 32 subagents with incremental batching', async () => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const hostCode = readFileSync(new URL('../lib/native-host.mjs', import.meta.url), 'utf8');
  const sshCode = readFileSync(new URL('../lib/ssh-remote.mjs', import.meta.url), 'utf8');
  // Verify backend batch caps were lifted to 64
  assert.equal(hostCode.includes('.slice(0, 64)'), true);
  assert.equal(sshCode.includes('.slice(0, 64)'), true);

  // Build 75 subagents where oldest 0..31 are done, 68..74 are newest (including running #70 and open composer #74)
  const total = 75;
  const subList = Array.from({ length: total }, (_, i) => ({
    id: `sub-${String(i).padStart(3, '0')}`,
    parentId: 'conv-root',
    depth: 1,
    typeName: 'swarm',
    role: `Swarm Worker (worker-${i})`,
    title: `Swarm Worker (worker-${i})`,
    status: i === 70 ? 'running' : i >= 71 ? 'killed' : 'done',
    stepCount: 10 + i,
    createdAtMs: 1_700_000_000_000 + i * 1000,
    lastModifiedAtMs: 1_700_000_000_000 + i * 1000
  }));
  const makeEl = () => ({ dataset: {}, style: { setProperty() {}, removeProperty() {} }, className: '', isConnected: true, remove() {}, append() {}, insertBefore() {}, querySelector: () => null, querySelectorAll: () => [] });
  const domNodes = [subList[70], subList[71], subList[72], subList[73]].map(s => ({ ...makeEl(), dataset: { cascadeId: s.id }, textContent: s.title }));
  const composerCards = [{
    ...makeEl(),
    __cascadeId: subList[74].id
  }];

  const fetchedBatches = [];
  const scheduled = [];
  const ctx = vm.createContext({
    console,
    setTimeout: fn => { scheduled.push(fn); return scheduled.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-root' },
    React: {
      createElement: () => null,
      Fragment: 'fragment',
      useSyncExternalStore: (_, g) => g(),
      Component: class {}
    },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    HC: () => null,
    IC: () => null,
    JC: () => null,
    Uy: () => null,
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: { append() {} },
      body: { append() {} },
      documentElement: { setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
      title: '',
      querySelector: () => null,
      querySelectorAll: sel => {
        if (sel.includes('subagent-node')) return domNodes;
        if (sel.includes('surface-composer-card')) return composerCards;
        return [];
      },
      createElement: () => makeEl(),
      addEventListener() {}
    },
    __agyInitialSettings: { enabled: true, subagentTelemetry: true },
    __agyNativeAdapter: {
      subagents: cid => cid === 'conv-root' ? subList : [],
      composerCascadeId: card => card.__cascadeId || '',
      wrap: el => el,
      executionState: () => null,
      capabilities: () => ({}),
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {}, setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      if (msg.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(msg.id, { enabled: true, subagentTelemetry: true });
      } else if (msg.method === 'subagents.stats') {
        fetchedBatches.push(msg.conversationIds);
        const items = {};
        for (const id of msg.conversationIds) {
          items[id] = { conversationId: id, modelName: 'Gemini 4 Carbon', shortModel: 'Carbon', contextWindow: { usedPercent: 42, usedTokens: 42000 }, telemetry: { stepCount: 10, requestCount: 2, totalTokens: 50000 } };
        }
        ctx.__agyPowertoolsReceive(msg.id, { items });
      } else {
        ctx.__agyPowertoolsReceive(msg.id, {});
      }
    }
  });

  vm.runInContext(uiCode, ctx);
  await new Promise(r => setImmediate(r));
  // First batch must be <= 64 and prioritize open composer (#74), visible DOM (#70..#73), and newest workers
  assert.ok(fetchedBatches.length >= 1, 'expected initial subagents.stats batch');
  assert.equal(fetchedBatches[0].length, 64);
  assert.equal(fetchedBatches[0][0], 'sub-074');
  assert.deepEqual(fetchedBatches[0].slice(1, 5), ['sub-070', 'sub-071', 'sub-072', 'sub-073']);

  // Trigger scheduled backfill timer -> second batch fetches the remaining 11 older subagents (+ still-running #70)
  for (const fn of scheduled.splice(0)) fn();
  await new Promise(r => setImmediate(r));
  assert.ok(fetchedBatches.length >= 2, 'expected second incremental backfill batch');
  assert.ok(fetchedBatches[1].includes('sub-000'), 'expected oldest subagent backfilled in batch 2');
  assert.equal(ctx.__agyPowertools.subagents.filter(s => s.stats).length, 75);

  // Subsequent steady-state refresh only polls the running subagent (#70), NOT all 75 completed subagents
  const beforePollCount = fetchedBatches.length;
  for (const fn of scheduled.splice(0)) fn();
  await new Promise(r => setImmediate(r));
  if (fetchedBatches.length > beforePollCount) {
    assert.deepEqual(fetchedBatches.at(-1), ['sub-070']);
  }
  ctx.__agyPowertools.dispose();
});

test('Overview subagent rows stay single-line with expand proxy, live count observer, expand_more fallback, and full-title hover tooltip (Issue #132)', async () => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

  class FakeElement {
    constructor(tag = 'div', attrs = {}) {
      this.tagName = String(tag).toUpperCase();
      this.dataset = {};
      this.attrs = new Map();
      this.style = { setProperty() {}, removeProperty() {} };
      this.className = '';
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.textContent = '';
      this.clickCount = 0;
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'data-cascade-id') this.dataset.cascadeId = String(v);
      if (k === 'data-testid') this.dataset.testid = String(v);
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    toggleAttribute(k, force) {
      const on = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (on) this.attrs.set(k, ''); else this.attrs.delete(k);
    }
    append(...nodes) {
      for (const n of nodes) this.insertBefore(n, null);
    }
    insertBefore(node, before) {
      if (node.parentElement) {
        const prevIdx = node.parentElement.children.indexOf(node);
        if (prevIdx >= 0) node.parentElement.children.splice(prevIdx, 1);
      }
      node.parentElement = this;
      node.isConnected = true;
      if (before) {
        const idx = this.children.indexOf(before);
        if (idx >= 0) { this.children.splice(idx, 0, node); return node; }
      }
      this.children.push(node);
      return node;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }
    click() { this.clickCount++; }
    closest() { return null; }
    querySelector(sel) {
      const findByTestId = (root, id) => {
        for (const c of root.children) {
          if (c.getAttribute?.('data-testid') === id) return c;
          const hit = findByTestId(c, id);
          if (hit) return hit;
        }
        return null;
      };
      const findByClass = (root, cls) => {
        for (const c of root.children) {
          if (String(c.className || '').split(/\s+/).includes(cls)) return c;
          const hit = findByClass(c, cls);
          if (hit) return hit;
        }
        return null;
      };
      if (sel === '[data-testid="subagent-node-detail"] [data-testid="subagent-expand"]') {
        const detail = findByTestId(this, 'subagent-node-detail');
        return detail ? findByTestId(detail, 'subagent-expand') : null;
      }
      if (sel === '.agy-hover-label') return findByClass(this, 'agy-hover-label');
      const m = sel.match(/^\[data-testid="([^"]+)"\]$/);
      if (m) return findByTestId(this, m[1]);
      return null;
    }
    querySelectorAll() { return []; }
  }

  // Row A: Nested Overview parent subagent with label + detail + native expand
  const rowA = new FakeElement('div', { 'data-testid': 'subagent-node', 'data-cascade-id': 'sub-parent', 'aria-expanded': 'false' });
  const iconA = new FakeElement('span');
  const labelA = new FakeElement('span');
  labelA.className = 'agy-hover-label min-w-0 truncate';
  labelA.textContent = 'Project Orchestrator (gen3) Long Task Title';
  const detailA = new FakeElement('span', { 'data-testid': 'subagent-node-detail' });
  detailA.className = 'empty:hidden min-w-0 flex-1 basis-0 truncate text-muted-foreground';
  detailA.textContent = '(4 subagents) chevron_right';
  const nativeExpandA = new FakeElement('span', { 'data-testid': 'subagent-expand', 'data-cascade-id': 'sub-parent' });
  nativeExpandA.textContent = 'chevron_right';
  detailA.append(nativeExpandA);
  const hoverActionsA = new FakeElement('div');
  hoverActionsA.className = 'agy-hover-actions absolute top-0 bottom-0 right-0';
  rowA.append(iconA, labelA, detailA, hoverActionsA);

  // Row B: Leaf Overview subagent (no detail / no expand)
  const rowB = new FakeElement('button', { 'data-testid': 'subagent-node', 'data-cascade-id': 'sub-leaf' });
  const labelB = new FakeElement('span');
  labelB.textContent = 'Task Interviewer With Detailed Name';
  rowB.append(labelB);

  // Row C: Legacy sidebar node (subagent-expand outside subagent-node-detail)
  const rowC = new FakeElement('div', { 'data-testid': 'subagent-node', 'data-cascade-id': 'sub-legacy' });
  const legacyExpand = new FakeElement('button', { 'data-testid': 'subagent-expand', 'data-cascade-id': 'sub-legacy' });
  rowC.append(legacyExpand);

  // Row D: Nested row without aria-expanded (tests expand_more fallback + subagentList child-count fallback)
  const rowD = new FakeElement('div', { 'data-testid': 'subagent-node', 'data-cascade-id': 'sub-icon-only' });
  const detailD = new FakeElement('span', { 'data-testid': 'subagent-node-detail' });
  detailD.textContent = 'Deep Researcher expand_more';
  const nativeExpandD = new FakeElement('span', { 'data-testid': 'subagent-expand', 'data-cascade-id': 'sub-icon-only' });
  nativeExpandD.textContent = 'expand_more';
  detailD.append(nativeExpandD);
  rowD.append(detailD);

  const headEl = new FakeElement('head');
  const bodyEl = new FakeElement('body');
  const docEl = new FakeElement('html');
  const mountedRoots = new Map();
  const observedTargets = [];
  let bodyObserverCb = null;
  const scheduled = [];
  let currentSettings = { enabled: true, subagentTelemetry: true, language: 'zh-CN' };

  const renderElement = (el, hookEnv) => {
    if (!el || typeof el !== 'object') return el;
    if (Array.isArray(el)) return el.map(c => renderElement(c, hookEnv));
    if (typeof el.type === 'function') {
      const states = [];
      let idx = 0;
      const prevState = hookEnv.React.useState;
      const prevEffect = hookEnv.React.useEffect;
      hookEnv.React.useState = init => {
        const i = idx++;
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
        return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
      };
      hookEnv.React.useEffect = fn => { fn(); };
      try {
        return renderElement(el.type({ ...(el.props || {}), children: el.children }), hookEnv);
      } finally {
        hookEnv.React.useState = prevState;
        hookEnv.React.useEffect = prevEffect;
      }
    }
    return { ...el, children: Array.isArray(el.children) ? el.children.map(c => renderElement(c, hookEnv)) : el.children };
  };

  let capturedPanelsEnv = null;
  const ctx = vm.createContext({
    console,
    setTimeout: fn => { scheduled.push(fn); return scheduled.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-root' },
    React: {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      Fragment: 'fragment',
      useSyncExternalStore: (_, g) => g(),
      Component: null
    },
    ReactDOM: {
      createRoot: mount => {
        const rec = { mount, lastElement: null, unmounted: false };
        mountedRoots.set(mount, rec);
        return {
          render(el) { rec.lastElement = el; },
          unmount() { rec.unmounted = true; }
        };
      }
    },
    HC: () => null,
    IC: () => null,
    JC: () => null,
    Uy: () => null,
    MutationObserver: class {
      constructor(cb) { this.cb = cb; }
      observe(target, opts) {
        if (target === bodyEl) bodyObserverCb = this.cb;
        observedTargets.push({ target, opts, cb: this.cb, disconnected: false, obs: this });
      }
      disconnect() {
        for (const o of observedTargets) if (o.obs === this) o.disconnected = true;
      }
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: headEl,
      body: bodyEl,
      documentElement: docEl,
      title: '',
      querySelector: () => null,
      querySelectorAll: sel => sel.includes('subagent-node') ? [rowA, rowB, rowC, rowD] : [],
      createElement: tag => new FakeElement(tag),
      addEventListener() {}
    },
    __agyInitialSettings: { ...currentSettings },
    __agyPanels: env => { capturedPanelsEnv = env; return { Page: () => null, Sidebar: () => null, dispose() {} }; },
    __agyNativeAdapter: {
      subagents: () => [
        { id: 'sub-icon-only', parentId: 'conv-root', title: 'Deep Researcher', status: 'running', stepCount: 3 },
        { id: 'sub-child-1', parentId: 'sub-icon-only', title: 'Child 1', status: 'done', stepCount: 2 },
        { id: 'sub-child-2', parentId: 'sub-icon-only', title: 'Child 2', status: 'running', stepCount: 1 }
      ],
      composerCascadeId: () => '',
      wrap: el => el,
      installPage: () => true,
      executionState: () => null,
      capabilities: () => ({}),
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {}, setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      if (msg.method === 'settings.get') ctx.__agyPowertoolsReceive(msg.id, { ...currentSettings });
      else if (msg.method === 'settings.set') { currentSettings = { ...currentSettings, ...msg.settings }; ctx.__agyPowertoolsReceive(msg.id, { ...currentSettings }); }
      else if (msg.method === 'subagents.stats') ctx.__agyPowertoolsReceive(msg.id, { items: {} });
      else ctx.__agyPowertoolsReceive(msg.id, {});
    }
  });

  vm.runInContext(uiCode, ctx);
  await new Promise(r => setImmediate(r));

  // 1. Verify strictly SINGLE-LINE CSS (NO 2-line grid!) and targeted hide of native expand only
  const styleText = headEl.children.map(c => c.textContent).join('\n');
  assert.doesNotMatch(styleText, /subagent-node[^\n]*display:\s*grid/);
  assert.doesNotMatch(styleText, /grid-template-columns[^\n]*subagent/);
  assert.match(styleText, /\[data-agy-subagent-expand-proxied="true"\] \[data-testid="subagent-node-detail"\] \[data-testid="subagent-expand"\]\{display:none!important\}/);

  // 2. Row A & Row D get data-agy-subagent-expand-proxied="true" and single-line expand proxy before badge; Row B & Row C do NOT
  assert.equal(rowA.getAttribute('data-agy-subagent-expand-proxied'), 'true');
  assert.equal(rowD.getAttribute('data-agy-subagent-expand-proxied'), 'true');
  assert.equal(rowB.getAttribute('data-agy-subagent-expand-proxied'), null);
  assert.equal(rowC.getAttribute('data-agy-subagent-expand-proxied'), null);
  assert.equal(nativeExpandA.parentElement, detailA);

  const expandMountA = rowA.children.find(c => c.dataset.agyPowertoolsRoot === 'subagent-expand');
  const badgeMountA = rowA.children.find(c => c.dataset.agyPowertoolsRoot === 'subagent-badge');
  assert.ok(expandMountA && badgeMountA);
  assert.equal(expandMountA.className.includes('shrink-0'), true);
  assert.equal(expandMountA.className.includes('ml-auto'), false);
  assert.equal(badgeMountA.className.includes('ml-auto'), true);
  assert.deepEqual(rowA.children, [iconA, labelA, detailA, expandMountA, hoverActionsA, badgeMountA]);
  assert.equal(rowB.children.some(c => c.dataset.agyPowertoolsRoot === 'subagent-expand'), false);
  assert.equal(rowC.children.some(c => c.dataset.agyPowertoolsRoot === 'subagent-expand'), false);

  // 3. Full-title hover tooltip (data-pt-tip) is attached on detailEl / labelEl (and leaf title span), NEVER on row/badge
  assert.equal(detailA.getAttribute('data-pt-tip'), 'Project Orchestrator (gen3) Long Task Title (4 subagents)');
  assert.equal(labelA.getAttribute('data-pt-tip'), 'Project Orchestrator (gen3) Long Task Title (4 subagents)');
  assert.equal(labelB.getAttribute('data-pt-tip'), 'Task Interviewer With Detailed Name');
  assert.equal(detailD.getAttribute('data-pt-tip'), 'Deep Researcher');
  assert.equal(rowA.getAttribute('data-pt-tip'), null);
  assert.equal(badgeMountA.getAttribute('data-pt-tip'), null);

  // 4. Proxy renders count + chevron, delegates click/Enter/Space to nativeExpandA with stopPropagation, and observes BOTH node & detailA
  const recA = mountedRoots.get(expandMountA);
  const collapsedTree = renderElement(recA.lastElement, ctx);
  assert.equal(collapsedTree.props['data-testid'], 'agy-subagent-expand-proxy');
  assert.equal(collapsedTree.props['aria-expanded'], 'false');
  assert.equal(collapsedTree.props['data-pt-tip'], '展开子智能体 (4)');
  assert.equal(collapsedTree.children[0].children[0], '4');
  assert.equal(collapsedTree.children[1].props.style.transform, 'rotate(0deg)');
  assert.equal(observedTargets.some(o => o.target === rowA && o.opts?.attributes), true, 'must observe node aria-expanded');
  const detailObsEntry = observedTargets.find(o => o.target === detailA && o.opts?.characterData && o.opts?.childList && o.opts?.subtree);
  assert.ok(detailObsEntry, 'must observe detailEl for live child-count mutations');

  let stopped = 0, prevented = 0;
  const fakeEvent = (extra = {}) => ({ stopPropagation() { stopped++; }, preventDefault() { prevented++; }, ...extra });
  collapsedTree.props.onMouseDown(fakeEvent());
  collapsedTree.props.onAuxClick(fakeEvent());
  collapsedTree.props.onClick(fakeEvent());
  assert.equal(stopped, 3);
  assert.equal(prevented, 1);
  assert.equal(nativeExpandA.clickCount, 1);
  assert.equal(rowA.clickCount, 0);
  collapsedTree.props.onKeyDown(fakeEvent({ key: 'Enter' }));
  collapsedTree.props.onKeyDown(fakeEvent({ key: ' ' }));
  collapsedTree.props.onKeyDown(fakeEvent({ key: 'Escape' }));
  assert.equal(nativeExpandA.clickCount, 3);

  // Live child-count mutation in detailA updates both count & full-title tooltip across locales
  detailA.textContent = '(7 个子智能体) chevron_right';
  detailObsEntry.cb();
  const mutatedTree = renderElement(recA.lastElement, ctx);
  assert.equal(mutatedTree.children[0].children[0], '7');
  assert.equal(mutatedTree.props['data-pt-tip'], '展开子智能体 (7)');
  assert.equal(detailA.getAttribute('data-pt-tip'), 'Project Orchestrator (gen3) Long Task Title (7 个子智能体)');

  // 5. Row D verifies expand_more fallback (expanded=true), expand_less (expanded=false), and subagentList child-count fallback (2 children)
  const expandMountD = rowD.children.find(c => c.dataset.agyPowertoolsRoot === 'subagent-expand');
  const recD = mountedRoots.get(expandMountD);
  let treeD = renderElement(recD.lastElement, ctx);
  assert.equal(treeD.props['aria-expanded'], 'true', 'expand_more must resolve as expanded');
  assert.equal(treeD.children[0].children[0], '2', 'fallback count must count direct children in subagentList');
  assert.equal(treeD.props['data-pt-tip'], '折叠子智能体 (2)');
  nativeExpandD.textContent = 'expand_less';
  treeD = renderElement(recD.lastElement, ctx);
  assert.equal(treeD.props['aria-expanded'], 'false', 'expand_less must NOT resolve as expanded');

  // 6. Disabling subagentTelemetry cleans up proxy attribute, mounts, and data-pt-tip; re-enabling restores them
  await capturedPanelsEnv.change({ subagentTelemetry: false });
  assert.equal(rowA.getAttribute('data-agy-subagent-expand-proxied'), null);
  assert.equal(detailA.getAttribute('data-pt-tip'), null);
  assert.equal(labelA.getAttribute('data-pt-tip'), null);
  assert.equal(labelB.getAttribute('data-pt-tip'), null);
  assert.equal(rowA.children.some(c => c.dataset.agyPowertoolsRoot), false);

  await capturedPanelsEnv.change({ subagentTelemetry: true });
  assert.equal(rowA.getAttribute('data-agy-subagent-expand-proxied'), 'true');
  assert.ok(detailA.getAttribute('data-pt-tip'));

  // 7. Dispose removes all mounts, proxied attributes, and title tooltips cleanly
  ctx.__agyPowertools.dispose();
  assert.equal(rowA.getAttribute('data-agy-subagent-expand-proxied'), null);
  assert.equal(rowD.getAttribute('data-agy-subagent-expand-proxied'), null);
  assert.equal(detailA.getAttribute('data-pt-tip'), null);
  assert.equal(labelA.getAttribute('data-pt-tip'), null);
  assert.equal(labelB.getAttribute('data-pt-tip'), null);
  assert.equal(detailD.getAttribute('data-pt-tip'), null);
  assert.equal(rowA.children.some(c => c.dataset.agyPowertoolsRoot), false);
  assert.equal(nativeExpandA.parentElement, detailA);
});

test('syncSubagents converges cleanly beyond 400 subagents without self-eviction loop and prunes inactive conversations on switch', async () => {
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const totalLarge = 481;
  const largeList = Array.from({ length: totalLarge }, (_, i) => ({
    id: `sub-big-${String(i).padStart(4, '0')}`,
    parentId: 'conv-huge',
    depth: 1,
    typeName: 'swarm',
    role: `Worker ${i}`,
    title: `Worker ${i}`,
    status: 'done',
    stepCount: 5 + (i % 10),
    createdAtMs: 1_700_000_000_000 + i * 1000,
    lastModifiedAtMs: 1_700_000_000_000 + i * 1000
  }));
  const smallList = Array.from({ length: 12 }, (_, i) => ({
    id: `sub-small-${String(i).padStart(2, '0')}`,
    parentId: 'conv-small',
    depth: 1,
    typeName: 'research',
    role: `Helper ${i}`,
    title: `Helper ${i}`,
    status: 'done',
    stepCount: 3,
    createdAtMs: 1_700_100_000_000 + i * 1000,
    lastModifiedAtMs: 1_700_100_000_000 + i * 1000
  }));

  let activePath = '/c/conv-huge';
  const fetchedCounts = new Map();
  const fetchedBatches = [];
  const backfillTimers = [];
  const intervals = [];
  const ctx = vm.createContext({
    console,
    setTimeout: (fn, ms) => {
      if (ms === 120) backfillTimers.push(fn);
      return backfillTimers.length + 1;
    },
    clearTimeout: () => {},
    setInterval: fn => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    AbortController,
    location: { get pathname() { return activePath; } },
    React: {
      createElement: () => null,
      Fragment: 'fragment',
      useSyncExternalStore: (_, g) => g(),
      Component: class {}
    },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    HC: () => null, IC: () => null, JC: () => null, Uy: () => null,
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: { append() {} },
      body: { append() {} },
      documentElement: { setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
      title: '',
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ dataset: {}, style: { setProperty() {}, removeProperty() {} }, className: '', isConnected: true, remove() {}, append() {}, insertBefore() {}, querySelector: () => null, querySelectorAll: () => [] }),
      addEventListener() {}
    },
    __agyInitialSettings: { enabled: true, subagentTelemetry: true },
    __agyNativeAdapter: {
      subagents: cid => (cid === 'conv-huge' ? largeList : cid === 'conv-small' ? smallList : []),
      composerCascadeId: () => '',
      wrap: el => el,
      executionState: () => null,
      capabilities: () => ({}),
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {}, setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      if (msg.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(msg.id, { enabled: true, subagentTelemetry: true });
      } else if (msg.method === 'subagents.stats') {
        fetchedBatches.push(msg.conversationIds);
        const items = {};
        for (const id of msg.conversationIds) {
          fetchedCounts.set(id, (fetchedCounts.get(id) || 0) + 1);
          items[id] = { conversationId: id, modelName: 'Gemini 4 Hydrogen', shortModel: 'Hydrogen', contextWindow: { usedPercent: 10, usedTokens: 10000 }, telemetry: { stepCount: 5, requestCount: 1, totalTokens: 10000 } };
        }
        ctx.__agyPowertoolsReceive(msg.id, { items });
      } else {
        ctx.__agyPowertoolsReceive(msg.id, {});
      }
    }
  });

  vm.runInContext(uiCode, ctx);
  await new Promise(r => setImmediate(r));
  let pumps = 0;
  while (backfillTimers.length > 0 && pumps < 30) {
    pumps++;
    const fn = backfillTimers.shift();
    fn();
    await new Promise(r => setImmediate(r));
  }
  assert.equal(backfillTimers.length, 0, 'backfill must converge without scheduling an infinite 120ms timer loop');
  assert.equal(fetchedBatches.length, Math.ceil(totalLarge / 64), '481 subagents must converge in exactly ceil(481/64)=8 batches');
  assert.equal(fetchedCounts.size, totalLarge, 'every subagent must be fetched');
  const dupes = [...fetchedCounts.entries()].filter(([, c]) => c > 1);
  assert.deepEqual(dupes, [], 'completed subagents must never be evicted and refetched in a loop');
  assert.equal(ctx.__agyPowertools.subagents.filter(s => s.stats).length, totalLarge);

  // Switch to a smaller conversation: stale entries from conv-huge must be trimmed cleanly without refetching conv-small
  activePath = '/c/conv-small';
  for (const fn of intervals) fn();
  await new Promise(r => setImmediate(r));
  while (backfillTimers.length > 0 && pumps < 40) {
    pumps++;
    backfillTimers.shift()();
    await new Promise(r => setImmediate(r));
  }
  assert.equal(ctx.__agyPowertools.subagents.length, 12);
  assert.equal(ctx.__agyPowertools.subagents.filter(s => s.stats).length, 12);
  // Switching back to conv-huge after pruning verifies conv-huge old IDs were actually evicted (bounded memory)
  const beforeSwitchBack = fetchedBatches.length;
  activePath = '/c/conv-huge';
  for (const fn of intervals) fn();
  await new Promise(r => setImmediate(r));
  assert.ok(fetchedBatches.length > beforeSwitchBack, 'inactive conv-huge entries should have been pruned once switched to conv-small');
  ctx.__agyPowertools.dispose();
});

test('native-host subagentStatsCache retains >128 subagent summaries without thrashing on repeat lookups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-subagents-cache-'));
  const appDataDir = join(dir, 'appdata');
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');

  const ids = Array.from({ length: 160 }, (_, i) => `sub-cache-${String(i).padStart(3, '0')}`);
  for (const id of ids) {
    const logsDir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }) + '\n');
  }

  const originalFetch = globalThis.fetch;
  const originalAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  globalThis.fetch = async () => ({
    json: async () => [{
      id: 'local-1',
      type: 'page',
      title: 'Local - Antigravity',
      url: 'https://127.0.0.1:5001/c/c-main',
      webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/local'
    }]
  });

  const parseCalls = new Map();
  let localClient;
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: join(dir, 'plugin-data'),
      home: dir,
      onStatus: () => {},
      parseSessionData: id => {
        parseCalls.set(id, (parseCalls.get(id) || 0) + 1);
        return {
          conversationId: id,
          modelName: 'Gemini 4 Hydrogen',
          contextWindow: { usedTokens: 1000, maxTokens: 100000, models: [] },
          telemetry: { stepCount: 2, requestCount: 1, totalTokens: 1000, inputTokens: 400, cacheReadTokens: 500, outputTokens: 100 },
          turns: [],
          requests: [],
          errors: [],
          progress: { status: 'complete', tasks: [] }
        };
      },
      discover: async () => ['sampleNativeName'],
      connect: async () => {
        const listeners = new Set();
        const replies = [];
        localClient = {
          listeners,
          replies,
          onEvent(fn) { listeners.add(fn); },
          emit(event) { return Promise.all([...listeners].map(fn => fn(event))); },
          socket: { addEventListener() {}, close() {} },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('compatibilityError')) {
                return {
                  result: {
                    value: {
                      version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
                      bundleHash: nativeBundleHash(),
                      healthy: true,
                      mounted: 1,
                      conversationId: 'c-main',
                      compatibilityError: '',
                      clientVersion: '2.38.0'
                    }
                  }
                };
              }
              if (expr.includes('navigator.userAgent')) {
                return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.38.0', isHub: true, sshKind: '', sshHost: '', title: 'Local - Antigravity' } } };
              }
              if (expr.includes('globalThis.__agyPowertoolsReceive')) {
                const match = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
                if (match) replies.push({ id: Number(match[1]), payload: JSON.parse(match[2]) });
                return { result: { value: true } };
              }
              return { result: { value: false } };
            }
            return {};
          }
        };
        return localClient;
      }
    });

    await stop.ready;
    await localClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 10, origin: 'https://127.0.0.1:5001', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });
    const rpc = async (id, body) => {
      await localClient.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id, ...body }) }
      });
      return localClient.replies.find(r => r.id === id)?.payload;
    };

    // Fetch 160 unique subagents in 3 batches (exceeds legacy 128-entry cap)
    const r1 = await rpc(1, { method: 'subagents.stats', conversationIds: ids.slice(0, 64) });
    const r2 = await rpc(2, { method: 'subagents.stats', conversationIds: ids.slice(64, 128) });
    const r3 = await rpc(3, { method: 'subagents.stats', conversationIds: ids.slice(128, 160) });
    assert.equal(Object.keys(r1.items).length, 64);
    assert.equal(Object.keys(r2.items).length, 64);
    assert.equal(Object.keys(r3.items).length, 32);
    assert.equal(parseCalls.size, 160);

    // Re-query the first 64 subagents: must hit subagentStatsCache with 0 extra parseSessionData calls
    const beforeTotal = [...parseCalls.values()].reduce((s, n) => s + n, 0);
    const r4 = await rpc(4, { method: 'subagents.stats', conversationIds: ids.slice(0, 64) });
    assert.equal(Object.keys(r4.items).length, 64);
    const afterTotal = [...parseCalls.values()].reduce((s, n) => s + n, 0);
    assert.equal(afterTotal, beforeTotal, 're-querying earlier subagents beyond 128 must hit subagentStatsCache');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    if (originalAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = originalAppDataDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
