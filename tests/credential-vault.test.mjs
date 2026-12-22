import { extractJwtEmail, extractStandaloneOAuthEnvelopeMeta } from '../lib/ssh-account.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createAccountsStore } from '../lib/accounts.mjs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACTIVE_SERVICE,
  ACTIVE_TARGET,
  ACTIVE_USERNAME,
  UNIFIED_ACTIVE_TARGET,
  UNIFIED_ACTIVE_USERNAME,
  SECRET_SERVICE,
  SSH_VAULT_SERVICE,
  VAULT_SERVICE,
  buildMacKeychainReadScript,
  buildMacKeychainWriteScript,
  createCredentialVault,
  clearStandaloneDictationToken,
  deleteSecret,
  extractCredentialEmail,
  extractCredentialMeta,
  extractCredentialRefreshHash,
  readSecret,
  secretTargetFor,
  sshHostScope,
  sshVaultTargetFor,
  vaultTargetFor,
  writeSecret
} from '../lib/credential-vault.mjs';

test('vaultTargetFor validates account IDs and rejects invalid or injection-like names', () => {
  assert.equal(vaultTargetFor('acct-123_ab'), 'agy-powertools:account:acct-123_ab');
  for (const bad of ['', '   ', '../etc', 'a b', 'acct:1', 'a"b', 'x'.repeat(65)]) {
    assert.throws(() => vaultTargetFor(bad), /账号标识/);
  }
});

test('Windows credential vault passes target names via environment variables and avoids leaking secrets', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-win-cred-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const vault = createCredentialVault({
    platform: 'win32',
    home,
    runSpawn(cmd, args, opts) {
      calls.push({ cmd, args, env: opts.env });
      const op = opts.env.AGY_CRED_OP;
      if (op === 'has' || op === 'inspect') return { status: 0, stdout: '{"ok":true,"exists":true,"bytes":512,"hash":"AABBCCDDEEFF"}\n', stderr: '' };
      if (op === 'copy') return { status: 0, stdout: '{"ok":true,"bytes":512,"hash":"AABBCCDDEEFF"}\n', stderr: '' };
      if (op === 'read') return { status: 0, stdout: JSON.stringify({ ok: true, exists: true, data: Buffer.from('x'.repeat(512)).toString('base64') }) };
      return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
    }
  });
  assert.equal(vault.supported, true);
  assert.equal(vault.hasSaved('acct-1'), true);
  assert.deepEqual(vault.inspectSaved('acct-1'), { exists: true, hash: 'AABBCCDDEEFF' });
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].env.AGY_CRED_SRC, 'agy-powertools:account:acct-1');

  const saved = vault.saveActiveTo('acct-1');
  assert.deepEqual(saved, { ok: true, bytes: 512, hash: 'AABBCCDDEEFF' });
  assert.equal(calls[2].env.AGY_CRED_SRC, ACTIVE_TARGET);
  assert.equal(calls[2].env.AGY_CRED_DST, 'agy-powertools:account:acct-1');

  const restored = vault.restoreToActive('acct-1');
  assert.equal(restored.ok, true);
  assert.equal(restored.bytes, 512);
  const restoreCopy = calls.find(call => call.env.AGY_CRED_OP === 'copy' && call.env.AGY_CRED_DST === ACTIVE_TARGET);
  assert.equal(restoreCopy.env.AGY_CRED_SRC, 'agy-powertools:account:acct-1');
  assert.equal(restoreCopy.env.AGY_CRED_USER, ACTIVE_USERNAME);

  assert.deepEqual(vault.removeSaved('acct-1'), { ok: true });
  assert.equal(calls.at(-1).env.AGY_CRED_OP, 'remove');
});

test('macOS and Linux credential vaults use stdin pipes for secrets and never pass tokens in CLI args', () => {
  const macCalls = [];
  const macVault = createCredentialVault({
    platform: 'darwin',
    runSpawn(cmd, args, opts) {
      macCalls.push({ cmd, args, input: opts?.input });
      if (args.includes('-w')) return { status: 0, stdout: Buffer.from('secret-refresh-token\n') };
      return { status: 0, stdout: '' };
    }
  });
  assert.equal(macVault.hasSaved('acct-mac'), true);
  const macCopy = macVault.saveActiveTo('acct-mac');
  assert.equal(macCopy.ok, true);
  assert.equal(macCalls[1].cmd, '/usr/bin/security');
  assert.equal(macCalls[2].args[0], '-i');
  assert.equal(macCalls[2].args.includes('secret-refresh-token'), false);
  assert.ok(String(macCalls[2].input).includes('agy-powertools-account'));

  const linuxCalls = [];
  const linuxVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    runSpawn(cmd, args, opts) {
      linuxCalls.push({ cmd, args, inputText: opts?.input ? Buffer.from(opts.input).toString('utf8') : '' });
      if (args[0] === 'lookup') return { status: 0, stdout: Buffer.from('linux-token') };
      return { status: 0, stdout: '' };
    }
  });
  assert.equal(linuxVault.hasSaved('acct-lin'), true);
  assert.equal(linuxVault.restoreToActive('acct-lin').ok, true);
  const storeCall = linuxCalls.find(call => call.args[0] === 'store');
  assert.equal(storeCall.args.includes('linux-token'), false);
  assert.equal(storeCall.inputText, 'linux-token');
});

test('Linux Secret Service selects and transitions between the legacy and unified keyring slots', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-keyring-unified-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Map();
  const unifiedToken = `go-keyring-base64:${Buffer.from(JSON.stringify({ unified: true, id_token_email: 'unified@example.com', token: { refresh_token: '1//unified' } })).toString('base64')}`;
  const legacyToken = JSON.stringify({ id_token_email: 'legacy@example.com', token: { refresh_token: '1//legacy' } });
  const key = (service, username) => `${service}/${username}`;
  const vault = createCredentialVault({
    platform: 'linux', home, env: {}, wsl: false,
    runSpawn(_command, args, options = {}) {
      const values = new Map();
      const storeOffset = args[0] === 'store' ? 2 : 1;
      for (let i = storeOffset; i < args.length; i += 2) values.set(args[i], args[i + 1]);
      if (args[0] === 'lookup') {
        const value = store.get(key(values.get('service'), values.get('username')));
        return value ? { status: 0, stdout: Buffer.from(value) } : { status: 1, stdout: Buffer.alloc(0) };
      }
      if (args[0] === 'store') {
        store.set(key(values.get('service'), values.get('username')), Buffer.from(options.input).toString('utf8'));
        return { status: 0, stdout: Buffer.alloc(0) };
      }
      if (args[0] === 'clear') {
        const removed = store.delete(key(values.get('service'), values.get('username')));
        return { status: removed ? 0 : 1, stdout: Buffer.alloc(0) };
      }
      if (args[0] === 'store') return { status: 0, stdout: Buffer.alloc(0) };
      return { status: 0, stdout: Buffer.alloc(0) };
    }
  });
  const accountTarget = vault.targetFor('acct-unified');
  store.set(key('agy-powertools-account', 'acct-unified'), unifiedToken);
  store.set(key('gemini', ACTIVE_USERNAME), legacyToken);
  store.set(key('gemini', UNIFIED_ACTIVE_USERNAME), unifiedToken);
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const sessionFlag = join(home, '.gemini', 'antigravity-unified-session');
  writeFileSync(sessionFlag, '');

  assert.equal(vault.inspectActive().email, 'unified@example.com');
  const restoredUnified = vault.restoreToActive('acct-unified', { expectedEmail: 'unified@example.com' });
  assert.equal(restoredUnified.ok, true);
  assert.equal(vault.inspectActive().email, 'unified@example.com');
  assert.equal(store.get(key('gemini', UNIFIED_ACTIVE_USERNAME)), unifiedToken);
  assert.equal(store.has(key('gemini', ACTIVE_USERNAME)), false);
  if (process.platform !== 'win32') assert.equal(statSync(sessionFlag).mode & 0o777, 0o600);
  assert.equal(statSync(sessionFlag).size, 0);

  assert.equal(vault.restoreToActive('acct-unified').ok, true);
  store.set(key('agy-powertools-account', 'acct-legacy'), legacyToken);
  const restoredLegacy = vault.restoreToActive('acct-legacy', { expectedEmail: 'legacy@example.com' });
  assert.equal(restoredLegacy.ok, true);
  assert.equal(vault.restoreToActive('acct-legacy').ok, true);
  assert.equal(vault.inspectActive().email, 'legacy@example.com');
  assert.equal(store.get(key('gemini', ACTIVE_USERNAME)), legacyToken);
  assert.equal(store.has(key('gemini', UNIFIED_ACTIVE_USERNAME)), false);
  assert.equal(existsSync(sessionFlag), false);
  assert.equal(accountTarget.endsWith('acct-unified'), true);
});

test('desktop flag failure restores the destination and leaves the old active slot intact', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-flag-rollback-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const token = JSON.stringify({ unified: true, id_token_email: 'new@example.com' });
  for (const platform of ['win32', 'darwin', 'linux']) {
    let current = 'prior';
    const writes = [];
    const vault = createCredentialVault({
      platform, home, env: {}, wsl: false,
      writeSecure() { throw new Error('injected flag failure'); },
      runSpawn(command, args, opts) {
        if (platform === 'win32') {
          const op = opts.env.AGY_CRED_OP;
          if (op === 'inspect') return { status: 0, stdout: '{"ok":true,"exists":true,"unified":true}' };
          if (op === 'read') return { status: 0, stdout: JSON.stringify({ ok: true, exists: true, data: Buffer.from(current).toString('base64') }) };
          if (op === 'copy') current = token;
          else if (op === 'write') current = Buffer.from(opts.input, 'base64').toString();
          else assert.fail(op);
        } else if (platform === 'darwin') {
          if (command.endsWith('osascript')) return { status: 0, stdout: Buffer.from(token).toString('base64') };
          if (args.includes('-w')) return { status: 0, stdout: Buffer.from(current) };
          assert.equal(args[0], '-i');
          current = Buffer.from(String(opts.input).match(/ -X '?([a-f0-9]+)/i)[1], 'hex').toString();
        } else {
          if (args[0] === 'lookup') return { status: 0, stdout: Buffer.from(args.includes('gemini') ? current : token) };
          assert.equal(args[0], 'store');
          current = Buffer.from(opts.input).toString();
        }
        writes.push(current);
        return { status: 0, stdout: '{"ok":true}' };
      }
    });
    const result = vault.restoreToActive('new');
    assert.equal(result.rolledBack, true, platform);
    assert.deepEqual(writes, [token, 'prior']);
    assert.equal(existsSync(join(home, '.gemini', 'antigravity-unified-session')), false);
  }
});

test('Linux reports committed credentials on stale slot cleanup failure and protects nonempty flags', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-clear-failure-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const flag = join(home, '.gemini', 'antigravity-unified-session');
  let writes = 0;
  for (const failure of [{ status: 1 }, { status: 1, stderr: 'locked' }, { status: 1, stderr: 'D-Bus unavailable' },
    { status: 1, stderr: 'permission denied' }, { status: 1, error: new Error('spawn') }, { status: null, signal: 'SIGTERM' }]) {
    const vault = createCredentialVault({ platform: 'linux', home, env: {}, wsl: false,
      runSpawn(_, args) {
        if (args[0] === 'lookup') return { status: 0, stdout: Buffer.from('{"unified":true}') };
        if (args[0] === 'store') { writes++; return { status: 0 }; }
        return failure;
      }
    });
    const result = vault.restoreToActive('new');
    assert.equal(result.ok, false);
    assert.equal(result.committed, true);
    assert.equal(result.cleanupFailed, true);
    assert.equal(statSync(flag).size, 0);
    writeFileSync(flag, 'protected');
    const before = writes;
    assert.equal(vault.restoreToActive('new').ok, false);
    assert.equal(writes, before);
    assert.equal(readFileSync(flag, 'utf8'), 'protected');
    rmSync(flag);
  }
});

test('Windows Credential Manager selects and transitions between the legacy and unified Antigravity targets', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-win-unified-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Map();
  const token = `go-keyring-base64:${Buffer.from(JSON.stringify({ unified: true, id_token_email: 'unified@example.com', token: { refresh_token: '1//unified' } })).toString('base64')}`;
  store.set(vaultTargetFor('acct-unified'), Buffer.from(token).toString('base64'));
  let renderedPowerShell = '';
  const vault = createCredentialVault({
    platform: 'win32', home, env: {},
    runSpawn(_command, args, options) {
      renderedPowerShell = args.at(-1);
      const { AGY_CRED_OP: op, AGY_CRED_SRC: src, AGY_CRED_DST: dst } = options.env;
      if (op === 'read') return { status: 0, stdout: JSON.stringify({ ok: true, exists: store.has(src), data: store.get(src) }) };
      const unifiedFor = target => {
        const secret = store.get(target);
        if (!secret) return false;
        let text = Buffer.from(secret, 'base64').toString('utf8');
        while (text.startsWith('go-keyring-base64:')) text = Buffer.from(text.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
        try { return JSON.parse(text).unified === true; } catch { return false; }
      };
      if (op === 'copy') {
        const secret = store.get(src);
        if (!secret) return { status: 1, stdout: '{"ok":false,"error":"missing"}' };
        store.set(dst, secret);
        return { status: 0, stdout: JSON.stringify({ ok: true, bytes: Buffer.from(secret, 'base64').length, hash: 'AABBCCDDEEFF' }) };
      }
      if (op === 'remove') {
        store.delete(src);
        return { status: 0, stdout: '{"ok":true}' };
      }
      if (op === 'inspect-many') {
        const targets = JSON.parse(options.input);
        return { status: 0, stdout: JSON.stringify({ ok: true, items: targets.map(target => ({ ok: true, exists: store.has(target), hash: store.has(target) ? 'AABBCCDDEEFF' : '' })) }) };
      }
      if (op === 'inspect' || op === 'has') {
        return { status: 0, stdout: JSON.stringify({ ok: true, exists: store.has(src), hash: store.has(src) ? 'AABBCCDDEEFF' : '', unified: unifiedFor(src) }) };
      }
      return { status: 0, stdout: '{"ok":true}' };
    }
  });
  const restored = vault.restoreToActive('acct-unified', { expectedEmail: 'unified@example.com' });
  assert.equal(restored.ok, true);
  assert.ok(renderedPowerShell.includes(String.raw`@"\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\z"`));
  assert.ok(renderedPowerShell.includes(String.raw`Regex.Replace(trimmed.Substring(GoKeyringB64Prefix.Length), @"\s+", "")`));
  assert.equal(store.has(UNIFIED_ACTIVE_TARGET), true);
  assert.equal(store.has(ACTIVE_TARGET), false);
  assert.equal(vault.inspectActive().exists, true);
  const flagPath = join(home, '.gemini', 'antigravity-unified-session');
  if (process.platform !== 'win32') assert.equal(statSync(flagPath).mode & 0o777, 0o600);
  assert.equal(statSync(flagPath).size, 0);
  const inspections = await vault.inspectManyAsync([ACTIVE_TARGET, vaultTargetFor('acct-unified')]);
  assert.equal(inspections.get(ACTIVE_TARGET).exists, true);
  assert.equal(inspections.get(ACTIVE_TARGET).hash, 'AABBCCDDEEFF');
  store.set(vaultTargetFor('acct-legacy'), Buffer.from(JSON.stringify({ id_token_email: 'legacy@example.com', token: { refresh_token: '1//legacy' } })).toString('base64'));
  assert.equal(vault.restoreToActive('acct-legacy', { expectedEmail: 'legacy@example.com' }).ok, true);
  assert.equal(store.has(ACTIVE_TARGET), true);
  assert.equal(store.has(UNIFIED_ACTIVE_TARGET), false);
  assert.equal(existsSync(flagPath), false);
});

