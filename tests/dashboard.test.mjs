import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateCacheAnomalies, dateRange, distributionModels, distributionProjects, isBufferedTailFlush, modelIdentity, projectIdentity, resolveRequestSpeed, resolveWeeklyQuotaWindow, robustPeakTps, summarizeDevices, summarizeProjects, summarizeRequests, subscriptionIdentity, timestampToMs } from '../lib/dashboard.mjs';

test('weekly quota bounds stale resets and includes expired pool starts in mixed ranges', () => {
  const day = 86_400_000;
  const now = 30 * day;
  const bucket = (name, resetTimeMs) => ({ buckets: [{ bucketId: `${name}-weekly`, resetTimeMs, remainingFraction: resetTimeMs == null ? 1 : 0.5 }] });
  const rangeFor = (...groups) => resolveWeeklyQuotaWindow({ now, account: { groups }, fetchedAtMs: now - 1000 });
  const gemini = timestampMs => ({ model: 'Gemini 4 Neon', timestampMs, status: 'success' });
  const claude = timestampMs => ({ model: 'Claude Sonnet', timestampMs, status: 'success' });

  const recent = rangeFor(bucket('gemini', now - 5 * day), bucket('claude', now - 2 * day));
  assert.equal(recent.status, 'expired');
  assert.equal(recent.start, now - 5 * day);
  assert.equal(recent.end, now);
  assert.equal(recent.match(gemini(recent.start - 1)), false);
  assert.equal(recent.match(gemini(recent.start)), true);
  assert.equal(recent.match(claude(recent.start)), false);
  assert.equal(rangeFor(bucket('gemini', now)).status, 'expired');

  const stale = rangeFor(bucket('gemini', now - 7 * day), bucket('claude', now - 20 * day));
  assert.equal(stale.status, 'fallback');
  assert.equal(stale.start, now - 7 * day);
  assert.equal(stale.match(claude(stale.start - 1)), false);
  assert.equal(stale.match(claude(stale.start)), true);

  const unstarted = rangeFor(bucket('gemini', now - 5 * day), bucket('claude', null));
  assert.equal(unstarted.status, 'expired');
  assert.equal(unstarted.start, now - 5 * day);
  assert.equal(unstarted.match(claude(now - day)), false);
  assert.equal(unstarted.match(claude(now - 500)), true);

  const mixed = rangeFor(bucket('gemini', now + 5 * day), bucket('claude', now - 5 * day));
  assert.equal(mixed.status, 'active');
  assert.equal(mixed.start, now - 5 * day);
  assert.equal(mixed.resetTimeMs, now + 5 * day);
  const summary = summarizeRequests([claude(now - 4 * day), claude(now - 3 * day), gemini(now - day)], mixed);
  assert.equal(summary.requests.length, 3);
  assert.equal(summary.points[0].requests, 0);
  assert.equal(summary.models.find(m => m.id === 'claude-sonnet').healthBuckets[6].good, 1);

  const mixedStale = rangeFor(bucket('gemini', now + 5 * day), bucket('claude', now - 20 * day));
  assert.equal(mixedStale.start, now - 7 * day);
  assert.equal(mixedStale.match(claude(mixedStale.start - 1)), false);
  assert.equal(mixedStale.match(claude(mixedStale.start)), true);
});

test('request counts separate recorded and retry errors, and average speeds prefer stream timing', () => {
  const request = (timestampMs, fields) => ({ timestampMs, model: 'Gemini', deviceId: 'local', status: 'success', ...fields });
  const stream = { outputTokens: 100, tpsMode: 'stream', tpsDurationMs: 1000 };
  const whole = { outputTokens: 10, tpsMode: 'whole', tpsDurationMs: 5000 };
  const rows = [
    request(1, { ...stream, retryErrors: ['429', '503'], retries: 4 }),
    request(2, { ...stream, tpsDurationMs: 3000 }),
    request(3, whole),
    request(4, { status: 'recorded', retries: 1 }),
    request(5, { status: 'error', error: 'final', retryErrors: ['429', 'final', ' '] }),
    request(10, { ...whole, model: 'Claude', deviceId: 'peer' }),
    request(20, { status: 'recorded' })
  ];
  const result = summarizeRequests(rows, { start: 0, end: 320 });
  assert.equal(result.requests.length, 7);
  assert.deepEqual([result.success, result.errors, result.recorded, result.retryErrorCount], [4, 1, 2, 4]);
  const gemini = result.models.find(m => m.id === 'gemini');
  assert.deepEqual([gemini.success, gemini.errors, gemini.recorded, gemini.retryErrorCount], [3, 1, 2, 4]);
  assert.deepEqual(gemini.healthBuckets[0], { good: 3, errors: 1, recorded: 1, retryErrorCount: 4 });
  assert.deepEqual(gemini.healthBuckets[2], { good: 0, errors: 0, recorded: 1, retryErrorCount: 0 });
  assert.equal(gemini.avgTps, 50);
  assert.equal(result.models.find(m => m.id === 'claude').avgTps, 2);
  assert.deepEqual(summarizeDevices(rows).map(d => [d.id, d.avgTps]), [['local', 50], ['peer', 2]]);
});
test('calendar ranges use local midnight and a Monday week boundary',()=>{
 const now=+new Date(2026,10,13,12,30),midnight=+new Date(2026,10,13);
 assert.deepEqual(dateRange('today',now),{start:midnight,end:now});
 assert.deepEqual(dateRange('yesterday',now),{start:+new Date(2026,10,12),end:midnight});
 assert.equal(dateRange('week',now).start,+new Date(2026,10,9));
 assert.equal(dateRange('month',now).start,+new Date(2026,10,1));
 assert.deepEqual(dateRange('custom',now,{start:'2026-11-10',end:'2026-11-12'}),{start:+new Date(2026,10,10),end:midnight});
 assert.equal(dateRange('24h',now).end-dateRange('24h',now).start,86400000);
});

