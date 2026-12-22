import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { clearAcpDiscoveryCaches } from '../lib/acp-discovery.mjs';
import {
  flushPendingAnalyticsWrites,
  resolveUsageDataDirs,
  usageDashboard
} from '../lib/analytics.mjs';
import { decodeWorkspaceDetails, decodeWorkspaceMetadata } from '../lib/database.mjs';
import { normalizeUsageSource, summarizeProjects, summarizeRequests } from '../lib/dashboard.mjs';
import { createQuotaTracker } from '../lib/quota.mjs';
import { buildPeerSnapshot, createUsageSyncCoordinator, preparePeerRequests, sanitizePeerRequest } from '../lib/usage-sync.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

function varint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function intField(num, val) {
  return Buffer.concat([varint((num << 3) | 0), varint(val)]);
}

function bytesField(num, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
}

function writeSyntheticConversationDb(rootDir, conversationId, {
  requestId = 'req-1',
  model = 'Gemini 4 Hydrogen (High)',
  inTok = 120,
  cacheTok = 0,
  outTok = 30,
  sec = Math.floor(Date.now() / 1000) - 60,
  metadataBlob = null
} = {}) {
  const convDir = join(rootDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${conversationId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    const chat = Buffer.concat([
      bytesField(4, Buffer.concat([intField(2, inTok), intField(3, outTok), intField(5, cacheTok)])),
      bytesField(11, intField(1, 1)),
      bytesField(12, intField(1, 2)),
      bytesField(20, Buffer.concat([bytesField(1, 'request_id'), bytesField(2, requestId)])),
      bytesField(21, model)
    ]);
    const gen = Buffer.concat([bytesField(1, chat), intField(2, 1), bytesField(4, conversationId)]);
    db.prepare('INSERT OR REPLACE INTO gen_metadata(idx, data) VALUES (0, ?)').run(gen);
    const stepMeta = Buffer.concat([bytesField(1, intField(1, sec)), bytesField(8, intField(1, sec + 2))]);
    db.prepare('INSERT OR REPLACE INTO steps(idx, step_type, metadata) VALUES (1, 2, ?)').run(stepMeta);
    if (metadataBlob) {
      db.exec("CREATE TABLE IF NOT EXISTS trajectory_metadata_blob(id TEXT PRIMARY KEY DEFAULT 'main', data BLOB);");
      db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob(id, data) VALUES ('main', ?)").run(metadataBlob);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function createPanelsContext({ dashboard, settings = {}, language = 'zh-CN' } = {}) {
  const componentStates = new Map();
  let activeKey = 'default';
  let hookIdx = 0;
  const React = {
    Component: class Component { constructor(props) { this.props = props; this.state = {}; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-orca',
    useRef: init => {
      if (!componentStates.has(activeKey)) componentStates.set(activeKey, []);
      return componentStates.get(activeKey)[hookIdx++] ??= { current: init };
    },
    useState: init => {
      if (!componentStates.has(activeKey)) componentStates.set(activeKey, []);
      const s = componentStates.get(activeKey);
      const i = hookIdx++;
      if (!(i in s)) s[i] = typeof init === 'function' ? init() : init;
      return [s[i], v => { s[i] = typeof v === 'function' ? v(s[i]) : v; }];
    },
    useEffect() {},
    useSyncExternalStore: (_, getSnap) => getSnap()
  };
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const currentOpts = {
    enabled: true,
    language,
    overviewRange: 'all',
    includeCliUsage: true,
    includeSafetyMonitor: false,
    includeT3Acp: false,
    includeOrcaAcp: false,
    composerGitBar: false,
    multiAccount: false,
    ...settings
  };
  const context = vm.createContext({
    React,
    Intl,
    URL,
    __agyToZhTw: toZhTw,
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} }, querySelector: () => null },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip', HC: 'popover', IC: 'popover-trigger', JC: 'popover-content',
    kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate, buildBurnCurveSparkline, formatBurnSpan }; })();`, context);
  vm.runInContext(panelsCode, context);
  const panels = context.__agyPanels({
    version: '2.38.0',
    t: v => v,
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({}),
    accounts: () => null,
    account: () => null,
    dashboard: () => dashboard || null,
    capabilities: () => ({ plan: 'Google AI Pro', email: 'alice@example.com' }),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: async () => ({}),
    change: patch => { Object.assign(currentOpts, patch); return Promise.resolve(); },
    loadDashboard: async () => dashboard || null,
    loadAccounts: async () => null
  });
  const expand = (node, keyPrefix = 'root') => {
    if (node == null || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${keyPrefix}.${idx}`));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const prevKey = activeKey;
      const prevIdx = hookIdx;
      activeKey = `${keyPrefix}:${node.type.name || 'fn'}`;
      hookIdx = 0;
      const out = node.type({ ...node.props, children: node.children });
      activeKey = prevKey;
      hookIdx = prevIdx;
      return expand(out, activeKey);
    }
    return { ...node, children: (node.children || []).map((c, idx) => expand(c, `${keyPrefix}.${idx}`)) };
  };
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out;
    if (Array.isArray(tree)) { for (const c of tree) findAll(c, pred, out); return out; }
    if (pred(tree)) out.push(tree);
    for (const c of tree.children || []) findAll(c, pred, out);
    return out;
  };
  const find = (tree, testId) => findAll(tree, n => n?.props?.['data-testid'] === testId)[0] || null;
  const textOf = tree => {
    if (tree == null || typeof tree === 'boolean') return '';
    if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
    if (Array.isArray(tree)) return tree.map(textOf).join('');
    const propText = [tree.props?.label, tree.props?.description, tree.props?.rightElement].map(textOf).join(' ');
    return propText + (tree.children || []).map(textOf).join('');
  };
  return {
    panels,
    currentOpts,
    renderSettings: () => { activeKey = 'settings'; hookIdx = 0; return expand(panels.Settings(), 'settings'); },
    renderEvents: () => { activeKey = 'events'; hookIdx = 0; return expand(panels.EventTable({ dashboard }), 'events'); },
    find,
    findAll,
    textOf
  };
}

