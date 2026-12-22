import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSshHostAccountsManager, sshAccountsFilePath } from '../lib/ssh-accounts-store.mjs';
import { createSshAccountStore } from '../lib/ssh-account.mjs';
import { extractCredentialMeta, sshHostScope, sshVaultTargetFor } from '../lib/credential-vault.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';

function makeEnvelope(email, refreshToken, scope = 'scope-default') {
  const tokenJson = JSON.stringify({
    auth_method: 'oauth',
    id_token_email: email,
    token: {
      access_token: `ya29.${refreshToken}`,
      refresh_token: refreshToken
    }
  });
  const envelope = JSON.stringify({
    v: 1,
    token: Buffer.from(tokenJson, 'utf8').toString('base64'),
    scope: scope === null ? null : Buffer.from(scope, 'utf8').toString('base64')
  });
  const buf = Buffer.from(envelope, 'utf8');
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
  const { email: normEmail, refreshHash } = extractCredentialMeta(buf);
  return { envelope, hash, email: normEmail, refreshHash };
}

function createFakeLocalVault({ supported = true, reason = '' } = {}) {
  const slots = new Map();
  return {
    slots,
    supported,
    backend: 'win32-credman',
    probe: () => ({ supported, backend: 'win32-credman', reason }),
    sshTargetFor: (host, id) => sshVaultTargetFor(host, id),
    has: target => slots.has(target),
    inspect(target) {
      const text = slots.get(target);
      if (!text) return { exists: false, hash: '' };
      const buf = Buffer.from(text, 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
      const { email, refreshHash } = extractCredentialMeta(buf);
      return { exists: true, hash, ...(email ? { email } : {}), ...(refreshHash ? { refreshHash } : {}) };
    },
    writeTargetEnvelope(target, envelopeText, { expectedEmail = '', expectedHash = '' } = {}) {
      const buf = Buffer.from(envelopeText, 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
      const { email, refreshHash } = extractCredentialMeta(buf);
      if (expectedEmail && email !== expectedEmail.toLowerCase()) {
        return { ok: false, mismatch: true, actualEmail: email, expectedEmail: expectedEmail.toLowerCase(), error: 'mismatch' };
      }
      if (expectedHash && hash !== expectedHash.toUpperCase()) {
        return { ok: false, error: 'credential changed since inspection' };
      }
      slots.set(target, envelopeText);
      return { ok: true, bytes: buf.length, hash, email, refreshHash };
    },
    readTargetEnvelope(target, { expectedEmail = '', expectedHash = '' } = {}) {
      const text = slots.get(target);
      if (!text) return { ok: true, exists: false, envelope: '', hash: '' };
      const buf = Buffer.from(text, 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
      const { email, refreshHash } = extractCredentialMeta(buf);
      if (expectedEmail && email !== expectedEmail.toLowerCase()) {
        return { ok: false, exists: true, mismatch: true, actualEmail: email, expectedEmail: expectedEmail.toLowerCase(), error: 'mismatch' };
      }
      if (expectedHash && hash !== expectedHash.toUpperCase()) {
        return { ok: false, exists: true, error: 'credential changed since inspection' };
      }
      return { ok: true, exists: true, envelope: text, bytes: buf.length, hash, email, refreshHash };
    },
    remove(target) {
      slots.delete(target);
      return { ok: true };
    }
  };
}

function createFakeRemoteBridge(initialByHost = {}) {
  const hostState = new Map();
  const calls = [];
  for (const [host, entry] of Object.entries(initialByHost)) {
    hostState.set(host, {
      platform: 'linux',
      fileSupported: true,
      lsPids: [5001],
      ...entry
    });
  }
  return {
    calls,
    hostState,
    async accountInspect(host) {
      calls.push({ method: 'accountInspect', host });
      const st = hostState.get(host);
      if (!st) return { exists: false, fileSupported: false, platform: 'linux', email: '', refreshHash: '', hash: '', lsPids: [] };
      if (!st.fileSupported || !st.current) {
        return { exists: false, fileSupported: false, platform: st.platform || 'linux', email: '', refreshHash: '', hash: '', lsPids: st.lsPids || [] };
      }
      return {
        exists: true,
        fileSupported: true,
        safeToSwitch: st.safeToSwitch !== false,
        credentialScopes: st.credentialScopes || [],
        platform: st.platform || 'linux',
        email: st.current.email,
        refreshHash: st.current.refreshHash,
        hash: st.current.hash,
        tokenMtimeMs: Date.now() - 1000,
        scopeExists: true,
        lsPids: st.lsPids || []
      };
    },
    async accountReadEnvelope(host, { expectedEmail = '', expectedHash = '' } = {}) {
      calls.push({ method: 'accountReadEnvelope', host, expectedEmail });
      const st = hostState.get(host);
      if (!st?.current) return { ok: false, exists: false, error: 'missing' };
      if (expectedEmail && st.current.email !== expectedEmail.toLowerCase()) {
        return { ok: false, exists: true, mismatch: true, actualEmail: st.current.email, expectedEmail };
      }
      if (expectedHash && st.current.hash !== expectedHash.toUpperCase()) {
        return { ok: false, exists: true, error: 'credential changed since inspection' };
      }
      return {
        ok: true,
        exists: true,
        envelope: st.current.envelope,
        bytes: Buffer.byteLength(st.current.envelope, 'utf8'),
        hash: st.current.hash,
        email: st.current.email,
        refreshHash: st.current.refreshHash
      };
    },
    async accountSwitchApply(host, { envelope, expectedEmail = '', expectedHash = '', stopLanguageServers = true } = {}) {
      calls.push({ method: 'accountSwitchApply', host, expectedEmail, stopLanguageServers });
      const buf = Buffer.from(envelope, 'utf8');
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 12).toUpperCase();
      const { email, refreshHash } = extractCredentialMeta(buf);
      if (expectedEmail && email !== expectedEmail.toLowerCase()) {
        return { ok: false, mismatch: true, actualEmail: email, expectedEmail };
      }
      if (expectedHash && hash !== expectedHash.toUpperCase()) {
        return { ok: false, error: 'credential changed since inspection' };
      }
      const st = hostState.get(host) || { platform: 'linux', fileSupported: true, lsPids: [] };
      const stoppedPids = stopLanguageServers ? [...(st.lsPids || [])] : [];
      st.current = { envelope, hash, email, refreshHash };
      st.lsPids = [];
      hostState.set(host, st);
      return { ok: true, hash, email, refreshHash, stoppedPids };
    }
  };
}

test('createSshHostAccountsManager manages isolated per-host SSH accounts with encrypted local vault backups, LS stop on switch, and anti-clobber protection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-mgr-'));
  try {
    let clock = 1_796_000_000_000;
    const envA = makeEnvelope('alpha@example.com', '1//rt-alpha-ssh');
    const envB = makeEnvelope('beta@example.com', '1//rt-beta-ssh');
    const envDev = makeEnvelope('dev@example.com', '1//rt-dev-ssh');

    const vault = createFakeLocalVault();
    const remote = createFakeRemoteBridge({
      myserver: { current: envA, lsPids: [5101] },
      devbox: { current: envDev, lsPids: [6201] }
    });
    const ledger = createSshAccountStore(dir);
    const mgr = createSshHostAccountsManager(dir, { now: () => clock, vault, remote, sshAccountLedger: ledger });

    // 1. Initial syncActive on myserver backs up alpha to local vault and skips redundant read on unchanged repeat sync
    const s1 = await mgr.syncActive('myserver', {
      email: 'alpha@example.com',
      name: 'Alpha SSH',
      tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.75 }] }]
    });
    assert.equal(s1.isRemoteSsh, true);
    assert.equal(s1.sshHost, 'myserver');
    assert.equal(s1.sshManaged, true);
    assert.equal(s1.vaultSupported, true);
    assert.equal(s1.accounts.length, 1);
    assert.equal(s1.accounts[0].hasCredential, true);
    assert.equal(mgr.canRecordQuota('myserver', 'alpha@example.com'), true);
    assert.equal(existsSync(sshAccountsFilePath(dir, 'myserver')), true);
    assert.equal(existsSync(join(dir, 'accounts.json')), false, 'must never write local accounts.json');

    const readCountAfterFirst = remote.calls.filter(c => c.method === 'accountReadEnvelope').length;
    assert.equal(readCountAfterFirst, 1);

    await mgr.syncActive('myserver', {
      email: 'alpha@example.com',
      name: 'Alpha SSH',
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.7 }] }]
    });
    assert.equal(remote.calls.filter(c => c.method === 'accountReadEnvelope').length, 1, 'unchanged hash must skip redundant secret read over SSH');

    // 2. Host isolation: devbox has its own file and vault slot
    const devSync = await mgr.syncActive('devbox', { email: 'dev@example.com', name: 'Dev Only', groups: [] });
    assert.equal(devSync.accounts.length, 1);
    assert.equal(devSync.accounts[0].email, 'dev@example.com');
    assert.equal((await mgr.list('myserver')).accounts.length, 1);

    // 3. Add second account beta@example.com on myserver
    const prep = await mgr.prepareAdd('myserver', { pendingAlias: 'Backup SSH' });
    assert.equal(prep.ok, true);
    assert.equal(prep.prevCredHash, envA.hash);

    // Simulate OAuth login writing beta to remote host
    remote.hostState.get('myserver').current = envB;
    clock += 5000;
    const added = await mgr.completeAdd('myserver', {
      email: 'beta@example.com',
      prevEmail: 'alpha@example.com',
      prevCredHash: prep.prevCredHash,
      prevRefreshHash: prep.prevRefreshHash
    });
    assert.equal(added.ok, true);
    assert.equal(added.accountChanged, true);
    assert.equal(added.sshReconnectRequired, true);
    assert.deepEqual(added.stoppedLsPids, [5101]);
    assert.equal(added.accounts.length, 2);
    const betaAcct = added.accounts.find(a => a.email === 'beta@example.com');
    assert.equal(betaAcct.alias, 'Backup SSH');
    assert.equal(betaAcct.hasCredential, true);

    // 4. Anti-clobber: stale alpha syncActive while pendingSwitch is active (before new LS starts) is ignored
    const staleSync = await mgr.syncActive('myserver', { email: 'alpha@example.com', groups: [] });
    assert.equal(staleSync.pendingSwitchIgnored, true);
    assert.equal(staleSync.syncSkipped, true);

    // New LS starts on myserver with PID 5202 and UI reconnects as beta -> clears pendingSwitch cleanly
    remote.hostState.get('myserver').lsPids = [5202];
    const betaConfirm = await mgr.syncActive('myserver', {
      email: 'beta@example.com',
      name: 'Beta SSH',
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.9 }] }]
    });
    assert.equal(betaConfirm.canRecordQuota, true);
    assert.equal(betaConfirm.confirmedQuotaEmail, 'beta@example.com');
    assert.equal(betaConfirm.switchPending, undefined);
    assert.equal(betaConfirm.manualSwitchConfirmed, undefined);

    // 5. Switch back to alpha@example.com -> stops LS 5202 and atomically restores alpha envelope from local vault
    const alphaAcct = betaConfirm.accounts.find(a => a.email === 'alpha@example.com');
    clock += 5000;
    const switched = await mgr.switchAccount('myserver', alphaAcct.id);
    assert.equal(switched.ok, true);
    assert.equal(switched.sshReconnectRequired, true);
    assert.equal(switched.switchPending, true);
    assert.deepEqual(switched.stoppedLsPids, [5202]);
    assert.equal(remote.hostState.get('myserver').current.email, 'alpha@example.com');

    // Confirm switch mismatch quarantine when new LS boots still logged into beta instead of alpha
    remote.hostState.get('myserver').lsPids = [5303];
    const oldWindow = await mgr.syncActive('myserver', { email: 'beta@example.com' }, { windowStartedAtMs: clock - 1 });
    assert.equal(oldWindow.pendingSwitchIgnored, true);
    assert.equal(oldWindow.accounts.find(a => a.id === alphaAcct.id).hasCredential, true);
    const wrongAfterSwitch = await mgr.syncActive('myserver', { email: 'beta@example.com', groups: [] }, { windowStartedAtMs: clock + 1 });
    assert.equal(wrongAfterSwitch.switchMismatch?.expectedEmail, 'alpha@example.com');
    assert.equal(wrongAfterSwitch.switchMismatch?.actualEmail, 'beta@example.com');
    assert.equal(wrongAfterSwitch.manualSwitchConfirmed, undefined);
    assert.equal(wrongAfterSwitch.accounts.find(a => a.id === alphaAcct.id).hasCredential, false);

    // 6. Rename, disable, reorder, remove (deletes local vault slot)
    const renamed = await mgr.renameAccount('myserver', betaAcct.id, 'Primary SSH');
    assert.equal(renamed.account.alias, 'Primary SSH');
    const disabled = await mgr.setDisabled('myserver', alphaAcct.id, true);
    assert.equal(disabled.account.disabled, true);
    const reordered = await mgr.reorderAccounts('myserver', [betaAcct.id, alphaAcct.id]);
    assert.deepEqual(reordered.accounts.map(a => a.id), [betaAcct.id, alphaAcct.id]);
    const alphaSlot = vault.sshTargetFor('myserver', alphaAcct.id);
    assert.equal(vault.has(alphaSlot), true);
    const removed = await mgr.removeAccount('myserver', alphaAcct.id);
    assert.equal(removed.accounts.length, 1);
    assert.equal(vault.has(alphaSlot), false, 'removing remote account must delete its local vault backup');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolved SSH connections with identical labels keep separate accounts, quotas and credential slots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-routes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const one = { host: 'dev', configFile: join(dir, 'one.conf') };
  const two = { host: 'dev', configFile: join(dir, 'two.conf') };
  const vault = createFakeLocalVault();
  const remote = createFakeRemoteBridge();
  const manager = createSshHostAccountsManager(dir, { remote, vault });
  for (const [route, user] of [[one, 'first'], [two, 'second']]) {
    const credential = makeEnvelope(user + '@example.com', user);
    remote.hostState.set(route, { current: credential, fileSupported: true, platform: 'linux', lsPids: [5000] });
    const snapshot = await manager.syncActive(route, { email: credential.email });
    assert.equal(snapshot.sshHost, 'dev');
    assert.equal(snapshot.sshUsesCustomConfig, true);
    assert.equal(snapshot.accounts.length, 1);
    assert.equal(snapshot.accounts[0].hasCredential, true);
    assert.equal(manager.canRecordQuota(route, credential.email), true);
    assert.equal(vault.has(vault.sshTargetFor(route, snapshot.activeId)), true);
  }
  const first = await manager.list(one), second = await manager.list(two);
  assert.equal(first.accounts[0].email, 'first@example.com');
  assert.equal(second.accounts[0].email, 'second@example.com');
  assert.equal(manager.canRecordQuota(two, first.accounts[0].email), false);
  await assert.rejects(manager.switchAccount(two, first.activeId), /账号不存在/);
  assert.equal(remote.calls.some(c => c.method === 'accountSwitchApply'), false);
});

