import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {startNativeIntegration,declaredNativeNames,isHubTarget,isSwarmTarget,swarmI18nSource} from '../lib/native-host.mjs';
import {readLocalBundle} from '../lib/native-cache.mjs';

test('Hub discovery and native bundle reads share the loopback boundary',()=>{
  const page={type:'page',title:'(2) Antigravity',url:'http://127.0.0.1:5000/'};
  for(const host of ['127.0.0.1','localhost','[::1]']){
    for(const scheme of ['http','https']){
      const origin=`${scheme}://${host}:5000`;
      assert.ok(isHubTarget({...page,url:origin}));
      assert.ok(isHubTarget({...page,title:'',url:origin+'/c/fixture'}));
      assert.ok(isHubTarget({...page,title:'',url:origin+'/customizations'}));
      assert.ok(!isHubTarget({...page,title:'Local preview',url:origin}));
    }
  }
  assert.ok(!isHubTarget({...page,type:'iframe'}));
  assert.ok(!isHubTarget({...page,url:'not a URL'}));
  for(const url of ['http://localhost','http://localhost:0','http://example.org:5000','http://127.0.0.1.example.org:5000','https://example.org',
    'http://user@localhost:5000','https://user@127.0.0.1:5000','ws://localhost:5000','file:///c/fixture']){
    assert.equal(isHubTarget({...page,url}),false,url);
    assert.throws(()=>readLocalBundle(url),/只支持本机界面/,url);
  }
});

test('same window reattaches after an updater changes the origin or debug endpoint',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'agy-recovery-')),portFile=join(directory,'port');
  writeFileSync(portFile,'12345\n');
  const originalFetch=globalThis.fetch,clients=[],origins=[];
  let target={id:'same-window',type:'page',title:'Conversation - Antigravity',url:'https://127.0.0.1:5000/c/a',webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/a'};
  globalThis.fetch=async()=>({json:async()=>[target]});
  let stop;
  try{
    stop=startNativeIntegration({portFile,parseSessionData:()=>({}),onStatus:()=>{},discover:async origin=>{origins.push(origin);return ['sampleNativeName'];},connect:async endpoint=>{
      const client={endpoint,closed:false,calls:[],onEvent(){},socket:{addEventListener(){},close(){client.closed=true;}},async send(method,params){this.calls.push({method,params});if(method==='Page.getFrameTree')return{frameTree:{frame:{id:'frame'}}};if(method==='Page.addScriptToEvaluateOnNewDocument')return{identifier:'script'};if(method==='Runtime.evaluate'&&params?.expression?.includes('navigator.userAgent'))return{result:{value:{isHub:true}}};return{result:{value:false}};}};
      clients.push(client);return client;
    }});
    await stop.ready;
    assert.equal(clients.length,1);
    target={...target,url:'https://127.0.0.1:6000/c/a'};
    await stop.check();
    assert.equal(clients.length,2);assert.equal(clients[0].closed,true);
    assert.deepEqual(origins,['https://127.0.0.1:5000','https://127.0.0.1:6000']);
    target={...target,webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/b'};
    await stop.check();
    assert.equal(clients.length,3);assert.equal(clients[1].closed,true);
    // Upgrading to 2.40 can preserve the target id but change both scheme and port.
    target={...target,url:'http://127.0.0.1:7000/c/a'};
    await stop.check();
    assert.equal(clients.length,4);assert.equal(clients[2].closed,true);
    assert.equal(origins.at(-1),'http://127.0.0.1:7000');
    target={...target,title:'Loading',url:'http://127.0.0.1:7000/'};
    await stop.check();
    assert.deepEqual((await stop.health()).pageTargets,[{title:'Loading',matched:true}]);
    assert.equal(clients[3].closed,false);
    assert.equal(clients.length,4);
    target={...target,url:'http://127.0.0.1:7001/'};
    await stop.check();
    assert.deepEqual((await stop.health()).pageTargets,[{title:'Loading',matched:false}]);
    assert.equal(clients[3].closed,true);
    assert.equal(clients.length,4);
    for(const client of clients)assert.ok(client.calls.some(c=>c.method==='Page.addScriptToEvaluateOnNewDocument'));
  }finally{await stop?.();globalThis.fetch=originalFetch;rmSync(directory,{recursive:true,force:true});}
});

test('component discovery includes lexical declarations without executing bundle text',()=>{
  const source='var Alpha=1;const Beta=2,Gamma=3;let Delta=4;globalThis.sideEffect();';
  assert.deepEqual(declaredNativeNames(source),['Alpha','Beta','Gamma','Delta']);
});

