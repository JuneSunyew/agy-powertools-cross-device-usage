import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuotaTracker } from '../lib/quota.mjs';

const RATES = [{ model: 'gemini-neon', input: 2, output: 12, cache: 0.2 }];

function mkReq(id, ts, inputTokens = 1_000_000) {
  // Cost = 1M * $2/M + 50k * $12/M = $2.60; total tokens = 1,050,000
  return {
    id,
    model: 'Gemini 4 Neon (High)',
    timestampMs: ts,
    durationMs: 1000,
    inputTokens,
    cacheReadTokens: 0,
    outputTokens: 50_000
  };
}

function mkUnpricedReq(id, ts, inputTokens) {
  return { ...mkReq(id, ts, inputTokens), model: 'Gemini 4 Xenon', cacheReadTokens: 200_000 };
}

function quotaFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-unpriced-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = 1_796_300_000_000;
  const resetTimeMs = base + 6 * 86400_000;
  const path = join(dir, 'quota-samples.json');
  const observe = (fraction, requests, now = base, rates = RATES) => createQuotaTracker(dir).observe(
    [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: fraction, resetTimeMs }] }],
    requests,
    rates,
    now
  ).estimates[0];
  const sample = () => JSON.parse(readFileSync(path, 'utf8'))[0];
  return { base, resetTimeMs, path, observe, sample };
}

test('mixed quota usage counts all requests and tokens and resumes dollar estimates after pricing refresh', t => {
  const { base, observe, sample } = quotaFixture(t);
  const requests = [
    mkReq('priced-1', base - 12_000),
    mkUnpricedReq('unpriced', base - 10_000, 2_000_000),
    mkReq('priced-2', base - 8_000)
  ];
  const estimate = observe(0.96875, requests);
  assert.equal(estimate.observedRequests, 3);
  assert.equal(estimate.observedCostUsd, 5.2);
  assert.equal(estimate.estimateTokens, 4_350_000 * 32);
  assert.equal(estimate.remainingTokens, 4_350_000 * 31);
  assert.equal(estimate.estimateUsd, null);
  assert.equal(estimate.remainingUsd, null);
  assert.equal(estimate.confidence, 'unknown');
  assert.equal(sample().hasRemoteGap, undefined);
  assert.equal(sample().checkpoints[0].observedTokens, 4_350_000);
  assert.equal(sample().checkpoints[0].unpricedRequests, 1);

  const recovered = observe(0.9375, requests.slice(0, 2), base + 500);
  assert.equal(recovered.observedRequests, 3);
  assert.equal(recovered.estimateTokens, estimate.estimateTokens);
  assert.equal(recovered.estimateUsd, null);

  const rates = [...RATES, { model: 'gemini-4-xenon', input: 3, output: 12, cache: 0.4 }];
  const repriced = observe(0.96875, requests, base + 1_000, rates);
  assert.ok(Math.abs(repriced.observedCostUsd - 11.88) < 1e-9);
  assert.ok(Math.abs(repriced.estimateUsd - 11.88 * 32) < 1e-9);
  assert.ok(Math.abs(repriced.remainingUsd - 11.88 * 31) < 1e-9);
  assert.equal(repriced.estimateTokens, estimate.estimateTokens);
  assert.equal(sample().checkpoints[0].unpricedRequests, 0);
});

test('all-unpriced local usage calibrates tokens for the whole cycle without a remote gap', t => {
  const { base, observe, sample } = quotaFixture(t);
  const initial = [1, 2, 3].map(i => mkUnpricedReq(`first-${i}`, base - i * 2_000));
  const first = observe(0.96875, initial);
  assert.equal(first.observedRequests, 3);
  assert.equal(first.estimateTokens, 3 * 1_250_000 * 32);
  assert.equal(first.estimateUsd, null);
  assert.equal(sample().hasRemoteGap, undefined);

  const added = [1, 2, 3, 4].map(i => mkUnpricedReq(`added-${i}`, base + i * 10_000, 2_000_000));
  const second = observe(0.9375, [...initial, ...added], base + 90_000);
  assert.equal(second.observedRequests, 7);
  assert.equal(second.observedCostUsd, 0);
  const observedTokens = 3 * 1_250_000 + 4 * 2_250_000;
  assert.equal(second.estimateTokens, observedTokens * 16);
  assert.equal(second.remainingTokens, observedTokens * 15);
  assert.equal(second.estimateUsd, null);
  assert.equal(second.remainingUsd, null);
  const record = sample();
  assert.equal(record.hasRemoteGap, undefined);
  assert.equal(record.remoteGapLocked, undefined);
  assert.deepEqual(record.checkpoints.map(cp => cp.observedRequests), [3, 7]);
  assert.deepEqual(record.checkpoints.map(cp => cp.unpricedRequests), [3, 7]);
});