test('paired distribution groups share model order and preserve unknown expenses',()=>{
  assert.deepEqual(distributionModels([]),[]);
  const models=Array.from({length:7},(_,i)=>({id:'model-'+i,tokens:100-i,cost:i===5?null:i/10}));
  const entries=distributionModels(models);assert.equal(entries.length,6);assert.equal(entries[5].id,'__other__');
  assert.equal(entries.reduce((sum,m)=>sum+m.tokens,0),models.reduce((sum,m)=>sum+m.tokens,0));
  assert.equal(entries[5].cost,.6);assert.equal(distributionModels([{id:'unknown',tokens:10,cost:null}])[0].cost,null);
});
test('model effort variants aggregate with catalog entries and preserve unpriced costs',()=>{
 assert.deepEqual(modelIdentity('Gemini 4 Hydrogen (XHigh)'),{id:'gemini-hydrogen',effort:'xhigh'});
 assert.deepEqual(modelIdentity('claude-opus-5-5-high'),{id:'claude-opus-5-5',effort:'high'});
 assert.deepEqual(modelIdentity('Orchestrator (Neon)'),{id:'gemini-pro-orchestrator-neon',effort:''});
 assert.deepEqual(modelIdentity('Orchestrator (Carbon)'),{id:'gemini-pro-orchestrator',effort:''});
 assert.deepEqual(modelIdentity('Orchestrator (Argon)'),{id:'gemini-pro-orchestrator-argon',effort:''});
 assert.deepEqual(modelIdentity('Orchestrator Gemini 4 Neon Extra High'),{id:'gemini-pro-orchestrator-neon',effort:'xhigh'});
 assert.deepEqual(modelIdentity('Orchestrator (Claude Opus 5.5)'),{id:'orchestrator-claude-opus-5-5',effort:''});
 assert.deepEqual(modelIdentity('Orchestrator Claude Opus 5.5 (Medium)'),{id:'orchestrator-claude-opus-5-5',effort:'medium'});
 assert.deepEqual(modelIdentity('Claude Opus 5.5 (Orchestrator)'),{id:'claude-opus-5-5',effort:''});
 const summary=summarizeRequests([
 {model:'Gemini 4 Hydrogen (High)',timestampMs:1000,inputTokens:100,cacheReadTokens:20,outputTokens:100,durationMs:1000,tps:100,costUsd:.2,status:'success'},
 {model:'gemini-hydrogen-low',timestampMs:2000,inputTokens:100,outputTokens:300,durationMs:6000,tps:50,costUsd:.3,status:'success'},
 {model:'unknown',timestampMs:3000,inputTokens:1,status:'error',costUsd:null},
 {model:'excluded',timestampMs:4000,inputTokens:9999,costUsd:10},
 ],{start:1000,end:4000},[{modelId:'gemini-hydrogen-medium'},{modelId:'zero-usage'}]);
 assert.equal(summary.requests.length,3);assert.equal(summary.tokens,621);assert.equal(summary.cost,.5);
 const model=summary.models.find(m=>m.id==='gemini-hydrogen');assert.equal(model.requests,2);assert.equal(model.peakTps,100);assert.ok(Math.abs(model.avgTps-400000/7000)<1e-9);
 assert.equal(summary.models.find(m=>m.id==='unknown').cost,null);assert.equal(summary.models.find(m=>m.id==='zero-usage').requests,0);
 assert.equal(summary.points.reduce((sum,p)=>sum+p.requests,0),3);
 assert.equal(summarizeRequests([{model:'x',timestampMs:1,inputTokens:1}],{start:0,end:2}).cost,null);
});

test('summarizeRequests filters by usage source within the existing date range', () => {
  const requests = [
    { id: 'desktop', timestampMs: 1, inputTokens: 10, source: 'app' },
    { id: 'cli', timestampMs: 2, inputTokens: 20, source: 'cli' },
    { id: 'legacy', timestampMs: 3, inputTokens: 30 },
    { id: 'excluded', timestampMs: 4, inputTokens: 40, source: 'cli' }
  ];
  const range = { start: 0, end: 4, match: r => r.timestampMs < 4 };
  const all = summarizeRequests(requests, range, [], { source: 'all' });
  const app = summarizeRequests(requests, range, [], { source: 'app' });
  const cli = summarizeRequests(requests, range, [], { source: 'cli' });
  assert.deepEqual(all.requests.map(r => r.id), ['desktop', 'cli', 'legacy']);
  assert.deepEqual(app.requests.map(r => r.id), ['desktop', 'legacy']);
  assert.deepEqual(cli.requests.map(r => r.id), ['cli']);
  assert.deepEqual([all.tokens, app.tokens, cli.tokens], [60, 40, 20]);
});

test('membership style uses explicit native tier identity and never guesses Ultra multipliers',()=>{
 assert.deepEqual(subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier'}),{family:'ultra',multiplier:null,style:'ultra',label:'Google AI Ultra',id:'g1-ultra-tier'});
 assert.equal(subscriptionIdentity({name:'Google AI Pro'}).family,'pro');
 assert.equal(subscriptionIdentity({name:'Google AI Ultra 5x'}).style,'ultra5');
 assert.equal(subscriptionIdentity({id:'g1-ultra-20x-tier'}).label,'Google AI Ultra 20x');
 assert.equal(subscriptionIdentity({name:'Google AI Ultra',description:'20 TB storage'}).multiplier,null);
 assert.equal(subscriptionIdentity({name:'Google AI Ultra (20x)'}).multiplier,20);assert.equal(subscriptionIdentity({}).family,'unknown');
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier',upgradeSubscriptionText:'You are subscribed to the best Google AI plan.'}),
  {family:'ultra',multiplier:20,style:'ultra20',label:'Google AI Ultra 20x',id:'g1-ultra-tier'}
 );
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier',upgradeSubscriptionText:'You are subscribed to the best Google AI plan.',upgradeSubscriptionUri:'https://one.google.com/plans'}),
  {family:'ultra',multiplier:20,style:'ultra20',label:'Google AI Ultra 20x',id:'g1-ultra-tier'}
 );
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier',upgradeSubscriptionText:'You have the highest rate limits.'}),
  {family:'ultra',multiplier:null,style:'ultra',label:'Google AI Ultra',id:'g1-ultra-tier'}
 );
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier',upgradeSubscriptionText:'You can upgrade to a higher Google AI Ultra plan to receive the highest rate limits.',upgradeSubscriptionUri:'https://one.google.com/explore-plan/gemini-advanced'}),
  {family:'ultra',multiplier:5,style:'ultra5',label:'Google AI Ultra 5x',id:'g1-ultra-tier'}
 );
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-tier',upgradeSubscriptionText:'Upgrade now for the highest rate limits.'}),
  {family:'ultra',multiplier:5,style:'ultra5',label:'Google AI Ultra 5x',id:'g1-ultra-tier'}
 );
 assert.deepEqual(
  subscriptionIdentity({name:'Google AI Ultra',id:'g1-ultra-lite-tier'}),
  {family:'ultra',multiplier:5,style:'ultra5',label:'Google AI Ultra 5x',id:'g1-ultra-lite-tier'}
 );
});