test('macOS Keychain selects the unified Antigravity item and remove clears both slots and the flag', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-mac-unified-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Map([
    [`gemini\0${ACTIVE_USERNAME}`, JSON.stringify({ id_token_email: 'legacy@example.com' })],
    [`gemini\0${UNIFIED_ACTIVE_USERNAME}`, `go-keyring-base64:${Buffer.from(JSON.stringify({ unified: true, id_token_email: 'unified@example.com' })).toString('base64')}`]
  ]);
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const flagPath = join(home, '.gemini', 'antigravity-unified-session');
  writeFileSync(flagPath, '');
  const vault = createCredentialVault({
    platform: 'darwin', home, env: {},
    runSpawn(_command, args) {
      const service = args[args.indexOf('-s') + 1];
      const account = args[args.indexOf('-a') + 1];
      const key = `${service}\0${account}`;
      if (args[0] === 'find-generic-password') {
        return store.has(key) ? { status: 0, stdout: Buffer.from(store.get(key)) } : { status: 44, stdout: '' };
      }
      if (args[0] === 'delete-generic-password') {
        const existed = store.delete(key);
        return { status: existed ? 0 : 44, stdout: '' };
      }
      return { status: 0, stdout: '' };
    }
  });
  assert.equal(vault.inspectActive().email, 'unified@example.com');
  assert.equal(vault.has(ACTIVE_TARGET), true);
  assert.deepEqual(vault.remove(ACTIVE_TARGET), { ok: true });
  assert.equal(store.has(`gemini\0${ACTIVE_USERNAME}`), false);
  assert.equal(store.has(`gemini\0${UNIFIED_ACTIVE_USERNAME}`), false);
  assert.equal(existsSync(flagPath), false);
});

test('credential vault extracts id_token_email and blocks mismatched writes across Linux, macOS, and Windows', () => {
  const alphaPayload = JSON.stringify({
    token: { access_token: 'tok-a', refresh_token: 'rt-a' },
    auth_method: 'consumer',
    id_token_email: 'Alpha@Example.com'
  });
  const wslEnvelope = JSON.stringify({
    v: 1,
    token: Buffer.from(alphaPayload, 'utf8').toString('base64'),
    scope: null
  });
  assert.equal(extractCredentialEmail(alphaPayload), 'alpha@example.com');
  assert.equal(extractCredentialEmail(Buffer.from(wslEnvelope, 'utf8')), 'alpha@example.com');
  assert.equal(extractCredentialEmail('opaque-non-json-token'), '');

  // Linux: inspect returns email, and mismatched saveActiveTo refuses without calling secret-tool store
  const linuxOps = [];
  const linuxVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    runSpawn(cmd, args) {
      linuxOps.push(args[0]);
      if (args[0] === 'lookup') return { status: 0, stdout: Buffer.from(alphaPayload, 'utf8') };
      return { status: 0, stdout: '' };
    }
  });
  const inspected = linuxVault.inspectActive();
  assert.equal(inspected.exists, true);
  assert.equal(inspected.email, 'alpha@example.com');
  const blocked = linuxVault.saveActiveTo('acct-beta', { expectedEmail: 'beta@example.com' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.mismatch, true);
  assert.equal(blocked.actualEmail, 'alpha@example.com');
  assert.equal(blocked.expectedEmail, 'beta@example.com');
  assert.equal(linuxOps.includes('store'), false);
  const allowed = linuxVault.saveActiveTo('acct-alpha', { expectedEmail: 'alpha@example.com' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.email, 'alpha@example.com');
  assert.equal(linuxOps.includes('store'), true);

  // macOS: mismatched restoreToActive refuses without calling security -i
  const macOps = [];
  const macVault = createCredentialVault({
    platform: 'darwin',
    runSpawn(_cmd, args) {
      macOps.push(args[0]);
      if (args.includes('-w')) return { status: 0, stdout: Buffer.from(alphaPayload + '\n', 'utf8') };
      return { status: 0, stdout: '' };
    }
  });
  assert.equal(macVault.inspectSaved('acct-alpha').email, 'alpha@example.com');
  const macBlocked = macVault.restoreToActive('acct-beta', { expectedEmail: 'beta@example.com' });
  assert.equal(macBlocked.ok, false);
  assert.equal(macBlocked.mismatch, true);
  assert.equal(macOps.includes('-i'), false);

  // Windows: forwards AGY_CRED_EXPECTED_EMAIL (and clears inherited value when omitted) and surfaces mismatch JSON cleanly
  const winEnvs = [];
  const winVault = createCredentialVault({
    platform: 'win32',
    env: { AGY_CRED_EXPECTED_EMAIL: 'stale@example.com' },
    runSpawn(_cmd, _args, opts) {
      winEnvs.push(opts.env);
      if (opts.env.AGY_CRED_OP === 'read') return { status: 0, stdout: '{"ok":true,"exists":false}' };
      if (opts.env.AGY_CRED_OP === 'inspect') {
        return { status: 0, stdout: '{"ok":true,"exists":true,"bytes":128,"hash":"AABBCCDDEEFF","email":"alpha@example.com"}\n', stderr: '' };
      }
      return {
        status: 1,
        stdout: '{"ok":false,"mismatch":true,"actualEmail":"alpha@example.com","expectedEmail":"beta@example.com","error":"credential email mismatch"}\n',
        stderr: ''
      };
    }
  });
  assert.deepEqual(winVault.inspectSaved('acct-alpha'), { exists: true, hash: 'AABBCCDDEEFF', email: 'alpha@example.com' });
  assert.equal(winEnvs[0].AGY_CRED_EXPECTED_EMAIL, '');
  const winBlocked = winVault.saveActiveTo('acct-beta', { expectedEmail: 'Beta@Example.com' });
  assert.equal(winBlocked.ok, false);
  assert.equal(winBlocked.mismatch, true);
  assert.equal(winBlocked.actualEmail, 'alpha@example.com');
  assert.equal(winBlocked.expectedEmail, 'beta@example.com');
  assert.equal(winEnvs[1].AGY_CRED_EXPECTED_EMAIL, 'beta@example.com');
});

test('Windows credential copy and write keep managed-array copying inside AgyWinCred', () => {
  let script;
  const vault = createCredentialVault({ platform: 'win32', runSpawn(_cmd, args) {
    script = args[args.indexOf('-Command') + 1];
    return { status: 0, stdout: '{"ok":true,"exists":false}', stderr: '' };
  } });
  vault.probe({ force: true });
  const [csharp, powershell] = script.split(/^"@/m);
  assert.match(csharp, /class AgyWinCred[\s\S]*CopyToCredentialBlob[\s\S]*Marshal\.Copy\(bytes, 0, destination, size\)/);
  assert.doesNotMatch(powershell, /Marshal\]::Copy\(\$bytes,/);
  for (const op of ['copy', 'write']) {
    const branch = powershell.split("$op -eq '" + op + "'")[1].split('} elseif')[0];
    assert.match(branch, /\[AgyWinCred\]::CopyToCredentialBlob\(\$bytes, \$blobCopy, \$size\)/);
  }
});

test('Windows Credential Manager writes and copies nonzero bytes between isolated test targets', { skip: process.platform !== 'win32' }, () => {
  const from = randomUUID();
  const to = randomUUID();
  const value = JSON.stringify({ id_token_email: 'vault-test@example.com', sample: 'X'.repeat(600) });
  let script;
  const vault = createCredentialVault({ platform: 'win32', runSpawn(cmd, args, opts) {
    script = args;
    return spawnSync(cmd, args, opts);
  } });
  try {
    const written = vault.writeSecret(from, value);
    assert.equal(written.ok, true, written.error);
    const copied = spawnSync('powershell.exe', script, {
      encoding: 'utf8', windowsHide: true, timeout: 25000,
      env: { ...process.env, AGY_CRED_OP: 'copy', AGY_CRED_SRC: secretTargetFor(from), AGY_CRED_DST: secretTargetFor(to), AGY_CRED_USER: 'agy-test', AGY_CRED_EXPECTED_EMAIL: 'vault-test@example.com', AGY_CRED_EXPECTED_HASH: '' }
    });
    assert.equal(copied.status, 0, copied.stderr);
    assert.equal(JSON.parse(copied.stdout).ok, true, copied.stdout);
    assert.equal(vault.readSecret(to).value, value);

    const conflicting = JSON.stringify({ id_token_email: 'vault-test@example.com', id_token: jwtFor('other@example.com') });
    assert.equal(vault.writeSecret(from, conflicting).ok, true);
    const inspection = vault.inspect(secretTargetFor(from));
    assert.equal(inspection.exists, true);
    assert.equal(inspection.emailConflict, true);
    assert.equal(inspection.email, undefined);
    const rejected = vault.copy(secretTargetFor(from), secretTargetFor(to));
    assert.equal(rejected.mismatch, true);
    assert.equal(rejected.actualEmail, '');
    assert.equal(vault.readSecret(to).value, value);
  } finally {
    vault.deleteSecret(from);
    vault.deleteSecret(to);
  }
});

test('Windows PowerShell WIN32_SCRIPT compiles Add-Type and extracts id_token_email across direct JSON, decoy keys, and WSL envelopes', { skip: process.platform !== 'win32' }, () => {
  let capturedScript = '';
  const probeVault = createCredentialVault({
    platform: 'linux',
    wsl: true,
    runSpawn(cmd, args, opts) {
      capturedScript = args[args.indexOf('-Command') + 1];
      return spawnSync(cmd, args, { ...opts, timeout: 20000 });
    }
  });
  const probed = probeVault.probe({ force: true });
  assert.equal(probed.supported, true, `WIN32_SCRIPT probe failed: ${probed.reason}`);
  assert.ok(capturedScript.includes('class AgyWinCred'));

  const endMatch = capturedScript.match(/^"@/m);
  assert.ok(endMatch && typeof endMatch.index === 'number');
  const addTypeBlock = capturedScript.slice(0, endMatch.index + endMatch[0].length);
  const directPayload = JSON.stringify({
    token: { access_token: 'tok-a', refresh_token: 'rt-a' },
    id_token_email: 'Alpha@Example.com'
  });
  const decoyPayload = JSON.stringify({
    note: 'id_token_email',
    other: 'decoy@example.com',
    id_token_email: 'Real@Example.com'
  });
  const wslEnvelope = JSON.stringify({
    v: 1,
    token: Buffer.from(JSON.stringify({ id_token_email: 'Beta@Example.com', token: { refresh_token: 'rt-beta-123' } }), 'utf8').toString('base64'),
    scope: null
  });
  const goKeyringSingle = `go-keyring-base64:${Buffer.from(JSON.stringify({
    id_token_email: 'Mac@Example.com',
    token: { refresh_token: 'rt-mac-001' }
  }), 'utf8').toString('base64')}`;
  const goKeyringDouble = `go-keyring-base64:${Buffer.from(goKeyringSingle, 'utf8').toString('base64')}`;
  const goKeyringTriple = `go-keyring-base64:${Buffer.from(goKeyringDouble, 'utf8').toString('base64')}`;
  const escapedDecoyPayload = JSON.stringify({
    note: '"id_token_email":"fake@example.com","refresh_token":"rt-fake"',
    id_token_email: 'Escaped@Example.com',
    token: { refresh_token: 'rt-escaped-1' }
  });
  const expectedRfA = createHash('sha256').update('rt-a').digest('hex').slice(0, 12);
  const expectedRfBeta = createHash('sha256').update('rt-beta-123').digest('hex').slice(0, 12);
  const expectedRfMac = createHash('sha256').update('rt-mac-001').digest('hex').slice(0, 12);
  const expectedRfEscaped = createHash('sha256').update('rt-escaped-1').digest('hex').slice(0, 12);
  const verifyScript = [
    addTypeBlock,
    '$cases = 1..13 | ForEach-Object { [Environment]::GetEnvironmentVariable("AGY_TEST_C$_") }',
    '$out = foreach ($c in $cases) {',
    '  $b = [System.Text.Encoding]::UTF8.GetBytes($c)',
    '  $unverified = $false',
    '  $conflict = $false',
    '  $email = [AgyWinCred]::ExtractEmail($b, [ref]$unverified, [ref]$conflict)',
    '  $email + ":" + ([AgyWinCred]::ExtractRefreshHash($b)) + $(if ($conflict) { ":conflict" } elseif ($unverified) { ":unverified" })',
    '}',
    'Write-Output ($out -join "|")'
  ].join('\n');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', verifyScript],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      env: {
        ...process.env,
        AGY_TEST_C1: directPayload,
        AGY_TEST_C2: decoyPayload,
        AGY_TEST_C3: wslEnvelope,
        AGY_TEST_C4: 'opaque-non-json-token',
        AGY_TEST_C5: goKeyringSingle,
        AGY_TEST_C6: goKeyringDouble,
        AGY_TEST_C7: goKeyringTriple,
        AGY_TEST_C8: 'go-keyring-base64:!!!not-base64!!!',
        AGY_TEST_C9: escapedDecoyPayload,
        AGY_TEST_C10: JSON.stringify({ id_token_email: ' ', token: { id_token: jwtFor('JWT@Example.com') } }),
        AGY_TEST_C11: JSON.stringify({ id_token_email: 'Saved@Example.com', id_token: jwtFor('Other@Example.com'), refresh_token: 'rt-a' }),
        AGY_TEST_C12: JSON.stringify({ id_token_email: 'Saved@Example.com', token: { id_token: jwtFor('SAVED@example.com') } }),
        AGY_TEST_C13: JSON.stringify({ id_token_email: 'Saved@Example.com', token: Buffer.from(JSON.stringify({ id_token: jwtFor('Other@Example.com') })).toString('base64') })
      }
    }
  );
  assert.equal(res.status, 0, res.stderr || res.error?.message || 'powershell failed');
  const line = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
  assert.equal(
    line,
    `alpha@example.com:${expectedRfA}|real@example.com:|beta@example.com:${expectedRfBeta}|:|mac@example.com:${expectedRfMac}|mac@example.com:${expectedRfMac}|:|:|escaped@example.com:${expectedRfEscaped}|jwt@example.com::unverified|:${expectedRfA}:conflict|saved@example.com:|::conflict`
  );
});

test('PR #102: credential vault fails closed on unextractable email, invalid expectedEmail, and expectedHash mismatch across backends', () => {
  const raw = JSON.stringify({ id_token_email: 'Test@example.invalid', token: { refresh_token: 'rt-1' } });
  const wrap = text => 'go-keyring-base64:' + Buffer.from(text).toString('base64');
  let macSecret = wrap(raw);
  const macWrites = [];
  const macVault = createCredentialVault({
    platform: 'darwin',
    runSpawn(cmd, args, opts) {
      if (cmd === '/usr/bin/osascript') return { status: 1 };
      if (args.includes('-w')) return { status: 0, stdout: Buffer.from(macSecret + '\n') };
      macWrites.push(opts.input);
      return { status: 0 };
    }
  });
  const okHash = macVault.inspectActive().hash;
  assert.equal(macVault.saveActiveTo('acct-test', { expectedEmail: 'test@example.invalid', expectedHash: okHash }).ok, true);
  assert.equal(macWrites.length, 1);
  // expectedHash mismatch blocks write
  const staleHashRes = macVault.saveActiveTo('acct-test', { expectedEmail: 'test@example.invalid', expectedHash: '000000000000' });
  assert.equal(staleHashRes.ok, false);
  assert.match(staleHashRes.error, /changed/);
  // Invalid expectedEmail fails closed before reading
  assert.equal(macVault.saveActiveTo('acct-test', { expectedEmail: 'not-an-email' }).ok, false);
  // Opaque / malformed / missing-email / over-nested secrets MUST fail closed with mismatch: true
  for (const bad of [wrap(raw) + '!', wrap('opaque'), wrap(JSON.stringify({})), wrap(wrap(wrap(raw)))]) {
    macSecret = bad;
    assert.equal(macVault.inspectActive().email, undefined);
    const res = macVault.restoreToActive('acct-test', { expectedEmail: 'test@example.invalid' });
    assert.equal(res.ok, false);
    assert.equal(res.mismatch, true);
    assert.equal(res.actualEmail, '');
  }
  assert.equal(macWrites.length, 1);

  // Linux: opaque token fails closed when expectedEmail is specified
  const linuxOps = [];
  const linuxVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    runSpawn(_cmd, args) {
      linuxOps.push(args[0]);
      if (args[0] === 'lookup') return { status: 0, stdout: Buffer.from('opaque-token') };
      return { status: 0, stdout: '' };
    }
  });
  const linuxBlocked = linuxVault.saveActiveTo('acct-test', { expectedEmail: 'test@example.invalid' });
  assert.equal(linuxBlocked.ok, false);
  assert.equal(linuxBlocked.mismatch, true);
  assert.equal(linuxBlocked.actualEmail, '');
  assert.equal(linuxOps.includes('store'), false);

  // Windows: forwards AGY_CRED_EXPECTED_HASH and fails closed on empty actualEmail mismatch JSON
  const winEnvs = [];
  const winVault = createCredentialVault({
    platform: 'win32',
    runSpawn(_cmd, _args, opts) {
      winEnvs.push(opts.env);
      if (opts.env.AGY_CRED_OP === 'read') return { status: 0, stdout: '{"ok":true,"exists":false}' };
      if (opts.env.AGY_CRED_OP === 'inspect') {
        return { status: 0, stdout: '{"ok":true,"exists":true,"hash":"AABBCCDDEEFF","unified":false}\n', stderr: '' };
      }
      return {
        status: 1,
        stdout: '{"ok":false,"mismatch":true,"actualEmail":"","expectedEmail":"test@example.invalid","error":"credential email mismatch"}\n',
        stderr: ''
      };
    }
  });
  const winBlocked = winVault.restoreToActive('acct-test', { expectedEmail: 'test@example.invalid', expectedHash: 'AABBCCDDEEFF' });
  assert.equal(winBlocked.ok, false);
  assert.equal(winBlocked.mismatch, true);
  assert.equal(winBlocked.actualEmail, '');
  assert.equal(winEnvs.find(item => item.AGY_CRED_OP === 'copy').AGY_CRED_EXPECTED_HASH, 'AABBCCDDEEFF');
});

