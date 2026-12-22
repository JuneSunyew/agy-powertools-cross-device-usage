import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuotaTracker } from '../lib/quota.mjs';
import { createPricingStore } from '../lib/pricing.mjs';
import { buildPeerSnapshot, writePeerSnapshotAsync } from '../lib/usage-sync.mjs';

const mkTempDir = prefix => mkdtempSync(join(tmpdir(), prefix));

const mkNeonReq = (id, timestampMs, usd, extra = {}) => ({
  id,
  model: 'Gemini 4 Neon',
  timestampMs,
  durationMs: 500,
  inputTokens: Math.round(usd / 3 * 1e6),
  cacheReadTokens: 0,
  outputTokens: 0,
  ...extra
});

test('family quota: separates idle remote drops and carries baseline to new <1% cycle', () => {
  const tmp = mkTempDir('agy-family-baseline-');
  try {
    const rates = createPricingStore(tmp).get().rates;
    const tracker = createQuotaTracker(tmp);
    const t0 = 1_800_000_000_000;
    const reset1 = t0 + 7 * 86400_000;
    const mkGroups = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: reset1 }] }];

    const r1 = tracker.observe(mkGroups(0.70), [], rates, t0 + 60_000, 'me@example.com', { pricingMode: 'standard' });
    assert.equal(r1.estimates[0].localUsedFraction, 0);
    assert.equal(r1.estimates[0].hasRemoteGap, true);

    const localReqs = Array.from({ length: 5 }, (_, i) => mkNeonReq(`r-${i}`, t0 + 120_000 + i * 5000, 4));
    const r2 = tracker.observe(mkGroups(0.60), localReqs, rates, t0 + 200_000, 'me@example.com', { pricingMode: 'standard' });
    const e2 = r2.estimates[0];
    assert.equal(e2.estimateSource, 'current');
    assert.ok(Math.abs(e2.estimateUsd - 200) < 0.2);
    assert.ok(Math.abs(e2.localUsedFraction - 0.10) < 0.002);
    assert.ok(Math.abs(e2.globalUsedUsd - 80) < 0.2);
    assert.ok(existsSync(join(tmp, 'quota-baselines.json')));

    const tracker2 = createQuotaTracker(tmp);
    const t2 = reset1 + 60_000;
    const reset2 = reset1 + 7 * 86400_000;
    const mkGroups2 = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: reset2 }] }];
    const r3 = tracker2.observe(mkGroups2(0.996), [mkNeonReq('n1', t2 + 5000, 0.6)], rates, t2 + 10_000, 'me@example.com', { pricingMode: 'standard' });
    const e3 = r3.estimates[0];
    assert.equal(e3.estimateSource, 'previous-cycle');
    assert.equal(e3.estimateUsd, null);
    assert.ok(Math.abs(e3.familyEstimateUsd - 200) < 0.2);
    assert.ok(Math.abs(e3.localUsedFraction - 0.003) < 0.0005);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('family quota: upper-envelope resists billing-lag spikes and concurrent family dilution', () => {
  const tmpLag = mkTempDir('agy-family-lag-');
  const tmpConc = mkTempDir('agy-family-conc-');
  try {
    const rates = createPricingStore(tmpLag).get().rates;
    const trackerLag = createQuotaTracker(tmpLag);
    const t0 = 1_800_000_000_000;
    const reset5h = t0 + 5 * 3600_000;
    const mk5h = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: frac, resetTimeMs: reset5h }] }];
    const lagReqs = [];
    const pushReqs = (atMs, count, usdEach) => {
      for (let i = 0; i < count; i++) lagReqs.push(mkNeonReq(`l-${lagReqs.length}`, atMs + i * 500, usdEach));
    };
    pushReqs(t0 + 60_000, 10, 0.068);
    trackerLag.observe(mk5h(0.996), lagReqs, rates, t0 + 120_000, 'me@example.com', { pricingMode: 'standard' });
    pushReqs(t0 + 180_000, 6, 0.04);
    trackerLag.observe(mk5h(0.991), lagReqs, rates, t0 + 240_000, 'me@example.com', { pricingMode: 'standard' });
    pushReqs(t0 + 300_000, 10, 0.12);
    trackerLag.observe(mk5h(0.989), lagReqs, rates, t0 + 360_000, 'me@example.com', { pricingMode: 'standard' });
    pushReqs(t0 + 420_000, 10, 0.16);
    trackerLag.observe(mk5h(0.985), lagReqs, rates, t0 + 480_000, 'me@example.com', { pricingMode: 'standard' });
    pushReqs(t0 + 600_000, 4, 0.07);
    const rLag = trackerLag.observe(mk5h(0.980), lagReqs, rates, t0 + 720_000, 'me@example.com', { pricingMode: 'standard' });
    assert.ok(rLag.estimates[0].estimateUsd >= 190 && rLag.estimates[0].estimateUsd <= 210);

    const trackerConc = createQuotaTracker(tmpConc);
    const resetWk = t0 + 7 * 86400_000;
    const mkWk = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: resetWk }] }];
    const concReqs = [];
    const addConc = (atMs, count, usdEach) => {
      for (let i = 0; i < count; i++) concReqs.push(mkNeonReq(`c-${concReqs.length}`, atMs + i * 1000, usdEach));
    };
    addConc(t0 + 60_000, 6, 1.0);
    trackerConc.observe(mkWk(0.94), concReqs, rates, t0 + 20 * 60_000, 'me@example.com', { pricingMode: 'standard' });
    addConc(t0 + 25 * 60_000, 6, 1.0);
    trackerConc.observe(mkWk(0.88), concReqs, rates, t0 + 40 * 60_000, 'me@example.com', { pricingMode: 'standard' });
    addConc(t0 + 45 * 60_000, 6, 1.0);
    const rConc = trackerConc.observe(mkWk(0.85), concReqs, rates, t0 + 60 * 60_000, 'me@example.com', { pricingMode: 'standard' });
    assert.equal(rConc.estimates[0].estimateSource, 'envelope');
    assert.ok(rConc.estimates[0].familyEstimateUsd >= 175 && rConc.estimates[0].familyEstimateUsd <= 205);
    assert.ok(rConc.estimates[0].localUsedFraction >= 0.085 && rConc.estimates[0].localUsedFraction <= 0.105);
  } finally {
    rmSync(tmpLag, { recursive: true, force: true });
    rmSync(tmpConc, { recursive: true, force: true });
  }
});