test('backup, add and remove failures keep recoverable SSH accounts and retry the same slot', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-account-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = makeEnvelope('a@example.com', 'mock-a'), b = makeEnvelope('b@example.com', 'mock-b');
  const remote = createFakeRemoteBridge({ dev: { current: a, credentialScopes: ['a'.repeat(64)] } });
  const vault = createFakeLocalVault();
  const manager = createSshHostAccountsManager(dir, { remote, vault });
  const first = await manager.syncActive('dev', { email: a.email });
  const prep = await manager.prepareAdd('dev');
  const server = remote.hostState.get('dev');
  server.current = b;
  const login = { email: b.email, prevEmail: a.email, prevCredHash: prep.prevCredHash };
  const apply = remote.accountSwitchApply;
  remote.accountSwitchApply = async () => { throw new Error('connection lost'); };
  await assert.rejects(manager.completeAdd('dev', login), /connection lost/);
  const restart = createSshHostAccountsManager(dir, { remote, vault });
  const snapshot = await restart.list('dev');
  const saved = snapshot.accounts.find(acct => acct.email === b.email);
  assert.equal(saved.hasCredential, true);
  assert.equal(snapshot.activeId, first.activeId);
  assert.equal(vault.has(vault.sshTargetFor('dev', saved.id)), true);
  remote.accountSwitchApply = apply;
  const retry = await restart.completeAdd('dev', login);
  assert.equal(retry.activeId, saved.id);
  assert.equal(vault.slots.size, 2);
  server.lsPids = [6200];
  await restart.syncActive('dev', { email: b.email });
  server.current = makeEnvelope(b.email, 'rotated');
  const write = vault.writeTargetEnvelope;
  vault.writeTargetEnvelope = () => ({ ok: false, error: 'locked' });
  const previousCalls = remote.calls.filter(c => c.method === 'accountSwitchApply').length;
  await assert.rejects(restart.switchAccount('dev', first.activeId), /locked/);
  assert.equal(remote.calls.filter(c => c.method === 'accountSwitchApply').length, previousCalls);
  assert.equal(server.current.email, b.email);
  vault.writeTargetEnvelope = write;

  for (const lsPids of [[], [6200, 6201]]) {
    server.lsPids = lsPids;
    const pick = await restart.pickAutoSwitch('dev');
    assert.equal(pick.autoSwitchDeferred, true);
    assert.equal(pick.candidate, null);
  }
  server.lsPids = [6200];
  assert.equal((await restart.pickAutoSwitch('dev')).candidate.id, first.activeId);

  // Verify canAutoSwitch deferral receives credentialScopes and prevents auto-switch when busy
  server.credentialScopes = ['a', 'b', 'c', 'd'].map(c => c.repeat(64));
  let seenScopes = null;
  const deferredPick = await restart.pickAutoSwitch('dev', '', {
    canAutoSwitch: async scopes => { seenScopes = scopes; return false; }
  });
  assert.equal(deferredPick.autoSwitchDeferred, true);
  assert.deepEqual(seenScopes, server.credentialScopes);
  const deferredSwitch = await restart.switchAccount('dev', first.activeId, {
    auto: true,
    canAutoSwitch: async () => false
  });
  assert.equal(deferredSwitch.autoSwitchDeferred, true);
  assert.equal(remote.calls.filter(c => c.method === 'accountSwitchApply').length, previousCalls);

  const remove = vault.remove;
  vault.remove = () => ({ ok: false, error: 'delete failed' });
  await assert.rejects(restart.removeAccount('dev', first.activeId), /delete failed/);
  assert.equal((await restart.list('dev')).accounts.length, 2);
  vault.remove = remove;
  assert.equal((await restart.removeAccount('dev', first.activeId)).accounts.length, 1);

  server.fileSupported = false;
  const fallback = await restart.syncActive('dev', { email: 'new@example.com' }, { windowStartedAtMs: Date.now() + 1 });
  assert.equal(fallback.accounts.find(acct => acct.id === fallback.activeId)?.email, 'new@example.com');
  assert.equal(fallback.accounts.some(acct => acct.id === saved.id), true);
});

