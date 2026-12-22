import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { collectPackage, optionalComponentSetting, sha256, validatePackage, writePackage } from '../lib/package.mjs';
import { atomicJson, installationPaths, installPlugin, resolveWindowsSidecarNodeCommand, updateInstalledComponentSettings } from '../lib/lifecycle.mjs';

import { createSettingsStore } from '../lib/settings.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;
const repoRoot = resolve('.');
const bundle = collectPackage(repoRoot);
const noopStop = async () => {};

function createSandbox(homeName = 'home') {
  const root = mkdtempSync(join(tmpdir(), 'agy-pack-'));
  const home = join(root, homeName);
  const paths = installationPaths(home);
  mkdirSync(join(paths.root, 'config'), { recursive: true });
  atomicJson(paths.config, { plugins: {}, userSettings: { language: 'zh-CN' } });
  return {
    root,
    home,
    paths,
    clean: () => rmSync(root, { recursive: true, force: true })
  };
}

test('Issue #138: repository sidecars/inspector/sidecar.json stays untouched with command "node"', () => {
  const repoSidecar = JSON.parse(readFileSync(join(repoRoot, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
  assert.equal(repoSidecar.command, 'node');
});

test('collectPackage includes non-VBS Windows relaunch/launcher runtime files, custom-css-themes module, and zero .vbs scripts', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  assert.equal(paths.has('lib/custom-css-themes.mjs'), true);
  assert.equal(paths.has('lib/relaunch-worker.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-worker.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-antigravity.cmd'), true);
  assert.equal(paths.has('scripts/launch-windows.mjs'), true);
  assert.equal(paths.has('scripts/relaunch-antigravity.vbs'), false);
  assert.equal([...paths].some(p => p.toLowerCase().endsWith('.vbs')), false);
  assert.equal(existsSync(join(repoRoot, 'scripts', 'relaunch-antigravity.vbs')), false);
});

test('Issue #138: resolveWindowsSidecarNodeCommand is a no-op on non-win32 and on healthy ASCII Windows users', () => {
  let probed = 0;
  let searched = 0;
  const probeNode = () => { probed += 1; return { exit: 0, version: 'v22.14.0' }; };
  const findNodeInPath = () => { searched += 1; return ['C:\\Program Files\\nodejs\\node.exe']; };

  for (const platform of ['darwin', 'linux']) {
    const res = resolveWindowsSidecarNodeCommand({
      platform,
      home: '/Users/张三',
      env: { USERPROFILE: '/Users/张三', APPDATA: '/Users/张三/AppData' },
      execPath: '/usr/local/bin/node',
      probeNode,
      findNodeInPath
    });
    assert.deepEqual(res, { patched: false, command: 'node', reason: 'non-windows' });
  }
  assert.equal(probed, 0);
  assert.equal(searched, 0);

  // Pure-ASCII Windows user with working agy-node.cmd -> no-op
  const dir = mkdtempSync(join(tmpdir(), 'agy-win-ascii-'));
  try {
    const appData = join(dir, 'AppData', 'Roaming');
    const agyNodeCmd = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    mkdirSync(join(appData, 'Antigravity', 'bin'), { recursive: true });
    writeFileSync(agyNodeCmd, '@echo off\r\necho v22.14.0\r\n');

    const res = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      probeNode: cmd => {
        probed += 1;
        assert.equal(cmd, agyNodeCmd);
        return { exit: 0, version: 'v22.14.0\r\n' };
      },
      findNodeInPath
    });
    assert.deepEqual(res, { patched: false, command: 'node', reason: 'not-needed' });
    assert.equal(probed, 1);
    assert.equal(searched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #138: resolveWindowsSidecarNodeCommand checks ASCII execPath first, then filters where.exe candidates >= 22.13', () => {
  const probed = [];
  // 1. Pure-ASCII execPath >= 22.13 wins immediately
  const direct = resolveWindowsSidecarNodeCommand({
    platform: 'win32',
    home: 'C:\\Users\\张三',
    env: { USERPROFILE: 'C:\\Users\\张三', APPDATA: 'C:\\Users\\张三\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    probeNode: cmd => {
      probed.push(cmd);
      return { exit: 0, version: 'v22.13.0\r\n' };
    },
    findNodeInPath: () => ['C:\\Other\\node.exe']
  });
  assert.equal(direct.patched, true);
  assert.equal(direct.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(probed, ['C:\\Program Files\\nodejs\\node.exe']);

  // 2. Non-ASCII execPath / Electron execPath / old node.exe skipped in favor of working ASCII node.exe >= 22.13
  const probed2 = [];
  const fallback = resolveWindowsSidecarNodeCommand({
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { USERPROFILE: 'C:\\Users\\Alice', APPDATA: 'C:\\Users\\测试\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
    probeNode: cmd => {
      probed2.push(cmd);
      if (cmd === 'C:\\OldNode\\node.exe') return { exit: 0, version: 'v22.12.9\r\n' };
      if (cmd === 'C:\\BrokenNode\\node.exe') return { exit: 1, version: '' };
      if (cmd === 'D:\\Tools\\nodejs\\node.exe') return { exit: 0, version: 'v22.14.1\r\n' };
      return { exit: 1, version: '' };
    },
    findNodeInPath: () => [
      'C:\\Users\\测试\\AppData\\Roaming\\nvm\\v22.14.0\\node.exe',
      'C:\\Program Files\\Antigravity\\bin\\agy-node.cmd',
      'C:\\OldNode\\node.exe',
      'c:\\oldnode\\node.exe',
      'C:\\BrokenNode\\node.exe',
      'D:\\Tools\\nodejs\\node.exe'
    ]
  });
  assert.equal(fallback.patched, true);
  assert.equal(fallback.command, 'D:\\Tools\\nodejs\\node.exe');
  assert.deepEqual(probed2, [
    'C:\\OldNode\\node.exe',
    'C:\\BrokenNode\\node.exe',
    'D:\\Tools\\nodejs\\node.exe'
  ]);
});

test('Issue #138: real Windows agy-node.cmd probing detects working vs broken .cmd scripts', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy cmd probe '));
  try {
    const appData = join(dir, 'AppData', 'Roaming');
    const binDir = join(appData, 'Antigravity', 'bin');
    const agyNodeCmd = join(binDir, 'agy-node.cmd');
    mkdirSync(binDir, { recursive: true });

    // Working agy-node.cmd -> no-op
    writeFileSync(agyNodeCmd, '@echo off\r\necho v22.14.0\r\n');
    const healthy = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: process.execPath
    });
    assert.equal(healthy.patched, false);
    assert.equal(healthy.reason, 'not-needed');

    // Broken agy-node.cmd -> triggers self-healing
    writeFileSync(agyNodeCmd, '@echo off\r\necho cannot find path >&2\r\nexit /b 1\r\n');
    const healed = resolveWindowsSidecarNodeCommand({
      platform: 'win32',
      home: join(dir, 'home'),
      env: { USERPROFILE: join(dir, 'home'), APPDATA: appData },
      execPath: process.execPath
    });
    if (/[^\x20-\x7e]/.test(process.execPath) || !/(?:^|[\\/])node\.exe$/i.test(process.execPath)) {
      assert.ok(healed.patched || Boolean(healed.warning));
    } else {
      assert.equal(healed.patched, true);
      assert.equal(healed.command, process.execPath);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #138: installPlugin leaves ASCII Windows users untouched with command "node" and valid receipt sha256', async () => {
  const s = createSandbox('ascii-user');
  try {
    const appData = join(s.root, 'AppData', 'Roaming');
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: appData },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      probeNode: () => { throw new Error('Should not probe when ASCII user has no broken agy-node.cmd'); },
      findNodeInPath: () => { throw new Error('Should not search PATH on no-op'); }
    });

    assert.equal(result.sidecarNodeWarning, undefined);
    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    const sidecar = JSON.parse(sidecarBytes.toString('utf8'));
    assert.equal(sidecar.command, 'node');

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin patches sidecar.json to pure-ASCII node.exe for non-ASCII Windows users and updates receipt sha256', async () => {
  const s = createSandbox('用户目录');
  try {
    createSettingsStore(s.paths.data).set({ externalSubagents: true });
    const asciiNode = 'C:\\Program Files\\nodejs\\node.exe';
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: join(s.home, 'AppData', 'Roaming') },
      execPath: 'C:\\Users\\用户目录\\AppData\\Local\\nvm\\v22.14.0\\node.exe',
      probeNode: cmd => cmd === asciiNode ? { exit: 0, version: 'v22.15.0\r\n' } : { exit: 1, version: '' },
      findNodeInPath: () => [asciiNode]
    });

    assert.equal(result.version, bundle.version);
    assert.equal(result.sidecarNodeWarning, undefined);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    const sidecar = JSON.parse(sidecarBytes.toString('utf8'));
    assert.equal(sidecar.command, asciiNode);
    assert.deepEqual(sidecar.args, ['main.mjs']);

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes), 'Receipt sha256 must match patched sidecar.json');
    const hooks = JSON.parse(readFileSync(join(s.paths.installed, 'hooks.json'), 'utf8'));
    const hookScript = join(s.paths.installed, 'scripts', 'external-worker-hook.mjs');
    assert.equal(hooks['agy-powertools/external-wakeup'].PreToolUse[0].hooks[0].command, `"${asciiNode}" "${hookScript}"`);

    // Repo sidecar.json must remain untouched
    const repoSidecar = JSON.parse(readFileSync(join(repoRoot, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
    assert.equal(repoSidecar.command, 'node');
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin patches sidecar.json when %APPDATA%\\Antigravity\\bin\\agy-node.cmd fails --version', async () => {
  const s = createSandbox('ascii-broken-cmd');
  try {
    const appData = join(s.root, 'AppData', 'Roaming');
    const agyNodeCmd = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    mkdirSync(join(appData, 'Antigravity', 'bin'), { recursive: true });
    writeFileSync(agyNodeCmd, '@echo off\r\nexit /b 1\r\n');

    const asciiNode = 'D:\\NodeJS\\node.exe';
    const probed = [];
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: appData },
      execPath: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
      probeNode: cmd => {
        probed.push(cmd);
        if (cmd === agyNodeCmd) return { exit: 1, version: 'The system cannot find the path specified.' };
        if (cmd === asciiNode) return { exit: 0, version: 'v23.2.0\r\n' };
        return { exit: 1, version: '' };
      },
      findNodeInPath: () => [asciiNode]
    });

    assert.equal(result.sidecarNodeWarning, undefined);
    assert.deepEqual(probed, [agyNodeCmd, asciiNode]);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    assert.equal(JSON.parse(sidecarBytes.toString('utf8')).command, asciiNode);

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));
  } finally {
    s.clean();
  }
});