test('extractCredentialMeta unwraps go-keyring-base64: with depth <= 2, computes refreshHash, and blocks mismatched macOS writes (Issues #95 & #97)', () => {
  const rawJson = JSON.stringify({
    id_token_email: 'MacUser@Example.com',
    token: { access_token: 'at-1', refresh_token: '  rt-mac-secret-1  ' }
  });
  const topLevelRtJson = JSON.stringify({
    id_token_email: 'Top@Example.com',
    refresh_token: 'rt-top-secret'
  });
  const expectedRfMac = createHash('sha256').update('rt-mac-secret-1').digest('hex').slice(0, 12);
  const expectedRfTop = createHash('sha256').update('rt-top-secret').digest('hex').slice(0, 12);

  const wrapped1 = `go-keyring-base64:${Buffer.from(rawJson, 'utf8').toString('base64')}`;
  const wrapped2 = `go-keyring-base64:${Buffer.from(wrapped1, 'utf8').toString('base64')}`;
  const wrapped3 = `go-keyring-base64:${Buffer.from(wrapped2, 'utf8').toString('base64')}`;

  assert.equal(extractCredentialEmail(wrapped1), 'macuser@example.com');
  assert.equal(extractCredentialRefreshHash(wrapped1), expectedRfMac);
  assert.deepEqual(extractCredentialMeta(wrapped1), { email: 'macuser@example.com', refreshHash: expectedRfMac });
  assert.deepEqual(extractCredentialMeta(Buffer.from(wrapped2, 'utf8')), { email: 'macuser@example.com', refreshHash: expectedRfMac });
  assert.deepEqual(extractCredentialMeta(topLevelRtJson), { email: 'top@example.com', refreshHash: expectedRfTop });
  // Depth > 2 and malformed payloads fail closed cleanly
  assert.deepEqual(extractCredentialMeta(wrapped3), { email: '', refreshHash: '' });
  assert.deepEqual(extractCredentialMeta('go-keyring-base64:'), { email: '', refreshHash: '' });
  assert.deepEqual(extractCredentialMeta('go-keyring-base64:!!!invalid!!!'), { email: '', refreshHash: '' });
  assert.deepEqual(extractCredentialMeta(`go-keyring-base64:${Buffer.from('not-json', 'utf8').toString('base64')}`), { email: '', refreshHash: '' });

  // macOS vault inspectActive, inspectSaved, saveActiveTo, and restoreToActive unwrap go-keyring-base64:
  const ops = [];
  const macVault = createCredentialVault({
    platform: 'darwin',
    runSpawn(_cmd, args) {
      ops.push(args[0]);
      if (args.includes('-w')) return { status: 0, stdout: Buffer.from(wrapped1 + '\n', 'utf8') };
      return { status: 0, stdout: '' };
    }
  });
  const act = macVault.inspectActive();
  assert.equal(act.exists, true);
  assert.equal(act.email, 'macuser@example.com');
  assert.equal(act.refreshHash, expectedRfMac);
  const saved = macVault.inspectSaved('acct-mac');
  assert.equal(saved.email, 'macuser@example.com');
  assert.equal(saved.refreshHash, expectedRfMac);

  const blockedSave = macVault.saveActiveTo('acct-other', { expectedEmail: 'other@example.com' });
  assert.equal(blockedSave.ok, false);
  assert.equal(blockedSave.mismatch, true);
  assert.equal(blockedSave.actualEmail, 'macuser@example.com');
  assert.equal(ops.includes('-i'), false);

  const blockedRestore = macVault.restoreToActive('acct-other', { expectedEmail: 'other@example.com' });
  assert.equal(blockedRestore.ok, false);
  assert.equal(blockedRestore.mismatch, true);
  assert.equal(ops.includes('-i'), false);

  const okSave = macVault.saveActiveTo('acct-mac', { expectedEmail: 'macuser@example.com' });
  assert.equal(okSave.ok, true);
  assert.equal(okSave.email, 'macuser@example.com');
  assert.equal(okSave.refreshHash, expectedRfMac);
  assert.equal(ops.includes('-i'), true);
});

test('macOS credential vault keeps secrets out of argv across small, medium (2.6KB), and >4KB OAuth payloads and round-trips cleanly (Issue #75)', () => {
  const smallSecret = JSON.stringify({
    id_token_email: 'small@example.com',
    token: { access_token: 'S'.repeat(64) }
  });
  const mediumSecret = JSON.stringify({
    id_token_email: 'mid@example.com',
    token: { access_token: 'M'.repeat(1400), refresh_token: 'N'.repeat(1100) }
  });
  const bigSecret = JSON.stringify({
    id_token_email: 'big@example.com',
    token: { access_token: 'A'.repeat(2400), refresh_token: 'R'.repeat(2200) }
  });
  assert.ok(Buffer.byteLength(mediumSecret, 'utf8') > 2200 && Buffer.byteLength(mediumSecret, 'utf8') < 3600);
  assert.ok(Buffer.byteLength(bigSecret, 'utf8') > 4096, 'test payload must exceed 4 KB raw');

  const store = new Map();
  const calls = [];
  const vault = createCredentialVault({
    platform: 'darwin',
    runSpawn(cmd, args, opts) {
      calls.push({ cmd, args, input: opts?.input, env: opts?.env });
      if (cmd === '/usr/bin/security' && args[0] === 'find-generic-password') {
        const svc = args[args.indexOf('-s') + 1];
        const acct = args[args.indexOf('-a') + 1];
        const val = store.get(`${svc}\0${acct}`);
        if (val == null) return { status: 44, stdout: '', stderr: 'not found' };
        return { status: 0, stdout: Buffer.from(val + '\n', 'utf8') };
      }
      if (cmd === '/usr/bin/security' && args[0] === 'delete-generic-password') return { status: 44, stdout: '', stderr: 'not found' };
      if (cmd === '/usr/bin/security' && args[0] === '-i') {
        const line = String(opts?.input || '');
        const hexM = line.match(/^add-generic-password -U -s ("[^"]+") -a ("[^"]+") -X ([0-9a-f]+)\n$/i);
        if (hexM) {
          store.set(`${JSON.parse(hexM[1])}\0${JSON.parse(hexM[2])}`, Buffer.from(hexM[3], 'hex').toString('utf8'));
          return { status: 0, stdout: '' };
        }
        const rawM = line.match(/^add-generic-password -U -s ("[^"]+") -a ("[^"]+") -w '([^']*)'\n$/);
        assert.ok(rawM, 'security -i input must be well-formed -X or -w command');
        store.set(`${JSON.parse(rawM[1])}\0${JSON.parse(rawM[2])}`, rawM[3]);
        return { status: 0, stdout: '' };
      }
      if (cmd === '/usr/bin/osascript' && args[0] === '-l' && args[1] === 'JavaScript') {
        const script = String(opts?.input || '');
        const svcM = script.match(/const service = \$\(([^\n]+)\);/);
        const acctM = script.match(/const account = \$\(([^\n]+)\);/);
        assert.ok(svcM && acctM, 'osascript stdin must carry service and account');
        const key = `${JSON.parse(svcM[1])}\0${JSON.parse(acctM[1])}`;
        if (script.includes('SecItemCopyMatching')) {
          const val = store.get(key);
          if (val == null) return { status: 1, stdout: '', stderr: 'copy-matching OSStatus -25300' };
          return { status: 0, stdout: Buffer.from(Buffer.from(val, 'utf8').toString('base64') + '\n', 'utf8') };
        }
        const b64M = script.match(/initWithBase64EncodedStringOptions\(\$\(([^\n]+)\), 0\)/);
        assert.ok(b64M, 'osascript write stdin must carry base64 payload');
        store.set(key, Buffer.from(JSON.parse(b64M[1]), 'base64').toString('utf8'));
        return { status: 0, stdout: '' };
      }
      return { status: 1, stdout: '', stderr: `unexpected command: ${cmd}` };
    }
  });

  // 1. Small payload uses `/usr/bin/security -i` (-X hex) via stdin, never passing secret in argv
  store.set('gemini\0antigravity', smallSecret);
  assert.equal(vault.saveActiveTo('acct-small', { expectedEmail: 'small@example.com' }).ok, true);
  const smallWrite = calls.at(-1);
  assert.equal(smallWrite.cmd, '/usr/bin/security');
  assert.deepEqual(smallWrite.args, ['-i']);
  assert.ok(String(smallWrite.input).includes(' -X '));

  // 2. Medium (~2.6 KB) printable OAuth JSON uses `/usr/bin/security -i` (-w raw) via stdin (keeps native security ACL, zero argv leak)
  store.set('gemini\0antigravity', mediumSecret);
  assert.equal(vault.saveActiveTo('acct-mid', { expectedEmail: 'mid@example.com' }).ok, true);
  const midWrite = calls.at(-1);
  assert.equal(midWrite.cmd, '/usr/bin/security');
  assert.deepEqual(midWrite.args, ['-i']);
  assert.ok(String(midWrite.input).includes(" -w '"));
  assert.equal(store.get('agy-powertools-account\0acct-mid'), mediumSecret);

  // 3. Oversized (> 4 KB) payload uses `/usr/bin/osascript -l JavaScript` via stdin, never leaking secret/hex/base64 into argv
  store.set('gemini\0antigravity', bigSecret);
  const saved = vault.saveActiveTo('acct-big', { expectedEmail: 'big@example.com' });
  assert.equal(saved.ok, true);
  assert.equal(saved.bytes, Buffer.byteLength(bigSecret, 'utf8'));
  const bigWrite = calls.at(-1);
  assert.equal(bigWrite.cmd, '/usr/bin/osascript');
  assert.deepEqual(bigWrite.args, ['-l', 'JavaScript']);
  const joinedArgs = bigWrite.args.join(' ');
  assert.equal(joinedArgs.includes('big@example.com'), false);
  assert.equal(joinedArgs.includes('AAAA'), false);
  assert.equal(joinedArgs.includes(Buffer.from(bigSecret, 'utf8').toString('hex')), false);
  assert.equal(joinedArgs.includes(Buffer.from(bigSecret, 'utf8').toString('base64')), false);

  // 4. Round-trip restore back to active slot recovers the exact > 4 KB OAuth payload via non-interactive JXA read
  store.set('gemini\0antigravity', smallSecret);
  const restored = vault.restoreToActive('acct-big', { expectedEmail: 'big@example.com' });
  assert.equal(restored.ok, true);
  assert.equal(store.get('gemini\0antigravity'), bigSecret);
});

test('large Keychain writes fail closed when the reader, ACL, partition or protected add fails', () => {
  const script = buildMacKeychainWriteScript({ service: 'test', account: 'test', dataBase64: 'YQ==' });
  const makeRef = value => ({ [Symbol.toStringTag]: 'Ref', value });
  for (const failure of ['reader', 'acl', 'partition', 'add']) {
    const writes = [];
    const bound = [];
    const dictionary = {
      setObjectForKey(v, k) {
        assert.notEqual(Object.prototype.toString.call(v), '[object Ref]', 'dict value must be cast from Ref to ObjC object');
        assert.notEqual(Object.prototype.toString.call(k), '[object Ref]', 'dict key must be cast from Ref to ObjC object');
      },
      get mutableCopy() { return this; }
    };
    const bridge = Object.assign(value => value, {
      kSecClass: makeRef('class'),
      kSecClassGenericPassword: makeRef('genp'),
      kSecAttrService: makeRef('svce'),
      kSecAttrAccount: makeRef('acct'),
      kSecValueData: makeRef('v_Data'),
      kSecAttrAccess: makeRef('accs'),
      kSecACLAuthorizationPartitionID: makeRef('ACLAuthorizationPartitionID'),
      NSData: { alloc: { initWithBase64EncodedStringOptions: () => ({ isNil: () => false }) } },
      NSMutableDictionary: { alloc: { init: dictionary } },
      NSMutableArray: {
        alloc: {
          init: {
            addObject(obj) {
              assert.notEqual(Object.prototype.toString.call(obj), '[object Ref]', 'array element must be cast from Ref to ObjC object');
            }
          }
        }
      },
      SecItemUpdate: (q, a) => {
        assert.equal(q, dictionary);
        assert.equal(a, dictionary);
        return -25300;
      },
      SecTrustedApplicationCreateFromPath(path, ref) {
        assert.equal(typeof path, 'string');
        ref[0] = makeRef(path);
        return path === '/usr/bin/security' && failure === 'reader' ? -1 : 0;
      },
      SecAccessCreate(service, list, ref) {
        assert.equal(service, 'test');
        assert.ok(list);
        ref[0] = makeRef('access');
        return failure === 'acl' ? -1 : 0;
      },
      SecAccessCopyMatchingACLList() { return null; },
      SecACLCreateWithSimpleContents(access, apps, xml, prompt, ref) {
        assert.equal(access, 'access');
        assert.equal(apps, null);
        assert.match(String(xml), /apple-tool:/);
        assert.equal(prompt, 0);
        ref[0] = makeRef('acl');
        return failure === 'partition' ? -1 : 0;
      },
      SecACLUpdateAuthorizations(acl) {
        assert.equal(acl, 'acl');
        return 0;
      },
      SecItemAdd(q) {
        assert.equal(q, dictionary);
        writes.push('add');
        return -1;
      },
      exit(code) { throw Error(`exit ${code}`); }
    });
    const ObjC = {
      import() {},
      bindFunction: (name, sig) => bound.push([name, sig]),
      castRefToObject: r => r.value,
      unwrap: o => String(o)
    };
    assert.throws(() => runInNewContext(script, { $: bridge, Ref: () => [], ObjC, console: { log() {} } }), /exit 1/);
    assert.deepEqual(writes, failure === 'add' ? ['add'] : []);
    assert.ok(bound.some(([name]) => name === 'SecItemAdd'));
    assert.ok(bound.some(([name]) => name === 'SecAccessCreate'));
    assert.ok(bound.some(([name]) => name === 'SecACLCreateWithSimpleContents'));
  }
});