test('empty custom dates do not start at the Unix epoch and reversed dates are inclusive',()=>{
 const now=+new Date(2026,10,13,12);
 assert.deepEqual(dateRange('custom',now),{start:now-86400000,end:now});
 assert.deepEqual(dateRange('custom',now,{start:'2026-11-13',end:'2026-11-10'}),{start:+new Date(2026,10,10),end:+new Date(2026,10,14)});
 assert.equal(dateRange('all',now,{oldestTimestamp:1000}).start,1000);
});

test('summarizeRequests computes overall and per-model cache hit rates and annotateCacheAnomalies avoids false positives',()=>{
  const base=1_700_000_000_000;
  const reqs=[
    // First cold request -> NOT an anomaly
    {id:'r1',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base,inputTokens:20000,cacheReadTokens:0,outputTokens:500,status:'success',costUsd:0.1},
    // Warm cached request 30s later (90% hit) -> NOT an anomaly
    {id:'r2',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+30_000,inputTokens:2000,cacheReadTokens:18000,outputTokens:400,status:'success',costUsd:0.02},
    // Sudden full cache wipeout 45s later -> CLEARED anomaly
    {id:'r3',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+75_000,inputTokens:22000,cacheReadTokens:0,outputTokens:500,status:'success',costUsd:0.12},
    // Consecutive 0% miss 20s after wipeout -> MISSED anomaly
    {id:'r3b',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+95_000,inputTokens:24000,cacheReadTokens:0,outputTokens:400,status:'success',costUsd:0.13},
    // Re-warmed cache 20s later (92% hit)
    {id:'r4',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+115_000,inputTokens:2000,cacheReadTokens:23000,outputTokens:300,status:'success',costUsd:0.02},
    // Large new file pasted (cacheRead still 22000 >= 50% of 23000) -> dilution, NOT anomaly
    {id:'r5',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+140_000,inputTokens:150000,cacheReadTokens:22000,outputTokens:300,status:'success',costUsd:0.5},
    // Warm again then cliff drop 50s later (cacheRead dropped from 150000 to 5000, hit 3.2%) -> DROPPED anomaly
    {id:'r6',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+170_000,inputTokens:5000,cacheReadTokens:150000,outputTokens:300,status:'success',costUsd:0.05},
    {id:'r7',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+220_000,inputTokens:150000,cacheReadTokens:5000,outputTokens:300,status:'success',costUsd:0.5},
    // Context compaction / rewind (155k -> 15k) 40s later -> NOT an anomaly
    {id:'r7b',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+260_000,inputTokens:15000,cacheReadTokens:0,outputTokens:200,status:'success',costUsd:0.05},
    // Non-caching model consecutive 0% misses -> NOT an anomaly (model has never returned cacheRead > 0)
    {id:'r8',conversationId:'c1',model:'Gemini 4 Hydrogen (High)',timestampMs:base+180_000,inputTokens:20000,cacheReadTokens:0,outputTokens:200,status:'success',costUsd:0.01},
    {id:'r8b',conversationId:'c1',model:'Gemini 4 Hydrogen (High)',timestampMs:base+210_000,inputTokens:22000,cacheReadTokens:0,outputTokens:200,status:'success',costUsd:0.01},
    // Same cache-capable model after > 5 min TTL expiry -> cold start NOT anomaly, but 30s follow-up 0% IS MISSED
    {id:'r9',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+260_000+400_000,inputTokens:160000,cacheReadTokens:0,outputTokens:300,status:'success',costUsd:0.5},
    {id:'r10',conversationId:'c1',model:'Gemini 4 Neon (High)',timestampMs:base+260_000+430_000,inputTokens:165000,cacheReadTokens:0,outputTokens:300,status:'success',costUsd:0.5}
  ];
  const summary=summarizeRequests(reqs,{start:base-1000,end:base+1_000_000});
  assert.equal(summary.cacheReadTokens,218000);
  assert.equal(summary.inputTokens,757000);
  assert.equal(summary.cacheHitPercent,22.4);
  const neon=summary.models.find(m=>m.id==='gemini-neon');
  assert.equal(neon.cacheReadTokens,218000);
  assert.equal(neon.cacheHitPercent,23.4);
  const hydrogen=summary.models.find(m=>m.id==='gemini-hydrogen');
  assert.equal(hydrogen.cacheHitPercent,0);

  const anomalies=annotateCacheAnomalies(reqs);
  assert.equal(anomalies.size,4);
  assert.equal(anomalies.get('r3')?.kind,'cleared');
  assert.equal(anomalies.get('r3')?.gapMs,45000);
  assert.equal(anomalies.get('r3b')?.kind,'missed');
  assert.equal(anomalies.get('r7')?.kind,'dropped');
  assert.equal(anomalies.get('r10')?.kind,'missed');
  assert.equal(anomalies.has('r1'),false);
  assert.equal(anomalies.has('r5'),false);
  assert.equal(anomalies.has('r7b'),false);
  assert.equal(anomalies.has('r8'),false);
  assert.equal(anomalies.has('r8b'),false);
  assert.equal(anomalies.has('r9'),false);
});