test('Issue #138: installPlugin keeps command "node" and returns a clean Chinese sidecarNodeWarning when no ASCII node >= 22.13 exists', async () => {
  const s = createSandbox('非ASCII用户');
  try {
    const result = await installPlugin({
      bundle,
      home: s.home,
      stop: noopStop,
      platform: 'win32',
      env: { USERPROFILE: s.home, APPDATA: join(s.home, 'AppData', 'Roaming') },
      execPath: 'C:\\Users\\非ASCII用户\\node\\node.exe',
      probeNode: () => ({ exit: 0, version: 'v20.18.0\r\n' }),
      findNodeInPath: () => ['C:\\OldNode\\node.exe', 'C:\\Users\\非ASCII用户\\node\\node.exe']
    });

    assert.equal(typeof result.sidecarNodeWarning, 'string');
    assert.match(result.sidecarNodeWarning, /ASCII/);
    assert.match(result.sidecarNodeWarning, /22\.13/);
    assert.equal(FORBIDDEN_DOT_RE.test(result.sidecarNodeWarning), false);

    const sidecarPath = join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json');
    const sidecarBytes = readFileSync(sidecarPath);
    assert.equal(JSON.parse(sidecarBytes.toString('utf8')).command, 'node');

    const receipt = JSON.parse(readFileSync(join(s.paths.installed, '.agy-install.json'), 'utf8'));
    const entry = receipt.files.find(f => f.path === 'sidecars/inspector/sidecar.json');
    assert.equal(entry?.sha256, sha256(sidecarBytes));

    // Verify scripts/install.mjs surfaces sidecarNodeWarning to users
    const installScript = readFileSync(join(repoRoot, 'scripts', 'install.mjs'), 'utf8');
    assert.match(installScript, /result\.sidecarNodeWarning/);
    assert.equal(FORBIDDEN_DOT_RE.test(installScript), false);
  } finally {
    s.clean();
  }
});

