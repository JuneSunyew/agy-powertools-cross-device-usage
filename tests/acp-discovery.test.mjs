import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import {
  clearAcpDiscoveryCaches,
  discoverExternalAcpSources,
  EXTERNAL_ACP_SOURCES,
  isExternalAcpSource,
  loadDiscoveredAcpRegistry,
  parseAcpProcessCommandLine,
  readExternalAcpEmail,
  saveDiscoveredAcpRegistry,
  scanRunningAcpProcesses
} from '../lib/acp-discovery.mjs';
import { flushPendingAnalyticsWrites, resolveUsageDataDirs, usageDashboard } from '../lib/analytics.mjs';
import { normalizeUsageSource, summarizeRequests } from '../lib/dashboard.mjs';
import { createQuotaTracker } from '../lib/quota.mjs';
import { createSshAccountStore } from '../lib/ssh-account.mjs';
import { buildRemoteWorkerCode } from '../lib/ssh-remote.mjs';
import {
  buildPeerSnapshot,
  createUsageSyncCoordinator,
  preparePeerRequests,
  sanitizePeerRequest
} from '../lib/usage-sync.mjs';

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
  model = 'Gemini 4 Neon',
  inTok = 500000,
  cacheTok = 0,
  outTok = 25000,
  sec = Math.floor(Date.now() / 1000) - 60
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
  } finally {
    db.close();
  }
  return dbPath;
}

