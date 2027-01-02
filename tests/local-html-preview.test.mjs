import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createLocalHtmlPreviewStore } from '../lib/local-html-preview.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { startSidecarWebUi } from '../lib/sidecar-ui.mjs';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-local-html-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = join(root, 'site');
  const assets = join(site, 'assets');
  const outside = join(root, 'outside');
  mkdirSync(assets, { recursive: true });
  mkdirSync(outside);
  const html = join(site, 'café #.HTML');
  const htm = join(site, 'index.htm');
  writeFileSync(html, '<link rel="stylesheet" href="assets/site.css">');
  writeFileSync(htm, '<h1>preview</h1>');
  writeFileSync(join(assets, 'site.css'), 'body{color:blue}');
  writeFileSync(join(outside, 'secret.html'), '<p>outside</p>');
  return { root, site, assets, outside, html, htm };
}

test('registers absolute HTML paths and file URLs with a unique encoded token URL', t => {
  const { html, htm } = fixture(t);
  const store = createLocalHtmlPreviewStore();
  const first = store.register(html);
  const second = store.register(pathToFileURL(html).href);
  assert.match(first.token, /^[a-f0-9]{32}$/);
  assert.notEqual(first.token, second.token);
  assert.equal(first.entryFile, 'café #.HTML');
  assert.ok(first.urlPath.endsWith('/caf%C3%A9%20%23.HTML'));
  assert.deepEqual(store.resolveRequest(first.urlPath), { filePath: html, contentType: 'text/html' });
  assert.deepEqual(store.resolveRequest(second.urlPath), store.resolveRequest(first.urlPath));
  assert.equal(store.resolveRequest(store.register(htm).urlPath).filePath, htm);
});

test('rejects invalid registration paths, non-HTML, remote paths, and non-regular files', t => {
  const { site, assets } = fixture(t);
  const directory = join(site, 'directory.html');
  mkdirSync(directory);
  const store = createLocalHtmlPreviewStore();
  for (const input of [
    null, 'index.html', join(assets, 'site.css'), directory, join(site, 'missing.html'),
    'https://example.com/index.html', 'file://remote-host/share/index.html',
    String.raw`\\server\share\index.html`, String.raw`\\?\C:\index.html`,
    'file:///foo%00.html'
  ]) assert.throws(() => store.register(input), undefined, String(input));
});

test('scopes requests to the registered directory and rejects traversal, junction escapes and listings', t => {
  const { root, htm, site, assets, outside } = fixture(t);
  const store = createLocalHtmlPreviewStore();
  const { token } = store.register(htm);
  const base = '/local-html/' + token + '/';
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(site, 'outside-link'), linkType);
  symlinkSync(assets, join(site, 'inside-link'), linkType);
  assert.equal(store.resolveRequest(base + 'inside-link/site.css').filePath, join(assets, 'site.css'));
  for (const path of [
    '', 'assets', 'assets/', 'assets//site.css', './index.htm', '%2e/index.htm',
    '../outside/secret.html', '%2e%2e/outside/secret.html', '%2E./outside/secret.html',
    'assets/../index.htm', 'assets%2fsite.css', 'assets%5csite.css', 'assets\\site.css',
    '%00index.htm', '%ZZ', 'outside-link/secret.html'
  ]) assert.equal(store.resolveRequest(base + path), null, path);
  assert.equal(store.resolveRequest('/local-html/' + '0'.repeat(32) + '/index.htm'), null);
  assert.equal(store.resolveRequest(base + '%252e%252e/outside/secret.html'), null);
  const moved = join(root, 'moved');
  renameSync(site, moved);
  symlinkSync(outside, site, linkType);
  assert.equal(store.resolveRequest(base + 'secret.html'), null);
});

test('rejects a selected HTML symlink whose target escapes the selected directory', t => {
  const { site, outside } = fixture(t);
  const link = join(site, 'external.htm');
  try {
    symlinkSync(join(outside, 'secret.html'), link, 'file');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks require Windows Developer Mode');
    throw error;
  }
  assert.throws(() => createLocalHtmlPreviewStore().register(link), /original directory/);
});