if (process.platform === 'darwin') {
  test('live macOS Keychain round-trip verifies 2.6KB security -i -w and >4KB JXA Security.framework create/read/update/read', async t => {
    const service = `agy-powertools-ci-test-${process.pid}-${Date.now()}`;
    const midAccount = 'medium-payload';
    const largeAccount = 'large-payload';
    const midPayload = JSON.stringify({
      id_token_email: 'ci-mid@example.com',
      token: { access_token: 'M'.repeat(1400), refresh_token: 'N'.repeat(1100) }
    });
    const largePayload = JSON.stringify({
      id_token_email: 'ci-large@example.com',
      token: { access_token: 'A'.repeat(2400), refresh_token: 'R'.repeat(2200) }
    });
    assert.ok(Buffer.byteLength(midPayload, 'utf8') > 2200 && Buffer.byteLength(midPayload, 'utf8') < 3600);
    assert.ok(Buffer.byteLength(largePayload, 'utf8') > 4096);
    try {
      // 1. Medium (~2.6 KB) printable OAuth JSON via `/usr/bin/security -i -w '...'` -> read via `/usr/bin/security -w`
      const midCmd = `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(midAccount)} -w '${midPayload}'\n`;
      const midWrite = spawnSync('/usr/bin/security', ['-i'], {
        input: midCmd,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 10000
      });
      if (midWrite.status !== 0 && /-25308|-25293|interaction not allowed/i.test(String(midWrite.stderr || ''))) {
        t.skip('macOS runner login keychain is locked in headless environment');
        return;
      }
      assert.equal(midWrite.status, 0, String(midWrite.stderr || 'security -i -w failed'));
      const midRead = spawnSync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', midAccount, '-w'], {
        encoding: 'utf8',
        timeout: 10000
      });
      assert.equal(midRead.status, 0, String(midRead.stderr || 'security medium read failed'));
      assert.equal(String(midRead.stdout || '').replace(/[\r\n]+$/, ''), midPayload);

      // 2. Oversized (> 4 KB) payload via JXA Security.framework create -> read -> update -> read (non-interactive)
      for (const currentPayload of [largePayload, largePayload.replace('ci-large@example.com', 'updated@example.com')]) {
        const writeScript = buildMacKeychainWriteScript({
          service,
          account: largeAccount,
          dataBase64: Buffer.from(currentPayload, 'utf8').toString('base64')
        });
        const writeRes = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript'], {
          input: writeScript,
          stdio: ['pipe', 'ignore', 'pipe'],
          timeout: 10000
        });
        if (writeRes.status !== 0 && /-25308|-25293/.test(String(writeRes.stderr || ''))) {
          t.skip('macOS runner login keychain is locked in headless environment');
          return;
        }
        assert.equal(writeRes.status, 0, String(writeRes.stderr || 'osascript write failed'));
        const readScript = buildMacKeychainReadScript({ service, account: largeAccount });
        const readRes = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript'], {
          input: readScript,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 10000
        });
        assert.equal(readRes.status, 0, String(readRes.stderr || 'osascript read failed'));
        const decoded = Buffer.from(Buffer.from(readRes.stdout || '').toString('utf8').trim(), 'base64').toString('utf8');
        assert.equal(decoded, currentPayload);
      }
    } finally {
      spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', midAccount], { stdio: 'ignore', timeout: 5000 });
      spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', largeAccount], { stdio: 'ignore', timeout: 5000 });
    }
  });
}

test('secretTargetFor generates deterministic SHA-256 keys under SECRET_SERVICE isolated from account OAuth slots', () => {
  assert.equal(SECRET_SERVICE, 'agy-powertools-secret');
  const expectedOpenAi = `agy-powertools-secret:${createHash('sha256').update('ai:openai', 'utf8').digest('hex').slice(0, 32)}`;
  assert.equal(secretTargetFor('ai:openai'), expectedOpenAi);
  assert.equal(secretTargetFor('  ai:openai  '), expectedOpenAi);
  assert.notEqual(secretTargetFor('ai:openai'), secretTargetFor('ai:anthropic'));
  assert.equal(
    secretTargetFor('ai:openai', { wslDistro: 'Ubuntu-24.04' }),
    `agy-powertools-secret:wsl:Ubuntu-24.04:${createHash('sha256').update('ai:openai', 'utf8').digest('hex').slice(0, 32)}`
  );

  // Even hostile scope keys matching account targets stay strictly isolated under SECRET_SERVICE
  const hostileActive = secretTargetFor(ACTIVE_TARGET);
  const hostileAcct = secretTargetFor(vaultTargetFor('acct-1'));
  assert.ok(hostileActive.startsWith(`${SECRET_SERVICE}:`));
  assert.notEqual(hostileActive, ACTIVE_TARGET);
  assert.ok(hostileAcct.startsWith(`${SECRET_SERVICE}:`));
  assert.notEqual(hostileAcct, vaultTargetFor('acct-1'));

  for (const bad of ['', '   ', null, undefined, 123, 'bad\nkey', 'bad\0key', 'x'.repeat(257)]) {
    assert.throws(() => secretTargetFor(bad), /凭据标识/);
  }
});