test('weeklyQuota resolves exact native reset windows, per-pool cycle boundaries, untouched 100% pools, and persisted sample fallbacks', () => {
  assert.equal(timestampToMs({ seconds: 1795856368n, nanos: 250000000 }), 1795856368250);
  assert.equal(timestampToMs(1795856368000), 1795856368000);
  assert.equal(timestampToMs(null), null);

  const SEVEN_DAYS_MS = 7 * 86400_000;
  const now = 1_795_283_196_000;
  const geminiResetMs = 1_795_856_368_000;
  const geminiCycleStartMs = geminiResetMs - SEVEN_DAYS_MS;
  const fetchedAtMs = now - 20_000;

  // Case 1: Live account with active Gemini weekly cycle and untouched (100% left, no resetTime) Claude/GPT weekly bucket
  const liveAccount = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remaining: { case: 'remainingFraction', value: 0.99 }, resetTime: { seconds: BigInt(geminiResetMs / 1000), nanos: 0 } },
          { bucketId: 'gemini-5h', window: '5h', remaining: { case: 'remainingFraction', value: 0.98 }, resetTime: { seconds: BigInt((now + 7200_000) / 1000), nanos: 0 } }
        ]
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: 'claude-weekly', window: 'weekly', remaining: { case: 'remainingFraction', value: 1 }, resetTime: null },
          { bucketId: 'claude-5h', window: '5h', remaining: { case: 'remainingFraction', value: 1 }, resetTime: null }
        ]
      }
    ]
  };

  const range = dateRange('weeklyQuota', now, { account: liveAccount, fetchedAtMs });
  assert.equal(range.status, 'active');
  assert.equal(range.source, 'live');
  assert.equal(range.start, geminiCycleStartMs);
  assert.equal(range.end, now);
  assert.equal(range.resetTimeMs, geminiResetMs);

  const requests = [
    // Previous Gemini cycle request (finished before geminiCycleStartMs) -> excluded
    { id: 'old-gem', model: 'Gemini 4 Carbon (High)', timestampMs: geminiCycleStartMs - 10_000, durationMs: 2_000, inputTokens: 500_000, cacheReadTokens: 0, outputTokens: 1_000, costUsd: 1.01, status: 'success' },
    // Cycle-triggering Gemini request (started 500ms before cycleStartMs, finished 800ms after) -> included
    { id: 'trigger-gem', model: 'Gemini 4 Carbon (High)', timestampMs: geminiCycleStartMs - 500, durationMs: 1_300, inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 500, costUsd: 0.21, status: 'success' },
    // In-cycle Orchestrator (Gemini) & Argon (unified under Gemini when no dedicated Argon pool) -> included
    { id: 'orch-gem', model: 'Orchestrator Gemini 4 Neon Extra High', timestampMs: geminiCycleStartMs + 60_000, durationMs: 1_000, inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 500, costUsd: 0.16, status: 'success' },
    { id: 'argon-gem', model: 'Gemini 4 Argon (Medium)', timestampMs: geminiCycleStartMs + 120_000, durationMs: 1_000, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 200, costUsd: 0.04, status: 'success' },
    // Historical Claude request from 2 days ago while Claude weekly bucket is 100% untouched -> excluded
    { id: 'old-claude', model: 'Claude Opus 5.5 (Medium)', timestampMs: now - 2 * 86400_000, durationMs: 2_000, inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 2_000, costUsd: 1.24, status: 'success' },
    // Brand-new Claude request sent after fetchedAtMs before next quota poll -> included
    { id: 'new-claude', model: 'Claude Sonnet 5.5 (Medium)', timestampMs: fetchedAtMs + 5_000, durationMs: 1_000, inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 200, costUsd: 0.03, status: 'success' }
  ];

  const summary = summarizeRequests(requests, range);
  assert.deepEqual(summary.requests.map(r => r.id), ['trigger-gem', 'orch-gem', 'argon-gem', 'new-claude']);

  // Case 2: Mid-cycle early reset boundary from quota.observe estimates refines cycleStartMs only when resetTimeMs matches
  const earlyBoundaryMs = geminiCycleStartMs + 3600_000;
  const refined = resolveWeeklyQuotaWindow({
    account: liveAccount,
    estimates: [
      { bucketId: 'gemini-weekly', cycleStartMs: earlyBoundaryMs, resetTimeMs: geminiResetMs },
      { bucketId: 'claude-weekly', cycleStartMs: now - SEVEN_DAYS_MS, resetTimeMs: null }
    ],
    fetchedAtMs,
    now
  });
  assert.equal(refined.start, earlyBoundaryMs);
  assert.equal(refined.pools.find(p => p.key === 'claude')?.state, 'unstarted');

  const mismatchedEst = resolveWeeklyQuotaWindow({
    account: liveAccount,
    estimates: [{ bucketId: 'gemini-weekly', cycleStartMs: earlyBoundaryMs, resetTimeMs: geminiResetMs - 999_000 }],
    fetchedAtMs,
    now
  });
  assert.equal(mismatchedEst.start, geminiCycleStartMs);

  // Case 3: All weekly buckets untouched (100% remaining, no active resetTime) -> unstarted, excludes prior-week usage
  const allFull = resolveWeeklyQuotaWindow({
    account: {
      groups: [
        { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTimeMs: null }] },
        { displayName: 'Claude and GPT models', buckets: [{ bucketId: 'claude-weekly', window: 'weekly', remainingFraction: 1, resetTimeMs: null }] }
      ]
    },
    fetchedAtMs: now,
    now
  });
  assert.equal(allFull.status, 'unstarted');
  assert.equal(summarizeRequests(requests, allFull).requests.length, 0);

  // Case 4: Persisted quotaSamples fallback while live account RPC is still in-flight
  const fromSamples = resolveWeeklyQuotaWindow({
    account: null,
    quotaSamples: [{ bucketId: 'gemini-weekly', resetTimeMs: geminiResetMs, lastAt: now - 5_000 }],
    now
  });
  assert.equal(fromSamples.status, 'active');
  assert.equal(fromSamples.source, 'samples');
  assert.equal(fromSamples.start, geminiCycleStartMs);
  assert.equal(fromSamples.resetTimeMs, geminiResetMs);

  // Case 5: Fallback when neither live account nor valid samples exist
  const fallback = resolveWeeklyQuotaWindow({ account: null, quotaSamples: [], now });
  assert.equal(fallback.status, 'fallback');
  assert.equal(fallback.start, now - SEVEN_DAYS_MS);

  // Case 6: Requests explicitly tagged to another account are excluded from current account's weekly window
  const scopedRange = resolveWeeklyQuotaWindow({ account: liveAccount, email: 'alice@example.com', fetchedAtMs, now });
  const mixedAccountReqs = [
    { id: 'alice-req', model: 'Gemini 4 Carbon (High)', timestampMs: geminiCycleStartMs + 60_000, durationMs: 1000, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, accountEmail: 'alice@example.com', status: 'success' },
    { id: 'bob-req', model: 'Gemini 4 Carbon (High)', timestampMs: geminiCycleStartMs + 90_000, durationMs: 1000, inputTokens: 9000, cacheReadTokens: 0, outputTokens: 100, accountEmail: 'bob@example.com', status: 'success' },
    { id: 'unattr-req', model: 'Gemini 4 Carbon (High)', timestampMs: geminiCycleStartMs + 120_000, durationMs: 1000, inputTokens: 500, cacheReadTokens: 0, outputTokens: 100, accountEmail: '', status: 'success' }
  ];
  assert.deepEqual(summarizeRequests(mixedAccountReqs, scopedRange).requests.map(r => r.id), ['alice-req', 'unattr-req']);

  // Case 7: Filtering by an inactive account email MUST use that inactive account's cached groups (NOT active account's live window/estimates/samples)
  const bobResetMs = now + 2 * 86400_000;
  const bobCycleStartMs = bobResetMs - SEVEN_DAYS_MS;
  const accountsState = {
    activeId: 'a1',
    accounts: [
      { id: 'a1', email: 'alice@example.com', syncedAtMs: fetchedAtMs, groups: liveAccount.groups },
      {
        id: 'a2',
        email: 'bob@example.com',
        syncedAtMs: now - 3600_000,
        groups: [{
          displayName: 'Gemini Models',
          buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.7, resetTimeMs: bobResetMs }]
        }]
      },
      { id: 'a3', email: 'charlie@example.com', syncedAtMs: null, groups: [] }
    ]
  };
  const bobRange = resolveWeeklyQuotaWindow({
    account: liveAccount,
    accounts: accountsState,
    estimates: [{ bucketId: 'gemini-weekly', cycleStartMs: geminiCycleStartMs + 7200_000, resetTimeMs: geminiResetMs }],
    quotaSamples: [{ bucketId: 'gemini-weekly', resetTimeMs: geminiResetMs, lastAt: now - 5_000 }],
    email: 'bob@example.com',
    activeEmail: 'alice@example.com',
    fetchedAtMs,
    now
  });
  assert.equal(bobRange.source, 'cached-account');
  assert.equal(bobRange.status, 'active');
  assert.equal(bobRange.resetTimeMs, bobResetMs);
  assert.equal(bobRange.start, bobCycleStartMs);

  // Inactive account with no cached groups falls back cleanly instead of borrowing active account's live window or quotaSamples
  const charlieRange = resolveWeeklyQuotaWindow({
    account: liveAccount,
    accounts: accountsState,
    quotaSamples: [{ bucketId: 'gemini-weekly', resetTimeMs: geminiResetMs, lastAt: now - 5_000 }],
    email: 'charlie@example.com',
    activeEmail: 'alice@example.com',
    fetchedAtMs,
    now
  });
  assert.equal(charlieRange.source, 'fallback');
  assert.equal(charlieRange.status, 'fallback');
  assert.equal(charlieRange.resetTimeMs, null);

  // Case 8: Disabled buckets are ignored, and untouched 100% weekly bucket with description: '' is treated as unstarted
  const placeholderUnstarted = resolveWeeklyQuotaWindow({
    account: {
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remaining: { case: 'remainingFraction', value: 1 }, resetTime: { seconds: BigInt(Math.floor((now + SEVEN_DAYS_MS) / 1000)) }, description: '' },
          { bucketId: 'gemini-weekly-disabled', window: 'weekly', remainingFraction: 0.2, resetTimeMs: now + 86400_000, disabled: true }
        ]
      }]
    },
    fetchedAtMs: now,
    now
  });
  assert.equal(placeholderUnstarted.status, 'unstarted');
  assert.equal(placeholderUnstarted.resetTimeMs, null);
});

