import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { toZhTw } from './zh-tw.mjs';

function findPreloadJs(env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const path of candidates) {
    if (existsSync(path)) {
      try { return readFileSync(path, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('请求格式无效')); }
    });
    req.on('error', reject);
  });
}

import { getLocalePack, SUPPORTED_LANGUAGES } from './locales/index.mjs';
import { createOfficePreviewRequestHandler } from './sidecar-office-ui.mjs';

export function renderAuxPaneHtml({ version = '', language = 'zh-CN' } = {}) {
  const initialLang = SUPPORTED_LANGUAGES.includes(language) ? language : 'zh-CN';
  const zhTwCopy = {
    upgradeTitle: toZhTw('需要重启 Antigravity 以启用 Powertools 插件'),
    upgradeDesc: toZhTw('当前客户端未开启本地调试端口（首次安装、客户端升级或从无参数快捷方式启动时会出现）。后台已尝试自动修复常用快捷方式，点击下方按钮可带参数重启；若无法自动重启，请完全退出客户端后从快捷方式或终端手动启动。'),
    compatTitlePrefix: toZhTw('检测到 Antigravity '),
    compatTitleSuffix: toZhTw(' 与当前插件暂不兼容'),
    compatTitleFallback: toZhTw('检测到 Antigravity 升级导致当前插件暂不兼容'),
    compatDesc: toZhTw('客户端升级后部分原生界面组件发生变化，左侧栏 Powertools 入口暂时无法挂载。无需手动重装，可直接在此处检查并一键更新到适配版本。'),
    activeTitle: toZhTw('Powertools 运行正常'),
    activeDesc: toZhTw('原生输入框圆环、紧凑排版、原位消息编辑与左侧栏 Powertools 面板均已启用。'),
    disabledTitle: toZhTw('Powertools 当前已暂停'),
    disabledDesc: '重新啟用後即可恢復 Powertools 功能。',
    reenable: '重新啟用 Powertools',
    reenableFailed: '無法重新啟用 Powertools，請重試。',
    sshTitle: toZhTw('当前处于 SSH 远端模式'),
    sshDesc: toZhTw('远端主机上没有本地 Antigravity 桌面调试接口，远端服务无法直接接管本地客户端界面。请在本地桌面端安装 Powertools，开启本地客户端后即可自动增强远程 SSH 窗口并实时同步远端会话统计。'),
    relaunch: toZhTw('立即重启启用'),
    relaunchProxy: toZhTw('带代理重启启用'),
    proxyPendingDesc: toZhTw('已开启免 TUN 本地代理但当前窗口尚未生效，点击下方按钮可带完整代理参数重启 Antigravity。'),
    relaunching: toZhTw('正在重启 Antigravity…'),
    relaunchSent: toZhTw('已触发后台重启，正在关闭并重新打开 Antigravity，请稍候…'),
    relaunchTimeout: toZhTw('等待重启超时，请完全退出 Antigravity（含系统托盘）后从桌面/开始菜单快捷方式重新打开，或在终端运行下方命令。'),
    relaunchBlocked: toZhTw('自动重启未启动或被安全软件拦截，请完全退出 Antigravity（含系统托盘）后手动重新打开，或在终端运行下方命令。'),
    relaunchFailed: toZhTw('自动重启失败，请完全退出 Antigravity 后手动重新打开，或在终端运行下方命令。'),
    macAutoRelaunchTitle: toZhTw('冷启动自动重启启用（macOS）'),
    macAutoRelaunchDesc: toZhTw('直接打开原版 Antigravity 时若未检测到调试端口，自动带参数重启一次启用插件（内置防循环保护，无需第二个图标）；关闭后可随时手动点击上方按钮重启。'),
    copyCmd: toZhTw('复制启动命令'),
    copiedCmd: toZhTw('已复制命令'),
    copyDiag: toZhTw('复制诊断信息'),
    copiedDiag: toZhTw('已复制诊断信息'),
    checkUpdate: toZhTw('检查插件更新'),
    checkingUpdate: toZhTw('正在检查更新…'),
    installUpdatePrefix: toZhTw('立即更新到 v'),
    installUpdateFallback: toZhTw('立即更新'),
    updating: toZhTw('正在更新…'),
    openDownload: toZhTw('打开下载页'),
    upToDate: toZhTw('已是最新版本'),
    upToDateCompat: toZhTw('已是当前最新版本（如刚升级 Antigravity，请稍候作者发布适配版后再次检查）'),
    availablePrefix: toZhTw('发现适配新版 v'),
    availableSuffix: toZhTw('，点击下方按钮即可一键校验更新。'),
    checkFailed: toZhTw('检查更新失败，请检查网络连接或稍后重试。'),
    rateLimited: toZhTw('检查次数过多，请稍后重试。'),
    noRelease: toZhTw('暂未检测到可用正式版本。'),
    progress: {
      preparing: toZhTw('正在准备更新…'),
      downloading: toZhTw('正在下载安装包…'),
      verifying: toZhTw('正在校验 SHA-256…'),
      installing: toZhTw('正在安装并启动新版本…'),
      completed: toZhTw('更新完成，插件正在重新接入窗口…'),
      'rolled-back': toZhTw('更新启动失败，已自动回滚至旧版本。'),
      failed: toZhTw('更新失败，请稍后重试。')
    }
  };
  return `<!doctype html>
<html lang="${initialLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Powertools</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: light dark;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--background, #fafafa);
      color: var(--foreground, #1f2328);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      background: var(--card, rgba(127, 127, 127, 0.05));
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 500;
      color: var(--muted-foreground, #667085);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f59e0b;
      flex-shrink: 0;
    }
    .dot[data-healthy="true"] {
      background: #16a34a;
    }
    .dot[data-state="incompatible"] {
      background: #dc2626;
    }
    h1 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      line-height: 1.45;
    }
    p {
      margin: 0;
      font-size: 12px;
      color: var(--muted-foreground, #667085);
      line-height: 1.55;
    }
    button, a.btn {
      appearance: none;
      border: 0;
      border-radius: 8px;
      padding: 8px 14px;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      background: var(--primary, #2563eb);
      color: var(--primary-foreground, #ffffff);
      transition: opacity 120ms ease;
      align-self: flex-start;
    }
    button:hover:not(:disabled), a.btn:hover { opacity: 0.9; }
    button:disabled { opacity: 0.6; cursor: default; }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    button.secondary, a.btn.secondary {
      background: var(--secondary, rgba(127, 127, 127, 0.14));
      color: var(--foreground, #1f2328);
    }
    .cmd-box {
      font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.1));
      color: var(--foreground, #1f2328);
      word-break: break-all;
      user-select: all;
    }
    .meta {
      font-size: 11px;
      color: var(--muted-foreground, #667085);
      font-variant-numeric: tabular-nums;
      line-height: 1.5;
    }
    .toggle-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--secondary, rgba(127, 127, 127, 0.08));
      border: 1px solid var(--border, rgba(127, 127, 127, 0.16));
    }
    .toggle-row-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
    .toggle-row-title { font-size: 12px; font-weight: 600; color: var(--foreground, #1f2328); }
    .toggle-row-desc { font-size: 11px; line-height: 1.45; color: var(--muted-foreground, #667085); }
    .toggle-row input[type=checkbox] { width: 16px; height: 16px; margin-top: 2px; flex: none; accent-color: var(--primary, #2563eb); cursor: pointer; }
    .update-box {
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.18));
      padding-top: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .update-notes {
      margin: 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.08));
      color: var(--muted-foreground, #667085);
      font: 11px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 140px;
      overflow: auto;
    }
  </style>
</head>
<body>
  <section class="card" id="root">
    <div class="badge"><span class="dot" id="dot"></span><span id="state-text">Agy Powertools ${version}</span></div>
    <h1 id="title"></h1>
    <p id="desc"></p>
    <label class="toggle-row" id="mac-auto-relaunch-row" hidden>
      <span class="toggle-row-text">
        <span class="toggle-row-title" id="mac-auto-relaunch-title"></span>
        <span class="toggle-row-desc" id="mac-auto-relaunch-desc"></span>
      </span>
      <input type="checkbox" id="mac-auto-relaunch-toggle" />
    </label>
    <div class="cmd-box" id="compat-box" hidden></div>
    <div class="actions" id="primary-actions" hidden>
      <button type="button" id="reenable-btn" hidden></button>
      <button type="button" id="relaunch-btn" hidden></button>
      <button type="button" id="copy-cmd-btn" class="secondary" hidden></button>
      <button type="button" id="copy-diag-btn" class="secondary" hidden></button>
    </div>
    <div class="cmd-box" id="cmd-box" hidden></div>
    <div class="meta" id="feedback" hidden></div>
    <div class="update-box" id="update-box">
      <div class="actions">
        <button type="button" id="check-update-btn" class="secondary"></button>
        <button type="button" id="install-update-btn" hidden></button>
        <a id="download-link" class="btn secondary" target="_blank" rel="noopener noreferrer" hidden></a>
      </div>
      <div class="meta" id="update-feedback" hidden></div>
      <pre class="update-notes" id="update-notes" hidden></pre>
    </div>
  </section>
  <script>
    (() => {
      const params = new URLSearchParams(location.search);
      const token = params.get('token') || '';
      const dot = document.getElementById('dot');
      const stateText = document.getElementById('state-text');
      const title = document.getElementById('title');
      const desc = document.getElementById('desc');
      const macAutoRow = document.getElementById('mac-auto-relaunch-row');
      const macAutoTitle = document.getElementById('mac-auto-relaunch-title');
      const macAutoDesc = document.getElementById('mac-auto-relaunch-desc');
      const macAutoToggle = document.getElementById('mac-auto-relaunch-toggle');
      const compatBox = document.getElementById('compat-box');
      const primaryActions = document.getElementById('primary-actions');
      const btn = document.getElementById('relaunch-btn');
      const reenableBtn = document.getElementById('reenable-btn');
      const copyBtn = document.getElementById('copy-cmd-btn');
      const copyDiagBtn = document.getElementById('copy-diag-btn');
      const cmdBox = document.getElementById('cmd-box');
      const feedback = document.getElementById('feedback');
      const updateBox = document.getElementById('update-box');
      const checkBtn = document.getElementById('check-update-btn');
      const installBtn = document.getElementById('install-update-btn');
      const downloadLink = document.getElementById('download-link');
      const updateFeedback = document.getElementById('update-feedback');
      const updateNotes = document.getElementById('update-notes');

      let currentLang = ${JSON.stringify(initialLang)};
      let currentVersion = ${JSON.stringify(version)};
      let manualCommand = '';
      let lastCompatError = '';
      let lastClientVersion = '';
      let autoCheckedCompat = false;
      let busy = false;
      let checkingUpdate = false;
      let updatePhase = 'idle';
      let nextUpdateRequest = 0;
      let lastAppliedUpdateRequest = 0;
      let statusPollInFlight = 0;
      let lastAppliedStatusRequest = 0;
      let availableUpdate = null;
      let lastUpdateActionAt = 0;
      let relaunchTimer = null;
      let keepRelaunchNotice = false;
      let relaunchNoticeForProxy = false;
      let lastProxyMismatch = false;
      let updatePollTimer = null;
      const statusPollInterval = 3000;
      const updatePollInterval = 900;
      // Both endpoints allow about 18 seconds of failed polls before pausing.
      const statusPollErrorLimit = 6;
      const updatePollErrorLimit = 7;

      const copy = {
        'zh-CN': {
          upgradeTitle: '需要重启 Antigravity 以启用 Powertools 插件',
          upgradeDesc: '当前客户端未开启本地调试端口（首次安装、客户端升级或从无参数快捷方式启动时会出现）。后台已尝试自动修复常用快捷方式，点击下方按钮可带参数重启；若无法自动重启，请完全退出客户端后从快捷方式或终端手动启动。',
          compatTitle: ver => ver ? ('检测到 Antigravity ' + ver + ' 与当前插件暂不兼容') : '检测到 Antigravity 升级导致当前插件暂不兼容',
          compatDesc: '客户端升级后部分原生界面组件发生变化，左侧栏 Powertools 入口暂时无法挂载。无需手动重装，可直接在此处检查并一键更新到适配版本。',
          activeTitle: 'Powertools 运行正常',
          activeDesc: '原生输入框圆环、紧凑排版、原位消息编辑与左侧栏 Powertools 面板均已启用。',
          disabledTitle: 'Powertools 当前已暂停',
          disabledDesc: '重新启用后即可恢复 Powertools 功能。',
          reenable: '重新启用 Powertools',
          reenableFailed: '无法重新启用 Powertools，请重试。',
          sshTitle: '当前处于 SSH 远端模式',
          sshDesc: '远端主机上没有本地 Antigravity 桌面调试接口，远端服务无法直接接管本地客户端界面。请在本地桌面端安装 Powertools，开启本地客户端后即可自动增强远程 SSH 窗口并实时同步远端会话统计。',
          relaunch: '立即重启启用',
          relaunchProxy: '带代理重启启用',
          proxyPendingDesc: '已开启免 TUN 本地代理但当前窗口尚未生效，点击下方按钮可带完整代理参数重启 Antigravity。',
          relaunching: '正在重启 Antigravity…',
          relaunchSent: '已触发后台重启，正在关闭并重新打开 Antigravity，请稍候…',
          relaunchTimeout: '等待重启超时，请完全退出 Antigravity（含系统托盘）后从桌面/开始菜单快捷方式重新打开，或在终端运行下方命令。',
          relaunchBlocked: '自动重启未启动或被安全软件拦截，请完全退出 Antigravity（含系统托盘）后手动重新打开，或在终端运行下方命令。',
          relaunchFailed: '自动重启失败，请完全退出 Antigravity 后手动重新打开，或在终端运行下方命令。',
          macAutoRelaunchTitle: '冷启动自动重启启用（macOS）',
          macAutoRelaunchDesc: '直接打开原版 Antigravity 时若未检测到调试端口，自动带参数重启一次启用插件（内置防循环保护，无需第二个图标）；关闭后可随时手动点击上方按钮重启。',
          copyCmd: '复制启动命令',
          copiedCmd: '已复制命令',
          copyDiag: '复制诊断信息',
          copiedDiag: '已复制诊断信息',
          checkUpdate: '检查插件更新',
          checkingUpdate: '正在检查更新…',
          installUpdate: ver => ver ? ('立即更新到 v' + ver) : '立即更新',
          updating: '正在更新…',
          openDownload: '打开下载页',
          upToDate: '已是最新版本',
          upToDateCompat: '已是当前最新版本（如刚升级 Antigravity，请稍候作者发布适配版后再次检查）',
          available: ver => '发现适配新版 v' + ver + '，点击下方按钮即可一键校验更新。',
          checkFailed: '检查更新失败，请检查网络连接或稍后重试。',
          rateLimited: '检查次数过多，请稍后重试。',
          noRelease: '暂未检测到可用正式版本。',
          progress: {
            preparing: '正在准备更新…',
            downloading: '正在下载安装包…',
            verifying: '正在校验 SHA-256…',
            installing: '正在安装并启动新版本…',
            completed: '更新完成，插件正在重新接入窗口…',
            'rolled-back': '更新启动失败，已自动回滚至旧版本。',
            failed: '更新失败，请稍后重试。'
          }
        },
        'zh-TW': (() => {
          const d = ${JSON.stringify(zhTwCopy)};
          return {
            ...d,
            compatTitle: ver => ver ? (d.compatTitlePrefix + ver + d.compatTitleSuffix) : d.compatTitleFallback,
            installUpdate: ver => ver ? (d.installUpdatePrefix + ver) : d.installUpdateFallback,
            available: ver => d.availablePrefix + ver + d.availableSuffix
          };
        })(),
        en: {
          upgradeTitle: 'Restart Antigravity to enable Powertools',
          upgradeDesc: 'Antigravity was launched without its local debugging port (common after a fresh install, client update, or launching from an unpatched shortcut). Click below to relaunch with debugging enabled, or quit Antigravity completely and reopen it from your shortcut or terminal.',
          compatTitle: ver => ver ? ('Antigravity ' + ver + ' is not compatible with this plugin version') : 'Antigravity update broke plugin compatibility',
          compatDesc: 'Native UI bindings changed after the client update, so the sidebar Powertools page is temporarily unavailable. Check and install a compatible update directly from here without reinstalling manually.',
          activeTitle: 'Powertools is active',
          activeDesc: 'Context ring, compact layout, in-place message editing, and the sidebar Powertools dashboard are running.',
          disabledTitle: 'Powertools is paused',
          disabledDesc: 'Re-enable Powertools to restore its features.',
          reenable: 'Re-enable Powertools',
          reenableFailed: 'Could not re-enable Powertools. Try again.',
          sshTitle: 'Running in SSH Remote mode',
          sshDesc: 'No local Antigravity desktop debugging interface is available on the remote SSH host. Install Powertools on your local desktop to automatically enhance SSH windows and sync remote session telemetry over OpenSSH.',
          relaunch: 'Restart to Enable',
          relaunchProxy: 'Restart with Proxy',
          proxyPendingDesc: 'Local non-TUN proxy is enabled but not active in this window yet. Click below to relaunch Antigravity with proxy applied.',
          relaunching: 'Restarting Antigravity…',
          relaunchSent: 'Relaunch triggered. Closing and reopening Antigravity, please wait…',
          relaunchTimeout: 'Relaunch timed out. Please quit Antigravity completely (including system tray) and reopen from your shortcut, or run the command below.',
          relaunchBlocked: 'Antigravity could not restart automatically. Your security software may have blocked it. Quit Antigravity completely, including from the system tray, then reopen it or run the command below.',
          relaunchFailed: 'Automatic restart failed. Please quit Antigravity completely and reopen it manually, or run the command below.',
          macAutoRelaunchTitle: 'Auto-relaunch on cold start (macOS)',
          macAutoRelaunchDesc: 'Automatically relaunches the original Antigravity app once with the debug flag on cold start (with loop protection and no duplicate app icon). Turn off to relaunch manually above.',
          copyCmd: 'Copy launch command',
          copiedCmd: 'Copied',
          copyDiag: 'Copy diagnostic',
          copiedDiag: 'Diagnostic copied',
          checkUpdate: 'Check for plugin updates',
          checkingUpdate: 'Checking for updates…',
          installUpdate: ver => ver ? ('Install v' + ver) : 'Install update',
          updating: 'Updating…',
          openDownload: 'Open download page',
          upToDate: 'Up to date',
          upToDateCompat: 'Already on the latest release (if Antigravity just updated, check again once a compatibility release is published).',
          available: ver => 'Version v' + ver + ' is available. Click below to verify and install.',
          checkFailed: 'Update check failed. Check your network and try again.',
          rateLimited: 'Too many checks. Try again later.',
          noRelease: 'No published release found.',
          progress: {
            preparing: 'Preparing update…',
            downloading: 'Downloading package…',
            verifying: 'Verifying SHA-256…',
            installing: 'Installing and restarting runtime…',
            completed: 'Update completed. Reattaching to Antigravity…',
            'rolled-back': 'Update failed to start. Previous version restored.',
            failed: 'Update failed. Try again later.'
          }
        }
      };

      const activeCopy = ${JSON.stringify(getLocalePack(initialLang)?.sidecar || null).replaceAll('<','\\u003c')};
      if (activeCopy) {
        copy[currentLang] = {...activeCopy};
        for (const key of ['compatTitle','installUpdate','available']) {
          copy[currentLang][key] = version => version ? activeCopy[key].replace('{version}', () => version) : activeCopy[key+'Empty'];
        }
      }

      function authUrl(path) {
        return path + (token ? '?token=' + encodeURIComponent(token) : '');
      }
      function authHeaders(json) {
        const headers = {};
        if (json) headers['Content-Type'] = 'application/json';
        if (token) headers['x-sidecar-token'] = token;
        return headers;
      }
      function isSafeHttps(url) {
        return typeof url === 'string' && /^https:\\/\\//i.test(url);
      }

      function syncPrimaryActions() {
        primaryActions.hidden = reenableBtn.hidden && btn.hidden && copyBtn.hidden && copyDiagBtn.hidden;
      }

      function showManualCommand() {
        if (!manualCommand) return;
        cmdBox.hidden = false;
        cmdBox.textContent = manualCommand;
        copyBtn.hidden = false;
        copyBtn.textContent = copy[currentLang].copyCmd;
        syncPrimaryActions();
      }

      function updateInProgress(phase) {
        return ['submitting', 'preparing', 'downloading', 'verifying', 'installing'].includes(phase);
      }

      function renderUpdateControls() {
        const t = copy[currentLang];
        const installingUpdate = updateInProgress(updatePhase);
        checkBtn.disabled = checkingUpdate || installingUpdate;
        checkBtn.textContent = checkingUpdate ? t.checkingUpdate : t.checkUpdate;
        if (availableUpdate && availableUpdate.status === 'available' && availableUpdate.canInstall) {
          installBtn.hidden = false;
          installBtn.disabled = installingUpdate || checkingUpdate;
          installBtn.textContent = installingUpdate ? t.updating : t.installUpdate(availableUpdate.version);
        } else {
          installBtn.hidden = true;
        }
        if (availableUpdate && availableUpdate.status === 'available' && isSafeHttps(availableUpdate.releaseUrl)) {
          downloadLink.hidden = false;
          downloadLink.href = availableUpdate.releaseUrl;
          downloadLink.textContent = t.openDownload;
        } else {
          downloadLink.hidden = true;
        }
        if (availableUpdate && availableUpdate.status === 'available' && availableUpdate.notes) {
          updateNotes.hidden = false;
          updateNotes.textContent = availableUpdate.notes;
        } else {
          updateNotes.hidden = true;
        }
      }

      function isVersionAtLeast(cur, target) {
        if (!cur || !target) return false;
        const parse = v => String(v).trim().match(/^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-([0-9A-Za-z.-]+))?(?:\\+[0-9A-Za-z.-]+)?$/i);
        const a = parse(cur), b = parse(target);
        if (!a || !b) return cur === target;
        for (let i = 1; i <= 3; i++) {
          const left = Number(a[i]), right = Number(b[i]);
          if (left !== right) return left > right;
        }
        if (!a[4] && !b[4]) return true;
        if (!a[4]) return true;
        if (!b[4]) return false;
        const left = a[4].split('.'), right = b[4].split('.');
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
          if (left[i] === undefined) return false;
          if (right[i] === undefined) return true;
          if (left[i] === right[i]) continue;
          const ln = /^\\d+$/.test(left[i]), rn = /^\\d+$/.test(right[i]);
          if (ln && rn) return Number(left[i]) > Number(right[i]);
          if (ln !== rn) return !ln;
          return left[i] > right[i];
        }
        return true;
      }

      function applyUpdateProgress(st, requestId, { fromUpdatePoll = false } = {}) {
        if (!st?.status) return;
        // Both polling endpoints can overlap each other and the install POST.
        if (requestId != null && (updatePhase === 'submitting' || requestId < lastAppliedUpdateRequest)) return;
        const active = updateInProgress(st.status);
        const t = copy[currentLang];
        const baseMsg = t.progress[st.status];
        if (st.status === 'idle') {
          lastAppliedUpdateRequest = requestId ?? ++nextUpdateRequest;
          // The restarted runtime may consume completed before either poll sees it.
          if (!updateInProgress(updatePhase) && updatePhase !== 'completed') return;
          updatePhase = 'idle';
          if (updatePollTimer) {
            clearInterval(updatePollTimer);
            updatePollTimer = null;
          }
          if (availableUpdate && (!currentVersion || !availableUpdate.version || isVersionAtLeast(currentVersion, availableUpdate.version))) {
            availableUpdate = null;
          }
          updateFeedback.textContent = '';
          updateFeedback.hidden = true;
          renderUpdateControls();
          if (fromUpdatePoll && !statusPollInFlight) void poll(true);
          return;
        }
        if (!baseMsg) return;
        if (requestId != null && !active && lastUpdateActionAt &&
            (st.at ? st.at < lastUpdateActionAt : !updateInProgress(updatePhase))) return;
        lastAppliedUpdateRequest = requestId ?? ++nextUpdateRequest;
        updateFeedback.hidden = false;
        updateFeedback.textContent = (st.error && (st.status === 'failed' || st.status === 'rolled-back'))
          ? (baseMsg + ' (' + st.error + ')')
          : baseMsg;
        updatePhase = st.status;
        if (updatePhase === 'completed') availableUpdate = null;
        if (!active && updatePollTimer) {
          clearInterval(updatePollTimer);
          updatePollTimer = null;
        }
        renderUpdateControls();
      }

      function applyCheckResult(data) {
        const t = copy[currentLang];
        availableUpdate = data;
        updateFeedback.hidden = false;
        if (data.status === 'available') updateFeedback.textContent = t.available(data.version || '');
        else if (data.status === 'current') updateFeedback.textContent = lastCompatError ? t.upToDateCompat : t.upToDate;
        else if (data.status === 'rate-limited') updateFeedback.textContent = t.rateLimited;
        else if (data.status === 'no-release') updateFeedback.textContent = t.noRelease;
        else updateFeedback.textContent = t.checkFailed;
      }

      function startUpdatePolling(immediate = false) {
        clearInterval(updatePollTimer);
        let errors = 0;
        let skippedTicks = 0;
        let inFlight = false;
        const timer = setInterval(pollProgress, updatePollInterval);
        updatePollTimer = timer;
        if (immediate) void pollProgress();

        async function pollProgress() {
          if (document.hidden || inFlight || updatePollTimer !== timer) return;
          if (skippedTicks > 0) {
            skippedTicks--;
            return;
          }
          const requestId = ++nextUpdateRequest;
          inFlight = true;
          try {
            const res = await fetch(authUrl('/api/update/status'), { headers: authHeaders(false) });
            if (!res.ok) throw new Error();
            const data = await res.json();
            if (updatePollTimer !== timer) return;
            errors = 0;
            applyUpdateProgress(data, requestId, { fromUpdatePoll: true });
          } catch {
            if (updatePollTimer !== timer) return;
            errors++;
            if (errors >= updatePollErrorLimit) {
              clearInterval(timer);
              updatePollTimer = null;
            } else {
              skippedTicks = 2 ** Math.min(errors - 1, 2) - 1;
            }
          } finally {
            inFlight = false;
          }
        }
      }

      async function checkUpdates() {
        if (checkingUpdate || updateInProgress(updatePhase)) return;
        checkingUpdate = true;
        updatePhase = 'idle';
        lastAppliedUpdateRequest = ++nextUpdateRequest;
        lastUpdateActionAt = Date.now();
        renderUpdateControls();
        const t = copy[currentLang];
        try {
          const res = await fetch(authUrl('/api/update/check'), { method: 'POST', headers: authHeaders(true), body: '{}' });
          const data = await res.json().catch(() => ({}));
          if (updatePhase !== 'idle') return;
          if (data?.code === 'RATE_LIMITED' || data?.status === 'rate-limited' || res.status === 429) {
            applyCheckResult({ ...data, status: 'rate-limited' });
            return;
          }
          if (!res.ok) throw new Error(data.error || 'failed');
          applyCheckResult(data);
        } catch {
          if (updatePhase !== 'idle') return;
          availableUpdate = null;
          updateFeedback.hidden = false;
          updateFeedback.textContent = t.checkFailed;
        } finally {
          checkingUpdate = false;
          renderUpdateControls();
        }
      }

      async function installUpdate() {
        if (updateInProgress(updatePhase) || checkingUpdate || !availableUpdate?.canInstall) return;
        lastUpdateActionAt = Date.now();
        updatePhase = 'submitting';
        const t = copy[currentLang];
        updateFeedback.hidden = false;
        updateFeedback.textContent = t.progress.preparing;
        renderUpdateControls();
        try {
          const res = await fetch(authUrl('/api/update/install'), {
            method: 'POST',
            headers: authHeaders(true),
            body: JSON.stringify({ version: availableUpdate.version })
          });
          const data = await res.json().catch(() => ({}));
          if (data?.code === 'VERSION_CHANGED' || /版本信息已变化/.test(String(data?.error || ''))) {
            updatePhase = 'idle';
            lastAppliedUpdateRequest = ++nextUpdateRequest;
            if (data.latest && typeof data.latest === 'object') {
              applyCheckResult(data.latest);
              renderUpdateControls();
            } else {
              renderUpdateControls();
              await checkUpdates();
            }
            return;
          }
          if (data?.code === 'RATE_LIMITED' || data?.status === 'rate-limited' || res.status === 429) {
            updatePhase = 'failed';
            lastAppliedUpdateRequest = ++nextUpdateRequest;
            updateFeedback.hidden = false;
            updateFeedback.textContent = t.rateLimited;
            renderUpdateControls();
            return;
          }
          if (!res.ok) throw new Error(data.error || 'failed');
          if (data.status !== 'idle' && !Object.hasOwn(t.progress, data.status)) throw new Error('failed');
          applyUpdateProgress(data);
          if (updateInProgress(updatePhase)) startUpdatePolling();
        } catch (err) {
          if (/版本信息已变化/.test(String(err?.message || ''))) {
            updatePhase = 'idle';
            lastAppliedUpdateRequest = ++nextUpdateRequest;
            renderUpdateControls();
            await checkUpdates();
            return;
          }
          updatePhase = 'failed';
          lastAppliedUpdateRequest = ++nextUpdateRequest;
          updateFeedback.hidden = false;
          if (err?.code === 'RATE_LIMITED' || /检查次数过多/.test(String(err?.message || ''))) {
            updateFeedback.textContent = t.rateLimited;
          } else {
            updateFeedback.textContent = err && err.message && err.message !== 'failed' ? err.message : t.progress.failed;
          }
          renderUpdateControls();
        }
      }

      function applyStatus(data, requestId) {
        if (data.language && !copy[data.language]) { location.reload(); return; }
        currentLang = data.language || currentLang;
        document.documentElement.lang = currentLang;
        if (typeof data.version === 'string' && data.version && data.version !== currentVersion) {
          currentVersion = data.version;
          if (stateText) stateText.textContent = 'Agy Powertools ' + currentVersion;
          if (availableUpdate && availableUpdate.version && isVersionAtLeast(currentVersion, availableUpdate.version)) {
            availableUpdate = null;
          }
        }
        if (typeof data.manualCommand === 'string') manualCommand = data.manualCommand;
        lastCompatError = typeof data.compatibilityError === 'string' ? data.compatibilityError : '';
        lastClientVersion = typeof data.clientVersion === 'string' ? data.clientVersion : '';
        const t = copy[currentLang];
        const healthy = Boolean(data.healthy);
        const enabled = data.enabled !== false;
        reenableBtn.hidden = enabled;
        reenableBtn.textContent = t.reenable;
        const isCompatFail = enabled && !healthy && Boolean(lastCompatError);
        dot.dataset.healthy = String(healthy);
        dot.dataset.state = isCompatFail ? 'incompatible' : (healthy ? 'healthy' : 'warning');

        const showMacAuto = data.platform === 'darwin' && enabled && data.mode !== 'ssh-remote';
        macAutoRow.hidden = !showMacAuto;
        if (showMacAuto) {
          macAutoTitle.textContent = t.macAutoRelaunchTitle;
          macAutoDesc.textContent = t.macAutoRelaunchDesc;
          macAutoToggle.checked = data.macAutoRelaunch !== false;
        }

        if (!enabled) {
          lastProxyMismatch = false;
          title.textContent = t.disabledTitle;
          desc.textContent = t.disabledDesc;
          compatBox.hidden = true;
          copyDiagBtn.hidden = true;
          btn.hidden = true;
          copyBtn.hidden = true;
          cmdBox.hidden = true;
          updateBox.hidden = false;
        } else if (data.mode === 'ssh-remote') {
          lastProxyMismatch = false;
          title.textContent = t.sshTitle;
          desc.textContent = t.sshDesc;
          compatBox.hidden = true;
          copyDiagBtn.hidden = true;
          btn.hidden = true;
          copyBtn.hidden = true;
          cmdBox.hidden = true;
          feedback.hidden = true;
          updateBox.hidden = true;
        } else if (healthy) {
          const proxyMismatch = Boolean(data.proxy && data.proxy.configured && data.proxy.mismatch);
          lastProxyMismatch = proxyMismatch;
          title.textContent = t.activeTitle;
          desc.textContent = proxyMismatch ? t.proxyPendingDesc : t.activeDesc;
          compatBox.hidden = true;
          copyDiagBtn.hidden = true;
          btn.hidden = !proxyMismatch;
          if (proxyMismatch && !busy) btn.textContent = t.relaunchProxy;
          if (keepRelaunchNotice && relaunchNoticeForProxy && !proxyMismatch) {
            keepRelaunchNotice = false;
            relaunchNoticeForProxy = false;
          }
          if (!keepRelaunchNotice && !busy) {
            copyBtn.hidden = true;
            cmdBox.hidden = true;
            feedback.hidden = true;
          } else if (manualCommand && !copyBtn.hidden) {
            copyBtn.textContent = t.copyCmd;
          }
          updateBox.hidden = false;
        } else if (isCompatFail) {
          lastProxyMismatch = false;
          title.textContent = t.compatTitle(lastClientVersion);
          desc.textContent = t.compatDesc;
          compatBox.hidden = false;
          compatBox.textContent = lastCompatError;
          copyDiagBtn.hidden = false;
          copyDiagBtn.textContent = t.copyDiag;
          btn.hidden = true;
          copyBtn.hidden = true;
          cmdBox.hidden = true;
          feedback.hidden = true;
          updateBox.hidden = false;
          if (!autoCheckedCompat) {
            autoCheckedCompat = true;
            void checkUpdates();
          }
        } else {
          const proxyMismatch = Boolean(data.proxy && data.proxy.configured && data.proxy.mismatch);
          lastProxyMismatch = proxyMismatch;
          title.textContent = t.upgradeTitle;
          desc.textContent = proxyMismatch ? t.proxyPendingDesc : t.upgradeDesc;
          compatBox.hidden = true;
          copyDiagBtn.hidden = true;
          btn.hidden = false;
          if (!busy) btn.textContent = proxyMismatch ? t.relaunchProxy : t.relaunch;
          if (manualCommand && !copyBtn.hidden) copyBtn.textContent = t.copyCmd;
          updateBox.hidden = false;
        }
        applyUpdateProgress(data.update, requestId);
        syncPrimaryActions();
        renderUpdateControls();
      }

      let consecutivePollErrors = 0;
      let lastStatusPollResult = 0;
      async function poll(force = false) {
        if (!force && (document.hidden || consecutivePollErrors >= statusPollErrorLimit)) return;
        const requestId = ++nextUpdateRequest;
        statusPollInFlight++;
        try {
          const res = await fetch(authUrl('/api/status'), { headers: authHeaders(false) });
          if (!res.ok) throw new Error();
          const data = await res.json();
          if (requestId > lastStatusPollResult) {
            lastStatusPollResult = requestId;
            consecutivePollErrors = 0;
          }
          if (requestId < lastAppliedStatusRequest) return;
          lastAppliedStatusRequest = requestId;
          applyStatus(data, requestId);
        } catch {
          if (requestId > lastStatusPollResult) {
            lastStatusPollResult = requestId;
            consecutivePollErrors++;
          }
        } finally {
          statusPollInFlight--;
        }
      }

      function resumePolling(refresh = false) {
        const statusWasPaused = consecutivePollErrors >= statusPollErrorLimit;
        consecutivePollErrors = 0;
        lastStatusPollResult = nextUpdateRequest;
        if (updatePhase !== 'submitting' && updateInProgress(updatePhase) && (refresh || !updatePollTimer)) {
          startUpdatePolling(true);
        }
        if (refresh || statusWasPaused) void poll(true);
      }

      copyBtn.addEventListener('click', async () => {
        if (!manualCommand) return;
        try {
          await navigator.clipboard.writeText(manualCommand);
          copyBtn.textContent = copy[currentLang].copiedCmd;
          setTimeout(() => { copyBtn.textContent = copy[currentLang].copyCmd; }, 1600);
        } catch {}
      });

      copyDiagBtn.addEventListener('click', async () => {
        if (!lastCompatError) return;
        const text = 'Agy Powertools ' + currentVersion + (lastClientVersion ? ' | Antigravity ' + lastClientVersion : '') + '\\n' + lastCompatError;
        try {
          await navigator.clipboard.writeText(text);
          copyDiagBtn.textContent = copy[currentLang].copiedDiag;
          setTimeout(() => { copyDiagBtn.textContent = copy[currentLang].copyDiag; }, 1600);
        } catch {}
      });

      checkBtn.addEventListener('click', () => { resumePolling(); void checkUpdates(); });
      installBtn.addEventListener('click', () => { resumePolling(); void installUpdate(); });
      macAutoToggle.addEventListener('change', async () => {
        resumePolling();
        const next = Boolean(macAutoToggle.checked);
        macAutoToggle.disabled = true;
        try {
          const res = await fetch(authUrl('/api/settings'), { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ macAutoRelaunch: next }) });
          if (!res.ok) macAutoToggle.checked = !next;
        } catch {
          macAutoToggle.checked = !next;
        } finally {
          macAutoToggle.disabled = false;
        }
      });

      reenableBtn.addEventListener('click', async () => {
        if (reenableBtn.disabled) return;
        resumePolling();
        reenableBtn.disabled = true;
        feedback.hidden = true;
        try {
          const res = await fetch(authUrl('/api/settings'), { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ enabled: true }) });
          if (!res.ok) throw new Error();
          lastAppliedStatusRequest = nextUpdateRequest + 1;
          consecutivePollErrors = 0;
          await poll(true);
        } catch {
          feedback.textContent = copy[currentLang].reenableFailed;
          feedback.hidden = false;
        } finally {
          reenableBtn.disabled = false;
        }
      });

      btn.addEventListener('click', async () => {
        if (busy) return;
        resumePolling();
        busy = true;
        keepRelaunchNotice = false;
        relaunchNoticeForProxy = lastProxyMismatch;
        const t = copy[currentLang];
        btn.disabled = true;
        btn.textContent = t.relaunching;
        feedback.hidden = false;
        feedback.textContent = t.relaunchSent;
        clearTimeout(relaunchTimer);
        relaunchTimer = setTimeout(() => {
          busy = false;
          keepRelaunchNotice = true;
          btn.disabled = false;
          btn.textContent = lastProxyMismatch ? copy[currentLang].relaunchProxy : copy[currentLang].relaunch;
          feedback.hidden = false;
          feedback.textContent = copy[currentLang].relaunchTimeout;
          showManualCommand();
        }, 15000);
        try {
          const res = await fetch(authUrl('/api/relaunch'), { method: 'POST', headers: authHeaders(true), body: '{}' });
          const data = await res.json().catch(() => ({}));
          if (data && typeof data.manualCommand === 'string' && data.manualCommand) manualCommand = data.manualCommand;
          if (!res.ok) throw new Error(data.error || 'failed');
          if (data?.manualRestartRequired || data?.scheduled === false) {
            clearTimeout(relaunchTimer);
            busy = false;
            keepRelaunchNotice = true;
            btn.disabled = false;
            const c = copy[currentLang];
            btn.textContent = lastProxyMismatch ? c.relaunchProxy : c.relaunch;
            feedback.hidden = false;
            feedback.textContent = data.reason === 'relaunch-blocked'
              ? c.relaunchBlocked
              : (data.error && data.error !== 'failed' ? c.relaunchFailed + ' (' + data.error + ')' : c.relaunchFailed);
            showManualCommand();
          }
        } catch (err) {
          clearTimeout(relaunchTimer);
          busy = false;
          keepRelaunchNotice = true;
          btn.disabled = false;
          const c = copy[currentLang];
          btn.textContent = lastProxyMismatch ? c.relaunchProxy : c.relaunch;
          feedback.hidden = false;
          feedback.textContent = err && err.message && err.message !== 'failed' ? c.relaunchFailed + ' (' + err.message + ')' : c.relaunchFailed;
          showManualCommand();
        }
      });

      applyStatus({ healthy: false, enabled: true, language: currentLang });
      function refreshVisiblePolling() {
        if (!document.hidden) resumePolling(true);
      }
      document.addEventListener('visibilitychange', refreshVisiblePolling);
      window.addEventListener('focus', refreshVisiblePolling);
      void poll(true);
      setInterval(() => poll(), statusPollInterval);
    })();
  </script>
</body>
</html>`;
}

