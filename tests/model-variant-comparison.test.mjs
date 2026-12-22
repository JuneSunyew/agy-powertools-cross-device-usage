import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { summarizeModelVariants } from '../lib/dashboard.mjs';
import { nativeSource } from '../lib/native-host.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

test('summarizeModelVariants omits single-variant models even when unrecorded historical rows exist', () => {
  const rows = [
    { id: '1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', status: 'success', inputTokens: 100, cacheReadTokens: 900, outputTokens: 200, timestampMs: 1000 },
    { id: '2', model: 'Gemini 4 Neon (XHigh)', status: 'success', inputTokens: 100, cacheReadTokens: 400, outputTokens: 100, timestampMs: 2000 },
    { id: '3', model: 'Gemini 4 Neon (XHigh)', kind: 'compaction', responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 50, outputTokens: 20, timestampMs: 3000 }
  ];
  const map = summarizeModelVariants(rows);
  assert.equal(map.size, 0);
});

test('summarizeModelVariants does not falsely split ordinary Hydrogen effort levels (High/XHigh/Medium) with identical responseModel', () => {
  const rows = [
    { id: 'h-high', model: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 500, outputTokens: 200, timestampMs: 1000 },
    { id: 'h-xhigh', model: 'Gemini 4 Hydrogen (XHigh)', modelEnum: 1528, responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 600, outputTokens: 250, timestampMs: 2000 },
    { id: 'h-med', model: 'Gemini 4 Hydrogen (Medium)', responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 300, outputTokens: 120, timestampMs: 3000 }
  ];
  const map = summarizeModelVariants(rows);
  assert.equal(map.size, 0, 'ordinary effort levels with identical responseModel must not create fake routing variants');
});