test('weekly quota can apply the active account window to requests from every account', () => {
  const day = 86_400_000;
  const now = 10 * day;
  const alice = 'alice@example.com';
  const bob = 'bob@example.com';
  const groups = resetTimeMs => [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.5, resetTimeMs }] }];
  const options = {
    account: { groups: groups(15 * day) },
    activeEmail: alice,
    email: alice,
    accounts: { accounts: [{ email: bob, groups: groups(12 * day) }] }
  };
  const requests = [
    { id: 'alice-current', model: 'Gemini Carbon', accountEmail: alice, timestampMs: 8 * day },
    { id: 'bob-current', model: 'Gemini Carbon', accountEmail: bob, timestampMs: 9 * day },
    { id: 'bob-earlier', model: 'Gemini Carbon', accountEmail: bob, timestampMs: 7 * day }
  ];
  const all = dateRange('weeklyQuota', now, { ...options, filterByEmail: false });
  assert.equal(all.start, 8 * day);
  assert.equal(all.resetTimeMs, 15 * day);
  assert.deepEqual(summarizeRequests(requests, all).requests.map(r => r.id), ['alice-current', 'bob-current']);

  const onlyAlice = resolveWeeklyQuotaWindow({ ...options, now });
  assert.deepEqual(summarizeRequests(requests, onlyAlice).requests.map(r => r.id), ['alice-current']);
  const onlyBob = resolveWeeklyQuotaWindow({ ...options, now, email: bob });
  assert.equal(onlyBob.start, 5 * day);
  assert.deepEqual(summarizeRequests(requests, onlyBob).requests.map(r => r.id), ['bob-current', 'bob-earlier']);
});

test('weekly quota totals use separate Gemini, third-party and Argon billing boundaries', () => {
  const day = 86400000, now = 10 * day;
  const quotaSamples = ['gemini-weekly', '3p-weekly', 'argon-weekly'].map((bucketId, i) => ({ bucketId, resetTimeMs: now + (3 + i) * day }));
  const range = resolveWeeklyQuotaWindow({ now, quotaSamples });
  const models = ['Gemini Carbon', 'Orchestrator (Claude Opus)', 'GPT', 'Gemini Argon', 'unknown'];
  const requests = models.flatMap(model => [6, 7, 8].map(d => ({ model, timestampMs: d * day })));
  assert.deepEqual(summarizeRequests(requests, range).requests.map(r => r.timestampMs / day), [6,7,8, 7,8, 7,8, 8, 6,7,8]);
  assert.equal(range.match({ model: 'GPT', timestampMs: now - 1, durationMs: 2 }), false);
});

