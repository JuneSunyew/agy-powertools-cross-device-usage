import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  validateRelaunchJob,
  parseTasklistPids,
  parseCredentialWriterEntries,
  parseCredentialWriterPids,
  listWindowsImagePids,
  listWindowsCredentialWriters,
  verifiedSwitchProfileDir,
  buildCleanTargetEnv,
  resolveWindowsUserIdentity,
  resolveElevationNodePath,
  elevateWindowsRelaunchWorker,
  runRelaunchJob,
  runRelaunchWorkerCli
} from '../scripts/relaunch-worker.mjs';
import {
  configureLaunchers,
  inspectWindowsShortcutBytes,
  waitForRelaunchAck,
  recordRelaunchBlocked,
  verifyRelaunchStarted,
  maybeAutoRelaunchProxy,
  recordProxyReady,
  recordDebugPortReady
} from '../lib/launcher.mjs';

test('validateRelaunchJob enforces strict allowlists to prevent LOLBin abuse', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-validate-'));
  try {
    const jobDir = join(root, 'data');
    mkdirSync(jobDir, { recursive: true });
    const target = join(root, 'Antigravity.exe');
    const badExe = join(root, 'cmd.exe');
    writeFileSync(target, '');
    writeFileSync(badExe, '');
    const jobPath = join(jobDir, 'relaunch-job.json');
    const ackPath = join(jobDir, 'relaunch-ack.json');
    const logPath = join(jobDir, 'relaunch-antigravity.log');
    const now = 1_750_000_000_000;

    const validJob = {
      format: 1,
      nonce: '01234567-89ab-cdef-0123-456789abcdef',
      requestedAt: now - 1000,
      target,
      args: [
        '--remote-debugging-port=0',
        '--proxy-server=socks5://127.0.0.1:7897',
        '--proxy-bypass-list=localhost;127.0.0.1;[::1];192.168.0.0/16'
      ],
      proxyEnabled: true,
      forceHttp1: true,
      proxyEnv: {
        HTTP_PROXY: 'socks5h://user:p%40ss@127.0.0.1:7897',
        HTTPS_PROXY: 'socks5h://user:p%40ss@127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1,::1,192.168.0.0/16',
        AGY_POWERTOOLS_PROXY_SPEC: 'socks5h://user:p%40ss@127.0.0.1:7897|localhost,127.0.0.1,::1|h1',
        GODEBUG: 'http2client=0'
      },
      onboardingSync: {
        email: 'alice@example.com',
        isGcpTos: true,
        appStoragePath: join(root, 'app_storage.json')
      },
      ackPath,
      logPath
    };

    assert.equal(validateRelaunchJob(validJob, { jobPath, now: () => now }).valid, true);

    // Reject bad format & nonce
    assert.equal(validateRelaunchJob({ ...validJob, format: 2 }, { jobPath, now: () => now }).valid, false);
    assert.equal(validateRelaunchJob({ ...validJob, nonce: 'too-short' }, { jobPath, now: () => now }).valid, false);
    assert.equal(validateRelaunchJob({ ...validJob, nonce: '0123456789abcdef;calc' }, { jobPath, now: () => now }).valid, false);

    // Reject expired or far-future requestedAt (> 60s TTL)
    assert.equal(validateRelaunchJob({ ...validJob, requestedAt: now - 61_000 }, { jobPath, now: () => now }).reason, 'expired-job');
    assert.equal(validateRelaunchJob({ ...validJob, requestedAt: now + 61_000 }, { jobPath, now: () => now }).reason, 'expired-job');

    // Reject non-Antigravity.exe targets and missing targets (even if JSON attempts to inject allowAnyTargetForTest)
    assert.equal(validateRelaunchJob({ ...validJob, target: badExe, allowAnyTargetForTest: true }, { jobPath, now: () => now }).reason, 'disallowed-target');
    assert.equal(validateRelaunchJob({ ...validJob, target: join(root, 'missing', 'Antigravity.exe') }, { jobPath, now: () => now }).reason, 'target-not-found');

    // Reject disallowed args & shell injection attempts
    for (const badArg of [
      '--remote-debugging-port=9222',
      '--eval=process.exit()',
      '--proxy-server=http://127.0.0.1:8080;calc.exe',
      '--proxy-bypass-list=localhost&calc',
      '-c'
    ]) {
      assert.equal(validateRelaunchJob({ ...validJob, args: [badArg] }, { jobPath, now: () => now }).reason, 'disallowed-arg');
    }

    // Reject disallowed env vars and non-allowlisted GODEBUG values
    assert.equal(validateRelaunchJob({ ...validJob, proxyEnv: { PATH: 'C:\\evil' } }, { jobPath, now: () => now }).reason, 'disallowed-env-key');
    assert.equal(validateRelaunchJob({ ...validJob, proxyEnv: { NODE_OPTIONS: '--require=x' } }, { jobPath, now: () => now }).reason, 'disallowed-env-key');
    assert.equal(validateRelaunchJob({ ...validJob, proxyEnv: { GODEBUG: 'gctrace=1' } }, { jobPath, now: () => now }).reason, 'disallowed-godebug');

    // Reject path-traversal ackPath / logPath and non-app_storage.json onboardingSync
    assert.equal(validateRelaunchJob({ ...validJob, ackPath: join(root, 'escape-ack.json') }, { jobPath, now: () => now }).reason, 'ack-path-traversal');
    assert.equal(validateRelaunchJob({ ...validJob, ackPath: join(jobDir, '..', 'escape.json') }, { jobPath, now: () => now }).reason, 'ack-path-traversal');
    assert.equal(validateRelaunchJob({ ...validJob, logPath: join(root, 'escape.log') }, { jobPath, now: () => now }).reason, 'log-path-traversal');
    assert.equal(validateRelaunchJob({
      ...validJob,
      onboardingSync: { email: 'alice@example.com', isGcpTos: true, appStoragePath: join(root, 'other.json') }
    }, { jobPath, now: () => now }).reason, 'invalid-onboarding-storage');

    // Accept valid credentialSwitch & clearScopePath and reject unsafe/secret variants (Issue #97)
    assert.equal(validateRelaunchJob({
      ...validJob,
      credentialSwitch: { accountId: 'acct-123_ab', expectedEmail: 'alice@example.com' },
      clearScopePath: join(root, 'Antigravity', 'credential-user-scope')
    }, { jobPath, now: () => now }).valid, true);
    assert.equal(validateRelaunchJob({
      ...validJob,
      credentialSwitch: { accountId: '../evil', expectedEmail: 'bob@example.com' }
    }, { jobPath, now: () => now }).reason, 'invalid-credential-switch-account');
    assert.equal(validateRelaunchJob({
      ...validJob,
      credentialSwitch: { accountId: 'acct-1', expectedEmail: 'not-an-email' }
    }, { jobPath, now: () => now }).reason, 'invalid-credential-switch-email');
    assert.equal(validateRelaunchJob({
      ...validJob,
      credentialSwitch: { accountId: 'acct-1', expectedEmail: 'bob@example.com', refreshToken: 'secret' }
    }, { jobPath, now: () => now }).reason, 'invalid-credential-switch');
    assert.equal(validateRelaunchJob({
      ...validJob,
      clearScopePath: join(root, 'other-file')
    }, { jobPath, now: () => now }).reason, 'invalid-clear-scope-path');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseTasklistPids excludes self/parent PIDs, buildCleanTargetEnv scrubs runtime vars, and runRelaunchJob escalates lingering PIDs safely', async () => {
  const sampleCsv = [
    `"Antigravity.exe","${process.pid}","Console","1","120,000 K"`,
    `"Antigravity.exe","${process.ppid}","Console","1","80,000 K"`,
    '"Antigravity.exe","41001","Console","1","220,000 K"',
    '"Antigravity.exe","41002","Console","1","90,000 K"',
    '"node.exe","41003","Console","1","40,000 K"',
    'INFO: No tasks are running which match the specified criteria.'
  ].join('\r\n');
  const parsed = parseTasklistPids(sampleCsv, { excludePids: new Set([process.pid, process.ppid]) });
  assert.deepEqual(parsed, [41001, 41002]);
  assert.deepEqual(parseTasklistPids('信息: 没有运行的任务匹配指定标准。'), []);

  // Env scrubbing + proxy apply/clear/preserve semantics
  const dirtyBase = {
    PATH: 'C:\\Windows',
    ELECTRON_RUN_AS_NODE: '1',
    AGY_RELAUNCH_FROM_CMD: '1',
    AGY_RELAUNCH_DETACH_SELF: '1',
    NODE_OPTIONS: '--inspect',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
    ANTIGRAVITY_CSRF_TOKEN: 'tok',
    ANTIGRAVITY_AGENTAPI_EXE: 'C:\\ls.exe',
    ANTIGRAVITY_SIDECAR_TOKEN: 'secret',
    Http_Proxy: 'http://stale-mixed:9999',
    HTTP_PROXY: 'http://corp:8080',
    Godebug: 'http2client=0',
    GODEBUG: 'http2client=0'
  };
  const withProxy = buildCleanTargetEnv(dirtyBase, {
    proxyEnabled: true,
    forceHttp1: false,
    proxyEnv: { HTTP_PROXY: 'http://127.0.0.1:7897', AGY_POWERTOOLS_PROXY_SPEC: 'spec' }
  });
  assert.equal(withProxy.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(withProxy.AGY_RELAUNCH_FROM_CMD, undefined);
  assert.equal(withProxy.AGY_RELAUNCH_DETACH_SELF, undefined);
  assert.equal(withProxy.NODE_OPTIONS, undefined);
  assert.equal(withProxy.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(withProxy.ANTIGRAVITY_SIDECAR_TOKEN, undefined);
  assert.equal(withProxy.Http_Proxy, undefined);
  assert.equal(withProxy.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(withProxy.Godebug, undefined);
  assert.equal(withProxy.GODEBUG, undefined);

  // Disabled proxy clears plugin-managed proxy vars when AGY_POWERTOOLS_PROXY_SPEC is present
  const cleared = buildCleanTargetEnv({ ...dirtyBase, AGY_POWERTOOLS_PROXY_SPEC: 'spec' }, { proxyEnabled: false });
  assert.equal(cleared.HTTP_PROXY, undefined);
  assert.equal(cleared.AGY_POWERTOOLS_PROXY_SPEC, undefined);
  assert.equal(cleared.GODEBUG, undefined);

  // Disabled proxy preserves user's own system proxy when AGY_POWERTOOLS_PROXY_SPEC is absent
  const preserved = buildCleanTargetEnv(dirtyBase, { proxyEnabled: false });
  assert.equal(preserved.HTTP_PROXY, 'http://corp:8080');

  // Escalation test: self/ppid excluded, lingering PID escalated from gracefulClosePid to forceKillPid
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-kill-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, '');
    const jobPath = join(root, 'relaunch-job.json');
    const ackPath = join(root, 'relaunch-ack.json');
    const logPath = join(root, 'relaunch-antigravity.log');
    const nonce = '11111111-2222-3333-4444-555555555555';
    writeFileSync(jobPath, JSON.stringify({
      format: 1,
      nonce,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      ackPath,
      logPath
    }));

    let phase = 'initial';
    const gracefulCalls = [];
    const forceCalls = [];
    const spawnedCalls = [];
    const res = await runRelaunchJob(jobPath, {
      listTargetPids: () => {
        if (phase === 'initial') return [process.pid, process.ppid, 55001, 55002];
        if (phase === 'after-graceful') return [process.pid, 55002];
        if (phase === 'after-force') return [process.pid];
        return [55999];
      },
      gracefulClosePid: pid => {
        gracefulCalls.push(pid);
        phase = 'after-graceful';
      },
      forceKillPid: pid => {
        forceCalls.push(pid);
        phase = 'after-force';
      },
      spawnProcess: (cmd, args, opts) => {
        spawnedCalls.push({ cmd, args, opts });
        phase = 'spawned';
        return { pid: process.pid, on() {}, unref() {} };
      },
      settleMs: 10,
      gracefulTimeoutMs: 60,
      forceTimeoutMs: 60,
      postExitSettleMs: 10,
      verifyDelayMs: 10,
      pollMs: 15
    });

    assert.equal(res.ok, true);
    assert.deepEqual(gracefulCalls, [55001, 55002]);
    assert.deepEqual(forceCalls, [55002]);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0].opts.detached, true);
    assert.equal(spawnedCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnedCalls[0].opts.windowsHide, false);
    assert.equal(existsSync(jobPath), false);
    const ack = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(ack.nonce, nonce);
    assert.equal(ack.state, 'launched');
    assert.equal(ack.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows relaunch CLI started by cmd detaches itself and exits before running inline', async t => {
  const scriptPath = resolve('scripts/relaunch-worker.mjs');
  const jobPath = resolve('relaunch-job.json');
  const env = { AGY_RELAUNCH_FROM_CMD: '1', ELECTRON_RUN_AS_NODE: '1' };
  const unref = t.mock.fn();
  const spawnProcess = t.mock.fn(() => ({ pid: 1234, unref }));
  const runJob = t.mock.fn();
  const exitProcess = t.mock.fn();

  await runRelaunchWorkerCli(scriptPath, {
    jobPath, platform: 'win32', env, execPath: process.execPath, spawnProcess, runJob, exitProcess
  });

  assert.deepEqual(spawnProcess.mock.calls.map(call => call.arguments), [
    [process.execPath, [scriptPath, jobPath], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ELECTRON_RUN_AS_NODE: '1' }
    }]
  ]);
  assert.equal(env.AGY_RELAUNCH_FROM_CMD, '1');
  assert.equal(unref.mock.callCount(), 1);
  assert.deepEqual(exitProcess.mock.calls.map(call => call.arguments), [[0]]);
  assert.equal(runJob.mock.callCount(), 0);
});

test('relaunch CLI runs inline when the cmd marker, Windows platform, or job path is absent', async t => {
  const scriptPath = resolve('scripts/relaunch-worker.mjs');
  const jobPath = resolve('relaunch-job.json');
  const cmdEnv = { AGY_RELAUNCH_FROM_CMD: '1' };
  const spawnProcess = t.mock.fn();
  const exitProcess = t.mock.fn();
  const runJob = t.mock.fn(async path => ({ ok: Boolean(path) }));
  for (const options of [
    { platform: 'win32', env: {}, jobPath },
    { platform: 'linux', env: cmdEnv, jobPath },
    { platform: 'win32', env: cmdEnv, jobPath: '' }
  ]) {
    assert.equal(await runRelaunchWorkerCli(scriptPath, { ...options, spawnProcess, runJob, exitProcess }), options.jobPath ? 0 : 1);
  }
  assert.deepEqual(runJob.mock.calls.map(call => call.arguments), [[jobPath], [jobPath], ['']]);
  assert.equal(spawnProcess.mock.callCount(), 0);
  assert.equal(exitProcess.mock.callCount(), 0);
});

test('Windows relaunch CLI falls back inline when the detached spawn throws or returns no PID', async t => {
  const scriptPath = resolve('scripts/relaunch-worker.mjs');
  const jobPath = resolve('relaunch-job.json');
  const failedChild = new EventEmitter();
  const spawnProcess = t.mock.fn(() => { throw new Error('spawn failed'); });
  const runJob = t.mock.fn(async () => ({ ok: true }));
  const exitProcess = t.mock.fn();
  const options = { platform: 'win32', env: { AGY_RELAUNCH_FROM_CMD: '1' }, jobPath, runJob, exitProcess };

  assert.equal(await runRelaunchWorkerCli(scriptPath, { ...options, spawnProcess }), 0);
  assert.equal(spawnProcess.mock.callCount(), 1);
  assert.equal(await runRelaunchWorkerCli(scriptPath, { ...options, spawnProcess: () => failedChild }), 0);
  assert.equal(failedChild.emit('error', new Error('spawn ENOENT')), true);
  assert.deepEqual(runJob.mock.calls.map(call => call.arguments), [[jobPath], [jobPath]]);
  assert.equal(exitProcess.mock.callCount(), 0);
});