test('writeSecret, readSecret, and deleteSecret round-trip across Windows, WSL2, macOS, and Linux without leaking secrets in argv or touching account OAuth slots', () => {
  // 1. Windows Credential Manager + isolation from account OAuth slots
  const winStore = new Map([[ACTIVE_TARGET, Buffer.from('{"id_token_email":"oauth@example.com"}').toString('base64')]]);
  const winCalls = [];
  const winOpts = {
    platform: 'win32',
    runSpawn(cmd, args, opts) {
      winCalls.push({ cmd, args, env: opts.env, input: opts.input });
      const op = opts.env.AGY_CRED_OP;
      if (op === 'write') {
        winStore.set(opts.env.AGY_CRED_DST, opts.input);
        return { status: 0, stdout: '{"ok":true,"bytes":16,"hash":"112233445566"}\n', stderr: '' };
      }
      if (op === 'read') {
        const val = winStore.get(opts.env.AGY_CRED_SRC);
        return {
          status: 0,
          stdout: JSON.stringify(val ? { ok: true, exists: true, bytes: 16, hash: '112233445566', data: val } : { ok: true, exists: false, hash: '', data: '' }) + '\n',
          stderr: ''
        };
      }
      if (op === 'remove') {
        winStore.delete(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      }
      if (op === 'has' || op === 'inspect') {
        const val = winStore.get(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: JSON.stringify({ ok: true, exists: Boolean(val), hash: val ? 'AABBCCDDEEFF' : '' }) + '\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    }
  };
  assert.deepEqual(readSecret('ai:openai', winOpts), { ok: true, exists: false, value: '', available: true, reason: '' });
  assert.deepEqual(writeSecret('ai:openai', 'sk-win-secret-999', winOpts), { ok: true, available: true, reason: '' });
  assert.equal(winCalls.at(-1).args.join(' ').includes('sk-win-secret-999'), false);
  assert.equal(winCalls.at(-1).env.AGY_CRED_DST, secretTargetFor('ai:openai'));
  assert.deepEqual(readSecret('ai:openai', winOpts), { ok: true, exists: true, value: 'sk-win-secret-999', available: true, reason: '' });
  assert.deepEqual(deleteSecret('ai:openai', winOpts), { ok: true, available: true, reason: '' });
  assert.deepEqual(readSecret('ai:openai', winOpts), { ok: true, exists: false, value: '', available: true, reason: '' });
  // Account OAuth slot remained completely untouched
  assert.equal(winStore.has(ACTIVE_TARGET), true);
  assert.equal(createCredentialVault(winOpts).has(ACTIVE_TARGET), true);

  // 2. WSL2 hybrid Win32 CredMan
  const wslStore = new Map();
  const wslOpts = {
    platform: 'linux',
    wsl: true,
    env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    runSpawn(_cmd, _args, opts) {
      const op = opts.env.AGY_CRED_OP;
      assert.ok(opts.env.WSLENV.includes('AGY_CRED_OP'));
      if (op === 'write') {
        wslStore.set(opts.env.AGY_CRED_DST, opts.input);
        return { status: 0, stdout: '{"ok":true,"bytes":12,"hash":"AABBCCDDEEFF"}\n', stderr: '' };
      }
      if (op === 'read') {
        const val = wslStore.get(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: JSON.stringify({ ok: true, exists: Boolean(val), data: val || '' }) + '\n', stderr: '' };
      }
      if (op === 'remove') {
        wslStore.delete(opts.env.AGY_CRED_SRC);
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    }
  };
  assert.equal(writeSecret('translate:azure', 'az-wsl-key', wslOpts).ok, true);
  assert.equal(wslStore.has(secretTargetFor('translate:azure', { wslDistro: 'Ubuntu-24.04' })), true);
  assert.equal(readSecret('translate:azure', wslOpts).value, 'az-wsl-key');
  assert.equal(deleteSecret('translate:azure', wslOpts).ok, true);
  assert.equal(readSecret('translate:azure', wslOpts).value, '');

  // 3. macOS Keychain (distinct service = SECRET_SERVICE, never touches VAULT_SERVICE)
  const macStore = new Map([[`${VAULT_SERVICE}\0acct-1`, 'oauth-account-token']]);
  const macCalls = [];
  const macOpts = {
    platform: 'darwin',
    runSpawn(cmd, args, opts) {
      macCalls.push({ cmd, args, input: opts?.input });
      if (cmd === '/usr/bin/security' && args[0] === 'find-generic-password') {
        const svc = args[args.indexOf('-s') + 1];
        const acct = args[args.indexOf('-a') + 1];
        const val = macStore.get(`${svc}\0${acct}`);
        if (val == null) return { status: 44, stdout: '', stderr: 'not found' };
        return { status: 0, stdout: Buffer.from(val + '\n', 'utf8') };
      }
      if (cmd === '/usr/bin/security' && args[0] === '-i') {
        const line = String(opts?.input || '');
        const hexM = line.match(/^add-generic-password -U -s ("[^"]+") -a ("[^"]+") -X ([0-9a-f]+)\n$/i);
        assert.ok(hexM, 'expected -X hex write for short secret');
        macStore.set(`${JSON.parse(hexM[1])}\0${JSON.parse(hexM[2])}`, Buffer.from(hexM[3], 'hex').toString('utf8'));
        return { status: 0, stdout: '' };
      }
      if (cmd === '/usr/bin/security' && args[0] === 'delete-generic-password') {
        const svc = args[args.indexOf('-s') + 1];
        const acct = args[args.indexOf('-a') + 1];
        macStore.delete(`${svc}\0${acct}`);
        return { status: 0, stdout: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    }
  };
  assert.equal(writeSecret('ai:gemini', 'AIza-mac-key', macOpts).ok, true);
  assert.equal(macCalls.at(-1).args.join(' ').includes('AIza-mac-key'), false);
  const macKeyHash = secretTargetFor('ai:gemini').slice(`${SECRET_SERVICE}:`.length);
  assert.equal(macStore.get(`${SECRET_SERVICE}\0${macKeyHash}`), 'AIza-mac-key');
  assert.equal(readSecret('ai:gemini', macOpts).value, 'AIza-mac-key');
  assert.equal(deleteSecret('ai:gemini', macOpts).ok, true);
  assert.equal(readSecret('ai:gemini', macOpts).value, '');
  assert.equal(macStore.get(`${VAULT_SERVICE}\0acct-1`), 'oauth-account-token');

  // 4. Linux secret-tool (requires desktop keyring env, passes secret via stdin, uses SECRET_SERVICE)
  const linuxStore = new Map([[`${VAULT_SERVICE}\0acct-1`, 'linux-oauth-token']]);
  const linuxCalls = [];
  const linuxOpts = {
    platform: 'linux',
    wsl: false,
    env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
    runSpawn(cmd, args, opts) {
      linuxCalls.push({ cmd, args, input: opts?.input ? Buffer.from(opts.input).toString('utf8') : '' });
      const svc = args[args.indexOf('service') + 1];
      const acct = args[args.indexOf('username') + 1];
      if (args[0] === 'store') {
        linuxStore.set(`${svc}\0${acct}`, Buffer.from(opts.input).toString('utf8'));
        return { status: 0, stdout: '' };
      }
      if (args[0] === 'lookup') {
        const val = linuxStore.get(`${svc}\0${acct}`);
        if (val == null) return { status: 1, stdout: '', stderr: '' };
        return { status: 0, stdout: Buffer.from(val, 'utf8') };
      }
      if (args[0] === 'clear') {
        linuxStore.delete(`${svc}\0${acct}`);
        return { status: 0, stdout: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    }
  };
  assert.equal(writeSecret('ai:anthropic', 'sk-ant-linux-1', linuxOpts).ok, true);
  assert.equal(linuxCalls.at(-1).args.includes('sk-ant-linux-1'), false);
  assert.equal(linuxCalls.at(-1).args[linuxCalls.at(-1).args.indexOf('service') + 1], SECRET_SERVICE);
  assert.equal(readSecret('ai:anthropic', linuxOpts).value, 'sk-ant-linux-1');
  assert.equal(deleteSecret('ai:anthropic', linuxOpts).ok, true);
  assert.equal(readSecret('ai:anthropic', linuxOpts).value, '');
  assert.equal(linuxStore.get(`${VAULT_SERVICE}\0acct-1`), 'linux-oauth-token');
});

test('generic secret vault fails closed with vault-unavailable across OS backends and never writes plaintext files to disk', () => {
  const scratchHome = mkdtempSync(join(tmpdir(), 'agy-secret-failclosed-'));
  try {
    // 1. Unsupported platform
    const unsupWrite = writeSecret('ai:openai', 'sk-never-disk', { platform: 'freebsd', home: scratchHome });
    assert.equal(unsupWrite.ok, false);
    assert.equal(unsupWrite.available, false);
    assert.equal(unsupWrite.reason, 'vault-unavailable');
    const unsupRead = readSecret('ai:openai', { platform: 'freebsd', home: scratchHome });
    assert.equal(unsupRead.ok, false);
    assert.equal(unsupRead.available, false);
    assert.equal(unsupRead.reason, 'vault-unavailable');
    assert.equal(unsupRead.value, '');

    // 2. Headless Linux without D-Bus / DISPLAY / WAYLAND_DISPLAY
    let spawnCalled = false;
    const headlessOpts = {
      platform: 'linux',
      wsl: false,
      home: scratchHome,
      env: {},
      runSpawn() { spawnCalled = true; return { status: 0 }; }
    };
    const headlessWrite = writeSecret('ai:openai', 'sk-never-disk', headlessOpts);
    assert.equal(headlessWrite.ok, false);
    assert.equal(headlessWrite.available, false);
    assert.equal(headlessWrite.reason, 'vault-unavailable');
    assert.equal(spawnCalled, false);

    // 3. Linux without secret-tool (ENOENT)
    const noToolOpts = {
      platform: 'linux',
      wsl: false,
      home: scratchHome,
      env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      runSpawn: () => ({ status: null, error: Object.assign(new Error('spawn secret-tool ENOENT'), { code: 'ENOENT' }) })
    };
    assert.equal(writeSecret('ai:openai', 'sk-never-disk', noToolOpts).reason, 'vault-unavailable');
    assert.equal(readSecret('ai:openai', noToolOpts).reason, 'vault-unavailable');
    assert.equal(deleteSecret('ai:openai', noToolOpts).reason, 'vault-unavailable');

    // 4. macOS locked keychain (-25308 / interaction not allowed)
    const lockedMacOpts = {
      platform: 'darwin',
      home: scratchHome,
      runSpawn: () => ({ status: 36, stdout: '', stderr: 'security: SecKeychainItemCopyContent: User interaction is not allowed. (-25308)' })
    };
    const macWrite = writeSecret('ai:openai', 'sk-never-disk', lockedMacOpts);
    assert.equal(macWrite.ok, false);
    assert.equal(macWrite.available, false);
    assert.equal(macWrite.reason, 'vault-unavailable');
    const macRead = readSecret('ai:openai', lockedMacOpts);
    assert.equal(macRead.ok, false);
    assert.equal(macRead.available, false);
    assert.equal(macRead.reason, 'vault-unavailable');

    // 5. Windows / WSL2 with powershell.exe unavailable (ENOENT)
    const noPsOpts = {
      platform: 'win32',
      home: scratchHome,
      runSpawn: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }) })
    };
    assert.equal(writeSecret('ai:openai', 'sk-never-disk', noPsOpts).reason, 'vault-unavailable');
    assert.equal(readSecret('ai:openai', noPsOpts).reason, 'vault-unavailable');
    assert.equal(deleteSecret('ai:openai', noPsOpts).reason, 'vault-unavailable');

    // 6. Validation errors (empty secret, invalid scope)
    const validOpts = { platform: 'win32', runSpawn: () => ({ status: 0, stdout: '{"ok":true}\n', stderr: '' }) };
    assert.equal(writeSecret('ai:openai', '', validOpts).reason, 'invalid-value');
    assert.equal(readSecret('', validOpts).reason, 'invalid-scope');
    assert.equal(deleteSecret('bad\nscope', validOpts).reason, 'invalid-scope');

    // 7. Zero plaintext files created on disk in home directory!
    assert.deepEqual(readdirSync(scratchHome), []);
  } finally {
    rmSync(scratchHome, { recursive: true, force: true });
  }
});

test('sshHostScope and sshVaultTargetFor isolate hosts without collisions and reject unsafe inputs', () => {
  const routes = ['', 'one.conf', 'two.conf'].map(configFile => ({ host: 'dev', configFile }));
  assert.equal(new Set(routes.map(route => sshVaultTargetFor(route, 'acct-1'))).size, 3);
  assert.notEqual(sshVaultTargetFor(routes[1], 'acct-1'), sshVaultTargetFor('dev', 'acct-1'));
  const s1 = sshHostScope('myserver');
  const s2 = sshHostScope('alice@host-1');
  const s3 = sshHostScope('alice_host-1');
  assert.match(s1, /^myserver-[a-f0-9]{8}$/);
  assert.notEqual(s2, s3);
  assert.equal(sshVaultTargetFor('myserver', 'acct-1'), `agy-powertools:ssh:${s1}:account:acct-1`);
  assert.equal(sshVaultTargetFor('myserver', 'acct-1', { wslDistro: 'Ubuntu' }), `agy-powertools:wsl:Ubuntu:ssh:${s1}:account:acct-1`);

  for (const badHost of ['', '  ', '-oProxyCommand=calc', 'host;id', 'host\nwhoami']) {
    assert.throws(() => sshHostScope(badHost), /SSH/);
  }
  assert.throws(() => sshVaultTargetFor('myserver', '../bad'), /账号标识/);
});

test('large SSH envelopes round-trip through Windows DPAPI, WSL and Linux with shared email/hash validation', t => {
  const tokenPayload = JSON.stringify({
    auth_method: 'oauth',
    email: 'RemoteA@Example.com',
    token: { access_token: 'ya29.ssh-secret-a'.repeat(150), refresh_token: '1//ssh-refresh-a' }
  });
  const envelope = JSON.stringify({
    v: 1,
    token: Buffer.from(tokenPayload, 'utf8').toString('base64'),
    scope: Buffer.from('scope-a', 'utf8').toString('base64')
  });

  assert.ok(Buffer.byteLength(envelope) > 2560);
  const sshEnvelopeDir = mkdtempSync(join(tmpdir(), 'agy-ssh-vault-'));
  t.after(() => rmSync(sshEnvelopeDir, { recursive: true, force: true }));
  const winSlots = new Map();
  const protectedData = new Map();
  let decryptions = 0;
  let failDelete = false;
  const powershell = (_cmd, args, opts) => {
    const op = opts.env.AGY_CRED_OP;
    const src = opts.env.AGY_CRED_SRC;
    if (op === 'protect-envelope') {
      assert.match(args.at(-1), /DataProtectionScope\]::CurrentUser/);
      assert.ok(!args.at(-1).includes('ya29.ssh-secret-a'));
      const data = Buffer.from(randomUUID(), 'utf8').toString('base64');
      protectedData.set(data, { src, plaintext: opts.input });
      return { status: 0, stdout: JSON.stringify({ ok: true, data }) };
    }
    if (op === 'unprotect-envelope') {
      decryptions++;
      const entry = protectedData.get(opts.input);
      assert.equal(entry.src, src);
      return { status: 0, stdout: JSON.stringify({ ok: true, data: entry.plaintext }) };
    }
    if (op === 'read') {
      const buf = winSlots.get(src);
      return { status: 0, stdout: JSON.stringify({ ok: true, exists: Boolean(buf), data: buf?.toString('base64') }) };
    }
    assert.equal(op, 'remove');
    if (failDelete) return { status: 1, stdout: JSON.stringify({ ok: false, error: 'locked' }) };
    winSlots.delete(src);
    return { status: 0, stdout: '{"ok":true}' };
  };
  const winVault = createCredentialVault({
    platform: 'win32',
    sshEnvelopeDir,
    runSpawn: powershell
  });
  const target = winVault.sshTargetFor('myserver', 'acct-remote-1');
  assert.ok(target.startsWith('agy-powertools:ssh:'));

  const badEmailWrite = winVault.writeTargetEnvelope(target, envelope, { expectedEmail: 'other@example.com' });
  assert.equal(badEmailWrite.ok, false);
  assert.equal(badEmailWrite.mismatch, true);
  assert.deepEqual(readdirSync(sshEnvelopeDir), []);

  const legacyToken = Buffer.from(JSON.stringify({ id_token_email: 'remotea@example.com' })).toString('base64');
  const legacyEnvelope = JSON.stringify({ v: 1, token: legacyToken, scope: null });
  winSlots.set(target, Buffer.from(legacyEnvelope));
  assert.equal(winVault.readTargetEnvelope(target).envelope, legacyEnvelope);

  const okWrite = winVault.writeTargetEnvelope(target, envelope, { expectedEmail: 'remotea@example.com' });
  assert.equal(okWrite.ok, true);
  assert.equal(okWrite.email, 'remotea@example.com');
  assert.match(okWrite.hash, /^[A-F0-9]{12}$/);
  assert.match(okWrite.refreshHash, /^[a-f0-9]{12}$/);
  assert.equal(winVault.inspect(target).hash, okWrite.hash);
  const beforeHas = decryptions;
  assert.equal(winVault.has(target), true);
  assert.equal(decryptions, beforeHas);
  const [protectedFile] = readdirSync(sshEnvelopeDir);
  const ciphertext = readFileSync(join(sshEnvelopeDir, protectedFile));
  assert.equal(protectedData.get(ciphertext.toString('base64')).src, target);
  assert.ok(!ciphertext.includes(Buffer.from(envelope)));

  const badHashRead = winVault.readTargetEnvelope(target, { expectedEmail: 'remotea@example.com', expectedHash: '000000000000' });
  assert.equal(badHashRead.ok, false);

  const okRead = winVault.readTargetEnvelope(target, { expectedEmail: 'remotea@example.com', expectedHash: okWrite.hash });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.exists, true);
  assert.equal(okRead.envelope, envelope);
  assert.equal(okRead.email, 'remotea@example.com');

  failDelete = true;
  assert.equal(winVault.remove(target).ok, false);
  assert.deepEqual(readdirSync(sshEnvelopeDir), []);
  failDelete = false;
  assert.equal(winVault.remove(target).ok, true);
  assert.equal(winVault.readTargetEnvelope(target).exists, false);
  assert.deepEqual(readdirSync(sshEnvelopeDir), []);

  const wslVault = createCredentialVault({
    platform: 'linux', wsl: true, wslDistro: 'Ubuntu', sshEnvelopeDir, runSpawn: powershell
  });
  const wslTarget = wslVault.sshTargetFor('myserver', 'acct-remote-1');
  assert.equal(wslVault.writeTargetEnvelope(wslTarget, envelope, { expectedEmail: 'remotea@example.com' }).ok, true);
  assert.equal(wslVault.readTargetEnvelope(wslTarget).envelope, envelope);
  assert.equal(winVault.readTargetEnvelope(target).exists, false);

  // 2. Linux secret-tool uses SSH_VAULT_SERVICE isolated from local VAULT_SERVICE
  const linuxStore = new Map();
  const linuxCalls = [];
  const linuxVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
    runSpawn(_cmd, args, opts) {
      linuxCalls.push({ args, hasSecretInArgv: args.some(a => String(a).includes('ya29.ssh-secret-a')) });
      const svc = args[args.indexOf('service') + 1];
      const user = args[args.indexOf('username') + 1];
      const key = `${svc}\0${user}`;
      if (args[0] === 'store') {
        linuxStore.set(key, Buffer.from(opts.input));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'lookup') {
        const val = linuxStore.get(key);
        return val ? { status: 0, stdout: val, stderr: '' } : { status: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'clear') {
        linuxStore.delete(key);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
  });
  const linuxTarget = linuxVault.sshTargetFor('myserver', 'acct-remote-1');
  const lw = linuxVault.writeTargetEnvelope(linuxTarget, envelope, { expectedEmail: 'remotea@example.com' });
  assert.equal(lw.ok, true);
  assert.ok([...linuxStore.keys()][0].startsWith(`${SSH_VAULT_SERVICE}\0`));
  assert.equal(linuxCalls.every(c => !c.hasSecretInArgv), true);
  const li = linuxVault.inspect(linuxTarget);
  assert.equal(li.exists, true);
  assert.equal(li.email, 'remotea@example.com');
  assert.equal(li.hash, lw.hash);
  assert.equal(linuxVault.readTargetEnvelope(linuxTarget, { expectedEmail: 'remotea@example.com' }).envelope, envelope);
});

test('Win32 inspection distinguishes a missing slot from a failed CredReadW without exposing credential data', () => {
  let status = 1;
  let stdout = '{"ok":false,"error":"read failed: 1312"}';
  const vault = createCredentialVault({ platform: 'win32', wsl: false, runSpawn(_command, args, opts) {
    assert.match(args.at(-1), /GetLastWin32Error/);
    assert.match(args.at(-1), /\$err -eq 1168/);
    assert.equal(opts.env.AGY_CRED_OP, 'inspect');
    return { status, stdout };
  } });
  assert.deepEqual(vault.inspectSaved('acct-b'), { exists: false, hash: '', unavailable: true, error: 'read failed: 1312' });
  status = 0;
  stdout = '{"ok":true,"exists":false,"hash":""}';
  assert.deepEqual(vault.inspectActive(), { exists: false, hash: '' });
});


const policyFailures = [
  ['structured language mode', { stdout: '{"ok":false,"reason":"constrained-language"}' }],
  ['localized Add-Type error', { stderr: 'Add-Type : blockiertes Kommando\n    + FullyQualifiedErrorId : CannotDefineNewType,Microsoft.PowerShell.Commands.AddTypeCommand' }],
  ['Add-Type PermissionDenied', { stderr: '    + CategoryInfo : PermissionDenied: (:) [Add-Type], PSNotSupportedException' }],
  ['PowerShell method restriction', { stderr: '    + FullyQualifiedErrorId : MethodInvocationNotSupportedInConstrainedLanguage' }],
  ['explicit Add-Type language mode error', { stderr: 'Add-Type : blocked in ConstrainedLanguage' }]
];

for (const [name, failure] of policyFailures) {
  test(`Windows vault classifies ${name} and logs only a safe diagnostic`, () => {
    const secret = 'synthetic-token-that-must-stay-redacted';
    const encoded = Buffer.from(secret).toString('base64');
    const calls = [];
    const messages = [];
    const vault = createCredentialVault({
      platform: 'win32',
      logError: message => messages.push(message),
      runSpawn(command, args, opts) {
        calls.push(opts.env.AGY_CRED_OP);
        assert.equal(command, 'powershell.exe');
        assert.doesNotMatch(JSON.stringify([args, opts.env]), new RegExp(`${secret}|${encoded}`));
        if (opts.env.AGY_CRED_OP === 'write') assert.equal(opts.input, encoded);
        return { status: 1, ...failure, stderr: `${failure.stderr || ''}\n${secret} ${encoded}` };
      }
    });
    const info = vault.inspectActive();
    assert.deepEqual(info, {
      exists: false, hash: '', unavailable: true, reason: 'constrained-language', error: info.error
    });
    assert.match(info.error, /ConstrainedLanguage/);
    assert.match(info.error, /管理员/);
    assert.deepEqual(vault.probe(), { supported: false, backend: 'win32-credman', reason: info.error });
    assert.equal(vault.probe().supported, false);
    assert.deepEqual(vault.saveActiveTo('test-account'), { ok: false, reason: info.reason, error: info.error });
    assert.deepEqual(vault.writeSecret('test-secret', secret), {
      ok: false, available: false, reason: info.reason, error: info.error
    });
    assert.deepEqual(calls, ['inspect', 'probe', 'copy', 'write']);
    assert.equal(messages.length, calls.length);
    assert.ok(messages.every(message => message.includes(info.reason)));
    assert.doesNotMatch(JSON.stringify(messages), new RegExp(`${secret}|${encoded}`));
  });
}

test('Windows vault redacts unrecognized errors and distinguishes unrelated permission failures', () => {
  const secret = 'synthetic-token-in-untrusted-errors';
  const messages = [];
  const vault = createCredentialVault({
    platform: 'win32',
    logError: message => messages.push(message),
    runSpawn: () => ({
      status: 1,
      stdout: JSON.stringify({ ok: false, error: secret }),
      stderr: `    + CategoryInfo : PermissionDenied: (${secret}) [Get-Item], UnauthorizedAccessException`,
      error: new Error(secret)
    })
  });
  const result = vault.readSecret('test-secret');
  assert.equal(result.reason, 'vault-unavailable');
  assert.equal(result.available, false);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(JSON.stringify({ result, messages }), new RegExp(secret));
});

const sshPolicyEnvelope = JSON.stringify({
  v: 1, token: Buffer.from('{"id_token_email":"fixture@example.com"}').toString('base64'), scope: null
});

test('Windows DPAPI policy failures preserve metadata on backup and restore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-dpapi-policy-'));
  try {
    const calls = [];
    const messages = [];
    const vault = createCredentialVault({
      platform: 'win32', sshEnvelopeDir: dir,
      logError: message => messages.push(message),
      runSpawn(command, args, { env, input }) {
        assert.equal(command, 'powershell.exe');
        assert.match(args.at(-1), /\$ExecutionContext\.SessionState\.LanguageMode/);
        assert.match(args.at(-1), /\$_\.FullyQualifiedErrorId/);
        assert.ok(input);
        calls.push(env.AGY_CRED_OP);
        return { status: 1, stdout: '{"ok":false,"reason":"constrained-language"}' };
      }
    });
    const target = vault.sshTargetFor('testserver', 'test-account');
    const write = vault.writeTargetEnvelope(target, sshPolicyEnvelope);
    assert.deepEqual(write, { ok: false, reason: 'constrained-language', error: write.error });
    assert.match(write.error, /ConstrainedLanguage/);
    assert.deepEqual(readdirSync(dir), []);
    const filename = `${createHash('sha256').update(target).digest('hex')}.dpapi`;
    writeFileSync(join(dir, filename), 'synthetic-ciphertext');
    assert.deepEqual(vault.readTargetEnvelope(target), { ...write, exists: false });
    assert.deepEqual(vault.inspect(target), {
      exists: false, hash: '', unavailable: true, reason: write.reason, error: write.error
    });
    assert.deepEqual(calls, ['protect-envelope', 'unprotect-envelope', 'unprotect-envelope']);
    assert.equal(messages.length, 3);
    assert.doesNotMatch(JSON.stringify(messages), /testserver|test-account|synthetic/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const constrainPowerShell = `
if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {
  $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
}
`;

test('Windows PowerShell enforces ConstrainedLanguage on CredMan and DPAPI entry points', { skip: process.platform !== 'win32' }, () => {
  const vault = createCredentialVault({
    logError() {},
    runSpawn(command, args, opts) {
      const result = spawnSync(command, [...args.slice(0, -1), constrainPowerShell + args.at(-1)], opts);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout.trim(), '{"ok":false,"reason":"constrained-language"}');
      return result;
    }
  });
  assert.equal(vault.inspectActive().reason, 'constrained-language');
  const target = vault.sshTargetFor('testserver', 'test-account');
  assert.equal(vault.writeTargetEnvelope(target, sshPolicyEnvelope).reason, 'constrained-language');
});

test('Native Windows account status exposes the PowerShell policy failure and writes to stderr', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-accounts-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logger = t.mock.method(console, 'error', () => {});
  const vault = createCredentialVault({
    platform: 'win32',
    runSpawn(command, _args, { env }) {
      assert.equal(command, 'powershell.exe');
      assert.equal(env.AGY_CRED_OP, 'probe');
      return { status: 1, stdout: '{"ok":false,"reason":"constrained-language"}' };
    }
  });
  const accounts = createAccountsStore(dir, { vault, home: dir, userDataDir: dir });
  const state = accounts.list();
  assert.equal(state.vaultSupported, false);
  assert.match(state.vaultReason, /ConstrainedLanguage/);
  assert.throws(() => accounts.prepareAdd(), /ConstrainedLanguage/);
  assert.equal(logger.mock.callCount(), 1);
  assert.match(logger.mock.calls[0].arguments[0], /Windows probe failed \(constrained-language\)/);
});

test('Windows PowerShell DPAPI round trips an SSH envelope in FullLanguage', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-dpapi-roundtrip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = createCredentialVault({ sshEnvelopeDir: dir });
  const target = vault.sshTargetFor('testserver', 'test-account');
  const write = vault.writeTargetEnvelope(target, sshPolicyEnvelope);
  assert.equal(write.ok, true, write.error);
  const read = vault.readTargetEnvelope(target);
  assert.equal(read.envelope, sshPolicyEnvelope, read.error);
  assert.equal(read.hash, write.hash);
});

test('PowerShell installer entry points only use allowed types and string methods', () => {
  for (const filename of ['install.ps1', 'uninstall.ps1']) {
    const source = readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\]\s*::|\b(?:Add-Type|New-Object|Invoke-Expression)\b/i);
    assert.ok([...source.matchAll(/\.([\w]+)\s*\(/g)].every(([, name]) => name === 'Trim'));
  }
  const installer = readFileSync(new URL('../install.ps1', import.meta.url), 'utf8');
  assert.match(installer, /\$agyAppData=\$env:APPDATA/);
  assert.match(installer, /if\(-not \$agyAppData\)\{\$agyAppData=Join-Path \$env:USERPROFILE 'AppData\\Roaming'\}/);
});

test('PowerShell installer and uninstaller find bundled Node under ConstrainedLanguage', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-install-policy-'));
  try {
    const appData = join(dir, 'custom roaming');
    const userProfile = join(dir, 'test user');
    for (const roaming of [appData, join(userProfile, 'AppData', 'Roaming')]) {
      const runtimeDir = join(roaming, 'Antigravity', 'bin');
      mkdirSync(runtimeDir, { recursive: true });
      writeFileSync(join(runtimeDir, 'agy-node.cmd'), `@"${process.execPath}" %*\r\n`);
    }
    mkdirSync(join(dir, 'scripts'));
    for (const action of ['install', 'uninstall']) {
      copyFileSync(new URL(`../${action}.ps1`, import.meta.url), join(dir, `${action}.ps1`));
      writeFileSync(join(dir, 'scripts', `${action}.mjs`), `console.log(${JSON.stringify(action)}, process.argv[2])`);
    }
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    for (const [action, roaming] of [['install', appData], ['uninstall', '']]) {
      const script = `${constrainPowerShell}\n& $env:AGY_TEST_INSTALLER -Arguments 'example argument'`;
      const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 12000,
        env: { ...process.env, PATH: '', APPDATA: roaming, USERPROFILE: userProfile, AGY_TEST_INSTALLER: join(dir, `${action}.ps1`) }
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `${action} example argument`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows async probe coalesces forced calls and inspection sends literal targets in one batch', async () => {
  let releaseProbe;
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  const calls = [];
  const vault = createCredentialVault({
    platform: 'win32', wsl: false,
    runSpawn() { assert.fail('Unexpected synchronous PowerShell call'); },
    async runSpawnAsync(command, args, opts) {
      assert.equal(command, 'powershell.exe');
      const op = opts.env.AGY_CRED_OP;
      calls.push(op);
      if (op === 'probe') {
        await probeGate;
        return { status: 0, stdout: '{"ok":true}' };
      }
      const targets = JSON.parse(opts.input);
      assert.deepEqual(targets, [ACTIVE_TARGET, "literal'$(Get-Date)"]);
      assert.equal(args.at(-1).includes(targets[1]), false);
      return { status: 0, stdout: JSON.stringify({ ok: true, items: [
        { ok: true, exists: true, hash: 'AABBCCDDEEFF', email: 'ALPHA@EXAMPLE.COM', refreshHash: '0123456789AB' },
        { ok: false, error: 'read failed: 5' }
      ] }) };
    }
  });
  const first = vault.probeAsync();
  assert.equal(vault.probeAsync({ force: true }), first);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['probe']);
  releaseProbe();
  assert.equal((await first).supported, true);
  assert.equal(vault.probe().supported, true);
  const batch = await vault.inspectManyAsync([ACTIVE_TARGET, "literal'$(Get-Date)", ACTIVE_TARGET]);
  assert.deepEqual(calls, ['probe', 'inspect-many']);
  assert.deepEqual(batch.get(ACTIVE_TARGET), { exists: true, hash: 'AABBCCDDEEFF', email: 'alpha@example.com', refreshHash: '0123456789ab' });
  assert.equal(batch.get("literal'$(Get-Date)").unavailable, true);
});

test('Windows PowerShell batch inspection leaves the Node event loop responsive', { skip: process.platform !== 'win32' }, async () => {
  const vault = createCredentialVault({ platform: 'win32', wsl: false });
  const targets = [vaultTargetFor(`acct-${randomUUID()}`), vaultTargetFor(`acct-${randomUUID()}`)];
  const pending = vault.inspectManyAsync(targets);
  const winner = await Promise.race([pending.then(() => 'batch'), new Promise(resolve => setImmediate(() => resolve('event loop')))]);
  assert.equal(winner, 'event loop');
  const result = await pending;
  for (const target of targets) assert.deepEqual(result.get(target), { exists: false, hash: '' });
  assert.deepEqual((await vault.inspectManyAsync([targets[0]])).get(targets[0]), { exists: false, hash: '' });
});

const jwtFor = (email, alg = 'RS256') => [
  Buffer.from(JSON.stringify({ alg })).toString('base64url'),
  Buffer.from(JSON.stringify({ email })).toString('base64url'),
  'c2ln'
].join('.');

test('JWT fallback is bounded, canonical and marked as unverified in local and SSH credentials', () => {
  const token = jwtFor('First.Last+tag@Example.com');
  assert.equal(extractJwtEmail(token), 'first.last+tag@example.com');
  for (const candidate of [token.slice(0, -1), `${token}=`, `${token}.extra`, `.${token}`,
    jwtFor('bad..email@example.com'), jwtFor('bad@example-.com'), jwtFor(' user@example.com'),
    jwtFor('user@example.com', 'none'), jwtFor('user@example.com').replace(/[^.]+$/, 'a'.repeat(16384))]) {
    assert.equal(extractJwtEmail(candidate), '');
  }
  const extractRemote = text => extractStandaloneOAuthEnvelopeMeta(JSON.stringify({
    v: 1, token: Buffer.from(text).toString('base64'), scope: null
  }));
  for (const extract of [extractCredentialMeta, extractRemote]) {
    const fallback = extract(JSON.stringify({ id_token_email: ' ', token: { id_token: token } }));
    assert.equal(fallback.email, 'first.last+tag@example.com');
    assert.equal(fallback.emailSource, 'unverified-jwt');
    const explicit = extract(JSON.stringify({ id_token_email: 'FIRST.LAST+tag@example.com', id_token: token }));
    assert.equal(explicit.email, 'first.last+tag@example.com');
    assert.equal(explicit.emailSource, undefined);
    assert.equal(extract(JSON.stringify({ id_token_email: 'malformed', id_token: token })).email, '');
  }
});

test('Issue #405: conflicting local JWT email cannot authorize credential backup or restore', () => {
  const id_token_email = 'Saved@Example.com';
  const id_token = jwtFor('Other@Example.com');
  const refresh_token = 'fixture-refresh';
  const refreshHash = createHash('sha256').update(refresh_token).digest('hex').slice(0, 12);
  const conflict = { email: '', refreshHash, emailConflict: true };
  const direct = JSON.stringify({ id_token_email, id_token, refresh_token });
  const nested = JSON.stringify({ id_token_email, token: { id_token, refresh_token } });
  const encoded = JSON.stringify({ id_token_email, refresh_token, token: Buffer.from(JSON.stringify({ id_token })).toString('base64') });
  const wrapped = `go-keyring-base64:${Buffer.from(direct).toString('base64')}`;
  for (const payload of [direct, nested, encoded, wrapped]) {
    assert.deepEqual(extractCredentialMeta(payload), conflict);
    assert.equal(extractCredentialEmail(payload), '');
  }
  for (const token of [jwtFor('SAVED@example.com'), 'malformed-jwt']) {
    assert.deepEqual(extractCredentialMeta(JSON.stringify({ id_token_email, id_token: token, refresh_token })),
      { email: 'saved@example.com', refreshHash });
  }

  const vault = createCredentialVault({
    platform: 'darwin',
    runSpawn(cmd, args) {
      if (cmd === '/usr/bin/osascript') return { status: 1 };
      if (args.includes('-w')) return { status: 0, stdout: Buffer.from(wrapped) };
      assert.fail('Conflicting credential must not be written');
    }
  });
  const info = vault.inspectActive();
  assert.equal(info.exists, true);
  assert.equal(info.emailConflict, true);
  assert.equal(info.email, undefined);
  assert.equal(info.refreshHash, refreshHash);
  for (const expectedEmail of ['', id_token_email, 'other@example.com']) {
    for (const op of ['saveActiveTo', 'restoreToActive']) {
      const result = vault[op]('acct-test', { expectedEmail });
      assert.equal(result.ok, false);
      assert.equal(result.mismatch, true);
      assert.equal(result.actualEmail, '');
      assert.ok(!JSON.stringify(result).includes(id_token));
      assert.ok(!JSON.stringify(result).includes(refresh_token));
    }
  }
});

test('dictation cleanup follows the migrated account directory and preserves unrelated files', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dictation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), migrated = join(root, 'custom-data');
  mkdirSync(home);
  mkdirSync(migrated);
  symlinkSync(migrated, join(home, '.gemini'), process.platform === 'win32' ? 'junction' : 'dir');
  const token = join(migrated, 'jetski-standalone-oauth-token');
  writeFileSync(token, 'fixture');
  writeFileSync(join(migrated, 'jetski-standalone-oauth-token-unified'), 'unified fixture');
  writeFileSync(join(migrated, 'jetski-standalone-oauth-token-unified-session'), '');
  const other = join(migrated, 'other');
  writeFileSync(other, 'keep');
  clearStandaloneDictationToken(home);
  clearStandaloneDictationToken(home);
  assert.deepEqual(readdirSync(migrated), ['other']);
  assert.equal(readFileSync(other, 'utf8'), 'keep');
});