test('Issue #138: scripts/install.mjs end-to-end CLI installs cleanly into a sandboxed home', () => {
  const s = createSandbox(process.platform === 'win32' ? '中文测试用户' : 'cli-home');
  try {
    const run = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'install.mjs'), '--home', s.home, '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const parsed = JSON.parse(run.stdout.trim());
    assert.equal(parsed.version, bundle.version);
    assert.equal(existsSync(join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json')), true);

    const installedSidecar = JSON.parse(readFileSync(join(s.paths.installed, 'sidecars', 'inspector', 'sidecar.json'), 'utf8'));
    if (process.platform === 'win32' && !/[^\x20-\x7e]/.test(process.execPath) && /(?:^|[\\/])node\.exe$/i.test(process.execPath)) {
      assert.equal(installedSidecar.command, process.execPath);
      assert.equal(parsed.sidecarNodeWarning, undefined);
    } else {
      assert.ok(installedSidecar.command === 'node' || !/[^\x20-\x7e]/.test(installedSidecar.command));
    }
  } finally {
    s.clean();
  }
});

test('PR #196 package manifest includes lib/prompt-enhancer.mjs and validatePackage enforces it as required', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  assert.equal(paths.has('lib/prompt-enhancer.mjs'), true);
  assert.equal(paths.has('lib/native-beta-ai.js'), true);

  const withoutEnhancer = {
    ...bundle,
    files: bundle.files.filter(f => f.path !== 'lib/prompt-enhancer.mjs')
  };
  assert.throws(() => validatePackage(withoutEnhancer), /lib\/prompt-enhancer\.mjs/);
});

