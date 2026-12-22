import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { isRemoteControlConversationId, normalizeRemoteTrajectoryPayload } from '../lib/remote-trajectory.mjs';
import { parseRemoteTrajectorySession, parseRemoteTurnToolDetails } from '../lib/session-parser.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';

const clientSrc = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

const RC_ID = 'rc~inst123~550e8400-e29b-41d4-a716-446655440000';
const RC_SUB_ID = 'rc~inst123~660e8400-e29b-41d4-a716-446655440000';

test('isRemoteControlConversationId validates strict rc~<instance>~<nativeId> format', () => {
  assert.equal(isRemoteControlConversationId(RC_ID), true);
  assert.equal(isRemoteControlConversationId('rc~host_1~conv-99'), true);
  assert.equal(isRemoteControlConversationId('550e8400-e29b-41d4-a716-446655440000'), false);
  assert.equal(isRemoteControlConversationId('rc~~missing'), false);
  assert.equal(isRemoteControlConversationId('rc~inst~../escape'), false);
  assert.equal(isRemoteControlConversationId(''), false);
  assert.equal(isRemoteControlConversationId(null), false);
});

test('parseRemoteTrajectorySession builds complete contextWindow, speed, turns, compaction, progress, and toolDetails from remote trajectory', () => {
  const t0 = 1797155654000;
  const raw = {
    conversationId: RC_ID,
    projectId: 'proj-rc',
    workspaces: [{
      folderUri: 'file:///home/dev/remote-repo',
      gitRootUri: 'file:///home/dev/remote-repo',
      repoName: 'remote-repo',
      recordedBranch: 'main'
    }],
    taskMarkdown: '- [x] Inspect telemetry\n- [/] Implement stream\n- [ ] Ship fix\n',
    taskUpdatedAtMs: t0 + 9000,
    steps: [
      { stepIndex: 0, type: 'USER_INPUT', content: 'Analyze Remote Control performance', createdMs: t0 },
      {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        content: 'Reading files first.',
        generatorModel: 1532,
        createdMs: t0 + 200,
        viewableMs: t0 + 1700,
        finishedMs: t0 + 3700,
        completedMs: t0 + 3700,
        toolCalls: [
          { id: 'call_1', name: 'read_file', argumentsJson: JSON.stringify({ Path: '/home/dev/remote-repo/index.js' }) },
          { id: 'call_2', name: 'update_steps', argumentsJson: JSON.stringify({ steps: [{ title: 'Inspect telemetry', status: 'done' }, { title: 'Implement stream', status: 'in_progress' }] }) }
        ]
      },
      { stepIndex: 2, type: 'GENERIC', status: 3, toolCallId: 'call_1', toolName: 'read_file', content: 'Analyzed index.js', startedMs: t0 + 3710, completedMs: t0 + 3910 },
      { stepIndex: 3, type: 'GENERIC', status: 3, toolCallId: 'call_2', toolName: 'update_steps', content: 'OK', startedMs: t0 + 3910, completedMs: t0 + 3920 },
      {
        stepIndex: 4,
        type: 'PLANNER_RESPONSE',
        content: 'All done with the analysis.',
        generatorModel: 1532,
        createdMs: t0 + 4000,
        viewableMs: t0 + 5000,
        finishedMs: t0 + 7000,
        completedMs: t0 + 7000
      }
    ],
    generatorMetadata: [
      {
        executionId: 'exec-1',
        stepIndices: [1, 2, 3],
        modelEnum: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        responseModel: 'gemini-4-neon-high',
        inputTokens: 12000,
        cacheReadTokens: 8000,
        outputTokens: 400,
        thinkingTokens: 120,
        responseTokens: 280,
        apiProvider: 24,
        requestId: 'req-1',
        retries: 0,
        ttftMs: 1500,
        streamingMs: 2000,
        context: {
          usedTokens: 20000,
          maxTokens: 1000000,
          categories: [{ key: 'group-0', label: 'System', tokens: 8000, children: [{ label: 'Rules', tokens: 8000 }] }]
        }
      },
      {
        executionId: 'exec-1',
        stepIndices: [4],
        modelEnum: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        responseModel: 'gemini-4-neon-high',
        inputTokens: 2000,
        cacheReadTokens: 20400,
        outputTokens: 600,
        thinkingTokens: 100,
        responseTokens: 500,
        apiProvider: 24,
        requestId: 'req-2',
        retries: 1,
        retryErrors: ['stream idle timeout'],
        ttftMs: 1000,
        streamingMs: 2000,
        context: {
          usedTokens: 22400,
          maxTokens: 1000000,
          categories: [{ key: 'group-0', label: 'System', tokens: 8000, children: [] }]
        }
      }
    ]
  };

  const parsed = parseRemoteTrajectorySession(RC_ID, raw);
  assert.equal(parsed.conversationId, RC_ID);
  assert.equal(parsed.modelName, 'Gemini Neon (High)');
  assert.equal(parsed.workspace?.name, 'remote-repo');
  assert.equal(parsed.workspaceDetails?.recordedBranch, 'main');
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].status, 'complete');
  assert.equal(parsed.turns[0].toolCallCount, 2);
  assert.equal(parsed.telemetry.requestCount, 2);
  assert.equal(parsed.telemetry.inputTokens, 14000);
  assert.equal(parsed.telemetry.cacheReadTokens, 28400);
  assert.equal(parsed.telemetry.outputTokens, 1000);
  assert.equal(parsed.telemetry.thinkingTokens, 220);
  assert.ok(parsed.telemetry.tps > 200, `expected realistic TPS > 200, got ${parsed.telemetry.tps}`);
  assert.ok(parsed.telemetry.latestTps > 200);
  assert.equal(parsed.contextWindow.usedTokens, 22400);
  assert.equal(parsed.contextWindow.maxTokens, 1000000);
  assert.equal(parsed.contextWindow.categories[0].label, 'System');
  assert.equal(parsed.progress.tasks.length, 3);
  assert.equal(parsed.progress.completed, 1);

  const details = parseRemoteTurnToolDetails(RC_ID, 0, raw);
  assert.equal(details.ok, true);
  assert.equal(details.toolCount, 2);
  assert.ok(details.toolGroups.length >= 1);
});