const ISSUE_701_CHARSET_STDERR = 'secret-tool: secret does not contain a textual password';

function parseLinuxLookupArgs(args) {
  const start = args[0] === 'store' ? 2 : 1;
  const attrs = {};
  for (let i = start; i + 1 < args.length; i += 2) attrs[args[i]] = args[i + 1];
  return attrs;
}

function createLinuxCharsetVault({ home, store, env = {}, writeSecure, record = null }) {
  return createCredentialVault({
    platform: 'linux',
    wsl: false,
    home,
    env,
    ...(writeSecure ? { writeSecure } : {}),
    runSpawn(cmd, args, opts = {}) {
      record?.push({ cmd, args, opts, input: opts.input == null ? null : Buffer.from(opts.input) });
      if (cmd === 'secret-tool') {
        const op = args[0];
        const attrs = parseLinuxLookupArgs(args);
        const key = `${attrs.service}\0${attrs.username}`;
        if (op === 'lookup') {
          if (store.has(key)) return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
          return { status: 1, stdout: Buffer.alloc(0), stderr: '' };
        }
        if (op === 'store') {
          store.set(key, Buffer.from(opts.input));
          return { status: 0, stdout: Buffer.alloc(0), stderr: '' };
        }
        if (op === 'clear') {
          return { status: store.delete(key) ? 0 : 1, stdout: Buffer.alloc(0), stderr: '' };
        }
        return { status: 1, stdout: Buffer.alloc(0), stderr: 'unexpected' };
      }
      if (cmd === 'python3' || cmd === '/usr/bin/python3') {
        assert.equal(args[0], '-I');
        assert.equal(args[1], '-c');
        const service = args[3];
        const account = args[4];
        const key = `${service}\0${account}`;
        if (!store.has(key)) return { status: 3, stdout: Buffer.alloc(0), stderr: '' };
        const existsOnly = args[5] === '--exists';
        return { status: 0, stdout: existsOnly ? Buffer.alloc(0) : Buffer.from(store.get(key)), stderr: '' };
      }
      return { status: 1, stdout: Buffer.alloc(0), stderr: 'unexpected' };
    }
  });
}

test('Issue #701: Linux inspectActive falls back to python3 Secret bytes for legacy and unified charset=utf8 slots', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-inspect-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.gemini'), { recursive: true });
  const flagPath = join(home, '.gemini', 'antigravity-unified-session');
  const slots = [
    { name: 'legacy', unified: false, account: ACTIVE_USERNAME, email: 'legacy701@example.com', refresh: '1//legacy-701' },
    { name: 'unified', unified: true, account: UNIFIED_ACTIVE_USERNAME, email: 'unified701@example.com', refresh: '1//unified-701' }
  ];
  const stderrs = {
    english: 'secret-tool: secret does not contain a textual password',
    localized: 'secret-tool: Geheimnis enthält kein Textpasswort'
  };
  for (const slot of slots) {
    if (slot.unified) writeFileSync(flagPath, '');
    else rmSync(flagPath, { force: true });
    const tokenText = slot.unified
      ? `go-keyring-base64:${Buffer.from(JSON.stringify({
        unified: true, id_token_email: slot.email, token: { refresh_token: slot.refresh }
      })).toString('base64')}`
      : JSON.stringify({ id_token_email: slot.email, token: { refresh_token: slot.refresh } });
    const tokenBuf = Buffer.from(tokenText, 'utf8');
    const expectedHash = createHash('sha256').update(tokenBuf).digest('hex').slice(0, 12).toUpperCase();
    const expectedRefreshHash = createHash('sha256').update(slot.refresh).digest('hex').slice(0, 12);

    const directCalls = [];
    const directVault = createCredentialVault({
      platform: 'linux', wsl: false, home, env: {},
      runSpawn(cmd, args, opts = {}) {
        directCalls.push({ cmd, args, opts });
        assert.equal(cmd, 'secret-tool');
        assert.deepEqual(args, ['lookup', 'service', ACTIVE_SERVICE, 'username', slot.account]);
        return { status: 0, stdout: Buffer.from(tokenBuf), stderr: Buffer.alloc(0) };
      }
    });
    const directResult = directVault.inspectActive();
    assert.equal(directCalls.length, 1);
    assert.deepEqual(directResult, {
      exists: true, hash: expectedHash, email: slot.email, refreshHash: expectedRefreshHash
    });

    for (const [locale, stderr] of Object.entries(stderrs)) {
      const calls = [];
      const vault = createCredentialVault({
        platform: 'linux', wsl: false, home, env: {},
        runSpawn(cmd, args, opts = {}) {
          calls.push({ cmd, args, opts });
          if (cmd === 'secret-tool') {
            assert.deepEqual(args, ['lookup', 'service', ACTIVE_SERVICE, 'username', slot.account]);
            assert.deepEqual(opts, { env: { LC_MESSAGES: 'C', LANGUAGE: 'C' }, timeout: 8000 });
            return { status: 1, stdout: Buffer.alloc(0), stderr };
          }
          assert.equal(cmd, 'python3');
          assert.equal(args[0], '-I');
          assert.equal(args[1], '-c');
          assert.equal(typeof args[2], 'string');
          assert.equal(args[3], ACTIVE_SERVICE);
          assert.equal(args[4], slot.account);
          assert.equal(args.length, 5);
          assert.deepEqual(opts, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 });
          return { status: 0, stdout: Buffer.from(tokenBuf), stderr: Buffer.alloc(0) };
        }
      });
      const result = vault.inspectActive();
      assert.deepEqual(result, directResult, `${slot.name}/${locale}`);
      assert.deepEqual(calls.map(call => call.cmd), ['secret-tool', 'python3'], `${slot.name}/${locale}`);
    }
  }
});