test('mixed incremental quota samples count unpriced activity after a real remote gap', t => {
  const { base, observe, sample } = quotaFixture(t);
  observe(0.75, []);
  const requests = [
    mkReq('priced-1', base + 10_000),
    mkUnpricedReq('unpriced', base + 20_000),
    mkReq('priced-2', base + 30_000),
    mkReq('priced-3', base + 40_000)
  ];
  const estimate = observe(0.71875, requests, base + 90_000);
  assert.equal(sample().hasRemoteGap, true);
  assert.equal(estimate.observedRequests, 4);
  assert.ok(Math.abs(estimate.observedCostUsd - 7.8) < 1e-9);
  assert.equal(estimate.estimateTokens, 4_400_000 * 32);
  assert.equal(estimate.estimateUsd, null);
  assert.equal(estimate.remainingUsd, null);
});

test('legacy quota checkpoints recover a falsely empty anchor when unpriced requests are available', t => {
  const { base, resetTimeMs, path, observe, sample } = quotaFixture(t);
  writeFileSync(path, JSON.stringify([{
    id: 'gemini-weekly',
    resetTimeMs,
    active: true,
    lastAt: base,
    hasRemoteGap: true,
    checkpoints: [{ atMs: base, fraction: 0.984375, observedCost: 0, observedTokens: 0, observedRequests: 0 }]
  }]));
  const estimate = observe(0.96875, [
    mkUnpricedReq('before-first-checkpoint', base - 10_000),
    mkReq('priced-1', base + 10_000),
    mkReq('priced-2', base + 20_000)
  ], base + 30_000);
  assert.equal(estimate.observedRequests, 3);
  assert.equal(estimate.estimateTokens, 3_350_000 * 32);
  assert.equal(estimate.estimateUsd, null);
  const record = sample();
  assert.equal(record.hasRemoteGap, undefined);
  assert.equal(record.checkpoints[0].observedRequests, 1);
  assert.equal(record.checkpoints[0].unpricedRequests, 1);
});

test('fully priced segments after an unpriced prefix use the measured segment for confidence', t => {
  const { base, observe, sample } = quotaFixture(t);
  const prefix = mkUnpricedReq('prefix', base - 10_000);
  observe(0.5, [prefix]);
  const priced = Array.from({ length: 8 }, (_, i) => mkReq(`priced-${i}`, base + i * 2_000 + 2_000));
  const low = observe(0.484375, [prefix, ...priced], base + 30_000);
  assert.equal(low.observedRequests, 8);
  assert.ok(Math.abs(low.estimateUsd - 8 * 2.6 * 64) < 1e-9);
  assert.equal(low.estimateTokens, 8 * 1_050_000 * 64);
  assert.equal(low.confidence, 'low');
  assert.equal(sample().hasRemoteGap, undefined);

  priced.push(mkReq('priced-8', base + 40_000));
  const medium = observe(0.4375, [prefix, ...priced], base + 50_000);
  assert.equal(medium.observedRequests, 9);
  assert.ok(Math.abs(medium.estimateUsd - 9 * 2.6 * 16) < 1e-9);
  assert.equal(medium.confidence, 'medium');
});