test('decodeWorkspaceMetadata and decodeWorkspaceDetails decode protobuf field 7 URIs and ignore non-URIs', () => {
  const field7Only = Buffer.concat([
    bytesField(6, 'ab45e6ad-6689-4cf6-8519-c47091979a26'),
    bytesField(7, 'file:///C:/Users/alice/.orca/bots/gemini')
  ]);
  assert.deepEqual(decodeWorkspaceMetadata(field7Only), {
    name: 'gemini',
    path: 'C:/Users/alice/.orca/bots/gemini'
  });
  assert.deepEqual(decodeWorkspaceDetails(field7Only), {
    name: 'gemini',
    path: 'C:/Users/alice/.orca/bots/gemini',
    workspaces: [{ name: 'gemini', path: 'C:/Users/alice/.orca/bots/gemini' }]
  });

  const posixField7 = bytesField(7, 'file:///Users/alice/projects/YS');
  assert.deepEqual(decodeWorkspaceMetadata(posixField7), {
    name: 'YS',
    path: '/Users/alice/projects/YS'
  });

  const nonUriField7 = Buffer.concat([
    bytesField(7, 'outside-of-project'),
    bytesField(7, 'not-a-uri-value')
  ]);
  assert.equal(decodeWorkspaceMetadata(nonUriField7), null);
  assert.equal(decodeWorkspaceDetails(nonUriField7), null);

  // Field 1 retains priority over field 7 when both are present.
  const bothFields = Buffer.concat([
    bytesField(1, bytesField(1, 'file:///E:/PrimaryRepo')),
    bytesField(7, 'file:///E:/FallbackRepo')
  ]);
  assert.deepEqual(decodeWorkspaceMetadata(bothFields), {
    name: 'PrimaryRepo',
    path: 'E:/PrimaryRepo'
  });
});