test('createSshHostAccountsManager gracefully degrades to Scheme A read-only mode on non-file remote hosts (e.g. macOS Keychain)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-scheme-a-'));
  try {
    const vault = createFakeLocalVault();
    const remote = createFakeRemoteBridge({
      'mac-mini': { platform: 'darwin', fileSupported: false, current: null, lsPids: [] }
    });
    const mgr = createSshHostAccountsManager(dir, { vault, remote });

    const listed = await mgr.list('mac-mini');
    assert.equal(listed.isRemoteSsh, true);
    assert.equal(listed.sshHost, 'mac-mini');
    assert.equal(listed.sshManaged, false);
    assert.equal(listed.vaultSupported, false);
    assert.match(listed.vaultReason || '', /macOS/);

    // syncActive returns live remote account for display without writing to local vault
    const synced = await mgr.syncActive('mac-mini', {
      email: 'macuser@example.com',
      name: 'Mac Remote',
      tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.8 }] }]
    });
    assert.equal(synced.sshManaged, false);
    assert.equal(synced.accounts.length, 1);
    assert.equal(synced.accounts[0].email, 'macuser@example.com');
    assert.equal(vault.slots.size, 0);

    await assert.rejects(() => mgr.prepareAdd('mac-mini'), /macOS/);
    const autoPick = await mgr.pickAutoSwitch('mac-mini', 'gemini');
    assert.equal(autoPick.candidate, null);
    assert.equal(autoPick.sshManaged, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native host isolates SSH quota samples and defers auto-switch when another window shares busy credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-host-ssh-accts-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12349\n');
  const originalFetch = globalThis.fetch;
  const targets = [
    { id: 'local-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5021/c/c-local', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/local' },
    { id: 'ssh-1', type: 'page', title: 'Proj - Antigravity (SSH: myserver)', url: 'https://127.0.0.1:5022/c/c-remote', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh' },
    { id: 'ssh-unresolved', type: 'page', title: 'Loading - Antigravity', url: 'https://127.0.0.1:5023/c/c-pending', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh-unresolved' },
    { id: 'ssh-alias', type: 'page', title: 'Other - Antigravity (SSH: alias)', url: 'https://127.0.0.1:5024/c/c-other', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/ssh-alias' }
  ];
  globalThis.fetch = async () => ({ json: async () => targets });

  const localCalls = [];
  const sshCalls = [];
  const clientsByEndpoint = new Map();
  const now = Date.now();
  const serverScopes = ['a', 'b', 'c', 'd'].map(c => c.repeat(64));
  // Different token slots, shared credential-user-scope only.
  let aliasScopes = ['e', 'f', '0', 'd'].map(c => c.repeat(64));
  let aliasBusy = true;
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: dir,
      env: { ANTIGRAVITY_APP_DATA_DIR: join(dir, 'local-app-data') },
      onStatus() {},
      parseSessionData: id => ({ conversationId: id, contextWindow: { usedTokens: 0, maxTokens: 1000, models: [] }, telemetry: {}, turns: [], requests: [], errors: [], progress: { status: 'complete', tasks: [] } }),
      accountsStore: {
        list() { localCalls.push('list'); return { activeId: 'local-a', accounts: [{ id: 'local-a', email: 'local@example.com' }], vaultSupported: true }; },
        syncActive() { localCalls.push('syncActive'); return { activeId: 'local-a', accounts: [], vaultSupported: true, canRecordQuota: true, confirmedQuotaEmail: 'local@example.com' }; },
        canRecordQuota() { return true; }
      },
      remoteTelemetry: {
        async accountInspect() { return { credentialScopes: aliasScopes }; },
        async dashboard() {
          return {
            remoteAccount: { email: 'remote@example.com', tokenMtimeMs: now - 30_000 },
            requests: [
              { id: 'before-login', model: 'Gemini 4 Neon (High)', inputTokens: 1000, timestampMs: now - 60_000 },
              { id: 'after-login', model: 'Gemini 4 Neon (High)', inputTokens: 1000, timestampMs: now - 1000 }
            ]
          };
        }
      },
      sshHostAccountsStore: {
        async list(host) { sshCalls.push(['list', host]); return { isRemoteSsh: true, sshHost: host, sshManaged: true, vaultSupported: true, activeId: 'ssh-a', accounts: [{ id: 'ssh-a', email: 'remote@example.com' }] }; },
        async syncActive(host, snap) { sshCalls.push(['syncActive', host, snap?.email]); return { isRemoteSsh: true, sshHost: host, sshManaged: true, vaultSupported: true, activeId: 'ssh-a', accounts: [{ id: 'ssh-a', email: snap?.email || '' }] }; },
        async switchAccount(host, id, { auto, canAutoSwitch }) {
          if (auto && !await canAutoSwitch(serverScopes)) return { autoSwitchDeferred: true };
          sshCalls.push(['switchAccount', host, id]);
          return { ok: true, sshReconnectRequired: true, sshHost: host, isRemoteSsh: true, sshManaged: true, activeId: id, accounts: [] };
        },
        canRecordQuota() { return true; }
      },
      discover: async () => ['sampleNativeName'],
      connect: async endpoint => {
        const isSsh = endpoint.endsWith('/ssh');
        const isAlias = endpoint.endsWith('/ssh-alias');
        const sshHost = isAlias ? 'alias' : (isSsh ? 'myserver' : '');
        const isUnresolved = endpoint.endsWith('/ssh-unresolved');
        const listeners = new Set();
        const replies = [];
        const client = {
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
              if (expr.includes('navigator.userAgent')) {
                return {
                  result: {
                    value: {
                      ua: 'Mozilla/5.0 Antigravity/2.34.0', isHub: true,
                      sshKind: (sshHost || isUnresolved) ? 'ssh' : '',
                      sshHost,
                      title: sshHost ? `Proj - Antigravity (SSH: ${sshHost})` : 'Antigravity'
                    }
                  }
                };
              }
              if (expr.includes('ssh.getState')) {
                return { result: { value: { sshHost, title: '' } } };
              }
              if (expr.includes('adapter.runningConversationIds()')) {
                return { result: { value: !(isAlias && aliasBusy) } };
              }
              if (expr.includes('globalThis.__agyPowertoolsReceive')) {
                const m = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
                if (m) replies.push({ id: Number(m[1]), payload: JSON.parse(m[2]) });
                return { result: { value: true } };
              }
              return { result: { value: false } };
            }
            return {};
          }
        };
        clientsByEndpoint.set(endpoint, client);
        return client;
      }
    });

    await stop.ready;
    const localClient = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/local');
    const sshClient = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh');
    const unresolvedClient = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh-unresolved');
    const aliasClient = clientsByEndpoint.get('ws://127.0.0.1:12349/devtools/page/ssh-alias');
    for (const [c, orig] of [
      [localClient, 'https://127.0.0.1:5021'],
      [sshClient, 'https://127.0.0.1:5022'],
      [unresolvedClient, 'https://127.0.0.1:5023'],
      [aliasClient, 'https://127.0.0.1:5024']
    ]) {
      await c.emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 10, origin: orig, auxData: { isDefault: true, frameId: 'main-frame' } } } });
    }
    const rpc = async (client, id, body) => {
      await client.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id, ...body }) }
      });
      return client.replies.find(r => r.id === id)?.payload;
    };

    // Enable multiAccount
    await rpc(localClient, 1, { method: 'settings.set', settings: { multiAccount: true } });

    const localList = await rpc(localClient, 2, { method: 'accounts.list' });
    assert.equal(localList.accounts[0].email, 'local@example.com');

    const sshList = await rpc(sshClient, 3, { method: 'accounts.list' });
    assert.equal(sshList.isRemoteSsh, true);
    assert.equal(sshList.sshHost, 'myserver');
    assert.equal(sshList.sshManaged, true);
    assert.equal(sshList.accounts[0].email, 'remote@example.com');

    const sshSync = await rpc(sshClient, 4, { method: 'accounts.syncActive', snapshot: { email: 'remote@example.com' } });
    assert.equal(sshSync.sshHost, 'myserver');

    const sshSwitch = await rpc(sshClient, 5, { method: 'accounts.switch', accountId: 'ssh-b' });
    assert.equal(sshSwitch.sshReconnectRequired, true);
    assert.equal(sshSwitch.sshHost, 'myserver');

    // Unresolved SSH window MUST NOT fall through to local accountsStore!
    const localCallsBefore = localCalls.length;
    const unresolvedList = await rpc(unresolvedClient, 6, { method: 'accounts.list' });
    assert.equal(unresolvedList.isRemoteSsh, true);
    assert.equal(unresolvedList.sshManaged, false);
    assert.equal(localCalls.length, localCallsBefore);
    const unresolvedSwitch = await rpc(unresolvedClient, 7, { method: 'accounts.switch', accountId: 'local-a' });
    assert.match(unresolvedSwitch.error, /SSH/);
    assert.equal(localCalls.length, localCallsBefore);

    const autoSwitch = { method: 'accounts.switch', accountId: 'ssh-a', auto: true };
    assert.equal((await rpc(sshClient, 8, autoSwitch)).autoSwitchDeferred, true);
    aliasScopes = ['e'.repeat(64), 'f'.repeat(64)];
    assert.equal((await rpc(sshClient, 9, autoSwitch)).sshReconnectRequired, true);
    aliasScopes = serverScopes;
    aliasBusy = false;
    assert.equal((await rpc(sshClient, 10, autoSwitch)).sshReconnectRequired, true);
    assert.deepEqual(sshCalls, [
      ['list', 'myserver'],
      ['syncActive', 'myserver', 'remote@example.com'],
      ['switchAccount', 'myserver', 'ssh-b'],
      ['switchAccount', 'myserver', 'ssh-a'],
      ['switchAccount', 'myserver', 'ssh-a']
    ]);

    await rpc(localClient, 11, { method: 'accounts.syncActive', snapshot: { email: 'local@example.com' } });
    const quota = (bucketId, accountKey) => ({
      method: 'quota.observe', accountKey,
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId, remainingFraction: 0.5, resetTimeMs: now + 600_000 }] }]
    });
    const remoteQuota = await rpc(sshClient, 12, quota('gemini-remote', 'remote@example.com'));
    assert.equal(remoteQuota.estimates[0].observedRequests, 1);
    await rpc(aliasClient, 13, quota('gemini-alias', 'remote@example.com'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'account-timeline.json'))).map(row => row.email), ['local@example.com']);
    for (const [host, id] of [['myserver', 'gemini-remote'], ['alias', 'gemini-alias']]) {
      const samples = JSON.parse(readFileSync(join(dir, 'ssh-quota', sshHostScope(host), 'quota-samples.json')));
      assert.deepEqual(samples.map(row => row.id), [`remote@example.com::${id}`]);
    }
    const dash = await rpc(sshClient, 14, { method: 'dashboard', accountKey: 'remote@example.com' });
    assert.deepEqual(dash.quotaSamples.map(row => row.bucketId), ['gemini-remote']);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