test('onMissingDebugPort triggers on missing/refused port before connection, ignores transient timeouts, and stops after debug port is ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-port-guard-'));
  const missingFile = join(dir, 'missing-port');
  const activeFile = join(dir, 'active-port');
  writeFileSync(activeFile, '12345\n');
  const originalFetch = globalThis.fetch;

  let stopMissing, stopTimeout, stopReady;
  try {
    let missingCalls = 0;
    stopMissing = startNativeIntegration({
      portFile: missingFile,
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { missingCalls++; }
    });
    await stopMissing.ready;
    assert.equal(missingCalls, 1, 'missing DevToolsActivePort file should notify onMissingDebugPort');

    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    };
    let refusedCalls = 0;
    const stopRefused = startNativeIntegration({
      portFile: activeFile,
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { refusedCalls++; }
    });
    try {
      await stopRefused.ready;
      assert.equal(refusedCalls, 1, 'ECONNREFUSED before first connection should notify onMissingDebugPort');
    } finally {
      await stopRefused();
    }

    let fetchMode = 'timeout';
    globalThis.fetch = async () => {
      if (fetchMode === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (fetchMode === 'abort') throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      if (fetchMode === 'refused') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return { json: async () => [] };
    };
    let timeoutMissingCalls = 0;
    stopTimeout = startNativeIntegration({
      portFile: activeFile,
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { timeoutMissingCalls++; }
    });
    await stopTimeout.ready;
    fetchMode = 'abort';
    await stopTimeout.check();
    assert.equal(timeoutMissingCalls, 0, 'transient timeouts before connection must not trigger onMissingDebugPort');

    let readyCalls = 0, postReadyMissingCalls = 0;
    fetchMode = 'ok';
    stopReady = startNativeIntegration({
      portFile: activeFile,
      parseSessionData: () => ({}),
      onStatus: () => {},
      onDebugPortReady: () => { readyCalls++; },
      onMissingDebugPort: () => { postReadyMissingCalls++; }
    });
    await stopReady.ready;
    assert.equal(readyCalls, 1, 'successful /json/list poll should invoke onDebugPortReady');

    fetchMode = 'timeout';
    await stopReady.check();
    fetchMode = 'refused';
    await stopReady.check();
    assert.equal(postReadyMissingCalls, 0, 'subsequent timeout or ECONNREFUSED after debug port reached must not trigger onMissingDebugPort');
  } finally {
    await stopMissing?.();
    await stopTimeout?.();
    await stopReady?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isSwarmTarget and startNativeIntegration localize Swarm plugin iframes and dispose cleanly', async () => {
  assert.equal(isSwarmTarget({ type: 'iframe', url: 'plugin://swarm--swarm_board-123/index.html' }), true);
  assert.equal(isSwarmTarget({ type: 'page', url: 'plugin://swarm--swarm_board-123/index.html' }), false);
  assert.equal(isSwarmTarget({ type: 'iframe', url: 'https://127.0.0.1:5000/c/a' }), false);
  const src = swarmI18nSource({ enabled: true, language: 'zh-TW' });
  assert.doesNotThrow(() => new Function(src));
  assert.ok(src.includes('"language":"zh-TW"'));

  const dir = mkdtempSync(join(tmpdir(), 'agy-swarm-i18n-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  const swarmClientCalls = [];
  let swarmClosed = false;
  globalThis.fetch = async () => ({
    json: async () => [
      { id: 'swarm-1', type: 'iframe', title: 'Swarm', url: 'plugin://swarm--swarm_board-abc/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/swarm-1' }
    ]
  });
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      parseSessionData: () => ({}),
      onStatus: () => {},
      connect: async () => ({
        onEvent() {},
        socket: { addEventListener() {}, close() { swarmClosed = true; } },
        async send(method, params) {
          swarmClientCalls.push({ method, params });
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'swarm-script-1' };
          return { result: { value: { ready: true, lang: 'zh-CN' } } };
        }
      })
    });
    await stop.ready;
    assert.ok(swarmClientCalls.some(c => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__agyLocalization')));
    const beforeStop = swarmClientCalls.length;
    await stop();
    assert.equal(swarmClosed, true);
    const cleanup = [];
    const context = {
      __agyApplyCustomCss: (...args) => cleanup.push(['css', ...args]),
      __agyLocalization: { dispose: () => cleanup.push(['i18n']) }
    };
    for (const { method, params } of swarmClientCalls.slice(beforeStop)) {
      if (method === 'Runtime.evaluate') runInNewContext(params.expression, context);
    }
    assert.deepEqual(cleanup, [['css', '', false], ['i18n']]);
    assert.ok(swarmClientCalls.some(c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === 'swarm-script-1'));
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a busy page is reconnected only after three missed checks in a row', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-missed-checks-')), portFile = join(directory, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch, clients = [];
  const target = { id: 'busy', type: 'page', title: 'Conversation - Antigravity', url: 'https://127.0.0.1:5000/c/a', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/a' };
  globalThis.fetch = async () => ({ json: async () => [target] });
  let stop, failure = null;
  try {
    stop = startNativeIntegration({ portFile, parseSessionData: () => ({}), onStatus: () => {}, discover: async () => ['sampleNativeName'], connect: async () => {
      const client = { closed: false, onEvent() {}, socket: { addEventListener() {}, close() { client.closed = true; } }, async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params?.expression?.includes('navigator.userAgent') && !params.expression.startsWith('location.origin===')) return { result: { value: { isHub: true } } };
        if (method === 'Runtime.evaluate' && params?.expression?.startsWith('location.origin===') && failure) throw failure;
        return { result: { value: false } };
      } };
      clients.push(client); return client;
    } });
    await stop.ready;
    assert.equal(clients.length, 1);
    const timeout = Object.assign(new Error('Runtime.evaluate 超时'), { code: 'CDP_TIMEOUT' });
    failure = timeout;
    await stop.check(); await stop.check();
    assert.equal(clients[0].closed, false);
    // One answered check starts the count again.
    failure = null; await stop.check();
    failure = timeout;
    await stop.check(); await stop.check();
    assert.equal(clients[0].closed, false);
    await stop.check();
    assert.equal(clients[0].closed, true);
    failure = null; await stop.check();
    assert.equal(clients.length, 2);
    // A lost connection is replaced at once.
    failure = new Error('调试接口已断开'); await stop.check();
    assert.equal(clients[1].closed, true);
  } finally { await stop?.(); globalThis.fetch = originalFetch; rmSync(directory, { recursive: true, force: true }); }
});