test('normalizeRemoteTrajectoryPayload falls back cleanly when chatModel metadata is stripped (PROD_UI) and handles compaction checkpoints', () => {
  const t0 = 1797155700000;
  const raw = {
    conversationId: RC_ID,
    steps: [
      { stepIndex: 0, type: 'USER_INPUT', content: 'First prompt', createdMs: t0 },
      {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        content: 'First answer',
        generatorModel: 1530,
        createdMs: t0 + 100,
        viewableMs: t0 + 600,
        finishedMs: t0 + 1600,
        completedMs: t0 + 1600,
        modelUsage: {
          model: 1530,
          inputTokens: 15000,
          cacheReadTokens: 5000,
          outputTokens: 300,
          thinkingOutputTokens: 50,
          responseOutputTokens: 250,
          apiProvider: 24,
          requestId: 'msg-fallback-1'
        }
      },
      { stepIndex: 2, type: 'CHECKPOINT', status: 3, isCompaction: true, summaryTokens: 1800, createdMs: t0 + 2000, completedMs: t0 + 3000 }
    ],
    // Stripped PROD_UI generatorMetadata with no chatModel token fields
    generatorMetadata: [
      { executionId: 'e1', stepIndices: [1], modelEnum: 1530 }
    ]
  };

  const { database } = normalizeRemoteTrajectoryPayload(RC_ID, raw);
  assert.equal(database.generations.length, 1);
  assert.equal(database.generations[0].inputTokens, 15000);
  assert.equal(database.generations[0].cacheReadTokens, 5000);
  assert.equal(database.generations[0].outputTokens, 300);
  assert.equal(database.generations[0].ttftMs, 500);
  assert.equal(database.generations[0].streamingMs, 1000);
  assert.deepEqual(database.checkpointSteps, [2]);
  assert.deepEqual(database.latestCheckpoint, { stepIndex: 2, summaryTokens: 1800 });

  const parsed = parseRemoteTrajectorySession(RC_ID, raw);
  assert.equal(parsed.telemetry.outputTokens, 300);
  assert.equal(parsed.telemetry.tps, 300);
  assert.equal(parsed.contextWindow.compactedPending, true);
  assert.equal(parsed.contextWindow.preCompactUsedTokens, 20000);
});