test('summarizeModelVariants aggregates multi-variant models accurately, sorts unrecorded last, and disambiguates same (model, responseModel) enum collisions', () => {
  const rows = [
    { id: '1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon', status: 'success', inputTokens: 1000, cacheReadTokens: 3000, outputTokens: 400, thinkingTokens: 150, responseTokens: 250, ttftMs: 2000, streamingMs: 2000, durationMs: 4000, tpsDurationMs: 2000, tps: 200, tpsMode: 'stream', costUsd: 0.1, timestampMs: 1000 },
    { id: '2', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', status: 'success', inputTokens: 500, cacheReadTokens: 1500, outputTokens: 300, thinkingTokens: 100, responseTokens: 200, ttftMs: 1000, streamingMs: 2000, durationMs: 3000, tpsDurationMs: 2000, tps: 150, tpsMode: 'stream', costUsd: 0.05, timestampMs: 2000 },
    { id: '3', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', status: 'error', inputTokens: 200, cacheReadTokens: 0, outputTokens: 0, costUsd: 0.01, timestampMs: 3000 },
    { id: '4', model: 'Gemini 4 Neon (XHigh)', status: 'success', inputTokens: 100, cacheReadTokens: 0, outputTokens: 50, costUsd: 0.01, timestampMs: 4000 },
    { id: '5', model: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 100, outputTokens: 50, timestampMs: 5000 },
    { id: '6', model: 'Gemini 4 Hydrogen (High)', modelEnum: 1530, responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 100, outputTokens: 50, timestampMs: 6000 }
  ];
  const map = summarizeModelVariants(rows);
  const neon = map.get('gemini-neon');
  assert.ok(neon);
  assert.equal(neon.variantCount, 2);
  assert.equal(neon.totalRequests, 4);
  assert.equal(neon.variants.length, 3);
  assert.equal(neon.variants[0].responseModel, 'gemini-neon-a');
  assert.equal(neon.variants[0].requests, 2);
  assert.equal(neon.variants[0].sharePercent, 50);
  assert.equal(neon.variants[0].routingKind, 'variant');
  assert.equal(neon.variants[0].success, 1);
  assert.equal(neon.variants[0].errors, 1);
  assert.equal(neon.variants[0].avgTps, 150);
  assert.equal(neon.variants[0].avgTpsMode, 'stream');
  assert.equal(neon.variants[1].responseModel, 'gemini-neon');
  assert.equal(neon.variants[1].routingKind, 'matched');
  assert.equal(neon.variants[1].cacheHitPercent, 75);
  assert.equal(neon.variants[1].avgTtftMs, 2000);
  assert.equal(neon.variants[2].unrecorded, true);
  assert.equal(neon.variants[2].requests, 1);

  const hydro = map.get('gemini-hydrogen');
  assert.ok(hydro);
  assert.equal(hydro.variantCount, 2);
  assert.deepEqual(hydro.variants.map(v => v.label).sort(), ['gemini-hydrogen (#1525)', 'gemini-hydrogen (#1530)']);
});

test('summarizeModelVariants uses sustained streams for average and peak, and falls back to whole-request timing', () => {
  const rows = [
    { id: 's1', model: 'Gemini 3.8 Flash (High)', responseModel: 'gemini-3.8-flash', status: 'success', outputTokens: 800, ttftMs: 1000, streamingMs: 4000, durationMs: 5000, tpsDurationMs: 4000, tps: 200, tpsMode: 'stream', timestampMs: 1000 },
    { id: 's2', model: 'Gemini 3.8 Flash (High)', responseModel: 'gemini-3.8-flash', status: 'success', outputTokens: 100, ttftMs: 1800, streamingMs: 200, durationMs: 2000, tpsDurationMs: 2000, tps: 50, tpsMode: 'whole', timestampMs: 2000 },
    { id: 's3', model: 'Gemini 3.8 Flash (High)', responseModel: 'gemini-3.8-flash', status: 'success', outputTokens: 500, ttftMs: 1000, streamingMs: 1000, durationMs: 2000, tpsDurationMs: 1000, tps: 500, tpsMode: 'stream', timestampMs: 2500 },
    { id: 'n1', model: 'Gemini 3.8 Flash (High)', responseModel: 'gemini-3.8-flash-n', status: 'success', outputTokens: 200, ttftMs: 4200, streamingMs: 100, durationMs: 4300, tpsDurationMs: 4300, tps: 46.5, tpsMode: 'whole', timestampMs: 3000 }
  ];
  const flash = summarizeModelVariants(rows).get('gemini-3.8-flash');
  assert.ok(flash);
  const base = flash.variants.find(v => v.responseModel === 'gemini-3.8-flash');
  const fastN = flash.variants.find(v => v.responseModel === 'gemini-3.8-flash-n');
  assert.equal(base.streamAvgTps, 200);
  assert.equal(base.avgTps, 200);
  assert.equal(base.peakTps, 200);
  assert.equal(base.avgTpsMode, 'stream');
  assert.equal(base.streamCount, 1);
  assert.equal(base.wholeCount, 1);
  assert.equal(fastN.streamAvgTps, null);
  assert.equal(fastN.avgTpsMode, 'whole');
  assert.equal(fastN.avgTps, fastN.peakTps);
  assert.equal(fastN.wholeCount, 1);
});

test('nativeSource exposes summarizeModelVariants and all 13 locales translate L2a labels cleanly without middle dots', () => {
  const bundle = nativeSource('https://127.0.0.1:54999', []);
  assert.doesNotThrow(() => new vm.Script(bundle));
  assert.match(bundle, /\bsummarizeModelVariants\b/);

  const keys = [
    'Expand routing variants', 'Collapse routing variants', 'Unrecorded',
    'Historical cache or empty-stream requests without recorded response model',
    'Streaming avg (excl. buffered)', 'Whole-request samples excluded',
    'Whole-request samples only', 'View variant in Requests', 'Clear variant filter'
  ];
  for (const lang of SUPPORTED_LANGUAGES) {
    if (lang === 'zh-CN' || lang === 'zh-TW' || lang === 'en') continue;
    const pack = getLocalePack(lang);
    for (const key of keys) {
      const val = pack?.uiEntries?.[key];
      assert.equal(typeof val, 'string', `missing ${lang} translation for ${key}`);
      assert.ok(val.trim().length > 0, `empty ${lang} translation for ${key}`);
      assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(val), false, `middle dot in ${lang} translation for ${key}`);
    }
  }
  assert.equal(toZhTw('展开路由变体对照 / 流式均速（已隔离短尾缓冲）'), '展開路由變體對照 / 流式均速（已隔離短尾緩衝）');
});

test('Overview Model statistics renders collapsible variant sub-rows, guards keyboard focus, and drills down with exact variant filtering', () => {
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  const componentStates = new Map();
  const componentHookOrder = new Map();
  let activeComponent = 'root';
  let hookIdx = 0;
  let currentHooks = [];
  const trackHook = kind => {
    currentHooks.push(kind);
    return hookIdx++;
  };
  const assertHookOrder = (comp, hooks) => {
    const prev = componentHookOrder.get(comp);
    if (prev) {
      assert.deepEqual(hooks, prev, `Rules of Hooks violation in ${comp}: expected ${prev.length} hooks, got ${hooks.length}`);
    } else {
      componentHookOrder.set(comp, [...hooks]);
    }
  };
  const React = {
    Fragment: Symbol.for('react.fragment'),
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = trackHook('useState');
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect() { trackHook('useEffect'); },
    useLayoutEffect() { trackHook('useLayoutEffect'); },
    useMemo: fn => { trackHook('useMemo'); return fn(); },
    useRef: v => { trackHook('useRef'); return { current: v }; },
    useId: () => { trackHook('useId'); return 'id-l2a'; },
    useSyncExternalStore: (_, get) => { trackHook('useSyncExternalStore'); return get(); }
  };
  const now = Date.now();
  const dashboard = {
    activeAccountEmail: 'alice@example.com',
    accountEmails: ['alice@example.com'],
    fxRate: 7.2,
    requests: [
      { id: 'n1', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon', status: 'success', inputTokens: 1000, cacheReadTokens: 3000, outputTokens: 400, ttftMs: 1500, streamingMs: 2000, durationMs: 3500, tpsDurationMs: 2000, tps: 200, tpsMode: 'stream', costUsd: 0.08, timestampMs: now - 60000, accountEmail: 'alice@example.com' },
      { id: 'n2', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', status: 'success', inputTokens: 500, cacheReadTokens: 2500, outputTokens: 300, ttftMs: 1200, streamingMs: 2000, durationMs: 3200, tpsDurationMs: 2000, tps: 150, tpsMode: 'stream', costUsd: 0.06, timestampMs: now - 30000, accountEmail: 'alice@example.com' },
      { id: 'h1', conversationId: 'c2', model: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 400, cacheReadTokens: 1000, outputTokens: 200, ttftMs: 800, streamingMs: 1000, durationMs: 1800, tpsDurationMs: 1000, tps: 200, tpsMode: 'stream', costUsd: 0.02, timestampMs: now - 15000, accountEmail: 'alice@example.com' },
      { id: 'h2', conversationId: 'c2', model: 'Gemini 4 Hydrogen (Medium)', responseModel: 'gemini-hydrogen', status: 'success', inputTokens: 300, cacheReadTokens: 800, outputTokens: 150, ttftMs: 700, streamingMs: 900, durationMs: 1600, tpsDurationMs: 900, tps: 166, tpsMode: 'stream', costUsd: 0.01, timestampMs: now - 10000, accountEmail: 'alice@example.com' }
    ],
    errors: [],
    days: []
  };
  const ctx = vm.createContext({
    React, URL, Date, Intl, Math, Number, String, Array, Map, Set, Object, JSON, Promise, Error, RegExp, Symbol,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyInitialSettings: { language: 'zh-CN' },
    location: { pathname: '/' },
    document: { nodeType: 9, hidden: false, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [], createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }), Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover', IC: 'popover-trigger', JC: 'popover-content', kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });
  vm.runInContext(i18nCode, ctx);
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects, classifyModelRouting, annotateModelRoutingSwitches, summarizeResponseModels, summarizeModelVariants }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate }; })();`, ctx);
  vm.runInContext(panelsCode, ctx);

  const opts = { enabled: true, language: 'zh-CN', overviewRange: '30d', multiAccount: false, syncSharedQuotaPool: false };
  let currentDashboard = null;
  const panels = ctx.__agyPanels({
    version: '2.20.0-beta.17',
    t: v => ctx.__agyI18n.t(v, opts.language),
    defaults: opts,
    options: () => opts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null,
    account: () => null,
    accountFetchedAt: () => null,
    dashboard: () => currentDashboard,
    proxyStatus: () => null,
    capabilities: () => ({ plan: 'Google AI Ultra', email: 'alice@example.com' }),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }),
    change: () => Promise.resolve(),
    loadDashboard: () => Promise.resolve(currentDashboard),
    loadAccounts: () => Promise.resolve(null),
    loadProxyStatus: () => Promise.resolve(null),
    isRemoteSsh: () => false,
    consumeRequestedTab: () => '',
    consumeRequestedExternalSubagent: () => ''
  });

  const renderChild = node => {
    const prevComp = activeComponent, prevIdx = hookIdx, prevHooks = currentHooks;
    activeComponent = `${prevComp}>${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
    hookIdx = 0;
    currentHooks = [];
    try {
      const out = node.type({ ...node.props, children: node.children });
      assertHookOrder(activeComponent, currentHooks);
      return out;
    } finally { activeComponent = prevComp; hookIdx = prevIdx; currentHooks = prevHooks; }
  };
  const find = (node, id) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const item of node) { const r = find(item, id); if (r) return r; } return null; }
    if (node.props?.['data-testid'] === id) return node;
    if (typeof node.type === 'function') return find(renderChild(node), id);
    for (const v of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement]) {
      const r = find(v, id);
      if (r) return r;
    }
    return null;
  };
  const renderPage = () => {
    activeComponent = 'Page';
    hookIdx = 0;
    currentHooks = [];
    const out = panels.Page();
    assertHookOrder('Page', currentHooks);
    return out;
  };

  // Cold-start render with dashboard === null (skeleton) followed by loaded dashboard must keep identical hook order (React #310)
  let tree = renderPage();
  assert.equal(find(tree, 'agy-model-row-gemini-neon'), null, 'cold render with null dashboard shows skeleton');
  currentDashboard = dashboard;
  tree = renderPage();
  const neonRow = find(tree, 'agy-model-row-gemini-neon');
  const neonToggle = find(tree, 'agy-model-variants-toggle-gemini-neon');
  assert.ok(neonToggle, 'multi-variant model should show variant toggle');
  assert.equal(neonToggle.props['aria-expanded'], false);
  assert.equal(find(tree, 'agy-model-variants-toggle-gemini-hydrogen'), null, 'Hydrogen High+Medium with identical responseModel must NOT show fake toggle');
  assert.equal(find(tree, 'agy-model-variant-row-gemini-neon-0'), null, 'collapsed by default');

  // Keyboard Enter on child button inside parent row must NOT toggle parent row filter
  let parentPrevented = false;
  neonRow.props.onKeyDown({ key: 'Enter', target: { child: true }, currentTarget: neonRow, preventDefault() { parentPrevented = true; } });
  assert.equal(parentPrevented, false);

  let stopped = false;
  neonToggle.props.onClick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);

  tree = renderPage();
  const row0 = find(tree, 'agy-model-variant-row-gemini-neon-0');
  const row1 = find(tree, 'agy-model-variant-row-gemini-neon-1');
  assert.ok(row0 && row1, 'expanding toggle must render both variant rows');
  const drillBtn = find(tree, 'agy-model-variant-drill-gemini-neon-0');
  assert.ok(drillBtn, 'non-unrecorded variant row should expose drill-down button');
  drillBtn.props.onClick({ stopPropagation() {} });
  tree = renderPage();
  const reqTable = find(tree, 'agy-requests-table');
  assert.ok(reqTable, 'clicking variant drill-down should switch to Requests tab');
  assert.ok(find(tree, 'agy-events-chip-variant'), 'variant drill-down must display removable variant filter chip');
  const tbody = reqTable.children.find(c => c?.type === 'tbody');
  assert.equal(tbody.children.length, 1, 'exact variant drill-down for gemini-neon must NOT over-match gemini-neon-a');
});
