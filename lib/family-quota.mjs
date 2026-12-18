import { readFileSync } from 'node:fs';
import { atomicWriteJson } from './atomic-fs.mjs';

export const ENVELOPE_MIN_DELTA = 0.02;
export const ENVELOPE_MIN_REQUESTS = 5;
export const ENVELOPE_MIN_DURATION_MS = 10 * 60_000;
export const ENVELOPE_FAST_DELTA = 0.05;
export const ENVELOPE_QUANTILE = 0.8;
export const ENVELOPE_MAX_WEIGHT = 0.05;
export const ENVELOPE_OVERRIDE_RATIO = 1.05;
export const MAX_ENVELOPE_SAMPLES = 24;
export const MAX_ENVELOPE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function sanitizeEnvelopeSamples(samples, now = Date.now()) {
  if (!Array.isArray(samples)) return [];
  const cutoff = now - MAX_ENVELOPE_AGE_MS;
  const clean = [];
  for (const s of samples) {
    if (!s || typeof s !== 'object') continue;
    const startAtMs = Number(s.startAtMs);
    const endAtMs = Number(s.endAtMs);
    const delta = Number(s.delta);
    const reqs = Number(s.reqs);
    const tokensPerFull = Number.isFinite(s.tokensPerFull) && s.tokensPerFull > 0 ? s.tokensPerFull : null;
    const usdPerFull = Number.isFinite(s.usdPerFull) && s.usdPerFull > 0 ? s.usdPerFull : null;
    if (!Number.isFinite(endAtMs) || endAtMs <= cutoff || !Number.isFinite(delta) || delta < ENVELOPE_MIN_DELTA) continue;
    if (!Number.isFinite(reqs) || reqs < ENVELOPE_MIN_REQUESTS || (tokensPerFull == null && usdPerFull == null)) continue;
    clean.push({
      startAtMs: Number.isFinite(startAtMs) && startAtMs > 0 ? Math.floor(startAtMs) : Math.floor(endAtMs),
      endAtMs: Math.floor(endAtMs),
      resetTimeMs: Number.isFinite(s.resetTimeMs) ? Math.floor(s.resetTimeMs) : null,
      delta: Number(delta.toFixed(5)),
      reqs: Math.floor(reqs),
      tokensPerFull,
      usdPerFull
    });
  }
  clean.sort((a, b) => a.endAtMs - b.endAtMs);
  return clean.slice(-MAX_ENVELOPE_SAMPLES);
}