test('PR #164 package manifest includes all 4 Office Preview modules and validatePackage enforces each as required', () => {
  const paths = new Set(bundle.files.map(f => f.path));
  const officeRequired = [
    'lib/office-preview.mjs',
    'lib/office-preview-vendor.js',
    'lib/native-office-preview.js',
    'lib/sidecar-office-ui.mjs'
  ];
  for (const requiredPath of officeRequired) {
    assert.equal(paths.has(requiredPath), true, `missing ${requiredPath} in bundle`);
    const missingOne = {
      ...bundle,
      files: bundle.files.filter(f => f.path !== requiredPath)
    };
    assert.throws(() => validatePackage(missingOne), new RegExp(requiredPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});


test('WebDAV runtime and locale modules are required in release archives', () => {
  const required = [
    'lib/locales/webdav.mjs',
    ...['client', 'keyring', 'local', 'snapshot', 'sync'].map(name => `lib/webdav-${name}.mjs`)
  ];
  for (const path of required) {
    assert(bundle.files.some(file => file.path === path));
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
});

const optionalPaths = [
  ['hooks.json', 'externalSubagents'],
  ['mcp_config.json', 'externalSubagents'],
  ['skills/external-subagent/SKILL.md', 'externalSubagents'],
  ['skills/branch-session/SKILL.md', 'responseBranch']
];

test('optional component matching is limited to managed files and skill trees', () => {
  for (const [path, key] of optionalPaths) assert.equal(optionalComponentSetting(path), key);
  assert.equal(optionalComponentSetting('rules/AGENTS.md'), undefined);
  assert.equal(optionalComponentSetting('skills/external-subagent-extra/SKILL.md'), undefined);
  assert.equal(optionalComponentSetting('rules/other.md'), undefined);
  assert.equal(optionalComponentSetting('scripts/external-agent-mcp.mjs'), undefined);
});

test('install and settings changes keep pristine optional files and a receipt for the installed tree', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = update => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update);
  function check() {
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    for (const file of receipt.files) assert.equal(sha256(readFileSync(join(s.paths.installed, file.path))), file.sha256);
    for (const [path, key] of optionalPaths) {
      const enabled = settings.get()[key];
      const optEntry = receipt.optionalFiles.find(file => file.path === path);
      assert.ok(optEntry, path);
      if (path !== 'hooks.json') {
        const bundled = bundle.files.find(file => file.path === path);
        assert.deepEqual(optEntry, { path, sha256: bundled.sha256 });
      }
      assert.equal(existsSync(join(s.paths.installed, path)), enabled, path);
      assert.equal(receipt.files.some(file => file.path === path), enabled, path);
      assert.equal(sha256(readFileSync(join(s.paths.data, 'optional-components', optEntry.sha256))), optEntry.sha256);
    }
  }
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  check();
  assert.equal(existsSync(join(s.paths.installed, 'skills', 'external-subagent')), false);
  await sync(() => settings.set({ externalSubagents: true, responseBranch: false }));
  check();
  assert.equal(existsSync(join(s.paths.installed, 'skills', 'branch-session')), false);
  await sync(() => settings.reset());
  check();
});

test('Issue #757: legacy receipts migrate hooks.json into optionalFiles and disable it when externalSubagents is off', async t => {
  const s = createSandbox();
  t.after(s.clean);
  const settings = createSettingsStore(s.paths.data);
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  const sync = (update, opts) => updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings, update, opts);
  settings.set({ externalSubagents: true });
  await installPlugin({ bundle, home: s.home, stop: noopStop });
  // Simulate a pre-#757 receipt that already tracked 3 optionalFiles while hooks.json remained in files.
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const hooksFile = receipt.files.find(file => file.path === 'hooks.json');
  assert.ok(hooksFile);
  receipt.optionalFiles = receipt.optionalFiles.filter(file => file.path !== 'hooks.json');
  atomicJson(receiptPath, receipt);
  settings.set({ externalSubagents: false });

  await sync(() => settings.get(), { legacyOnly: true });
  assert.equal(existsSync(join(s.paths.installed, 'hooks.json')), false);
  const migrated = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.deepEqual(migrated.optionalFiles.find(file => file.path === 'hooks.json'), hooksFile);
  assert.equal(migrated.files.some(file => file.path === 'hooks.json'), false);

  await sync(() => settings.set({ externalSubagents: true }));
  assert.equal(existsSync(join(s.paths.installed, 'hooks.json')), true);
  assert.equal(sha256(readFileSync(join(s.paths.installed, 'hooks.json'))), hooksFile.sha256);
});

test('checkout and worktree destinations keep source files during install and live synchronization', async t => {
  const s = createSandbox();
  t.after(s.clean);
  writePackage(bundle, s.paths.installed);
  writeFileSync(join(s.paths.installed, '.git'), 'gitdir: example');
  const receiptPath = join(s.paths.installed, '.agy-install.json');
  atomicJson(receiptPath, { files: bundle.files.map(({ path, sha256 }) => ({ path, sha256 })) });
  const settings = createSettingsStore(s.paths.data);
  await updateInstalledComponentSettings({ home: s.home, pluginDir: s.paths.installed, dataDir: s.paths.data }, settings,
    () => settings.set({ externalSubagents: false, responseBranch: false }));
  await assert.rejects(installPlugin({ bundle, home: s.home, stop: noopStop }), /源码仓库/);
  for (const [path] of optionalPaths) {
    assert.equal(sha256(readFileSync(join(s.paths.installed, path))), bundle.files.find(file => file.path === path).sha256);
  }
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(receiptPath, 'utf8')), 'optionalFiles'), false);
  assert.equal(existsSync(join(s.paths.data, 'optional-components')), false);
});

test('safety monitor runtime and locale modules are required in release archives', () => {
  for (const path of ['lib/safety-monitor.mjs', 'lib/locales/safety-monitor.mjs']) {
    assert(bundle.files.some(file => file.path === path));
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
});

test('Wave 4 Claude bridge, companion mods registry/docs, and locale modules are required in release archives and update bootstrap', () => {
  const wave4Required = [
    'lib/claude-bridge.mjs',
    'lib/companion-mods.mjs',
    'lib/locales/wave4.mjs',
    'plugins/registry.json',
    'docs/COMPANION_PLUGINS.md'
  ];
  for (const path of wave4Required) {
    assert(bundle.files.some(file => file.path === path), `bundle must include ${path}`);
    const files = bundle.files.filter(file => file.path !== path);
    assert.throws(() => validatePackage({ ...bundle, files }), error => error.message.includes(path));
  }
  const updateMgrSrc = readFileSync(join(repoRoot, 'lib', 'update-manager.mjs'), 'utf8');
  assert.ok(updateMgrSrc.includes("'locales/wave4'"), 'update-manager.mjs must bootstrap locales/wave4');
});
