import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { isHubTarget } from '../lib/native-host.mjs';
import { isValidConversationId, resolveConversationTranscriptPath } from '../lib/session-parser.mjs';
import { normalizeConversationId } from '../lib/external-agent.mjs';
import { normalizeWakeConversationId } from '../lib/external-wakeup.mjs';

const monitorSrc = readFileSync(new URL('../lib/native-sidebar-monitor.js', import.meta.url), 'utf8');
const clientSrc = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');
const uiSrc = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

const RC_ID = 'rc~inst123~550e8400-e29b-41d4-a716-446655440000';
const RC_ID_2 = 'rc~inst_456~660e8400-e29b-41d4-a716-446655440000';
const RC_ATTR_ONLY_ID = 'rc~inst123~770e8400-e29b-41d4-a716-446655440000';
const RC_SUBAGENT_ID = 'rc~inst123~880e8400-e29b-41d4-a716-446655440000';
const RC_ID_ENCODED = 'rc%7Einst123%7E550e8400-e29b-41d4-a716-446655440000';
const RC_ID_2_ENCODED = 'rc%7einst_456%7e660e8400-e29b-41d4-a716-446655440000';
const UUID_ID = '550e8400-e29b-41d4-a716-446655440000';

test('extractConversationIdFromHref handles Remote Control rc~ IDs, %7E encoding, multi-convo routes, and rejects traversal/malformed paths', () => {
  const ctx = vm.createContext({});
  vm.runInContext(monitorSrc, ctx);
  const { extractConversationIdFromHref } = ctx.__agySidebarMonitorHelpers;

  assert.equal(extractConversationIdFromHref(`/c/${UUID_ID}`), UUID_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID}`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID_ENCODED}`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID_ENCODED}?project=proj-1#step-2`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID_2_ENCODED}/subroute`), RC_ID_2);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID}/`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID}+${UUID_ID}`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID_ENCODED}+${RC_ID_2_ENCODED}?project=p1`), RC_ID);
  assert.equal(extractConversationIdFromHref(`/c/${RC_ID}+${UUID_ID}`, { allowComposite: false }), '');

  for (const bad of [
    '',
    null,
    undefined,
    '/powertools',
    '/c/',
    '/c/..',
    '/c/../etc/passwd',
    '/c/..%2Fetc%2Fpasswd',
    '/c/rc~a~b%2Fsub',
    '/c/rc~a~b%5Csub',
    '/c/~root',
    '/c/%7Eroot',
    '/c/-flag',
    '/c/rc~a~b%20c',
    '/c/rc%257Ea',
    '/c/bad%ZZ',
    `/c/${'a'.repeat(129)}`,
    `/c/${RC_ID}+`,
    `/c/+${RC_ID}`,
    `/c/${RC_ID}++${UUID_ID}`,
    `/c/${RC_ID}+../evil`,
    `/c/${RC_ID}+..%2Fevil`,
    `/c/${RC_ID}+~root`,
    `/c/${RC_ID}+bad%ZZ`,
    `/c/${RC_ID}%2B${UUID_ID}`
  ]) {
    assert.equal(extractConversationIdFromHref(bad), '', `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('sidebarRunningBeam, subagent spinner hiding, and native row hover preview match href-only (~ / %7E), data-cascade-id-only, and subagent RC rows', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div role="navigation" aria-label="Sidebar">
      <div class="agy-sidebar-row" data-testid="conversation-row-sidebar">
        <a href="/c/${RC_ID}">Remote Literal Href-Only</a>
      </div>
      <div class="agy-sidebar-row" data-testid="conversation-row-sidebar">
        <a href="/c/${RC_ID_2_ENCODED}?project=remote-proj">Remote Encoded Href-Only</a>
      </div>
      <div class="agy-sidebar-row" data-testid="conversation-row-sidebar" data-cascade-id="${RC_ATTR_ONLY_ID}">
        <span>Remote Attr-Only</span>
      </div>
      <div class="agy-sidebar-row" data-testid="conversation-row-sidebar">
        <a href="/c/rc~inst123~idle-uuid">Remote Idle</a>
      </div>
      <div class="agy-sidebar-row" data-testid="conversation-row-sidebar" data-cascade-id="${UUID_ID}">
        <a href="/c/${UUID_ID}">Local UUID</a>
      </div>
      <button data-testid="subagent-node" data-cascade-id="${RC_SUBAGENT_ID}">
        <svg class="animate-spin" width="14" height="14"><circle></circle><circle></circle><circle></circle><circle></circle></svg>
        <span>Remote Subagent</span>
      </button>
    </div>
  </body></html>`, { url: `https://127.0.0.1:5000/c/${RC_ID}` });

  const { document, window } = dom.window;
  const rows = [...document.querySelectorAll('.agy-sidebar-row')];
  const [rcLiteralHrefOnlyRow, rcEncodedHrefOnlyRow, rcAttrOnlyRow, rcIdleRow, uuidRow] = rows;
  const subagentNode = document.querySelector('[data-testid="subagent-node"]');
  const subagentSpinner = subagentNode.querySelector('svg');
  const origMatches = window.Element.prototype.matches;
  window.Element.prototype.matches = function matches(sel) {
    if (sel === ':hover') return true;
    return origMatches.call(this, sel);
  };
  for (const row of rows) {
    row.getBoundingClientRect = () => ({ top: 20, left: 0, right: 240, bottom: 52, width: 240, height: 32 });
  }
  subagentSpinner.getBoundingClientRect = () => ({ top: 0, left: 0, right: 14, bottom: 14, width: 14, height: 14 });

  const timers = [];
  const previewLookups = [];
  const ctx = vm.createContext({
    document,
    window,
    getComputedStyle: window.getComputedStyle.bind(window),
    setTimeout(fn, ms) {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    }
  });
  vm.runInContext(monitorSrc, ctx);

  let groupOn = false;
  const monitor = ctx.__agySidebarMonitor({
    document,
    options: () => ({
      enabled: true,
      language: 'en',
      sidebarRunningBeam: true,
      sidebarRunningGroup: groupOn,
      sidebarHideNativeSpinner: true
    }),
    currentId: () => RC_ID,
    adapter: {
      runningConversations: () => [
        { id: RC_ID, title: 'Remote Literal Href-Only', status: 'running', stepCount: 3, updatedAtMs: 1000 },
        { id: RC_ID_2, title: 'Remote Encoded Href-Only', status: 'waiting', stepCount: 2, updatedAtMs: 900 },
        { id: RC_ATTR_ONLY_ID, title: 'Remote Attr-Only', status: 'running', stepCount: 2, updatedAtMs: 850 },
        { id: UUID_ID, title: 'Local UUID', status: 'running', stepCount: 1, updatedAtMs: 800 }
      ],
      runningConversationIds: () => [RC_ID, RC_ID_2, RC_ATTR_ONLY_ID, UUID_ID, RC_SUBAGENT_ID],
      subagents: rootId => rootId === RC_ID ? [{ id: RC_SUBAGENT_ID, status: 'running', title: 'Remote Subagent' }] : [],
      unreadConversations: () => [],
      conversationSummary: id => ({
        id,
        title: id,
        projectName: 'Remote',
        status: id === 'rc~inst123~idle-uuid' ? 'idle' : 'running',
        stepCount: 2,
        updatedAtMs: 1000
      })
    },
    getCachedConversationPreview: id => {
      previewLookups.push(id);
      return { text: `Preview for ${id}`, stepCount: 2 };
    }
  });

  monitor.sync();

  // Href-only rows (no data-cascade-id) prove extractConversationIdFromHref handles literal ~ and %7E
  assert.equal(rcLiteralHrefOnlyRow.getAttribute('data-agy-sb-running'), 'true');
  assert.equal(rcLiteralHrefOnlyRow.getAttribute('data-agy-sb-state'), 'running');
  assert.ok(rcLiteralHrefOnlyRow.querySelector('[data-agy-powertools-root="sidebar-beam"]'));

  assert.equal(rcEncodedHrefOnlyRow.getAttribute('data-agy-sb-running'), 'true');
  assert.equal(rcEncodedHrefOnlyRow.getAttribute('data-agy-sb-state'), 'waiting');
  assert.ok(rcEncodedHrefOnlyRow.querySelector('[data-agy-powertools-root="sidebar-beam"]'));

  // data-cascade-id-only row (no <a> href) also matches
  assert.equal(rcAttrOnlyRow.getAttribute('data-agy-sb-running'), 'true');
  assert.ok(rcAttrOnlyRow.querySelector('[data-agy-powertools-root="sidebar-beam"]'));

  // Standard UUID row and idle row
  assert.equal(uuidRow.getAttribute('data-agy-sb-running'), 'true');
  assert.ok(uuidRow.querySelector('[data-agy-powertools-root="sidebar-beam"]'));
  assert.equal(rcIdleRow.getAttribute('data-agy-sb-running'), null);
  assert.equal(rcIdleRow.querySelector('[data-agy-powertools-root="sidebar-beam"]'), null);

  // Remote Control subagent row activates subtask state and hides its native spinner
  assert.equal(subagentNode.getAttribute('data-agy-sb-subtask-active'), 'true');
  assert.equal(subagentSpinner.getAttribute('data-agy-sb-native-spinner'), 'true');

  // Hovering href-only (literal ~ and %7E) and attr-only rows resolves full Remote Control IDs
  groupOn = true;
  monitor.sync();
  const flushTimers = () => {
    for (const t of timers.splice(0)) {
      if (!t.cleared) t.fn();
    }
  };
  for (const target of [rcEncodedHrefOnlyRow.querySelector('a'), rcLiteralHrefOnlyRow.querySelector('a'), rcAttrOnlyRow.querySelector('span')]) {
    target.dispatchEvent(new window.Event('pointerover', { bubbles: true }));
    flushTimers();
  }
  assert.ok(previewLookups.includes(RC_ID_2), `expected hover preview lookup for ${RC_ID_2}, got ${JSON.stringify(previewLookups)}`);
  assert.ok(previewLookups.includes(RC_ID), `expected hover preview lookup for ${RC_ID}, got ${JSON.stringify(previewLookups)}`);
  assert.ok(previewLookups.includes(RC_ATTR_ONLY_ID), `expected hover preview lookup for ${RC_ATTR_ONLY_ID}, got ${JSON.stringify(previewLookups)}`);
  assert.equal(previewLookups.includes('rc'), false, 'must never truncate rc~ ID to "rc"');

  monitor.dispose();
  dom.window.close();
});