test('Windows relaunch CLI with AGY_RELAUNCH_DETACH_SELF double-forks to survive Antigravity 2.38+ taskkill /T /F (Issue #399)', async t => {
  const scriptPath = resolve('scripts/relaunch-worker.mjs');
  const jobPath = resolve('relaunch-job.json');
  const env = { AGY_RELAUNCH_DETACH_SELF: '1', ELECTRON_RUN_AS_NODE: '1' };
  const unref = t.mock.fn();
  const spawnProcess = t.mock.fn(() => ({ pid: 5678, unref }));
  const runJob = t.mock.fn();
  const exitProcess = t.mock.fn();

  await runRelaunchWorkerCli(scriptPath, {
    jobPath, platform: 'win32', env, execPath: process.execPath, spawnProcess, runJob, exitProcess
  });

  assert.deepEqual(spawnProcess.mock.calls.map(call => call.arguments), [
    [process.execPath, [scriptPath, jobPath], {
      detached: true, stdio: 'ignore', windowsHide: true, env: { ELECTRON_RUN_AS_NODE: '1' }
    }]
  ]);
  assert.equal(unref.mock.callCount(), 1);
  assert.deepEqual(exitProcess.mock.calls.map(call => call.arguments), [[0]]);
  assert.equal(runJob.mock.callCount(), 0);
});

