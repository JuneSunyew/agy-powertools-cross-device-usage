import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  applyStandaloneOAuthEnvelope,
  createSshAccountStore,
  findRemoteLanguageServerPids,
  inspectStandaloneOAuthState,
  readRemoteAccountTimeline,
  readStandaloneOAuthAccount,
  readStandaloneOAuthEnvelope,
  recordRemoteAccountObservation,
  recoverStandaloneOAuthCommit,
  resolveStandaloneTokenPaths,
  resolveAccountFromTimeline,
  scanRemoteLanguageServers,
  stopRemoteLanguageServers
} from '../lib/ssh-account.mjs';
import { createRemoteTelemetryBridge } from '../lib/ssh-remote.mjs';

function makeTokenFile(home, payload, mtimeSec) {
  const dir = join(home, '.gemini');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'jetski-standalone-oauth-token');
  writeFileSync(filePath, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  if (Number.isFinite(mtimeSec)) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

function seedRemoteConversationDb(appDataDir, convId, { requestId, model, sec }) {
  const varint = value => {
    const bytes = [];
    let n = BigInt(value);
    do {
      let b = Number(n & 127n);
      n >>= 7n;
      if (n) b |= 128;
      bytes.push(b);
    } while (n);
    return Buffer.from(bytes);
  };
  const integer = (n, value) => Buffer.concat([varint(n * 8), varint(value)]);
  const bytesField = (n, value) => {
    const buf = Buffer.from(value);
    return Buffer.concat([varint(n * 8 + 2), varint(buf.length), buf]);
  };
  const concat = (...parts) => Buffer.concat(parts);

  const convDir = join(appDataDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(join(convDir, `${convId}.db`));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    const reqMeta = concat(bytesField(1, 'request_id'), bytesField(2, requestId));
    const chat = concat(
      bytesField(4, concat(integer(2, 13800), integer(3, 42), integer(5, 0))),
      bytesField(11, integer(1, 1)),
      bytesField(12, integer(1, 2)),
      bytesField(20, reqMeta),
      bytesField(21, model)
    );
    const gen = concat(bytesField(1, chat), integer(2, 1), bytesField(4, convId));
    db.prepare('INSERT OR REPLACE INTO gen_metadata(idx, data) VALUES (0, ?)').run(gen);
    const stepMeta = concat(bytesField(1, integer(1, sec)), bytesField(8, integer(1, sec + 2)));
    db.prepare('INSERT OR REPLACE INTO steps(idx, step_type, metadata) VALUES (1, 2, ?)').run(stepMeta);
  } finally {
    db.close();
  }
}

test('readStandaloneOAuthAccount extracts email and refreshHash without leaking secrets and rejects symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-acct-read-'));
  try {
    const t0 = Math.floor((Date.now() - 86400_000) / 1000);
    makeTokenFile(root, {
      auth_method: 'oauth',
      id_token_email: 'RemoteUser@Example.com',
      writer_id: 'test-writer',
      token: {
        access_token: 'ya29.SECRET-ACCESS-TOKEN-MUST-NOT-LEAK',
        refresh_token: '1//SECRET-REFRESH-TOKEN-MUST-NOT-LEAK',
        token_type: 'Bearer'
      }
    }, t0);

    const acct = readStandaloneOAuthAccount({ home: root, env: {} });
    assert.ok(acct);
    assert.equal(acct.email, 'remoteuser@example.com');
    assert.equal(acct.source, 'standalone-oauth-file');
    assert.match(acct.refreshHash, /^[a-f0-9]{12}$/);
    assert.equal(Math.abs(acct.tokenMtimeMs - t0 * 1000) < 2000, true);

    const serialized = JSON.stringify(acct);
    assert.equal(serialized.includes('SECRET-ACCESS-TOKEN'), false);
    assert.equal(serialized.includes('SECRET-REFRESH-TOKEN'), false);
    assert.equal(serialized.includes('ya29.'), false);

    // Supports go-keyring-base64 wrapped payloads
    const inner = Buffer.from(JSON.stringify({
      id_token_email: 'wrapped@example.com',
      refresh_token: '1//wrapped-refresh'
    }), 'utf8').toString('base64');
    makeTokenFile(root, `go-keyring-base64:${inner}`, t0);
    const wrapped = readStandaloneOAuthAccount({ home: root, env: {} });
    assert.equal(wrapped?.email, 'wrapped@example.com');
    assert.match(wrapped?.refreshHash || '', /^[a-f0-9]{12}$/);

    // Rejects symlinked token path
    const realFile = join(root, 'real-token.json');
    const linkFile = join(root, 'link-token.json');
    writeFileSync(realFile, JSON.stringify({ id_token_email: 'link@example.com' }), 'utf8');
    let symlinkCreated = false;
    try {
      symlinkSync(realFile, linkFile);
      symlinkCreated = true;
    } catch { /* Windows without symlink privilege. */ }
    if (symlinkCreated) {
      assert.equal(readStandaloneOAuthAccount({ tokenPath: linkFile }), null);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unified token slot follows the session flag and OAuth metadata uses id_token_email', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-ssh-unified-read-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveStandaloneTokenPaths({ home, env: {} });
  mkdirSync(join(home, '.gemini'), { recursive: true });
  assert.deepEqual(resolveStandaloneTokenPaths({ home, env: {}, tokenPath: paths.unified }), paths);
  assert.deepEqual(resolveStandaloneTokenPaths({ home, env: { ANTIGRAVITY_STANDALONE_TOKEN_PATH: paths.flag } }), paths);
  writeFileSync(paths.legacy, JSON.stringify({ id_token_email: 'legacy@example.com', token: { refresh_token: '1//legacy' } }));
  writeFileSync(paths.unified, JSON.stringify({ unified: true, id_token_email: 'unified@example.com', token: { refresh_token: '1//unified' } }));

  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'legacy@example.com');
  writeFileSync(paths.flag, '');
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'unified@example.com');
  assert.equal(readStandaloneOAuthEnvelope({ home, env: {} }).email, 'unified@example.com');
  unlinkSync(paths.legacy);
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'unified@example.com');
  writeFileSync(paths.legacy, JSON.stringify({ id_token_email: 'stale@example.com' }));
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'unified@example.com');
  unlinkSync(paths.flag);
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'stale@example.com');
});

