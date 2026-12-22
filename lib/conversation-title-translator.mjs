import { existsSync, readFileSync, statSync, watch as fsWatch } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { resolveTranslateTargetLang } from './settings.mjs';
import { mapTargetLang, shouldSkipTranslation } from './translator.mjs';

const PLACEHOLDER_TITLE_RE = /^(?:New Conversation|New chat|Untitled(?: Conversation)?|Loading|Thinking|Generating|新建会话|新建聊天|新对话|未命名(?:会话)?|新建會話|新對話|未命名(?:會話)?)\.{0,3}$/i;
const PATH_OR_URL_RE = /^(?:https?:\/\/\S+|(?:[.~/\\]|[A-Za-z]:[\\/])?[\w./\\-]+\.[A-Za-z0-9]{1,10}|[A-Za-z]:\\[^\r\n:*?"<>|]+|\/[^\s]+)$/i;
const DURATION_RE = /^(?:\d+\s*[dhms]\s*)+$/i;
const SHORT_ACRONYM_RE = /^[A-Z0-9_-]{2,8}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const STRICT_LOOPBACK_AUTHORITY_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/i;
const SERVICE_METHOD_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const CONTROL_CHARS_RE = /[\r\n\x00-\x1f\x7f]/;
const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ['\u201c', '\u201d'],
  ['\u300c', '\u300d'],
  ['\u300e', '\u300f']
];
const MAX_TITLE_SOURCE_CHARS = 300;
const MAX_TITLE_OUTPUT_CHARS = 200;
const MAX_PROCESSED = 2000;
const MAX_RENAMES_PER_POLL = 4;
const MAX_PENDING_RETRIES = 6;
const RETRY_DELAY_MULTIPLIERS = [1, 1.5, 2.5, 4, 5, 7.5];
const STATE_FILENAME = 'title-translate-state.json';
const CONVERSATION_FILE_EXT_RE = /\.(?:pb|db(?:-wal|-shm)?|json)$/i;

function toPositiveTimestamp(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

export function isConversationTitlePlaceholder(text) {
  const value = String(text ?? '').trim();
  return !value || PLACEHOLDER_TITLE_RE.test(value);
}

function isAutoCommitConversation(entry) {
  return [entry, entry?.conversation].some(conversation =>
    conversation?.trajectoryType === 23 || conversation?.metadata?.trajectoryType === 23 || conversation?.trajectoryMetadata?.trajectoryType === 23
  );
}

function firstNonEmptyTitle(...values) {
  return values.map(value => String(value ?? '').trim()).find(Boolean) || '';
}

function extractExplicitConversationTitle(conversation) {
  if (!conversation || typeof conversation !== 'object' || isAutoCommitConversation(conversation)) return '';
  return firstNonEmptyTitle(conversation.annotations?.title, conversation.conversation?.annotations?.title);
}

export function extractConversationTitle(conversation, { preferSummary = false } = {}) {
  if (!conversation || typeof conversation !== 'object' || isAutoCommitConversation(conversation)) return '';
  const explicit = extractExplicitConversationTitle(conversation);
  const summary = firstNonEmptyTitle(conversation.state?.summary, conversation.conversation?.state?.summary);
  if (preferSummary && summary && !isConversationTitlePlaceholder(summary)) return summary;
  return explicit || summary;
}

function isPinned(conversation) {
  return conversation?.annotations?.pinned === true || conversation?.conversation?.annotations?.pinned === true;
}

export function shouldSkipConversationTitle(text, targetLang = 'zh-CN', { allowTargetLangRewrite = false } = {}) {
  if (typeof text !== 'string') return true;
  const value = text.trim();
  if (!value || value.length < 2 || value.length > MAX_TITLE_SOURCE_CHARS) return true;
  if (isConversationTitlePlaceholder(value) || PATH_OR_URL_RE.test(value) || DURATION_RE.test(value) || SHORT_ACRONYM_RE.test(value)) return true;
  if (allowTargetLangRewrite) {
    const relativePathOrUrl = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value) || /^(?:[\w.-]+[\\/])+[\w.-]+[\\/]?$/.test(value);
    return relativePathOrUrl || (value.match(/\p{L}/gu) || []).length < 2;
  }

  const han = (value.match(/\p{Script=Han}/gu) || []).length;
  const kana = (value.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
  const hangul = (value.match(/\p{Script=Hangul}/gu) || []).length;
  const cyrillic = (value.match(/\p{Script=Cyrillic}/gu) || []).length;
  const letters = (value.match(/\p{L}/gu) || []).length;
  if (letters < 2) return true;

  const target = mapTargetLang(targetLang).lang;
  if (target === 'zh-CN' || target === 'zh-TW') {
    if (kana > 0 && kana / (han + kana) >= 0.1) return false;
    if (hangul > 0 && hangul / (han + hangul) >= 0.1) return false;
    if (han >= 2) return true;
  } else if (target === 'ja' && kana >= 2) {
    return true;
  } else if (target === 'ko' && hangul >= 2) {
    return true;
  } else if (target === 'ru' && cyrillic >= 3 && cyrillic / letters >= 0.4) {
    return true;
  }

  return shouldSkipTranslation(value, target);
}

export function sanitizeTranslatedTitle(translated, original = '') {
  const source = String(original ?? '').trim();
  let value = String(translated ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!value) return '';

  for (const [open, close] of QUOTE_PAIRS) {
    if (!(source.startsWith(open) && source.endsWith(close)) && value.length > open.length + close.length && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(open.length, value.length - close.length).trim();
      break;
    }
  }

  if (value.length > MAX_TITLE_OUTPUT_CHARS) {
    value = value.slice(0, MAX_TITLE_OUTPUT_CHARS).trim();
  }
  return value && value !== source ? value : '';
}

export function resolveConversationServiceConfig(env = process.env) {
  const rawAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddress || !csrfToken) return null;
  if (/[\s\x00-\x1f\x7f\\]/.test(rawAddress) || CONTROL_CHARS_RE.test(csrfToken)) return null;

  let authority = rawAddress;
  if (/^http:\/\//i.test(rawAddress)) {
    authority = rawAddress.slice('http://'.length);
    if (authority.endsWith('/')) authority = authority.slice(0, -1);
  } else if (rawAddress.includes('://')) {
    return null;
  }

  const authorityMatch = STRICT_LOOPBACK_AUTHORITY_RE.exec(authority);
  if (!authorityMatch) return null;
  const port = Number(authorityMatch[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let parsed;
  try {
    parsed = new URL(`http://${authority}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;

  return { baseUrl: `http://${parsed.hostname.toLowerCase()}:${port}`, csrfToken };
}

function timedSignal(parent, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const abort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
      return { signal: controller.signal, cleanup() {} };
    }
    parent.addEventListener('abort', abort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(new Error('ConversationService request timed out')), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      parent?.removeEventListener('abort', abort);
    }
  };
}

export async function callConversationService({
  baseUrl,
  csrfToken,
  method,
  body = {},
  fetcher = globalThis.fetch,
  signal,
  timeoutMs = 8000
} = {}) {
  if (typeof fetcher !== 'function') throw new Error('fetch is unavailable');
  const validated = resolveConversationServiceConfig({
    ANTIGRAVITY_LS_ADDRESS: baseUrl,
    ANTIGRAVITY_CSRF_TOKEN: csrfToken
  });
  if (!validated) throw new Error('Invalid ConversationService loopback endpoint or CSRF token');
  const safeMethod = typeof method === 'string' ? method.trim() : '';
  if (!SERVICE_METHOD_RE.test(safeMethod)) throw new Error('Invalid ConversationService method');

  const scoped = timedSignal(signal, timeoutMs);
  try {
    const response = await fetcher(`${validated.baseUrl}/product.v1.ConversationService/${safeMethod}`, {
      method: 'POST',
      redirect: 'error',
      signal: scoped.signal,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': validated.csrfToken
      },
      body: JSON.stringify(body)
    });
    const status = Number(response?.status) || 0;
    if (response?.redirected || (status >= 300 && status < 400)) {
      throw new Error(`ConversationService.${safeMethod} rejected redirect response`);
    }
    if (!response?.ok) {
      throw new Error(`ConversationService.${safeMethod} failed with HTTP ${status}`);
    }
    return await response.json();
  } finally {
    scoped.cleanup();
  }
}

function readState(statePath, maxProcessed) {
  const processed = new Map();
  if (!statePath || !existsSync(statePath)) {
    return { enabledSince: 0, processed };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    const version = Number(parsed?.version) || 1;
    const enabledSince = toPositiveTimestamp(parsed?.enabledSince);
    const items = Array.isArray(parsed?.processed) ? parsed.processed : [];
    for (const item of items) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id) continue;
      const title = typeof item.title === 'string' ? item.title : '';
      const translatedTitle = typeof item.translatedTitle === 'string' ? item.translatedTitle : '';
      // Legacy v1 state files may have prematurely recorded provisional state.summary skips as processed
      const provisional = typeof item.provisional === 'boolean'
        ? item.provisional
        : (version < 2 && Boolean(title && translatedTitle === title));
      processed.delete(id);
      processed.set(id, {
        id,
        title,
        translatedTitle,
        ...(provisional ? { provisional: true } : {}),
        processedAt: toPositiveTimestamp(item.processedAt)
      });
    }
    while (processed.size > maxProcessed) {
      const oldest = processed.keys().next().value;
      if (oldest === undefined) break;
      processed.delete(oldest);
    }
    return { enabledSince, processed };
  } catch {
    return { enabledSince: 0, processed };
  }
}