export function startSidecarWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '',
  getStatus,
  onRelaunch,
  onSetSettings,
  onCheckUpdate,
  onInstallUpdate,
  onUpdateStatus,
  getAllowedWorkspaceRoots = () => [],
  isOfficePreviewEnabled = () => false,
  handleLocalHtmlPreviewRequest,
  openFile,
  env = process.env
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(async () => {});
  }
  const preloadJs = findPreloadJs(env);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const authorized = (req, url) => {
    if (url.pathname === '/preload.js') return true;
    if (!cleanToken) return false;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(cleanToken, 'utf8');
    if (providedBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedBuf);
  };
  const handleOfficePreviewRequest = createOfficePreviewRequestHandler({
    authorize: authorized,
    getAllowedWorkspaceRoots,
    isOfficePreviewEnabled,
    getLanguage: async () => ((await getStatus?.())?.language || 'zh-CN'),
    version,
    openFile
  });

  const server = createServer(async (req, res) => {
    if (handleLocalHtmlPreviewRequest?.(req, res)) return;
    let url;
    try { url = new URL(req.url || '/', `http://127.0.0.1:${port}`); }
    catch { res.writeHead(400); res.end(); return; }
    if (await handleOfficePreviewRequest(req, res, url)) return;
    if (req.method !== 'GET' && !authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      const current = (await getStatus?.()) || {};
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderAuxPaneHtml({ version, language: current.language || 'zh-CN' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      if (!authorized(req, url)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const current = (await getStatus?.()) || { healthy: false, enabled: true, language: 'zh-CN' };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ version, ...current }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/update/status') {
      if (!authorized(req, url)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      try {
        const status = (await onUpdateStatus?.()) || { status: 'idle' };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(status));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/update/check') {
      try {
        const result = (await onCheckUpdate?.()) || { status: 'error' };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (error) {
        if (error?.code === 'RATE_LIMITED') {
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, status: 'rate-limited', code: 'RATE_LIMITED', error: error.message }));
          return;
        }
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/update/install') {
      try {
        const body = await readJsonBody(req);
        const result = await onInstallUpdate?.({ version: body?.version });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result || { status: 'preparing' }));
      } catch (error) {
        if (error?.code === 'VERSION_CHANGED' && error.latestRelease) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, status: 'failed', code: 'VERSION_CHANGED', latest: error.latestRelease, error: error.message }));
          return;
        }
        if (error?.code === 'RATE_LIMITED') {
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, status: 'rate-limited', code: 'RATE_LIMITED', error: error.message }));
          return;
        }
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        const entries = body && typeof body === 'object' && !Array.isArray(body) ? Object.entries(body) : [];
        if (!entries.length || entries.some(([key, value]) =>
          (key !== 'enabled' && key !== 'macAutoRelaunch') || typeof value !== 'boolean')) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'invalid settings patch' }));
          return;
        }
        const saved = await onSetSettings?.(body);
        const applied = Object.fromEntries(entries.map(([key, value]) => [key, saved?.[key] ?? value]));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...applied }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/relaunch') {
      try {
        const result = await onRelaunch?.();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const close = () => new Promise(done => server.close(() => done()));
      close.origin = `http://127.0.0.1:${server.address().port}`;
      resolve(close);
    });
  });
}