test('Issue #701: Linux has() uses exists-only python3 fallback without capturing secret bytes', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-has-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const fallbackResult of [
    { status: 0, stdout: Buffer.alloc(0), stderr: '' },
    { status: 0, stdout: Buffer.from('secret-bytes-must-not-be-returned'), stderr: '' }
  ]) {
    const calls = [];
    const vault = createCredentialVault({
      platform: 'linux', wsl: false, home, env: {},
      runSpawn(cmd, args, opts = {}) {
        calls.push({ cmd, args, opts });
        if (cmd === 'secret-tool') {
          return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
        }
        return fallbackResult;
      }
    });
    assert.equal(vault.has(ACTIVE_TARGET), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, 'secret-tool');
    assert.deepEqual(calls[0].args, ['lookup', 'service', ACTIVE_SERVICE, 'username', ACTIVE_USERNAME]);
    assert.deepEqual(calls[0].opts, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { LC_MESSAGES: 'C', LANGUAGE: 'C' },
      timeout: 8000
    });
    assert.equal(calls[1].cmd, 'python3');
    assert.equal(calls[1].args[0], '-I');
    assert.equal(calls[1].args[1], '-c');
    assert.equal(typeof calls[1].args[2], 'string');
    assert.equal(calls[1].args[3], ACTIVE_SERVICE);
    assert.equal(calls[1].args[4], ACTIVE_USERNAME);
    assert.equal(calls[1].args[5], '--exists');
    assert.equal(calls[1].args.length, 6);
    assert.deepEqual(calls[1].opts, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000 });
  }
  for (const [fallbackResult, expectedCalls] of [
    [{ status: null, error: Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }) }, ['secret-tool', 'python3', '/usr/bin/python3']],
    [{ status: 1, stdout: Buffer.alloc(0), stderr: "ModuleNotFoundError: No module named 'gi'" }, ['secret-tool', 'python3']],
    [{ status: 3, stdout: Buffer.alloc(0), stderr: '' }, ['secret-tool', 'python3']],
    [{ status: 4, stdout: Buffer.alloc(0), stderr: '' }, ['secret-tool', 'python3', '/usr/bin/python3']],
    [{ status: null, signal: 'SIGTERM', stdout: Buffer.alloc(0), stderr: '' }, ['secret-tool', 'python3']]
  ]) {
    const calls = [];
    const vault = createCredentialVault({
      platform: 'linux', wsl: false, home, env: {},
      runSpawn(cmd) {
        calls.push(cmd);
        if (cmd === 'secret-tool') return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
        return fallbackResult;
      }
    });
    assert.equal(vault.has(ACTIVE_TARGET), false);
    assert.deepEqual(calls, expectedCalls);
  }
});

test('Issue #701: Linux saveActiveTo and restoreToActive succeed via python3 fallback including snapshot rollback', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-copy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  {
    const store = new Map();
    const activeText = JSON.stringify({ id_token_email: 'save701@example.com', token: { refresh_token: '1//save-701' } });
    const activeBuf = Buffer.from(activeText, 'utf8');
    store.set(`${ACTIVE_SERVICE}\0${ACTIVE_USERNAME}`, activeBuf);
    const record = [];
    const vault = createLinuxCharsetVault({ home, store, record });
    const saved = vault.saveActiveTo('acct-save-701');
    assert.equal(saved.ok, true);
    assert.equal(saved.bytes, activeBuf.length);
    assert.equal(saved.email, 'save701@example.com');
    assert.equal(saved.hash, createHash('sha256').update(activeBuf).digest('hex').slice(0, 12).toUpperCase());
    assert.equal(saved.refreshHash, createHash('sha256').update('1//save-701').digest('hex').slice(0, 12));
    assert.deepEqual(store.get(`${VAULT_SERVICE}\0acct-save-701`), activeBuf);
    const pythonCalls = record.filter(call => call.cmd === 'python3');
    assert.equal(pythonCalls.length, 1);
    assert.equal(pythonCalls[0].args[0], '-I');
    assert.equal(pythonCalls[0].args[1], '-c');
    assert.equal(pythonCalls[0].args[3], ACTIVE_SERVICE);
    assert.equal(pythonCalls[0].args[4], ACTIVE_USERNAME);
    assert.deepEqual(pythonCalls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
    assert.ok(record.every(call => !call.args.some(arg => String(arg).includes('save701@example.com'))));
  }

  {
    const store = new Map();
    const newText = JSON.stringify({ id_token_email: 'restore-new701@example.com', token: { refresh_token: '1//restore-new' } });
    const priorText = JSON.stringify({ id_token_email: 'restore-prior701@example.com', token: { refresh_token: '1//restore-prior' } });
    const newBuf = Buffer.from(newText, 'utf8');
    const priorBuf = Buffer.from(priorText, 'utf8');
    store.set(`${VAULT_SERVICE}\0acct-restore-701`, newBuf);
    store.set(`${ACTIVE_SERVICE}\0${ACTIVE_USERNAME}`, priorBuf);
    const record = [];
    const vault = createLinuxCharsetVault({ home, store, record });
    const restored = vault.restoreToActive('acct-restore-701');
    assert.equal(restored.ok, true);
    assert.equal(restored.email, 'restore-new701@example.com');
    assert.deepEqual(store.get(`${ACTIVE_SERVICE}\0${ACTIVE_USERNAME}`), newBuf);
    const pythonTargets = record.filter(call => call.cmd === 'python3')
      .map(call => `${call.args[3]}\0${call.args[4]}`);
    assert.deepEqual(pythonTargets, [`${VAULT_SERVICE}\0acct-restore-701`, `${ACTIVE_SERVICE}\0${ACTIVE_USERNAME}`]);
  }

  {
    const newText = `go-keyring-base64:${Buffer.from(JSON.stringify({
      unified: true,
      id_token_email: 'rollback-new701@example.com',
      token: { refresh_token: '1//rollback-new' }
    })).toString('base64')}`;
    const priorText = JSON.stringify({
      unified: true,
      id_token_email: 'rollback-prior701@example.com',
      token: { refresh_token: '1//rollback-prior' }
    });
    const newBuf = Buffer.from(newText, 'utf8');
    const priorBuf = Buffer.from(priorText, 'utf8');
    const store = new Map([
      [`${VAULT_SERVICE}\0acct-rollback-701`, newBuf],
      [`${ACTIVE_SERVICE}\0${UNIFIED_ACTIVE_USERNAME}`, priorBuf]
    ]);
    const record = [];
    let writeSecureCalls = 0;
    const vault = createLinuxCharsetVault({
      home, store, record,
      writeSecure() {
        writeSecureCalls++;
        throw new Error('injected flag write failure');
      }
    });
    const restored = vault.restoreToActive('acct-rollback-701');
    assert.equal(restored.ok, false);
    assert.equal(restored.rolledBack, true);
    assert.equal(writeSecureCalls, 1);
    assert.deepEqual(store.get(`${ACTIVE_SERVICE}\0${UNIFIED_ACTIVE_USERNAME}`), priorBuf);
    assert.deepEqual(store.get(`${VAULT_SERVICE}\0acct-rollback-701`), newBuf);
    const pythonTargets = record.filter(call => call.cmd === 'python3')
      .map(call => `${call.args[3]}\0${call.args[4]}`);
    assert.deepEqual(pythonTargets, [
      `${VAULT_SERVICE}\0acct-rollback-701`,
      `${ACTIVE_SERVICE}\0${UNIFIED_ACTIVE_USERNAME}`
    ]);
    const storeInputs = record.filter(call => call.cmd === 'secret-tool' && call.args[0] === 'store');
    assert.equal(storeInputs.length, 2);
    assert.deepEqual(storeInputs[0].input, newBuf);
    assert.deepEqual(storeInputs[1].input, priorBuf);
    assert.ok(record.every(call => !call.args.some(arg => String(arg).includes('rollback-new701@example.com'))));
    assert.ok(record.every(call => !call.args.some(arg => String(arg).includes('rollback-prior701@example.com'))));
  }
});

test('Issue #701: Linux readSecret and readTargetEnvelope succeed via python3 fallback', () => {
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  const scopeKey = 'ai:issue701-secret';
  const secretTarget = secretTargetFor(scopeKey);
  const secretAccount = secretTarget.slice(secretTarget.indexOf(':') + 1);
  const secretValue = 'issue-701-secret-value';
  const store = new Map([[`${SECRET_SERVICE}\0${secretAccount}`, Buffer.from(secretValue, 'utf8')]]);
  const record = [];
  const vault = createLinuxCharsetVault({ store, env, record });
  assert.deepEqual(vault.readSecret(scopeKey), {
    ok: true, exists: true, value: secretValue, available: true, reason: ''
  });
  const secretPython = record.find(call => call.cmd === 'python3');
  assert.ok(secretPython);
  assert.equal(secretPython.args[0], '-I');
  assert.equal(secretPython.args[1], '-c');
  assert.equal(secretPython.args[3], SECRET_SERVICE);
  assert.equal(secretPython.args[4], secretAccount);
  assert.deepEqual(secretPython.opts.stdio, ['ignore', 'pipe', 'pipe']);

  const envelope = JSON.stringify({
    id_token_email: 'envelope701@example.com',
    token: { refresh_token: '1//envelope-701' }
  });
  const envelopeBuf = Buffer.from(envelope, 'utf8');
  const target = vault.targetFor('acct-envelope-701');
  store.set(`${VAULT_SERVICE}\0acct-envelope-701`, envelopeBuf);
  record.length = 0;
  const read = vault.readTargetEnvelope(target, { expectedEmail: 'envelope701@example.com' });
  assert.equal(read.ok, true);
  assert.equal(read.exists, true);
  assert.equal(read.envelope, envelope);
  assert.equal(read.bytes, envelopeBuf.length);
  assert.equal(read.email, 'envelope701@example.com');
  assert.equal(read.hash, createHash('sha256').update(envelopeBuf).digest('hex').slice(0, 12).toUpperCase());
  const envelopePython = record.find(call => call.cmd === 'python3');
  assert.equal(envelopePython.args[0], '-I');
  assert.equal(envelopePython.args[1], '-c');
  assert.equal(envelopePython.args[3], VAULT_SERVICE);
  assert.equal(envelopePython.args[4], 'acct-envelope-701');
  assert.deepEqual(envelopePython.opts.stdio, ['ignore', 'pipe', 'pipe']);
});

test('Issue #701: Linux fallback is skipped when secret-tool succeeds or the slot is absent', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-direct-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  const tokenText = JSON.stringify({ id_token_email: 'direct701@example.com', token: { refresh_token: '1//direct-701' } });
  const tokenBuf = Buffer.from(tokenText, 'utf8');
  const scopeKey = 'ai:issue701-direct';
  const secretTarget = secretTargetFor(scopeKey);
  const secretAccount = secretTarget.slice(secretTarget.indexOf(':') + 1);
  const secretValue = 'direct-issue-701';
  const store = new Map([
    [`${ACTIVE_SERVICE}\0${ACTIVE_USERNAME}`, tokenBuf],
    [`${VAULT_SERVICE}\0acct-ok-701`, tokenBuf],
    [`${SECRET_SERVICE}\0${secretAccount}`, Buffer.from(secretValue, 'utf8')]
  ]);
  let pythonCalls = 0;
  const vault = createCredentialVault({
    platform: 'linux', wsl: false, home, env,
    runSpawn(cmd, args, opts = {}) {
      if (cmd === 'python3') {
        pythonCalls++;
        return { status: 0, stdout: Buffer.from(tokenBuf), stderr: '' };
      }
      assert.equal(cmd, 'secret-tool');
      const op = args[0];
      const attrs = parseLinuxLookupArgs(args);
      const key = `${attrs.service}\0${attrs.username}`;
      if (op === 'lookup') {
        if (!store.has(key)) return { status: 1, stdout: Buffer.alloc(0), stderr: '' };
        return { status: 0, stdout: Buffer.from(store.get(key)), stderr: '' };
      }
      if (op === 'store') {
        store.set(key, Buffer.from(opts.input));
        return { status: 0, stdout: Buffer.alloc(0), stderr: '' };
      }
      if (op === 'clear') {
        return { status: store.delete(key) ? 0 : 1, stdout: Buffer.alloc(0), stderr: '' };
      }
      return { status: 1, stdout: Buffer.alloc(0), stderr: 'unexpected' };
    }
  });
  assert.equal(vault.inspectActive().email, 'direct701@example.com');
  assert.equal(vault.has(ACTIVE_TARGET), true);
  assert.equal(vault.hasSaved('acct-ok-701'), true);
  assert.equal(vault.saveActiveTo('acct-saved-701').ok, true);
  assert.equal(vault.restoreToActive('acct-ok-701').ok, true);
  assert.equal(vault.readSecret(scopeKey).value, secretValue);
  const envelopeRead = vault.readTargetEnvelope(vault.targetFor('acct-ok-701'));
  assert.equal(envelopeRead.ok, true);
  assert.equal(envelopeRead.envelope, tokenText);
  assert.equal(pythonCalls, 0);

  let hasCalls = 0;
  const bareHasVault = createCredentialVault({
    platform: 'linux', wsl: false, home, env: {},
    runSpawn(cmd, args) {
      hasCalls++;
      assert.equal(cmd, 'secret-tool');
      assert.deepEqual(args, ['lookup', 'service', ACTIVE_SERVICE, 'username', ACTIVE_USERNAME]);
      return { status: 0 };
    }
  });
  assert.equal(bareHasVault.has(ACTIVE_TARGET), true);
  assert.equal(hasCalls, 1);

  for (const absent of [
    { status: 1, stdout: Buffer.alloc(0), stderr: '' },
    { status: 1 }
  ]) {
    let absentPythonCalls = 0;
    const absentVault = createCredentialVault({
      platform: 'linux', wsl: false, home, env,
      runSpawn(cmd) {
        if (cmd === 'python3') {
          absentPythonCalls++;
          return { status: 0, stdout: Buffer.from(tokenText), stderr: '' };
        }
        return absent;
      }
    });
    assert.deepEqual(absentVault.inspectActive(), { exists: false, hash: '' });
    assert.equal(absentVault.has(ACTIVE_TARGET), false);
    const copyResult = absentVault.saveActiveTo('acct-absent-701');
    assert.equal(copyResult.ok, false);
    assert.equal(copyResult.error, '未能读取当前凭据（系统密钥环不可用或未登录）');
    assert.deepEqual(absentVault.readSecret(scopeKey), { ok: true, exists: false, value: '', available: true, reason: '' });
    assert.deepEqual(absentVault.readTargetEnvelope(absentVault.targetFor('acct-absent-701')), {
      ok: true, exists: false, envelope: '', hash: ''
    });
    assert.equal(absentPythonCalls, 0);
  }
});