test('native-ui tracks full Remote Control currentId across literal ~, %7E, and multi-convo routes while isolating composite draft scopes', async () => {
  const compositePath = `/c/${RC_ID}+${UUID_ID}`;
  const cases = [
    { routePath: `/c/${RC_ID}`, expectedDraftKey: `conv:${RC_ID}`, expectedDraftText: 'draft-single-literal' },
    { routePath: `/c/${RC_ID_ENCODED}`, expectedDraftKey: `conv:${RC_ID}`, expectedDraftText: 'draft-single-encoded' },
    { routePath: compositePath, expectedDraftKey: `path:${compositePath}`, expectedDraftText: 'draft-composite-distinct' }
  ];

  for (const { routePath, expectedDraftKey, expectedDraftText } of cases) {
    const callbacks = new Map();
    const routerListeners = new Map();
    const renderedTrees = [];
    const stateRequests = [];
    const storage = new Map([
      ['agy-powertools-pending-drafts', JSON.stringify({
        [`conv:${RC_ID}`]: { text: routePath === compositePath ? 'wrong-single-draft' : expectedDraftText, atMs: Date.now() },
        [`path:${compositePath}`]: { text: 'draft-composite-distinct', atMs: Date.now() }
      })]
    ]);
    const localStorage = {
      getItem: k => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    };
    const editor = {
      textContent: '',
      __lexicalEditor: {
        update(fn) { fn(); },
        getEditorState: () => ({
          _nodeMap: new Map([['root', { selectEnd: () => ({ insertText(txt) { editor.textContent = txt; } }) }]])
        })
      }
    };
    const node = () => ({
      dataset: {},
      isConnected: false,
      append(child) { child.isConnected = true; },
      setAttribute() {},
      addEventListener() {},
      remove() { this.isConnected = false; }
    });
    const card = {
      children: [],
      isConnected: true,
      firstChild: null,
      getBoundingClientRect() { return { width: 640, height: 104 }; },
      insertBefore(el, before) {
        const idx = this.children.indexOf(el);
        if (idx >= 0) this.children.splice(idx, 1);
        el.isConnected = true;
        if (before && this.children.includes(before)) this.children.splice(this.children.indexOf(before), 0, el);
        else this.children.push(el);
        this.firstChild = this.children[0] || null;
      }
    };
    const model = {
      isConnected: true,
      textContent: 'Gemini 4 Neon',
      parentElement: { children: [], insertBefore() {} },
      nextSibling: null,
      closest: sel => sel === '.surface-composer-card' ? card : null
    };
    const attrs = new Set();
    const document = {
      readyState: 'complete',
      head: node(),
      body: node(),
      documentElement: {
        toggleAttribute(name, force) {
          if (force === undefined ? !attrs.has(name) : force) attrs.add(name);
          else attrs.delete(name);
        },
        removeAttribute(name) { attrs.delete(name); },
        hasAttribute(name) { return attrs.has(name); }
      },
      createElement() { return node(); },
      addEventListener(event, cb) {
        if (!callbacks.has(event)) callbacks.set(event, []);
        callbacks.get(event).push(cb);
      },
      querySelectorAll: sel => sel === '[data-testid="model-selector-trigger"]' ? [model] : [],
      querySelector: sel => sel.includes('data-lexical-editor') ? editor : null
    };

    let execStatus = 1;
    const settings = { enabled: true, composerWorkingBeam: true, composerWorkingBeamPalette: 'gemini' };
    const context = vm.createContext({
      document,
      localStorage,
      location: { pathname: routePath, search: '' },
      AbortController,
      getComputedStyle: el => el === card ? { borderRadius: '20px', display: 'flex' } : { display: 'flex', color: 'rgb(66, 133, 244)' },
      React: {
        Fragment: 'fragment',
        createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
        useRef: init => ({ current: init }),
        useId: () => ':rc1:',
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: fn => { fn(); }
      },
      ReactDOM: {
        createRoot(mount) {
          return {
            render(tree) {
              if (mount.dataset?.agyPowertoolsRoot === 'quota-halo') renderedTrees.push(tree);
            },
            unmount() {}
          };
        }
      },
      HC() {},
      __agyInitialSettings: { ...settings },
      __agyNativeAdapter: {
        wrap: el => el,
        composerCascadeId: () => '',
        executionState: cid => cid === RC_ID ? { conversationId: RC_ID, status: execStatus, notFullyIdle: false } : null,
        router: () => ({
          subscribe(event, cb) {
            routerListeners.set(event, cb);
            return () => routerListeners.delete(event);
          }
        })
      },
      MutationObserver: class { observe() {} disconnect() {} },
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      clearTimeout() {}
    });

    context.__agyPowertoolsHost = raw => {
      const req = JSON.parse(raw);
      if (req.method === 'state') stateRequests.push(req.conversationId);
      queueMicrotask(() => {
        if (req.method === 'settings.get') context.__agyPowertoolsReceive(req.id, settings);
        else if (req.method === 'state') context.__agyPowertoolsReceive(req.id, { conversationId: req.conversationId, turns: [], stateRev: 1 });
        else context.__agyPowertoolsReceive(req.id, {});
      });
    };

    vm.runInContext(uiSrc, context);
    await new Promise(r => setTimeout(r, 30));

    assert.ok(stateRequests.includes(RC_ID), `expected state RPC for ${RC_ID} on ${routePath}, got ${JSON.stringify(stateRequests)}`);
    assert.equal(stateRequests.includes('rc'), false, `must not truncate ${routePath} to "rc"`);
    assert.equal(editor.textContent, expectedDraftText, `expected draft scope ${expectedDraftKey} on ${routePath}`);

    const renderNode = el => {
      if (!el || typeof el !== 'object') return el;
      if (Array.isArray(el)) return el.map(renderNode);
      if (typeof el.type === 'function') {
        const states = [];
        let idx = 0;
        const prevState = context.React.useState;
        const prevEffect = context.React.useEffect;
        context.React.useState = init => {
          const i = idx++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
        };
        context.React.useEffect = fn => { fn(); };
        try {
          el.type({ ...el.props, children: el.children });
          idx = 0;
          context.React.useEffect = () => {};
          return renderNode(el.type({ ...el.props, children: el.children }));
        } finally {
          context.React.useState = prevState;
          context.React.useEffect = prevEffect;
        }
      }
      return { ...el, children: (Array.isArray(el.children) ? el.children : [el.children]).map(renderNode) };
    };
    const findById = (el, id) => {
      if (!el || typeof el !== 'object') return null;
      if (Array.isArray(el)) {
        for (const x of el) { const found = findById(x, id); if (found) return found; }
        return null;
      }
      if (el.props?.['data-testid'] === id) return el;
      return findById(el.children, id);
    };

    assert.ok(renderedTrees.length >= 1);
    assert.equal(findById(renderNode(renderedTrees.at(-1)), 'agy-composer-working-beam')?.props['data-active'], 'false');

    execStatus = 2;
    assert.equal(findById(renderNode(renderedTrees.at(-1)), 'agy-composer-working-beam')?.props['data-active'], 'true');

    // pointerdown prefetch on an encoded rc~ link and onBeforeNavigate both resolve the full decoded ID
    const link = { getAttribute: attr => attr === 'href' ? `/c/${RC_ID_2_ENCODED}?project=p1` : null };
    for (const cb of callbacks.get('pointerdown') || []) {
      cb({ type: 'pointerdown', target: { closest: sel => sel === 'a[href^="/c/"]' ? link : null } });
    }
    await new Promise(r => setTimeout(r, 20));
    assert.ok(stateRequests.includes(RC_ID_2), `expected pointerdown prefetch for ${RC_ID_2}, got ${JSON.stringify(stateRequests)}`);

    const navId = 'rc~inst789~nav-uuid';
    routerListeners.get('onBeforeNavigate')?.({ toLocation: { pathname: `/c/${navId}` } });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(stateRequests.includes(navId), `expected onBeforeNavigate prefetch for ${navId}, got ${JSON.stringify(stateRequests)}`);

    context.__agyPowertools.dispose();
  }
});