test('expires tokens after idle time, evicts least recently used tokens and enforces file limits', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { htm, html, site } = fixture(t);
  const store = createLocalHtmlPreviewStore({ ttlMs: 100, maxEntries: 2, maxFileBytes: 24 });
  const first = store.register(htm);
  t.mock.timers.tick(20);
  const second = store.register(htm);
  t.mock.timers.tick(35);
  assert.ok(store.resolveRequest(first.urlPath));
  const third = store.register(htm);
  assert.equal(store.resolveRequest(second.urlPath), null);
  t.mock.timers.tick(60);
  assert.ok(store.resolveRequest(first.urlPath));
  t.mock.timers.tick(40);
  assert.equal(store.resolveRequest(third.urlPath), null);
  assert.throws(() => store.register(html), /size limit/);
  writeFileSync(join(site, 'large.js'), 'x'.repeat(25));
  assert.equal(store.resolveRequest('/local-html/' + first.token + '/large.js'), null);
  t.mock.timers.tick(60);
  assert.equal(store.resolveRequest(first.urlPath), null);
});

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

function get(origin, path, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('sidecar serves GET and HEAD with MIME and security headers and fails closed when disabled', async t => {
  const { root, htm, assets } = fixture(t);
  const settings = createSettingsStore(join(root, 'data'));
  const store = createLocalHtmlPreviewStore();
  const close = await startSidecarWebUi({
    port: await freePort(),
    token: 'management-token',
    handleLocalHtmlPreviewRequest: (req, res) => store.handleRequest(req, res, () => {
      const { enabled, localHtmlPreview } = settings.get();
      return enabled && localHtmlPreview;
    })
  });
  t.after(close);
  const origin = close.origin;
  const first = store.register(htm);
  assert.equal((await get(origin, first.urlPath)).status, 403);
  settings.set({ localHtmlPreview: true });
  assert.equal((await get(origin, first.urlPath)).status, 404);
  const entry = store.register(htm);
  const base = '/local-html/' + entry.token + '/';
  const page = await get(origin, entry.urlPath);
  assert.equal(page.status, 200);
  assert.equal(page.body, '<h1>preview</h1>');
  assert.equal(page.headers['content-type'], 'text/html');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(page.headers['access-control-allow-origin'], undefined);
  const head = await get(origin, entry.urlPath, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['content-length'], String(page.body.length));
  const types = {
    'site.css': 'text/css', 'app.mjs': 'text/javascript', 'app.cjs': 'text/javascript',
    'app.map': 'application/json', 'picture.svg': 'image/svg+xml', 'photo.jpeg': 'image/jpeg',
    'icon.ico': 'image/x-icon', 'font.woff2': 'font/woff2', 'text.txt': 'text/plain',
    'doc.xml': 'application/xml', 'module.wasm': 'application/wasm', 'video.mp4': 'video/mp4',
    'audio.wav': 'audio/wav', 'opaque.bin': 'application/octet-stream'
  };
  for (const [name, type] of Object.entries(types)) {
    writeFileSync(join(assets, name), 'example');
    const asset = await get(origin, base + 'assets/' + name);
    assert.equal(asset.status, 200, name);
    assert.equal(asset.headers['content-type'], type, name);
  }
  assert.equal((await get(origin, base + 'assets/%2e%2e/index.htm')).status, 404);
  assert.equal((await get(origin, base + 'assets/../index.htm')).status, 404);
  assert.equal((await get(origin, base + 'missing.html?path=' + encodeURIComponent(htm))).status, 404);
  assert.equal((await get(origin, '/local-html?path=' + encodeURIComponent(htm))).status, 404);
  assert.equal((await get(origin, '/api/status')).status, 401);
  assert.equal((await get(origin, entry.urlPath, 'GET', { Host: 'non-loopback.example' })).status, 403);
  assert.equal((await get(origin, base + 'assets/app.mjs', 'GET', { 'Service-Worker': 'script' })).status, 403);
  assert.equal((await get(origin, entry.urlPath, 'POST')).status, 405);
  settings.set({ enabled: false });
  assert.equal((await get(origin, entry.urlPath, 'HEAD')).status, 403);
});

test('native RPC registers only from authenticated local renderer contexts while enabled', async t => {
  const { root, htm } = fixture(t);
  const settings = createSettingsStore(join(root, 'data'));
  settings.set({ language: 'en' });
  const portFile = join(root, 'DevToolsActivePort');
  writeFileSync(portFile, '19222\n/devtools/browser\n');
  const store = createLocalHtmlPreviewStore();
  const sidecarOrigin = 'http://127.0.0.1:51999';
  const hubOrigin = 'https://127.0.0.1:41999';
  const windows = [
    { id: 'local', title: 'Project', sshKind: '' },
    { id: 'remote', title: 'Project (SSH: example)', sshKind: 'ssh' }
  ];
  const events = new Map();
  const replies = new Map();
  t.mock.method(globalThis, 'fetch', async url => String(url) === 'http://127.0.0.1:19222/json/list'
    ? Response.json(windows.map(({ id, title }) => ({
      id, title, type: 'page', url: hubOrigin + '/c/preview', webSocketDebuggerUrl: 'ws://127.0.0.1:19222/' + id
    })))
    : new Response('', { status: 404 }));
  const stop = startNativeIntegration({
    settings, dataDir: join(root, 'data'), home: root, portFile, wsl: false,
    localHtmlPreview: store, getSidecarOrigin: () => sidecarOrigin,
    parseSessionData: () => ({}), discover: async () => [], onStatus() {},
    connect: async endpoint => {
      const win = windows.find(({ id }) => endpoint.endsWith('/' + id));
      return {
        socket: { addEventListener() {}, close() {} },
        onEvent(callback) { events.set(win.id, callback); },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
          if (method !== 'Runtime.evaluate') return {};
          const code = params.expression || '';
          if (code.includes('navigator.userAgent') && code.includes('isHub')) {
            return { result: { value: { ua: 'Antigravity/2.37.0', isHub: true, ...win } } };
          }
          if (code.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
            replies.set(win.id, JSON.parse(code.slice(code.indexOf(',') + 1, -1)));
          }
          return { result: { value: true } };
        }
      };
    }
  });
  t.after(stop);
  await stop.ready;
  for (const callback of events.values()) {
    await callback({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 1, origin: hubOrigin, auxData: { isDefault: true, frameId: 'main' } } }
    });
    await callback({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 2, origin: sidecarOrigin, auxData: { isDefault: true, frameId: 'main' } } }
    });
  }
  async function rpc(windowId, method, extra, executionContextId = 1) {
    replies.delete(windowId);
    await events.get(windowId)({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost', executionContextId,
        payload: JSON.stringify({ id: 10, method, ...extra })
      }
    });
    return replies.get(windowId);
  }
  const payload = { filePath: htm };
  assert.equal((await rpc('local', 'htmlPreview.register', payload)).errorCode, 'HTML_PREVIEW_DISABLED');
  await rpc('local', 'settings.set', { settings: { localHtmlPreview: true } });
  assert.equal(await rpc('local', 'htmlPreview.register', payload, 2), undefined);
  const remote = await rpc('remote', 'htmlPreview.register', { ...payload, isRemoteSsh: false });
  assert.equal(remote.errorCode, 'HTML_PREVIEW_LOCAL_ONLY');
  assert.match(remote.error, /local windows/);
  const reply = await rpc('local', 'htmlPreview.register', payload);
  assert.equal(reply.ok, true);
  assert.equal(reply.fileName, 'index.htm');
  assert.equal(new URL(reply.url).origin, sidecarOrigin);
  assert.equal(store.resolveRequest(new URL(reply.url).pathname).filePath, htm);
  await rpc('local', 'settings.set', { settings: { enabled: false } });
  assert.match((await rpc('local', 'htmlPreview.register', payload)).error, /Powertools/);
  await rpc('local', 'settings.set', { settings: { enabled: true } });
  assert.equal(store.resolveRequest(new URL(reply.url).pathname), null);
});