test('live Windows double-forked relaunch grandchild survives ancestor taskkill /T /F (Issue #399)', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-win-399-'));
  let grandchildPid = 0;
  try {
    const pidFile = join(root, 'grandchild.pid');
    const doneFile = join(root, 'grandchild.done');
    const workerStub = join(root, 'worker-stub.mjs');
    const workerUrl = new URL('../lib/relaunch-worker.mjs', import.meta.url).href;
    writeFileSync(workerStub, `
      import { writeFileSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      import { runRelaunchWorkerCli } from ${JSON.stringify(workerUrl)};
      await runRelaunchWorkerCli(fileURLToPath(import.meta.url), {
        jobPath: ${JSON.stringify(pidFile)},
        runJob: async () => {
          writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
          await new Promise(r => setTimeout(r, 900));
          writeFileSync(${JSON.stringify(doneFile)}, 'survived');
          return { ok: true };
        }
      });
    `);
    const ancestor = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, [${JSON.stringify(workerStub)}, ${JSON.stringify(pidFile)}], {
        detached: true, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, AGY_RELAUNCH_DETACH_SELF: '1' }
      });
      child.unref();
      setInterval(() => {}, 1000);
    `], { stdio: 'ignore', windowsHide: true });
    try {
      const deadline = Date.now() + 6000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 40));
      }
      assert.equal(existsSync(pidFile), true, 'grandchild should start and write its pid');
      grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      // Wait briefly so intermediate child finishes exiting, then kill ancestor tree exactly like Antigravity 2.38.0
      await new Promise(r => setTimeout(r, 150));
      spawnSync('taskkill', ['/PID', String(ancestor.pid), '/T', '/F'], { windowsHide: true });
      const doneDeadline = Date.now() + 6000;
      while (!existsSync(doneFile) && Date.now() < doneDeadline) {
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(existsSync(doneFile), true, 'double-forked grandchild must survive ancestor taskkill /T /F');
      assert.equal(readFileSync(doneFile, 'utf8'), 'survived');
    } finally {
      try { process.kill(ancestor.pid); } catch {}
      if (grandchildPid) try { process.kill(grandchildPid); } catch {}
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the relaunch batch file sets the cmd marker before selecting a worker runtime', () => {
  const cmd = readFileSync(new URL('../scripts/relaunch-antigravity.cmd', import.meta.url), 'utf8');
  assert.match(cmd, /^set "AGY_RELAUNCH_FROM_CMD=1"\r?\nwhere node\.exe/m);
});

test('live Windows relaunch-worker spawns detached target with zero ConPTY leak, verbatim proxy args, env scrubbing, atomic onboarding sync, and intact static scripts', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-live-win-'));
  let detachedPid = null;
  try {
    const workerFile = resolve('scripts/relaunch-worker.mjs');
    const cmdFile = resolve('scripts/relaunch-antigravity.cmd');
    const vbsFile = resolve('scripts/relaunch-antigravity.vbs');
    assert.equal(existsSync(workerFile), true);
    assert.equal(existsSync(cmdFile), true);
    assert.equal(existsSync(vbsFile), false);

    // Verify static .cmd has zero PowerShell, zero VBScript/WScript, and zero hidden/bypass flags
    const cmdContent = readFileSync(cmdFile, 'utf8');
    assert.equal(/powershell/i.test(cmdContent), false);
    assert.equal(/WindowStyle|ExecutionPolicy|WScript|\.vbs/i.test(cmdContent), false);
    assert.ok(cmdContent.includes('relaunch-worker.mjs'));

    const jobDir = join(root, 'data');
    mkdirSync(jobDir, { recursive: true });
    const appStoragePath = join(root, 'app_storage.json');
    writeFileSync(appStoragePath, JSON.stringify({
      'agy.onboarding.lastLoginUsername': 'old@example.com',
      'agy.onboarding.lastLoginIsGcpTos': 'false',
      unrelated: 42
    }), 'utf8');

    const reportPath = join(root, 'target-report.json');
    const fakeTargetScript = join(root, 'fake-target.cjs');
    writeFileSync(fakeTargetScript, [
      "const fs = require('fs');",
      "console.log('SHOULD_NOT_LEAK_TO_PARENT');",
      `fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({`,
      "  pid: process.pid,",
      "  ppid: process.ppid,",
      "  argv: process.argv.slice(2),",
      "  httpProxy: process.env.HTTP_PROXY || null,",
      "  httpsProxy: process.env.HTTPS_PROXY || null,",
      "  noProxy: process.env.NO_PROXY || null,",
      "  godebug: process.env.GODEBUG || null,",
      "  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE || null,",
      "  nodeOptions: process.env.NODE_OPTIONS || null,",
      "  sidecarToken: process.env.ANTIGRAVITY_SIDECAR_TOKEN || null",
      "}));",
      "setTimeout(() => {}, 2500);"
    ].join('\n'), 'utf8');

    const jobPath = join(jobDir, 'relaunch-job.json');
    const ackPath = join(jobDir, 'relaunch-ack.json');
    const logPath = join(jobDir, 'relaunch-antigravity.log');
    const nonce = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    writeFileSync(jobPath, JSON.stringify({
      format: 1,
      nonce,
      requestedAt: Date.now(),
      target: process.execPath,
      args: [
        '--remote-debugging-port=0',
        '--proxy-server=http://127.0.0.1:7897',
        '--proxy-bypass-list=localhost;127.0.0.1;[::1];192.168.0.0/16'
      ],
      proxyEnabled: true,
      forceHttp1: true,
      proxyEnv: {
        HTTP_PROXY: 'http://user:p%40ss@127.0.0.1:7897',
        HTTPS_PROXY: 'http://user:p%40ss@127.0.0.1:7897',
        ALL_PROXY: 'http://user:p%40ss@127.0.0.1:7897',
        http_proxy: 'http://user:p%40ss@127.0.0.1:7897',
        https_proxy: 'http://user:p%40ss@127.0.0.1:7897',
        all_proxy: 'http://user:p%40ss@127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1,::1,192.168.0.0/16',
        no_proxy: 'localhost,127.0.0.1,::1,192.168.0.0/16',
        AGY_POWERTOOLS_PROXY_SPEC: 'http://user:p%40ss@127.0.0.1:7897|localhost,127.0.0.1,::1,192.168.0.0/16|h1',
        GODEBUG: 'http2client=0'
      },
      onboardingSync: {
        email: 'bob@example.com',
        isGcpTos: true,
        appStoragePath
      },
      ackPath,
      logPath
    }), 'utf8');

    const runnerScript = join(root, 'run-worker.mjs');
    writeFileSync(runnerScript, [
      `import { runRelaunchJob } from ${JSON.stringify(pathToFileURL(workerFile).href)};`,
      `const res = await runRelaunchJob(${JSON.stringify(jobPath)}, {`,
      '  allowAnyTargetForTest: true,',
      `  leadingArgsForTest: [${JSON.stringify(fakeTargetScript)}],`,
      '  listTargetPids: () => [],',
      '  settleMs: 60,',
      '  postExitSettleMs: 40,',
      '  verifyDelayMs: 250',
      '});',
      'if (!res.ok) process.exit(1);'
    ].join('\n'), 'utf8');

    const live = await new Promise((resolvePromise, rejectPromise) => {
      const t0 = Date.now();
      const child = spawn(process.execPath, [runnerScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          ANTIGRAVITY_SIDECAR_TOKEN: 'must-be-scrubbed'
        }
      });
      let out = '', err = '', exitedAt = 0;
      child.stdout.on('data', chunk => { out += chunk.toString(); });
      child.stderr.on('data', chunk => { err += chunk.toString(); });
      child.on('error', rejectPromise);
      child.on('exit', () => { exitedAt = Date.now() - t0; });
      child.on('close', code => resolvePromise({ code, exitedAt, closedAt: Date.now() - t0, out, err }));
    });

    assert.equal(live.code, 0, `worker failed: ${live.err}`);
    assert.equal(live.out.includes('SHOULD_NOT_LEAK_TO_PARENT'), false);
    assert.ok(live.closedAt - live.exitedAt < 400, `Parent stdout pipe stayed open ${live.closedAt - live.exitedAt}ms after worker exit`);

    for (let i = 0; i < 30 && !existsSync(reportPath); i++) {
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(existsSync(reportPath), true);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    detachedPid = report.pid;

    assert.deepEqual(report.argv, [
      '--remote-debugging-port=0',
      '--proxy-server=http://127.0.0.1:7897',
      '--proxy-bypass-list=localhost;127.0.0.1;[::1];192.168.0.0/16'
    ]);
    assert.equal(report.httpProxy, 'http://user:p%40ss@127.0.0.1:7897');
    assert.equal(report.httpsProxy, 'http://user:p%40ss@127.0.0.1:7897');
    assert.equal(report.noProxy, 'localhost,127.0.0.1,::1,192.168.0.0/16');
    assert.equal(report.godebug, 'http2client=0');
    assert.equal(report.electronRunAsNode, null);
    assert.equal(report.nodeOptions, null);
    assert.equal(report.sidecarToken, null);

    // Atomic app_storage.json onboarding sync succeeded
    const syncedStorage = JSON.parse(readFileSync(appStoragePath, 'utf8'));
    assert.equal(syncedStorage['agy.onboarding.lastLoginUsername'], 'bob@example.com');
    assert.equal(syncedStorage['agy.onboarding.lastLoginIsGcpTos'], 'true');
    assert.equal(syncedStorage.unrelated, 42);

    // ACK JSON valid & job JSON cleaned while static scripts stay intact
    const ack = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(ack.nonce, nonce);
    assert.equal(ack.state, 'launched');
    assert.equal(ack.ok, true);
    assert.equal(ack.childPid, report.pid);
    assert.equal(existsSync(jobPath), false);
    assert.equal(existsSync(workerFile), true);
    assert.equal(existsSync(cmdFile), true);
  } finally {
    if (detachedPid) {
      try { process.kill(detachedPid); } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyRelaunchStarted confirms valid ACK, fails closed on timeout with lastRelaunchBlockedAt, and pauses auto-relaunch until cleared', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ack-verify-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const ackPath = join(dataDir, 'relaunch-ack.json');
    const jobPath = join(dataDir, 'relaunch-job.json');
    const nonce = 'abcdef01-2345-6789-abcd-ef0123456789';

    // 1. Confirmed when ACK appears asynchronously with matching nonce
    writeFileSync(jobPath, '{"format":1}');
    setTimeout(() => {
      writeFileSync(ackPath, JSON.stringify({ nonce, pid: 99123, state: 'ready', at: Date.now() }));
    }, 40);
    const okRes = await verifyRelaunchStarted(
      { scheduled: true, jobPath, ackPath, nonce, target: 'C:\\Antigravity.exe' },
      { dataDir, timeoutMs: 800, pollIntervalMs: 25 }
    );
    assert.equal(okRes.scheduled, true);
    assert.equal(okRes.confirmed, true);
    assert.equal(okRes.manualRestartRequired, false);
    assert.equal(okRes.workerPid, 99123);

    // 2. Mismatched nonce or missing ACK times out -> deletes stale job JSON, clears lastRelaunchAt, records lastRelaunchBlockedAt, returns manualRestartRequired
    writeFileSync(join(dataDir, 'relaunch-state.json'), JSON.stringify({ lastRelaunchAt: 1_759_999_999_000 }));
    writeFileSync(jobPath, JSON.stringify({ format: 1, nonce }));
    writeFileSync(ackPath, JSON.stringify({ nonce: 'wrong-nonce-value-1234', pid: 111 }));
    const blockedNow = 1_760_000_000_000;
    const blockedRes = await verifyRelaunchStarted(
      { scheduled: true, jobPath, ackPath, nonce, target: 'C:\\Antigravity.exe' },
      { dataDir, timeoutMs: 90, pollIntervalMs: 20, now: blockedNow }
    );
    assert.equal(blockedRes.scheduled, false);
    assert.equal(blockedRes.confirmed, false);
    assert.equal(blockedRes.manualRestartRequired, true);
    assert.equal(blockedRes.reason, 'relaunch-blocked');
    assert.equal(existsSync(jobPath), false);
    const savedState = JSON.parse(readFileSync(join(dataDir, 'relaunch-state.json'), 'utf8'));
    assert.equal(savedState.lastRelaunchBlockedAt, blockedNow);
    assert.equal(savedState.lastRelaunchAt, 0);

    // 3. maybeAutoRelaunchProxy respects lastRelaunchBlockedAt for 24h and resumes once cleared by recordProxyReady / recordDebugPortReady
    const fakeExe = join(root, 'Programs', 'antigravity', 'Antigravity.exe');
    mkdirSync(join(root, 'Programs', 'antigravity'), { recursive: true });
    writeFileSync(fakeExe, '');
    const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42001', LOCALAPPDATA: root };
    let relaunchCalls = 0;
    const skipped = await maybeAutoRelaunchProxy({
      dataDir,
      home: root,
      platform: 'win32',
      env,
      enabled: true,
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897',
      runtimeProxyReason: 'not-applied',
      now: blockedNow + 3600_000,
      checkPort: async () => ({ ok: true }),
      relaunch: () => { relaunchCalls++; return { scheduled: true }; }
    });
    assert.equal(skipped.relaunched, false);
    assert.equal(skipped.reason, 'relaunch-blocked');
    assert.equal(relaunchCalls, 0);

    // recordProxyReady clears lastRelaunchBlockedAt
    recordProxyReady({ dataDir });
    const afterReady = await maybeAutoRelaunchProxy({
      dataDir,
      home: root,
      platform: 'win32',
      env,
      enabled: true,
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897',
      runtimeProxyReason: 'not-applied',
      now: blockedNow + 3700_000,
      checkPort: async () => ({ ok: true }),
      relaunch: () => { relaunchCalls++; return { scheduled: true }; }
    });
    assert.equal(afterReady.relaunched, true);
    assert.equal(relaunchCalls, 1);

    // recordDebugPortReady also clears lastRelaunchBlockedAt
    recordRelaunchBlocked({ dataDir, now: blockedNow + 4000_000 });
    recordDebugPortReady({ dataDir });
    const clearedState = JSON.parse(readFileSync(join(dataDir, 'relaunch-state.json'), 'utf8'));
    assert.equal(clearedState.lastRelaunchBlockedAt, 0);

    // Direct waitForRelaunchAck returns null immediately when inputs missing
    assert.equal(await waitForRelaunchAck({}), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pure-Node .lnk pre-filter skips PowerShell completely for already-patched or unrelated shortcuts', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-lnk-prefilter-'));
  try {
    const home = join(root, 'home');
    const dataDir = join(root, 'data');
    const desktop = join(home, 'Desktop');
    mkdirSync(desktop, { recursive: true });

    // 1. Unrelated app shortcut + already-patched Antigravity shortcuts (UTF-16LE even-aligned, odd-aligned, and ASCII)
    const otherLnk = join(desktop, 'OtherApp.lnk');
    const patchedEvenLnk = join(desktop, 'Antigravity.lnk');
    const patchedOddLnk = join(desktop, 'CustomName.lnk');
    writeFileSync(otherLnk, Buffer.from('C:\\Program Files\\Other\\Other.exe', 'utf16le'));
    writeFileSync(patchedEvenLnk, Buffer.concat([
      Buffer.from('L\0\0\0', 'latin1'),
      Buffer.from('C:\\Apps\\Antigravity.exe', 'utf16le'),
      Buffer.from(' --remote-debugging-port=0', 'utf16le')
    ]));
    // Single-byte prefix forces odd byte alignment for UTF-16LE tokens
    writeFileSync(patchedOddLnk, Buffer.concat([
      Buffer.from([0x4c]),
      Buffer.from('C:\\Apps\\Antigravity.exe', 'utf16le'),
      Buffer.from('--remote-debugging-port=9222', 'utf16le')
    ]));

    assert.equal(inspectWindowsShortcutBytes(otherLnk).isAntigravity, false);
    assert.equal(inspectWindowsShortcutBytes(patchedEvenLnk).isAntigravity, true);
    assert.equal(inspectWindowsShortcutBytes(patchedEvenLnk).hasDebugFlag, true);
    assert.equal(inspectWindowsShortcutBytes(patchedOddLnk).isAntigravity, true);
    assert.equal(inspectWindowsShortcutBytes(patchedOddLnk).hasDebugFlag, true);

    const psCalls = [];
    const res1 = configureLaunchers({
      home,
      dataDir,
      platform: 'win32',
      sandbox: true,
      runPowerShell(script, psEnv) {
        psCalls.push({ script, list: JSON.parse(psEnv.AGY_LNK_LIST || '[]') });
        return '[]';
      }
    });
    assert.deepEqual(res1.updated, []);
    assert.equal(psCalls.length, 0);

    // 2. Add one unpatched Antigravity shortcut (renamed, detected by target bytes) -> ONLY that shortcut is sent to PowerShell
    const unpatchedLnk = join(desktop, 'MyEditor.lnk');
    writeFileSync(unpatchedLnk, Buffer.from('C:\\Apps\\Antigravity.exe', 'utf16le'));
    const res2 = configureLaunchers({
      home,
      dataDir,
      platform: 'win32',
      sandbox: true,
      runPowerShell(script, psEnv) {
        const list = JSON.parse(psEnv.AGY_LNK_LIST || '[]');
        psCalls.push({ script, list });
        return JSON.stringify(list);
      }
    });
    assert.equal(psCalls.length, 1);
    assert.deepEqual(psCalls[0].list, [unpatchedLnk]);
    assert.deepEqual(res2.updated, [unpatchedLnk]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('relaunch-worker stops sibling language_server.exe, runs post-exit credentialSwitch & clearScopePath, and fails closed on elevated processes or restore failure (Issue #97)', async () => {
  const lsCsv = [
    '"language_server.exe","61001","Console","1","50,000 K"',
    '"Antigravity.exe","61002","Console","1","100,000 K"'
  ].join('\r\n');
  assert.deepEqual(parseTasklistPids(lsCsv, { imageNames: ['language_server.exe'] }), [61001]);

  // P1 #4: listWindowsImagePids scopes tasklist to current USERNAME and falls back only on non-zero/empty failure
  const tasklistCalls = [];
  const scopedPids = listWindowsImagePids('language_server.exe', {
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      tasklistCalls.push(args);
      return { status: 0, stdout: '"language_server.exe","62001","Console","1","40,000 K"\r\n' };
    }
  });
  assert.deepEqual(scopedPids, [62001]);
  assert.equal(tasklistCalls.length, 1);
  assert.ok(tasklistCalls[0].includes('USERNAME eq Alice.Dev'));

  const noMatchCalls = [];
  const noMatchPids = listWindowsImagePids('language_server.exe', {
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      noMatchCalls.push(args);
      return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
    }
  });
  assert.deepEqual(noMatchPids, []);
  assert.equal(noMatchCalls.length, 1, 'status=0 non-empty no-tasks output must NOT fall back to other users');

  const fallbackCalls = [];
  const fallbackPids = listWindowsImagePids('Antigravity.exe', {
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      fallbackCalls.push(args);
      if (args.includes('USERNAME eq Alice.Dev')) return { status: 1, stdout: '' };
      return { status: 0, stdout: '"Antigravity.exe","63001","Console","1","90,000 K"\r\n' };
    }
  });
  assert.deepEqual(fallbackPids, [63001]);
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[1].some(a => a.startsWith('USERNAME eq')), false);

  const root = mkdtempSync(join(tmpdir(), 'agy-worker-97-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, '');

    // 1. Happy path: Antigravity.exe + language_server.exe exit -> credentialSwitch runs -> clearScopePath deleted -> spawn
    const jobPath1 = join(root, 'job1.json');
    const ackPath1 = join(root, 'ack1.json');
    const logPath1 = join(root, 'log1.log');
    const scopePath1 = join(root, 'credential-user-scope');
    writeFileSync(scopePath1, 'stale-scope');
    const nonce1 = '12345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath1, JSON.stringify({
      format: 1,
      nonce: nonce1,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      clearScopePath: scopePath1,
      ackPath: ackPath1,
      logPath: logPath1
    }));

    const events = [];
    let appAlive = true;
    let lsAlive = true;
    const res1 = await runRelaunchJob(jobPath1, {
      listTargetPids: () => (appAlive ? [71001] : []),
      listLanguageServerPids: () => (lsAlive ? [72001] : []),
      gracefulClosePid: pid => {
        events.push(`graceful:${pid}`);
        if (pid === 71001) appAlive = false;
      },
      forceKillPid: pid => {
        events.push(`force:${pid}`);
        if (pid === 72001) lsAlive = false;
      },
      restoreCredential: async cs => {
        assert.equal(appAlive, false, 'Antigravity.exe must exit before credentialSwitch');
        assert.equal(lsAlive, false, 'language_server.exe must exit before credentialSwitch');
        events.push(`restore:${cs.accountId}:${cs.expectedEmail}`);
        return { ok: true };
      },
      spawnProcess: () => {
        assert.equal(existsSync(scopePath1), false, 'credential-user-scope must be deleted before spawn');
        events.push('spawn');
        return { pid: process.pid, on() {}, unref() {} };
      },
      settleMs: 5,
      gracefulTimeoutMs: 40,
      forceTimeoutMs: 40,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });
    assert.equal(res1.ok, true);
    assert.deepEqual(events, [
      'graceful:71001',
      'graceful:72001',
      'force:72001',
      'restore:acct-beta:beta@example.com',
      'spawn'
    ]);
    assert.equal(existsSync(scopePath1), false);

    // 2a. Elevated / unkillable Antigravity.exe survives force kill -> fail closed with elevated-process-running
    const jobPath2 = join(root, 'job2.json');
    const ackPath2 = join(root, 'ack2.json');
    const scopePath2 = join(root, 'sub', 'credential-user-scope');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(scopePath2, 'keep-on-abort');
    const nonce2 = '22345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath2, JSON.stringify({
      format: 1,
      nonce: nonce2,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      clearScopePath: scopePath2,
      ackPath: ackPath2
    }));

    let restoreCalled2 = 0;
    let spawnCalled2 = 0;
    const res2 = await runRelaunchJob(jobPath2, {
      listTargetPids: () => [79999],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      restoreCredential: async () => { restoreCalled2++; return { ok: true }; },
      spawnProcess: () => { spawnCalled2++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      gracefulTimeoutMs: 25,
      forceTimeoutMs: 25,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, 'elevated-process-running');
    assert.equal(restoreCalled2, 0);
    assert.equal(spawnCalled2, 0);
    assert.equal(existsSync(scopePath2), true);
    const ack2 = JSON.parse(readFileSync(ackPath2, 'utf8'));
    assert.equal(ack2.state, 'launched');
    assert.equal(ack2.ok, false);
    assert.equal(ack2.reason, 'elevated-process-running');

    // 2b. Antigravity.exe exited, only an elevated language_server.exe survived on non-account-switch relaunch -> logs warning and STILL spawns cleanly
    const jobPath2b = join(root, 'job2b.json');
    const ackPath2b = join(root, 'ack2b.json');
    const logPath2b = join(root, 'log2b.log');
    const nonce2b = '2b345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath2b, JSON.stringify({
      format: 1,
      nonce: nonce2b,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      ackPath: ackPath2b,
      logPath: logPath2b
    }));
    let spawnCalled2b = 0;
    const res2b = await runRelaunchJob(jobPath2b, {
      listTargetPids: () => [],
      listLanguageServerPids: () => [79998],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      spawnProcess: () => { spawnCalled2b++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      gracefulTimeoutMs: 25,
      forceTimeoutMs: 25,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });
    assert.equal(res2b.ok, true);
    assert.equal(spawnCalled2b, 1);
    const ack2b = JSON.parse(readFileSync(ackPath2b, 'utf8'));
    assert.equal(ack2b.ok, true);
    assert.equal(ack2b.restoreFailed, undefined);
    assert.match(readFileSync(logPath2b, 'utf8'), /warn: elevated language_server/);

    // 2c. Antigravity.exe exited, elevated language_server.exe survived during account switch -> skips restore/clearScope, STILL spawns IDE with restoreFailed: true
    const jobPath2c = join(root, 'job2c.json');
    const ackPath2c = join(root, 'ack2c.json');
    const scopePath2c = join(root, 'sub2c', 'credential-user-scope');
    mkdirSync(join(root, 'sub2c'), { recursive: true });
    writeFileSync(scopePath2c, 'keep-when-ls-stuck');
    const nonce2c = '2c345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath2c, JSON.stringify({
      format: 1,
      nonce: nonce2c,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      clearScopePath: scopePath2c,
      ackPath: ackPath2c
    }));
    let restoreCalled2c = 0;
    let spawnCalled2c = 0;
    const res2c = await runRelaunchJob(jobPath2c, {
      listTargetPids: () => [],
      listLanguageServerPids: () => [79997],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      restoreCredential: async () => { restoreCalled2c++; return { ok: true }; },
      spawnProcess: () => { spawnCalled2c++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      gracefulTimeoutMs: 25,
      forceTimeoutMs: 25,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });
    assert.equal(res2c.ok, true);
    assert.equal(res2c.restoreFailed, true);
    assert.equal(restoreCalled2c, 0);
    assert.equal(spawnCalled2c, 1);
    assert.equal(existsSync(scopePath2c), true);
    const ack2c = JSON.parse(readFileSync(ackPath2c, 'utf8'));
    assert.equal(ack2c.ok, true);
    assert.equal(ack2c.restoreFailed, true);
    assert.equal(ack2c.reason, 'elevated-process-running');

    // 3a. Restore mismatch does not switch credentials, but must reopen the desktop
    const jobPath3 = join(root, 'job3.json');
    const ackPath3 = join(root, 'ack3.json');
    const nonce3 = '32345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath3, JSON.stringify({
      format: 1,
      nonce: nonce3,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      ackPath: ackPath3
    }));
    let spawnCalled3 = 0;
    const res3 = await runRelaunchJob(jobPath3, {
      listTargetPids: () => [],
      listLanguageServerPids: () => [],
      restoreCredential: async () => ({ ok: false, mismatch: true, error: 'mismatch' }),
      spawnProcess: () => { spawnCalled3++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      postExitSettleMs: 5,
      verifyDelayMs: 5
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.restoreFailed, true);
    assert.equal(res3.reason, 'credential-mismatch');
    assert.equal(spawnCalled3, 1);
    const ack3 = JSON.parse(readFileSync(ackPath3, 'utf8'));
    assert.equal(ack3.ok, true);
    assert.equal(ack3.restoreFailed, true);
    assert.equal(ack3.reason, 'credential-mismatch');

    // 3b. credentialSwitch transient (non-mismatch) restore error -> log restore err, STILL spawn IDE so it is never stranded, write restoreFailed: true in ACK
    const jobPath3b = join(root, 'job3b.json');
    const ackPath3b = join(root, 'ack3b.json');
    const logPath3b = join(root, 'log3b.log');
    const scopePath3b = join(root, 'sub3b', 'credential-user-scope');
    mkdirSync(join(root, 'sub3b'), { recursive: true });
    writeFileSync(scopePath3b, 'keep-on-transient-err');
    const nonce3b = '3b345678-1234-1234-1234-1234567890ab';
    writeFileSync(jobPath3b, JSON.stringify({
      format: 1,
      nonce: nonce3b,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      clearScopePath: scopePath3b,
      ackPath: ackPath3b,
      logPath: logPath3b
    }));
    let spawnCalled3b = 0;
    const res3b = await runRelaunchJob(jobPath3b, {
      listTargetPids: () => [],
      listLanguageServerPids: () => [],
      restoreCredential: async () => ({ ok: false, error: 'credman transient busy' }),
      spawnProcess: () => { spawnCalled3b++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      postExitSettleMs: 5,
      verifyDelayMs: 5
    });
    assert.equal(res3b.ok, true);
    assert.equal(res3b.restoreFailed, true);
    assert.equal(spawnCalled3b, 1);
    assert.equal(existsSync(scopePath3b), true);
    const ack3b = JSON.parse(readFileSync(ackPath3b, 'utf8'));
    assert.equal(ack3b.ok, true);
    assert.equal(ack3b.restoreFailed, true);
    assert.match(readFileSync(logPath3b, 'utf8'), /restore failed: credential-switch-failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspectWindowsShortcutBytes safely scans arbitrary binary/surrogate .lnk payloads at even and odd offsets without utf16le decoding', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-lnk-bytes-'));
  try {
    // 1. Dense arbitrary binary + unpaired UTF-16 surrogates (reproduces Node 24 Windows utf16le.toLowerCase heap crash pattern)
    const noisy = Buffer.alloc(4096);
    for (let i = 0; i < noisy.length; i += 2) {
      noisy[i] = (i * 37 + 0x55) & 0xff;
      noisy[i + 1] = i % 4 === 0 ? 0xd8 : 0xdc;
    }
    const nonAgyPath = join(root, 'OpenCode.lnk');
    writeFileSync(nonAgyPath, noisy);
    const nonAgyRes = inspectWindowsShortcutBytes(nonAgyPath);
    assert.deepEqual(nonAgyRes, {
      isAntigravity: false,
      hasDebugFlag: false,
      hasDefaultDebugFlag: false,
      readable: true
    });

    // 2. Odd-byte-offset UTF-16LE tokens surrounded by unpaired surrogates
    const oddUtf16 = Buffer.concat([
      noisy.subarray(0, 129), // odd offset
      Buffer.from('AnTiGrAvItY.ExE', 'utf16le'),
      Buffer.from([0x00, 0xd8, 0xff]),
      Buffer.from('--Remote-Debugging-Port=0', 'utf16le'),
      noisy.subarray(200, 512)
    ]);
    const oddPath = join(root, 'CustomShortcut.lnk');
    writeFileSync(oddPath, oddUtf16);
    const oddRes = inspectWindowsShortcutBytes(oddPath);
    assert.deepEqual(oddRes, {
      isAntigravity: true,
      hasDebugFlag: true,
      hasDefaultDebugFlag: true,
      readable: true
    });

    // 3. Pure ASCII tokens with custom port (hasDebugFlag true, hasDefaultDebugFlag false)
    const asciiPayload = Buffer.concat([
      noisy.subarray(0, 64),
      Buffer.from('C:\\Program Files\\Antigravity\\ANTIGRAVITY.EXE --remote-debugging-port=9222', 'latin1'),
      noisy.subarray(64, 128)
    ]);
    const asciiPath = join(root, 'Launcher.lnk');
    writeFileSync(asciiPath, asciiPayload);
    const asciiRes = inspectWindowsShortcutBytes(asciiPath);
    assert.deepEqual(asciiRes, {
      isAntigravity: true,
      hasDebugFlag: true,
      hasDefaultDebugFlag: false,
      readable: true
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PR #102: relaunch-worker catches language_server_windows_x64.exe & agy.exe via fail-closed CSV, pins custom profileDir, and emits appliedSwitchId/failedSwitchId without stranding IDE', async () => {
  // 1. parseCredentialWriterPids matches Antigravity.exe, language_server*.exe, and agy.exe and fails closed on diagnostics/truncation
  const rows = [
    'Antigravity.exe',
    'language_server.exe',
    'language_server_windows_x64.exe',
    'agy.exe',
    'node.exe'
  ].map((name, i) => `"${name}","${i + 10}","Console","1","200 K"`);
  assert.deepEqual(parseCredentialWriterPids(rows.join('\r\n'), 10), [11, 12, 13]);
  for (const bad of ['', 'INFO: No tasks are running.', rows[0] + '\ntruncated']) {
    assert.throws(() => parseCredentialWriterPids(bad, 10), /process-list-unavailable/);
  }

  // 2. listWindowsCredentialWriters queries unfiltered CSV first, then narrows per matched IMAGENAME+USERNAME (never USERNAME-only), and fails closed on unfiltered error
  const scopedCalls = [];
  const scoped = listWindowsCredentialWriters({
    excludePids: new Set([10]),
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      scopedCalls.push(args);
      if (args.includes('IMAGENAME eq language_server.exe')) {
        return { status: 0, stdout: '"language_server.exe","11","Console","1","200 K"\r\n' };
      }
      if (args.includes('IMAGENAME eq language_server_windows_x64.exe')) {
        return { status: 0, stdout: '"language_server_windows_x64.exe","12","Console","1","200 K"\r\n' };
      }
      if (args.includes('IMAGENAME eq agy.exe')) {
        return { status: 0, stdout: '"agy.exe","13","Console","1","200 K"\r\n' };
      }
      return { status: 0, stdout: rows.join('\r\n') };
    }
  });
  assert.deepEqual(scoped, [11, 12, 13]);
  assert.deepEqual(scopedCalls[0], ['/FO', 'CSV', '/NH']);
  assert.equal(scopedCalls.length, 4);
  for (const callArgs of scopedCalls) {
    if (callArgs.some(a => a.startsWith('USERNAME eq '))) {
      assert.ok(callArgs.some(a => a.startsWith('IMAGENAME eq ')), 'USERNAME eq must never be passed without IMAGENAME eq');
    }
  }

  assert.throws(() => listWindowsCredentialWriters({
    env: { USERNAME: 'Alice.Dev' },
    runCommand: () => ({ status: 1, stdout: '' })
  }), /process-list-unavailable/);

  // 3. profileDir validation, ANTIGRAVITY_USER_DATA_DIR preservation, switchId/expectedHash ACK, and non-stranding launch
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-102-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, '');
    const customProfile = join(root, 'custom profile');
    const explorerProfile = join(root, 'Antigravity');
    mkdirSync(customProfile, { recursive: true });
    mkdirSync(explorerProfile, { recursive: true });
    const canonicalProfile = verifiedSwitchProfileDir(customProfile);
    const customScope = join(canonicalProfile, 'credential-user-scope');
    const explorerScope = join(explorerProfile, 'credential-user-scope');
    writeFileSync(customScope, 'stale-custom-scope');
    writeFileSync(explorerScope, 'keep-explorer-scope');

    const switchId = '11111111-2222-3333-4444-555555555555';
    const expectedHash = 'AABBCCDDEEFF';
    const jobPath = join(root, 'relaunch-job.json');
    const ackPath = join(root, 'relaunch-ack.json');
    const accountsPath = join(root, 'accounts.json');
    const seedAccounts = () => writeFileSync(accountsPath, JSON.stringify({
      version: 2,
      activeId: 'acct-alpha',
      pendingSwitch: {
        targetId: 'acct-beta',
        targetEmail: 'beta@example.com',
        atMs: Date.now(),
        switchId,
        profileDir: canonicalProfile
      },
      accounts: [
        { id: 'acct-alpha', email: 'alpha@example.com', credHash: '111111111111', hasCredential: true },
        { id: 'acct-beta', email: 'beta@example.com', credHash: expectedHash, hasCredential: true }
      ]
    }));
    seedAccounts();

    const baseJob = {
      format: 1,
      nonce: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      onboardingSync: null,
      profileDir: canonicalProfile,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com', expectedHash, switchId },
      ackPath
    };

    // Validation checks: require valid profileDir when switchId set, reject relative/extra fields
    assert.equal(validateRelaunchJob(baseJob, { jobPath }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseJob, profileDir: undefined }, { jobPath }).reason, 'invalid-switch-profile');
    assert.equal(validateRelaunchJob({ ...baseJob, profileDir: 'relative/dir' }, { jobPath }).reason, 'invalid-switch-profile');
    assert.equal(validateRelaunchJob({ ...baseJob, credentialSwitch: { ...baseJob.credentialSwitch, extra: 'bad' } }, { jobPath }).reason, 'invalid-credential-switch');

    // Happy path: waits for writer exit, verifies expectedHash, deletes customProfile scope, passes ANTIGRAVITY_USER_DATA_DIR, writes appliedSwitchId
    writeFileSync(jobPath, JSON.stringify(baseJob));
    let writerChecks = 0;
    let restoredOpts = null;
    let spawnedEnv = null, spawnedArgs = null;
    const okRes = await runRelaunchJob(jobPath, {
      env: { APPDATA: root, ANTIGRAVITY_USER_DATA_DIR: explorerProfile },
      listTargetPids: () => [],
      listLanguageServerPids: () => [],
      listWriterPids: () => (++writerChecks === 1 ? [88001] : []),
      vault: {
        backend: 'win32-credman',
        restoreToActive(accountId, opts) {
          restoredOpts = { accountId, ...opts };
          return { ok: true };
        },
        inspectActive: () => ({ exists: true, email: 'beta@example.com', hash: expectedHash })
      },
      spawnProcess: (_cmd, args, opts) => {
        spawnedArgs = args;
        spawnedEnv = opts.env;
        return { pid: process.pid, on() {}, unref() {} };
      },
      settleMs: 5,
      postExitSettleMs: 5,
      writerTimeoutMs: 500,
      verifyDelayMs: 5,
      pollMs: 5
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.appliedSwitchId, switchId);
    assert.deepEqual(restoredOpts, { accountId: 'acct-beta', expectedEmail: 'beta@example.com', expectedHash });
    assert.equal(spawnedEnv.ANTIGRAVITY_USER_DATA_DIR, canonicalProfile);
    assert.ok(spawnedArgs.includes('--user-data-dir=' + canonicalProfile));
    assert.equal(existsSync(customScope), false);
    assert.equal(readFileSync(explorerScope, 'utf8'), 'keep-explorer-scope');
    assert.equal(JSON.parse(readFileSync(ackPath, 'utf8')).appliedSwitchId, switchId);

    // Post-exit tasklist error (process-list-unavailable): skips restore & scope cleanup, STILL launches IDE (never stranded!), writes failedSwitchId
    writeFileSync(customScope, 'keep-on-tasklist-err');
    writeFileSync(jobPath, JSON.stringify(baseJob));
    let restoreOnErr = 0;
    let spawnOnErr = 0;
    const errRes = await runRelaunchJob(jobPath, {
      env: { APPDATA: root },
      listTargetPids: () => [],
      listLanguageServerPids: () => [],
      listWriterPids: () => { throw new Error('process-list-unavailable'); },
      vault: {
        backend: 'win32-credman',
        restoreToActive() { restoreOnErr++; return { ok: true }; }
      },
      spawnProcess: () => { spawnOnErr++; return { pid: process.pid, on() {}, unref() {} }; },
      settleMs: 5,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 5
    });
    assert.equal(errRes.ok, true);
    assert.equal(errRes.restoreFailed, true);
    assert.equal(errRes.reason, 'process-list-unavailable');
    assert.equal(errRes.failedSwitchId, switchId);
    assert.equal(restoreOnErr, 0);
    assert.equal(spawnOnErr, 1);
    assert.equal(existsSync(customScope), true);
    const errAck = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(errAck.failedSwitchId, switchId);
    assert.equal(errAck.appliedSwitchId, undefined);

    // Pre-close cancelled switch aborts cleanly BEFORE closing Antigravity and writes state: 'failed' + failedSwitchId
    writeFileSync(accountsPath, JSON.stringify({ version: 2, activeId: 'acct-alpha', pendingSwitch: null, accounts: [] }));
    writeFileSync(jobPath, JSON.stringify(baseJob));
    let closedOnCancel = 0;
    const cancelRes = await runRelaunchJob(jobPath, {
      listTargetPids: () => { closedOnCancel++; return [999]; },
      settleMs: 5
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.reason, 'switch-cancelled');
    assert.equal(closedOnCancel, 0);
    const cancelAck = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(cancelAck.state, 'failed');
    assert.equal(cancelAck.failedSwitchId, switchId);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #120: parseCredentialWriterPids skips non-matching PID 0, and listWindowsCredentialWriters uses fast unfiltered scan + per-image USERNAME narrowing', () => {
  const win11Csv = [
    '"System Idle Process","0","Services","0","8 K"',
    '"System","4","Services","0","140 K"',
    '"Antigravity.exe","1001","Console","1","250,000 K"',
    '"Antigravity.exe","1002","Console","2","210,000 K"',
    '"language_server_windows_x64.exe","2001","Console","1","80,000 K"',
    '"agy.exe","3001","Console","1","30,000 K"',
    '"node.exe","4001","Console","1","45,000 K"'
  ].join('\r\n');

  // 1. Strict parser skips System Idle Process (PID 0) and extracts unique matched image names
  const entries = parseCredentialWriterEntries(win11Csv);
  assert.deepEqual(entries.pids, [1001, 1002, 2001, 3001]);
  assert.deepEqual(entries.imageNames, ['Antigravity.exe', 'language_server_windows_x64.exe', 'agy.exe']);
  assert.deepEqual(parseCredentialWriterPids(win11Csv, new Set([1002])), [1001, 2001, 3001]);

  // Matching image name claiming PID 0 still fails closed
  assert.throws(
    () => parseCredentialWriterPids('"Antigravity.exe","0","Console","1","8 K"'),
    /process-list-unavailable/
  );
  assert.throws(
    () => parseCredentialWriterPids('"language_server.exe","0","Console","1","8 K"'),
    /process-list-unavailable/
  );

  // 2. 0-writer fast path: returns [] in a single unfiltered tasklist call when no writers are running
  const zeroCalls = [];
  const zeroWriters = listWindowsCredentialWriters({
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      zeroCalls.push(args);
      return {
        status: 0,
        stdout: [
          '"System Idle Process","0","Services","0","8 K"',
          '"System","4","Services","0","140 K"',
          '"node.exe","4001","Console","1","45,000 K"'
        ].join('\r\n')
      };
    }
  });
  assert.deepEqual(zeroWriters, []);
  assert.deepEqual(zeroCalls, [['/FO', 'CSV', '/NH']]);

  // 3. Per-image USERNAME narrowing handles localized English/Chinese zero-match text and never sends USERNAME without IMAGENAME
  const narrowCalls = [];
  const narrowed = listWindowsCredentialWriters({
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      narrowCalls.push(args);
      if (args.includes('IMAGENAME eq Antigravity.exe')) {
        return { status: 0, stdout: '"Antigravity.exe","1001","Console","1","250,000 K"\r\n' };
      }
      if (args.includes('IMAGENAME eq language_server_windows_x64.exe')) {
        return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
      }
      if (args.includes('IMAGENAME eq agy.exe')) {
        return { status: 0, stdout: '信息: 没有运行的任务匹配指定标准。\r\n' };
      }
      return { status: 0, stdout: win11Csv };
    }
  });
  assert.deepEqual(narrowed, [1001]);
  assert.equal(narrowCalls.length, 4);
  assert.deepEqual(narrowCalls[0], ['/FO', 'CSV', '/NH']);
  for (const callArgs of narrowCalls) {
    const hasUser = callArgs.some(a => a.startsWith('USERNAME eq '));
    const hasImage = callArgs.some(a => a.startsWith('IMAGENAME eq '));
    if (hasUser) assert.equal(hasImage, true, `USERNAME filter without IMAGENAME filter: ${JSON.stringify(callArgs)}`);
  }

  // 4. Per-image query failure falls back safely to unfiltered PIDs for that image (never aborts or drops writers)
  const fallbackCalls = [];
  const fallbackWriters = listWindowsCredentialWriters({
    env: { USERNAME: 'Alice.Dev' },
    runCommand: (_cmd, args) => {
      fallbackCalls.push(args);
      if (args.includes('IMAGENAME eq Antigravity.exe')) {
        return { status: 0, stdout: '"Antigravity.exe","1001","Console","1","250,000 K"\r\n' };
      }
      if (args.includes('IMAGENAME eq language_server_windows_x64.exe')) {
        return { status: 1, stdout: '', error: new Error('ETIMEDOUT') };
      }
      if (args.includes('IMAGENAME eq agy.exe')) {
        return { status: 0, stdout: '   ' };
      }
      return { status: 0, stdout: win11Csv };
    }
  });
  assert.deepEqual(fallbackWriters, [1001, 2001, 3001]);
  assert.equal(fallbackCalls.length, 4);

  // 5. Missing or unsafe USERNAME skips per-image narrowing and returns unfiltered PIDs directly
  const noUserCalls = [];
  const noUserWriters = listWindowsCredentialWriters({
    env: { USERNAME: 'bad;user' },
    runCommand: (_cmd, args) => {
      noUserCalls.push(args);
      return { status: 0, stdout: win11Csv };
    }
  });
  assert.deepEqual(noUserWriters, [1001, 1002, 2001, 3001]);
  assert.deepEqual(noUserCalls, [['/FO', 'CSV', '/NH']]);
});

test('Issue #120: live Windows listWindowsCredentialWriters parses real tasklist.exe CSV without failing on PID 0 or stalling', { skip: process.platform !== 'win32' }, () => {
  const t0 = Date.now();
  const writers = listWindowsCredentialWriters();
  const elapsedMs = Date.now() - t0;
  assert.ok(Array.isArray(writers));
  assert.ok(writers.every(pid => Number.isInteger(pid) && pid > 0));
  assert.ok(elapsedMs < 8000, `listWindowsCredentialWriters took too long: ${elapsedMs}ms`);

  // 0-writer fast path live on Windows
  const none = listWindowsCredentialWriters({ pattern: /^agy_nonexistent_writer_probe_9999\.exe$/i });
  assert.deepEqual(none, []);

  // Per-image USERNAME narrowing with non-existent user yields [] cleanly on live Windows
  const otherUser = listWindowsCredentialWriters({ env: { USERNAME: 'AgyNonExistentUser9999' } });
  assert.deepEqual(otherUser, []);
});

test('Issue #113: validateRelaunchJob accepts safe --wsl-distro and boolean wslMode, and buildCleanTargetEnv manages WSLENV /u propagation & cleanup', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-113-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, '');
    const jobPath = join(root, 'relaunch-job.json');
    const ackPath = join(root, 'relaunch-ack.json');
    const baseJob = {
      format: 1,
      nonce: '11311311-2222-3333-4444-555555555555',
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0', '--wsl-distro=Ubuntu-24.04'],
      proxyEnabled: true,
      forceHttp1: true,
      wslMode: true,
      proxyEnv: {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'http://127.0.0.1:7897',
        http_proxy: 'http://127.0.0.1:7897',
        https_proxy: 'http://127.0.0.1:7897',
        all_proxy: 'http://127.0.0.1:7897',
        NO_PROXY: 'localhost,127.0.0.1,::1',
        no_proxy: 'localhost,127.0.0.1,::1',
        AGY_POWERTOOLS_PROXY_SPEC: 'http://127.0.0.1:7897|localhost,127.0.0.1,::1|h1',
        GODEBUG: 'http2client=0'
      },
      ackPath
    };

    assert.equal(validateRelaunchJob(baseJob, { jobPath }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseJob, args: ['--remote-debugging-port=0', '--wsl-distro=Arch Linux'] }, { jobPath }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseJob, args: ['--remote-debugging-port=0', '--wsl-distro=a'] }, { jobPath }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseJob, wslMode: false }, { jobPath }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseJob, wslMode: undefined }, { jobPath }).valid, true);

    // Reject shell injection / malformed --wsl-distro values
    for (const badDistroArg of [
      '--wsl-distro=',
      '--wsl-distro= Ubuntu',
      '--wsl-distro=Ubuntu ',
      '--wsl-distro=Ubuntu;calc.exe',
      '--wsl-distro=Ubuntu&whoami',
      '--wsl-distro=Ubuntu|id',
      '--wsl-distro=../evil',
      `--wsl-distro=${'a'.repeat(65)}`
    ]) {
      assert.equal(validateRelaunchJob({ ...baseJob, args: ['--remote-debugging-port=0', badDistroArg] }, { jobPath }).reason, 'disallowed-arg');
    }

    // Reject non-boolean wslMode
    for (const badWslMode of ['true', 1, null, {}]) {
      assert.equal(validateRelaunchJob({ ...baseJob, wslMode: badWslMode }, { jobPath }).reason, 'invalid-wsl-mode');
    }

    // WSLENV propagation with proxy enabled + forceHttp1: preserves user entries, deduplicates by var name before '/', handles case-insensitive WslEnv key
    const wslProxyEnv = buildCleanTargetEnv(
      { PATH: 'C:\\Windows', WslEnv: 'USER_VAR/p:HTTP_PROXY/p' },
      baseJob
    );
    assert.equal(wslProxyEnv.WSLENV, undefined);
    assert.equal(
      wslProxyEnv.WslEnv,
      'USER_VAR/p:HTTP_PROXY/p:HTTPS_PROXY/u:ALL_PROXY/u:http_proxy/u:https_proxy/u:all_proxy/u:NO_PROXY/u:no_proxy/u:AGY_POWERTOOLS_PROXY_SPEC/u:GODEBUG/u'
    );

    // proxyEnabled with forceHttp1=false clears managed GODEBUG and removes GODEBUG from WSLENV
    const noH1Job = {
      ...baseJob,
      forceHttp1: false,
      proxyEnv: {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        http_proxy: 'http://127.0.0.1:7897',
        AGY_POWERTOOLS_PROXY_SPEC: 'http://127.0.0.1:7897|localhost|auto'
      }
    };
    const wslNoH1 = buildCleanTargetEnv(
      { WSLENV: 'USER_VAR/u:GODEBUG/u', GODEBUG: 'http2client=0' },
      noH1Job
    );
    assert.equal(wslNoH1.GODEBUG, undefined);
    assert.equal(wslNoH1.WSLENV, 'USER_VAR/u:HTTP_PROXY/u:http_proxy/u:AGY_POWERTOOLS_PROXY_SPEC/u');

    // proxyEnabled with forceHttp1=false preserves user's own GODEBUG & WSLENV entry
    const wslUserGodebug = buildCleanTargetEnv(
      { WSLENV: 'USER_VAR/u:GODEBUG/u', GODEBUG: 'gctrace=1' },
      noH1Job
    );
    assert.equal(wslUserGodebug.GODEBUG, 'gctrace=1');
    assert.equal(wslUserGodebug.WSLENV, 'USER_VAR/u:GODEBUG/u:HTTP_PROXY/u:http_proxy/u:AGY_POWERTOOLS_PROXY_SPEC/u');

    // proxyEnabled=false with prior plugin proxy spec strips managed proxy keys + GODEBUG from WSLENV while preserving user entries
    const wslDisabledKeepUser = buildCleanTargetEnv(
      {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        http_proxy: 'http://127.0.0.1:7897',
        AGY_POWERTOOLS_PROXY_SPEC: 'spec',
        GODEBUG: 'http2client=0',
        WSLENV: 'USER_VAR/u:HTTP_PROXY/u:http_proxy/u:AGY_POWERTOOLS_PROXY_SPEC/u:GODEBUG/u'
      },
      { wslMode: true, proxyEnabled: false, forceHttp1: false, proxyEnv: null }
    );
    assert.equal(wslDisabledKeepUser.HTTP_PROXY, undefined);
    assert.equal(wslDisabledKeepUser.AGY_POWERTOOLS_PROXY_SPEC, undefined);
    assert.equal(wslDisabledKeepUser.GODEBUG, undefined);
    assert.equal(wslDisabledKeepUser.WSLENV, 'USER_VAR/u');

    // proxyEnabled=false deletes WSLENV completely when all entries were plugin-managed
    const wslDisabledEmpty = buildCleanTargetEnv(
      {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        AGY_POWERTOOLS_PROXY_SPEC: 'spec',
        GODEBUG: 'http2client=0',
        WSLENV: 'HTTP_PROXY/u:AGY_POWERTOOLS_PROXY_SPEC/u:GODEBUG/u'
      },
      { wslMode: true, proxyEnabled: false, forceHttp1: false, proxyEnv: null }
    );
    assert.equal('WSLENV' in wslDisabledEmpty, false);

    // proxyEnabled=false WITHOUT plugin proxy spec removes only AGY_POWERTOOLS_PROXY_SPEC from WSLENV and preserves user proxy
    const wslDisabledUserProxy = buildCleanTargetEnv(
      {
        HTTP_PROXY: 'http://corp:8080',
        WSLENV: 'HTTP_PROXY/u:AGY_POWERTOOLS_PROXY_SPEC/u'
      },
      { wslMode: true, proxyEnabled: false, forceHttp1: false, proxyEnv: null }
    );
    assert.equal(wslDisabledUserProxy.HTTP_PROXY, 'http://corp:8080');
    assert.equal(wslDisabledUserProxy.WSLENV, 'HTTP_PROXY/u');

    // Non-WSL mode leaves WSLENV completely untouched
    const nonWslOn = buildCleanTargetEnv(
      { WSLENV: 'KEEP_ONLY/u' },
      { ...baseJob, wslMode: false }
    );
    assert.equal(nonWslOn.WSLENV, 'KEEP_ONLY/u');
    const nonWslOff = buildCleanTargetEnv(
      { AGY_POWERTOOLS_PROXY_SPEC: 'spec', WSLENV: 'HTTP_PROXY/u:AGY_POWERTOOLS_PROXY_SPEC/u' },
      { proxyEnabled: false }
    );
    assert.equal(nonWslOff.WSLENV, 'HTTP_PROXY/u:AGY_POWERTOOLS_PROXY_SPEC/u');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows deferred switch verifies readback, clears only the pinned scope and claims a Junction-aliased job once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-verified-switch-'));
  try {
    const data = join(root, 'data-real');
    const alias = join(root, 'data-alias');
    const profile = join(root, 'profile-real');
    const profileAlias = join(root, 'profile-alias');
    mkdirSync(data);
    mkdirSync(profile);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(data, alias, linkType);
    symlinkSync(profile, profileAlias, linkType);
    const profileDir = verifiedSwitchProfileDir(profile);
    const accountsPath = join(data, 'accounts.json');
    const target = join(root, 'Antigravity.exe');
    const jobPath = join(alias, 'relaunch-job.json');
    const ackPath = join(data, 'relaunch-ack.json');
    const scopePath = join(profileDir, 'credential-user-scope');
    const storagePath = join(profileDir, 'app_storage.json');
    const logPath = join(alias, 'relaunch-antigravity.log');
    const dbPath = join(profileDir, 'state.vscdb');
    const switchId = '11111111-2222-4333-8444-555555555555';
    const nonce = 'abcdefab-abcd-abcd-abcd-abcdefabcdef';
    const credentialSwitch = { accountId: 'acct-b', expectedEmail: 'beta@example.test', expectedHash: 'abcdef123456', switchId };
    writeFileSync(target, 'fixture');
    writeFileSync(dbPath, 'unrelated desktop state');
    writeFileSync(accountsPath, JSON.stringify({
      accounts: [{ id: 'acct-b', email: credentialSwitch.expectedEmail, hasCredential: true, credHash: credentialSwitch.expectedHash }],
      pendingSwitch: { switchId, targetId: 'acct-b', profileDir: profileAlias }
    }));
    const job = {
      format: 1, nonce, requestedAt: Date.now(), target, args: [], ackPath, logPath, profileDir, credentialSwitch,
      clearScopePath: join(profileAlias, 'credential-user-scope'),
      onboardingSync: { email: credentialSwitch.expectedEmail, isGcpTos: true, appStoragePath: join(profileAlias, 'app_storage.json') }
    };
    const receipt = () => JSON.parse(readFileSync(ackPath, 'utf8'));
    writeFileSync(jobPath, JSON.stringify(job));
    writeFileSync(scopePath, 'previous scope');
    writeFileSync(storagePath, '\uFEFF' + JSON.stringify({ unrelated: 42 }));
    const events = [];
    let oldMain = true;
    let mode = 'mismatch';
    const deps = {
      listTargetPids: () => oldMain ? [98701] : [], listLanguageServerPids: () => [],
      gracefulClosePid: () => { oldMain = false; events.push('exit'); },
      listWriterPids: () => [],
      clearDictation() {},
      vault: {
        backend: 'win32-credman',
        restoreToActive: () => {
          assert.equal(oldMain, false);
          events.push('restore');
          return { ok: true };
        },
        inspectActive: () => {
          events.push('readback');
          if (mode === 'blocked-cleanup') {
            rmSync(scopePath);
            mkdirSync(scopePath);
          }
          return { exists: true, email: 'BETA@example.test', hash: mode === 'mismatch' ? '000000000000' : 'ABCDEF123456' };
        }
      },
      spawnProcess: () => {
        events.push('launch');
        if (mode === 'ok') {
          assert.equal(existsSync(scopePath), false, 'credential-user-scope should be cleared');
          const storage = JSON.parse(readFileSync(storagePath, 'utf8'));
          assert.equal(storage['agy.onboarding.lastLoginUsername'], 'beta@example.test');
          assert.equal(storage.unrelated, 42);
        }
        return { pid: process.pid, on() {}, unref() {} };
      },
      settleMs: 5, postExitSettleMs: 5, verifyDelayMs: 5
    };
    const [result, duplicate] = await Promise.all([runRelaunchJob(jobPath, deps), runRelaunchJob(join(data, 'relaunch-job.json'), deps)]);
    assert.equal(duplicate.reason, 'job-already-claimed');
    assert.equal(result.reason, 'credential-readback-mismatch');
    assert.equal(receipt().failedSwitchId, switchId);
    assert.equal(receipt().appliedSwitchId, undefined);
    assert.equal(existsSync(scopePath), true);
    assert.deepEqual(events, ['exit', 'restore', 'readback', 'launch']);
    const verifiedFailure = await verifyRelaunchStarted({ scheduled: true, nonce, ackPath });
    assert.equal(verifiedFailure.scheduled, false);
    assert.equal(verifiedFailure.reason, 'credential-readback-mismatch');

    mode = 'blocked-cleanup';
    writeFileSync(jobPath, JSON.stringify(job));
    assert.equal((await runRelaunchJob(jobPath, deps)).reason, 'profile-cleanup-failed');
    assert.equal(receipt().appliedSwitchId, undefined);
    rmSync(scopePath, { recursive: true });
    writeFileSync(scopePath, 'previous scope');

    mode = 'ok';
    writeFileSync(jobPath, JSON.stringify(job));
    assert.equal((await runRelaunchJob(jobPath, deps)).appliedSwitchId, switchId);
    assert.equal(receipt().appliedSwitchId, switchId);
    assert.equal(readFileSync(dbPath, 'utf8'), 'unrelated desktop state');

    writeFileSync(jobPath, JSON.stringify(job));
    const launchFailed = await runRelaunchJob(jobPath, {
      ...deps, spawnProcess: () => { throw new Error('simulated launch error'); }
    });
    assert.equal(launchFailed.reason, 'launch-failed');
    assert.equal(receipt().appliedSwitchId, switchId);
    assert.equal(receipt().ok, false);
    assert.equal((await verifyRelaunchStarted({ scheduled: true, nonce, ackPath })).scheduled, false);

    const outside = join(root, 'outside');
    mkdirSync(outside);
    const outsideAlias = join(data, 'outside-alias');
    symlinkSync(outside, outsideAlias, linkType);
    assert.equal(validateRelaunchJob({ ...job, ackPath: join(outsideAlias, 'ack.json') }, { jobPath }).reason, 'ack-path-traversal');
    assert.equal(validateRelaunchJob({ ...job, ackPath: join(alias, 'relaunch-job.json') }, { jobPath }).reason, 'ack-path-traversal');
    assert.equal(validateRelaunchJob({ ...job, ackPath: accountsPath }, { jobPath }).reason, 'ack-path-traversal');
    assert.equal(existsSync(join(outside, 'ack.json')), false);

    // A job that cannot be used has a diagnostic receipt and must never close the desktop.
    oldMain = true;
    writeFileSync(jobPath, JSON.stringify({ ...job, args: ['not-a-supported-flag'] }));
    assert.equal((await runRelaunchJob(jobPath, deps)).reason, 'disallowed-arg');
    assert.equal(receipt().reason, 'disallowed-arg');
    assert.equal(oldMain, true);

    writeFileSync(jobPath, JSON.stringify(job));
    const unavailable = () => { throw new Error('list failed'); };
    const noProcessList = await runRelaunchJob(jobPath, {
      ...deps, listTargetPids: unavailable, spawnProcess: () => assert.fail('pre-close failure must do nothing')
    });
    assert.equal(noProcessList.reason, 'process-list-unavailable');
    assert.equal(receipt().state, 'failed');
    assert.equal(oldMain, true);

    writeFileSync(jobPath, JSON.stringify(job));
    events.length = 0;
    const listFailedAfterClose = await runRelaunchJob(jobPath, {
      ...deps, listTargetPids: () => oldMain ? [98701] : unavailable(),
      spawnProcess: () => { events.push('launch'); return { pid: process.pid, on() {}, unref() {} }; }
    });
    assert.equal(listFailedAfterClose.reason, 'process-list-unavailable');
    assert.deepEqual(events, ['exit', 'launch']);
    assert.equal(receipt().failedSwitchId, switchId);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('credential switch process discovery never uses an unscoped PID list after an owner query fails', () => {
  const processes = [
    '"System Idle Process","0","Services","0","8 K"',
    '"Antigravity.exe","1001","Console","1","250,000 K"',
    '"Antigravity.exe","1002","Console","2","210,000 K"',
    '"language_server_windows_x64.exe","2001","Console","2","80,000 K"'
  ].join('\r\n');
  const env = { USERNAME: 'Alice.Dev', USERDOMAIN: 'Example' };
  const enumerate = (env, mode = 'ok') => listWindowsCredentialWriters({
    requireUser: true, env,
    runCommand: (_file, args) => {
      if (!args.includes('/FI')) return { status: 0, stdout: processes };
      assert.ok(args.includes('USERNAME eq Example\\Alice.Dev'));
      if (mode === 'error') return { status: 1, stdout: '' };
      if (mode === 'unexpected') return { status: 0, stdout: 'truncated output' };
      if (args.includes('IMAGENAME eq Antigravity.exe')) return { status: 0, stdout: processes.split('\r\n')[1] };
      return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.' };
    }
  });
  assert.deepEqual(enumerate(env), [1001]);
  assert.throws(() => enumerate(env, 'error'), /process-list-unavailable/);
  assert.throws(() => enumerate(env, 'unexpected'), /process-list-unavailable/);
  assert.throws(() => enumerate({}), /process-list-unavailable/);
});

test('Issue #606: listWindowsImagePids scopes CJK and halfwidth/fullwidth-parenthesized usernames but still rejects filter metacharacters', () => {
  const scoped = user => {
    const calls = [];
    const pids = listWindowsImagePids('language_server.exe', {
      env: { USERNAME: user },
      runCommand: (_cmd, args) => {
        calls.push(args);
        return { status: 0, stdout: '"language_server.exe","64001","Console","1","40,000 K"\r\n' };
      }
    });
    return { pids, calls };
  };

  for (const user of ['测试用户', 'User(Test)', 'User（示例）', '张 三（示例）', 'A'.repeat(64)]) {
    const label = JSON.stringify(user);
    const { pids, calls } = scoped(user);
    assert.deepEqual(pids, [64001], `expected the scoped PID for ${label}`);
    assert.equal(calls.length, 1, `expected exactly one scoped query for ${label}`);
    assert.ok(calls[0].includes(`USERNAME eq ${user}`), `missing USERNAME eq filter for ${label}: ${JSON.stringify(calls[0])}`);
    assert.ok(calls[0].includes('IMAGENAME eq language_server.exe'));
  }

  // Quote, comma, semicolon, backslash, control chars and over-long names must never reach the /FI value
  const unsafeUsers = ['bad"user', 'bad,user', 'bad;user', 'DOMAIN\\user', 'bad\u0001user', 'bad\nuser', 'A'.repeat(65)];
  for (const user of unsafeUsers) {
    const label = JSON.stringify(user);
    const calls = [];
    const pids = listWindowsImagePids('Antigravity.exe', {
      env: { USERNAME: user },
      runCommand: (_cmd, args) => {
        calls.push(args);
        return { status: 0, stdout: '"Antigravity.exe","64002","Console","1","90,000 K"\r\n' };
      }
    });
    assert.deepEqual(pids, [64002], `expected the unfiltered fallback PID for ${label}`);
    assert.equal(calls.length, 1, `unsafe USERNAME ${label} must skip the USERNAME query entirely`);
    assert.equal(
      calls[0].some(arg => arg.startsWith('USERNAME eq')),
      false,
      `unsafe USERNAME ${label} leaked into the tasklist filter: ${JSON.stringify(calls[0])}`
    );
    assert.ok(calls[0].includes('IMAGENAME eq Antigravity.exe'));
  }
});

test('Issue #606: listWindowsCredentialWriters narrows CJK and parenthesized USERNAME/USERDOMAIN while rejecting " and ,', () => {
  const processes = [
    '"Antigravity.exe","1001","Console","1","250,000 K"',
    '"language_server_windows_x64.exe","2001","Console","2","80,000 K"',
    '"agy.exe","3001","Console","2","30,000 K"'
  ].join('\r\n');
  const assertNeverUnscoped = args => {
    if (args.some(arg => arg.startsWith('USERNAME eq '))) {
      assert.ok(args.some(arg => arg.startsWith('IMAGENAME eq ')), `USERNAME filter without IMAGENAME: ${JSON.stringify(args)}`);
    }
  };

  // 1. requireUser: false accepts CJK and fullwidth parentheses and narrows per matched image
  for (const user of ['测试用户', 'User（示例）']) {
    const calls = [];
    const writers = listWindowsCredentialWriters({
      env: { USERNAME: user },
      runCommand: (_cmd, args) => {
        calls.push(args);
        assertNeverUnscoped(args);
        if (!args.includes('/FI')) return { status: 0, stdout: processes };
        if (args.includes('IMAGENAME eq Antigravity.exe')) {
          return { status: 0, stdout: '"Antigravity.exe","1001","Console","1","250,000 K"\r\n' };
        }
        if (args.includes('IMAGENAME eq agy.exe')) {
          return { status: 0, stdout: '"agy.exe","3001","Console","2","30,000 K"\r\n' };
        }
        return { status: 0, stdout: '信息: 没有运行的任务匹配指定标准。\r\n' };
      }
    });
    assert.deepEqual(writers, [1001, 3001], `expected per-image narrowing for ${JSON.stringify(user)}`);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0], ['/FO', 'CSV', '/NH']);
    for (const args of calls.slice(1)) assert.ok(args.includes(`USERNAME eq ${user}`), `missing narrowing filter for ${JSON.stringify(user)}`);
  }

  // 2. requireUser: false rejects quote/comma and falls back to the unfiltered PIDs without narrowing
  for (const user of ['bad"user', 'bad,user']) {
    const calls = [];
    const writers = listWindowsCredentialWriters({
      env: { USERNAME: user },
      runCommand: (_cmd, args) => {
        calls.push(args);
        return { status: 0, stdout: processes };
      }
    });
    assert.deepEqual(writers, [1001, 2001, 3001], `unfiltered fallback expected for ${JSON.stringify(user)}`);
    assert.deepEqual(calls, [['/FO', 'CSV', '/NH']], `unsafe USERNAME ${JSON.stringify(user)} must not trigger a narrowed query`);
  }

  // 3. requireUser: true accepts Chinese + fullwidth/halfwidth parentheses in USERNAME and USERDOMAIN
  const domainCalls = [];
  const domainWriters = listWindowsCredentialWriters({
    requireUser: true,
    env: { USERNAME: 'User（示例）', USERDOMAIN: '公司(总部)' },
    runCommand: (_cmd, args) => {
      domainCalls.push(args);
      assertNeverUnscoped(args);
      if (!args.includes('/FI')) return { status: 0, stdout: processes };
      if (args.includes('IMAGENAME eq Antigravity.exe')) {
        return { status: 0, stdout: '"Antigravity.exe","1001","Console","1","250,000 K"\r\n' };
      }
      return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
    }
  });
  assert.deepEqual(domainWriters, [1001]);
  assert.equal(domainCalls.length, 4);
  for (const args of domainCalls.slice(1)) {
    assert.ok(args.includes('USERNAME eq 公司(总部)\\User（示例）'), `missing domain-qualified filter: ${JSON.stringify(args)}`);
  }

  // 4. requireUser: true with whitespace-only USERDOMAIN narrows on the bare username
  const bareCalls = [];
  const bareWriters = listWindowsCredentialWriters({
    requireUser: true,
    env: { USERNAME: '测试用户', USERDOMAIN: '   ' },
    runCommand: (_cmd, args) => {
      bareCalls.push(args);
      assertNeverUnscoped(args);
      if (!args.includes('/FI')) return { status: 0, stdout: processes };
      if (args.includes('IMAGENAME eq Antigravity.exe')) {
        return { status: 0, stdout: '"Antigravity.exe","1001","Console","1","250,000 K"\r\n' };
      }
      return { status: 0, stdout: '信息: 没有运行的任务匹配指定标准。\r\n' };
    }
  });
  assert.deepEqual(bareWriters, [1001]);
  assert.equal(bareCalls.length, 4);
  for (const args of bareCalls.slice(1)) assert.ok(args.includes('USERNAME eq 测试用户'), `missing bare username filter: ${JSON.stringify(args)}`);

  // 5. requireUser: true fails closed on quote/comma without ever issuing an unscoped filter query
  for (const user of ['bad"user', 'bad,user']) {
    let calls = 0;
    assert.throws(() => listWindowsCredentialWriters({
      requireUser: true,
      env: { USERNAME: user, USERDOMAIN: '公司(总部)' },
      runCommand: (_cmd, args) => {
        calls += 1;
        assert.deepEqual(args, ['/FO', 'CSV', '/NH'], `unsafe USERNAME ${JSON.stringify(user)} must only hit the initial unfiltered scan`);
        return { status: 0, stdout: processes };
      }
    }), /process-list-unavailable/);
    assert.equal(calls, 1, `unsafe USERNAME ${JSON.stringify(user)} must fail closed right after the unfiltered scan`);
  }
});

test('relaunch-worker lives in lib/ with zero static relative imports and scripts/relaunch-worker.mjs is a thin CLI wrapper', () => {
  const libWorkerSrc = readFileSync(resolve('lib/relaunch-worker.mjs'), 'utf8');
  const scriptWorkerSrc = readFileSync(resolve('scripts/relaunch-worker.mjs'), 'utf8');
  const accountsSrc = readFileSync(resolve('lib/accounts.mjs'), 'utf8');
  const launcherSrc = readFileSync(resolve('lib/launcher.mjs'), 'utf8');
  assert.doesNotMatch(libWorkerSrc, /^\s*import\s[\s\S]*?from\s+['"]\./m, 'lib/relaunch-worker.mjs must remain standalone for WSL %TEMP% copies');
  assert.match(scriptWorkerSrc, /from\s+['"]\.\.\/lib\/relaunch-worker\.mjs['"]/);
  assert.doesNotMatch(accountsSrc, /scripts\/relaunch-worker\.mjs/);
  assert.match(accountsSrc, /from\s+['"]\.\/relaunch-worker\.mjs['"]/);
  assert.doesNotMatch(launcherSrc, /from\s+['"]\.\.\/scripts\/relaunch-worker\.mjs['"]/);
  assert.match(launcherSrc, /from\s+['"]\.\/relaunch-worker\.mjs['"]/);
});

test('Issue #706: stuck elevated Antigravity.exe (EPERM) holds claim during UAC, hands off to elevated worker retrying claim, and confirms takeover via ACK', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-elevate-handoff-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, 'fixture');
    const jobPath = join(root, 'relaunch-job.json');
    const ackPath = join(root, 'relaunch-ack.json');
    const logPath = join(root, 'relaunch.log');
    const nonce = '70600001-1234-1234-1234-1234567890ab';
    const claimPath = join(root, `.relaunch-job.json.${nonce}.claim`);
    const aliceEnv = { USERDOMAIN: 'CORP', USERNAME: 'Alice' };
    writeFileSync(jobPath, JSON.stringify({
      format: 1,
      nonce,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      ownerUser: 'CORP\\Alice',
      onboardingSync: null,
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' },
      ackPath,
      logPath
    }));

    const elevateCalls = [];
    let claimPresentDuringElevate = null;
    let competingNonElevatedReason = '';
    let restoreCalls = 0;
    let spawnCalls = 0;
    let elevatedPids = [88101];
    let elevatedPromise = null;

    const handoffRes = await runRelaunchJob(jobPath, {
      env: aliceEnv,
      listTargetPids: () => [88101],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: () => {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
      elevateSelf: async info => {
        elevateCalls.push(info);
        claimPresentDuringElevate = existsSync(claimPath);
        // Competing non-elevated transport during blocking UAC prompt must be blocked by .claim
        const competitor = await runRelaunchJob(jobPath, { env: aliceEnv });
        competingNonElevatedReason = competitor.reason;
        // Spawn simulated elevated worker BEFORE parent releases .claim so it exercises EEXIST retry
        elevatedPromise = runRelaunchJob(jobPath, {
          elevated: true,
          expectedUser: info.expectedUser,
          env: { USERDOMAIN: 'corp', USERNAME: 'alice' },
          listTargetPids: () => elevatedPids,
          listLanguageServerPids: () => [],
          listWriterPids: () => [],
          gracefulClosePid: () => { elevatedPids = []; },
          forceKillPid: () => { elevatedPids = []; },
          elevateSelf: () => assert.fail('elevated worker must never request elevation again'),
          restoreCredential: async () => { restoreCalls++; return { ok: true }; },
          spawnProcess: () => { spawnCalls++; return { pid: process.pid, on() {}, unref() {} }; },
          claimRetryTimeoutMs: 2000,
          claimRetryPollMs: 15,
          settleMs: 5,
          gracefulTimeoutMs: 20,
          forceTimeoutMs: 20,
          postExitSettleMs: 5,
          verifyDelayMs: 5,
          pollMs: 10
        });
        await new Promise(r => setTimeout(r, 35));
        assert.equal(existsSync(claimPath), true, '.claim must remain held until elevateSelf returns true');
        return true;
      },
      restoreCredential: async () => { restoreCalls++; return { ok: true }; },
      spawnProcess: () => { spawnCalls++; return { pid: process.pid, on() {}, unref() {} }; },
      handoffVerifyTimeoutMs: 2000,
      handoffVerifyPollMs: 15,
      settleMs: 5,
      gracefulTimeoutMs: 20,
      forceTimeoutMs: 20,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });

    assert.equal(handoffRes.ok, true);
    assert.equal(handoffRes.elevatedHandoff, true);
    assert.equal(elevateCalls.length, 1);
    assert.equal(elevateCalls[0].label, 'Antigravity');
    assert.deepEqual(elevateCalls[0].pids, [88101]);
    assert.equal(elevateCalls[0].expectedUser, 'CORP\\Alice');
    assert.equal(claimPresentDuringElevate, true, '.claim lock must remain held while elevateSelf runs');
    assert.equal(competingNonElevatedReason, 'job-already-claimed');

    assert.ok(elevatedPromise, 'elevated worker must have been launched');
    const elevatedRes = await elevatedPromise;
    assert.equal(elevatedRes.ok, true);
    assert.equal(restoreCalls, 1);
    assert.equal(spawnCalls, 1);
    assert.equal(existsSync(jobPath), false);
    const finalAck = JSON.parse(readFileSync(ackPath, 'utf8'));
    assert.equal(finalAck.state, 'launched');
    assert.equal(finalAck.ok, true);
    assert.equal(finalAck.elevated, true);
    const logText = readFileSync(logPath, 'utf8');
    assert.match(logText, /requesting UAC elevation/);
    assert.match(logText, /elevated worker takeover confirmed/);
    assert.match(logText, /elevated=true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #706: slow normal exit without EPERM skips UAC; UAC decline keeps claim held; elevated worker never loops; language_server only elevates for account switches', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-elevate-fallback-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, 'fixture');
    const aliceEnv = { USERDOMAIN: 'CORP', USERNAME: 'Alice' };
    const throwEperm = () => {
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    };
    const makeJob = (name, nonce, extra = {}) => {
      const jobPath = join(root, `${name}.json`);
      const ackPath = join(root, `${name}-ack.json`);
      writeFileSync(jobPath, JSON.stringify({
        format: 1,
        nonce,
        requestedAt: Date.now(),
        target,
        args: ['--remote-debugging-port=0'],
        proxyEnabled: false,
        forceHttp1: false,
        proxyEnv: null,
        ownerUser: 'CORP\\Alice',
        onboardingSync: null,
        ackPath,
        ...extra
      }));
      return { jobPath, ackPath, claimPath: join(root, `.${name}.json.${nonce}.claim`) };
    };
    const fastTimings = {
      settleMs: 5,
      gracefulTimeoutMs: 20,
      forceTimeoutMs: 20,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10,
      handoffVerifyTimeoutMs: 400,
      handoffVerifyPollMs: 15
    };

    // 0. Slow normal exit WITHOUT EPERM must NOT trigger UAC (neither Antigravity nor language_server)
    const slowApp = makeJob('slow-app', '70600010-1234-1234-1234-1234567890ab');
    let slowAppElevateCalls = 0;
    const slowAppRes = await runRelaunchJob(slowApp.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [88200],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      elevateSelf: () => { slowAppElevateCalls++; return true; },
      spawnProcess: () => assert.fail('must not spawn when Antigravity is still running')
    });
    assert.equal(slowAppElevateCalls, 0, 'slow normal exit without EPERM must never trigger UAC');
    assert.equal(slowAppRes.ok, false);
    assert.equal(slowAppRes.reason, 'elevated-process-running');

    const slowLs = makeJob('slow-ls', '70600011-1234-1234-1234-1234567890ab', {
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' }
    });
    let slowLsElevateCalls = 0;
    let slowLsSpawns = 0;
    const slowLsRes = await runRelaunchJob(slowLs.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [],
      listLanguageServerPids: () => [88211],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      elevateSelf: () => { slowLsElevateCalls++; return true; },
      restoreCredential: async () => assert.fail('must skip restore when language_server survived'),
      spawnProcess: () => { slowLsSpawns++; return { pid: process.pid, on() {}, unref() {} }; }
    });
    assert.equal(slowLsElevateCalls, 0, 'slow language_server exit without EPERM must never trigger UAC');
    assert.equal(slowLsRes.restoreFailed, true);
    assert.equal(slowLsSpawns, 1);

    // 0b. probePidAccessDenied reporting EPERM on a surviving PID DOES trigger UAC
    const probed = makeJob('probed-eperm', '70600012-1234-1234-1234-1234567890ab');
    let probeElevateCalls = 0;
    const probedRes = await runRelaunchJob(probed.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [88212],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: () => {},
      probePidAccessDenied: pid => pid === 88212,
      elevateSelf: () => { probeElevateCalls++; return false; },
      spawnProcess: () => assert.fail('must not spawn when Antigravity is still stuck')
    });
    assert.equal(probeElevateCalls, 1, 'probePidAccessDenied EPERM must trigger UAC');
    assert.equal(probedRes.ok, false);

    // 1. User declines UAC on stuck EPERM Antigravity.exe -> .claim stays held during elevateSelf and fails closed
    const declined = makeJob('declined', '70600002-1234-1234-1234-1234567890ab');
    let declineCalls = 0;
    let claimHeldOnDecline = null;
    const declinedRes = await runRelaunchJob(declined.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [88201],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: throwEperm,
      elevateSelf: () => {
        declineCalls++;
        claimHeldOnDecline = existsSync(declined.claimPath);
        return false;
      },
      spawnProcess: () => assert.fail('must not spawn when Antigravity is still stuck')
    });
    assert.equal(declineCalls, 1);
    assert.equal(claimHeldOnDecline, true);
    assert.equal(declinedRes.ok, false);
    assert.equal(declinedRes.reason, 'elevated-process-running');
    assert.equal(existsSync(declined.jobPath), false);
    assert.equal(existsSync(declined.claimPath), false, '.claim must be cleaned up in finally');
    assert.equal(JSON.parse(readFileSync(declined.ackPath, 'utf8')).reason, 'elevated-process-running');

    // 2. Already elevated worker still seeing stuck EPERM PIDs -> never calls elevateSelf again
    const noLoop = makeJob('noloop', '70600003-1234-1234-1234-1234567890ab');
    let loopElevateCalls = 0;
    const noLoopRes = await runRelaunchJob(noLoop.jobPath, {
      ...fastTimings,
      elevated: true,
      expectedUser: 'CORP\\Alice',
      env: aliceEnv,
      listTargetPids: () => [88202],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: throwEperm,
      elevateSelf: () => { loopElevateCalls++; return true; },
      spawnProcess: () => assert.fail('must not spawn when Antigravity is still stuck')
    });
    assert.equal(loopElevateCalls, 0);
    assert.equal(noLoopRes.ok, false);
    assert.equal(noLoopRes.reason, 'elevated-process-running');

    // 3. Stuck elevated language_server during account switch -> requests UAC; if approved hands off after takeover ACK, if declined keeps .claim held while reopening IDE
    const lsSwitchApprove = makeJob('ls-sw-ok', '70600004-1234-1234-1234-1234567890ab', {
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' }
    });
    let lsApproveCalls = 0;
    const lsApproveRes = await runRelaunchJob(lsSwitchApprove.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [],
      listLanguageServerPids: () => [88203],
      gracefulClosePid: () => {},
      forceKillPid: throwEperm,
      elevateSelf: info => {
        lsApproveCalls++;
        assert.equal(info.label, 'language_server');
        setTimeout(() => {
          writeFileSync(lsSwitchApprove.ackPath, JSON.stringify({
            nonce: '70600004-1234-1234-1234-1234567890ab',
            pid: process.pid + 1000,
            elevated: true,
            state: 'ready',
            at: Date.now()
          }));
        }, 25);
        return true;
      },
      spawnProcess: () => assert.fail('should hand off to elevated worker instead of reopening early')
    });
    assert.equal(lsApproveCalls, 1);
    assert.equal(lsApproveRes.ok, true);
    assert.equal(lsApproveRes.elevatedHandoff, true);
    assert.equal(existsSync(lsSwitchApprove.jobPath), true);

    const lsSwitchDecline = makeJob('ls-sw-no', '70600005-1234-1234-1234-1234567890ab', {
      credentialSwitch: { accountId: 'acct-beta', expectedEmail: 'beta@example.com' }
    });
    let lsDeclineSpawns = 0;
    let claimHeldDuringFallbackSpawn = null;
    const lsDeclineRes = await runRelaunchJob(lsSwitchDecline.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [],
      listLanguageServerPids: () => [88204],
      gracefulClosePid: () => {},
      forceKillPid: throwEperm,
      elevateSelf: () => false,
      restoreCredential: async () => assert.fail('must skip restore when language_server survived'),
      spawnProcess: () => {
        lsDeclineSpawns++;
        claimHeldDuringFallbackSpawn = existsSync(lsSwitchDecline.claimPath);
        return { pid: process.pid, on() {}, unref() {} };
      }
    });
    assert.equal(lsDeclineRes.ok, true);
    assert.equal(lsDeclineRes.restoreFailed, true);
    assert.equal(lsDeclineRes.reason, 'elevated-process-running');
    assert.equal(lsDeclineSpawns, 1);
    assert.equal(claimHeldDuringFallbackSpawn, true, '.claim must remain held during fallback reopen after UAC cancel');

    // 4. Non-switch relaunch with stuck EPERM language_server -> skips UAC and relaunches directly
    const lsPlain = makeJob('ls-plain', '70600006-1234-1234-1234-1234567890ab');
    let lsPlainElevateCalls = 0;
    let lsPlainSpawns = 0;
    const lsPlainRes = await runRelaunchJob(lsPlain.jobPath, {
      ...fastTimings,
      env: aliceEnv,
      listTargetPids: () => [],
      listLanguageServerPids: () => [88205],
      gracefulClosePid: () => {},
      forceKillPid: throwEperm,
      elevateSelf: () => { lsPlainElevateCalls++; return true; },
      spawnProcess: () => { lsPlainSpawns++; return { pid: process.pid, on() {}, unref() {} }; }
    });
    assert.equal(lsPlainElevateCalls, 0);
    assert.equal(lsPlainSpawns, 1);
    assert.equal(lsPlainRes.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P0-1: resolveElevationNodePath and elevateWindowsRelaunchWorker enforce strict allowlist, lstatSync.isFile, skip CWD/TEMP, and fail closed without full-path powershell.exe', () => {
  const files = new Set([
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Users\\Alice\\AppData\\Roaming\\Antigravity\\bin\\agy-node.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
    'C:\\Users\\Alice\\Downloads\\node.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Temp\\node.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Temp\\sub\\node.exe',
    'C:\\CustomBin\\node.exe',
    'C:\\CustomBin\\node.cmd',
    'C:\\CustomBin\\cmd.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  ]);
  const symlinks = new Set([
    'C:\\SymlinkBin\\node.exe',
    'C:\\BadWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  ]);
  const dirs = new Set([
    'C:\\DirBin\\node.exe'
  ]);
  const lstat = p => {
    if (symlinks.has(p)) return { isFile: () => false, isSymbolicLink: () => true };
    if (dirs.has(p)) return { isFile: () => false, isSymbolicLink: () => false };
    if (files.has(p)) return { isFile: () => true, isSymbolicLink: () => false };
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  const safeCwd = () => 'C:\\Users\\Alice\\Downloads';
  const baseEnv = {
    TEMP: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\Alice\\AppData\\Local\\Temp'
  };

  // 1. Direct node.exe execPath outside CWD/TEMP
  assert.equal(
    resolveElevationNodePath({ execPath: 'C:\\Program Files\\nodejs\\node.exe', env: baseEnv, lstat, cwd: safeCwd }),
    'C:\\Program Files\\nodejs\\node.exe'
  );

  // 2. Rejects non-Node binaries (Antigravity.exe, cmd.exe, node.cmd), symlinks, directories, CWD node.exe, and TEMP node.exe
  for (const badExec of [
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
    'C:\\CustomBin\\cmd.exe',
    'C:\\CustomBin\\node.cmd',
    'C:\\SymlinkBin\\node.exe',
    'C:\\DirBin\\node.exe',
    'C:\\Users\\Alice\\Downloads\\node.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Temp\\node.exe',
    'C:\\Users\\Alice\\AppData\\Local\\Temp\\sub\\node.exe'
  ]) {
    assert.equal(
      resolveElevationNodePath({ execPath: badExec, env: baseEnv, lstat, cwd: safeCwd }),
      '',
      `must reject untrusted execPath: ${badExec}`
    );
  }

  // 3. Falls back to trusted paths (%APPDATA%\Antigravity\bin\agy-node.exe, %ProgramFiles%\nodejs\node.exe)
  assert.equal(
    resolveElevationNodePath({
      execPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: { ...baseEnv, APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
      lstat,
      cwd: safeCwd
    }),
    'C:\\Users\\Alice\\AppData\\Roaming\\Antigravity\\bin\\agy-node.exe'
  );
  assert.equal(
    resolveElevationNodePath({
      execPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: { ...baseEnv, ProgramFiles: 'C:\\Program Files' },
      lstat,
      cwd: safeCwd
    }),
    'C:\\Program Files\\nodejs\\node.exe'
  );

  // 4. Scans explicit PATH entries strictly skipping empty, relative, UNC, CWD, TEMP/TMP, symlinks, and directories
  assert.equal(
    resolveElevationNodePath({
      execPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: {
        ...baseEnv,
        Path: [
          '',
          '.',
          '.\\bin',
          '\\\\evil\\share\\bin',
          'C:\\Users\\Alice\\Downloads',
          'C:\\Users\\Alice\\AppData\\Local\\Temp',
          'C:\\Users\\Alice\\AppData\\Local\\Temp\\sub',
          'C:\\SymlinkBin',
          'C:\\DirBin',
          '"C:\\CustomBin"'
        ].join(';')
      },
      lstat,
      cwd: safeCwd
    }),
    'C:\\CustomBin\\node.exe'
  );

  // 5. Real filesystem lstatSync check: rejects a real directory named node.exe and accepts a real regular file
  const fsRoot = mkdtempSync(join(tmpdir(), 'agy-elev-lstat-'));
  try {
    if (process.platform === 'win32') {
      const dirBin = join(fsRoot, 'dirbin');
      const goodBin = join(fsRoot, 'goodbin');
      mkdirSync(join(dirBin, 'node.exe'), { recursive: true });
      mkdirSync(goodBin, { recursive: true });
      const realNode = join(goodBin, 'node.exe');
      writeFileSync(realNode, '');
      assert.equal(
        resolveElevationNodePath({
          execPath: join(dirBin, 'node.exe'),
          env: { PATH: `${dirBin};${goodBin}`, TEMP: 'C:\\OtherTemp', TMP: 'C:\\OtherTemp' },
          cwd: () => 'C:\\OtherCwd'
        }),
        realNode
      );
    }
  } finally {
    rmSync(fsRoot, { recursive: true, force: true });
  }

  // 6. elevateWindowsRelaunchWorker passes script/job/--expected-user via env vars, uses SystemRoot or WINDIR, and fails closed if powershell.exe missing or symlinked
  const calls = [];
  const ok = elevateWindowsRelaunchWorker({
    scriptPath: 'C:\\Users\\My User\\plugins\\lib\\relaunch-worker.mjs',
    jobPath: 'C:\\Users\\My User\\data\\relaunch-job.json',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { ...baseEnv, SystemRoot: 'C:\\Windows', USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    lstat,
    cwd: safeCwd,
    runCommand: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0 };
    }
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const psCommand = calls[0].args[calls[0].args.length - 1];
  assert.match(psCommand, /Start-Process -FilePath \$env:AGY_ELEV_BIN -ArgumentList \$env:AGY_ELEV_ARGS -Verb RunAs/);
  assert.equal(psCommand.includes('My User'), false, 'user paths must never be interpolated into PowerShell command text');
  assert.equal(calls[0].opts.env.AGY_ELEV_BIN, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(
    calls[0].opts.env.AGY_ELEV_ARGS,
    '"C:\\Users\\My User\\plugins\\lib\\relaunch-worker.mjs" "C:\\Users\\My User\\data\\relaunch-job.json" "--elevated" "--expected-user=CORP\\Alice"'
  );

  // Supports WINDIR when SystemRoot is absent
  const windirCalls = [];
  assert.equal(elevateWindowsRelaunchWorker({
    scriptPath: 'C:\\Users\\My User\\plugins\\lib\\relaunch-worker.mjs',
    jobPath: 'C:\\Users\\My User\\data\\relaunch-job.json',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { ...baseEnv, WINDIR: 'D:\\Windows', USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    lstat,
    cwd: safeCwd,
    runCommand: cmd => { windirCalls.push(cmd); return { status: 0 }; }
  }), true);
  assert.deepEqual(windirCalls, ['D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);

  // Fails closed when powershell.exe is missing, symlinked, or SystemRoot/WINDIR unset (NEVER invokes bare powershell.exe)
  for (const badPsEnv of [
    { ...baseEnv, USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    { ...baseEnv, SystemRoot: 'C:\\MissingWin', USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    { ...baseEnv, SystemRoot: 'C:\\BadWin', USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    { ...baseEnv, SystemRoot: 'C:\\Windows' } // missing requesting user identity
  ]) {
    assert.equal(elevateWindowsRelaunchWorker({
      scriptPath: 'C:\\Users\\My User\\plugins\\lib\\relaunch-worker.mjs',
      jobPath: 'C:\\Users\\My User\\data\\relaunch-job.json',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: badPsEnv,
      lstat,
      cwd: safeCwd,
      runCommand: () => assert.fail('must fail closed without invoking bare powershell.exe')
    }), false);
  }

  // Non-zero exit (UAC canceled) returns false
  assert.equal(elevateWindowsRelaunchWorker({
    scriptPath: 'C:\\Users\\My User\\plugins\\lib\\relaunch-worker.mjs',
    jobPath: 'C:\\Users\\My User\\data\\relaunch-job.json',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { ...baseEnv, SystemRoot: 'C:\\Windows', USERDOMAIN: 'CORP', USERNAME: 'Alice' },
    lstat,
    cwd: safeCwd,
    runCommand: () => ({ status: 1 })
  }), false);
});

test('P0-2: elevated worker fails closed on Over-The-Shoulder UAC user mismatch before touching vault, dictation tokens, profile, or spawning Antigravity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-ots-mismatch-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, 'fixture');
    const rawProfileDir = join(root, 'Antigravity');
    mkdirSync(rawProfileDir, { recursive: true });
    const profileDir = verifiedSwitchProfileDir(rawProfileDir);
    const scopePath = join(profileDir, 'credential-user-scope');
    writeFileSync(scopePath, 'keep-scope');
    const appStoragePath = join(profileDir, 'app_storage.json');
    writeFileSync(appStoragePath, JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'old@example.com' }));

    const switchId = '70600099-1234-1234-1234-1234567890ab';
    const makeJob = (name, nonce, extra = {}) => {
      const jobPath = join(root, `${name}.json`);
      const ackPath = join(root, `${name}-ack.json`);
      writeFileSync(jobPath, JSON.stringify({
        format: 1,
        nonce,
        requestedAt: Date.now(),
        target,
        args: ['--remote-debugging-port=0'],
        proxyEnabled: false,
        forceHttp1: false,
        proxyEnv: null,
        ownerUser: 'CORP\\Alice',
        profileDir,
        clearScopePath: scopePath,
        clearDictationToken: true,
        onboardingSync: { email: 'beta@example.com', isGcpTos: true, appStoragePath },
        credentialSwitch: {
          accountId: 'acct-beta',
          expectedEmail: 'beta@example.com',
          expectedHash: '0123456789ab',
          switchId
        },
        ackPath,
        ...extra
      }));
      return { jobPath, ackPath };
    };

    // 1. Over-The-Shoulder UAC: BobAdmin runs Alice's job -> fail closed immediately before any side effects
    const ots = makeJob('ots', '70600021-1234-1234-1234-1234567890ab');
    let restoreCalls = 0;
    let dictationCalls = 0;
    let spawnCalls = 0;
    let listCalls = 0;
    const otsRes = await runRelaunchJob(ots.jobPath, {
      elevated: true,
      expectedUser: 'CORP\\Alice',
      env: { USERDOMAIN: 'CORP', USERNAME: 'BobAdmin' },
      listTargetPids: () => { listCalls++; return []; },
      restoreCredential: async () => { restoreCalls++; return { ok: true }; },
      clearDictation: () => { dictationCalls++; },
      spawnProcess: () => { spawnCalls++; return { pid: process.pid, on() {}, unref() {} }; }
    });
    assert.equal(otsRes.ok, false);
    assert.equal(otsRes.reason, 'elevated-user-mismatch');
    assert.equal(listCalls, 0);
    assert.equal(restoreCalls, 0);
    assert.equal(dictationCalls, 0);
    assert.equal(spawnCalls, 0);
    assert.equal(existsSync(scopePath), true, 'must not delete credential-user-scope on user mismatch');
    assert.equal(JSON.parse(readFileSync(appStoragePath, 'utf8'))['agy.onboarding.lastLoginUsername'], 'old@example.com');
    assert.equal(existsSync(ots.jobPath), false);
    const otsAck = JSON.parse(readFileSync(ots.ackPath, 'utf8'));
    assert.equal(otsAck.state, 'failed');
    assert.equal(otsAck.ok, false);
    assert.equal(otsAck.elevated, true);
    assert.equal(otsAck.reason, 'elevated-user-mismatch');
    assert.equal(otsAck.failedSwitchId, switchId);

    // 2. Spoofed expectedUser matching BobAdmin still fails against job.ownerUser (Alice)
    const spoofed = makeJob('spoofed', '70600022-1234-1234-1234-1234567890ab');
    const spoofedRes = await runRelaunchJob(spoofed.jobPath, {
      elevated: true,
      expectedUser: 'CORP\\BobAdmin',
      env: { USERDOMAIN: 'CORP', USERNAME: 'BobAdmin' },
      restoreCredential: async () => assert.fail('must not touch vault on job.ownerUser mismatch'),
      spawnProcess: () => assert.fail('must not spawn on job.ownerUser mismatch')
    });
    assert.equal(spoofedRes.ok, false);
    assert.equal(spoofedRes.reason, 'elevated-user-mismatch');

    // 3. Elevated worker without any expectedUser or job.ownerUser fails closed
    const missingUser = makeJob('missing-user', '70600023-1234-1234-1234-1234567890ab', { ownerUser: undefined });
    const missingUserRes = await runRelaunchJob(missingUser.jobPath, {
      elevated: true,
      env: { USERDOMAIN: 'CORP', USERNAME: 'Alice' },
      restoreCredential: async () => assert.fail('must not touch vault without expected user identity'),
      spawnProcess: () => assert.fail('must not spawn without expected user identity')
    });
    assert.equal(missingUserRes.ok, false);
    assert.equal(missingUserRes.reason, 'elevated-user-mismatch');

    // 4. validateRelaunchJob rejects malformed ownerUser and resolveWindowsUserIdentity formats DOMAIN\USER cleanly
    const badOwner = JSON.parse(readFileSync(
      makeJob('bad-owner', '70600024-1234-1234-1234-1234567890ab', { ownerUser: 'CORP\\Alice;calc' }).jobPath,
      'utf8'
    ));
    assert.equal(validateRelaunchJob(badOwner, { jobPath: join(root, 'bad-owner.json') }).reason, 'invalid-owner-user');
    assert.equal(resolveWindowsUserIdentity({ USERDOMAIN: 'CORP', USERNAME: 'Alice' }), 'CORP\\Alice');
    assert.equal(resolveWindowsUserIdentity({ USERNAME: 'Alice' }), 'Alice');
    assert.equal(resolveWindowsUserIdentity({ USERNAME: 'bad"user' }), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-1 & P2-1: unverified elevated handoff fails closed instead of stranding pendingSwitch, extended TTL applies only to elevated jobs, and executeRelaunchJob ignores global process.argv', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-p1-p2-'));
  try {
    const target = join(root, 'Antigravity.exe');
    writeFileSync(target, 'fixture');
    const rawProfileDir = join(root, 'Antigravity');
    mkdirSync(rawProfileDir, { recursive: true });
    const profileDir = verifiedSwitchProfileDir(rawProfileDir);
    const switchId = '70600088-1234-1234-1234-1234567890ab';
    const aliceEnv = { USERDOMAIN: 'CORP', USERNAME: 'Alice' };

    // 1. Unverified handoff: elevateSelf returns true, but elevated worker never starts -> fail closed with failedSwitchId
    const jobPath1 = join(root, 'stranded.json');
    const ackPath1 = join(root, 'stranded-ack.json');
    const logPath1 = join(root, 'stranded.log');
    const nonce1 = '70600031-1234-1234-1234-1234567890ab';
    writeFileSync(join(root, 'accounts.json'), JSON.stringify({
      accounts: [{ id: 'acct-beta', email: 'beta@example.com', credHash: '0123456789ab' }],
      pendingSwitch: { switchId, targetId: 'acct-beta', profileDir, atMs: Date.now() }
    }));
    writeFileSync(jobPath1, JSON.stringify({
      format: 1,
      nonce: nonce1,
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      ownerUser: 'CORP\\Alice',
      profileDir,
      onboardingSync: null,
      credentialSwitch: {
        accountId: 'acct-beta',
        expectedEmail: 'beta@example.com',
        expectedHash: '0123456789ab',
        switchId
      },
      ackPath: ackPath1,
      logPath: logPath1
    }));

    const unverifiedRes = await runRelaunchJob(jobPath1, {
      env: aliceEnv,
      listTargetPids: () => [88301],
      listLanguageServerPids: () => [],
      gracefulClosePid: () => {},
      forceKillPid: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
      elevateSelf: () => true, // simulates elevated worker killed by AV/EDR before starting
      handoffVerifyTimeoutMs: 70,
      handoffVerifyPollMs: 15,
      settleMs: 5,
      gracefulTimeoutMs: 20,
      forceTimeoutMs: 20,
      pollMs: 10
    });
    assert.equal(unverifiedRes.ok, false);
    assert.equal(unverifiedRes.reason, 'elevated-process-running');
    assert.equal(existsSync(jobPath1), false, 'unverified handoff must clean up job file');
    const unverifiedAck = JSON.parse(readFileSync(ackPath1, 'utf8'));
    assert.equal(unverifiedAck.ok, false);
    assert.equal(unverifiedAck.reason, 'elevated-process-running');
    assert.equal(unverifiedAck.failedSwitchId, switchId, 'must write failedSwitchId so pendingSwitch is not stranded for 5 minutes');
    assert.match(readFileSync(logPath1, 'utf8'), /failed to take over before timeout/);

    // 2. Extended TTL: 75s-old job rejected for non-elevated, accepted for elevated (up to 95s), 96s-old rejected for both
    const now = 1_750_000_000_000;
    const jobPath2 = join(root, 'ttl.json');
    const ackPath2 = join(root, 'ttl-ack.json');
    const baseTtlJob = {
      format: 1,
      nonce: '70600032-1234-1234-1234-1234567890ab',
      requestedAt: now - 75_000,
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      ownerUser: 'CORP\\Alice',
      onboardingSync: null,
      ackPath: ackPath2
    };
    assert.equal(validateRelaunchJob(baseTtlJob, { jobPath: jobPath2, now: () => now, elevated: false }).reason, 'expired-job');
    assert.equal(validateRelaunchJob(baseTtlJob, { jobPath: jobPath2, now: () => now, elevated: true }).valid, true);
    assert.equal(validateRelaunchJob({ ...baseTtlJob, requestedAt: now - 96_000 }, { jobPath: jobPath2, now: () => now, elevated: true }).reason, 'expired-job');
    assert.equal(validateRelaunchJob({ ...baseTtlJob, requestedAt: now + 61_000 }, { jobPath: jobPath2, now: () => now, elevated: true }).reason, 'expired-job');

    // End-to-end elevated runRelaunchJob accepts a 75s-old job after slow UAC confirmation
    writeFileSync(jobPath2, JSON.stringify(baseTtlJob));
    const slowUacRes = await runRelaunchJob(jobPath2, {
      elevated: true,
      expectedUser: 'CORP\\Alice',
      env: aliceEnv,
      now: () => now,
      listTargetPids: () => [],
      listLanguageServerPids: () => [],
      spawnProcess: () => ({ pid: process.pid, on() {}, unref() {} }),
      settleMs: 5,
      postExitSettleMs: 5,
      verifyDelayMs: 5,
      pollMs: 10
    });
    assert.equal(slowUacRes.ok, true);

    // 3. P2-1: executeRelaunchJob relies on deps.elevated rather than global process.argv
    const jobPath3 = join(root, 'argv-hygiene.json');
    const ackPath3 = join(root, 'argv-hygiene-ack.json');
    writeFileSync(jobPath3, JSON.stringify({
      format: 1,
      nonce: '70600033-1234-1234-1234-1234567890ab',
      requestedAt: Date.now(),
      target,
      args: ['--remote-debugging-port=0'],
      proxyEnabled: false,
      forceHttp1: false,
      proxyEnv: null,
      ownerUser: 'CORP\\Alice',
      onboardingSync: null,
      ackPath: ackPath3
    }));
    const savedArgv = [...process.argv];
    process.argv.push('--elevated');
    let elevateCalledWithArgvPolluted = 0;
    try {
      const res3 = await runRelaunchJob(jobPath3, {
        env: aliceEnv,
        listTargetPids: () => [88303],
        listLanguageServerPids: () => [],
        gracefulClosePid: () => {},
        forceKillPid: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; },
        elevateSelf: () => { elevateCalledWithArgvPolluted++; return false; },
        settleMs: 5,
        gracefulTimeoutMs: 20,
        forceTimeoutMs: 20,
        pollMs: 10
      });
      assert.equal(res3.ok, false);
      assert.equal(elevateCalledWithArgvPolluted, 1, 'deps.elevated=false must not be overridden by global process.argv');
    } finally {
      process.argv.length = 0;
      process.argv.push(...savedArgv);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #706: runRelaunchWorkerCli forwards --elevated and --expected-user when detaching and passes them to runJob', async t => {
  const scriptPath = resolve('scripts/relaunch-worker.mjs');
  const jobPath = resolve('relaunch-job.json');

  // 1. Inline execution with --elevated and --expected-user passes both to runJob
  const runJob = t.mock.fn(async () => ({ ok: true }));
  const inlineCode = await runRelaunchWorkerCli(scriptPath, {
    jobPath,
    argv: [jobPath, '--elevated', '--expected-user=CORP\\Alice'],
    platform: 'win32',
    env: {},
    runJob,
    exitProcess: t.mock.fn()
  });
  assert.equal(inlineCode, 0);
  assert.deepEqual(runJob.mock.calls.map(c => c.arguments), [[jobPath, { elevated: true, expectedUser: 'CORP\\Alice' }]]);

  // 2. Detached grandchild forwards --elevated and --expected-user in argv
  const unref = t.mock.fn();
  const spawnProcess = t.mock.fn(() => ({ pid: 9090, unref }));
  const exitProcess = t.mock.fn();
  await runRelaunchWorkerCli(scriptPath, {
    jobPath,
    argv: [jobPath, '--elevated', '--expected-user=CORP\\Alice'],
    platform: 'win32',
    env: { AGY_RELAUNCH_FROM_CMD: '1' },
    execPath: process.execPath,
    spawnProcess,
    runJob: t.mock.fn(),
    exitProcess
  });
  assert.deepEqual(spawnProcess.mock.calls[0].arguments[1], [scriptPath, jobPath, '--elevated', '--expected-user=CORP\\Alice']);
  assert.deepEqual(exitProcess.mock.calls.map(c => c.arguments), [[0]]);
});