test('account switch commits unified and legacy slots with the matching session flag and rolls back slot changes on failure', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-ssh-unified-switch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveStandaloneTokenPaths({ home, env: {} });
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const scopePath = join(home, '.config', 'antigravity', 'credential-user-scope');
  mkdirSync(join(home, '.config', 'antigravity'), { recursive: true });
  const legacyToken = JSON.stringify({ id_token_email: 'legacy@example.com', token: { refresh_token: '1//legacy' } });
  const unifiedToken = `go-keyring-base64:${Buffer.from(JSON.stringify({ unified: true, id_token_email: 'unified@example.com', token: { refresh_token: '1//unified' } })).toString('base64')}`;
  writeFileSync(paths.legacy, legacyToken);
  writeFileSync(scopePath, 'original scope');
  const envelopeFor = token => JSON.stringify({
    v: 1,
    token: Buffer.from(token).toString('base64'),
    scope: Buffer.from('updated scope').toString('base64')
  });

  const toUnified = await applyStandaloneOAuthEnvelope(envelopeFor(unifiedToken), {
    home, env: {}, scopePath, expectedEmail: 'unified@example.com', stopLanguageServers: false
  });
  assert.equal(toUnified.ok, true);
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'unified@example.com');
  assert.equal(existsSync(paths.legacy), false);
  assert.equal(existsSync(paths.flag), true);
  assert.equal(readFileSync(paths.unified, 'utf8'), unifiedToken);

  const rollbackEnvelope = envelopeFor(legacyToken);
  const failed = await applyStandaloneOAuthEnvelope(rollbackEnvelope, {
    home, env: {}, scopePath, expectedEmail: 'legacy@example.com', stopLanguageServers: false,
    onAfterScopeCommit() { throw new Error('fixture slot rollback'); }
  });
  assert.equal(failed.ok, false);
  assert.equal(readFileSync(paths.unified, 'utf8'), unifiedToken);
  assert.equal(existsSync(paths.legacy), false);
  assert.equal(existsSync(paths.flag), true);
  assert.equal(readFileSync(scopePath, 'utf8'), 'updated scope');

  const toLegacy = await applyStandaloneOAuthEnvelope(rollbackEnvelope, {
    home, env: {}, scopePath, expectedEmail: 'legacy@example.com', stopLanguageServers: false
  });
  assert.equal(toLegacy.ok, true);
  assert.equal(readStandaloneOAuthAccount({ home, env: {} }).email, 'legacy@example.com');
  assert.equal(readFileSync(paths.legacy, 'utf8'), legacyToken);
  assert.equal(existsSync(paths.unified), false);
  assert.equal(existsSync(paths.flag), false);

  writeFileSync(paths.legacy, legacyToken);
  writeFileSync(scopePath, 'scope before crash');
  const crashScript = `
    import { applyStandaloneOAuthEnvelope } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'lib', 'ssh-account.mjs')).href)};
    const [tokenPath, scopePath, envelope] = process.argv.slice(1);
    await applyStandaloneOAuthEnvelope(envelope, {
      tokenPath, scopePath, stopLanguageServers: false,
      onAfterScopeCommit() { process.exit(137); }
    });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript, paths.legacy, scopePath, envelopeFor(unifiedToken)], {
    windowsHide: true,
    encoding: 'utf8'
  });
  assert.equal(child.status, 137, child.stderr);
  assert.equal(existsSync(paths.flag), true);
  assert.equal(existsSync(paths.legacy), false);
  const recovered = await recoverStandaloneOAuthCommit({ tokenPath: paths.legacy, scopePath });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.action, 'rolled-back');
  assert.equal(readFileSync(paths.legacy, 'utf8'), legacyToken);
  assert.equal(existsSync(paths.unified), false);
  assert.equal(existsSync(paths.flag), false);
  assert.equal(readFileSync(scopePath, 'utf8'), 'scope before crash');
});

test('SSH rollback removes a newly committed scope when no scope existed before the failed token commit', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-ssh-unified-empty-scope-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveStandaloneTokenPaths({ home, env: {} });
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const scopePath = join(home, '.config', 'antigravity', 'credential-user-scope');
  const originalToken = JSON.stringify({ id_token_email: 'old@example.com', token: { refresh_token: '1//old' } });
  const nextToken = JSON.stringify({ unified: true, id_token_email: 'new@example.com', token: { refresh_token: '1//new' } });
  writeFileSync(paths.legacy, originalToken);
  const envelope = JSON.stringify({
    v: 1,
    token: Buffer.from(nextToken).toString('base64'),
    scope: Buffer.from('new-scope').toString('base64')
  });
  const result = await applyStandaloneOAuthEnvelope(envelope, {
    home, env: {}, scopePath, expectedEmail: 'new@example.com', stopLanguageServers: false,
    onAfterScopeCommit() { throw new Error('simulated token commit failure'); }
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /simulated token commit failure/);
  assert.equal(readFileSync(paths.legacy, 'utf8'), originalToken);
  assert.equal(existsSync(paths.unified), false);
  assert.equal(existsSync(paths.flag), false);
  assert.equal(existsSync(scopePath), false);
});

test('recordRemoteAccountObservation keeps earliest anchor across token refreshes and appends on account switches', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-acct-tl-'));
  try {
    const appDataDir = join(root, '.gemini', 'antigravity');
    const t0 = 1_795_000_000_000;
    const t1 = t0 + 3_600_000;
    const t2 = t0 + 7_200_000;

    // Initial observation at t0
    const r1 = recordRemoteAccountObservation(
      appDataDir,
      { email: 'alice@example.com', tokenMtimeMs: t0, refreshHash: 'aaaaaaaaaaaa', source: 'standalone-oauth-file' },
      { now: t0 + 10_000 }
    );
    assert.equal(r1.timeline.length, 1);
    assert.equal(r1.timeline[0].email, 'alice@example.com');
    assert.equal(r1.timeline[0].sinceMs, t0);

    // Token refresh moves mtime forward to t1 for the same account -> earliest sinceMs (t0) is preserved
    const r2 = recordRemoteAccountObservation(
      appDataDir,
      { email: 'alice@example.com', tokenMtimeMs: t1, refreshHash: 'aaaaaaaaaaaa', source: 'standalone-oauth-file' },
      { now: t1 + 10_000 }
    );
    assert.equal(r2.timeline.length, 1);
    assert.equal(r2.timeline[0].sinceMs, t0);

    // Account switch at t2 -> appends bob@example.com without losing alice@example.com history
    const r3 = recordRemoteAccountObservation(
      appDataDir,
      { email: 'bob@example.com', tokenMtimeMs: t2, refreshHash: 'bbbbbbbbbbbb', source: 'standalone-oauth-file' },
      { now: t2 + 10_000 }
    );
    assert.equal(r3.timeline.length, 2);
    assert.equal(resolveAccountFromTimeline(r3.timeline, t0 - 1000), '');
    assert.equal(resolveAccountFromTimeline(r3.timeline, t0 + 5000), 'alice@example.com');
    assert.equal(resolveAccountFromTimeline(r3.timeline, t1 + 5000), 'alice@example.com');
    assert.equal(resolveAccountFromTimeline(r3.timeline, t2 + 5000), 'bob@example.com');

    // Persisted timeline reloads cleanly
    const reloaded = readRemoteAccountTimeline(appDataDir);
    assert.equal(reloaded.length, 2);
    assert.equal(reloaded[0].email, 'alice@example.com');
    assert.equal(reloaded[1].email, 'bob@example.com');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createSshAccountStore pins requests, leaves pre-token history unattributed, and protects against chimera credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-ledger-'));
  try {
    const store = createSshAccountStore(root);
    const tToken = 1_795_200_000_000;
    const tPre = tToken - 86_400_000;
    const tPost = tToken + 3_600_000;
    const tSwitch = tToken + 7_200_000;

    store.observe('myserver', {
      remoteAccount: { email: 'alice@example.com', tokenMtimeMs: tToken, refreshHash: '111111111111', source: 'standalone-oauth-file' },
      requests: [
        { id: 'req-pre', timestampMs: tPre },
        { id: 'req-post', timestampMs: tPost }
      ],
      now: tPost + 5000
    });

    assert.equal(store.resolveRequestEmail('myserver', { id: 'req-pre', timestampMs: tPre }), '');
    assert.equal(store.resolveRequestEmail('myserver', { id: 'req-post', timestampMs: tPost }), 'alice@example.com');

    // Chimera case: live SSH window reports bob@example.com while stale token file still says alice@example.com (older mtime)
    store.observe('myserver', {
      remoteAccount: { email: 'alice@example.com', tokenMtimeMs: tToken, refreshHash: '222222222222', source: 'standalone-oauth-file' },
      windowEmail: 'bob@example.com',
      requests: [{ id: 'req-chimera', timestampMs: tSwitch }],
      now: tSwitch
    });

    assert.equal(store.activeEmail('myserver'), 'bob@example.com');
    assert.equal(store.resolveRequestEmail('myserver', { id: 'req-chimera', timestampMs: tSwitch }), 'bob@example.com');
    // Earlier pinned request remains alice@example.com
    assert.equal(store.resolveRequestEmail('myserver', { id: 'req-post', timestampMs: tPost }), 'alice@example.com');

    // Subsequent sync with the SAME stale remoteAccount (tokenMtimeMs < tSwitch) must NOT revert bob back to alice
    store.observe('myserver', {
      remoteAccount: { email: 'alice@example.com', tokenMtimeMs: tToken, refreshHash: '222222222222', source: 'standalone-oauth-file' },
      now: tSwitch + 60_000
    });
    assert.equal(store.activeEmail('myserver'), 'bob@example.com');
    assert.equal(
      store.resolveRequestEmail('myserver', { id: 'req-after-chimera', timestampMs: tSwitch + 30_000 }, {
        remoteAccount: { email: 'alice@example.com', tokenMtimeMs: tToken, refreshHash: '222222222222', source: 'standalone-oauth-file' }
      }),
      'bob@example.com'
    );

    // Reloading from disk preserves timeline and pinned requests
    const store2 = createSshAccountStore(root);
    assert.equal(store2.activeEmail('myserver'), 'bob@example.com');
    assert.equal(store2.resolveRequestEmail('myserver', { id: 'req-post', timestampMs: tPost }), 'alice@example.com');
    assert.equal(store2.resolveRequestEmail('myserver', { id: 'req-chimera', timestampMs: tSwitch }), 'bob@example.com');
    assert.deepEqual(store2.accounts('myserver'), ['bob@example.com', 'alice@example.com']);

    // Host without standalone token file (e.g. macOS Keychain) pins live requests within grace window, not old ones
    const nowMac = 1_795_500_000_000;
    store2.observe('mac-ssh', {
      windowEmail: 'carol@example.com',
      requests: [
        { id: 'mac-old', timestampMs: nowMac - 3_600_000 },
        { id: 'mac-live', timestampMs: nowMac - 15_000 }
      ],
      now: nowMac
    });
    assert.equal(store2.resolveRequestEmail('mac-ssh', { id: 'mac-old', timestampMs: nowMac - 3_600_000 }), '');
    assert.equal(store2.resolveRequestEmail('mac-ssh', { id: 'mac-live', timestampMs: nowMac - 15_000 }), 'carol@example.com');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSH usage survives stale renderers, mixed-token refreshes, background collection and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-ledger-switch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = { email: 'a@example.com', tokenMtimeMs: 1000 };
  const b = { email: 'b@example.com', tokenMtimeMs: 2000 };
  const route = { host: 'dev', configFile: 'one.conf' };
  const store = createSshAccountStore(dir);
  store.observe(route, { remoteAccount: a, now: 1000 });
  store.observe(route, { switchApplied: true, remoteAccount: b, windowEmail: b.email, now: 2000 });
  const request = { id: 'after-switch', timestampMs: 2100 };
  store.observe(route, { remoteAccount: b, windowEmail: a.email, windowStartedAtMs: 100, requests: [request], now: 2200 });
  assert.equal(store.activeEmail(route), b.email);
  assert.equal(store.resolveRequestEmail(route, request), b.email);
  assert.equal(store.activeEmail({ host: 'dev', configFile: 'two.conf' }), '');

  const opts = { windowEmail: b.email, windowStartedAtMs: 2300 };
  store.observe(route, { ...opts, remoteAccount: a, now: 2500 });
  const freshA = { ...a, tokenMtimeMs: 3000 };
  const context = { remoteAccount: freshA, remoteAccountTimeline: [{ email: a.email, sinceMs: 3000 }] };
  store.observe(route, { ...context, ...opts, now: 3100 });
  const reopened = createSshAccountStore(dir);
  const afterRefresh = { id: 'after-refresh', timestampMs: 3150 };
  reopened.observe(route, { ...context, requests: [afterRefresh], now: 3200 });
  assert.equal(reopened.activeEmail(route), b.email);
  assert.equal(reopened.resolveRequestEmail(route, afterRefresh), b.email);
  assert.equal(reopened.resolveRequestEmail(route, { timestampMs: 3170 }), b.email);
});

test('remote SSH worker extracts standalone OAuth email and timeline on dashboard and state without leaking tokens', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-worker-acct-'));
  try {
    const fakeHome = join(root, 'remote-home');
    const appDataDir = join(fakeHome, '.gemini', 'antigravity');
    const nowSec = Math.floor(Date.now() / 1000);
    const tokenMtimeSec = nowSec - 3600;
    makeTokenFile(fakeHome, {
      id_token_email: 'primary@example.com',
      auth_method: 'oauth',
      token: {
        access_token: 'ya29.TOP-SECRET-ACCESS',
        refresh_token: '1//TOP-SECRET-REFRESH'
      }
    }, tokenMtimeSec);
    seedRemoteConversationDb(appDataDir, 'conv-ssh-acct', {
      requestId: 'req-ssh-live-1',
      model: 'Gemini 4 Hydrogen (Low)',
      sec: nowSec - 30
    });

    const bridge = createRemoteTelemetryBridge({
      spawnProcess: () => spawn(process.execPath, [
        '--no-warnings',
        '-e',
        'const z=require("node:zlib");let buf="";let booted=false;process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{buf+=chunk;for(;;){const i=buf.indexOf("\\n");if(i<0)break;const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!booted){booted=true;process.stdout.write("\\n__AGY_PT__:{\\"type\\":\\"boot\\"}\\n");continue;}globalThis.__agyBootRest=buf;buf="";const code=z.gunzipSync(Buffer.from(line,"base64")).toString("utf8");process.stdin.removeAllListeners("data");new Function("require",code)(require);return;}});'
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          ANTIGRAVITY_APP_DATA_DIR: appDataDir
        }
      }),
      requestTimeoutMs: 5000,
      connectTimeoutMs: 5000
    });

    try {
      const dash = await bridge.dashboard('myserver', { force: true });
      assert.equal(dash.requests.length, 1);
      assert.equal(dash.remoteAccount?.email, 'primary@example.com');
      assert.equal(dash.remoteAccount?.source, 'standalone-oauth-file');
      assert.match(dash.remoteAccount?.refreshHash || '', /^[a-f0-9]{12}$/);
      assert.ok(Array.isArray(dash.remoteAccountTimeline) && dash.remoteAccountTimeline.length === 1);
      assert.equal(dash.remoteAccountTimeline[0].email, 'primary@example.com');

      const rawDash = JSON.stringify(dash);
      assert.equal(rawDash.includes('TOP-SECRET-ACCESS'), false);
      assert.equal(rawDash.includes('TOP-SECRET-REFRESH'), false);

      // Persisted remote ssh-account-timeline.json on remote host
      const timelineFile = join(appDataDir, 'plugin_data', 'agy-powertools', 'ssh-account-timeline.json');
      const savedTimeline = JSON.parse(readFileSync(timelineFile, 'utf8'));
      assert.equal(savedTimeline.length, 1);
      assert.equal(savedTimeline[0].email, 'primary@example.com');

      const st = await bridge.state('myserver', { conversationId: 'conv-ssh-acct' });
      assert.equal(st.remoteAccount?.email, 'primary@example.com');

      // Dedicated account RPCs: inspect (no secret leak), readEnvelope, and switchApply
      const inspected = await bridge.accountInspect('myserver', { force: true });
      assert.equal(inspected.exists, true);
      assert.equal(inspected.fileSupported, true);
      assert.equal(inspected.email, 'primary@example.com');
      assert.match(inspected.hash, /^[A-F0-9]{12}$/);
      assert.equal(JSON.stringify(inspected).includes('TOP-SECRET'), false);

      const envRes = await bridge.accountReadEnvelope('myserver', {
        expectedEmail: 'primary@example.com',
        expectedHash: inspected.hash
      });
      assert.equal(envRes.ok, true);
      assert.equal(envRes.hash, inspected.hash);
      assert.equal(envRes.email, 'primary@example.com');

      const nextToken = JSON.stringify({
        id_token_email: 'second@example.com',
        auth_method: 'oauth',
        token: { access_token: 'ya29.SECOND-ACCESS', refresh_token: '1//SECOND-REFRESH' }
      });
      const nextEnvelope = JSON.stringify({
        v: 1,
        token: Buffer.from(nextToken, 'utf8').toString('base64'),
        scope: Buffer.from('scope-second', 'utf8').toString('base64')
      });
      const applied = await bridge.accountSwitchApply('myserver', {
        envelope: nextEnvelope,
        expectedEmail: 'second@example.com',
        stopLanguageServers: false
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.email, 'second@example.com');

      const inspectedAfter = await bridge.accountInspect('myserver', { force: true });
      assert.equal(inspectedAfter.email, 'second@example.com');
      assert.equal(inspectedAfter.scopeExists, true);
      const updatedTimeline = JSON.parse(readFileSync(timelineFile, 'utf8'));
      assert.equal(updatedTimeline.at(-1).email, 'second@example.com');
    } finally {
      await bridge.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findRemoteLanguageServerPids and stopRemoteLanguageServers target only user Antigravity language_server processes and escalate SIGTERM to SIGKILL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-proc-'));
  try {
    const mkProc = (pid, uid, args) => {
      const dir = join(root, String(pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'status'), `Name:\tproc\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`, 'utf8');
      writeFileSync(join(dir, 'cmdline'), Buffer.from(args.join('\0') + '\0', 'utf8'));
    };
    mkProc(4100, 1000, ['/home/u/.antigravity-hub-server/bin/language_server_linux_x64', '--app_data_dir', '/home/u/.gemini/antigravity']);
    mkProc(4101, 1000, ['/home/u/.antigravity-hub-server/bin/language_server_linux_x64', '--csrf_token', 'abc']);
    mkProc(4102, 1001, ['/home/other/.antigravity-hub-server/bin/language_server_linux_x64', '--app_data_dir', '/home/other/.gemini/antigravity']); // wrong UID
    mkProc(4103, 1000, ['/usr/bin/language_server', '--stdio']); // non-Antigravity LS
    mkProc(4105, 1000, ['/opt/other-editor/language_server_linux_x64', '--csrf_token', 'dummy']);
    mkProc(4104, 1000, ['/usr/bin/node', 'server.js', 'antigravity']); // not language_server binary

    const found = findRemoteLanguageServerPids({ procDir: root, uid: 1000, selfPid: 9999, parentPid: 9998, platform: 'linux', customProcDir: true });
    assert.deepEqual(found, [4100, 4101]);

    const alive = new Set([4100, 4101]);
    const signals = [];
    const res = await stopRemoteLanguageServers({
      procDir: root,
      uid: 1000,
      selfPid: 9999,
      parentPid: 9998,
      platform: 'linux',
      customProcDir: true,
      termTimeoutMs: 25,
      killTimeoutMs: 25,
      sleepFn: () => new Promise(r => setTimeout(r, 5)),
      killFn(pid, sig) {
        if (sig === 0) {
          if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return true;
        }
        signals.push([pid, sig]);
        if (pid === 4100 && sig === 'SIGTERM') alive.delete(4100);
        if (pid === 4101 && sig === 'SIGKILL') alive.delete(4101);
        return true;
      }
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.stoppedPids, [4100, 4101]);
    assert.deepEqual(res.remainingPids, []);
    assert.deepEqual(signals, [[4100, 'SIGTERM'], [4101, 'SIGTERM'], [4101, 'SIGKILL']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scanRemoteLanguageServers fails closed when live PID status or cmdline cannot be read and refuses credential overwrite', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-proc-failclosed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const procDir = join(root, 'proc');
  const tokenPath = join(root, 'token');
  const scopePath = join(root, 'scope');
  mkdirSync(procDir, { recursive: true });

  const oldToken = JSON.stringify({ id_token_email: 'old@example.com', token: { refresh_token: '1//old' } });
  const newToken = JSON.stringify({ id_token_email: 'new@example.com', token: { refresh_token: '1//new' } });
  writeFileSync(tokenPath, oldToken, 'utf8');
  writeFileSync(scopePath, 'old-scope', 'utf8');
  const newEnv = JSON.stringify({
    v: 1,
    token: Buffer.from(newToken, 'utf8').toString('base64'),
    scope: Buffer.from('new-scope', 'utf8').toString('base64')
  });

  // 1. Live PID 5101: status read fails (EISDIR because status is a directory)
  mkdirSync(join(procDir, '5101', 'status'), { recursive: true });
  writeFileSync(join(procDir, '5101', 'cmdline'), '/opt/antigravity/language_server\0', 'utf8');

  // 2. Live PID 5102: status missing while /proc/5102 still exists
  mkdirSync(join(procDir, '5102'), { recursive: true });

  // 3. Live same-UID PID 5103: status ok, but cmdline read fails (EISDIR)
  mkdirSync(join(procDir, '5103', 'cmdline'), { recursive: true });
  writeFileSync(join(procDir, '5103', 'status'), 'Name:\tproc\nState:\tS (sleeping)\nUid:\t1000\t1000\t1000\t1000\n', 'utf8');

  // 4. Live same-UID PID 5104: status ok, but cmdline missing while PID dir still exists
  mkdirSync(join(procDir, '5104'), { recursive: true });
  writeFileSync(join(procDir, '5104', 'status'), 'Name:\tproc\nState:\tS (sleeping)\nUid:\t1000\t1000\t1000\t1000\n', 'utf8');

  // 5. Live PID 5105: malformed status missing Uid line
  mkdirSync(join(procDir, '5105'), { recursive: true });
  writeFileSync(join(procDir, '5105', 'status'), 'Name:\ttruncated\nState:\tS (sleeping)\n', 'utf8');

  // 6. Other-UID PID 5106: status proves different user (Uid: 1001), unreadable cmdline must NOT block
  mkdirSync(join(procDir, '5106', 'cmdline'), { recursive: true });
  writeFileSync(join(procDir, '5106', 'status'), 'Name:\tother\nState:\tS (sleeping)\nUid:\t1001\t1001\t1001\t1001\n', 'utf8');

  // 7. Benign inspectable same-UID process 5107 (not language_server)
  mkdirSync(join(procDir, '5107'), { recursive: true });
  writeFileSync(join(procDir, '5107', 'status'), 'Name:\tbash\nState:\tS (sleeping)\nUid:\t1000\t1000\t1000\t1000\n', 'utf8');
  writeFileSync(join(procDir, '5107', 'cmdline'), '/bin/bash\0', 'utf8');

  const scan = scanRemoteLanguageServers({
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true,
    credentialPaths: [tokenPath, scopePath]
  });
  assert.equal(scan.supported, true);
  assert.deepEqual(scan.pids, []);
  assert.deepEqual(scan.uninspectablePids, [5101, 5102, 5103, 5104, 5105]);
  assert.deepEqual(scan.unknownPids, [5101, 5102, 5103, 5104, 5105]);

  const inspected = inspectStandaloneOAuthState({
    tokenPath,
    scopePath,
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true
  });
  assert.equal(inspected.exists, true);
  assert.equal(inspected.safeToSwitch, false);
  assert.deepEqual(inspected.uninspectablePids, [5101, 5102, 5103, 5104, 5105]);

  const signals = [];
  const stopBlocked = await stopRemoteLanguageServers({
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true,
    credentialPaths: [tokenPath, scopePath],
    automatic: true,
    killFn(pid, sig) { signals.push([pid, sig]); }
  });
  assert.equal(stopBlocked.ok, false);
  assert.equal(stopBlocked.autoSwitchDeferred, true);
  assert.deepEqual(stopBlocked.uninspectablePids, [5101, 5102, 5103, 5104, 5105]);
  assert.deepEqual(stopBlocked.remainingPids, [5101, 5102, 5103, 5104, 5105]);
  assert.deepEqual(signals, []);

  // applyStandaloneOAuthEnvelope must refuse to overwrite credentials while uninspectable PIDs exist
  const refused = await applyStandaloneOAuthEnvelope(newEnv, {
    tokenPath,
    scopePath,
    expectedEmail: 'new@example.com',
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true
  });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.uninspectablePids, [5101, 5102, 5103, 5104, 5105]);
  assert.equal(readFileSync(tokenPath, 'utf8'), oldToken);
  assert.equal(readFileSync(scopePath, 'utf8'), 'old-scope');

  // Once the uninspectable live processes exit, scanning succeeds and overwrite proceeds cleanly
  for (const pid of ['5101', '5102', '5103', '5104', '5105']) {
    rmSync(join(procDir, pid), { recursive: true, force: true });
  }
  const cleanInspect = inspectStandaloneOAuthState({
    tokenPath,
    scopePath,
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true
  });
  assert.equal(cleanInspect.safeToSwitch, true);
  const applied = await applyStandaloneOAuthEnvelope(newEnv, {
    tokenPath,
    scopePath,
    expectedEmail: 'new@example.com',
    procDir,
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    platform: 'linux',
    customProcDir: true
  });
  assert.equal(applied.ok, true);
  assert.equal(readFileSync(tokenPath, 'utf8'), newToken);
  assert.equal(readFileSync(scopePath, 'utf8'), 'new-scope');
});

test('applyStandaloneOAuthEnvelope stops LS before atomic write, clears stale scope when null, and aborts if LS cannot stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-apply-'));
  try {
    const scopePath = join(root, '.config', 'antigravity', 'credential-user-scope');
    mkdirSync(join(root, '.config', 'antigravity'), { recursive: true });
    writeFileSync(scopePath, 'old-scope', 'utf8');
    makeTokenFile(root, {
      id_token_email: 'old@example.com',
      token: { access_token: 'ya29.old', refresh_token: '1//old-rt' }
    });

    const newTok = JSON.stringify({
      id_token_email: 'new@example.com',
      token: { access_token: 'ya29.new', refresh_token: '1//new-rt' }
    });
    const newEnv = JSON.stringify({ v: 1, token: Buffer.from(newTok, 'utf8').toString('base64'), scope: null });

    // Abort write when stopFn fails
    const aborted = await applyStandaloneOAuthEnvelope(newEnv, {
      home: root,
      env: {},
      expectedEmail: 'new@example.com',
      stopFn: async () => ({ ok: false, stoppedPids: [], remainingPids: [777], error: 'EPERM' })
    });
    assert.equal(aborted.ok, false);
    assert.equal(inspectStandaloneOAuthState({ home: root, env: {} }).email, 'old@example.com');

    // Succeed when stopFn stops LS first; stale scope file is removed when envelope.scope === null
    const events = [];
    const applied = await applyStandaloneOAuthEnvelope(newEnv, {
      home: root,
      env: {},
      expectedEmail: 'new@example.com',
      stopFn: async () => {
        events.push('stop:' + inspectStandaloneOAuthState({ home: root, env: {} }).email);
        return { ok: true, stoppedPids: [777], remainingPids: [] };
      }
    });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.stoppedPids, [777]);
    assert.deepEqual(events, ['stop:old@example.com']);
    const after = inspectStandaloneOAuthState({ home: root, env: {} });
    assert.equal(after.email, 'new@example.com');
    assert.equal(after.scopeExists, false);

    // readStandaloneOAuthEnvelope rejects email mismatch
    const mismatch = readStandaloneOAuthEnvelope({ home: root, env: {}, expectedEmail: 'other@example.com' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.mismatch, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSH credential switches scope signals to shared credential paths and defer unattended multi-server switches', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-scoped-processes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenPath = join(root, 'token');
  const scopePath = join(root, 'scope');
  const writeProcess = (pid, token, scope) => {
    const dir = join(root, String(pid));
    mkdirSync(dir);
    writeFileSync(join(dir, 'status'), 'Uid:\t1000\t1000\t1000\t1000\n');
    writeFileSync(join(dir, 'cmdline'), `/opt/antigravity/language_server_linux_x64\0--app_data_dir\0workspace-${pid}\0`);
    writeFileSync(join(dir, 'environ'), `ANTIGRAVITY_STANDALONE_TOKEN_PATH=${token}\0ANTIGRAVITY_STANDALONE_SCOPE_PATH=${scope}\0`);
  };
  writeProcess(4100, tokenPath, scopePath);
  writeProcess(4101, join(root, 'other-token'), join(root, 'other-scope'));
  writeProcess(4102, tokenPath, join(root, 'second-scope'));
  const signals = [];
  const options = {
    procDir: root,
    platform: 'linux',
    uid: 1000,
    selfPid: 9999,
    parentPid: 9998,
    credentialPaths: [tokenPath, scopePath],
    killFn(pid, sig) {
      if (sig !== 0) {
        signals.push([pid, sig]);
        rmSync(join(root, String(pid)), { recursive: true });
        return;
      }
      if (!readdirSync(root).includes(String(pid))) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    }
  };
  const deferred = await stopRemoteLanguageServers({ ...options, automatic: true });
  assert.equal(deferred.autoSwitchDeferred, true);
  assert.deepEqual(deferred.remainingPids, [4100, 4102]);
  assert.deepEqual(signals, []);

  const manual = await stopRemoteLanguageServers(options);
  assert.equal(manual.ok, true);
  assert.deepEqual(signals, [[4100, 'SIGTERM'], [4102, 'SIGTERM']]);
  assert.ok(readdirSync(root).includes('4101'));
});

test('SSH apply preserves the current credential if it changes before or during the stop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-rotated-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenPath = join(dir, 'token'), scopePath = join(dir, 'scope');
  const writeToken = email => writeFileSync(tokenPath, JSON.stringify({ email }));
  writeToken('b@example.com');
  const target = readStandaloneOAuthEnvelope({ tokenPath, scopePath });
  writeToken('a@example.com');
  const current = readStandaloneOAuthEnvelope({ tokenPath, scopePath });
  let stops = 0;
  const opts = { tokenPath, scopePath, expectedCurrentHash: current.hash, stopFn: async () => {
    stops++;
    writeToken('rotated@example.com');
    return { ok: true, stoppedPids: [111] };
  } };
  const during = await applyStandaloneOAuthEnvelope(target.envelope, opts);
  assert.equal(during.ok, false);
  assert.deepEqual(during.stoppedPids, [111]);
  assert.equal(readStandaloneOAuthAccount({ tokenPath }).email, 'rotated@example.com');
  assert.equal((await applyStandaloneOAuthEnvelope(target.envelope, opts)).ok, false);
  assert.equal(stops, 1);
});

test('an exited zombie does not block an SSH credential switch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-zombie-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pid = 4105, dir = join(root, String(pid));
  mkdirSync(dir);
  writeFileSync(join(dir, 'status'), 'Uid:\t1000\nState:\tS (sleeping)');
  writeFileSync(join(dir, 'cmdline'), '/opt/antigravity/language_server\0');
  const signals = [];
  const result = await stopRemoteLanguageServers({
    procDir: root, platform: 'linux', uid: 1000, selfPid: 42, parentPid: 41,
    killFn(_pid, signal) {
      if (signal === 0) return;
      signals.push(signal);
      writeFileSync(join(dir, 'status'), 'Uid:\t1000\nState:\tZ (zombie)');
      writeFileSync(join(dir, 'cmdline'), '');
    }
  });
  assert.equal(result.ok, true);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('SSH credential switch rejects overlapping writes and restores old scope when token commit fails', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-credential-rollback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenDir = join(root, 'token-dir');
  mkdirSync(tokenDir);
  const tokenPath = join(tokenDir, 'token');
  const scopePath = join(root, 'scope');
  const oldToken = JSON.stringify({ email: 'old@example.com' });
  const newToken = JSON.stringify({ email: 'new@example.com' });
  writeFileSync(tokenPath, oldToken);
  writeFileSync(scopePath, 'old-scope');
  const envelope = JSON.stringify({
    v: 1,
    token: Buffer.from(newToken).toString('base64'),
    scope: Buffer.from('new-scope').toString('base64')
  });
  let markStaged;
  let finishStop;
  const staged = new Promise(resolve => { markStaged = resolve; });
  const stopping = new Promise(resolve => { finishStop = resolve; });
  const first = applyStandaloneOAuthEnvelope(envelope, {
    tokenPath, scopePath, expectedEmail: 'new@example.com',
    async stopFn() {
      markStaged();
      await stopping;
      const temp = readdirSync(tokenDir).find(name => {
        if (!name.endsWith('.tmp')) return false;
        try { return readFileSync(join(tokenDir, name)).equals(Buffer.from(newToken)); }
        catch { return false; }
      });
      assert.ok(temp, 'staged token should be present before the simulated commit failure');
      unlinkSync(join(tokenDir, temp));
      return { ok: true, stoppedPids: [777] };
    }
  });
  await staged;
  try {
    const second = await applyStandaloneOAuthEnvelope(envelope, { tokenPath, scopePath, automatic: true });
    assert.equal(second.autoSwitchDeferred, true);
  } finally {
    finishStop();
  }
  const failed = await first;
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.stoppedPids, [777]);
  assert.equal(readFileSync(tokenPath, 'utf8'), oldToken);
  assert.equal(readFileSync(scopePath, 'utf8'), 'old-scope');
  assert.deepEqual(readdirSync(tokenDir), ['token']);

  let stopCalled = false;
  const unstaged = await applyStandaloneOAuthEnvelope(envelope, {
    tokenPath,
    scopePath: join(scopePath, 'unwritable-child'),
    stopFn() { stopCalled = true; return { ok: true }; }
  });
  assert.equal(unstaged.ok, false);
  assert.equal(stopCalled, false);
  assert.equal(readFileSync(tokenPath, 'utf8'), oldToken);
  assert.deepEqual(readdirSync(tokenDir), ['token']);

  const retry = await applyStandaloneOAuthEnvelope(envelope, { tokenPath, scopePath, stopLanguageServers: false });
  assert.equal(retry.ok, true);
  assert.equal(readFileSync(tokenPath, 'utf8'), newToken);
  assert.equal(readFileSync(scopePath, 'utf8'), 'new-scope');
  assert.deepEqual(readdirSync(tokenDir), ['token']);
});

test('applyStandaloneOAuthEnvelope recovers cleanly from abrupt mid-commit, clear-scope, post-commit, and staging crashes without mismatch or lingering temp files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-crash-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modUrl = pathToFileURL(join(process.cwd(), 'lib', 'ssh-account.mjs')).href;
  const oldToken = JSON.stringify({ id_token_email: 'old@example.com', token: { refresh_token: '1//old' } });
  const newToken = JSON.stringify({ id_token_email: 'new@example.com', token: { refresh_token: '1//new' } });
  const replaceEnvelope = JSON.stringify({
    v: 1,
    token: Buffer.from(newToken, 'utf8').toString('base64'),
    scope: Buffer.from('new-scope', 'utf8').toString('base64')
  });
  const clearScopeEnvelope = JSON.stringify({
    v: 1,
    token: Buffer.from(newToken, 'utf8').toString('base64'),
    scope: null
  });

  const runCrashingCommit = ({ tokenPath, scopePath, envelope, crashPoint }) => {
    const script = `
      import { applyStandaloneOAuthEnvelope } from ${JSON.stringify(modUrl)};
      const [tokenPath, scopePath, envelope, crashPoint] = process.argv.slice(1);
      await applyStandaloneOAuthEnvelope(envelope, {
        tokenPath,
        scopePath,
        stopLanguageServers: crashPoint === 'staging',
        stopFn: crashPoint === 'staging' ? async () => { process.exit(137); } : undefined,
        onAfterScopeCommit: crashPoint === 'after-scope' ? () => { process.exit(137); } : undefined,
        onAfterTokenCommit: crashPoint === 'after-token' ? () => { process.exit(137); } : undefined
      });
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, tokenPath, scopePath, envelope, crashPoint], {
      windowsHide: true,
      encoding: 'utf8'
    });
    assert.equal(child.status, 137, `Expected abrupt crash exit 137, got status=${child.status} stderr=${child.stderr}`);
  };

  // Case 1: Abrupt crash right after scope rename and BEFORE token rename (mismatched live state + lingering 0600 temps)
  const c1TokenDir = join(root, 'c1-token');
  const c1ScopeDir = join(root, 'c1-scope');
  mkdirSync(c1TokenDir, { recursive: true });
  mkdirSync(c1ScopeDir, { recursive: true });
  const c1Token = join(c1TokenDir, 'token');
  const c1Scope = join(c1ScopeDir, 'scope');
  writeFileSync(c1Token, oldToken, 'utf8');
  writeFileSync(c1Scope, 'old-scope', 'utf8');

  runCrashingCommit({ tokenPath: c1Token, scopePath: c1Scope, envelope: replaceEnvelope, crashPoint: 'after-scope' });
  // Confirm crash truly bypassed finally: scope was updated, token is still old, journal + temp files exist
  assert.equal(readFileSync(c1Token, 'utf8'), oldToken);
  assert.equal(readFileSync(c1Scope, 'utf8'), 'new-scope');
  assert.ok(readdirSync(c1TokenDir).some(n => n.endsWith('.tmp')));
  assert.ok(readdirSync(c1TokenDir).some(n => n.endsWith('.agy-switch-journal.json')));
  assert.ok(readdirSync(c1ScopeDir).some(n => n.endsWith('.tmp')));

  const rec1 = await recoverStandaloneOAuthCommit({ tokenPath: c1Token, scopePath: c1Scope });
  assert.equal(rec1.ok, true);
  assert.equal(rec1.recovered, true);
  assert.equal(rec1.action, 'rolled-back');
  assert.ok(rec1.cleanedTempFiles.length >= 1);
  assert.equal(readFileSync(c1Token, 'utf8'), oldToken);
  assert.equal(readFileSync(c1Scope, 'utf8'), 'old-scope');
  assert.deepEqual(readdirSync(c1TokenDir), ['token']);
  assert.deepEqual(readdirSync(c1ScopeDir), ['scope']);

  // Case 2: Abrupt crash right after unlinking scope (clearScope: true) and BEFORE token rename -> next apply auto-recovers and verifies expectedCurrentHash
  const c2TokenDir = join(root, 'c2-token');
  const c2ScopeDir = join(root, 'c2-scope');
  mkdirSync(c2TokenDir, { recursive: true });
  mkdirSync(c2ScopeDir, { recursive: true });
  const c2Token = join(c2TokenDir, 'token');
  const c2Scope = join(c2ScopeDir, 'scope');
  writeFileSync(c2Token, oldToken, 'utf8');
  writeFileSync(c2Scope, 'old-scope', 'utf8');
  const origEnv = readStandaloneOAuthEnvelope({ tokenPath: c2Token, scopePath: c2Scope });
  assert.equal(origEnv.ok, true);

  runCrashingCommit({ tokenPath: c2Token, scopePath: c2Scope, envelope: clearScopeEnvelope, crashPoint: 'after-scope' });
  assert.equal(existsSync(c2Scope), false);
  assert.equal(readFileSync(c2Token, 'utf8'), oldToken);
  assert.ok(readdirSync(c2ScopeDir).some(n => n.endsWith('.tmp')));

  // Next applyStandaloneOAuthEnvelope auto-recovers original scope before checking expectedCurrentHash, then commits cleanly
  const applied2 = await applyStandaloneOAuthEnvelope(replaceEnvelope, {
    tokenPath: c2Token,
    scopePath: c2Scope,
    expectedEmail: 'new@example.com',
    expectedCurrentHash: origEnv.hash,
    stopLanguageServers: false
  });
  assert.equal(applied2.ok, true);
  assert.equal(readFileSync(c2Token, 'utf8'), newToken);
  assert.equal(readFileSync(c2Scope, 'utf8'), 'new-scope');
  assert.deepEqual(readdirSync(c2TokenDir), ['token']);
  assert.deepEqual(readdirSync(c2ScopeDir), ['scope']);

  // Case 3: Abrupt crash right AFTER token rename committed and BEFORE temp/journal cleanup -> recovery rolls forward and cleans temps
  const c3TokenDir = join(root, 'c3-token');
  const c3ScopeDir = join(root, 'c3-scope');
  mkdirSync(c3TokenDir, { recursive: true });
  mkdirSync(c3ScopeDir, { recursive: true });
  const c3Token = join(c3TokenDir, 'token');
  const c3Scope = join(c3ScopeDir, 'scope');
  writeFileSync(c3Token, oldToken, 'utf8');
  writeFileSync(c3Scope, 'old-scope', 'utf8');

  runCrashingCommit({ tokenPath: c3Token, scopePath: c3Scope, envelope: replaceEnvelope, crashPoint: 'after-token' });
  assert.equal(readFileSync(c3Token, 'utf8'), newToken);
  assert.equal(readFileSync(c3Scope, 'utf8'), 'new-scope');
  assert.ok(readdirSync(c3ScopeDir).some(n => n.endsWith('.tmp')));
  assert.ok(readdirSync(c3TokenDir).some(n => n.endsWith('.agy-switch-journal.json')));

  const rec3 = await recoverStandaloneOAuthCommit({ tokenPath: c3Token, scopePath: c3Scope });
  assert.equal(rec3.ok, true);
  assert.equal(rec3.recovered, true);
  assert.equal(rec3.action, 'committed-cleanup');
  assert.equal(readFileSync(c3Token, 'utf8'), newToken);
  assert.equal(readFileSync(c3Scope, 'utf8'), 'new-scope');
  assert.deepEqual(readdirSync(c3TokenDir), ['token']);
  assert.deepEqual(readdirSync(c3ScopeDir), ['scope']);

  // Case 4: Abrupt crash during staging/stop phase -> recovery deletes all 0600 staged temp files and preserves live files
  const c4TokenDir = join(root, 'c4-token');
  const c4ScopeDir = join(root, 'c4-scope');
  mkdirSync(c4TokenDir, { recursive: true });
  mkdirSync(c4ScopeDir, { recursive: true });
  const c4Token = join(c4TokenDir, 'token');
  const c4Scope = join(c4ScopeDir, 'scope');
  writeFileSync(c4Token, oldToken, 'utf8');
  writeFileSync(c4Scope, 'old-scope', 'utf8');

  runCrashingCommit({ tokenPath: c4Token, scopePath: c4Scope, envelope: replaceEnvelope, crashPoint: 'staging' });
  assert.ok(readdirSync(c4TokenDir).some(n => n.endsWith('.tmp')));
  assert.ok(readdirSync(c4ScopeDir).some(n => n.endsWith('.tmp')));

  const rec4 = await recoverStandaloneOAuthCommit({ tokenPath: c4Token, scopePath: c4Scope });
  assert.equal(rec4.ok, true);
  assert.equal(rec4.recovered, true);
  assert.equal(rec4.action, 'aborted-staging');
  assert.equal(readFileSync(c4Token, 'utf8'), oldToken);
  assert.equal(readFileSync(c4Scope, 'utf8'), 'old-scope');
  assert.deepEqual(readdirSync(c4TokenDir), ['token']);
  assert.deepEqual(readdirSync(c4ScopeDir), ['scope']);
});