test('browser adapter finds the live React provider even when it is a sibling of the composer', async t => {
  const dom = new JSDOM('<div id="root"><div aria-label="Message input"></div></div>', { runScripts: 'outside-only' });
  const win = dom.window;
  t.after(() => win.close());
  const root = win.document.getElementById('root');
  const calls = [];
  const value = {
    isBrowserPaneAvailable: true,
    openUrlInBrowserPane(url) { assert.equal(this, value); calls.push(url); }
  };
  const composer = { tag: 5, sibling: { tag: 10, memoizedProps: { value } } };
  root.__reactContainer$test = { stateNode: { current: { tag: 3, child: composer } } };
  root.firstElementChild.__reactFiber$test = composer;
  win.eval(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'));
  const adapter = win.__agyNativeAdapter;
  assert.equal(adapter.isBrowserPaneAvailable(), true);
  const url = 'http://127.0.0.1:51999/local-html/example/index.htm';
  assert.equal(await adapter.openUrlInBrowserPane(url), true);
  assert.deepEqual(calls, [url]);
  value.isBrowserPaneAvailable = false;
  assert.equal(adapter.isBrowserPaneAvailable(), false);
  assert.equal(await adapter.openUrlInBrowserPane(url), false);
});

test('renderer mounts toolbar and file menu, intercepts local submits, and cleans up on disable and dispose', async t => {
  const { htm, html } = fixture(t);
  const dom = new JSDOM('<div id="root"><div id="toolbar"><form data-testid="browser-url-bar"><input data-testid="browser-url-input"></form></div><div data-testid="agent-response"><a>File</a></div></div>',
    { runScripts: 'outside-only', url: 'https://127.0.0.1:41999' });
  const win = dom.window;
  const doc = win.document;
  t.after(() => win.close());
  let env;
  let settings = { enabled: true, localHtmlPreview: false, language: 'en', autoCheckUpdates: false };
  const registrations = [];
  const opened = [];
  let deferredReply;
  let deferRegistration = false;
  const previewUrl = 'http://127.0.0.1:51999/local-html/example/index.htm';
  const fileLink = doc.querySelector('a');
  fileLink.href = pathToFileURL(html).href;
  let menu;
  win.React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: current => ({ current }),
    useEffect() {},
    useLayoutEffect() {}
  };
  win.ReactDOM = {
    createRoot(host) {
      return {
        render(tree) { if (host.dataset.agyPowertoolsRoot === 'file-menu') menu = tree.type(tree.props); },
        unmount() { if (host.dataset.agyPowertoolsRoot === 'file-menu') menu = null; }
      };
    }
  };
  win.HC = () => {};
  for (const name of ['IC', 'JC', 'KC', 'GC', 'dq']) win[name] = name;
  win.__agyPanels = value => { env = value; return { dispose() {} }; };
  win.__agyNativeAdapter = {
    wrap: tree => tree,
    installPage: () => true,
    isBrowserPaneAvailable: () => true,
    openUrlInBrowserPane: async url => { opened.push(url); return true; }
  };
  win.__agyInitialSettings = settings;
  win.__agyPowertoolsHost = raw => {
    const { id, method, filePath, settings: patch } = JSON.parse(raw);
    if (method === 'settings.set') settings = { ...settings, ...patch };
    if (method === 'htmlPreview.register') {
      registrations.push(filePath);
      const reply = () => win.__agyPowertoolsReceive?.(id, { ok: true, url: previewUrl });
      if (deferRegistration) deferredReply = reply;
      else queueMicrotask(reply);
      return;
    }
    queueMicrotask(() => win.__agyPowertoolsReceive?.(id, method.startsWith('settings.') ? settings : {}));
  };
  win.eval(readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8'));
  t.after(() => win.__agyPowertools?.dispose());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();

  const button = () => doc.querySelector('[data-testid="agy-open-local-html-btn"]');
  const bar = doc.querySelector('[data-testid="browser-url-bar"]');
  const addressInput = bar.querySelector('input');
  const submit = form => !form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  function contextAction() {
    fileLink.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    function find(tree) {
      if (tree?.props?.['data-testid'] === 'agy-file-local-html-preview') return tree;
      for (const child of tree?.children || []) {
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    }
    return find(menu);
  }
  assert.equal(button(), null);
  addressInput.value = htm;
  assert.equal(submit(bar), false);
  assert.equal(contextAction(), null);

  await env.change({ localHtmlPreview: true });
  assert.equal(button().title, 'Open local HTML');
  assert.equal(button().parentElement.previousElementSibling, bar);
  assert.equal(doc.querySelectorAll('[data-testid="agy-open-local-html-btn"]').length, 1);
  assert.equal(submit(bar), true);
  addressInput.value = pathToFileURL(html).href;
  assert.equal(submit(bar), true);
  addressInput.value = 'https://example.com/index.html';
  assert.equal(submit(bar), false);
  const menuItem = contextAction();
  assert.ok(menuItem);
  menuItem.props.onClick();
  await settle();
  assert.deepEqual(registrations, [htm, pathToFileURL(html).href, pathToFileURL(html).href]);
  assert.deepEqual(opened, [previewUrl, previewUrl, previewUrl]);

  const picker = button().parentElement.querySelector('input[type=file]');
  const nativeFile = new win.File(['test'], 'index.htm', { type: 'text/html' });
  win.electronNative = { getPathForFile: file => { assert.equal(file, nativeFile); return htm; } };
  assert.equal(picker.accept, '.html,.htm,text/html');
  let picked = false;
  picker.click = () => { picked = true; };
  Object.defineProperty(picker, 'files', { value: [nativeFile] });
  button().click();
  assert.equal(picked, true);
  picker.dispatchEvent(new win.Event('change'));
  await settle();
  assert.equal(registrations.at(-1), htm);
  assert.equal(opened.length, 4);

  win.electronNative.getPathForFile = () => '';
  picker.dispatchEvent(new win.Event('change'));
  const fallback = button().parentElement.querySelector('form');
  const pathInput = fallback.querySelector('input');
  assert.equal(fallback.hidden, false);
  assert.equal(doc.activeElement, pathInput);
  pathInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(fallback.hidden, true);
  assert.equal(doc.activeElement, button());
  delete win.electronNative;
  button().click();
  assert.equal(fallback.hidden, false);
  pathInput.value = 'relative.html';
  assert.equal(submit(fallback), true);
  assert.equal(pathInput.getAttribute('aria-invalid'), 'true');
  pathInput.value = html;
  assert.equal(submit(fallback), true);
  await settle();
  assert.equal(registrations.at(-1), html);
  assert.equal(fallback.hidden, true);
  assert.equal(opened.length, 5);

  deferRegistration = true;
  addressInput.value = htm;
  assert.equal(submit(bar), true);
  await env.change({ localHtmlPreview: false });
  assert.equal(button(), null);
  assert.equal(contextAction(), null);
  deferredReply();
  await settle();
  assert.equal(opened.length, 5);
  assert.equal(submit(bar), false);
  await env.change({ localHtmlPreview: true, enabled: false });
  assert.equal(button(), null);
  win.sshRemote = { kind: 'ssh' };
  await env.change({ enabled: true });
  assert.equal(button(), null);
  assert.equal(submit(bar), false);
  assert.equal(contextAction(), null);
  delete win.sshRemote;
  await env.change({ localHtmlPreview: false });
  await env.change({ localHtmlPreview: true });
  assert.ok(button());
  win.__agyPowertools.dispose();
  assert.equal(button(), null);
  assert.equal(submit(bar), false);
});

test('a request with an invalid address is refused without ending the process', { timeout: 10_000 }, async t => {
  const close = await startSidecarWebUi({ port: await freePort(), token: 'management-token' });
  t.after(close);
  const { hostname, port } = new URL(close.origin);
  const reply = await new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve(data)); socket.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.notEqual((await get(close.origin, '/')).status, 400);
});
