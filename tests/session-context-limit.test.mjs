import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const packLanguages = SUPPORTED_LANGUAGES.filter(l => !['zh-CN', 'zh-TW', 'en'].includes(l));

const clientSource = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');
const uiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/u;

function createClientHarness({ activePath = '/c/conv-a' } = {}) {
  const sentPayloads = [];
  const fakeService = {
    forkConversation() {},
    async sendUserCascadeMessage(payload) {
      sentPayloads.push(payload);
      return { ok: true };
    }
  };
  const fiberNode = {
    tag: 10,
    memoizedProps: { value: fakeService },
    return: null
  };
  const sourceEl = { __reactFiber$test: fiberNode, isConnected: true };
  const origResolve = (...args) => ({ checkpointConfig: { maxTokenLimit: 1000000, tokenThreshold: 1000000 }, _args: args });
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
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
    location: { pathname: activePath },
    document: {
      querySelector: () => sourceEl,
      querySelectorAll: () => [sourceEl]
    },
    B: { createElement: () => ({}) },
    I: {
      CascadeConfigSchema: 'CascadeConfig',
      CheckpointConfigSchema: 'CheckpointConfig',
      CascadePlannerConfigSchema: 'PlannerConfig',
      PromptSectionCustomizationConfigSchema: 'PromptSectionCustomization',
      PromptSectionSchema: 'PromptSection'
    },
    tc: (_schema, base) => ({ ...(base || {}), checkpointConfig: base?.checkpointConfig ? { ...base.checkpointConfig } : undefined }),
    Wb: (_schema, data) => ({ ...(data || {}) }),
    sjc: origResolve
  });
  ctx.globalThis = ctx;
  vm.runInContext(clientSource, ctx);
  return { ctx, adapter: ctx.__agyNativeAdapter, fakeService, sentPayloads, origResolve };
}

test('Issue #417 native-client: per-session context limits override only matching cascadeId and never leak into background/Swarm calls', async () => {
  const { ctx, adapter, fakeService, sentPayloads, origResolve } = createClientHarness({ activePath: '/c/conv-a' });

  // Global = 256K, conv-a = 500K, conv-b = unset (follows global 256K)
  adapter.setContextLimit(256000);
  adapter.setSessionContextLimit('conv-a', 500000);
  assert.equal(adapter.getSessionContextLimit('conv-a'), 500000);
  assert.equal(adapter.getSessionContextLimit('conv-b'), 0);

  // Sending on conv-a uses 500K; sending on conv-b uses global 256K
  await fakeService.sendUserCascadeMessage({ cascadeId: 'conv-a', cascadeConfig: {} });
  await fakeService.sendUserCascadeMessage({ cascadeId: 'conv-b', cascadeConfig: {} });
  assert.equal(sentPayloads[0].cascadeConfig.checkpointConfig.maxTokenLimit, 500000);
  assert.equal(sentPayloads[0].cascadeConfig.checkpointConfig.tokenThreshold, 500000);
  assert.equal(sentPayloads[1].cascadeConfig.checkpointConfig.maxTokenLimit, 256000);

  // hookNames.resolve (sjc): explicit cascadeId applies override, but omitted cascadeId must NEVER fall back to location.pathname (/c/conv-a)
  const resolvedWithExplicit = ctx.sjc({ cascadeId: 'conv-a' });
  assert.equal(resolvedWithExplicit.checkpointConfig.maxTokenLimit, 500000);
  const resolvedBackgroundSwarm = ctx.sjc({ worker: 'swarm-1' });
  assert.equal(resolvedBackgroundSwarm.checkpointConfig.maxTokenLimit, 256000, 'background/Swarm call without cascadeId must follow global limit, not active tab URL');

  // When global = 0 (off) and conv-a = 1M: conv-a gets 1M while background/conv-b stays untouched
  adapter.setContextLimit(0);
  adapter.setSessionContextLimit('conv-a', 1000000);
  const resolvedBgOff = ctx.sjc({ worker: 'swarm-2' });
  assert.equal(resolvedBgOff.checkpointConfig.maxTokenLimit, 1000000); // original default from origResolve untouched
  assert.deepEqual(resolvedBgOff._args, [{ worker: 'swarm-2' }]);
  const resolvedConvAOff = ctx.sjc({ cascadeId: 'conv-a' });
  assert.equal(resolvedConvAOff.checkpointConfig.maxTokenLimit, 1000000);
  await fakeService.sendUserCascadeMessage({ cascadeId: 'conv-b', cascadeConfig: { untouched: true } });
  assert.equal(sentPayloads[2].cascadeConfig.untouched, true);
  assert.equal(sentPayloads[2].cascadeConfig.checkpointConfig, undefined);

  // Clearing conv-a back to 0 restores original resolve hook cleanly
  adapter.setSessionContextLimit('conv-a', 0);
  assert.equal(adapter.getSessionContextLimit('conv-a'), 0);
  assert.equal(ctx.sjc, origResolve);

  // Hydrate validates entries and rejects invalid limits cleanly (including 400K preset from Issue #780)
  adapter.hydrateSessionContextLimits([
    ['conv-x', 256000],
    ['conv-400', 400000],
    ['conv-y', { limit: 1000000 }],
    ['conv-bad', 123456],
    ['', 500000]
  ]);
  assert.equal(adapter.getSessionContextLimit('conv-x'), 256000);
  assert.equal(adapter.getSessionContextLimit('conv-400'), 400000);
  assert.equal(adapter.getSessionContextLimit('conv-y'), 1000000);
  assert.equal(adapter.getSessionContextLimit('conv-bad'), 0);
  assert.equal(ctx.sjc({ cascadeId: 'conv-400' }).checkpointConfig.maxTokenLimit, 400000);
  assert.throws(() => adapter.setSessionContextLimit('conv-a', 999999), /不支持的上下文上限/);

  adapter.dispose();
  assert.equal(adapter.getSessionContextLimit('conv-x'), 0);
});