export function loadQuotaBaselines(baselinesPath) {
  try {
    const parsed = JSON.parse(readFileSync(baselinesPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (!key || !entry || typeof entry !== 'object') continue;
      const estTokens = Number.isFinite(entry.estimateTokens) && entry.estimateTokens > 0 ? entry.estimateTokens : null;
      const estUsd = Number.isFinite(entry.estimateUsd) && entry.estimateUsd > 0 ? entry.estimateUsd : null;
      const samples = sanitizeEnvelopeSamples(entry.samples);
      if (estTokens == null && estUsd == null && !samples.length) continue;
      clean[key] = {
        estimateTokens: estTokens,
        estimateUsd: estUsd,
        resetTimeMs: Number.isFinite(entry.resetTimeMs) ? entry.resetTimeMs : null,
        observedDelta: Number.isFinite(entry.observedDelta) && entry.observedDelta > 0 ? entry.observedDelta : 0,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        samples
      };
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveQuotaBaselines(baselinesPath, baselines) {
  atomicWriteJson(baselinesPath, baselines);
}

export function mergeEnvelopeSamples(existing, incoming, now = Date.now()) {
  const merged = sanitizeEnvelopeSamples(existing, now);
  for (const cand of sanitizeEnvelopeSamples(incoming, now)) {
    const overlapIdx = merged.findIndex(s =>
      s.resetTimeMs === cand.resetTimeMs &&
      s.startAtMs < cand.endAtMs && cand.startAtMs < s.endAtMs
    );
    if (overlapIdx >= 0) {
      if (cand.delta > merged[overlapIdx].delta + 1e-5 || cand.endAtMs > merged[overlapIdx].endAtMs) {
        merged[overlapIdx] = cand;
      }
    } else {
      merged.push(cand);
    }
  }
  merged.sort((a, b) => a.endAtMs - b.endAtMs);
  return merged.slice(-MAX_ENVELOPE_SAMPLES);
}

export function weightedUpperQuantile(samples, field, quantile = ENVELOPE_QUANTILE) {
  const items = [];
  for (const s of samples) {
    const value = s?.[field];
    const weight = Math.min(ENVELOPE_MAX_WEIGHT, Number(s?.delta) || 0);
    if (Number.isFinite(value) && value > 0 && weight > 0) items.push({ value, weight });
  }
  if (!items.length) return null;
  if (items.length === 1) return items[0].value;
  items.sort((a, b) => a.value - b.value);
  const totalWeight = items.reduce((sum, it) => sum + it.weight, 0);
  if (!(totalWeight > 0)) return null;
  let cum = 0;
  const pts = items.map(it => {
    const mid = (cum + it.weight * 0.5) / totalWeight;
    cum += it.weight;
    return { p: mid, value: it.value };
  });
  if (quantile <= pts[0].p) return pts[0].value;
  if (quantile >= pts[pts.length - 1].p) return pts[pts.length - 1].value;
  for (let i = 1; i < pts.length; i++) {
    if (quantile <= pts[i].p) {
      const span = pts[i].p - pts[i - 1].p;
      if (!(span > 0)) return pts[i].value;
      const ratio = (quantile - pts[i - 1].p) / span;
      return pts[i - 1].value + ratio * (pts[i].value - pts[i - 1].value);
    }
  }
  return pts[pts.length - 1].value;
}

export function extractSustainedWindows(runPoints, resetTimeMs) {
  const out = [];
  if (!Array.isArray(runPoints) || runPoints.length < 2) return out;
  let wStart = runPoints[0];
  for (let i = 1; i < runPoints.length; i++) {
    const cur = runPoints[i];
    const dFrac = wStart.fraction - cur.fraction;
    const dCost = cur.observedCost - wStart.observedCost;
    const dTok = cur.observedTokens - wStart.observedTokens;
    const dReqs = cur.observedRequests - wStart.observedRequests;
    const dUnpriced = (cur.unpricedRequests ?? 0) - (wStart.unpricedRequests ?? 0);
    const dTime = cur.atMs - wStart.atMs;
    if (
      dFrac >= ENVELOPE_MIN_DELTA &&
      dReqs >= ENVELOPE_MIN_REQUESTS &&
      dTok > 0 &&
      (dTime >= ENVELOPE_MIN_DURATION_MS || dFrac >= ENVELOPE_FAST_DELTA)
    ) {
      out.push({
        startAtMs: wStart.atMs,
        endAtMs: cur.atMs,
        resetTimeMs: Number.isFinite(resetTimeMs) ? resetTimeMs : null,
        delta: dFrac,
        reqs: dReqs,
        tokensPerFull: dTok / dFrac,
        usdPerFull: (dUnpriced === 0 && dCost > 0) ? dCost / dFrac : null
      });
      wStart = cur;
    }
  }
  return out;
}

export function collectRunSustainedWindows({ points, runStartIdx, runEndIdxExclusive, runStart, hasRemoteGap, minRequests, resetTimeMs }) {
  const runSlice = points.slice(runStartIdx, runEndIdxExclusive);
  if (runStartIdx === 0 && !hasRemoteGap && runStart.fraction >= 0.98 && runStart.observedRequests >= minRequests) {
    runSlice.unshift({
      atMs: runStart.atMs,
      fraction: 1,
      observedCost: 0,
      observedTokens: 0,
      observedRequests: 0,
      unpricedRequests: 0
    });
  }
  return extractSustainedWindows(runSlice, resetTimeMs);
}

export function accumulateMemberRequest(memberMap, request, { isLocal, reqEmail, tokens, cost }) {
  const rawDevId = typeof request.deviceId === 'string' ? request.deviceId.trim() : '';
  const rawDevName = typeof request.deviceName === 'string' ? request.deviceName.trim() : '';
  const memberKey = isLocal
    ? '__local__'
    : (rawDevId ? `peer:${rawDevId}` : `peer:${rawDevName || reqEmail || 'remote'}`);
  let entry = memberMap.get(memberKey);
  if (!entry) {
    entry = {
      deviceId: rawDevId,
      deviceName: rawDevName || rawDevId || reqEmail || '',
      isLocal,
      tokens: 0,
      costUsd: 0,
      requests: 0,
      unpricedRequests: 0
    };
    memberMap.set(memberKey, entry);
  } else {
    if (!entry.deviceId && rawDevId) entry.deviceId = rawDevId;
    if (!entry.deviceName && rawDevName) entry.deviceName = rawDevName;
  }
  entry.tokens += tokens;
  entry.costUsd += cost ?? 0;
  entry.requests++;
  if (cost == null) entry.unpricedRequests++;
}

export function resolveFamilyQuotaMetrics({
  baselines,
  baselineKey,
  sharedQuotaPool,
  sustainedWindows,
  rawEstimateUsd,
  rawEstimateTokens,
  delta,
  effectiveDelta,
  resetTimeMs,
  now,
  hasRemoteGap,
  observedCost,
  observedTokens,
  unpricedRequests,
  localCost,
  localTokens,
  localRequests,
  localUnpricedRequests,
  memberMap
}) {
  const prevBase = baselines[baselineKey];
  const nextSamples = !sharedQuotaPool
    ? mergeEnvelopeSamples(prevBase?.samples || [], sustainedWindows, now)
    : sanitizeEnvelopeSamples(prevBase?.samples || [], now);
  const envUsd = !sharedQuotaPool ? weightedUpperQuantile(nextSamples, 'usdPerFull', ENVELOPE_QUANTILE) : null;
  const envTokens = !sharedQuotaPool ? weightedUpperQuantile(nextSamples, 'tokensPerFull', ENVELOPE_QUANTILE) : null;
  const samplesChanged = JSON.stringify(prevBase?.samples || []) !== JSON.stringify(nextSamples);

  let estimateUsd = rawEstimateUsd;
  let estimateTokens = rawEstimateTokens;
  let estimateSource = 'none';

  if (rawEstimateUsd != null || rawEstimateTokens != null) {
    estimateSource = 'current';
    const useEnvUsd = envUsd != null && (rawEstimateUsd == null || envUsd > rawEstimateUsd * ENVELOPE_OVERRIDE_RATIO);
    const useEnvTokens = envTokens != null && (rawEstimateTokens == null || envTokens > rawEstimateTokens * ENVELOPE_OVERRIDE_RATIO);
    if (useEnvUsd) {
      estimateUsd = envUsd;
      estimateSource = 'envelope';
    }
    if (useEnvTokens && (useEnvUsd || rawEstimateUsd == null)) {
      estimateTokens = envTokens;
      estimateSource = 'envelope';
    }
  } else {
    const isPriorCycle = Boolean(prevBase && (
      !Number.isFinite(resetTimeMs) ||
      !Number.isFinite(prevBase.resetTimeMs) ||
      prevBase.resetTimeMs !== resetTimeMs
    ));
    const priorSamples = isPriorCycle
      ? nextSamples.filter(s => !Number.isFinite(resetTimeMs) || s.resetTimeMs !== resetTimeMs)
      : [];
    const priorEnvUsd = !sharedQuotaPool ? weightedUpperQuantile(priorSamples, 'usdPerFull', ENVELOPE_QUANTILE) : null;
    const priorEnvTokens = !sharedQuotaPool ? weightedUpperQuantile(priorSamples, 'tokensPerFull', ENVELOPE_QUANTILE) : null;
    const fallbackUsd = isPriorCycle ? (priorEnvUsd ?? prevBase?.estimateUsd ?? null) : null;
    const fallbackTokens = isPriorCycle ? (priorEnvTokens ?? prevBase?.estimateTokens ?? null) : null;
    if (fallbackUsd != null || fallbackTokens != null) {
      estimateUsd = fallbackUsd;
      estimateTokens = fallbackTokens;
      estimateSource = 'previous-cycle';
    }
  }

  let baselineChanged = false;
  if (rawEstimateUsd != null || rawEstimateTokens != null || samplesChanged) {
    const nextBase = {
      estimateTokens: estimateTokens ?? prevBase?.estimateTokens ?? null,
      estimateUsd: estimateUsd ?? prevBase?.estimateUsd ?? null,
      resetTimeMs: Number.isFinite(resetTimeMs) ? resetTimeMs : (prevBase?.resetTimeMs ?? null),
      observedDelta: rawEstimateUsd != null || rawEstimateTokens != null ? effectiveDelta : (prevBase?.observedDelta ?? 0),
      updatedAt: now,
      samples: nextSamples
    };
    const relDiff = (a, b) => (a == null && b == null) ? 0 : (a == null || b == null ? 1 : Math.abs(a - b) / Math.max(1e-9, Math.abs(b)));
    baselineChanged = !prevBase
      || samplesChanged
      || prevBase.resetTimeMs !== nextBase.resetTimeMs
      || relDiff(nextBase.estimateTokens, prevBase.estimateTokens) >= 0.01
      || relDiff(nextBase.estimateUsd, prevBase.estimateUsd) >= 0.01;
    baselines[baselineKey] = nextBase;
  }

  let localUsedFraction = null;
  let localUsedBasis = 'none';
  if (delta === 0 || localRequests === 0) {
    localUsedFraction = 0;
    localUsedBasis = 'zero';
  } else if (estimateUsd != null && estimateUsd > 0 && localUnpricedRequests === 0 && localCost > 0) {
    localUsedFraction = Math.min(delta, Math.max(0, localCost / estimateUsd));
    localUsedBasis = 'cost';
  } else if (estimateTokens != null && estimateTokens > 0 && localTokens > 0) {
    localUsedFraction = Math.min(delta, Math.max(0, localTokens / estimateTokens));
    localUsedBasis = 'tokens';
  } else if (!hasRemoteGap && delta > 0 && observedCost > 0 && unpricedRequests === 0 && localUnpricedRequests === 0 && localCost > 0) {
    localUsedFraction = Math.min(delta, Math.max(0, delta * (localCost / observedCost)));
    localUsedBasis = 'observed-delta';
  } else if (!hasRemoteGap && delta > 0 && observedTokens > 0 && localTokens > 0) {
    localUsedFraction = Math.min(delta, Math.max(0, delta * (localTokens / observedTokens)));
    localUsedBasis = 'observed-delta';
  }

  const members = [...memberMap.values()].map(m => {
    let usedFrac = null;
    if (delta === 0 || m.requests === 0) {
      usedFrac = 0;
    } else if (estimateUsd != null && estimateUsd > 0 && m.unpricedRequests === 0 && m.costUsd > 0) {
      usedFrac = Math.max(0, m.costUsd / estimateUsd);
    } else if (estimateTokens != null && estimateTokens > 0 && m.tokens > 0) {
      usedFrac = Math.max(0, m.tokens / estimateTokens);
    } else if (!hasRemoteGap && delta > 0 && observedCost > 0 && unpricedRequests === 0 && m.unpricedRequests === 0 && m.costUsd > 0) {
      usedFrac = Math.max(0, delta * (m.costUsd / observedCost));
    } else if (!hasRemoteGap && delta > 0 && observedTokens > 0 && m.tokens > 0) {
      usedFrac = Math.max(0, delta * (m.tokens / observedTokens));
    }
    return {
      deviceId: m.deviceId,
      deviceName: m.deviceName,
      isLocal: m.isLocal,
      tokens: m.tokens,
      costUsd: m.costUsd,
      requests: m.requests,
      usedFraction: usedFrac
    };
  });

  const finiteMemberSum = members.reduce((sum, m) => sum + (Number.isFinite(m.usedFraction) ? m.usedFraction : 0), 0);
  if (finiteMemberSum > delta && delta > 0) {
    const scale = delta / finiteMemberSum;
    for (const m of members) {
      if (Number.isFinite(m.usedFraction)) m.usedFraction *= scale;
    }
  }
  const localMember = members.find(m => m.isLocal);
  if (localMember && Number.isFinite(localMember.usedFraction)) {
    localUsedFraction = localMember.usedFraction;
  }
  members.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
    return b.tokens - a.tokens;
  });

  const peerMembers = members.filter(m => !m.isLocal);
  const allMembersEstimated = members.every(m => Number.isFinite(m.usedFraction));
  const syncedPeersUsedFraction = peerMembers.reduce((sum, m) => sum + (Number.isFinite(m.usedFraction) ? m.usedFraction : 0), 0);
  const untrackedUsedFraction = (allMembersEstimated && Number.isFinite(localUsedFraction))
    ? Math.max(0, delta - localUsedFraction - syncedPeersUsedFraction)
    : null;

  const globalUsedTokens = estimateTokens == null ? null : Math.max(observedTokens, localTokens, estimateTokens * delta);
  const globalUsedUsd = estimateUsd == null ? null : Math.max(observedCost, localCost, estimateUsd * delta);

  return {
    estimateUsd,
    estimateTokens,
    estimateSource,
    envelopeSampleCount: nextSamples.length,
    baselineChanged,
    localUsedFraction,
    localUsedBasis,
    members,
    syncedPeersUsedFraction,
    untrackedUsedFraction,
    globalUsedTokens,
    globalUsedUsd
  };
}