test('quota tracker prefers incremental calibration when requests occur before the first quota sample on an already-spent account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-presample-'));
  try {
    const tracker = createQuotaTracker(dir);
    const base = 1_796_000_000_000;
    const weeklyReset = base + 5 * 86400_000;

    // Account already spent 50% on another device; user sends 1 local request ($2.60 -> 2% of $130 weekly budget)
    // BEFORE the first quota sample arrives (so initial fraction = 0.48 with observedRequests = 1).
    const reqs = [mkReq('r1', base - 30_000)];
    const first = tracker.observe(
      [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.48, resetTimeMs: weeklyReset }] }],
      reqs,
      RATES,
      base,
      'bob@example.com'
    );
    assert.equal(first.estimates[0].estimateUsd, null);

    // User sends 3 more local requests ($7.80 -> drops fraction 0.48 -> 0.42, local delta = 0.06).
    // True weekly total = $7.80 / 0.06 = $130 (naive whole-cycle would wrongly give $10.40 / 0.58 = $17.93!).
    reqs.push(
      mkReq('r2', base + 60_000),
      mkReq('r3', base + 120_000),
      mkReq('r4', base + 180_000)
    );
    const second = tracker.observe(
      [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.42, resetTimeMs: weeklyReset }] }],
      reqs,
      RATES,
      base + 240_000,
      'bob@example.com'
    );
    assert.equal(second.estimates[0].observedRequests, 3);
    assert.ok(Math.abs(second.estimates[0].estimateUsd - 130) < 0.01, `Expected ~$130, got ${second.estimates[0].estimateUsd}`);
    assert.ok(Math.abs(second.estimates[0].estimateTokens - (3 * 1_050_000 / 0.06)) < 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota tracker persists hasRemoteGap across >16 checkpoints and never reverts to whole-cycle under-estimation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-gt16-'));
  try {
    const tracker = createQuotaTracker(dir);
    const base = 1_796_100_000_000;
    const weeklyReset = base + 6 * 86400_000;

    // Initial login on a new machine where 40% of weekly quota was already spent remotely (fraction = 0.60, 0 local requests)
    tracker.observe(
      [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.60, resetTimeMs: weeklyReset }] }],
      [],
      RATES,
      base,
      'carol@example.com'
    );

    // Record 20 local checkpoints (>16 slice limit!), each spending 2% ($2.60 -> true budget $130)
    const reqs = [];
    let lastRes = null;
    for (let i = 1; i <= 20; i++) {
      const ts = base + i * 60_000;
      reqs.push(mkReq(`c${i}`, ts));
      const frac = Number((0.60 - i * 0.02).toFixed(4));
      lastRes = tracker.observe(
        [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: weeklyReset }] }],
        reqs,
        RATES,
        ts + 10_000,
        'carol@example.com'
      );
    }

    assert.ok(lastRes);
    assert.ok(Math.abs(lastRes.estimates[0].estimateUsd - 130) < 0.05, `Expected ~$130 after 20 checkpoints, got ${lastRes.estimates[0].estimateUsd}`);

    // Verify hasRemoteGap persisted on disk and survives tracker reload
    const saved = JSON.parse(readFileSync(join(dir, 'quota-samples.json'), 'utf8'));
    assert.equal(saved[0].hasRemoteGap, true);
    assert.equal(saved[0].checkpoints.length, 16);

    const reloaded = createQuotaTracker(dir);
    const nextTs = base + 21 * 60_000;
    reqs.push(mkReq('c21', nextTs));
    const afterReload = reloaded.observe(
      [{ buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.18, resetTimeMs: weeklyReset }] }],
      reqs,
      RATES,
      nextTs + 10_000,
      'carol@example.com'
    );
    assert.ok(Math.abs(afterReload.estimates[0].estimateUsd - 130) < 0.05, `Expected ~$130 after reload, got ${afterReload.estimates[0].estimateUsd}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota tracker detects small 1%-5% remote prior spend on login and keeps weekly estimate larger than 5h estimate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-smallgap-'));
  try {
    const tracker = createQuotaTracker(dir);
    const base = 1_796_200_000_000;
    const reset5h = base + 4 * 3600_000;
    const resetWeekly = base + 6 * 86400_000;

    // New machine login: 5h untouched (1.0), weekly already 3% spent remotely (0.97, previously missed by <= 0.95!)
    const initial = tracker.observe(
      [{
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1.0, resetTimeMs: reset5h },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.97, resetTimeMs: resetWeekly }
        ]
      }],
      [],
      RATES,
      base,
      'dave@example.com'
    );
    assert.equal(initial.estimates.find(e => e.bucketId === 'gemini-weekly').estimateUsd, null);

    // Local session sends 3 requests ($7.80):
    // 5h drops 1.0 -> 0.74 (delta = 0.26 -> true 5h budget = $30)
    // weekly drops 0.97 -> 0.91 (local delta = 0.06 -> true weekly budget = $130; naive $7.80 / 0.09 would wrongly give $86.67!)
    const reqs = [
      mkReq('d1', base + 30_000),
      mkReq('d2', base + 60_000),
      mkReq('d3', base + 90_000)
    ];
    const after = tracker.observe(
      [{
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.74, resetTimeMs: reset5h },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.91, resetTimeMs: resetWeekly }
        ]
      }],
      reqs,
      RATES,
      base + 120_000,
      'dave@example.com'
    );
    const est5h = after.estimates.find(e => e.bucketId === 'gemini-5h');
    const estWeekly = after.estimates.find(e => e.bucketId === 'gemini-weekly');
    assert.ok(Math.abs(est5h.estimateUsd - 30) < 0.01, `Expected 5h ~$30, got ${est5h.estimateUsd}`);
    assert.ok(Math.abs(estWeekly.estimateUsd - 130) < 0.01, `Expected weekly ~$130, got ${estWeekly.estimateUsd}`);
    assert.ok(estWeekly.estimateUsd > est5h.estimateUsd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