test('Issue #417 native-ui: ContextDetails segmented capsule, composer badge, LRU localStorage persistence, and blank/subagent guards', async () => {
  const storage = new Map();
  // Seed 205 entries so loadSessionContextLimits exercises 200-entry LRU pruning
  const seeded = {};
  for (let i = 0; i < 205; i++) {
    seeded[`old-${i}`] = { limit: 256000, updatedAt: 1000 + i };
  }
  storage.set('agy-powertools:session-context-limits', JSON.stringify(seeded));

  const hydratedBatches = [];
  const sessionLimitCalls = [];
  let lastRingEl = null;
  const mountedRoots = [];

  const makeEl = (tag, attrs = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, display: 'flex' },
      className: '',
      textContent: '',
      childNodes: [],
      isConnected: true,
      parentElement: null,
      nextSibling: null,
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      toggleAttribute(k, force) {
        const on = force === undefined ? !(k in this.attrs) : Boolean(force);
        if (on) this.setAttribute(k, '');
        else this.removeAttribute(k);
        return on;
      },
      append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') n.parentElement = this; this.childNodes.push(n); } },
      insertBefore(n) { if (n && typeof n === 'object') n.parentElement = this; this.childNodes.push(n); return n; },
      remove() { this.isConnected = false; },
      closest: sel => (sel === '.surface-composer-card' ? cardEl : null),
      querySelector: () => null,
      querySelectorAll: () => []
    };
    return el;
  };
  const cardEl = makeEl('div');
  const flexParent = makeEl('div');
  const modelBtn = makeEl('button', { 'data-testid': 'model-selector-trigger' });
  modelBtn.textContent = 'Gemini 4 Neon';
  flexParent.append(modelBtn);
  cardEl.append(flexParent);

  const states = new Map();
  let slotKey = 'root';
  let hIdx = 0;
  const ctx = vm.createContext({
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-main' },
    getComputedStyle: () => ({ display: 'flex' }),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: k => { storage.delete(k); }
    },
    React: {
      Fragment: Symbol.for('react.fragment'),
      Component: class { constructor(p) { this.props = p; } },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState: init => {
        if (!states.has(slotKey)) states.set(slotKey, []);
        const list = states.get(slotKey);
        const i = hIdx++;
        if (!(i in list)) list[i] = typeof init === 'function' ? init() : init;
        return [list[i], v => { list[i] = typeof v === 'function' ? v(list[i]) : v; }];
      },
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: v => ({ current: v }),
      useMemo: fn => fn(),
      useSyncExternalStore: (_, get) => get()
    },
    ReactDOM: {
      createRoot: () => {
        const findComposer = node => {
          if (!node || typeof node !== 'object') return null;
          if (node.props?.placement === 'composer') return node;
          const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
          for (const c of kids) { const hit = findComposer(c); if (hit) return hit; }
          return null;
        };
        const r = {
          el: null,
          render(el) { this.el = el; const hit = findComposer(el); if (hit) lastRingEl = hit; },
          unmount() {}
        };
        mountedRoots.push(r);
        return r;
      }
    },
    HC: ({ children }) => ({ type: 'HC', props: {}, children }),
    IC: ({ children }) => ({ type: 'IC', props: {}, children }),
    JC: ({ children, ...props }) => ({ type: 'JC', props, children }),
    Uy: ({ children, ...props }) => ({ type: 'button', props, children }),
    k0: ({ children, ...props }) => ({ type: 'disclosure', props, children }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: makeEl('head'),
      body: makeEl('body'),
      documentElement: makeEl('html'),
      title: '',
      querySelector: () => null,
      querySelectorAll: sel => (sel === '[data-testid="model-selector-trigger"]' ? [modelBtn] : []),
      createElement: tag => makeEl(tag),
      addEventListener() {}
    },
    __agyInitialSettings: { enabled: true, language: 'zh-CN', contextRing: true, contextLimit: 256000, sessionContextLimit: true },
    __agyNativeAdapter: {
      composerCascadeId: () => 'conv-main',
      wrap: el => el,
      executionState: () => null,
      capabilities: () => ({}),
      subagents: () => [],
      setEnabled() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setContextLimit() {},
      setSessionContextLimit(cid, limit) { sessionLimitCalls.push([cid, limit]); },
      hydrateSessionContextLimits(entries) { hydratedBatches.push(entries); },
      setSidebarProjectLimit() {},
      dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      if (msg.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(msg.id, { enabled: true, language: 'zh-CN', contextRing: true, contextLimit: 256000, sessionContextLimit: true });
      } else if (msg.method === 'state') {
        ctx.__agyPowertoolsReceive(msg.id, {
          conversationId: 'conv-main',
          contextWindow: {
            usedTokens: 180000,
            maxTokens: 256000,
            reportedMaxTokens: 256000,
            usedPercent: 70.3,
            categories: [
              { key: 'chat', label: 'Conversation', tokens: 120000, percent: 46.9 },
              { key: 'tools', label: 'Tools', tokens: 60000, percent: 23.4 }
            ]
          },
          telemetry: { tps: 50 }
        });
      } else {
        ctx.__agyPowertoolsReceive(msg.id, {});
      }
    }
  });
  ctx.globalThis = ctx;

  vm.runInContext(uiSource, ctx);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // Verify LRU hydration pruned 205 -> 200 newest entries (dropping old-0..old-4)
  assert.ok(hydratedBatches.length >= 1, 'applyOptions must hydrate persisted session limits to adapter');
  const latestHydration = hydratedBatches.at(-1);
  assert.equal(latestHydration.length, 200);
  assert.equal(latestHydration.some(([id]) => id === 'old-0'), false);
  assert.equal(latestHydration.some(([id]) => id === 'old-204'), true);

  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props || {}), children: node.children }));
    return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : node.children };
  };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    findAll(node.children, pred, out);
    return out;
  };
  const collectText = node => typeof node === 'string' ? node : Array.isArray(node) ? node.map(collectText).join(' ') : (node && typeof node === 'object' ? collectText(node.children) : '');

  assert.ok(lastRingEl, 'NativeEntry composer ring must mount');
  slotKey = 'ring'; hIdx = 0;
  let ringTree = expand(lastRingEl);
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-context-session-limit-badge').length, 0, 'composer ring must never render extra target badge');
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-hint').length, 0, 'no redundant follows-global hint when following global');
  assert.equal(collectText(ringTree).includes('70.3%'), true);
  assert.equal(collectText(ringTree).includes('全局 (256K)'), true);
  assert.equal(FORBIDDEN_DOTS.test(collectText(ringTree)), false);

  // Verify 400K preset button exists and works (Issue #780)
  const btn400k = findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-400k')[0];
  assert.ok(btn400k, '400K session context target button should be rendered');
  btn400k.props.onClick();
  assert.deepEqual(sessionLimitCalls.at(-1), ['conv-main', 400000]);

  // Click 500K override button: updates adapter + localStorage, keeps composer ring & breakdown stable (no layout jump), shows neutral hint
  const btn500k = findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-500k')[0];
  assert.ok(btn500k);
  assert.equal(btn500k.props.disabled, false);
  assert.equal(btn500k.props['data-override'], undefined, 'override button uses neutral active styling without blue override state');
  btn500k.props.onClick();

  assert.deepEqual(sessionLimitCalls.at(-1), ['conv-main', 500000]);
  const persisted = JSON.parse(storage.get('agy-powertools:session-context-limits'));
  assert.equal(persisted['conv-main'].limit, 500000);
  assert.equal(Object.keys(persisted).length, 200, 'LRU cap stays <= 200 after insertion');

  // Re-render ring & popover: NO badge next to ring, live server contextWindow stays untouched (no jump/mismatch), neutral '下次发消息生效' hint shows
  slotKey = 'ring'; hIdx = 0;
  ringTree = expand(lastRingEl);
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-context-session-limit-badge').length, 0, 'no target badge next to composer ring');
  const hintNode = findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-hint')[0];
  assert.ok(hintNode, 'applies-on-next-message hint must show when overridden');
  assert.equal(hintNode.props['data-active'], undefined, 'hint must use neutral color, not primary blue');
  const ringText = collectText(ringTree);
  assert.match(ringText, /70\.3%/);
  assert.match(ringText, /180\.0k \/ 256\.0k/);
  assert.match(ringText, /下次发消息生效/);
  assert.equal(ringText.includes('跟随全局设置'), false);
  assert.equal(FORBIDDEN_DOTS.test(ringText), false);

  // Clicking Global clears the override from adapter and localStorage and hides the hint again
  const btnGlobal = findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-global')[0];
  btnGlobal.props.onClick();
  assert.deepEqual(sessionLimitCalls.at(-1), ['conv-main', 0]);
  const afterClear = JSON.parse(storage.get('agy-powertools:session-context-limits'));
  assert.equal(afterClear['conv-main'], undefined);
  slotKey = 'ring'; hIdx = 0;
  ringTree = expand(lastRingEl);
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-hint').length, 0, 'hint clears when returning to Global');

  // Blank conversation disables all buttons and shows first-message hint; subagent hides the box completely
  const popup = findAll(lastRingEl.type(lastRingEl.props), n => n.props?.['data-testid'] === 'agy-context-popup')[0];
  const ContextDetails = popup.children[0].type;
  slotKey = 'blank'; hIdx = 0;
  const blankTree = expand(ctx.React.createElement(ContextDetails, { data: { contextWindow: { usedTokens: 0 } }, isSubagent: false }));
  const blankBtns = findAll(blankTree, n => String(n.props?.['data-testid'] || '').startsWith('agy-session-context-limit-') && n.type === 'button');
  assert.equal(blankBtns.length, 5);
  assert.ok(blankBtns.every(b => b.props.disabled === true));
  assert.match(collectText(blankTree), /发送首条消息后可设置/);

  slotKey = 'sub'; hIdx = 0;
  const subTree = expand(ctx.React.createElement(ContextDetails, { data: { conversationId: 'sub-1', contextWindow: { usedTokens: 1000, maxTokens: 100000, usedPercent: 1 } }, isSubagent: true }));
  assert.equal(findAll(subTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-box').length, 0);

  ctx.__agyPowertools.dispose();
});

