import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';
import { summarizeRequests } from '../lib/dashboard.mjs';

const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/;

function createOverviewHarness(accountsData = null, opts = {}, hooks = {}) {
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');

  const componentStates = new Map();
  const componentEffects = new Map();
  const pendingEffects = [];
  let activeComponent = 'root';
  let hookIdx = 0;

  const React = {
    Fragment: Symbol.for('react.fragment'),
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: init => {
      const key = activeComponent;
      if (!componentStates.has(key)) componentStates.set(key, []);
      const states = componentStates.get(key);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect: (fn, deps) => {
      hooks.useEffect?.(fn, deps);
      const key = activeComponent;
      const i = hookIdx++;
      pendingEffects.push({ key, i, fn, deps });
    },
    useLayoutEffect: (fn, deps) => { hooks.useLayoutEffect?.(fn, deps); },
    useMemo: fn => fn(),
    useRef: v => {
      const key = activeComponent;
      if (!componentStates.has(key)) componentStates.set(key, []);
      const states = componentStates.get(key);
      const i = hookIdx++;
      if (!(i in states)) states[i] = { current: v };
      return states[i];
    },
    useId: () => 'id-test',
    useSyncExternalStore: (_, get) => get()
  };

  function flushEffects() {
    const batch = pendingEffects.splice(0);
    for (const { key, i, fn, deps } of batch) {
      if (!componentEffects.has(key)) componentEffects.set(key, []);
      const slots = componentEffects.get(key);
      const prev = slots[i];
      const same = deps && prev?.deps && prev.deps.length === deps.length && deps.every((d, idx) => Object.is(d, prev.deps[idx]));
      if (same) continue;
      prev?.cleanup?.();
      slots[i] = { deps, cleanup: typeof fn === 'function' ? fn() : undefined };
    }
  }

  const doc = {
    nodeType: 9,
    hidden: false,
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, remove() {} }),
    head: { append() {} },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {}
  };

  const lang = opts.language || 'zh-CN';
  const pack = getLocalePack(lang);
  const context = vm.createContext({
    React,
    URL,
    Date,
    Intl,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Object,
    JSON,
    Promise,
    Error,
    RegExp,
    Symbol,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: pack || undefined,
    __agyInitialSettings: { language: lang },
    location: { pathname: '/' },
    document: doc,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover',
    IC: 'popover-trigger',
    JC: 'popover-content',
    kT: 'select',
    lT: 'select-trigger',
    mT: 'select-menu',
    nT: 'select-item'
  });

  vm.runInContext(i18nCode, context);
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate }; })();`, context);
  vm.runInContext(panelsCode, context);

  const currentOpts = {
    enabled: true,
    language: lang,
    overviewRange: '30d',
    titlebarQuickPanel: true,
    multiAccount: false,
    syncSharedQuotaPool: false,
    ...opts
  };

  const panels = context.__agyPanels({
    version: '2.20.0-beta.7',
    t: v => context.__agyI18n.t(v, currentOpts.language),
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => hooks.state ?? { contextWindow: { maxTokens: 200000 } },
    accounts: () => accountsData,
    account: () => hooks.account ?? null,
    accountFetchedAt: () => hooks.accountFetchedAt ?? null,
    dashboard: () => (typeof hooks.dashboard === 'function' ? hooks.dashboard() : (hooks.dashboard ?? null)),
    proxyStatus: () => null,
    capabilities: () => hooks.capabilities ?? { plan: 'Google AI Ultra', planId: 'g1-ultra-tier', email: 'alice@example.com', name: 'Alice' },
    estimates: () => hooks.estimates ?? [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }),
    change: patch => { Object.assign(currentOpts, patch); hooks.onChange?.(patch); return Promise.resolve(); },
    loadDashboard: () => Promise.resolve(typeof hooks.dashboard === 'function' ? hooks.dashboard() : hooks.dashboard),
    loadAccounts: () => Promise.resolve(accountsData),
    loadProxyStatus: () => Promise.resolve(null),
    isRemoteSsh: () => false,
    consumeRequestedTab: () => '',
    consumeRequestedExternalSubagent: () => ''
  });

  function renderChild(node) {
    const prevComp = activeComponent;
    const prevIdx = hookIdx;
    activeComponent = `${prevComp}>${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
    hookIdx = 0;
    try {
      const props = { ...node.props, children: node.children };
      return node.type(props);
    } finally {
      activeComponent = prevComp;
      hookIdx = prevIdx;
    }
  }

  function expand(node) {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(renderChild(node));
    return {
      ...node,
      children: Array.isArray(node.children) ? node.children.map(expand) : expand(node.children)
    };
  }

  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(renderChild(node));
      const children = Array.isArray(node.children) ? node.children : [node.children];
      return [collectText(children), collectText(node.props?.label), collectText(node.props?.rightElement)].filter(Boolean).join(' ');
    }
    return '';
  }

  function find(node, id) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const item of node) { const r = find(item, id); if (r) return r; } return null; }
    if (node.props?.['data-testid'] === id) return node;
    if (typeof node.type === 'function') return find(renderChild(node), id);
    for (const value of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement]) {
      const r = find(value, id);
      if (r) return r;
    }
    return null;
  }

  function findAll(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out); return out; }
    if (pred(node)) out.push(node);
    if (typeof node.type === 'function') return findAll(renderChild(node), pred, out);
    for (const value of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement]) {
      findAll(value, pred, out);
    }
    return out;
  }

  function unmountPrefix(prefix) {
    for (const k of [...componentStates.keys()]) {
      if (k === prefix || k.startsWith(`${prefix}>`)) componentStates.delete(k);
    }
    for (const k of [...componentEffects.keys()]) {
      if (k === prefix || k.startsWith(`${prefix}>`)) {
        for (const slot of componentEffects.get(k) || []) slot?.cleanup?.();
        componentEffects.delete(k);
      }
    }
  }

  const runRender = (name, fn) => {
    activeComponent = name;
    hookIdx = 0;
    pendingEffects.length = 0;
    const out = expand(fn());
    flushEffects();
    return out;
  };

  return {
    renderOverview: (dashboard, extraProps = {}) => runRender('overview', () => panels.Overview({ dashboard, ...extraProps })),
    renderEventTable: (dashboard, errors = false, initialFilter = null) => runRender(errors ? 'errors' : 'requests', () => panels.EventTable({ dashboard, errors, initialFilter })),
    renderPage: () => runRender('page', () => panels.Page()),
    renderQuickPopover: () => runRender('quick', () => panels.QuickPopover()),
    unmountPrefix,
    setOptions: patch => Object.assign(currentOpts, patch),
    collectText,
    find,
    findAll,
    dispose: () => panels.dispose()
  };
}