test('family quota: breaks down per-member synced shares and unsynced gap', () => {
  const tmp = mkTempDir('agy-family-members-');
  try {
    const rates = createPricingStore(tmp).get().rates;
    const tracker = createQuotaTracker(tmp);
    const t0 = 1_800_000_000_000;
    const reset1 = t0 + 7 * 86400_000;
    const mkGroups = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: reset1 }] }];
    tracker.observe(mkGroups(0.80), [], rates, t0 + 60_000, 'me@example.com', { pricingMode: 'standard', sharedQuotaPool: true });

    const reqs = [
      mkNeonReq('m1', t0 + 120_000, 5, { deviceId: 'dev-me', deviceName: 'PC-ME', accountEmail: 'me@example.com' }),
      mkNeonReq('m2', t0 + 130_000, 5, { deviceId: 'dev-me', deviceName: 'PC-ME', accountEmail: 'me@example.com' }),
      mkNeonReq('a1', t0 + 140_000, 10, { deviceId: 'dev-a', deviceName: 'Mac-A', accountEmail: 'a@example.com', isRemotePeer: true }),
      mkNeonReq('a2', t0 + 150_000, 10, { deviceId: 'dev-a', deviceName: 'Mac-A', accountEmail: 'a@example.com', isRemotePeer: true }),
      mkNeonReq('b1', t0 + 160_000, 10, { deviceId: 'dev-b', deviceName: 'Win-B', accountEmail: 'b@example.com', isRemotePeer: true })
    ];
    const r = tracker.observe(mkGroups(0.60), reqs, rates, t0 + 200_000, 'me@example.com', { pricingMode: 'standard', sharedQuotaPool: true });
    const e = r.estimates[0];
    assert.equal(e.members.length, 3);
    assert.equal(e.members[0].isLocal, true);
    assert.equal(e.members[1].deviceName, 'Mac-A');
    assert.equal(e.members[2].deviceName, 'Win-B');
    assert.ok(Math.abs(e.localUsedFraction - 0.05) < 0.002);
    assert.ok(Math.abs(e.syncedPeersUsedFraction - 0.15) < 0.003);
    assert.ok(Math.abs(e.untrackedUsedFraction - 0.20) < 0.005);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('family quota: sharedQuotaPool uses P80 upper-envelope to expose unsynced concurrent usage', () => {
  const tmp = mkTempDir('agy-family-shared-env-');
  try {
    const rates = createPricingStore(tmp).get().rates;
    const tracker = createQuotaTracker(tmp);
    const t0 = 1_800_000_000_000;
    const resetWk = t0 + 7 * 86400_000;
    const mkWk = frac => [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: frac, resetTimeMs: resetWk }] }];
    const reqs = [];
    const addPeerAndLocal = (atMs, localUsd, peerUsd) => {
      for (let i = 0; i < 3; i++) {
        reqs.push(mkNeonReq(`l-${reqs.length}`, atMs + i * 1000, localUsd / 3, { deviceId: 'dev-me', deviceName: 'PC-ME', accountEmail: 'me@example.com' }));
        reqs.push(mkNeonReq(`p-${reqs.length}`, atMs + i * 1000 + 200, peerUsd / 3, { deviceId: 'dev-a', deviceName: 'Arch-PC', accountEmail: 'a@example.com', isRemotePeer: true }));
      }
    };
    // Clean window 1: $6 synced spend -> 3% drop ($200/100%)
    addPeerAndLocal(t0 + 60_000, 3, 3);
    tracker.observe(mkWk(0.97), reqs, rates, t0 + 20 * 60_000, 'me@example.com', { pricingMode: 'standard', sharedQuotaPool: true });
    // Diluted window: $6 synced spend + $24 unsynced spend -> 15% drop ($40/100% raw step)
    addPeerAndLocal(t0 + 25 * 60_000, 3, 3);
    tracker.observe(mkWk(0.82), reqs, rates, t0 + 45 * 60_000, 'me@example.com', { pricingMode: 'standard', sharedQuotaPool: true });
    // Clean window 2: $6 synced spend -> 3% drop ($200/100%)
    addPeerAndLocal(t0 + 50 * 60_000, 3, 3);
    const res = tracker.observe(mkWk(0.79), reqs, rates, t0 + 70 * 60_000, 'me@example.com', { pricingMode: 'standard', sharedQuotaPool: true });
    const e = res.estimates[0];
    assert.equal(e.estimateSource, 'envelope');
    assert.ok(e.familyEstimateUsd >= 180 && e.familyEstimateUsd <= 210, `expected envelope ~$200, got ${e.familyEstimateUsd}`);
    assert.ok(e.localUsedFraction >= 0.04 && e.localUsedFraction <= 0.055, `expected local ~4.5%, got ${e.localUsedFraction}`);
    assert.ok(e.syncedPeersUsedFraction >= 0.04 && e.syncedPeersUsedFraction <= 0.055, `expected peer ~4.5%, got ${e.syncedPeersUsedFraction}`);
    assert.ok(e.untrackedUsedFraction >= 0.10 && e.untrackedUsedFraction <= 0.135, `expected untracked ~12%, got ${e.untrackedUsedFraction}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('usage-sync: overwriting existing peer snapshot succeeds cleanly', async () => {
  const tmp = mkTempDir('agy-family-overwrite-');
  try {
    const now = Date.now();
    const s1 = buildPeerSnapshot({
      deviceId: 'dev-test-1',
      deviceName: 'PC-TEST',
      privacyMode: true,
      requests: [{ id: 'r1', timestampMs: now - 1000, model: 'Gemini 4 Neon', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, status: 'success', error: '', retries: 0, retryErrors: [] }],
      now
    });
    const res1 = await writePeerSnapshotAsync(tmp, 'device-dev-test-1.json', s1);
    assert.equal(res1.written, true);
    const s2 = buildPeerSnapshot({
      deviceId: 'dev-test-1',
      deviceName: 'PC-TEST',
      privacyMode: true,
      requests: [
        { id: 'r1', timestampMs: now - 2000, model: 'Gemini 4 Neon', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100, status: 'success', error: '', retries: 0, retryErrors: [] },
        { id: 'r2', timestampMs: now - 1000, model: 'Gemini 4 Neon', inputTokens: 2000, cacheReadTokens: 0, outputTokens: 200, status: 'success', error: '', retries: 0, retryErrors: [] }
      ],
      now: now + 1000
    });
    const res2 = await writePeerSnapshotAsync(tmp, 'device-dev-test-1.json', s2);
    assert.equal(res2.written, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