test('Issue #417 sessionContextLimit switch defaults off, stays portable, hides UI and clears overrides when off', async () => {
  assert.equal(DEFAULT_SETTINGS.sessionContextLimit, false);
  const exported = exportSettingsPayload({ sessionContextLimit: true });
  assert.equal(exported.settings.sessionContextLimit, true);
  const imported = sanitizeImportedSettings(exported);
  assert.equal(imported.patch.sessionContextLimit, true);

  // Run native-ui with sessionContextLimit: false (default) and a pre-seeded override for conv-main
  const storage = new Map([
    ['agy-powertools:session-context-limits', JSON.stringify({ 'conv-main': { limit: 1000000, updatedAt: Date.now() } })]
  ]);
  const hydratedBatches = [];
  let lastRingEl = null;
  const makeEl = (tag, attrs = {}) => ({
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, display: 'flex' },
    className: '',
    textContent: '',
    childNodes: [],
    isConnected: true,
    parentElement: null,
    nextSibling: null,
    getAttribute(k) { return this.attrs[k] ?? null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    toggleAttribute(k, force) {
      const on = force === undefined ? !(k in this.attrs) : Boolean(force);
      if (on) this.setAttribute(k, ''); else this.removeAttribute(k);
      return on;
    },
    append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') n.parentElement = this; this.childNodes.push(n); } },
    insertBefore(n) { if (n && typeof n === 'object') n.parentElement = this; this.childNodes.push(n); return n; },
    remove() { this.isConnected = false; },
    closest: sel => (sel === '.surface-composer-card' ? cardEl : null),
    querySelector: () => null,
    querySelectorAll: () => []
  });
  const cardEl = makeEl('div');
  const flexParent = makeEl('div');
  const modelBtn = makeEl('button', { 'data-testid': 'model-selector-trigger' });
  flexParent.append(modelBtn);
  cardEl.append(flexParent);

  const ctx = vm.createContext({
    console, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    AbortController,
    location: { pathname: '/c/conv-main' },
    getComputedStyle: () => ({ display: 'flex' }),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: k => { storage.delete(k); }
    },
    React: {
      Fragment: Symbol.for('react.fragment'),
      Component: class { constructor(p) { this.props = p; } },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {}, useLayoutEffect: () => {}, useRef: v => ({ current: v }), useMemo: fn => fn(),
      useSyncExternalStore: (_, get) => get()
    },
    ReactDOM: {
      createRoot: () => {
        const findComposer = node => {
          if (!node || typeof node !== 'object') return null;
          if (node.props?.placement === 'composer') return node;
          const kids = Array.isArray(node.children) ? node.children : (node.children ? [node.children] : []);
          for (const c of kids) { const hit = findComposer(c); if (hit) return hit; }
          return null;
        };
        return { render(el) { const hit = findComposer(el); if (hit) lastRingEl = hit; }, unmount() {} };
      }
    },
    HC: ({ children }) => ({ type: 'HC', props: {}, children }),
    IC: ({ children }) => ({ type: 'IC', props: {}, children }),
    JC: ({ children, ...props }) => ({ type: 'JC', props, children }),
    Uy: ({ children, ...props }) => ({ type: 'button', props, children }),
    k0: ({ children, ...props }) => ({ type: 'disclosure', props, children }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      head: makeEl('head'), body: makeEl('body'), documentElement: makeEl('html'), title: '',
      querySelector: () => null,
      querySelectorAll: sel => (sel === '[data-testid="model-selector-trigger"]' ? [modelBtn] : []),
      createElement: tag => makeEl(tag), addEventListener() {}
    },
    __agyInitialSettings: { enabled: true, language: 'zh-CN', contextRing: true, contextLimit: 256000, sessionContextLimit: false },
    __agyNativeAdapter: {
      composerCascadeId: () => 'conv-main', wrap: el => el, executionState: () => null, capabilities: () => ({}), subagents: () => [],
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {},
      setSessionContextLimit() {},
      hydrateSessionContextLimits(entries) { hydratedBatches.push(entries); },
      setSidebarProjectLimit() {}, dispose() {}
    },
    __agyPowertoolsHost: raw => {
      const msg = JSON.parse(raw);
      if (msg.method === 'settings.get') {
        ctx.__agyPowertoolsReceive(msg.id, { enabled: true, language: 'zh-CN', contextRing: true, contextLimit: 256000, sessionContextLimit: false });
      } else if (msg.method === 'state') {
        ctx.__agyPowertoolsReceive(msg.id, {
          conversationId: 'conv-main',
          contextWindow: { usedTokens: 180000, maxTokens: 256000, reportedMaxTokens: 256000, usedPercent: 70.3, categories: [] },
          telemetry: { tps: 50 }
        });
      } else {
        ctx.__agyPowertoolsReceive(msg.id, {});
      }
    }
  });
  ctx.globalThis = ctx;
  vm.runInContext(uiSource, ctx);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // When switch is OFF, adapter gets empty hydration (no per-session override active)
  assert.deepEqual(Array.from(hydratedBatches.at(-1) || []), []);
  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props || {}), children: node.children }));
    return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : node.children };
  };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    findAll(node.children, pred, out);
    return out;
  };
  const ringTree = expand(lastRingEl);
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-session-context-limit-box').length, 0, 'popover switcher must be hidden when off');
  assert.equal(findAll(ringTree, n => n.props?.['data-testid'] === 'agy-context-session-limit-badge').length, 0, 'composer micro-badge must be hidden when off');
  ctx.__agyPowertools.dispose();
});