test('Issue #275 Item 1a: Project & Model cross-filtering, dismissible active filter chips, clear-all, and stale filter reset', () => {
  const day = 86_400_000;
  const now = Date.now();
  const dash = {
    devices: [
      { deviceId: 'dev-1', deviceName: 'Desktop', isLocal: true },
      { deviceId: 'dev-2', deviceName: 'Laptop', isLocal: false }
    ],
    requests: [
      // Today: alpha + neon on dev-1
      { id: 'r1', conversationId: 'c1', projectName: 'alpha', projectPath: '/work/alpha', deviceId: 'dev-1', deviceName: 'Desktop', timestampMs: now - 30_000, model: 'Gemini 4 Neon (High)', inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 500, costUsd: 0.10, status: 'success' },
      // Today: alpha + claude on dev-1
      { id: 'r2', conversationId: 'c1', projectName: 'alpha', projectPath: '/work/alpha', deviceId: 'dev-1', deviceName: 'Desktop', timestampMs: now - 20_000, model: 'Claude Opus 5.5 (High)', inputTokens: 500, cacheReadTokens: 0, outputTokens: 200, costUsd: 0.25, status: 'success' },
      // 10 days ago: beta + neon on dev-2 (NOT in 'today')
      { id: 'r3', conversationId: 'c2', projectName: 'beta', projectPath: '/work/beta', deviceId: 'dev-2', deviceName: 'Laptop', timestampMs: now - 10 * day, model: 'Gemini 4 Neon (Medium)', inputTokens: 4000, cacheReadTokens: 1000, outputTokens: 1000, costUsd: 0.50, status: 'success' }
    ]
  };

  const ui = createOverviewHarness(null, { overviewRange: '30d', language: 'zh-CN' });
  let tree = ui.renderOverview(dash);

  // Initially 3 requests, no active filter chips
  const kpiReqVal = t => ui.collectText(ui.findAll(ui.findAll(t, n => n.props?.className === 'pt-card pt-metric')[0], n => n.props?.className === 'pt-value')[0]).trim();
  assert.equal(kpiReqVal(tree), '3');
  assert.equal(ui.find(tree, 'agy-overview-active-filters'), null);

  // Click project row 0 (beta, highest tokens = 6000) -> filters entire Overview to beta (1 request)
  const projRow0 = ui.find(tree, 'agy-project-row-0');
  assert.equal(projRow0.props['data-project-id'], '/work/beta');
  projRow0.props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(kpiReqVal(tree), '1');
  assert.ok(ui.find(tree, 'agy-overview-chip-project'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-overview-chip-project')).includes('beta'));
  // ProjectUsage still shows both projects so user can toggle/switch easily
  assert.ok(ui.find(tree, 'agy-project-row-1'));
  // Model statistics only shows models used in beta (gemini-neon, NOT claude-opus-5-5)
  assert.ok(ui.find(tree, 'agy-model-row-gemini-neon'));
  assert.equal(ui.find(tree, 'agy-model-row-claude-opus-5-5'), null);

  // Clicking same project row again toggles it off -> back to 3 requests
  ui.find(tree, 'agy-project-row-0').props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(kpiReqVal(tree), '3');
  assert.equal(ui.find(tree, 'agy-overview-chip-project'), null);

  // Click model row 'gemini-neon' -> filters Overview to 2 requests, dims claude row, shows chip
  ui.find(tree, 'agy-model-row-gemini-neon').props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(kpiReqVal(tree), '2');
  assert.equal(ui.find(tree, 'agy-model-row-gemini-neon').props['data-selected'], 'true');
  assert.equal(ui.find(tree, 'agy-model-row-claude-opus-5-5').props['data-dim'], 'true');
  assert.ok(ui.find(tree, 'agy-overview-chip-model'));

  // Combine with project filter '/work/beta' + device filter 'dev-2' -> 1 request + Clear All button
  ui.find(tree, 'agy-project-row-0').props.onClick();
  tree = ui.renderOverview(dash);
  ui.find(tree, 'agy-device-distribution-row-dev-2').props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(kpiReqVal(tree), '1');
  assert.ok(ui.find(tree, 'agy-overview-chip-device'));
  assert.ok(ui.find(tree, 'agy-overview-chip-project'));
  assert.ok(ui.find(tree, 'agy-overview-chip-model'));
  assert.ok(ui.find(tree, 'agy-overview-chips-clear-all'));

  // Clear device chip alone -> device returns to all while project + model remain
  ui.find(tree, 'agy-overview-chip-device-clear').props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(ui.find(tree, 'agy-overview-chip-device'), null);
  assert.ok(ui.find(tree, 'agy-overview-chip-project'));
  assert.ok(ui.find(tree, 'agy-overview-chip-model'));

  // Stale filter reset: switch range from 30d to 'today' where '/work/beta' does NOT exist!
  ui.find(tree, 'agy-range-today').props.onClick();
  tree = ui.renderOverview(dash);
  // beta is stale in 'today' -> cleared automatically; gemini-neon STILL exists in 'today' (r1)!
  assert.equal(ui.find(tree, 'agy-overview-chip-project'), null);
  assert.ok(ui.find(tree, 'agy-overview-chip-model'));
  assert.equal(kpiReqVal(tree), '1');

  // Switch back to 30d, filter by claude + alpha, then clear-all
  ui.find(tree, 'agy-range-30d').props.onClick();
  tree = ui.renderOverview(dash);
  ui.find(tree, 'agy-model-row-claude-opus-5-5').props.onClick();
  tree = ui.renderOverview(dash);
  ui.find(tree, 'agy-project-row-0').props.onClick();
  tree = ui.renderOverview(dash);
  assert.ok(ui.find(tree, 'agy-overview-chips-clear-all'));
  ui.find(tree, 'agy-overview-chips-clear-all').props.onClick();
  tree = ui.renderOverview(dash);
  assert.equal(ui.find(tree, 'agy-overview-active-filters'), null);
  assert.equal(kpiReqVal(tree), '3');

  // Zero forbidden middle dots anywhere
  assert.equal(FORBIDDEN_DOTS.test(ui.collectText(tree)), false);
  ui.dispose();
});

test('Issue #275 Item 1b & 1c: One-click drill-down (Model, Project, Errors) and Overview filter state persistence across tab switches in Page & QuickPopover', () => {
  const now = Date.now();
  const accountsData = {
    activeId: 'a1',
    accounts: [
      { id: 'a1', email: 'alice@example.com', alias: 'Alice' },
      { id: 'a2', email: 'bob@example.com', alias: 'Bob' }
    ]
  };
  const dash = {
    activeAccountEmail: 'alice@example.com',
    accountEmails: ['alice@example.com', 'bob@example.com'],
    devices: [
      { deviceId: 'dev-1', deviceName: 'WorkMac', isLocal: true },
      { deviceId: 'dev-2', deviceName: 'HomePC', isLocal: false }
    ],
    requests: [
      { id: 'r1', conversationId: 'c1', projectName: 'alpha', projectPath: '/work/alpha', accountEmail: 'alice@example.com', deviceId: 'dev-1', deviceName: 'WorkMac', timestampMs: now - 60_000, model: 'Gemini 4 Neon (High)', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 200, costUsd: 0.05, status: 'success' },
      { id: 'r2', conversationId: 'c2', projectName: 'alpha', projectPath: '/work/alpha', accountEmail: 'alice@example.com', deviceId: 'dev-1', deviceName: 'WorkMac', timestampMs: now - 40_000, model: 'Gemini 4 Neon (Medium)', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 200, costUsd: 0.05, status: 'success' },
      { id: 'r3', conversationId: 'c3', projectName: 'beta', projectPath: '/work/beta', accountEmail: 'alice@example.com', deviceId: 'dev-1', deviceName: 'WorkMac', timestampMs: now - 30_000, model: 'Claude Opus 5.5 (High)', inputTokens: 500, cacheReadTokens: 0, outputTokens: 100, costUsd: 0.10, status: 'error', error: '503 overloaded' },
      { id: 'r4', conversationId: 'c4', projectName: 'gamma', projectPath: '/work/gamma', accountEmail: 'bob@example.com', deviceId: 'dev-2', deviceName: 'HomePC', timestampMs: now - 10_000, model: 'Gemini 4 Neon (High)', inputTokens: 800, cacheReadTokens: 0, outputTokens: 100, costUsd: 0.04, status: 'success' }
    ],
    errors: [
      { id: 'r3', conversationId: 'c3', projectName: 'beta', projectPath: '/work/beta', accountEmail: 'alice@example.com', deviceId: 'dev-1', deviceName: 'WorkMac', timestampMs: now - 30_000, model: 'Claude Opus 5.5 (High)', status: 'error', error: '503 overloaded' }
    ]
  };

  // Test in Page
  const ui = createOverviewHarness(accountsData, { overviewRange: 'today', language: 'en', multiAccount: true }, { dashboard: dash });
  let tree = ui.renderPage();

  // Switch Overview to 'all' accounts, 'custom' range, heatmap metric 'cost', filter by project '/work/alpha'
  ui.find(tree, 'agy-overview-account-filter-all').props.onClick();
  tree = ui.renderPage();
  ui.find(tree, 'agy-range-custom').props.onClick();
  tree = ui.renderPage();
  const heatCard = ui.findAll(tree, n => n.type === 'section' && ui.collectText(n).includes('Usage heatmap'))[0];
  const heatCostTab = ui.findAll(heatCard, n => n.type === 'button' && ui.collectText(n).trim() === 'Cost')[0];
  heatCostTab.props.onClick();
  tree = ui.renderPage();

  // Drill down from Model row 'gemini-neon' (which has BOTH High & Medium variants!) -> lands on Requests tab with modelGroup chip matching all 3 Neon rows
  ui.find(tree, 'agy-model-drill-gemini-neon').props.onClick({ stopPropagation() {} });
  // Simulate React unmount of Overview child hooks when switching tab
  ui.unmountPrefix('page>Overview:');
  tree = ui.renderPage();
  assert.ok(ui.find(tree, 'agy-requests-table'));
  assert.ok(ui.find(tree, 'agy-events-chip-model'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-events-chip-model')).includes('gemini-neon'));
  const reqRows = ui.findAll(tree, n => n.type === 'tr' && typeof n.props?.key === 'string' && n.props.key.startsWith('req:'));
  assert.equal(reqRows.length, 3, 'Matches all Gemini 4 Neon variants across all accounts');
  assert.equal(ui.collectText(ui.find(tree, 'agy-requests-table')).includes('Claude Opus'), false);

  // Switch back to Overview -> ALL state (custom range, All accounts, heatmap cost tab) is PRESERVED even after Overview unmounted!
  ui.find(tree, 'agy-tab-overview').props.onClick();
  tree = ui.renderPage();
  assert.equal(ui.find(tree, 'agy-range-custom').props.selected, true);
  assert.equal(ui.find(tree, 'agy-overview-account-filter-all').props.selected, true);
  const heatCardAfter = ui.findAll(tree, n => n.type === 'section' && ui.collectText(n).includes('Usage heatmap'))[0];
  const heatCostTabAfter = ui.findAll(heatCardAfter, n => n.type === 'button' && ui.collectText(n).trim() === 'Cost')[0];
  assert.equal(heatCostTabAfter.props['aria-current'], 'page');

  // Switch back to 'today' so we can test Project drill-down & Errors drill-down cleanly
  ui.find(tree, 'agy-range-today').props.onClick();
  tree = ui.renderPage();

  // Drill down from Project row 0 (alpha) -> lands on Requests with agy-events-chip-project and ONLY alpha's 2 rows
  const alphaRow = ui.findAll(tree, n => n.props?.['data-project-id'] === '/work/alpha')[0];
  const alphaDrill = ui.findAll(alphaRow, n => typeof n.props?.['data-testid'] === 'string' && n.props['data-testid'].startsWith('agy-project-drill-'))[0];
  alphaDrill.props.onClick({ stopPropagation() {} });
  ui.unmountPrefix('page>Overview:');
  tree = ui.renderPage();
  assert.ok(ui.find(tree, 'agy-events-chip-project'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-events-chip-project')).includes('alpha'));
  assert.equal(ui.findAll(tree, n => n.type === 'tr' && typeof n.props?.key === 'string' && n.props.key.startsWith('req:')).length, 2);

  // Clear project chip -> all 4 requests shown
  ui.find(tree, 'agy-events-chip-project-clear').props.onClick();
  tree = ui.renderPage();
  assert.equal(ui.findAll(tree, n => n.type === 'tr' && typeof n.props?.key === 'string' && n.props.key.startsWith('req:')).length, 4);

  // Return to Overview and click top Errors drill-down trigger -> lands on Errors tab with matching error row
  ui.find(tree, 'agy-tab-overview').props.onClick();
  tree = ui.renderPage();
  const errDrill = ui.find(tree, 'agy-overview-errors-drill');
  assert.ok(errDrill);
  errDrill.props.onClick();
  tree = ui.renderPage();
  assert.ok(ui.find(tree, 'agy-errors-table'));
  assert.ok(ui.collectText(ui.find(tree, 'agy-errors-table')).includes('503 overloaded'));

  // Test QuickPopover preserves Overview filter state across tab switches and supports drill-down
  const qUi = createOverviewHarness(accountsData, { overviewRange: 'today', language: 'en', multiAccount: true }, { dashboard: dash });
  let qTree = qUi.renderQuickPopover();
  // Open QuickPopover first
  qUi.find(qTree, 'agy-titlebar-quick-trigger').props.onClick();
  qTree = qUi.renderQuickPopover();
  qUi.find(qTree, 'agy-model-row-gemini-neon').props.onClick();
  qTree = qUi.renderQuickPopover();
  assert.ok(qUi.find(qTree, 'agy-overview-chip-model'));
  qUi.find(qTree, 'agy-quick-tab-settings').props.onClick();
  qUi.unmountPrefix('quick>Overview:');
  qTree = qUi.renderQuickPopover();
  qUi.find(qTree, 'agy-quick-tab-overview').props.onClick();
  qTree = qUi.renderQuickPopover();
  assert.ok(qUi.find(qTree, 'agy-overview-chip-model'), 'QuickPopover preserves modelFilter across tab switches');
  qUi.find(qTree, 'agy-overview-drill-requests').props.onClick();
  qTree = qUi.renderQuickPopover();
  assert.ok(qUi.find(qTree, 'agy-requests-table'));
  assert.ok(qUi.find(qTree, 'agy-events-chip-model'));

  ui.dispose();
  qUi.dispose();
});

test('Issue #275 Item 2: Model statistics TTFT P50/P90 sub-second tooltip and Token breakdown tooltip (with optional Thinking tokens)', () => {
  const now = Date.now();
  const requests = [
    // Model A: 3 genuine sub-second/second samples + 1 buffered tail excluded + thinking tokens
    { id: 'a1', timestampMs: now - 5000, model: 'Gemini 4 Neon (High)', inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 800, thinkingTokens: 300, ttftMs: 420, streamingMs: 1200, durationMs: 1620, costUsd: 0.02, status: 'success' },
    { id: 'a2', timestampMs: now - 4000, model: 'Gemini 4 Neon (High)', inputTokens: 1500, cacheReadTokens: 3500, outputTokens: 900, thinkingTokens: 450, ttftMs: 850, streamingMs: 1400, durationMs: 2250, costUsd: 0.03, status: 'success' },
    { id: 'a3', timestampMs: now - 3000, model: 'Gemini 4 Neon (High)', inputTokens: 2000, cacheReadTokens: 3000, outputTokens: 700, thinkingTokens: 250, ttftMs: 1650, streamingMs: 1100, durationMs: 2750, costUsd: 0.02, status: 'success' },
    { id: 'a4-buf', timestampMs: now - 2500, model: 'Gemini 4 Neon (High)', inputTokens: 500, cacheReadTokens: 0, outputTokens: 1200, thinkingTokens: 0, ttftMs: 19000, streamingMs: 100, durationMs: 19100, costUsd: 0.01, status: 'success' },
    // Model B: all buffered samples, 0 thinking tokens
    { id: 'b1', timestampMs: now - 2000, model: 'Claude Opus 5.5 (High)', inputTokens: 2000, cacheReadTokens: 1000, outputTokens: 1000, thinkingTokens: 0, ttftMs: 12450, streamingMs: 100, durationMs: 12550, costUsd: 0.15, status: 'success' }
  ];

  // Verify summarizeRequests aggregates thinkingTokens without double counting in tokens
  const summary = summarizeRequests(requests, { start: now - 10_000, end: now + 1000 });
  const neonStat = summary.models.find(m => m.id === 'gemini-neon');
  assert.equal(neonStat.thinkingTokens, 1000);
  assert.equal(neonStat.tokens, 5000 + 10500 + 3600);
  assert.equal(neonStat.ttftCount, 3);
  assert.equal(neonStat.genuineTtftCount, 3);
  assert.equal(neonStat.bufferedTtftCount, 1);

  // Render in English
  const enUi = createOverviewHarness(null, { overviewRange: 'today', language: 'en' });
  const enTree = enUi.renderOverview({ requests });
  const neonRow = enUi.find(enTree, 'agy-model-row-gemini-neon');
  const neonTtft = enUi.find(neonRow, 'agy-model-avg-ttft');
  const neonTok = enUi.find(neonRow, 'agy-model-tokens');
  // Compact cell text remains x.xs for backwards compatibility
  assert.equal(enUi.collectText(neonTtft).trim(), '1.0s');
  const neonTtftTip = neonTtft.props['data-pt-tip'];
  assert.ok(neonTtftTip.includes('Avg: 973ms'), `Got: ${neonTtftTip}`);
  assert.ok(neonTtftTip.includes('P50: 850ms / P90: 1.49s'), `Got: ${neonTtftTip}`);
  assert.ok(neonTtftTip.includes('Samples: 3 (buffered excluded: 1)'), `Got: ${neonTtftTip}`);
  assert.equal(FORBIDDEN_DOTS.test(neonTtftTip), false);

  const neonTokTip = neonTok.props['data-pt-tip'];
  assert.ok(neonTokTip.includes('Uncached input: 5K'), `Got: ${neonTokTip}`);
  assert.ok(neonTokTip.includes('Cache read: 10.5K'), `Got: ${neonTokTip}`);
  assert.ok(neonTokTip.includes('Output: 3.6K'), `Got: ${neonTokTip}`);
  assert.ok(neonTokTip.includes('Thinking tokens: 1K'), `Got: ${neonTokTip}`);
  assert.equal(FORBIDDEN_DOTS.test(neonTokTip), false);

  // Model B: buffered-only note and NO Thinking line when thinkingTokens === 0
  const claudeRow = enUi.find(enTree, 'agy-model-row-claude-opus-5-5');
  const claudeTtftTip = enUi.find(claudeRow, 'agy-model-avg-ttft').props['data-pt-tip'];
  assert.ok(claudeTtftTip.includes('Avg: 12.45s'), `Got: ${claudeTtftTip}`);
  assert.ok(claudeTtftTip.includes('buffered only'), `Got: ${claudeTtftTip}`);
  const claudeTokTip = enUi.find(claudeRow, 'agy-model-tokens').props['data-pt-tip'];
  assert.ok(claudeTokTip.includes('Uncached input: 2K'));
  assert.equal(claudeTokTip.includes('Thinking'), false);

  // Render in zh-CN
  const zhUi = createOverviewHarness(null, { overviewRange: 'today', language: 'zh-CN' });
  const zhTree = zhUi.renderOverview({ requests });
  const zhNeonRow = zhUi.find(zhTree, 'agy-model-row-gemini-neon');
  const zhTtftTip = zhUi.find(zhNeonRow, 'agy-model-avg-ttft').props['data-pt-tip'];
  const zhTokTip = zhUi.find(zhNeonRow, 'agy-model-tokens').props['data-pt-tip'];
  assert.ok(zhTtftTip.includes('平均: 973ms'));
  assert.ok(zhTtftTip.includes('已排除短尾缓冲: 1'));
  assert.ok(zhTokTip.includes('未缓存输入: 5K'));
  assert.ok(zhTokTip.includes('思考 Token: 1K'));
  assert.equal(FORBIDDEN_DOTS.test(zhTtftTip + zhTokTip), false);

  enUi.dispose();
  zhUi.dispose();
});

test('Issue #275 UI polish: Original 371-cell Heatmap restored & Usage/Device distributions split into 2 compact side-by-side cards', () => {
  const day = 86_400_000;
  const now = Date.now();
  const sampleReq = (ts, extra = {}) => ({
    id: `r-${ts}`, timestampMs: ts, model: 'Gemini 4 Neon',
    inputTokens: 500, cacheReadTokens: 0, outputTokens: 100, costUsd: 0.05, status: 'success',
    ...extra
  });

  // 1. Original 371-cell 7-row Heatmap preserved for <365d ranges (no compact/hourly hacks, no legend)
  {
    const ui = createOverviewHarness(null, { overviewRange: 'today', language: 'zh-CN' });
    const tree = ui.renderOverview({ requests: [sampleReq(now - 10_000)] });
    const grid = ui.find(tree, 'agy-usage-heatmap');
    assert.equal(grid.props.className, 'pt-heat-grid');
    assert.equal(ui.findAll(grid, n => n.props?.className === 'pt-heat-cell').length, 371);
    assert.equal(ui.find(tree, 'agy-heatmap-legend'), null);
    ui.dispose();
  }

  // 2. Usage distribution splits into 2 independent cards (Token distribution + Cost distribution) inside pt-grid2
  {
    const ui = createOverviewHarness(null, { overviewRange: 'today', language: 'zh-CN' });
    let tree = ui.renderOverview({
      requests: [
        sampleReq(now - 5000, { id: 'm1', model: 'Gemini 4 Neon', inputTokens: 900, outputTokens: 100, costUsd: 0.09 }),
        sampleReq(now - 4000, { id: 'm2', model: 'Gemini 4 Hydrogen', inputTokens: 100, outputTokens: 0, costUsd: 0.01 })
      ]
    });
    const dist = ui.find(tree, 'agy-usage-distribution');
    assert.ok(dist.props.className.includes('pt-grid2'));
    const cards = ui.findAll(dist, n => n.type === 'section' && n.props?.className === 'pt-card');
    assert.equal(cards.length, 2);
    assert.ok(ui.collectText(cards[0]).includes('Token 分布'));
    assert.ok(ui.collectText(cards[1]).includes('费用分布'));
    assert.ok(ui.find(cards[0], 'agy-usage-donut'));
    assert.ok(ui.find(cards[1], 'agy-cost-donut'));
    const tokenLegend = ui.find(cards[0], 'agy-distribution-legend');
    const costLegend = ui.find(cards[1], 'agy-distribution-cost-legend');
    assert.ok(tokenLegend && costLegend);
    assert.ok(ui.collectText(tokenLegend).includes('90.9%'));
    assert.ok(ui.collectText(costLegend).includes('90.0%'));

    // Clicking a row in the Cost distribution card also cross-filters Overview by model
    const costRows = ui.findAll(costLegend, n => n.props?.role === 'button');
    assert.equal(costRows.length, 2);
    costRows[1].props.onClick();
    tree = ui.renderOverview({
      requests: [
        sampleReq(now - 5000, { id: 'm1', model: 'Gemini 4 Neon', inputTokens: 900, outputTokens: 100, costUsd: 0.09 }),
        sampleReq(now - 4000, { id: 'm2', model: 'Gemini 4 Hydrogen', inputTokens: 100, outputTokens: 0, costUsd: 0.01 })
      ]
    });
    assert.ok(ui.find(tree, 'agy-overview-chip-model'));
    ui.dispose();
  }

  // 3. Unpriced models keep Token distribution legend intact while Cost card shows clean No pricing data message
  {
    const ui = createOverviewHarness(null, { overviewRange: 'today', language: 'en' });
    const tree = ui.renderOverview({
      requests: [sampleReq(now - 5000, { id: 'u1', model: 'Custom Unpriced', costUsd: null })]
    });
    const dist = ui.find(tree, 'agy-usage-distribution');
    assert.ok(ui.find(dist, 'agy-distribution-legend'));
    assert.equal(ui.find(dist, 'agy-distribution-cost-legend'), null);
    assert.ok(ui.collectText(dist).includes('No pricing data'));
    ui.dispose();
  }

  // 4. Device distribution also splits cleanly into 2 compact cards
  {
    const ui = createOverviewHarness(null, { overviewRange: 'today', language: 'zh-CN' });
    const tree = ui.renderOverview({
      devices: [
        { deviceId: 'dev-1', deviceName: 'Desktop', isLocal: true },
        { deviceId: 'dev-2', deviceName: 'Laptop', isLocal: false }
      ],
      requests: [
        sampleReq(now - 5000, { id: 'd1', deviceId: 'dev-1', deviceName: 'Desktop' }),
        sampleReq(now - 4000, { id: 'd2', deviceId: 'dev-2', deviceName: 'Laptop', isRemotePeer: true })
      ]
    });
    const devDist = ui.find(tree, 'agy-device-distribution');
    assert.ok(devDist.props.className.includes('pt-grid2'));
    const devCards = ui.findAll(devDist, n => n.type === 'section' && n.props?.className === 'pt-card');
    assert.equal(devCards.length, 2);
    assert.ok(ui.collectText(devCards[0]).includes('设备 Token 分布'));
    assert.ok(ui.collectText(devCards[1]).includes('设备费用分布'));
    assert.ok(ui.find(devCards[0], 'agy-device-distribution-row-dev-2'));
    assert.ok(ui.find(devCards[1], 'agy-device-distribution-cost-row-dev-2'));
    ui.dispose();
  }
});

test('Issue #275 Item 4: Unpriced coverage hint (shown only when priced < total) & multi-account non-shared-pool weekly source note', () => {
  const now = Date.now();

  // 1. Partial unpriced -> shows coverage hint; 100% priced -> hides hint
  {
    const ui = createOverviewHarness(null, { overviewRange: 'today', language: 'zh-CN' });
    const partialTree = ui.renderOverview({
      requests: [
        { id: 'p1', timestampMs: now - 5000, model: 'Gemini 4 Neon', inputTokens: 1000, outputTokens: 200, costUsd: 0.05, status: 'success' },
        { id: 'u1', timestampMs: now - 4000, model: 'Custom Unpriced', inputTokens: 1000, outputTokens: 200, costUsd: null, status: 'success' }
      ]
    });
    const hint = ui.find(partialTree, 'agy-overview-unpriced-hint');
    assert.ok(hint);
    assert.equal(ui.collectText(hint).trim(), '已定价 1 / 2 次请求');
    assert.equal(FORBIDDEN_DOTS.test(hint.props['data-pt-tip']), false);

    // 100% priced -> hint omitted (zero noise)
    const fullTree = ui.renderOverview({
      requests: [
        { id: 'p1', timestampMs: now - 5000, model: 'Gemini 4 Neon', inputTokens: 1000, outputTokens: 200, costUsd: 0.05, status: 'success' }
      ]
    });
    assert.equal(ui.find(fullTree, 'agy-overview-unpriced-hint'), null);
    ui.dispose();

    // English wording check
    const enUi = createOverviewHarness(null, { overviewRange: 'today', language: 'en' });
    const enPartial = enUi.renderOverview({
      requests: [
        { id: 'u1', timestampMs: now - 4000, model: 'Custom Unpriced', inputTokens: 1000, outputTokens: 200, costUsd: null, status: 'success' }
      ]
    });
    assert.equal(enUi.collectText(enUi.find(enPartial, 'agy-overview-unpriced-hint')).trim(), 'Priced 0 / 1 requests');
    enUi.dispose();
  }

  // 2. Multi-account non-shared-pool weekly window source note
  {
    const accountsData = {
      activeId: 'a1',
      accounts: [
        { id: 'a1', email: 'alice@example.com', alias: 'Alice' },
        { id: 'a2', email: 'bob@example.com', alias: 'Bob' }
      ]
    };
    const multiDash = {
      activeAccountEmail: 'alice@example.com',
      accountEmails: ['alice@example.com', 'bob@example.com'],
      requests: [
        { id: 'r1', timestampMs: now - 5000, model: 'Gemini 4 Neon', inputTokens: 100, outputTokens: 50, costUsd: 0.01, status: 'success', accountEmail: 'alice@example.com' },
        { id: 'r2', timestampMs: now - 4000, model: 'Gemini 4 Neon', inputTokens: 100, outputTokens: 50, costUsd: 0.01, status: 'success', accountEmail: 'bob@example.com' }
      ]
    };

    const ui = createOverviewHarness(accountsData, { overviewRange: 'weeklyQuota', language: 'en', multiAccount: true, syncSharedQuotaPool: false });
    let tree = ui.renderOverview(multiDash);
    // Defaults to active account (alice@example.com) -> note hidden
    assert.equal(ui.find(tree, 'agy-weekly-source-note'), null);

    // Switch to 'All accounts' while syncSharedQuotaPool is OFF & preset is weeklyQuota -> note SHOWN!
    ui.find(tree, 'agy-overview-account-filter-all').props.onClick();
    tree = ui.renderOverview(multiDash);
    const note = ui.find(tree, 'agy-weekly-source-note');
    assert.ok(note);
    assert.equal(ui.collectText(note).trim(), 'Weekly window follows active account');
    assert.ok(note.props['data-pt-tip'].includes('alice@example.com'));
    assert.equal(FORBIDDEN_DOTS.test(note.props['data-pt-tip']), false);

    // Switch range to 'today' -> note hidden
    ui.find(tree, 'agy-range-today').props.onClick();
    tree = ui.renderOverview(multiDash);
    assert.equal(ui.find(tree, 'agy-weekly-source-note'), null);

    // Switch back to weeklyQuota and enable syncSharedQuotaPool -> note hidden
    ui.find(tree, 'agy-range-weeklyQuota').props.onClick();
    ui.setOptions({ syncSharedQuotaPool: true });
    tree = ui.renderOverview(multiDash);
    assert.equal(ui.find(tree, 'agy-weekly-source-note'), null);
    ui.dispose();
  }
});

test('Issue #275 13-language localization parity (all new static strings, Priced X/Y pattern, and Less/More) with zero forbidden middle dots', () => {
  const i18nSrc = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  const pairs = [
    ['清除设备筛选', 'Clear device filter'],
    ['清除项目筛选', 'Clear project filter'],
    ['清除模型筛选', 'Clear model filter'],
    ['查看错误事件', 'View error events'],
    ['在请求事件中查看', 'View in Requests'],
    ['查看筛选请求', 'View filtered requests'],
    ['点击按此模型筛选概览', 'Click to filter overview by this model'],
    ['平均', 'Avg'],
    ['样本', 'Samples'],
    ['仅短尾缓冲', 'buffered only'],
    ['已排除短尾缓冲', 'buffered excluded'],
    ['短尾缓冲样本', 'Buffered samples'],
    ['未缓存输入', 'Uncached input'],
    ['未定价模型的请求不计入费用总计', 'Requests from unpriced models are excluded from total cost'],
    ['周周期按当前主账号计算', 'Weekly window follows active account'],
    ['未开启共享额度池，全部账号按当前主账号的周限额重置周期统计', 'Shared quota pool is off; all accounts use the active account weekly reset cycle'],
    ['Token 分布', 'Token distribution'],
    ['费用分布', 'Cost distribution'],
    ['设备 Token 分布', 'Device token distribution'],
    ['设备费用分布', 'Device cost distribution']
  ];

  const doc = { nodeType: 9, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  const ctx = vm.createContext({ document: doc, NodeFilter: { SHOW_TEXT: 4 }, MutationObserver: class { observe() {} disconnect() {} }, __agyToZhTw: toZhTw });
  vm.runInContext(i18nSrc, ctx);
  const { uiText, t } = ctx.__agyI18n;

  for (const lang of SUPPORTED_LANGUAGES) {
    const pack = getLocalePack(lang);
    ctx.__agyLocalePack = pack || undefined;

    // Less / More must work in all 13 languages
    const lessVal = t('少', lang);
    const moreVal = t('多', lang);
    assert.ok(lessVal && lessVal.trim(), `${lang}: Less missing`);
    assert.ok(moreVal && moreVal.trim(), `${lang}: More missing`);
    assert.equal(FORBIDDEN_DOTS.test(lessVal + moreVal), false, `${lang}: forbidden dot in Less/More`);

    // Priced X / Y requests dynamic pattern must localize in all 13 languages
    const pricedVal = uiText('已定价 3 / 5 次请求', 'Priced 3 / 5 requests', lang);
    assert.ok(pricedVal.includes('3') && pricedVal.includes('5'), `${lang}: Priced pattern missing counts: ${pricedVal}`);
    assert.equal(FORBIDDEN_DOTS.test(pricedVal), false, `${lang}: forbidden dot in Priced pattern: ${pricedVal}`);
    if (lang !== 'en') assert.notEqual(pricedVal, 'Priced 3 / 5 requests', `${lang}: untranslated Priced pattern`);

    for (const [zh, en] of pairs) {
      const rendered = uiText(zh, en, lang);
      assert.ok(rendered && rendered.trim(), `${lang}: missing translation for ${en}`);
      assert.equal(FORBIDDEN_DOTS.test(rendered), false, `${lang}: forbidden dot in ${en} -> ${rendered}`);
      if (lang === 'zh-CN') assert.equal(rendered, zh);
      else if (lang === 'zh-TW') assert.equal(rendered, toZhTw(zh));
      else if (lang === 'en') assert.equal(rendered, en);
      else assert.equal(rendered, pack.uiEntries[en], `${lang}: uiEntries mismatch for ${en}`);
    }
  }
});

test('ProjectUsage calls useState hooks before checking D.summarizeProjects availability', () => {
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');

  const hookCounts = [];
  let activeComp = 'root';
  let hookIdx = 0;
  const states = new Map();
  const React = {
    Fragment: Symbol.for('react.fragment'),
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: init => {
      if (activeComp === 'ProjectUsage') hookCounts[hookCounts.length - 1] += 1;
      const list = states.get(activeComp) || [];
      const i = hookIdx++;
      if (!(i in list)) list[i] = typeof init === 'function' ? init() : init;
      states.set(activeComp, list);
      return [list[i], v => { list[i] = typeof v === 'function' ? v(list[i]) : v; }];
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useId: () => 'id-pu',
    useSyncExternalStore: (_, get) => get()
  };

  const ctx = vm.createContext({
    React, URL, Date, Intl, Math, Number, String, Array, Map, Set, Object, JSON, Promise, Error, RegExp, Symbol,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: getLocalePack('en') || undefined,
    __agyInitialSettings: { language: 'en' },
    location: { pathname: '/' },
    document: { nodeType: 9, hidden: false, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [], createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }), Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover', IC: 'popover-trigger', JC: 'popover-content', kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });

  vm.runInContext(i18nCode, ctx);
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, distributionProjects }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate }; })();`, ctx);
  vm.runInContext(panelsCode, ctx);

  const opts = { enabled: true, language: 'en', overviewRange: '30d', titlebarQuickPanel: true, multiAccount: false, syncSharedQuotaPool: false };
  const panels = ctx.__agyPanels({
    version: '2.20.0-beta.17',
    t: v => ctx.__agyI18n.t(v, 'en'),
    defaults: opts, options: () => opts, settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null, account: () => null, accountFetchedAt: () => null,
    dashboard: () => null, proxyStatus: () => null,
    capabilities: () => ({ email: 'alice@example.com' }),
    estimates: () => [], subscribe: () => () => {}, revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }), change: () => Promise.resolve(),
    loadDashboard: () => Promise.resolve(null), loadAccounts: () => Promise.resolve(null),
    loadProxyStatus: () => Promise.resolve(null), isRemoteSsh: () => false,
    consumeRequestedTab: () => '', consumeRequestedExternalSubagent: () => ''
  });

  const now = Date.now();
  const dash = {
    activeAccountEmail: 'alice@example.com',
    requests: [{ timestampMs: now - 1000, model: 'gemini-neon', inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, status: 'success', projectPath: '/work/alpha', projectName: 'alpha' }],
    errors: []
  };

  const renderTree = node => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderTree);
    if (typeof node.type === 'function') {
      const prevComp = activeComp, prevIdx = hookIdx;
      activeComp = node.type.name || 'anon';
      hookIdx = 0;
      if (activeComp === 'ProjectUsage') hookCounts.push(0);
      try { return renderTree(node.type({ ...node.props, children: node.children })); }
      finally { activeComp = prevComp; hookIdx = prevIdx; }
    }
    return { ...node, children: Array.isArray(node.children) ? node.children.map(renderTree) : renderTree(node.children) };
  };

  renderTree(panels.Overview({ dashboard: dash }));
  ctx.__agyDashboard.summarizeProjects = ctx.summarizeProjects;
  renderTree(panels.Overview({ dashboard: dash }));

  assert.deepEqual(hookCounts, [3, 3]);
});