test('Issue #701: Linux fallback is skipped for spawn errors, signals, unavailable vaults, and non-1 exits', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-skip-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  const scopeKey = 'ai:issue701-skip';
  const scenarios = [
    ['missing secret-tool', { status: null, error: Object.assign(new Error('spawn secret-tool ENOENT'), { code: 'ENOENT' }) }],
    ['spawn error', { status: null, error: new Error('spawn secret-tool EACCES'), stderr: ISSUE_701_CHARSET_STDERR }],
    ['signal', { status: null, signal: 'SIGTERM', stderr: ISSUE_701_CHARSET_STDERR }],
    ['D-Bus unavailable', { status: 1, stdout: Buffer.alloc(0), stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' }],
    ['Secret Service unavailable', { status: 1, stdout: Buffer.alloc(0), stderr: 'Error calling StartServiceByName for org.freedesktop.secrets: Timeout was reached' }],
    ['locked keyring', { status: 1, stdout: Buffer.alloc(0), stderr: 'secret-tool: keyring is locked' }],
    ['non-1 exit', { status: 2, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR }]
  ];
  for (const [name, result] of scenarios) {
    let pythonCalls = 0;
    const vault = createCredentialVault({
      platform: 'linux', wsl: false, home, env,
      runSpawn(cmd) {
        if (cmd === 'python3') {
          pythonCalls++;
          return { status: 0, stdout: Buffer.from('{"id_token_email":"wrong@example.com"}'), stderr: '' };
        }
        return result;
      }
    });
    assert.deepEqual(vault.inspectActive(), { exists: false, hash: '' }, name);
    assert.equal(vault.has(ACTIVE_TARGET), false, name);
    assert.equal(vault.saveActiveTo('acct-skip-701').ok, false, name);
    assert.equal(vault.readSecret(scopeKey).ok, false, name);
    assert.equal(vault.readTargetEnvelope(vault.targetFor('acct-skip-701')).exists, false, name);
    assert.equal(pythonCalls, 0, name);
  }
});

test('Issue #701: Linux clearPosixCredential keeps its silent-clear negative lookup without python3 fallback', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-clear-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const vault = createCredentialVault({
    platform: 'linux', wsl: false, home, env: {},
    runSpawn(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts });
      if (cmd !== 'secret-tool') assert.fail(`unexpected fallback command: ${cmd}`);
      return { status: 1, stdout: Buffer.alloc(0), stderr: '' };
    }
  });
  assert.deepEqual(vault.remove(ACTIVE_TARGET), { ok: true });
  assert.deepEqual(calls.map(call => [call.args[0], call.args[2], call.args[4]]), [
    ['clear', ACTIVE_SERVICE, ACTIVE_USERNAME],
    ['lookup', ACTIVE_SERVICE, ACTIVE_USERNAME],
    ['clear', ACTIVE_SERVICE, UNIFIED_ACTIVE_USERNAME],
    ['lookup', ACTIVE_SERVICE, UNIFIED_ACTIVE_USERNAME]
  ]);
  assert.deepEqual(calls[1].opts, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000 });
  assert.equal(calls[1].args.length, 5);

  let fallbackCalls = 0;
  const failingVault = createCredentialVault({
    platform: 'linux', wsl: false, home, env: {},
    runSpawn(cmd, args) {
      if (cmd === 'python3') {
        fallbackCalls++;
        return { status: 0, stdout: Buffer.from('never-used'), stderr: '' };
      }
      assert.equal(cmd, 'secret-tool');
      if (args[0] === 'lookup') {
        return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
      }
      return { status: 1, stdout: Buffer.alloc(0), stderr: '' };
    }
  });
  assert.deepEqual(failingVault.remove(ACTIVE_TARGET), { ok: false });
  assert.equal(fallbackCalls, 0);
});

test('Issue #701: Linux falls back gracefully when python3 or PyGObject Secret is unavailable', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-python-fail-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
  const scopeKey = 'ai:issue701-python-fail';
  const originalStderr = ISSUE_701_CHARSET_STDERR;
  const original = { status: 1, stdout: Buffer.alloc(0), stderr: originalStderr };
  const fallbackFailures = [
    ['python3 missing', { status: null, error: Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }) }, 8],
    ['missing gi', { status: 1, stdout: Buffer.alloc(0), stderr: "ModuleNotFoundError: No module named 'gi'" }, 4],
    ['missing Secret', { status: 1, stdout: Buffer.alloc(0), stderr: "ImportError: cannot import name 'Secret'" }, 4],
    ['not found exit 3', { status: 3, stdout: Buffer.alloc(0), stderr: '' }, 4],
    ['empty secret exit 4', { status: 4, stdout: Buffer.alloc(0), stderr: '' }, 8],
    ['signal', { status: null, signal: 'SIGTERM', stdout: Buffer.alloc(0), stderr: '' }, 4],
    ['empty stdout', { status: 0, stdout: Buffer.alloc(0), stderr: '' }, 4]
  ];
  for (const [name, fallbackResult, expectedPythonCalls] of fallbackFailures) {
    let pythonCalls = 0;
    const vault = createCredentialVault({
      platform: 'linux', wsl: false, home, env,
      runSpawn(cmd) {
        if (cmd === 'secret-tool') return original;
        assert.ok(cmd === 'python3' || cmd === '/usr/bin/python3', `unexpected command: ${cmd}`);
        pythonCalls++;
        return fallbackResult;
      }
    });
    assert.deepEqual(vault.inspectActive(), { exists: false, hash: '' }, name);
    assert.deepEqual(vault.saveActiveTo('acct-python-fail-701'), { ok: false, error: originalStderr }, name);
    assert.deepEqual(vault.readSecret(scopeKey), {
      ok: false,
      exists: false,
      value: '',
      available: true,
      reason: 'read-failed',
      error: originalStderr
    }, name);
    assert.deepEqual(vault.readTargetEnvelope(vault.targetFor('acct-python-fail-701')), {
      ok: true, exists: false, envelope: '', hash: ''
    }, name);
    assert.equal(pythonCalls, expectedPythonCalls, name);
  }
});

test('Issue #701: LINUX_SECRET_LOOKUP_SCRIPT reads raw Secret bytes via sec.get() without unlock_sync', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-script-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const vault = createCredentialVault({
    platform: 'linux', wsl: false, home, env: {},
    runSpawn(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts });
      if (cmd === 'secret-tool') {
        return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
      }
      assert.equal(cmd, 'python3');
      const existsOnly = args.includes('--exists');
      return {
        status: 0,
        stdout: existsOnly ? Buffer.alloc(0) : Buffer.from('{"id_token_email":"script701@example.com"}'),
        stderr: ''
      };
    }
  });
  const accountName = 'acct-script-sentinel-701';
  assert.equal(vault.inspectSaved(accountName).exists, true);
  const firstPython = calls.find(call => call.cmd === 'python3');
  assert.ok(firstPython);
  const script = firstPython.args[2];
  assert.equal(firstPython.args[0], '-I');
  assert.equal(firstPython.args[1], '-c');
  assert.equal(firstPython.args[3], VAULT_SERVICE);
  assert.equal(firstPython.args[4], accountName);
  assert.equal(firstPython.args.length, 5);
  assert.deepEqual(firstPython.opts.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(firstPython.opts.timeout, 8000);

  const hasCallsBefore = calls.length;
  assert.equal(vault.has(ACTIVE_TARGET), true);
  const hasPython = calls.slice(hasCallsBefore).find(call => call.cmd === 'python3');
  assert.ok(hasPython);
  assert.deepEqual(hasPython.args.slice(0, 5), ['-I', '-c', script, ACTIVE_SERVICE, ACTIVE_USERNAME]);
  assert.equal(hasPython.args[5], '--exists');
  assert.equal(hasPython.args.length, 6);
  assert.deepEqual(hasPython.opts.stdio, ['ignore', 'ignore', 'pipe']);

  const activeCallsBefore = calls.length;
  assert.equal(vault.inspectActive().exists, true);
  const activePython = calls.slice(activeCallsBefore).find(call => call.cmd === 'python3');
  assert.equal(activePython.args[2], script);
  assert.equal(activePython.args[3], ACTIVE_SERVICE);
  assert.equal(activePython.args[4], ACTIVE_USERNAME);

  assert.match(script, /gi\.require_version\("Secret", "1"\)/);
  assert.match(script, /from gi\.repository import Secret/);
  assert.match(script, /service = sys\.argv\[1\]/);
  assert.match(script, /account = sys\.argv\[2\]/);
  assert.match(script, /exists_only = len\(sys\.argv\) > 3 and sys\.argv\[3\] == "--exists"/);
  assert.equal(script.startsWith('\n'), false);
  assert.ok(script.startsWith('import sys'));
  assert.match(script, /sec = svc\.lookup_sync\(None, \{"service": service, "username": account\}, None\)\n\s*if sec is not None:\n\s*found = True/);
  assert.doesNotMatch(script, /read_secret\(\s*sec\s*\)/);
  assert.doesNotMatch(script, /item = sec/);
  assert.match(script, /Secret\.Service\.get_sync\(Secret\.ServiceFlags\.OPEN_SESSION, None\)/);
  assert.match(script, /Secret\.Service\.get_sync\(Secret\.ServiceFlags\.OPEN_SESSION \| Secret\.ServiceFlags\.LOAD_COLLECTIONS, None\)/);
  assert.match(script, /svc\.get_collections\(\)/);
  assert.match(script, /if coll\.get_locked\(\):\s*\n\s*continue/);
  assert.doesNotMatch(script, /unlock_sync/);
  assert.doesNotMatch(script, /locked_pass/);
  assert.match(script, /attrs\.get\("service"\) == service and attrs\.get\("username"\) == account/);
  assert.match(script, /sec = read_secret\(candidate\)/);
  assert.match(script, /item\.get_secret\(\)/);
  assert.match(script, /if sec is None:\s*\n\s*item\.load_secret_sync\(None\)\s*\n\s*sec = item\.get_secret\(\)/);
  assert.match(script, /sys\.exit\(3\)/);
  assert.match(script, /sys\.exit\(4\)/);
  assert.match(script, /val = sec\.get\(\)/);
  assert.match(script, /isinstance\(val, str\)/);
  assert.match(script, /val\.encode\("utf-8"\)/);
  assert.match(script, /bytes\(val\)/);
  assert.match(script, /if not raw:/);
  assert.match(script, /if exists_only:\s*\n\s*sys\.exit\(0\)/);
  assert.match(script, /sys\.stdout\.buffer\.write\(raw\)/);
  assert.doesNotMatch(script, /get_text/);

  assert.equal(script.includes(VAULT_SERVICE), false);
  assert.equal(script.includes(accountName), false);
  assert.equal(script.includes(ACTIVE_SERVICE), false);
  assert.equal(script.includes(ACTIVE_USERNAME), false);
  for (const call of calls.filter(c => c.cmd === 'python3')) {
    assert.equal(call.args[2], script);
  }
});

test('Issue #701: secret-tool lookup forces LC_MESSAGES=C and LANGUAGE=C while preserving injected env', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-env-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const injectedEnv = {
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    LANG: 'de_DE.UTF-8',
    LC_MESSAGES: 'de_DE.UTF-8',
    LANGUAGE: 'de_DE:de'
  };
  const vault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    home,
    env: injectedEnv,
    runSpawn(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: Buffer.from('{"id_token_email":"locale701@example.com"}'), stderr: '' };
    }
  });
  assert.equal(vault.inspectActive().email, 'locale701@example.com');
  assert.equal(vault.has(ACTIVE_TARGET), true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.cmd, 'secret-tool');
    assert.equal(call.opts.env.DBUS_SESSION_BUS_ADDRESS, injectedEnv.DBUS_SESSION_BUS_ADDRESS);
    assert.equal(call.opts.env.LANG, 'de_DE.UTF-8');
    assert.equal(call.opts.env.LC_MESSAGES, 'C');
    assert.equal(call.opts.env.LANGUAGE, 'C');
  }

  const defaultCalls = [];
  const defaultEnvVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    home,
    runSpawn(cmd, args, opts = {}) {
      defaultCalls.push({ cmd, args, opts });
      return { status: 1, stdout: Buffer.alloc(0), stderr: '' };
    }
  });
  assert.deepEqual(defaultEnvVault.inspectActive(), { exists: false, hash: '' });
  assert.equal(defaultCalls.length, 1);
  assert.equal(defaultCalls[0].opts.env.LC_MESSAGES, 'C');
  assert.equal(defaultCalls[0].opts.env.LANGUAGE, 'C');
});

test('Issue #701: python3 -I fallback retries /usr/bin/python3 on ENOENT or exit 4 and zeroes fallback stdout', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-issue701-pybin-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tokenText = JSON.stringify({
    id_token_email: 'syspy701@example.com',
    token: { refresh_token: '1//syspy-701' }
  });
  const expectedHash = createHash('sha256').update(Buffer.from(tokenText, 'utf8')).digest('hex').slice(0, 12).toUpperCase();

  for (const [label, firstFailure] of [
    ['ENOENT', { status: null, error: Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }) }],
    ['exit 4 missing gi', { status: 4, stdout: Buffer.from('partial-secret-bytes'), stderr: '' }]
  ]) {
    const calls = [];
    const fallbackStdout = Buffer.from(tokenText, 'utf8');
    const firstStdout = firstFailure.stdout;
    const vault = createCredentialVault({
      platform: 'linux',
      wsl: false,
      home,
      env: {},
      runSpawn(cmd, args, opts = {}) {
        calls.push({ cmd, args, opts });
        if (cmd === 'secret-tool') {
          return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
        }
        if (cmd === 'python3') return firstFailure;
        if (cmd === '/usr/bin/python3') {
          return { status: 0, stdout: fallbackStdout, stderr: '' };
        }
        assert.fail(`unexpected command: ${cmd}`);
      }
    });
    const inspected = vault.inspectActive();
    assert.equal(inspected.exists, true, label);
    assert.equal(inspected.email, 'syspy701@example.com', label);
    assert.equal(inspected.hash, expectedHash, label);
    assert.deepEqual(calls.map(c => c.cmd), ['secret-tool', 'python3', '/usr/bin/python3'], label);
    assert.equal(calls[1].args[0], '-I', label);
    assert.equal(calls[1].args[1], '-c', label);
    assert.deepEqual(calls[2].args, calls[1].args, label);
    assert.equal(fallbackStdout.every(byte => byte === 0), true, `${label}: fallback stdout must be zeroed`);
    if (Buffer.isBuffer(firstStdout)) {
      assert.equal(firstStdout.every(byte => byte === 0), true, `${label}: failed fallback stdout must be zeroed`);
    }
  }

  const primaryStdout = Buffer.from(tokenText, 'utf8');
  const primaryCalls = [];
  const primaryVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    home,
    env: {},
    runSpawn(cmd, args) {
      primaryCalls.push({ cmd, args });
      if (cmd === 'secret-tool') {
        return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
      }
      assert.equal(cmd, 'python3');
      return { status: 0, stdout: primaryStdout, stderr: '' };
    }
  });
  const primaryInspected = primaryVault.inspectActive();
  assert.equal(primaryInspected.exists, true);
  assert.equal(primaryInspected.email, 'syspy701@example.com');
  assert.deepEqual(primaryCalls.map(c => c.cmd), ['secret-tool', 'python3']);
  assert.equal(primaryStdout.every(byte => byte === 0), true);

  const doubleFailCalls = [];
  const doubleFailVault = createCredentialVault({
    platform: 'linux',
    wsl: false,
    home,
    env: {},
    runSpawn(cmd) {
      doubleFailCalls.push(cmd);
      if (cmd === 'secret-tool') {
        return { status: 1, stdout: Buffer.alloc(0), stderr: ISSUE_701_CHARSET_STDERR };
      }
      return { status: 4, stdout: Buffer.alloc(0), stderr: '' };
    }
  });
  assert.deepEqual(doubleFailVault.inspectActive(), { exists: false, hash: '' });
  assert.deepEqual(doubleFailCalls, ['secret-tool', 'python3', '/usr/bin/python3']);
});