test('Orca ACP settings default to false, validate booleans, and round-trip portably', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-orca-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.includeOrcaAcp, false);
  assert.equal(store.get().includeOrcaAcp, false);

  assert.throws(() => store.set({ includeOrcaAcp: 'yes' }), /设置/);
  store.set({ includeOrcaAcp: true });
  assert.equal(createSettingsStore(dir).get().includeOrcaAcp, true);

  const exported = exportSettingsPayload(store.get());
  assert.equal(exported.settings.includeOrcaAcp, true);
  assert.equal(sanitizeImportedSettings(exported).patch.includeOrcaAcp, true);

  assert.equal(store.reset().includeOrcaAcp, false);
});

test('Orca ACP disabled mode performs zero I/O on Orca paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-orca-zero-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, '.gemini', 'antigravity');
  const orcaDir = join(root, 'orca-custom', 'antigravity-acp');
  writeSyntheticConversationDb(primary, 'app-conv-1', { requestId: 'req-app-1', inTok: 100 });
  writeSyntheticConversationDb(orcaDir, 'orca-conv-1', { requestId: 'req-orca-1', inTok: 500 });

  const touched = [];
  const norm = p => String(p || '').replace(/\\/g, '/').toLowerCase();
  const orcaNeedle = norm(orcaDir);
  const origExists = fs.existsSync;
  const origReaddir = fs.readdirSync;
  const origStat = fs.statSync;
  const origReadFile = fs.readFileSync;
  const wrap = (name, orig) => (p, ...rest) => {
    const np = norm(p);
    if (np.includes(orcaNeedle) || np.includes('/orca/antigravity-chat')) touched.push(`${name}:${p}`);
    return orig(p, ...rest);
  };
  const m1 = t.mock.method(fs, 'existsSync', wrap('existsSync', origExists));
  const m2 = t.mock.method(fs, 'readdirSync', wrap('readdirSync', origReaddir));
  const m3 = t.mock.method(fs, 'statSync', wrap('statSync', origStat));
  const m4 = t.mock.method(fs, 'readFileSync', wrap('readFileSync', origReadFile));
  syncBuiltinESMExports();
  try {
    const dirs = resolveUsageDataDirs(primary, {
      includeCli: false,
      includeOrcaAcp: false,
      env: { ORCA_ANTIGRAVITY_DATA_DIR: orcaDir }
    });
    assert.deepEqual(dirs, [primary]);

    const dash = usageDashboard(primary, {
      includeCli: false,
      includeOrcaAcp: false,
      env: { ORCA_ANTIGRAVITY_DATA_DIR: orcaDir },
      maxAgeMs: 0
    });
    assert.equal(dash.requests.length, 1);
    assert.equal(dash.requests[0].id, 'req-app-1');
    assert.deepEqual(touched, []);
  } finally {
    m1.mock.restore();
    m2.mock.restore();
    m3.mock.restore();
    m4.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Orca discovers legacy and modern sessions beyond the registry limit without guessing accounts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-orca-sessions-'));
  t.after(async () => {
    clearAcpDiscoveryCaches();
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, '.gemini', 'antigravity');
  const base = process.platform === 'win32' ? join(root, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(root, 'Library', 'Application Support') : join(root, '.config');
  const legacy = join(base, 'orca', 'antigravity-chat', 'antigravity-acp');
  const sessions = join(base, 'orca', 'agy-sessions');
  const dirs = Array.from({length: 35}, (_, index) => join(sessions, index.toString(16).padStart(32, '0')));
  for (const dir of [primary, legacy, ...dirs, join(sessions, 'unrelated')]) mkdirSync(join(dir, 'conversations'), {recursive: true});
  writeSyntheticConversationDb(dirs[0], 'old-session', {requestId: 'old-session'});
  writeSyntheticConversationDb(dirs[34], 'last-session', {requestId: 'last-session'});
  writeFileSync(join(dirs[34], 'acp_token.json'), JSON.stringify({id_token_email: 'past@example.com'}));
  const options = {home: root, includeCli: false, includeOrcaAcp: true, scanProcesses: false, env: {}, force: true};
  const found = resolveUsageDataDirs(primary, options);
  assert.deepEqual(found, [primary, legacy, ...dirs]);
  const dashboard = usageDashboard(primary, options);
  assert.equal(dashboard.requests.length, 2);
  assert.equal(dashboard.requests.find(row => row.id === 'old-session').accountEmail, undefined);
  assert.equal(dashboard.requests.find(row => row.id === 'last-session').accountEmail, 'past@example.com');
});

test('Orca ACP discovery honors OS-standard paths and ORCA_ANTIGRAVITY_DATA_DIR, stays read-only, and attributes projects cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-orca-discover-'));
  t.after(async () => {
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, '.gemini', 'antigravity');
  const cliDir = join(root, '.gemini', 'antigravity-cli');
  const osBase = process.platform === 'win32'
    ? join(root, 'AppData', 'Roaming')
    : process.platform === 'darwin'
      ? join(root, 'Library', 'Application Support')
      : join(root, '.config');
  const orcaDir = join(osBase, 'orca', 'antigravity-chat', 'antigravity-acp');
  const sec = Math.floor(Date.now() / 1000) - 180;

  writeSyntheticConversationDb(primary, 'conv-app', { requestId: 'req-app', inTok: 150, sec });
  writeSyntheticConversationDb(cliDir, 'conv-cli-helper-1', {
    requestId: 'req-cli-helper-1',
    inTok: 180,
    sec: sec + 5,
    metadataBlob: bytesField(1, bytesField(1, 'file:///C:/Users/alice/AppData/Roaming/orca/acp-tool-free/run-DaatmH'))
  });
  writeSyntheticConversationDb(cliDir, 'conv-cli-helper-2', {
    requestId: 'req-cli-helper-2',
    inTok: 190,
    sec: sec + 8,
    metadataBlob: bytesField(1, bytesField(1, 'file:///C:/Users/alice/AppData/Roaming/orca/acp-tool-free/run-ToA7Px'))
  });
  writeSyntheticConversationDb(orcaDir, 'conv-orca-bot', {
    requestId: 'req-orca-bot',
    inTok: 420,
    sec: sec + 10,
    metadataBlob: Buffer.concat([bytesField(6, 'conv-orca-bot'), bytesField(7, 'file:///C:/Users/alice/.orca/bots/gemini')])
  });
  writeSyntheticConversationDb(orcaDir, 'conv-orca-unassigned', {
    requestId: 'req-orca-unassigned',
    inTok: 210,
    sec: sec + 15
  });

  // Sensitive settings/profile/oauth files in Orca ACP dir must never be read;
  // acp_token.json without an email falls back safely to unattributedExternal without leaking secrets.
  writeFileSync(join(orcaDir, 'acp_token.json'), JSON.stringify({ token: 'secret-acp' }));
  writeFileSync(join(orcaDir, 'settings.json'), JSON.stringify({ email: 'secret-orca@example.com' }));
  writeFileSync(join(orcaDir, 'profile.json'), JSON.stringify({ email: 'profile-orca@example.com' }));
  writeFileSync(join(orcaDir, 'oauth.json'), JSON.stringify({ email: 'oauth-orca@example.com' }));

  const forbiddenReads = [];
  const tokenReads = [];
  const origReadFile = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    const normalized = String(p || '').replace(/\\/g, '/').toLowerCase();
    if (normalized.endsWith('/antigravity-acp/settings.json') || normalized.endsWith('/profile.json') || normalized.endsWith('/oauth.json')) {
      forbiddenReads.push(String(p));
    }
    if (normalized.endsWith('/acp_token.json') || normalized.endsWith('/antigravity-oauth-token')) {
      tokenReads.push(String(p));
    }
    return origReadFile(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    clearAcpDiscoveryCaches();
    // Empty ORCA_ANTIGRAVITY_DATA_DIR disables Orca discovery even when includeOrcaAcp is true.
    assert.deepEqual(
      resolveUsageDataDirs(primary, { includeCli: false, includeOrcaAcp: true, env: { ORCA_ANTIGRAVITY_DATA_DIR: '' } }),
      [primary]
    );

    const discovered = resolveUsageDataDirs(primary, { includeCli: true, includeOrcaAcp: true, env: {} });
    assert.deepEqual(discovered, [primary, cliDir, orcaDir]);

    // When readExternalAcpEmail is false, even acp_token.json is never read.
    tokenReads.length = 0;
    const noEmailDash = usageDashboard(primary, { includeCli: true, includeOrcaAcp: true, readExternalAcpEmail: false, env: {}, force: true });
    assert.equal(forbiddenReads.length, 0);
    assert.equal(tokenReads.length, 0);
    assert.equal(noEmailDash.requests.filter(r => r.source === 'orca').every(r => r.unattributedExternal === true && r.accountEmail === undefined), true);

    const dash = usageDashboard(primary, { includeCli: true, includeOrcaAcp: true, env: {}, force: true });
    assert.equal(forbiddenReads.length, 0);
    assert.equal(JSON.stringify(dash).includes('secret-acp'), false);
    assert.equal(existsSync(join(orcaDir, 'plugin_data')), false, 'Must never write plugin_data inside Orca ACP dir');

    const orcaEvents = dash.requests.filter(r => r.source === 'orca');
    assert.equal(orcaEvents.length, 2);
    for (const evt of orcaEvents) {
      assert.equal(evt.unattributedExternal, true);
      assert.equal(evt.accountEmail, undefined);
    }

    const botEvt = orcaEvents.find(r => r.id === 'req-orca-bot');
    assert.equal(botEvt.projectName, 'Orca (gemini)');
    assert.equal(botEvt.projectPath, 'C:/Users/alice/.orca/bots/gemini');

    const fallbackEvt = orcaEvents.find(r => r.id === 'req-orca-unassigned');
    assert.equal(fallbackEvt.projectName, 'Orca (agy)');
    assert.equal(fallbackEvt.projectPath, '');

    const helper1 = dash.requests.find(r => r.id === 'req-cli-helper-1');
    const helper2 = dash.requests.find(r => r.id === 'req-cli-helper-2');
    assert.equal(helper1.projectName, 'Orca (ACP)');
    assert.equal(helper2.projectName, 'Orca (ACP)');
    assert.equal(helper1.projectPath, 'C:/Users/alice/AppData/Roaming/orca/acp-tool-free');

    const projects = summarizeProjects(dash.requests);
    assert.ok(projects.some(p => p.name === 'Orca (gemini)' && p.requests === 1));
    assert.ok(projects.some(p => p.name === 'Orca (ACP)' && p.requests === 2));
    assert.ok(projects.some(p => p.name === 'Orca (agy)' && p.requests === 1));

    const fullRange = { start: 0, end: Date.now() + 60_000 };
    assert.equal(normalizeUsageSource('orca'), 'orca');
    assert.equal(summarizeRequests(dash.requests, fullRange, [], { source: 'orca' }).requests.length, 2);

    // Turning includeOrcaAcp off hides orphaned Orca external archives cleanly.
    const disabled = usageDashboard(primary, { includeCli: false, includeOrcaAcp: false, env: {}, force: true });
    assert.equal(disabled.requests.some(r => r.source === 'orca'), false);
  } finally {
    clearAcpDiscoveryCaches();
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Orca ACP attributes local id_token_email into matching account quota without leaking secrets or reading forbidden files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-orca-email-quota-'));
  t.after(async () => {
    clearAcpDiscoveryCaches();
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, '.gemini', 'antigravity');
  const orcaDir = join(root, 'orca-custom', 'antigravity-acp');
  const nowMs = Date.now();
  const sec = Math.floor(nowMs / 1000) - 90;

  writeSyntheticConversationDb(primary, 'conv-app', { requestId: 'req-app', model: 'Gemini 4 Neon', inTok: 1000000, outTok: 50000, sec });
  writeSyntheticConversationDb(orcaDir, 'conv-orca-1', { requestId: 'req-orca-1', model: 'Gemini 4 Neon', inTok: 500000, outTok: 25000, sec: sec + 5 });
  writeSyntheticConversationDb(orcaDir, 'conv-orca-2', { requestId: 'req-orca-2', model: 'Gemini 4 Neon', inTok: 500000, outTok: 25000, sec: sec + 10 });

  writeFileSync(join(orcaDir, 'acp_token.json'), JSON.stringify({
    id_token_email: 'OrcaUser@Example.com',
    access_token: 'ya29.SECRET-ORCA-ACCESS',
    refresh_token: '1//SECRET-ORCA-REFRESH'
  }));
  writeFileSync(join(orcaDir, 'settings.json'), JSON.stringify({ email: 'wrong-settings@example.com' }));
  writeFileSync(join(orcaDir, 'profile.json'), JSON.stringify({ email: 'wrong-profile@example.com' }));
  writeFileSync(join(orcaDir, 'oauth.json'), JSON.stringify({ email: 'wrong-oauth@example.com' }));

  const forbiddenReads = [];
  const origReadFile = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    const normalized = String(p || '').replace(/\\/g, '/').toLowerCase();
    if (normalized.endsWith('/settings.json') || normalized.endsWith('/profile.json') || normalized.endsWith('/oauth.json')) {
      forbiddenReads.push(String(p));
    }
    return origReadFile(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    clearAcpDiscoveryCaches();
    const dash = usageDashboard(primary, {
      includeCli: false,
      includeOrcaAcp: true,
      env: { ORCA_ANTIGRAVITY_DATA_DIR: orcaDir },
      force: true
    });
    assert.deepEqual(forbiddenReads, []);
    const serialized = JSON.stringify(dash);
    assert.equal(serialized.includes('SECRET-ORCA-ACCESS'), false);
    assert.equal(serialized.includes('SECRET-ORCA-REFRESH'), false);

    const orcaEvents = dash.requests.filter(r => r.source === 'orca');
    assert.equal(orcaEvents.length, 2);
    for (const evt of orcaEvents) {
      assert.equal(evt.accountEmail, 'orcauser@example.com');
      assert.equal(evt.unattributedExternal, undefined);
    }

    const rates = [{ model: 'gemini-neon', input: 2, output: 12, cache: 0.2 }];
    const groups = [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.9, resetTimeMs: nowMs + 4 * 3600_000 }] }];

    const matchTracker = createQuotaTracker(join(root, 'quota-orca-match'));
    const matchEst = matchTracker.observe(groups, dash.requests, rates, nowMs, 'orcauser@example.com', { includeCli: false, includeOrcaAcp: true });
    assert.equal(matchEst.estimates[0].observedRequests, 3);

    const otherTracker = createQuotaTracker(join(root, 'quota-orca-other'));
    const otherEst = otherTracker.observe(groups, dash.requests, rates, nowMs, 'other@example.com', { includeCli: false, includeOrcaAcp: true });
    assert.equal(otherEst.estimates[0].observedRequests, 1);

    const prepared = preparePeerRequests(dash.requests, {
      deviceId: 'peer-1',
      deviceName: 'Peer Box',
      fallbackEmail: 'desktop@example.com',
      now: nowMs
    });
    const syncedOrca = prepared.find(r => r.id === 'req-orca-1');
    assert.equal(syncedOrca?.accountEmail, 'orcauser@example.com');
    assert.equal(syncedOrca?.unattributedExternal, undefined);
  } finally {
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('usage-sync preserves Orca external attribution and filters by includeOrcaAcp', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-orca-sync-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const now = Date.now();

  const prepared = preparePeerRequests([
    { id: 'req-app', source: 'app', conversationId: 'c1', timestampMs: now - 10_000, model: 'Gemini 4 Neon', inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, retryErrors: [] },
    { id: 'req-orca', source: 'orca', conversationId: 'c2', projectName: 'Orca (gemini)', timestampMs: now - 5_000, model: 'Gemini 4 Hydrogen (High)', inputTokens: 200, cacheReadTokens: 0, outputTokens: 40, retryErrors: [] }
  ], {
    deviceId: 'peer-1',
    deviceName: 'Peer Box',
    fallbackEmail: 'desktop@example.com',
    now
  });
  const syncedOrca = prepared.find(r => r.id === 'req-orca');
  assert.equal(syncedOrca.source, 'orca');
  assert.equal(syncedOrca.unattributedExternal, true);
  assert.equal(syncedOrca.accountEmail, '');

  const sanitized = sanitizePeerRequest(syncedOrca, { deviceId: 'peer-1', deviceName: 'Peer Box' });
  assert.equal(sanitized.source, 'orca');
  assert.equal(sanitized.unattributedExternal, true);

  const syncDir = join(dataDir, 'sync-folder');
  mkdirSync(syncDir, { recursive: true });
  const peerSnapshot = buildPeerSnapshot({
    deviceId: 'peer-remote-1234',
    deviceName: 'Remote',
    requests: prepared,
    now
  });
  writeFileSync(join(syncDir, 'device-peer-remote-1234.json'), JSON.stringify(peerSnapshot));

  let curSettings = { syncEnabled: true, syncDir, includeCliUsage: true, includeT3Acp: false, includeOrcaAcp: false };
  const sync = createUsageSyncCoordinator({
    dataDir,
    home: dataDir,
    env: {},
    appDataDirGetter: () => join(dataDir, '.gemini', 'antigravity'),
    settingsGetter: () => curSettings
  });
  return sync.refreshPeers({ peerReadTimeoutMs: 2000 }).then(() => {
    const offDash = sync.mergedDashboard({ force: true });
    assert.equal(offDash.requests.some(r => r.source === 'orca'), false);

    curSettings = { ...curSettings, includeOrcaAcp: true };
    const onDash = sync.mergedDashboard({ force: true });
    assert.equal(onDash.requests.some(r => r.id === 'req-orca' && r.source === 'orca'), true);
  });
});

test('Settings extraUsageSources consolidates Orca into External ACP toggle and EventTable renders Orca pill cleanly without middle dots', () => {
  const now = Date.now();
  const dashboard = {
    requests: [
      { id: 'r-app', conversationId: 'c1', source: 'app', timestampMs: now - 30_000, model: 'Gemini 4 Neon', inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, status: 'success', retryErrors: [] },
      { id: 'r-orca', conversationId: 'c2', source: 'orca', unattributedExternal: true, projectName: 'Orca (gemini)', timestampMs: now - 10_000, model: 'Gemini 4 Hydrogen (High)', inputTokens: 150, cacheReadTokens: 0, outputTokens: 30, status: 'success', retryErrors: [] }
    ]
  };
  const ui = createPanelsContext({ dashboard });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();

  const groupPanel = ui.find(tree, 'agy-extra-usage-sources-panel');
  assert.equal(ui.find(groupPanel, 'agy-setting-row-includeOrcaAcp'), null, 'Redundant per-client Orca toggle must be consolidated into includeExternalAcp');
  assert.ok(ui.find(groupPanel, 'agy-setting-row-includeExternalAcp'));
  ui.find(groupPanel, 'agy-setting-includeExternalAcp').props.onCheckedChange(true);
  assert.equal(ui.currentOpts.includeExternalAcp, true);
  tree = ui.renderSettings();
  assert.match(ui.textOf(ui.find(tree, 'agy-setting-row-extraUsageSources')), /2 \/ 3/);

  const searchInput = ui.find(tree, 'agy-settings-search');
  searchInput.props.onChange({ target: { value: 'Orca' } });
  const filtered = ui.renderSettings();
  assert.ok(ui.find(filtered, 'agy-setting-row-extraUsageSources'));

  const eventsTree = ui.renderEvents();
  const orcaPills = ui.findAll(eventsTree, n => n?.props?.className === 'pt-source-tag' && n?.props?.['data-source'] === 'orca');
  assert.equal(orcaPills.length, 1);
  assert.equal(ui.textOf(orcaPills[0]).trim(), 'Orca');
  assert.equal(orcaPills[0].props.translate, 'no');
  assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(ui.textOf(eventsTree)), false);
});