test('recoverStandaloneOAuthCommit validates all slot journal paths and resumes interrupted recovery', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ssh-recovery-path-collision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modUrl = pathToFileURL(join(process.cwd(), 'lib', 'ssh-account.mjs')).href;
  const token = JSON.stringify({ unified: true, id_token_email: 'new@example.com', token: { refresh_token: '1//new' } });
  const envelope = JSON.stringify({ v: 1, token: Buffer.from(token).toString('base64'), scope: Buffer.from('new-scope').toString('base64') });

  async function createInterruptedJournal(name) {
    const home = join(root, name);
    mkdirSync(join(home, '.gemini'), { recursive: true });
    mkdirSync(join(home, '.config', 'antigravity'), { recursive: true });
    const paths = resolveStandaloneTokenPaths({ home, env: {} });
    writeFileSync(paths.legacy, JSON.stringify({ id_token_email: 'old@example.com', token: { refresh_token: '1//old' } }));
    const scopePath = join(home, '.config', 'antigravity', 'credential-user-scope');
    const crashScript = `
      import { applyStandaloneOAuthEnvelope } from ${JSON.stringify(modUrl)};
      const [home, scopePath, envelope] = process.argv.slice(1);
      await applyStandaloneOAuthEnvelope(envelope, {
        home, env: {}, scopePath, stopLanguageServers: false,
        onAfterScopeCommit() { process.exit(137); }
      });
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript, home, scopePath, envelope], {
      windowsHide: true,
      encoding: 'utf8'
    });
    assert.equal(child.status, 137, child.stderr);
    return { home, paths };
  }

  const { home, paths } = await createInterruptedJournal('tampered');
  const journalPath = join(home, '.gemini', '.jetski-standalone-oauth-token.agy-switch-journal.json');
  const original = readFileSync(journalPath, 'utf8');
  const victim = join(root, '.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp');
  writeFileSync(victim, 'untouched');
  const recover = () => recoverStandaloneOAuthCommit({ home, env: {} });
  const { tempFiles, slotTransaction: { snapshots }, scopePath } = JSON.parse(original);
  const backup = snapshots[0].backupPath;
  const before = readFileSync(backup);
  const mutations = [
    j => { delete j.slotTransaction; },
    j => { j.slotTransaction = null; },
    j => { j.slotTransaction.snapshots = {}; },
    j => { j.slotTransaction.snapshots.pop(); },
    j => { j.slotTransaction.snapshots.push({ path: victim, existed: false, backupPath: '' }); },
    j => { j.slotTransaction.snapshots[0].path = paths.unified; },
    j => { j.slotTransaction.snapshots[0].path = victim; },
    j => { j.slotTransaction.snapshots[1].path = victim; },
    j => { j.slotTransaction.snapshots[0].backupPath = victim; },
    j => { j.slotTransaction.snapshots[0].hash = '0'.repeat(64); },
    j => { j.slotTransaction.targetTokenPath = victim; },
    j => { j.slotTransaction.flagPath = victim; },
    j => { j.tempFiles.stagedScope = victim; },
    j => { j.tempFiles.stagedToken = backup; },
    j => { j.tempFiles.stagedToken = `${home}/.gemini/../.gemini/.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp`; },
    j => { j.phase = 'staging'; j.tempFiles.stagedFlag = victim; }
  ];
  const link = join(home, '.gemini', '.bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.tmp');
  try {
    symlinkSync(victim, link, 'file');
    mutations.push(j => { j.slotTransaction.snapshots[0].backupPath = link; });
  } catch (error) { if (error.code !== 'EPERM') throw error; }
  for (const mutate of mutations) {
    const journal = JSON.parse(original);
    mutate(journal);
    writeFileSync(journalPath, JSON.stringify(journal));
    assert.equal((await recover()).ok, false, String(mutate));
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');
    assert.equal(readFileSync(scopePath, 'utf8'), 'new-scope');
    assert.equal(existsSync(paths.flag), true);
    assert.equal(existsSync(paths.legacy), false);
    assert.deepEqual(readFileSync(backup), before);
    assert.equal(existsSync(tempFiles.stagedToken), true);
    assert.equal(existsSync(journalPath), true);
  }
  writeFileSync(journalPath, original);
  // Simulate a crash after a backup was consumed, before journal cleanup.
  renameSync(backup, paths.legacy);
  assert.equal((await recover()).action, 'rolled-back');
  assert.deepEqual(readFileSync(paths.legacy), before);
  assert.equal(existsSync(paths.flag), false);
  assert.equal(existsSync(scopePath), false);
  assert.equal((await recover()).action, 'none');

  const unifiedCollision = await createInterruptedJournal('unified-token');
  const tokenCollision = await recoverStandaloneOAuthCommit({
    home: unifiedCollision.home, env: {}, scopePath: unifiedCollision.paths.unified
  });
  assert.equal(tokenCollision.ok, false);
  assert.match(tokenCollision.error, /token 和 scope 指向同一文件/);

  const flagCollision = await createInterruptedJournal('session-flag');
  const flagCollisionResult = await recoverStandaloneOAuthCommit({
    home: flagCollision.home, env: {}, scopePath: flagCollision.paths.flag
  });
  assert.equal(flagCollisionResult.ok, false);
  assert.match(flagCollisionResult.error, /token 和 scope 指向同一文件/);
});
