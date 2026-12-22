import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { decodeGeneration } from '../lib/database.mjs';
import { requestEvents } from '../lib/analytics.mjs';
import {
  annotateModelRoutingSwitches,
  classifyModelRouting,
  extractAccountSwitchTimestamps,
  modelIdentity,
  summarizeResponseModels
} from '../lib/dashboard.mjs';
import { summarizeSubagentSession } from '../lib/subagents.mjs';
import { preparePeerRequests, sanitizePeerRequest } from '../lib/usage-sync.mjs';
import { nativeSource, pricedSession } from '../lib/native-host.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

function encodeVarint(value) {
  const bytes = [];
  let n = value >>> 0;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

function fieldVarint(num, value) {
  return Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(value)]);
}

function fieldBytes(num, buf) {
  const body = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(body.length), body]);
}

test('decodeGeneration reads responseModel/responseModelFull/apiProvider/serviceTier without changing modelName and maps new enums', () => {
  const usage = Buffer.concat([
    fieldVarint(2, 120),
    fieldVarint(3, 45),
    fieldVarint(6, 26),
    fieldBytes(13, 'priority')
  ]);
  const chat = Buffer.concat([
    fieldVarint(3, 1535),
    fieldBytes(4, usage),
    fieldBytes(19, 'gemini-neon-a'),
    fieldBytes(21, 'Gemini 4 Neon (XHigh)'),
    fieldBytes(22, 'models/gemini-neon-a-20261204')
  ]);
  const gen = Buffer.concat([fieldBytes(1, chat), fieldVarint(2, 3), fieldBytes(4, 'exec-1')]);
  const decoded = decodeGeneration(gen);
  assert.equal(decoded.modelName, 'Gemini 4 Neon (XHigh)');
  assert.equal(decoded.responseModel, 'gemini-neon-a');
  assert.equal(decoded.responseModelFull, 'models/gemini-neon-a-20261204');
  assert.equal(decoded.apiProvider, 26);
  assert.equal(decoded.serviceTier, 'priority');
  assert.equal(decoded.modelEnum, 1535);

  const enumCases = [
    [1318, 'Gemini 3.8 Flash (High)'],
    [1527, 'Gemini Hydrogen (Low)'],
    [1531, 'Gemini Hydrogen (XHigh)'],
    [1667, 'Orchestrator (Carbon)']
  ];
  for (const [enumId, expected] of enumCases) {
    const fallback = decodeGeneration(fieldBytes(1, fieldVarint(3, enumId)));
    assert.equal(fallback.modelName, expected, `enum ${enumId} fallback name mismatch`);
    assert.equal(fallback.responseModel, '');
  }
});

test('requestEvents conditionally attaches slim L1 fields and omits default apiProvider 24 and non-ambiguous modelEnum', () => {
  const times = new Map([
    [1, { createdMs: 1_796_000_000_000 }],
    [2, { createdMs: 1_796_000_005_000 }],
    [3, { createdMs: 1_796_000_010_000 }]
  ]);
  const events = requestEvents({
    workspace: { name: 'demo', path: '/demo' },
    times,
    generations: [
      {
        index: 0, executionId: 'e1', stepIndices: [1], requestId: 'r-default',
        modelName: 'Gemini 4 Neon (XHigh)', modelEnum: 1535,
        responseModel: 'gemini-neon', responseModelFull: '', apiProvider: 24, serviceTier: '',
        inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 5, responseTokens: 15,
        retries: 0, retryErrors: [], error: ''
      },
      {
        index: 1, executionId: 'e2', stepIndices: [2], requestId: 'r-tiered',
        modelName: 'Gemini 4 Hydrogen (High)', modelEnum: 1530,
        responseModel: 'gemini-hydrogen-tiered-high', responseModelFull: 'models/gemini-hydrogen-tiered-high',
        apiProvider: 26, serviceTier: 'flex',
        inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 5, responseTokens: 15,
        retries: 0, retryErrors: [], error: ''
      },
      {
        index: 2, executionId: 'e3', stepIndices: [3], requestId: 'r-empty-stream',
        modelName: 'Gemini 4 Neon (High)', modelEnum: 1532,
        responseModel: '', responseModelFull: '', apiProvider: 24, serviceTier: '',
        inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0,
        streamingMs: 10, retries: 0, retryErrors: [], error: ''
      }
    ]
  }, 'conv-1');

  assert.equal(events[0].responseModel, 'gemini-neon');
  assert.equal(Object.hasOwn(events[0], 'apiProvider'), false);
  assert.equal(Object.hasOwn(events[0], 'modelEnum'), false);
  assert.equal(Object.hasOwn(events[0], 'responseModelFull'), false);
  assert.equal(Object.hasOwn(events[0], 'serviceTier'), false);

  assert.equal(events[1].responseModel, 'gemini-hydrogen-tiered-high');
  assert.equal(events[1].responseModelFull, 'models/gemini-hydrogen-tiered-high');
  assert.equal(events[1].apiProvider, 26);
  assert.equal(events[1].serviceTier, 'flex');
  assert.equal(events[1].modelEnum, 1530);

  assert.equal(Object.hasOwn(events[2], 'responseModel'), false);
  assert.equal(classifyModelRouting(events[2]).kind, 'unknown');
});