test('native-client resolves Remote Control workspaceUris, multi-convo active route, and fork validation for literal ~ and %7E', async () => {
  const summaries = {
    [RC_ID]: {
      status: 2,
      trajectoryMetadata: {
        projectId: 'proj-rc',
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///remote/repo' }]
      }
    }
  };
  const reduxStore = {
    getState: () => ({ trajectorySummaries: { summaries }, projects: { projects: {} } }),
    dispatch() {}
  };
  const forkCalls = [];
  const annotationCalls = [];
  const service = {
    async getCascadeTrajectory() { return { trajectory: { steps: [] } }; },
    async forkConversation(req) {
      forkCalls.push(req);
      return { newCascadeId: 'forked-rc-1', newProjectId: 'proj-rc', forkedAtStepIndex: -1, warnings: [] };
    },
    async updateConversationAnnotations(ids, ann, merge) { annotationCalls.push([ids, ann, merge]); }
  };
  const rootEl = {
    '__reactFiber$rc': {
      tag: 10, type: {}, memoizedProps: { value: { store: reduxStore } },
      return: { tag: 10, type: {}, memoizedProps: { value: service }, return: null }
    }
  };
  const domLink = {
    getAttribute: attr => attr === 'href' ? `/c/${RC_ID_ENCODED}` : null,
    textContent: 'Remote Session Title'
  };
  const loc = { pathname: `/c/${RC_ID_ENCODED}`, search: '' };
  const ctx = vm.createContext({
    location: loc,
    document: {
      querySelector: () => rootEl,
      querySelectorAll: sel => sel === 'a[href^="/c/"]' ? [domLink] : []
    }
  });
  vm.runInContext(clientSrc, ctx);
  const adapter = ctx.__agyNativeAdapter;

  assert.deepEqual(Array.from(adapter.workspaceUris()), ['file:///remote/repo']);
  assert.ok(Array.from(adapter.runningConversationIds()).includes(RC_ID));

  // Composite /c/id1+id2 route keeps runningConversationIds active while workspaceUris does not guess from composite path
  loc.pathname = `/c/${RC_ID}+${UUID_ID}`;
  assert.deepEqual(Array.from(adapter.workspaceUris()), []);
  assert.ok(Array.from(adapter.runningConversationIds()).includes(RC_ID));

  const forked = await adapter.fork(RC_ID, -1, { exact: true });
  assert.equal(forked.conversationId, 'forked-rc-1');
  assert.equal(forkCalls[0].sourceCascadeId, RC_ID);
  assert.equal(annotationCalls[0][1].title, 'Remote Session Title (1)');

  await assert.rejects(() => adapter.fork('~root', -1, { exact: true }), /Invalid fork point/);
  await assert.rejects(() => adapter.fork('../escape', -1, { exact: true }), /Invalid fork point/);
});