test('robustPeakTps filters short-stream inflation and isolated buffered spikes while preserving ultra-fast streams and fallbacks', () => {
  assert.equal(robustPeakTps([]), null);
  assert.equal(robustPeakTps([{ outputTokens: 0, durationMs: 1000, tps: 0 }]), null);

  // 1. Short-stream (< 3s) inflation excluded when sustained streams (>= 3s, >= 100 tokens) exist
  const hydrogenRows = [
    { outputTokens: 564, ttftMs: 4000, streamingMs: 580, durationMs: 4580, tpsDurationMs: 580, tps: 971.9, wholeTps: 123.1, tpsMode: 'stream' },
    { outputTokens: 900, ttftMs: 3000, streamingMs: 5000, durationMs: 8000, tpsDurationMs: 5000, tps: 180, wholeTps: 112.5, tpsMode: 'stream' },
    { outputTokens: 1200, ttftMs: 2500, streamingMs: 5000, durationMs: 7500, tpsDurationMs: 5000, tps: 240, wholeTps: 160, tpsMode: 'stream' }
  ];
  assert.equal(robustPeakTps(hydrogenRows), 240);

  // 2. Isolated multi-step partial-buffer spike (19s / 964 tok/s after 96s TTFT) rejected by Tukey upper fence
  const neonRows = [120, 128, 135, 142, 150, 165].map(tps => ({
    outputTokens: Math.round(tps * 6),
    ttftMs: 4000,
    streamingMs: 6000,
    durationMs: 10000,
    tpsDurationMs: 6000,
    tps,
    wholeTps: Number((Math.round(tps * 6) * 1000 / 10000).toFixed(1)),
    tpsMode: 'stream'
  }));
  neonRows.push({
    outputTokens: 18316,
    ttftMs: 96000,
    streamingMs: 19000,
    durationMs: 115000,
    tpsDurationMs: 19000,
    tps: 964.0,
    wholeTps: 159.3,
    tpsMode: 'stream'
  });
  assert.equal(robustPeakTps(neonRows), 165);

  // 3. Genuinely ultra-fast Flash stream (wholeTps >= 0.5 * tps) is preserved even above Tukey fence
  const flashRows = [300, 320, 340, 360, 380].map(tps => ({
    outputTokens: tps * 4,
    ttftMs: 1000,
    streamingMs: 4000,
    durationMs: 5000,
    tpsDurationMs: 4000,
    tps,
    wholeTps: Number((tps * 4 * 1000 / 5000).toFixed(1)),
    tpsMode: 'stream'
  }));
  flashRows.push({
    outputTokens: 4946,
    ttftMs: 1160,
    streamingMs: 4000,
    durationMs: 5160,
    tpsDurationMs: 4000,
    tps: 1236.5,
    wholeTps: 958.6,
    tpsMode: 'stream'
  });
  assert.equal(robustPeakTps(flashRows), 1236.5);

  // 4. IQR == 0 guard uses q3 * 1.25 floor so small natural variance is kept while extreme spikes are rejected
  const flatRows = [100, 100, 100, 100, 118].map(tps => ({
    outputTokens: tps * 4,
    ttftMs: 10000,
    streamingMs: 4000,
    durationMs: 14000,
    tpsDurationMs: 4000,
    tps,
    wholeTps: Number((tps * 4 * 1000 / 14000).toFixed(1)),
    tpsMode: 'stream'
  }));
  assert.equal(robustPeakTps(flatRows), 118);
  flatRows.push({
    outputTokens: 720,
    ttftMs: 14000,
    streamingMs: 4000,
    durationMs: 18000,
    tpsDurationMs: 4000,
    tps: 180,
    wholeTps: 40,
    tpsMode: 'stream'
  });
  assert.equal(robustPeakTps(flatRows), 118);

  // 5. Fallback when < 5 samples or only short/whole requests exist
  assert.equal(robustPeakTps(neonRows.slice(0, 3).concat({ outputTokens: 1200, ttftMs: 2000, streamingMs: 4000, durationMs: 6000, tpsDurationMs: 4000, tps: 300, wholeTps: 200, tpsMode: 'stream' })), 300);
  const shortOnly = [
    { outputTokens: 80, ttftMs: 500, streamingMs: 800, durationMs: 1300, tpsDurationMs: 800, tps: 100, wholeTps: 61.5, tpsMode: 'stream' },
    { outputTokens: 50, ttftMs: 400, streamingMs: 600, durationMs: 1000, tpsDurationMs: 600, tps: 83.3, wholeTps: 50, tpsMode: 'stream' }
  ];
  assert.equal(robustPeakTps(shortOnly), 100);

  // 6. The dashboard uses the same sustained, filtered samples for both speeds.
  const staleTail = {
    model: 'Gemini 4 Neon (High)',
    timestampMs: 5000,
    inputTokens: 1000,
    outputTokens: 1707,
    ttftMs: 17627,
    streamingMs: 865,
    durationMs: 18492,
    tpsDurationMs: 865,
    tps: 1973.4,
    wholeTps: 92.3,
    tpsMode: 'stream',
    status: 'success'
  };
  assert.equal(isBufferedTailFlush(1707, 865, 18492), true);
  assert.equal(resolveRequestSpeed({ outputTokens: 1707, ttftMs: 17627, streamingMs: 865 }).tps, 92.3);
  const rows = [
    ...neonRows.map((r, idx) => ({ ...r, model: 'Gemini 4 Neon (High)', timestampMs: 1000 + idx * 100, inputTokens: 100, status: 'success' })),
    staleTail
  ];
  const summary = summarizeRequests(rows, { start: 0, end: 10000 });
  const neon = summary.models.find(m => m.id === 'gemini-neon');
  for (const stats of [neon, summarizeDevices(rows)[0]]) {
    assert.equal(stats.peakTps, 165);
    assert.equal(stats.avgTps, 140);
  }
  const fallback = summarizeRequests([staleTail], { start: 0, end: 10000 });
  assert.equal(fallback.models[0].avgTps, 1707 * 1000 / 18492);
});

test('projectIdentity normalizes POSIX, Windows, name-only, and unassigned project metadata', () => {
  assert.deepEqual(projectIdentity({ projectPath: 'C:\\Work\\Dev\\Repo\\' }), {
    id: 'c:/work/dev/repo',
    name: 'Repo',
    path: 'C:/Work/Dev/Repo',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: 'c:/work/dev/repo', projectName: 'Repo' }), {
    id: 'c:/work/dev/repo',
    name: 'Repo',
    path: 'c:/work/dev/repo',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: 'C:\\' }), {
    id: 'c:',
    name: 'C:',
    path: 'C:',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: '/work/team-a/app/', projectName: 'app' }), {
    id: '/work/team-a/app',
    name: 'app',
    path: '/work/team-a/app',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: '/', projectName: '' }), {
    id: '/',
    name: '/',
    path: '/',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: '', projectName: 'standalone' }), {
    id: 'standalone',
    name: 'standalone',
    path: '',
    unassigned: false
  });
  assert.deepEqual(projectIdentity({ projectPath: '', projectName: '' }), {
    id: '__unassigned__',
    name: '',
    path: '',
    unassigned: true
  });
  assert.deepEqual(projectIdentity(null), {
    id: '__unassigned__',
    name: '',
    path: '',
    unassigned: true
  });
});