export function createConversationTitleAutoRenamer({
  getSettings,
  translator,
  resolveModelConfig,
  env = process.env,
  fetcher = globalThis.fetch,
  dataDir,
  conversationsDir = '',
  watchDir = fsWatch,
  pollIntervalMs = 4000,
  maxRetries = 2,
  maxProcessed = MAX_PROCESSED,
  now = () => Date.now()
} = {}) {
  const effectiveMaxProcessed = Number.isInteger(maxProcessed) && maxProcessed > 0 ? Math.min(maxProcessed, MAX_PROCESSED) : MAX_PROCESSED;
  const effectiveMaxRetries = Number.isInteger(maxRetries) && maxRetries > 0 ? maxRetries : 2;
  const statePath = dataDir ? join(dataDir, STATE_FILENAME) : '';
  let state = null;
  const inFlight = new Set();
  const failures = new Map();
  const provisionalAttempts = new Map();
  const ignoredIds = new Map();
  let running = false;
  let retryTimer = null;
  let watcher = null;
  let active = null;
  let stopped = false;
  let wasEverEnabled = false;
  let disabledSinceEnabled = false;
  let lastConfigKey = '';
  let retryAttempt = 0;
  let lastPollAt = 0;
  let lastAnonWatchAt = 0;
  let listStartedAt = 0;
  let listWatchCooldownUntil = 0;
  let pendingWatchScan = false;

  const isEnabled = settings => Boolean(settings && settings.enabled !== false && settings.betaSidebarTitleTranslate === true);

  const customPromptOf = settings => settings?.betaThinkingEngine === 'ai' ? String(settings.betaSidebarTitlePrompt || '').trim() : '';
  const configKeyOf = settings => JSON.stringify([
    resolveTranslateTargetLang(settings),
    settings?.betaThinkingEngine === 'ai' ? 'ai' : 'free',
    settings?.betaAiTranslateModel || settings?.betaAiModel || '',
    settings?.betaAiTranslateEffort || '',
    customPromptOf(settings)
  ]);

  const persistState = () => {
    if (!statePath || !state) return;
    try {
      atomicWriteJson(
        statePath,
        {
          version: 2,
          enabledSince: state.enabledSince,
          processed: [...state.processed.values()]
        },
        { mode: 0o600 }
      );
    } catch {}
  };

  const ensureState = (settings, { forceAdvanceWatermark = false } = {}) => {
    if (!state) state = readState(statePath, effectiveMaxProcessed);
    let dirty = false;
    const settingsSince = toPositiveTimestamp(settings?.betaSidebarTitleTranslateSince);
    if (!state.enabledSince) {
      state.enabledSince = settingsSince || toPositiveTimestamp(now()) || Date.now();
      dirty = true;
    } else if (settingsSince > state.enabledSince) {
      state.enabledSince = settingsSince;
      dirty = true;
    } else if (forceAdvanceWatermark) {
      const nextWatermark = Math.max(state.enabledSince, toPositiveTimestamp(now()));
      if (nextWatermark > state.enabledSince) {
        state.enabledSince = nextWatermark;
        dirty = true;
      }
    }
    if (dirty) persistState();
    return state;
  };

  const markProcessed = (id, title, translatedTitle = '', { persist = true, provisional = false } = {}) => {
    if (!id || !state) return;
    if (!provisional) provisionalAttempts.delete(id);
    state.processed.delete(id);
    state.processed.set(id, {
      id,
      title: String(title ?? ''),
      translatedTitle: String(translatedTitle ?? ''),
      ...(provisional ? { provisional: true } : {}),
      processedAt: toPositiveTimestamp(now())
    });
    while (state.processed.size > effectiveMaxProcessed) {
      const oldest = state.processed.keys().next().value;
      if (oldest === undefined) break;
      state.processed.delete(oldest);
    }
    if (persist) persistState();
  };

  const recordFailure = (id, title) => {
    const count = (failures.get(id) || 0) + 1;
    if (count >= effectiveMaxRetries) {
      failures.delete(id);
      markProcessed(id, title, '');
    } else {
      failures.set(id, count);
    }
  };

  const statConversationFile = filename => {
    if (!conversationsDir || /[\\/]/.test(filename)) return null;
    try {
      const stat = statSync(join(conversationsDir, filename));
      return stat.isFile() ? stat : null;
    } catch {
      return null;
    }
  };

  const rememberIgnored = id => {
    if (!id) return;
    ignoredIds.delete(id);
    const mtimes = new Map();
    for (const extension of ['.pb', '.db', '.db-wal', '.json']) {
      const filename = `${id}${extension}`;
      mtimes.set(filename, statConversationFile(filename)?.mtimeMs ?? -Infinity);
    }
    ignoredIds.set(id, mtimes);
    while (ignoredIds.size > effectiveMaxProcessed) {
      const oldest = ignoredIds.keys().next().value;
      if (oldest === undefined) break;
      ignoredIds.delete(oldest);
    }
  };

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const closeWatcher = () => {
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
  };

  const scheduleFollowUp = delayMs => {
    if (stopped || !running || !(pollIntervalMs > 0)) return;
    clearRetryTimer();
    const ms = Math.max(10, Math.round(delayMs));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped && running) void pollOnce();
    }, ms);
    retryTimer.unref?.();
  };

  const scheduleWatchScan = () => {
    scheduleFollowUp(Math.max(Math.min(pollIntervalMs, 1500), listWatchCooldownUntil - now()));
  };

  const stopTimer = () => {
    running = false;
    retryAttempt = 0;
    pendingWatchScan = false;
    listWatchCooldownUntil = 0;
    clearRetryTimer();
    closeWatcher();
    if (active) {
      try { active.abort(); } catch {}
      active = null;
    }
  };

  const normalizeActivityId = raw => {
    const cleaned = String(raw ?? '').trim().replace(CONVERSATION_FILE_EXT_RE, '').trim();
    return cleaned && !cleaned.startsWith('.') ? cleaned : '';
  };

  function notifyActivity(conversationId = '') {
    if (stopped || !running || !(pollIntervalMs > 0)) return false;
    const id = normalizeActivityId(conversationId);
    const existing = id ? state?.processed?.get(id) : null;
    if (id && ((existing && !existing.provisional) || ignoredIds.has(id) || inFlight.has(id))) {
      return false;
    }
    if (!id) {
      const elapsedAnon = now() - lastAnonWatchAt;
      const anonCooldown = Math.max(15000, pollIntervalMs * 3);
      if (lastAnonWatchAt > 0 && elapsedAnon >= 0 && elapsedAnon < anonCooldown) return false;
      lastAnonWatchAt = now();
    }
    retryAttempt = 0;
    const elapsed = lastPollAt > 0 ? Math.max(0, now() - lastPollAt) : pollIntervalMs;
    const minDebounce = Math.min(pollIntervalMs, 1500);
    const delayMs = elapsed < pollIntervalMs
      ? Math.max(minDebounce, pollIntervalMs - elapsed)
      : minDebounce;
    if (retryTimer === null && !active) {
      scheduleFollowUp(delayMs);
    }
    return true;
  }

  const ensureWatcher = () => {
    if (watcher || !conversationsDir || typeof watchDir !== 'function') return;
    try {
      if (!existsSync(conversationsDir)) return;
      const handle = watchDir(conversationsDir, { persistent: false }, (_eventType, filename) => {
        if (stopped || !running) return;
        const rawName = typeof filename === 'string' ? filename.trim() : '';
        // Issue #491: SQLite read-only opens during ListConversations create/delete .db-shm
        // and 0-byte .db-wal files for every historical/subagent DB, causing a self-feeding scan loop.
        if (/\.db-shm$/i.test(rawName)) return;
        const defer = active || now() < listWatchCooldownUntil;
        const stem = rawName ? normalizeActivityId(rawName) : '';
        const fileStat = rawName ? statConversationFile(rawName) : null;
        if (/\.db-wal$/i.test(rawName) && !fileStat?.size) return;
        // Defer real writes while filtering the anonymous and SQLite open/close events from the list RPC.
        if (defer && (!stem || (/\.db(?:-wal)?$/i.test(rawName) && !(fileStat?.mtimeMs > listStartedAt)))) return;
        if (rawName && stem) {
          if (inFlight.has(stem)) return;
          const existing = state?.processed?.get(stem);
          if (existing && !existing.provisional) return;
          const ignored = ignoredIds.get(stem);
          if (ignored && (!fileStat || fileStat.mtimeMs <= (ignored.get(rawName) ?? -Infinity))) return;
          if (ignored) ignoredIds.delete(stem);
          if (/\.db(?:-wal)?$/i.test(rawName) && state?.enabledSince > 0 && fileStat?.mtimeMs < state.enabledSince - 60_000) {
            rememberIgnored(stem);
            return;
          }
        }
        if (defer) {
          if (pendingWatchScan) return;
          pendingWatchScan = true;
          retryAttempt = 0;
          if (!active) scheduleWatchScan();
          return;
        }
        notifyActivity(stem);
      });
      handle?.unref?.();
      handle?.on?.('error', () => {
        if (watcher === handle) closeWatcher();
      });
      watcher = handle;
    } catch {}
  };

  function modelConfig(settings) {
    const modelRef = String(settings.betaAiTranslateModel || settings.betaAiModel || '').trim();
    const resolved = resolveModelConfig?.(modelRef);
    if (!resolved?.ok) return null;
    return { provider: resolved.protocol, baseUrl: resolved.baseUrl, model: resolved.model, modelMeta: resolved.modelMeta, apiKey: resolved.apiKey, reasoningEffort: settings.betaAiTranslateEffort };
  }

  async function pollOnce() {
    if (stopped) return { ok: true, renamed: 0, skipped: 'stopped' };
    if (active) return active.promise;
    const settings = getSettings?.();
    if (!isEnabled(settings)) return { ok: true, renamed: 0, skipped: 'disabled' };
    const service = resolveConversationServiceConfig(env);
    if (!service) return { ok: false, renamed: 0, skipped: 'no-service' };

    const configKey = configKeyOf(settings);
    const engine = settings.betaThinkingEngine === 'ai' ? 'ai' : 'free';
    const aiConfig = engine === 'ai' ? modelConfig(settings) : null;
    if (engine === 'ai' && !aiConfig) return { ok: false, renamed: 0, skipped: 'ai-unconfigured' };

    ensureState(settings);

    const controller = new AbortController();
    const token = { promise: null, abort: () => controller.abort() };
    active = token;
    pendingWatchScan = false;

    const run = (async () => {
      let renamed = 0;
      let dirty = false;
      try {
        listStartedAt = now();
        let listed;
        try {
          listed = await callConversationService({
            ...service,
            method: 'ListConversations',
            body: { pageSize: 20, includeArchived: false },
            fetcher,
            signal: controller.signal
          });
        } finally {
          if (active === token && pollIntervalMs > 0) {
            listWatchCooldownUntil = now() + Math.min(Math.max(pollIntervalMs, 1000), 1500);
          }
        }
        const currentSettings = getSettings?.();
        if (stopped || controller.signal.aborted || !isEnabled(currentSettings) || configKeyOf(currentSettings) !== configKey) {
          return { ok: true, renamed, skipped: 'aborted' };
        }

        const targetLang = resolveTranslateTargetLang(currentSettings);
        const customPrompt = customPromptOf(currentSettings);
        const candidates = [];
        let hasPendingPlaceholder = false;
        let hasPendingProvisional = false;
        let hasMoreCandidates = false;
        const conversations = Array.isArray(listed?.conversations) ? listed.conversations : [];
        for (const conversation of conversations) {
          const id = typeof conversation?.id === 'string' ? conversation.id.trim() : '';
          if (!id || inFlight.has(id)) continue;
          const existing = state.processed.get(id);
          if (existing && !existing.provisional) continue;
          if (conversation?.metadata?.parentConversationId) {
            rememberIgnored(id);
            continue;
          }
          const created = Date.parse(String(conversation?.metadata?.createTime || ''));
          if (!Number.isFinite(created) || created < state.enabledSince) {
            rememberIgnored(id);
            continue;
          }
          const explicit = extractExplicitConversationTitle(conversation);
          const title = explicit || extractConversationTitle(conversation);
          if (!title || isConversationTitlePlaceholder(title)) {
            hasPendingPlaceholder = true;
            continue;
          }
          if (shouldSkipConversationTitle(title, targetLang, { allowTargetLangRewrite: Boolean(customPrompt) })) {
            const isProvisional = !explicit;
            if (!existing || Boolean(existing.provisional) !== isProvisional || existing.title !== title) {
              markProcessed(id, title, title, { persist: false, provisional: isProvisional });
              dirty = true;
            }
            if (isProvisional) {
              const attempts = provisionalAttempts.get(id) || 0;
              if (attempts < MAX_PENDING_RETRIES) {
                provisionalAttempts.set(id, attempts + 1);
                hasPendingProvisional = true;
              }
            }
            continue;
          }
          provisionalAttempts.delete(id);
          if (candidates.length >= MAX_RENAMES_PER_POLL) {
            hasMoreCandidates = true;
            break;
          }
          candidates.push({ id, title, hadExplicitTitle: Boolean(explicit) });
        }
        if (dirty) {
          persistState();
          dirty = false;
        }

        const canContinue = () => {
          const liveSettings = getSettings?.();
          return !stopped && !controller.signal.aborted && isEnabled(liveSettings) && configKeyOf(liveSettings) === configKey;
        };
        for (const candidate of candidates) {
          if (!canContinue()) break;
          const processedEntry = state.processed.get(candidate.id);
          if (inFlight.has(candidate.id) || (processedEntry && !processedEntry.provisional)) continue;
          inFlight.add(candidate.id);
          try {
            const translated = await translator.translate({
              text: candidate.title,
              targetLang,
              engine,
              aiConfig,
              conversationId: candidate.id,
              stream: false,
              useCache: false,
              kind: 'title',
              ...(customPrompt ? { customPrompt } : {}),
              signal: controller.signal
            });
            if (!canContinue()) break;

            if (translated?.skipped) {
              markProcessed(candidate.id, candidate.title, candidate.title, { provisional: !candidate.hadExplicitTitle });
              failures.delete(candidate.id);
              continue;
            }
            const finalTitle = sanitizeTranslatedTitle(translated?.text, candidate.title);
            if (!translated?.ok || !finalTitle) {
              if (translated?.ok && !finalTitle) {
                markProcessed(candidate.id, candidate.title, candidate.title, { provisional: !candidate.hadExplicitTitle });
                failures.delete(candidate.id);
              } else {
                recordFailure(candidate.id, candidate.title);
              }
              continue;
            }

            const latest = await callConversationService({
              ...service,
              method: 'GetConversation',
              body: { conversationId: candidate.id },
              fetcher,
              signal: controller.signal
            });
            if (!canContinue()) break;

            const latestExplicit = extractExplicitConversationTitle(latest);
            const latestTitle = latestExplicit || extractConversationTitle(latest);
            if (latestTitle !== candidate.title) {
              if (!candidate.hadExplicitTitle && latestExplicit) {
                provisionalAttempts.delete(candidate.id);
                hasMoreCandidates = true;
              } else {
                markProcessed(candidate.id, candidate.title, '');
              }
              failures.delete(candidate.id);
              continue;
            }

            await callConversationService({
              ...service,
              method: 'UpdateConversation',
              body: {
                conversationId: candidate.id,
                annotations: { title: finalTitle }
              },
              fetcher,
              signal: controller.signal
            });
            markProcessed(candidate.id, candidate.title, finalTitle);
            failures.delete(candidate.id);
            renamed += 1;
          } catch (error) {
            if (stopped || controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
              break;
            }
            recordFailure(candidate.id, candidate.title);
          } finally {
            inFlight.delete(candidate.id);
          }
        }
        lastPollAt = now();
        const needsFollowUp = hasPendingPlaceholder || hasPendingProvisional || hasMoreCandidates || failures.size > 0;
        if (renamed > 0 || hasMoreCandidates) {
          retryAttempt = 0;
        }
        if (running && !stopped && pollIntervalMs > 0) {
          if (needsFollowUp && retryAttempt < MAX_PENDING_RETRIES) {
            const mult = RETRY_DELAY_MULTIPLIERS[Math.min(retryAttempt, RETRY_DELAY_MULTIPLIERS.length - 1)] || 1;
            if (!renamed && !hasMoreCandidates) retryAttempt += 1;
            scheduleFollowUp(pollIntervalMs * mult);
          } else {
            retryAttempt = 0;
            clearRetryTimer();
          }
        }
        return { ok: true, renamed };
      } catch (error) {
        if (stopped || controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          return { ok: true, renamed, skipped: 'aborted' };
        }
        return { ok: false, renamed, error: error?.message || 'poll-failed' };
      } finally {
        if (dirty) persistState();
        if (active === token) {
          active = null;
          if (pendingWatchScan) scheduleWatchScan();
        }
      }
    })();

    token.promise = run;
    return run;
  }

  function sync() {
    if (stopped) return;
    const settings = getSettings?.();
    const cfgKey = configKeyOf(settings);
    const cfgChanged = cfgKey !== lastConfigKey;
    if (cfgChanged) {
      failures.clear();
      provisionalAttempts.clear();
      lastConfigKey = cfgKey;
    }

    if (!isEnabled(settings)) {
      if (wasEverEnabled) disabledSinceEnabled = true;
      stopTimer();
      return;
    }

    if (!resolveConversationServiceConfig(env)) {
      stopTimer();
      return;
    }

    ensureState(settings, { forceAdvanceWatermark: disabledSinceEnabled });
    if (disabledSinceEnabled) ignoredIds.clear();
    wasEverEnabled = true;
    disabledSinceEnabled = false;

    const wasIdle = !running;
    running = true;
    ensureWatcher();
    if ((wasIdle || cfgChanged) && !active) {
      retryAttempt = 0;
      void pollOnce();
    }
  }

  async function retitleConversation(conversationId) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (!id) return { ok: false, code: 'no-conversation' };
    if (stopped) return { ok: false, code: 'stopped' };
    if (inFlight.has(id)) return { ok: false, code: 'busy' };
    const settings = getSettings?.();
    const enabled = value => isEnabled(value) && value.betaThinkingEngine === 'ai';
    if (!enabled(settings)) return { ok: false, code: 'disabled' };
    const service = resolveConversationServiceConfig(env);
    if (!service) return { ok: false, code: 'no-service' };
    const aiConfig = modelConfig(settings);
    if (!aiConfig) return { ok: false, code: 'ai-unconfigured' };

    ensureState(settings);
    const configKey = configKeyOf(settings);
    const targetLang = resolveTranslateTargetLang(settings);
    const customPrompt = customPromptOf(settings);
    const canContinue = () => {
      const liveSettings = getSettings?.();
      return !stopped && enabled(liveSettings) && configKeyOf(liveSettings) === configKey;
    };
    const readConversation = () => callConversationService({
      ...service, method: 'GetConversation', body: { conversationId: id }, fetcher
    });
    inFlight.add(id);
    try {
      const before = await readConversation();
      if (!canContinue()) return { ok: true, unchanged: true, code: 'settings-changed' };
      const previousTitle = extractConversationTitle(before);
      const sourceTitle = extractConversationTitle(before, { preferSummary: true });
      if (isPinned(before)) return { ok: true, unchanged: true, code: 'pinned', title: previousTitle };
      if (isConversationTitlePlaceholder(sourceTitle)) return { ok: false, code: 'empty-title' };

      const unchanged = () => {
        markProcessed(id, previousTitle, previousTitle);
        failures.delete(id);
        return { ok: true, unchanged: true, previousTitle, title: previousTitle };
      };
      if (shouldSkipConversationTitle(sourceTitle, targetLang, { allowTargetLangRewrite: Boolean(customPrompt) })) return unchanged();
      const translated = await translator.translate({
        text: sourceTitle, targetLang, engine: 'ai', aiConfig, conversationId: id, stream: false, useCache: false, kind: 'title',
        ...(customPrompt ? { customPrompt } : {})
      });
      if (!canContinue()) return { ok: true, unchanged: true, code: 'settings-changed' };
      if (!translated?.ok) return { ok: false, code: 'translate-failed', error: translated?.error };

      const latest = await readConversation();
      if (!canContinue()) return { ok: true, unchanged: true, code: 'settings-changed' };
      const liveTitle = extractConversationTitle(latest);
      const pinned = isPinned(latest);
      if (pinned || liveTitle !== previousTitle || extractConversationTitle(latest, { preferSummary: true }) !== sourceTitle) {
        markProcessed(id, previousTitle, liveTitle);
        failures.delete(id);
        return { ok: true, unchanged: true, code: pinned ? 'pinned' : 'title-changed', previousTitle, title: liveTitle };
      }

      const title = sanitizeTranslatedTitle(translated.text, previousTitle);
      if (translated.skipped || !title) return unchanged();

      await callConversationService({
        ...service, method: 'UpdateConversation', body: { conversationId: id, annotations: { title } }, fetcher
      });
      markProcessed(id, previousTitle, title);
      failures.delete(id);
      return { ok: true, unchanged: false, previousTitle, title };
    } catch (error) {
      return { ok: false, code: 'request-failed', error: error?.message };
    } finally {
      inFlight.delete(id);
    }
  }

  function stop() {
    stopped = true;
    stopTimer();
  }

  return {
    sync,
    pollOnce,
    notifyActivity,
    retitleConversation,
    stop,
    isRunning: () => running && !stopped,
    handledCount: () => state?.processed.size || 0
  };
}