test('host and backend validators accept Remote Control rc~ IDs and valid multi-convo routes while preserving path-traversal guards', () => {
  assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000/c/${RC_ID}` }), true);
  assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000/c/${RC_ID_ENCODED}` }), true);
  assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000/c/${RC_ID_2_ENCODED}/sub` }), true);
  assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000/c/${RC_ID}+${UUID_ID}` }), true);
  assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000/c/${RC_ID_ENCODED}+${RC_ID_2_ENCODED}` }), true);

  for (const badPath of [
    '/c/~root',
    '/c/%7Eroot',
    '/c/..%2Fetc',
    '/c/foo%2Fbar',
    '/c/bad%ZZ',
    `/c/${RC_ID}+`,
    `/c/+${RC_ID}`,
    `/c/${RC_ID}+../evil`,
    `/c/${RC_ID}+..%2Fevil`,
    `/c/${RC_ID}+~root`
  ]) {
    assert.equal(isHubTarget({ type: 'page', title: '', url: `https://127.0.0.1:5000${badPath}` }), false, `expected rejection for ${badPath}`);
  }

  for (const valid of [RC_ID, RC_ID_2, UUID_ID]) {
    assert.equal(isValidConversationId(valid), true);
    assert.equal(normalizeConversationId(valid), valid);
    assert.equal(normalizeWakeConversationId(valid), valid);
  }
  assert.ok(resolveConversationTranscriptPath(RC_ID, '/tmp/agy-test').includes(RC_ID));

  for (const invalid of ['', '  ', '~root', '-flag', '../escape', 'rc~a/b', 'rc~a\\b', 'rc~a b', 'a'.repeat(129)]) {
    assert.equal(isValidConversationId(invalid), false, `isValidConversationId should reject ${JSON.stringify(invalid)}`);
    assert.equal(normalizeConversationId(invalid), '', `normalizeConversationId should reject ${JSON.stringify(invalid)}`);
    assert.equal(normalizeWakeConversationId(invalid), '', `normalizeWakeConversationId should reject ${JSON.stringify(invalid)}`);
  }
});