test('summarizeProjects aggregates usage by project, sorts descending, disambiguates duplicate names, merges Windows case variants, and groups unassigned requests', () => {
  const day1 = Date.UTC(2026, 10, 15, 10, 0, 0);
  const day2 = Date.UTC(2026, 10, 16, 10, 0, 0);
  const projects = summarizeProjects([
    { conversationId: 'c1', projectName: 'app', projectPath: '/work/team-a/app', timestampMs: day1, inputTokens: 100, cacheReadTokens: 300, outputTokens: 50, costUsd: 0.2 },
    { conversationId: 'c2', projectName: 'app', projectPath: '/work/team-a/app', timestampMs: day2, inputTokens: 100, cacheReadTokens: 0, outputTokens: 50, costUsd: 0.1 },
    { conversationId: 'c3', projectName: 'app', projectPath: '/work/team-b/app', timestampMs: day1 + 2000, inputTokens: 1000, cacheReadTokens: 500, outputTokens: 200, costUsd: 0.8 },
    { conversationId: 'c4', projectName: 'powertools', projectPath: '/work/powertools/', timestampMs: day1 + 3000, inputTokens: 5000, cacheReadTokens: 5000, outputTokens: 1000, costUsd: null },
    { conversationId: 'c5', projectName: 'win-repo', projectPath: 'C:\\Work\\Win-Repo\\', timestampMs: day1 + 4000, inputTokens: 200, cacheReadTokens: 0, outputTokens: 100, costUsd: 0 },
    { conversationId: 'c6', projectName: 'win-repo', projectPath: 'c:/work/win-repo', timestampMs: day1 + 5000, inputTokens: 300, cacheReadTokens: 0, outputTokens: 100, costUsd: 0 },
    { conversationId: 'c7', projectName: '', projectPath: '', timestampMs: day1 + 6000, inputTokens: 50, cacheReadTokens: 0, outputTokens: 10 }
  ]);
  assert.equal(projects.length, 5);
  assert.equal(projects[0].name, 'powertools');
  assert.equal(projects[0].displayName, 'powertools');
  assert.equal(projects[0].tokens, 11000);
  assert.equal(projects[0].cost, null);
  assert.equal(projects[0].priced, 0);
  assert.equal(projects[0].cacheHitPercent, 50);

  assert.equal(projects[1].displayName, 'team-b/app');
  assert.equal(projects[1].tokens, 1700);
  assert.equal(projects[1].cost, 0.8);

  assert.equal(projects[2].id, 'c:/work/win-repo');
  assert.equal(projects[2].requests, 2);
  assert.equal(projects[2].conversations, 2);
  assert.equal(projects[2].tokens, 700);
  assert.equal(projects[2].cost, 0);
  assert.equal(projects[2].priced, 2);

  assert.equal(projects[3].displayName, 'team-a/app');
  assert.equal(projects[3].conversations, 2);
  assert.equal(projects[3].activeDays, 2);
  assert.equal(projects[3].requests, 2);
  assert.equal(projects[3].cacheHitPercent, 60);
  assert.ok(Math.abs(projects[3].cost - 0.3) < 1e-9);
  assert.equal(projects[3].lastActiveMs, day2);

  assert.equal(projects[4].unassigned, true);
  assert.equal(projects[4].id, '__unassigned__');
  assert.deepEqual(summarizeProjects([]), []);
});

test('distributionProjects slices top-N by metric, collapses overflow under __other__, and preserves compatibility with summarizeRequests filters', () => {
  assert.deepEqual(distributionProjects([]), []);
  const base = Date.UTC(2026, 10, 15, 12, 0, 0);
  const requests = [
    { conversationId: 'c1', projectName: 'p1', projectPath: '/w/p1', model: 'Gemini', timestampMs: base + 1000, inputTokens: 600, outputTokens: 100, costUsd: 0.1 },
    { conversationId: 'c2', projectName: 'p2', projectPath: '/w/p2', model: 'Gemini', timestampMs: base + 2000, inputTokens: 500, outputTokens: 100, costUsd: 0.9 },
    { conversationId: 'c3', projectName: 'p3', projectPath: '/w/p3', model: 'Gemini', timestampMs: base + 3000, inputTokens: 400, outputTokens: 100, costUsd: 0.2 },
    { conversationId: 'c4', projectName: 'p3', projectPath: '/w/p3', model: 'Gemini', timestampMs: base + 3500, inputTokens: 10, outputTokens: 10, costUsd: 0.05 },
    { conversationId: 'c5', projectName: 'p3', projectPath: '/w/p3', model: 'Gemini', timestampMs: base + 3800, inputTokens: 10, outputTokens: 10, costUsd: 0.05 },
    { conversationId: 'c6', projectName: 'p4', projectPath: '/w/p4', model: 'Gemini', timestampMs: base + 4000, inputTokens: 300, outputTokens: 100, costUsd: 0.3 },
    { conversationId: 'c7', projectName: 'p5', projectPath: '/w/p5', model: 'Gemini', timestampMs: base + 5000, inputTokens: 200, outputTokens: 100, costUsd: 0.4 },
    { conversationId: 'c8', projectName: 'p6', projectPath: '/w/p6', model: 'Gemini', timestampMs: base + 6000, inputTokens: 100, outputTokens: 50, costUsd: null },
    { conversationId: 'c9', projectName: 'p7', projectPath: '/w/p7', model: 'Gemini', timestampMs: base + 7000, inputTokens: 50, outputTokens: 50, costUsd: 0.05 },
    { conversationId: 'c-out', projectName: 'outside', projectPath: '/w/outside', model: 'Gemini', timestampMs: base - 10000, inputTokens: 99999, outputTokens: 0, costUsd: 99 }
  ];

  // Filter through summarizeRequests first to confirm range filtering carries project metadata intact
  const summary = summarizeRequests(requests, { start: base, end: base + 10000 });
  const stats = summarizeProjects(summary.requests);
  assert.equal(stats.some(p => p.name === 'outside'), false);

  const byTokens = distributionProjects(stats, 5);
  assert.equal(byTokens.length, 6);
  assert.equal(byTokens[0].name, 'p1');
  assert.equal(byTokens[0].value, 700);
  assert.equal(byTokens[5].id, '__other__');
  assert.equal(byTokens[5].isOther, true);
  assert.equal(byTokens[5].tokens, 250);
  assert.equal(byTokens[5].value, 250);
  assert.equal(byTokens[5].requests, 2);
  assert.ok(Math.abs(byTokens[5].cost - 0.05) < 1e-9);

  const byCost = distributionProjects(stats, { metric: 'cost', limit: 3 });
  assert.equal(byCost.length, 4);
  assert.equal(byCost[0].name, 'p2');
  assert.equal(byCost[0].value, 0.9);
  assert.equal(byCost[3].id, '__other__');

  const byRequests = distributionProjects(stats, { metric: 'requests', limit: 2 });
  assert.equal(byRequests.length, 3);
  assert.equal(byRequests[0].name, 'p3');
  assert.equal(byRequests[0].value, 3);
  assert.equal(byRequests[2].id, '__other__');
  assert.equal(byRequests[2].value, 5);
});