test('native-client ensureRemoteTrajectory and fetchRemoteTrajectory stream BigInt protobuf snapshots, debounce updates, and dispose cleanly', async () => {
  const createdStreams = [];
  const summaries = {
    [RC_ID]: {
      status: 2,
      stepCount: 2,
      lastModifiedTime: { seconds: 1797155660n },
      trajectoryMetadata: {
        projectId: 'proj-rc',
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///srv/app', branchName: 'feat/rc' }]
      }
    },
    [RC_SUB_ID]: {
      status: 1,
      stepCount: 2,
      parentConversationId: RC_ID,
      lastModifiedTime: { seconds: 1797155665n }
    }
  };
  const makeState = (cid, outTokens) => ({
    status: 2,
    trajectorySlice: {
      stepsSlice: { startIndex: 0 },
      stepsInSlice: [
        {
          type: 14,
          status: 3,
          metadata: { createdAt: { seconds: 1797155654n, nanos: 0 }, sourceTrajectoryStepInfo: { stepIndex: 0 } },
          step: { case: 'userInput', value: { userResponse: `Run on ${cid}` } }
        },
        {
          type: 15,
          status: 3,
          metadata: {
            createdAt: { seconds: 1797155655n, nanos: 0 },
            viewableAt: { seconds: 1797155656n, nanos: 0 },
            finishedGeneratingAt: { seconds: 1797155658n, nanos: 0 },
            completedAt: { seconds: 1797155658n, nanos: 0 },
            generatorModel: 1532,
            sourceTrajectoryStepInfo: { stepIndex: 1 }
          },
          step: { case: 'plannerResponse', value: { response: 'Done!', toolCalls: [] } }
        }
      ],
      generatorMetadatasInSlice: [
        {
          executionId: 'ex-1',
          stepIndices: [1],
          metadata: {
            case: 'chatModel',
            value: {
              model: 1532,
              modelDisplayName: 'Gemini Neon (High)',
              responseModel: 'gemini-4-neon-high',
              retries: 0,
              retryInfos: [],
              customMetadata: { request_id: `req-${cid}-${outTokens}` },
              usage: {
                model: 1532,
                inputTokens: 10000n,
                cacheReadTokens: 5000n,
                outputTokens: BigInt(outTokens),
                thinkingOutputTokens: 50n,
                responseOutputTokens: BigInt(outTokens - 50),
                apiProvider: 24
              },
              chatStartMetadata: {
                contextWindowMetadata: {
                  estimatedTokensUsed: 15000n,
                  maxContextTokens: 1000000n
                }
              },
              timeToFirstToken: { seconds: 1n, nanos: 0 },
              streamingDuration: { seconds: 2n, nanos: 0 }
            }
          }
        }
      ]
    }
  });

  const service = {
    forkConversation: async () => ({}),
    createAgentStateProviderForConvo(cid, opts) {
      let currentState = null;
      const listeners = new Set();
      const record = { cid, opts, disposed: false, emit(st) { currentState = st; for (const fn of listeners) fn(st); } };
      createdStreams.push(record);
      return {
        getState: () => currentState,
        onDidChange: fn => {
          listeners.add(fn);
          return { dispose: () => listeners.delete(fn) };
        },
        dispose: () => { record.disposed = true; listeners.clear(); }
      };
    }
  };
  const reduxStore = { getState: () => ({ trajectorySummaries: { summaries }, projects: { projects: {} } }), dispatch() {} };
  const rootEl = {
    '__reactFiber$rc': {
      tag: 10, type: {}, memoizedProps: { value: { store: reduxStore } },
      return: { tag: 10, type: {}, memoizedProps: { value: service }, return: null }
    }
  };
  const ctx = vm.createContext({
    location: { pathname: `/c/${RC_ID}`, search: '' },
    document: { querySelector: () => rootEl, querySelectorAll: () => [] },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(clientSrc, ctx);
  const adapter = ctx.__agyNativeAdapter;

  let notifyCount = 0;
  assert.equal(adapter.ensureRemoteTrajectory(RC_ID, () => { notifyCount++; }), null);
  assert.equal(createdStreams.length, 1);
  assert.equal(createdStreams[0].cid, RC_ID);
  assert.equal(createdStreams[0].opts.trajectoryVerbosity, 1);
  assert.equal(createdStreams[0].opts.initialStepsSlice.startIndex, 0);
  assert.equal(createdStreams[0].opts.initialGeneratorMetadatasSlice.startIndex, 0);

  // First emitted state publishes immediately and parses cleanly via parseRemoteTrajectorySession
  createdStreams[0].emit(makeState(RC_ID, 250));
  assert.equal(notifyCount, 1);
  const snap1 = adapter.ensureRemoteTrajectory(RC_ID);
  assert.ok(snap1?.rev > 0);
  const parsed = parseRemoteTrajectorySession(RC_ID, snap1.data);
  assert.equal(parsed.contextWindow.usedTokens, 15000);
  assert.equal(parsed.contextWindow.maxTokens, 1000000);
  assert.equal(parsed.telemetry.outputTokens, 250);
  assert.equal(parsed.workspace?.name, 'app');
  assert.equal(parsed.workspaceDetails?.recordedBranch, 'feat/rc');

  // One-shot fetchRemoteTrajectory for a child rc~ subagent resolves and immediately disposes its stream
  const subPromise = adapter.fetchRemoteTrajectory(RC_SUB_ID, { timeoutMs: 1000 });
  assert.equal(createdStreams.length, 2);
  createdStreams[1].emit(makeState(RC_SUB_ID, 120));
  const subSnap = await subPromise;
  assert.equal(createdStreams[1].disposed, true);
  assert.equal(parseRemoteTrajectorySession(RC_SUB_ID, subSnap.data).telemetry.outputTokens, 120);

  // Switching away to a local UUID disposes the active remote stream
  adapter.stopRemoteTrajectory();
  assert.equal(createdStreams[0].disposed, true);

  adapter.dispose();
});

test('startNativeIntegration ingests Remote Control trajectory for state, rev caching, turn.toolDetails, and subagents.stats without local files', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-rc-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998');
  const origin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: `${origin}/c/${RC_ID}`, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receive;
  let reqSeq = 0;
  const replies = new Map();
  const replyChunks = new Map();
  const sendRpc = async (method, payload) => {
    const id = ++reqSeq;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    settings: { get: () => ({ enabled: true, pricingMode: 'standard' }) },
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, hasRoot: true } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, { __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value))) });
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceiveChunk?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceiveChunk: (id, index, total, chunk) => {
              let slot = replyChunks.get(id);
              if (!slot || slot.total !== total) { slot = { total, received: 0, parts: new Array(total) }; replyChunks.set(id, slot); }
              slot.parts[index] = chunk;
              slot.received += 1;
              if (slot.received >= slot.total) {
                replyChunks.delete(id);
                replies.set(id, JSON.parse(slot.parts.join('')));
              }
              return 'ok';
            }
          });
          return { result: { value: 'ok' } };
        }
        return { result: { value: null } };
      }
    })
  });
  t.after(() => host());
  await host.ready;

  const t0 = 1797155800000;
  const rcPayload = {
    rev: 1,
    data: {
      conversationId: RC_ID,
      workspaces: [{ folderUri: 'file:///srv/remote-app', recordedBranch: 'main' }],
      steps: [
        { stepIndex: 0, type: 'USER_INPUT', content: 'Check remote status', createdMs: t0 },
        {
          stepIndex: 1,
          type: 'PLANNER_RESPONSE',
          content: 'Checking remote files.',
          generatorModel: 1532,
          createdMs: t0 + 100,
          viewableMs: t0 + 600,
          finishedMs: t0 + 1600,
          completedMs: t0 + 1600,
          toolCalls: [{ id: 'tc-1', name: 'read_file', argumentsJson: JSON.stringify({ Path: '/srv/remote-app/README.md' }) }]
        },
        { stepIndex: 2, type: 'GENERIC', status: 3, toolCallId: 'tc-1', toolName: 'read_file', content: 'Read README.md', startedMs: t0 + 1610, completedMs: t0 + 1710 }
      ],
      generatorMetadata: [{
        executionId: 'e1',
        stepIndices: [1, 2],
        modelEnum: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        responseModel: 'gemini-4-neon-high',
        inputTokens: 8000,
        cacheReadTokens: 4000,
        outputTokens: 350,
        thinkingTokens: 50,
        responseTokens: 300,
        ttftMs: 500,
        streamingMs: 1000,
        context: { usedTokens: 12000, maxTokens: 1000000, categories: [] }
      }]
    }
  };

  // 1. First state RPC ingests remoteTrajectory and returns full telemetry + priced cost
  const st1 = await sendRpc('state', { conversationId: RC_ID, remoteTrajectory: rcPayload });
  assert.equal(st1.conversationId, RC_ID);
  assert.equal(st1.modelName, 'Gemini Neon (High)');
  assert.equal(st1.contextWindow.usedTokens, 12000);
  assert.equal(st1.contextWindow.maxTokens, 1000000);
  assert.equal(st1.telemetry.outputTokens, 350);
  assert.equal(st1.turns.length, 1);
  assert.equal(st1.turns[0].toolCallCount, 1);
  assert.ok(st1.stateRev > 0);

  // 2. Second state RPC with knownRev and no remoteTrajectory hits cached remote snapshot -> unchanged
  const st2 = await sendRpc('state', { conversationId: RC_ID, knownRev: st1.stateRev });
  assert.equal(st2.unchanged, true);
  assert.equal(st2.stateRev, st1.stateRev);

  // 3. turn.toolDetails serves from cached remote trajectory snapshot
  const td = await sendRpc('turn.toolDetails', { conversationId: RC_ID, stepIndexStart: 0 });
  assert.equal(td.ok, true);
  assert.equal(td.toolCount, 1);
  assert.ok(td.toolGroups.length >= 1);

  // 4. subagents.stats parses rc~ child trajectories passed via remoteTrajectories
  const subStats = await sendRpc('subagents.stats', {
    conversationIds: [RC_SUB_ID],
    remoteTrajectories: { [RC_SUB_ID]: { rev: 1, data: { ...rcPayload.data, conversationId: RC_SUB_ID } } }
  });
  assert.ok(subStats.items[RC_SUB_ID], 'expected subagent stats for rc~ subagent');
  assert.equal(subStats.items[RC_SUB_ID].contextWindow.usedTokens, 12000);
  assert.equal(subStats.items[RC_SUB_ID].telemetry.outputTokens, 350);
});