test('Issue #417 localization parity across all 13 languages without forbidden middle dots', () => {
  const keys = [
    ['当前会话上限', 'Session context target'],
    ['发送首条消息后可设置', 'Send first message to set'],
    ['下次发消息生效', 'Applies on next message'],
    ['跟随全局设置', 'Follows global setting'],
    ['全局 (默认)', 'Global (Default)'],
    ['全局', 'Global'],
    ['单会话上下文切换', 'Per-session context target'],
    ['在输入框上下文圆环浮窗中显示当前会话上限切换器，可单独覆盖全局目标且不影响后台任务。', 'Show a per-session context target switcher inside the composer context ring popover without affecting background tasks.']
  ];
  for (const [zh, en] of keys) {
    assert.equal(FORBIDDEN_DOTS.test(zh), false, zh);
    assert.equal(FORBIDDEN_DOTS.test(toZhTw(zh)), false, zh);
    assert.equal(FORBIDDEN_DOTS.test(en), false, en);
    for (const lang of packLanguages) {
      const translated = getLocalePack(lang).uiEntries[en];
      assert.ok(translated && translated.trim(), `Missing ${lang} translation for "${en}"`);
      assert.equal(FORBIDDEN_DOTS.test(translated), false, `Forbidden dot in ${lang} "${en}": ${translated}`);
    }
  }
});