test('summarizeRequests computes buffered-tail-aware per-model avgTtftMs while ignoring auxiliary and non-positive samples', () => {
  const base = Date.UTC(2026, 10, 15, 12, 0, 0);
  const requests = [
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 1000, inputTokens: 100, outputTokens: 200, ttftMs: 1200, streamingMs: 1000, durationMs: 2200, status: 'success' },
    { model: 'Gemini 4 Hydrogen (Medium)', timestampMs: base + 2000, inputTokens: 100, outputTokens: 200, ttftMs: 2800, streamingMs: 1000, durationMs: 3800, status: 'success' },
    // Buffered tail flushes should be excluded when genuine streamed samples exist for the model
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 2200, inputTokens: 100, outputTokens: 1000, ttftMs: 18000, streamingMs: 100, durationMs: 18100, tpsMode: 'whole', status: 'success' },
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 2400, inputTokens: 100, outputTokens: 800, ttftMs: 24000, streamingMs: 200, durationMs: 24200, tpsMode: 'stream', status: 'success' },
    // Invalid / non-positive / auxiliary samples should be excluded
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 3000, inputTokens: 100, outputTokens: 0, ttftMs: null, status: 'error' },
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 3500, inputTokens: 100, outputTokens: 100, ttftMs: 0, streamingMs: 1000, durationMs: 1000, status: 'success' },
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 4000, inputTokens: 100, outputTokens: 0, ttftMs: -50, status: 'error' },
    { model: 'Gemini 4 Hydrogen (High)', timestampMs: base + 4200, inputTokens: 100, outputTokens: 0, ttftMs: Number.NaN, status: 'error' },
    { model: 'Gemini 4 Hydrogen (High)', kind: 'compaction', role: 'compaction', timestampMs: base + 5000, inputTokens: 5000, outputTokens: 500, ttftMs: 90000, durationMs: 95000, status: 'success' },
    { model: 'Gemini 4 Hydrogen (High)', kind: 'checkpoint', role: 'checkpoint', timestampMs: base + 5200, inputTokens: 2000, outputTokens: 200, ttftMs: 45000, durationMs: 46000, status: 'success' },
    // All-buffered model should fall back to its buffered samples rather than returning null
    { model: 'Gemini 4 Carbon (High)', timestampMs: base + 5500, inputTokens: 200, outputTokens: 900, ttftMs: 14000, streamingMs: 100, durationMs: 14100, tpsMode: 'whole', status: 'success' },
    { model: 'Gemini 4 Carbon (Medium)', timestampMs: base + 5700, inputTokens: 200, outputTokens: 1200, ttftMs: 16000, streamingMs: 150, durationMs: 16150, status: 'success' },
    // Model with no valid positive TTFT samples stays null
    { model: 'Gemini 4 Neon (High)', timestampMs: base + 6000, inputTokens: 100, outputTokens: 100, ttftMs: null, streamingMs: 1000, durationMs: 1000, status: 'success' },
    { model: 'Gemini 4 Neon (High)', timestampMs: base + 6200, inputTokens: 100, outputTokens: 100, ttftMs: 0, streamingMs: 1000, durationMs: 1000, status: 'success' }
  ];
  const summary = summarizeRequests(requests.reverse(), { start: base, end: base + 10000 }, [{ modelId: 'gemini-argon', label: 'Gemini 4 Argon' }]);
  const hydrogen = summary.models.find(m => m.id === 'gemini-hydrogen');
  const carbon = summary.models.find(m => m.id === 'gemini-carbon');
  const neon = summary.models.find(m => m.id === 'gemini-neon');
  const argon = summary.models.find(m => m.id === 'gemini-argon');
  assert.equal(hydrogen.avgTtftMs, 2000);
  assert.equal(carbon.avgTtftMs, 15000);
  assert.equal(neon.avgTtftMs, null);
  assert.equal(argon.avgTtftMs, null);
  const stats = ({ avgTtftMs, p50TtftMs, p90TtftMs, lastTtftMs, bufferedTtftCount }) =>
    [avgTtftMs, p50TtftMs, p90TtftMs, lastTtftMs, bufferedTtftCount];
  assert.deepEqual(stats(summary), [2000, 2000, 2640, 2800, 4]);
  assert.deepEqual(stats(hydrogen), [2000, 2000, 2640, 2800, 2]);
  assert.deepEqual(stats(carbon), [15000, 15000, 15800, 16000, 2]);
  assert.deepEqual(stats(neon), [null, null, null, null, 0]);
  assert.deepEqual(stats(argon), [null, null, null, null, 0]);
});

test('cache anomalies compare requests within the same reasoning tier', () => {
  const base = { conversationId: 'tier', status: 'success' };
  const row = (id, tier, timestampMs, cacheReadTokens) => ({
    ...base, id, model: `Gemini 4 Carbon (${tier})`, timestampMs, inputTokens: 22000 - cacheReadTokens, cacheReadTokens
  });
  const anomalies = annotateCacheAnomalies([
    row('medium-warm', 'Medium', 1000, 20000),
    row('high-cold', 'High', 2000, 0),
    row('high-warm', 'High', 3000, 21000),
    row('high-cleared', 'High', 4000, 0)
  ]);
  assert.equal(anomalies.has('high-cold'), false);
  assert.equal(anomalies.get('high-cleared')?.kind, 'cleared');
});

test('resolveRequestSpeed returns null tps for zero-output timed requests instead of 0 tok/s', () => {
  const zero = resolveRequestSpeed({ outputTokens: 0, ttftMs: 1200, streamingMs: 300 });
  assert.equal(zero.tps, null);
  assert.equal(zero.wholeTps, null);
  assert.equal(zero.tpsMode, null);
  assert.equal(zero.durationMs, 1500);

  const positive = resolveRequestSpeed({ outputTokens: 100, ttftMs: 500, streamingMs: 2000 });
  assert.equal(positive.tps, 50);
  assert.equal(positive.wholeTps, 40);
  assert.equal(positive.tpsMode, 'stream');
});