test('classifyModelRouting handles Claude effort suffixes, official aliases, variants, mismatches, and unknown empty streams', () => {
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Claude Opus 5.5 (Medium)', responseModel: 'claude-opus-5-5-medium' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Orchestrator (Argon)', responseModel: 'gemini-pro-orchestrator-g1-pro' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Orchestrator (Carbon)', responseModel: 'gemini-pro-orchestrator' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Orchestrator (Neon)', responseModel: 'gemini-pro-orchestrator-neon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Hydrogen (Orchestrator)', responseModel: 'gemini-flash-worker-agy' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Hydrogen (High)', modelEnum: 1669, responseModel: 'gemini-flash-worker-agy' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini 3.8 Flash (High)', responseModel: 'models/gemini-3-8-flash' }).kind, 'matched');

  const neonA = classifyModelRouting({ model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a' });
  assert.equal(neonA.kind, 'variant');
  assert.equal(neonA.badge, '-a');

  const flashN = classifyModelRouting({ model: 'Gemini 3.8 Flash (High)', responseModel: 'gemini-3.8-flash-n' });
  assert.equal(flashN.kind, 'variant');
  assert.equal(flashN.badge, '-n');

  const tiered = classifyModelRouting({ model: 'Gemini 4 Hydrogen (XHigh)', responseModel: 'gemini-hydrogen-tiered-xhigh' });
  assert.equal(tiered.kind, 'variant');
  assert.equal(tiered.badge, 'tiered');

  const trial = classifyModelRouting({ model: 'Gemini 4 Argon (Medium)', responseModel: 'gemini-argon-trial' });
  assert.equal(trial.kind, 'variant');
  assert.equal(trial.badge, 'trial');

  const effortDiff = classifyModelRouting({ model: 'Claude Opus 5.5 (Medium)', responseModel: 'claude-opus-5-5-low' });
  assert.equal(effortDiff.kind, 'variant');
  assert.equal(effortDiff.badge, '-low');

  assert.equal(classifyModelRouting({ model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-hydrogen' }).kind, 'mismatch');
  assert.equal(classifyModelRouting({ model: 'Claude Opus 5.5 (Medium)', responseModel: 'gemini-neon' }).kind, 'mismatch');
  assert.equal(classifyModelRouting({ model: 'Gemini 4 Neon (High)', responseModel: '' }).kind, 'unknown');
  assert.equal(classifyModelRouting({ model: '', responseModel: 'gemini-neon' }).kind, 'unknown');

  // Non-4 Gemini element display names map 1-to-1 to their same-family gemini-4-* responses without hiding cross-family fallbacks.
  assert.equal(classifyModelRouting({ model: 'Gemini Helium (XHigh)', responseModel: 'gemini-helium' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini Neon (XHigh)', responseModel: 'gemini-neon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini Carbon (High)', responseModel: 'gemini-carbon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini Hydrogen (High)', responseModel: 'gemini-hydrogen' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini Argon (Medium)', responseModel: 'gemini-argon' }).kind, 'matched');
  assert.equal(classifyModelRouting({ model: 'Gemini Hydrogen (Orchestrator)', responseModel: 'gemini-flash-worker-agy' }).kind, 'matched');
  const neonControl = classifyModelRouting({ model: 'Gemini Neon (XHigh)', responseModel: 'gemini-neon-control' });
  assert.equal(neonControl.kind, 'variant');
  assert.equal(neonControl.badge, 'control');
  assert.equal(classifyModelRouting({ model: 'Gemini Neon (XHigh)', responseModel: 'gemini-helium' }).kind, 'mismatch');
  assert.equal(classifyModelRouting({ model: 'Gemini Neon (XHigh)', responseModel: 'gemini-carbon' }).kind, 'mismatch');
  assert.equal(classifyModelRouting({ model: 'Gemini Helium (XHigh)', responseModel: 'gemini-neon-control' }).kind, 'mismatch');
});

test('annotateModelRoutingSwitches handles 1-2s polling lag tolerance and distinguishes same-account switches', () => {
  const timeline = [
    { email: 'a@example.com', sinceMs: 1_000_000 },
    { email: 'a@example.com', sinceMs: 1_010_000 },
    { email: 'b@example.com', sinceMs: 1_052_200 }
  ];
  const switchTimestamps = extractAccountSwitchTimestamps(timeline);
  assert.deepEqual(switchTimestamps, [1_052_200]);

  const rows = [
    { id: 'r1', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon', timestampMs: 1_040_000, accountEmail: 'a@example.com' },
    // Switched 2.2s BEFORE Powertools polled sinceMs (1_052_200), so accountEmail still reads old account.
    { id: 'r2', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', timestampMs: 1_050_000, accountEmail: 'a@example.com' },
    // Auxiliary compaction row ignored.
    { id: 'cp', conversationId: 'c1', kind: 'compaction', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-hydrogen', timestampMs: 1_100_000 },
    // Same-account rollout switch well outside +-15s tolerance.
    { id: 'r3', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon', timestampMs: 1_200_000, accountEmail: 'b@example.com' },
    { id: 'r4', conversationId: 'c1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', timestampMs: 1_210_000, accountEmail: 'b@example.com' }
  ];

  const byObjects = annotateModelRoutingSwitches(rows, { accountTimeline: timeline, switchToleranceMs: 15000 });
  const byTimestamps = annotateModelRoutingSwitches(rows, { accountTimeline: switchTimestamps, switchToleranceMs: 15000 });
  for (const map of [byObjects, byTimestamps]) {
    assert.deepEqual(map.get('r2'), { from: 'gemini-neon', to: 'gemini-neon-a', nearAccountSwitch: true });
    assert.deepEqual(map.get('r4'), { from: 'gemini-neon', to: 'gemini-neon-a', nearAccountSwitch: false });
    assert.equal(map.has('cp'), false);
    assert.equal(map.has('r1'), false);
  }
  // r3 transitioned from r2 (a -> b explicit accountEmail diff) -> nearAccountSwitch true.
  assert.equal(byObjects.get('r3').nearAccountSwitch, true);
});

test('summarizeResponseModels, summarizeSubagentSession, pricedSession, and usage-sync whitelist L1 fields safely', () => {
  const reqs = [
    { id: '1', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon', inputTokens: 10, outputTokens: 5, timestampMs: 1000 },
    { id: '2', model: 'Gemini 4 Neon (XHigh)', responseModel: 'gemini-neon-a', inputTokens: 20, outputTokens: 10, timestampMs: 2000 }
  ];
  const sum = summarizeResponseModels(reqs);
  assert.equal(sum.latest, 'gemini-neon-a');
  assert.deepEqual(sum.models, ['gemini-neon', 'gemini-neon-a']);
  assert.deepEqual(sum.counts, [{ responseModel: 'gemini-neon', count: 1 }, { responseModel: 'gemini-neon-a', count: 1 }]);
  assert.equal(sum.variantSwitched, true);

  const sub = summarizeSubagentSession({ conversationId: 'sub-1', modelName: 'Gemini 4 Neon (XHigh)', requests: reqs });
  assert.equal(sub.responseModel, 'gemini-neon-a');
  assert.deepEqual(sub.responseModels, ['gemini-neon', 'gemini-neon-a']);
  assert.equal(sub.variantSwitched, true);
  assert.equal(sub.routingKind, 'variant');
  assert.equal(sub.routingBadge, '-a');

  const singlePriced = pricedSession({ requests: reqs, turns: [] }, [], {});
  assert.deepEqual(singlePriced.modelBreakdown, []);
  const multiPriced = pricedSession({
    requests: [...reqs, { id: '3', model: 'Gemini 4 Hydrogen (High)', responseModel: 'gemini-hydrogen-tiered-high', inputTokens: 10, outputTokens: 5, timestampMs: 3000 }],
    turns: []
  }, [], {});
  assert.equal(multiPriced.modelBreakdown.length, 2);
  const neonGroup = multiPriced.modelBreakdown.find(m => m.id === modelIdentity('Gemini 4 Neon (XHigh)').id);
  assert.deepEqual(neonGroup.responseModels, ['gemini-neon', 'gemini-neon-a']);

  const now = Date.now();
  const raw = {
    id: 'sync-1', conversationId: 'conv-1', timestampMs: now - 1000,
    model: 'Gemini 4 Hydrogen (High)',
    responseModel: 'gemini-hydrogen-tiered-high\u0007',
    responseModelFull: 'models/gemini-hydrogen-tiered-high',
    serviceTier: 'priority',
    apiProvider: 26,
    modelEnum: 1530,
    subagentType: 'secret-workspace-engineer',
    mendelExperimentIds: [12345, 67890],
    status: 'success', inputTokens: 10, outputTokens: 5
  };
  const prepared = preparePeerRequests([raw], { deviceId: 'd1', deviceName: 'dev', privacyMode: true, now })[0];
  assert.equal(prepared.responseModel, 'gemini-hydrogen-tiered-high');
  assert.equal(prepared.apiProvider, 26);
  assert.equal(prepared.modelEnum, 1530);
  assert.equal(prepared.serviceTier, 'priority');
  assert.equal(Object.hasOwn(prepared, 'subagentType'), false);
  assert.equal(Object.hasOwn(prepared, 'mendelExperimentIds'), false);

  const sanitized = sanitizePeerRequest({ ...raw, apiProvider: 24 }, { deviceId: 'd1', deviceName: 'dev', privacyMode: true });
  assert.equal(sanitized.responseModel, 'gemini-hydrogen-tiered-high');
  assert.equal(Object.hasOwn(sanitized, 'apiProvider'), false);
  assert.equal(Object.hasOwn(sanitized, 'subagentType'), false);
  assert.equal(Object.hasOwn(sanitized, 'mendelExperimentIds'), false);
});

test('nativeSource compiles dashboard helpers cleanly and all 13 locales translate L1 labels without middle dots', () => {
  const bundle = nativeSource('https://127.0.0.1:54999', []);
  assert.doesNotThrow(() => new vm.Script(bundle));
  assert.match(bundle, /classifyModelRouting,extractAccountSwitchTimestamps,annotateModelRoutingSwitches,summarizeResponseModels/);

  const keys = [
    'Actual model', 'Actual response', 'Routing variant',
    'Same-family routing variant (often rollout or tiering)',
    'Cross-family model',
    'Matched', 'Switched in session', 'Switched in turn',
    'Synced with account switch', 'Switched within same account',
    'Routing variant/diff', 'Service tier', 'Full model'
  ];
  for (const lang of SUPPORTED_LANGUAGES) {
    if (lang === 'zh-CN' || lang === 'zh-TW' || lang === 'en') continue;
    const pack = getLocalePack(lang);
    for (const key of keys) {
      const val = pack?.uiEntries?.[key];
      assert.equal(typeof val, 'string', `missing ${lang} translation for ${key}`);
      assert.ok(val.trim().length > 0, `empty ${lang} translation for ${key}`);
      assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(val), false, `middle dot in ${lang} translation for ${key}`);
    }
  }
  assert.equal(toZhTw('实际模型 / 同族路由变体（多为灰度或分档） / 异族返回'), '實際模型 / 同族路由變體（多為灰度或分檔） / 異族返回');
});

test('turnValueSig and stateValueSig include L1 responseModel fields so memo caches do not swallow updates', () => {
  const uiSrc = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const turnSigMatch = uiSrc.match(/const turnValueSig = t =>[\s\S]*?\.compactionDurationMs\]\) : '';/);
  assert.ok(turnSigMatch, 'turnValueSig definition should exist');
  const turnValueSig = vm.runInNewContext(`(${turnSigMatch[0].replace(/^const turnValueSig = /, '').replace(/;$/, '')})`);
  const baseTurn = { turnNumber: 1, modelName: 'Gemini 4 Neon (XHigh)', latestResponseModel: 'gemini-neon', responseModels: ['gemini-neon'], variantSwitched: false, routingKind: 'matched', routingBadge: '' };
  assert.notEqual(turnValueSig(baseTurn), turnValueSig({ ...baseTurn, latestResponseModel: 'gemini-neon-a', responseModels: ['gemini-neon', 'gemini-neon-a'], variantSwitched: true, routingKind: 'variant', routingBadge: '-a' }));

  const stateSigMatch = uiSrc.match(/const stateValueSig = r => \{[\s\S]*?\.join\('\|'\);\r?\n    \};/);
  assert.ok(stateSigMatch, 'stateValueSig definition should exist');
  const stateValueSig = vm.runInNewContext(`(() => { const turnValueSig = () => ''; ${stateSigMatch[0]} return stateValueSig; })()`);
  const baseState = { conversationId: 'c1', modelName: 'Gemini 4 Neon (XHigh)', latestResponseModel: 'gemini-neon', responseModels: ['gemini-neon'], variantSwitched: false, modelBreakdown: [{ id: 'gemini-neon', responseModels: ['gemini-neon'] }] };
  assert.notEqual(stateValueSig(baseState), stateValueSig({ ...baseState, latestResponseModel: 'gemini-neon-a' }));
  assert.notEqual(stateValueSig(baseState), stateValueSig({ ...baseState, modelBreakdown: [{ id: 'gemini-neon', responseModels: ['gemini-neon', 'gemini-neon-a'] }] }));
});