function makeFakeJwt(payloadObj, headerObj = { alg: 'RS256', typ: 'JWT' }) {
  const h = Buffer.from(JSON.stringify(headerObj), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const s = Buffer.from('signature-bytes', 'utf8').toString('base64url');
  return `${h}.${p}.${s}`;
}

test('EXTERNAL_ACP_SOURCES and isExternalAcpSource classify external sources accurately', () => {
  assert.deepEqual([...EXTERNAL_ACP_SOURCES].sort(), ['acp', 'orca', 't3']);
  assert.equal(isExternalAcpSource('t3'), true);
  assert.equal(isExternalAcpSource('orca'), true);
  assert.equal(isExternalAcpSource('acp'), true);
  assert.equal(isExternalAcpSource('app'), false);
  assert.equal(isExternalAcpSource('cli'), false);
  assert.equal(isExternalAcpSource('safety'), false);
  assert.equal(isExternalAcpSource(''), false);
});

test('parseAcpProcessCommandLine parses Windows and POSIX ACP invocations and rejects non-ACP commands', () => {
  // Windows T3 Code with spaces in executable and --gemini-dir
  const winT3 = parseAcpProcessCommandLine(
    '"C:\\Program Files\\Antigravity\\agy.exe" acp --gemini-dir "C:\\Users\\alice\\My Data\\.t3\\userdata\\providers\\antigravity\\abc12345" --app-data-dir antigravity-acp',
    { home: 'C:\\Users\\alice', platform: 'win32' }
  );
  assert.deepEqual(winT3, {
    dataDir: 'C:\\Users\\alice\\My Data\\.t3\\userdata\\providers\\antigravity\\abc12345\\antigravity-acp',
    source: 't3',
    label: 'T3 Code'
  });

  // Windows Orca using --app-data-dir= syntax
  const winOrca = parseAcpProcessCommandLine(
    'agy.exe acp --app-data-dir="C:\\Users\\alice\\AppData\\Roaming\\orca\\antigravity-chat\\antigravity-acp"',
    { home: 'C:\\Users\\alice', platform: 'win32' }
  );
  assert.deepEqual(winOrca, {
    dataDir: 'C:\\Users\\alice\\AppData\\Roaming\\orca\\antigravity-chat\\antigravity-acp',
    source: 'orca',
    label: 'Orca'
  });

  // Windows language_server with underscore flags
  const winLs = parseAcpProcessCommandLine(
    '"C:\\Tools\\language_server_windows_x64.exe" --gemini_dir=C:\\Users\\alice\\AppData\\Roaming\\t3code\\p1 --app_data_dir=antigravity-acp',
    { home: 'C:\\Users\\alice', platform: 'win32' }
  );
  assert.deepEqual(winLs, {
    dataDir: 'C:\\Users\\alice\\AppData\\Roaming\\t3code\\p1\\antigravity-acp',
    source: 't3',
    label: 'T3 Code'
  });

  // POSIX macOS Zed with quoted spaces
  const macZed = parseAcpProcessCommandLine(
    '/usr/local/bin/antigravity acp --app-data-dir="/Users/alice/Library/Application Support/Zed/antigravity-acp"',
    { home: '/Users/alice', platform: 'darwin' }
  );
  assert.deepEqual(macZed, {
    dataDir: '/Users/alice/Library/Application Support/Zed/antigravity-acp',
    source: 'acp',
    label: 'Zed'
  });

  // POSIX ps -axww unquoted path with spaces in Application Support
  const macConductor = parseAcpProcessCommandLine(
    '/usr/local/bin/agy acp --app-data-dir /Users/alice/Library/Application Support/Conductor/antigravity-acp --log-level info',
    { home: '/Users/alice', platform: 'darwin' }
  );
  assert.deepEqual(macConductor, {
    dataDir: '/Users/alice/Library/Application Support/Conductor/antigravity-acp',
    source: 'acp',
    label: 'Conductor'
  });

  // POSIX Linux language_server with OpenCode and underscore flags
  const linuxOpenCode = parseAcpProcessCommandLine(
    '/opt/agy/language_server_linux_x64 --gemini_dir=/home/alice/.local/share/opencode --app_data_dir=antigravity-acp',
    { home: '/home/alice', platform: 'linux' }
  );
  assert.deepEqual(linuxOpenCode, {
    dataDir: '/home/alice/.local/share/opencode/antigravity-acp',
    source: 'acp',
    label: 'OpenCode'
  });

  // POSIX tilde expansion and generic fallback label
  const tildeGeneric = parseAcpProcessCommandLine(
    'agy acp --gemini-dir ~/.gemini --app-data-dir antigravity-acp',
    { home: '/home/alice', platform: 'linux' }
  );
  assert.deepEqual(tildeGeneric, {
    dataDir: '/home/alice/.gemini/antigravity-acp',
    source: 'acp',
    label: 'Antigravity ACP'
  });

  // Non-ACP processes must be rejected
  assert.equal(parseAcpProcessCommandLine('agy chat --app-data-dir /tmp/x', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('antigravity --version', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('node server.js acp --app-data-dir /tmp/x', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('language_server_linux_x64 --app_data_dir antigravity', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('language_server_linux_x64 --app_data_dir /Users/alice/.gemini/antigravity', { platform: 'darwin' }), null);
  assert.equal(parseAcpProcessCommandLine('agy acp --app-data-dir relative-only', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('agy acp', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine('', { platform: 'linux' }), null);
  assert.equal(parseAcpProcessCommandLine(null, { platform: 'linux' }), null);
});

test('scanRunningAcpProcesses enforces cross-platform shell:false args and 60s throttling', t => {
  t.after(() => clearAcpDiscoveryCaches());
  clearAcpDiscoveryCaches();

  const calls = [];
  const winMock = (file, args, opts) => {
    calls.push({ file, args, opts });
    return [
      '"C:\\bin\\agy.exe" acp --app-data-dir "C:\\Users\\alice\\AppData\\Roaming\\Zed\\antigravity-acp"',
      'node.exe app.js --app-data-dir C:\\ignored'
    ].join('\r\n');
  };

  const r1 = scanRunningAcpProcesses({ platform: 'win32', home: 'C:\\Users\\alice', execFileFn: winMock, now: 10_000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.equal(calls[0].args[0], '-NoProfile');
  assert.equal(calls[0].args[1], '-NonInteractive');
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.timeout, 3000);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].label, 'Zed');

  // Within 60s window: cached without calling execFileFn again
  const r2 = scanRunningAcpProcesses({ platform: 'win32', home: 'C:\\Users\\alice', execFileFn: winMock, now: 40_000 });
  assert.equal(calls.length, 1);
  assert.equal(r2.length, 1);

  // force: true bypasses throttle
  scanRunningAcpProcesses({ platform: 'win32', home: 'C:\\Users\\alice', execFileFn: winMock, now: 41_000, force: true });
  assert.equal(calls.length, 2);

  // After 60s window: rescans
  scanRunningAcpProcesses({ platform: 'win32', home: 'C:\\Users\\alice', execFileFn: winMock, now: 105_000 });
  assert.equal(calls.length, 3);

  // POSIX uses /bin/ps -axww -o args= with shell: false
  const posixCalls = [];
  const posixMock = (file, args, opts) => {
    posixCalls.push({ file, args, opts });
    return '/usr/local/bin/agy acp --app-data-dir /Users/alice/.opencode/antigravity-acp\n';
  };
  const pr = scanRunningAcpProcesses({ platform: 'darwin', home: '/Users/alice', execFileFn: posixMock, now: 10_000 });
  assert.equal(posixCalls[0].file, '/bin/ps');
  assert.deepEqual(posixCalls[0].args, ['-axww', '-o', 'args=']);
  assert.equal(posixCalls[0].opts.shell, false);
  assert.equal(pr[0]?.label, 'OpenCode');

  // Errors never throw and return []
  const errRes = scanRunningAcpProcesses({
    platform: 'linux',
    execFileFn: () => { throw new Error('spawn failed'); },
    now: 20_000
  });
  assert.deepEqual(errRes, []);
});

test('process discovery persists discovered-acp-dirs.json inside primary dir only and survives client exit', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-registry-'));
  t.after(() => {
    clearAcpDiscoveryCaches();
    rmSync(root, { recursive: true, force: true });
  });

  const primary = join(root, '.gemini', 'antigravity');
  const cliDir = join(root, '.gemini', 'antigravity-cli');
  const zedDir = join(root, 'Zed', 'antigravity-acp');
  mkdirSync(join(primary, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });
  mkdirSync(join(zedDir, 'conversations'), { recursive: true });

  const runningExec = () => [
    `agy acp --app-data-dir "${primary}"`,
    `agy acp --app-data-dir "${cliDir}"`,
    `agy acp --app-data-dir "${zedDir}"`
  ].join('\n');

  clearAcpDiscoveryCaches();
  const live = discoverExternalAcpSources(primary, {
    includeExternalAcp: true,
    execFileFn: runningExec,
    now: 1_700_000_000_000
  });
  assert.equal(live.length, 1, 'Primary Desktop and CLI dirs must be excluded from external ACP sources');
  assert.equal(live[0].source, 'acp');
  assert.equal(live[0].label, 'Zed');
  assert.equal(live[0].origin, 'process');
  assert.equal(live[0].enabled, true);
  assert.match(live[0].id, /^acp-[a-f0-9]{12}$/);

  // Persisted ONLY inside primary plugin_data, NEVER inside Zed ACP dir
  const registryPath = join(primary, 'plugin_data', 'agy-powertools', 'discovered-acp-dirs.json');
  assert.equal(existsSync(registryPath), true);
  assert.equal(existsSync(join(zedDir, 'plugin_data')), false);
  const loadedReg = loadDiscoveredAcpRegistry(primary);
  assert.equal(loadedReg.length, 1);
  assert.equal(loadedReg[0].label, 'Zed');

  // After client exits (process list empty), persisted registry remembers Zed across restarts
  clearAcpDiscoveryCaches();
  const afterExit = discoverExternalAcpSources(primary, {
    includeExternalAcp: true,
    execFileFn: () => '',
    now: 1_700_000_100_000
  });
  assert.equal(afterExit.length, 1);
  assert.equal(afterExit[0].id, live[0].id);
  assert.equal(afterExit[0].origin, 'registry');
  assert.equal(afterExit[0].label, 'Zed');

  // Registry caps at 32 entries
  const manyEntries = Array.from({ length: 40 }, (_, idx) => ({
    dataDir: join(root, `client-${idx}`, 'antigravity-acp'),
    source: 'acp',
    label: `Client ${idx}`,
    discoveredAtMs: 1000 + idx,
    lastSeenAtMs: 1000 + idx
  }));
  const saved = saveDiscoveredAcpRegistry(primary, manyEntries);
  assert.equal(saved.length, 32);
  assert.equal(loadDiscoveredAcpRegistry(primary).length, 32);
});

test('readExternalAcpEmail reads id_token_email and offline JWT, caches by stat, rejects symlinks and oversized files, and ignores forbidden files', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-email-'));
  t.after(() => {
    clearAcpDiscoveryCaches();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Direct id_token_email + stat cache hit
  const dir1 = join(root, 'dir-1');
  mkdirSync(dir1, { recursive: true });
  const tok1 = join(dir1, 'antigravity-oauth-token');
  writeFileSync(tok1, JSON.stringify({
    id_token_email: 'Alice@Example.COM',
    token: { access_token: 'ya29.SECRET-ACCESS', refresh_token: '1//SECRET-REFRESH' }
  }));
  writeFileSync(join(dir1, 'settings.json'), JSON.stringify({ email: 'wrong-settings@example.com' }));
  writeFileSync(join(dir1, 'profile.json'), JSON.stringify({ email: 'wrong-profile@example.com' }));
  writeFileSync(join(dir1, 'oauth.json'), JSON.stringify({ email: 'wrong-oauth@example.com' }));

  const reads = [];
  const origReadFile = fs.readFileSync;
  const mockRead = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    reads.push(String(p));
    return origReadFile(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    clearAcpDiscoveryCaches();
    assert.equal(readExternalAcpEmail(dir1), 'alice@example.com');
    assert.equal(reads.length, 1);
    assert.equal(reads.some(p => /settings\.json|profile\.json|oauth\.json/i.test(p)), false);

    // Second call with unchanged mtime+size hits stat cache -> zero extra readFileSync calls
    assert.equal(readExternalAcpEmail(dir1), 'alice@example.com');
    assert.equal(reads.length, 1);

    // force: true re-reads
    assert.equal(readExternalAcpEmail(dir1, { force: true }), 'alice@example.com');
    assert.equal(reads.length, 2);

    // Updating file invalidates stat cache
    writeFileSync(tok1, JSON.stringify({ id_token_email: 'alice-updated@example.com' }));
    const nextSec = Math.floor(Date.now() / 1000) + 10;
    utimesSync(tok1, nextSec, nextSec);
    assert.equal(readExternalAcpEmail(dir1), 'alice-updated@example.com');
    assert.equal(reads.length, 3);
  } finally {
    mockRead.mock.restore();
    syncBuiltinESMExports();
  }

  // 2. Offline JWT id_token fallback in acp_token.json (and rejects alg: none)
  const dirJwt = join(root, 'dir-jwt');
  mkdirSync(dirJwt, { recursive: true });
  writeFileSync(join(dirJwt, 'acp_token.json'), JSON.stringify({
    token: { id_token: makeFakeJwt({ email: 'JwtUser@Example.com' }) }
  }));
  assert.equal(readExternalAcpEmail(dirJwt), 'jwtuser@example.com');

  const dirAlgNone = join(root, 'dir-alg-none');
  mkdirSync(dirAlgNone, { recursive: true });
  writeFileSync(join(dirAlgNone, 'acp_token.json'), JSON.stringify({
    id_token: makeFakeJwt({ email: 'spoof@example.com' }, { alg: 'none', typ: 'JWT' })
  }));
  assert.equal(readExternalAcpEmail(dirAlgNone), '');

  // 3. Oversized file (> 64 KB) is rejected without reading
  const dirBig = join(root, 'dir-big');
  mkdirSync(dirBig, { recursive: true });
  const bigPad = 'x'.repeat(65 * 1024);
  writeFileSync(join(dirBig, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'big@example.com', pad: bigPad }));
  assert.equal(readExternalAcpEmail(dirBig), '');

  // 4. Symlinked token file is rejected
  const dirSym = join(root, 'dir-sym');
  mkdirSync(dirSym, { recursive: true });
  const externalSecret = join(root, 'outside-secret.json');
  writeFileSync(externalSecret, JSON.stringify({ id_token_email: 'symlink@example.com' }));
  let symlinkCreated = false;
  try {
    symlinkSync(externalSecret, join(dirSym, 'antigravity-oauth-token'));
    symlinkCreated = true;
  } catch { /* Windows without symlink privilege skips symlink assertion cleanly. */ }
  if (symlinkCreated) {
    assert.equal(readExternalAcpEmail(dirSym), '');
  }

  // 5. Forbidden files alone produce empty email
  const dirForbiddenOnly = join(root, 'dir-forbidden');
  mkdirSync(dirForbiddenOnly, { recursive: true });
  writeFileSync(join(dirForbiddenOnly, 'settings.json'), JSON.stringify({ email: 'settings@example.com' }));
  writeFileSync(join(dirForbiddenOnly, 'profile.json'), JSON.stringify({ email: 'profile@example.com' }));
  writeFileSync(join(dirForbiddenOnly, 'oauth.json'), JSON.stringify({ email: 'oauth@example.com' }));
  assert.equal(readExternalAcpEmail(dirForbiddenOnly), '');
});

test('extraAcpDirs and disabledAcpSourceIds support tilde expansion, per-source disabling, and prevent disabled archive leakage', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-extra-disable-'));
  t.after(async () => {
    clearAcpDiscoveryCaches();
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });

  const primary = join(root, '.gemini', 'antigravity');
  const customAcp = join(root, 'OpenCode', 'antigravity-acp');
  const invalidNoConv = join(root, 'NoConvClient');
  mkdirSync(invalidNoConv, { recursive: true });
  const sec = Math.floor(Date.now() / 1000) - 90;

  writeSyntheticConversationDb(primary, 'conv-app', { requestId: 'req-app', sec });
  writeSyntheticConversationDb(customAcp, 'conv-custom', { requestId: 'req-custom', sec: sec + 5 });
  writeFileSync(join(customAcp, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'alice@example.com' }));

  clearAcpDiscoveryCaches();
  const discovered = discoverExternalAcpSources(primary, {
    home: root,
    extraAcpDirs: ['~/OpenCode/antigravity-acp', invalidNoConv, join(root, '..', 'escape')]
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].source, 'acp');
  assert.equal(discovered[0].label, 'OpenCode');
  assert.equal(discovered[0].origin, 'manual');
  assert.equal(discovered[0].accountEmail, 'alice@example.com');
  assert.equal(discovered[0].enabled, true);

  // Enabled run populates external archive cache
  const enabledDash = usageDashboard(primary, {
    includeCli: false,
    includeExternalAcp: true,
    scanProcesses: false,
    home: root,
    extraAcpDirs: ['~/OpenCode/antigravity-acp'],
    force: true
  });
  assert.equal(enabledDash.requests.some(r => r.id === 'req-custom' && r.source === 'acp' && r.acpLabel === 'OpenCode' && r.projectName === 'OpenCode'), true);

  // Disabling via disabledAcpSourceIds marks enabled=false in discovery and hides live + archived events
  const sourceId = discovered[0].id;
  const withDisabled = discoverExternalAcpSources(primary, {
    home: root,
    extraAcpDirs: ['~/OpenCode/antigravity-acp'],
    disabledAcpSourceIds: [sourceId]
  });
  assert.equal(withDisabled.length, 1);
  assert.equal(withDisabled[0].enabled, false);

  assert.deepEqual(
    resolveUsageDataDirs(primary, {
      includeCli: false,
      home: root,
      extraAcpDirs: ['~/OpenCode/antigravity-acp'],
      disabledAcpSourceIds: [sourceId]
    }),
    [primary]
  );

  const disabledDash = usageDashboard(primary, {
    includeCli: false,
    includeExternalAcp: true,
    scanProcesses: false,
    home: root,
    extraAcpDirs: ['~/OpenCode/antigravity-acp'],
    disabledAcpSourceIds: [sourceId],
    force: true
  });
  assert.equal(disabledDash.requests.some(r => r.id === 'req-custom'), false, 'Disabled ACP source must not leak live or archived events');
});

test('end-to-end usageDashboard + quota.observe + usage-sync isolate multi-account T3, Orca, and custom ACP requests accurately', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-acp-e2e-'));
  t.after(async () => {
    clearAcpDiscoveryCaches();
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });

  const primary = join(root, '.gemini', 'antigravity');
  const t3Home = join(root, '.t3');
  const t3Acp = join(t3Home, 'userdata', 'providers', 'antigravity', 'p1', 'antigravity-acp');
  const orcaAcp = join(root, 'orca-data', 'antigravity-acp');
  const zedAcp = join(root, 'Zed', 'antigravity-acp');
  const openCodeBobAcp = join(root, 'OpenCode', 'antigravity-acp');
  const unattrAcp = join(root, 'Conductor', 'antigravity-acp');

  const nowMs = Date.now();
  const sec = Math.floor(nowMs / 1000) - 180;

  writeSyntheticConversationDb(primary, 'conv-app', { requestId: 'req-app', model: 'Gemini 4 Neon', inTok: 1_000_000, outTok: 50_000, sec });
  writeSyntheticConversationDb(t3Acp, 'conv-t3', { requestId: 'req-t3', model: 'Gemini 4 Neon', inTok: 500_000, outTok: 25_000, sec: sec + 10 });
  writeSyntheticConversationDb(orcaAcp, 'conv-orca', { requestId: 'req-orca', model: 'Gemini 4 Neon', inTok: 500_000, outTok: 25_000, sec: sec + 20 });
  writeSyntheticConversationDb(zedAcp, 'conv-zed', { requestId: 'req-zed', model: 'Gemini 4 Neon', inTok: 500_000, outTok: 25_000, sec: sec + 30 });
  writeSyntheticConversationDb(openCodeBobAcp, 'conv-bob', { requestId: 'req-bob-opencode', model: 'Gemini 4 Neon', inTok: 500_000, outTok: 25_000, sec: sec + 40 });
  writeSyntheticConversationDb(unattrAcp, 'conv-unattr', { requestId: 'req-unattr-conductor', model: 'Gemini 4 Neon', inTok: 500_000, outTok: 25_000, sec: sec + 50 });

  writeFileSync(join(t3Acp, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'alice@example.com', access_token: 'ya29.SECRET-1' }));
  writeFileSync(join(orcaAcp, 'acp_token.json'), JSON.stringify({ id_token_email: 'alice@example.com', refresh_token: '1//SECRET-2' }));
  writeFileSync(join(zedAcp, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'alice@example.com' }));
  writeFileSync(join(openCodeBobAcp, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'bob@example.com' }));
  // Conductor has no token file -> stays unattributedExternal

  clearAcpDiscoveryCaches();
  const dash = usageDashboard(primary, {
    includeCli: false,
    includeExternalAcp: true,
    scanProcesses: false,
    home: root,
    env: { T3CODE_HOME: t3Home, ORCA_ANTIGRAVITY_DATA_DIR: orcaAcp },
    extraAcpDirs: [zedAcp, openCodeBobAcp, unattrAcp],
    force: true
  });

  assert.equal(dash.requests.length, 6);
  assert.equal(normalizeUsageSource('acp'), 'acp');
  const acpSummary = summarizeRequests(dash.requests, { start: 0, end: nowMs + 60_000 }, [], { source: 'acp' });
  assert.equal(acpSummary.requests.length, 3);

  const byId = new Map(dash.requests.map(r => [r.id, r]));
  assert.equal(byId.get('req-t3')?.accountEmail, 'alice@example.com');
  assert.equal(byId.get('req-orca')?.accountEmail, 'alice@example.com');
  assert.equal(byId.get('req-zed')?.accountEmail, 'alice@example.com');
  assert.equal(byId.get('req-zed')?.acpLabel, 'Zed');
  assert.equal(byId.get('req-bob-opencode')?.accountEmail, 'bob@example.com');
  assert.equal(byId.get('req-unattr-conductor')?.unattributedExternal, true);
  assert.equal(byId.get('req-unattr-conductor')?.accountEmail, undefined);

  // Quota calibration for alice@example.com counts Desktop + T3 + Orca + Zed (4 requests),
  // strictly excluding Bob's OpenCode request and unattributed Conductor request!
  const rates = [{ model: 'gemini-neon', input: 2, output: 12, cache: 0.2 }];
  const groups = [
    {
      displayName: 'Gemini',
      buckets: [
        { bucketId: 'gemini-5h', remainingFraction: 0.8, resetTimeMs: nowMs + 4 * 3600_000 },
        { bucketId: 'gemini-weekly', remainingFraction: 0.9, resetTimeMs: nowMs + 6 * 86_400_000 }
      ]
    }
  ];

  const aliceQuotaDir = join(root, 'quota-alice');
  const aliceTracker = createQuotaTracker(aliceQuotaDir);
  const aliceRes = aliceTracker.observe(groups, dash.requests, rates, nowMs, 'alice@example.com', {
    includeCli: false,
    includeExternalAcp: true
  });
  const alice5h = aliceRes.estimates.find(e => e.bucketId === 'gemini-5h');
  const aliceWeekly = aliceRes.estimates.find(e => e.bucketId === 'gemini-weekly');
  assert.equal(alice5h.observedRequests, 4, 'Alice 5h quota must count Desktop + T3 + Orca + Zed');
  assert.equal(aliceWeekly.observedRequests, 4, 'Alice weekly quota must count Desktop + T3 + Orca + Zed');
  // Cost: app=(1M*2 + 50k*12)/1M = 2.6, each of 3 ext=(0.5M*2 + 25k*12)/1M = 1.3 => total = 6.5
  assert.ok(Math.abs(alice5h.observedCostUsd - 6.5) < 1e-9);
  assert.ok(Math.abs(alice5h.estimateUsd - 6.5 / 0.2) < 1e-9);

  // Persisted quota sample records includeExternalAcp: true; toggling it off invalidates stale checkpoints
  const savedSamples = JSON.parse(readFileSync(join(aliceQuotaDir, 'quota-samples.json'), 'utf8'));
  assert.equal(savedSamples[0].includeExternalAcp, true);
  aliceTracker.observe(groups, dash.requests.filter(r => r.source === 'app'), rates, nowMs + 60_000, 'alice@example.com', {
    includeCli: false,
    includeExternalAcp: false
  });
  const updatedSamples = JSON.parse(readFileSync(join(aliceQuotaDir, 'quota-samples.json'), 'utf8'));
  assert.equal(updatedSamples[0].includeExternalAcp, undefined);
  assert.equal(updatedSamples[0].checkpoints.length, 1, 'Toggling includeExternalAcp must invalidate old checkpoints');

  // Quota calibration for bob@example.com isolates Alice's Desktop/T3/Orca/Zed requests
  // (register Alice earlier in timeline so desktop req-app belongs to Alice, Bob only has req-bob-opencode)
  const sharedQuotaDir = join(root, 'quota-multi');
  const multiTracker = createQuotaTracker(sharedQuotaDir);
  multiTracker.recordAccount('alice@example.com', (sec - 60) * 1000, { knownAccountCount: 2 });
  const bobRes = multiTracker.observe(groups, dash.requests, rates, nowMs, 'bob@example.com', {
    includeCli: false,
    includeExternalAcp: true,
    knownAccountCount: 2
  });
  const bob5h = bobRes.estimates.find(e => e.bucketId === 'gemini-5h');
  assert.equal(bob5h.observedRequests, 1, 'Bob 5h quota must count ONLY Bob OpenCode request');
  assert.ok(Math.abs(bob5h.observedCostUsd - 1.3) < 1e-9);

  // ssh-account store respects explicit accountEmail on acp requests and never backfills remote account onto unattributed acp
  const sshStore = createSshAccountStore(join(root, 'ssh-acct'));
  sshStore.observe('remote-box', {
    remoteAccount: { email: 'remote@example.com', tokenMtimeMs: (sec - 60) * 1000 },
    requests: dash.requests,
    now: nowMs
  });
  assert.equal(sshStore.resolveRequestEmail('remote-box', byId.get('req-zed')), 'alice@example.com');
  assert.equal(sshStore.resolveRequestEmail('remote-box', byId.get('req-unattr-conductor')), '');

  // usage-sync preserves explicit accountEmail on t3/orca/acp, keeps unattributed external empty, and filters peer acp by includeExternalAcp
  const prepared = preparePeerRequests(dash.requests, {
    deviceId: 'peer-dev-1',
    deviceName: 'Peer Box',
    fallbackEmail: 'fallback-desktop@example.com',
    now: nowMs
  });
  assert.equal(prepared.find(r => r.id === 'req-zed')?.accountEmail, 'alice@example.com');
  assert.equal(prepared.find(r => r.id === 'req-zed')?.acpLabel, 'Zed');
  assert.equal(prepared.find(r => r.id === 'req-unattr-conductor')?.accountEmail, '');
  assert.equal(prepared.find(r => r.id === 'req-unattr-conductor')?.unattributedExternal, true);

  const sanitizedZed = sanitizePeerRequest(prepared.find(r => r.id === 'req-zed'), { deviceId: 'peer-dev-1', deviceName: 'Peer Box' });
  assert.equal(sanitizedZed.source, 'acp');
  assert.equal(sanitizedZed.accountEmail, 'alice@example.com');
  assert.equal(sanitizedZed.unattributedExternal, undefined);
  assert.equal(sanitizedZed.acpLabel, 'Zed');

  const syncDataDir = join(root, 'sync-data');
  const syncFolder = join(root, 'sync-folder');
  mkdirSync(syncFolder, { recursive: true });
  writeFileSync(
    join(syncFolder, 'device-peer-dev-1.json'),
    JSON.stringify(buildPeerSnapshot({ deviceId: 'peer-dev-1', deviceName: 'Peer Box', requests: prepared, now: nowMs }))
  );

  const remoteCalls = [];
  let curSettings = {
    syncEnabled: true,
    syncDir: syncFolder,
    syncSshHosts: 'ssh-peer',
    includeCliUsage: false,
    includeT3Acp: false,
    includeOrcaAcp: false,
    includeExternalAcp: false,
    extraAcpDirs: [],
    disabledAcpSourceIds: []
  };
  const sync = createUsageSyncCoordinator({
    dataDir: syncDataDir,
    home: root,
    env: {},
    appDataDirGetter: () => primary,
    settingsGetter: () => curSettings,
    remoteBridge: {
      async dashboard(host, params) {
        remoteCalls.push({ host, params });
        return { requests: [] };
      }
    }
  });
  await sync.refreshPeers({ peerReadTimeoutMs: 2000 });
  const offDash = sync.mergedDashboard({ force: true });
  assert.equal(offDash.requests.some(r => r.source === 'acp'), false);

  curSettings = { ...curSettings, includeExternalAcp: true };
  const onDash = sync.mergedDashboard({ force: true });
  assert.equal(onDash.requests.some(r => r.id === 'req-zed' && r.source === 'acp' && r.accountEmail === 'alice@example.com'), true);
  await sync.syncNow({ forceSsh: true });
  assert.equal(remoteCalls.some(c => c.params.includeExternalAcp === true), true);
});

test('ssh-remote worker bundle includes acp-discovery and loads cleanly via CJS factory transform', () => {
  const code = buildRemoteWorkerCode();
  assert.equal(code.includes('"./acp-discovery.mjs"'), true);
  // Extract only the __factories + __req harness from the worker bundle to verify clean evaluation
  const reqMarker = 'const PREFIX = ';
  const idx = code.indexOf(reqMarker);
  assert.ok(idx > 0);
  const loaderBody = `${code.slice(0, idx)}\nreturn { acp: __req('./acp-discovery.mjs'), analytics: __req('./analytics.mjs') };`;
  const req = createRequire(import.meta.url);
  const loaded = new Function('require', loaderBody)(req);
  assert.equal(typeof loaded.acp.discoverExternalAcpSources, 'function');
  assert.equal(typeof loaded.acp.readExternalAcpEmail, 'function');
  assert.equal(typeof loaded.analytics.usageDashboard, 'function');
});
