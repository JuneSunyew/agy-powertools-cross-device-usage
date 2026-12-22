import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { createServer } from 'node:net';
import { atomicWriteJson } from './atomic-fs.mjs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const CRED_EMAIL_RE = /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/;
const REFRESH_HASH_RE = /^[a-f0-9]{12}$/;
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TEMP_FILE_BASENAME_RE = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const MAX_JOURNAL_BYTES = 64 * 1024;
const MAX_UNWRAP_DEPTH = 2;
const MAX_TIMELINE_ENTRIES = 256;
const MAX_LEDGER_HOSTS = 64;
const MAX_PINNED_REQUESTS_PER_HOST = 20000;
const FUTURE_SKEW_MS = 60 * 1000;
const LIVE_PIN_GRACE_MS = 5 * 60 * 1000;
const LEDGER_VERSION = 1;
const JOURNAL_VERSION = 1;
const switchingCredentialPaths = new Set();

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function acquireCredentialSwitchLocks(paths) {
  if (paths.some(path => switchingCredentialPaths.has(path))) return null;
  for (const path of paths) switchingCredentialPaths.add(path);
  const servers = [];
  const release = async () => {
    try {
      await Promise.all(servers.map(server => new Promise(done => server.close(done))));
    } finally {
      for (const path of paths) switchingCredentialPaths.delete(path);
    }
  };
  // An abstract Unix socket releases the cross-process lock even if a worker exits abruptly.
  if (process.platform === 'linux') {
    try {
      for (const path of [...paths].sort()) {
        const key = createHash('sha256').update(path).digest('hex');
        const server = createServer(socket => socket.destroy());
        await new Promise((accept, reject) => {
          server.once('error', reject);
          server.listen(`\0agy-powertools-credential-${process.getuid()}-${key}`, accept);
        });
        servers.push(server);
      }
    } catch (error) {
      await release();
      if (error?.code === 'EADDRINUSE') return null;
      throw error;
    }
  }
  return release;
}

function normalizeEmail(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return clean.length <= 254 && CRED_EMAIL_RE.test(clean) ? clean : '';
}

function normalizeRefreshHash(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return REFRESH_HASH_RE.test(clean) ? clean : '';
}

function hashSecretShort(secret) {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (!clean) return '';
  const buf = Buffer.from(clean, 'utf8');
  try {
    return createHash('sha256').update(buf).digest('hex').slice(0, 12).toLowerCase();
  } finally {
    buf.fill(0);
  }
}

function decodeStrictBase64(encoded) {
  const compact = String(encoded || '').replace(/\s+/g, '');
  if (!compact || !BASE64_BODY_RE.test(compact)) return null;
  const decoded = Buffer.from(compact, 'base64');
  return decoded.length ? decoded : null;
}

export function extractJwtEmail(token) {
  if (typeof token !== 'string' || token.length > 16384) return '';
  const parts = token.split('.');
  if (parts.length !== 3) return '';
  const decoded = [];
  try {
    for (const part of parts) {
      if (!/^[A-Za-z0-9_-]+$/.test(part) || part.length % 4 === 1) return '';
      const bytes = Buffer.from(part, 'base64url');
      decoded.push(bytes);
      if (bytes.toString('base64url') !== part) return '';
    }
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const header = JSON.parse(utf8.decode(decoded[0]));
    const payload = JSON.parse(utf8.decode(decoded[1]));
    if (!header || typeof header.alg !== 'string' || !header.alg || /^none$/i.test(header.alg)) return '';
    const email = payload?.email;
    if (typeof email !== 'string' || email.length > 254) return '';
    const [local, domain, extra] = email.split('@');
    if (extra !== undefined || !domain || local.length > 64 ||
        !/^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*$/.test(local) ||
        !/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(domain) || /\s/.test(email)) return '';
    return email.toLowerCase();
  } catch {
    return '';
  } finally {
    for (const bytes of decoded) bytes.fill(0);
  }
}

export function extractOAuthMeta(bufferOrText, depth = 0) {
  if (!bufferOrText || depth > MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
  try {
    const text = Buffer.isBuffer(bufferOrText) ? bufferOrText.toString('utf8') : String(bufferOrText);
    const trimmed = text.trim();
    if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
      if (depth >= MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
      const decoded = decodeStrictBase64(trimmed.slice(GO_KEYRING_B64_PREFIX.length));
      if (!decoded) return { email: '', refreshHash: '' };
      try {
        return extractOAuthMeta(decoded, depth + 1);
      } finally {
        decoded.fill(0);
      }
    }
    if (!trimmed.startsWith('{')) return { email: '', refreshHash: '' };
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let email = normalizeEmail(parsed.id_token_email || parsed.email);
      let emailSource;
      if (!email && (parsed.id_token_email == null || (typeof parsed.id_token_email === 'string' && !parsed.id_token_email.trim()))) {
        email = extractJwtEmail(parsed.id_token ?? parsed.token?.id_token);
        if (email) emailSource = 'unverified-jwt';
      }
      let refreshHash = hashSecretShort(
        (parsed.token && typeof parsed.token === 'object' ? parsed.token.refresh_token : '') ||
        (typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '')
      );
      if ((!email || !refreshHash) && typeof parsed.token === 'string' && parsed.token && depth < MAX_UNWRAP_DEPTH) {
        const inner = decodeStrictBase64(parsed.token);
        if (inner) {
          try {
            const nested = extractOAuthMeta(inner, depth + 1);
            if (!email && nested.email) {
              email = nested.email;
              emailSource = nested.emailSource;
            }
            if (!refreshHash) refreshHash = nested.refreshHash;
          } finally {
            inner.fill(0);
          }
        }
      }
      return { email, refreshHash, ...(emailSource ? { emailSource } : {}) };
    }
  } catch { /* Ignore unreadable or non-JSON token file. */ }
  return { email: '', refreshHash: '' };
}

function decodeStandaloneOAuthEnvelope(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch {}
  if (parsed?.v !== 1 || typeof parsed.token !== 'string') {
    throw new Error('远端凭据备份格式无效，请重新添加该账号');
  }
  const token = decodeStrictBase64(parsed.token);
  let scope = null;
  try {
    if (!token || token.length > MAX_TOKEN_FILE_BYTES) {
      throw new Error('远端凭据备份内容无效，请重新添加该账号');
    }
    if (parsed.scope != null) {
      scope = parsed.scope === '' ? Buffer.alloc(0) : (typeof parsed.scope === 'string' ? decodeStrictBase64(parsed.scope) : null);
      if (!scope || scope.length > MAX_TOKEN_FILE_BYTES) {
        throw new Error('远端凭据 scope 内容无效，请重新添加该账号');
      }
    }
    return { token, scope, clearScope: parsed.scope === null };
  } catch (error) {
    token?.fill(0);
    scope?.fill(0);
    throw error;
  }
}

export function extractStandaloneOAuthEnvelopeMeta(bufferOrText) {
  const { token, scope } = decodeStandaloneOAuthEnvelope(bufferOrText.toString());
  try {
    return extractOAuthMeta(token);
  } finally {
    token.fill(0);
    scope?.fill(0);
  }
}

function atomicWriteJsonSafe(targetPath, payload) {
  try {
    atomicWriteJson(targetPath, payload, { mode: 0o600, dirMode: 0o700, pretty: false });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeAccountTimeline(entries) {
  if (!Array.isArray(entries)) return [];
  const valid = [];
  for (const item of entries) {
    const email = normalizeEmail(item?.email);
    const sinceMs = Number(item?.sinceMs);
    if (!email || !Number.isFinite(sinceMs) || sinceMs < 0) continue;
    const refreshHash = normalizeRefreshHash(item?.refreshHash);
    valid.push({ email, sinceMs: Math.floor(sinceMs), ...(refreshHash ? { refreshHash } : {}) });
  }
  valid.sort((a, b) => a.sinceMs - b.sinceMs);
  const collapsed = [];
  for (const entry of valid) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.email === entry.email) {
      if (entry.refreshHash && !prev.refreshHash) prev.refreshHash = entry.refreshHash;
      continue;
    }
    collapsed.push(entry);
  }
  return collapsed.slice(-MAX_TIMELINE_ENTRIES);
}

export function mergeAccountTimelines(...timelines) {
  const combined = [];
  for (const list of timelines) {
    if (Array.isArray(list)) combined.push(...list);
  }
  return sanitizeAccountTimeline(combined);
}

export function resolveAccountFromTimeline(timeline, timestampMs) {
  if (!Number.isFinite(timestampMs) || !Array.isArray(timeline) || !timeline.length) return '';
  for (let i = timeline.length - 1; i >= 0; i--) {
    const entry = timeline[i];
    if (entry && Number.isFinite(entry.sinceMs) && timestampMs >= entry.sinceMs) {
      return normalizeEmail(entry.email);
    }
  }
  return '';
}

export function sanitizeRemoteAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const email = normalizeEmail(raw.email);
  if (!email) return null;
  const tokenMtimeMs = Number.isFinite(raw.tokenMtimeMs) && raw.tokenMtimeMs > 0
    ? Math.floor(raw.tokenMtimeMs)
    : null;
  const refreshHash = normalizeRefreshHash(raw.refreshHash);
  const source = typeof raw.source === 'string' && raw.source.trim()
    ? raw.source.trim().slice(0, 64)
    : 'remote';
  return {
    email,
    ...(tokenMtimeMs !== null ? { tokenMtimeMs } : {}),
    ...(refreshHash ? { refreshHash } : {}),
    source
  };
}

function writeSecureFileSync(filePath, buffer) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, buffer);
    try { fsyncSync(fd); } catch { /* Best-effort fsync on filesystems that disallow it. */ }
  } finally {
    closeSync(fd);
  }
}

function stageSecureBuffer(targetPath, buffer, fixedTempPath = '') {
  const dir = dirname(targetPath);
  const temp = fixedTempPath || join(dir, `.${randomUUID()}.tmp`);
  try {
    writeSecureFileSync(temp, buffer);
    return temp;
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function journalPathFor(resolvedToken) {
  return join(dirname(resolvedToken), `.${basename(resolvedToken)}.agy-switch-journal.json`);
}

function writeCommitJournalAtomic(journalPath, payload) {
  const dir = dirname(journalPath);
  const tmp = join(dir, `.${randomUUID()}.journal.tmp`);
  const data = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
  try {
    writeSecureFileSync(tmp, data);
    renameSync(tmp, journalPath);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function isSafeManagedTempPath(filePath, expectedDir) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const resolved = resolve(filePath);
  if (filePath !== resolved || dirname(resolved) !== resolve(expectedDir)) return false;
  return TEMP_FILE_BASENAME_RE.test(basename(resolved));
}

function safeUnlinkManagedTemp(filePath, expectedDir) {
  if (!isSafeManagedTempPath(filePath, expectedDir)) return false;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    unlinkSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function tokenUsesUnifiedSlot(tokenBuffer) {
  return tokenUsesUnifiedSlotAtDepth(tokenBuffer, 0);
}

function tokenUsesUnifiedSlotAtDepth(tokenBuffer, depth) {
  let decoded = null;
  try {
    if (depth > MAX_UNWRAP_DEPTH) return false;
    const text = tokenBuffer.toString('utf8').trim();
    if (text.startsWith(GO_KEYRING_B64_PREFIX)) {
      if (depth >= MAX_UNWRAP_DEPTH) return false;
      const encoded = text.slice(GO_KEYRING_B64_PREFIX.length).replace(/\s+/g, '');
      if (!encoded || !BASE64_BODY_RE.test(encoded)) return false;
      decoded = Buffer.from(encoded, 'base64');
      return decoded.length > 0 && tokenUsesUnifiedSlotAtDepth(decoded, depth + 1);
    }
    return JSON.parse(text)?.unified === true;
  } catch {
    return false;
  } finally {
    decoded?.fill(0);
  }
}

function snapshotCredentialFiles(paths, plannedBackupPaths = []) {
  const snapshots = [];
  try {
    for (const filePath of paths) {
      const stat = assertWritableRegularTarget(filePath);
      if (stat && stat.size > MAX_TOKEN_FILE_BYTES) throw new Error('凭据文件过大，无法安全回滚');
      if (!stat) {
        snapshots.push({ path: filePath, existed: false, backupPath: '' });
        continue;
      }
      const content = readFileSync(filePath);
      try {
        const backupPath = plannedBackupPaths[snapshots.length] || join(dirname(filePath), `.${randomUUID()}.tmp`);
        stageSecureBuffer(filePath, content, backupPath);
        snapshots.push({ path: filePath, existed: true, hash: sha256Hex(content), backupPath });
      } finally {
        content.fill(0);
      }
    }
    return snapshots;
  } catch (error) {
    for (const item of snapshots) if (item.backupPath) safeUnlinkManagedTemp(item.backupPath, dirname(item.path));
    throw error;
  }
}

function restoreCredentialSnapshots(snapshots) {
  for (const item of [...snapshots].reverse()) {
    const live = readRegularFileHash(item.path);
    if (!item.existed) {
      if (live.exists) {
        assertWritableRegularTarget(item.path);
        unlinkSync(item.path);
      }
      continue;
    }
    const backup = readSafeRegularBuffer(item.backupPath, { allowEmpty: true });
    if (!backup.ok || !backup.buf) {
      if (live.exists && (!item.hash || live.hash === item.hash)) continue;
      throw new Error('无法恢复切换前的凭据 slot');
    }
    try {
      if (item.hash && sha256Hex(backup.buf) !== item.hash) throw new Error('凭据 slot 回滚副本校验失败');
      assertWritableRegularTarget(item.path);
      renameSync(item.backupPath, item.path);
    } finally {
      backup.buf.fill(0);
    }
  }
}

function shortEnvelopeHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 12).toUpperCase();
}

export function resolveStandaloneTokenPath({ home = homedir(), env = process.env, tokenPath = '' } = {}) {
  const paths = resolveStandaloneTokenPaths({ home, env, tokenPath });
  return paths.unifiedActive ? paths.unified : paths.legacy;
}

export function resolveStandaloneTokenPaths({ home = homedir(), env = process.env, tokenPath = '' } = {}) {
  let legacy = typeof tokenPath === 'string' && tokenPath.trim()
    ? tokenPath.trim()
    : (typeof env?.ANTIGRAVITY_STANDALONE_TOKEN_PATH === 'string' && env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim()
      ? env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim()
      : join(home, '.gemini', 'jetski-standalone-oauth-token'));
  while (/(?:-unified-session|-unified)$/.test(legacy)) {
    legacy = legacy.replace(/(?:-unified-session|-unified)$/, '');
  }
  const unified = `${legacy}-unified`;
  const flag = `${legacy}-unified-session`;
  let unifiedActive = false;
  try {
    lstatSync(flag);
    unifiedActive = true;
  } catch (error) {
    // Antigravity selects the unified slot by flag path presence. Treat unreadable flags
    // as present so a damaged flag cannot silently expose a stale legacy account.
    unifiedActive = error?.code !== 'ENOENT';
  }
  return { legacy, unified, flag, active: unifiedActive ? unified : legacy, unifiedActive };
}

export function resolveStandaloneScopePath({ home = homedir(), env = process.env, scopePath = '' } = {}) {
  if (typeof scopePath === 'string' && scopePath.trim()) return scopePath.trim();
  if (typeof env?.ANTIGRAVITY_STANDALONE_SCOPE_PATH === 'string' && env.ANTIGRAVITY_STANDALONE_SCOPE_PATH.trim()) {
    return env.ANTIGRAVITY_STANDALONE_SCOPE_PATH.trim();
  }
  const configHome = typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(home, '.config');
  return join(configHome, 'antigravity', 'credential-user-scope');
}

function readSafeRegularBuffer(filePath, { allowEmpty = false } = {}) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: false, buf: null, mtimeMs: null, error: '' };
    return { exists: false, ok: false, buf: null, mtimeMs: null, error: error?.message || '读取凭据文件失败' };
  }
  if (!st || !st.isFile() || st.isSymbolicLink() || (!allowEmpty && st.size === 0) || st.size > MAX_TOKEN_FILE_BYTES) {
    return { exists: true, ok: false, buf: null, mtimeMs: null, error: '凭据文件无效或为符号链接' };
  }
  try {
    const buf = readFileSync(filePath);
    const mtimeMs = Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? Math.floor(st.mtimeMs) : null;
    return { exists: true, ok: true, buf, mtimeMs, error: '' };
  } catch (error) {
    return { exists: true, ok: false, buf: null, mtimeMs: null, error: error?.message || '读取凭据文件失败' };
  }
}

function readRegularFileHash(filePath) {
  const res = readSafeRegularBuffer(filePath, { allowEmpty: true });
  if (!res.exists) return { exists: false, hash: null };
  if (!res.ok || !res.buf) throw new Error(res.error || '凭据文件无效');
  try {
    return { exists: true, hash: sha256Hex(res.buf) };
  } finally {
    res.buf.fill(0);
  }
}

function assertWritableRegularTarget(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('目标凭据路径不是普通文件，已拒绝写入');
    }
    return st;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function canonicalCredentialPath(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (error?.code !== 'ENOENT' || dirname(absolute) === absolute) throw error;
    return join(canonicalCredentialPath(dirname(absolute)), basename(absolute));
  }
}

function recoverJournalUnlocked(resolvedToken, resolvedScope) {
  const journalPath = journalPathFor(resolvedToken);
  let jStat;
  try {
    jStat = lstatSync(journalPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, recovered: false, action: 'none', cleanedTempFiles: [] };
    }
    throw error;
  }
  if (!jStat.isFile() || jStat.isSymbolicLink() || jStat.size <= 0 || jStat.size > MAX_JOURNAL_BYTES) {
    throw new Error('远端凭据恢复日志无效');
  }
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch {
    throw new Error('远端凭据恢复日志损坏');
  }
  if (
    !journal ||
    typeof journal !== 'object' ||
    journal.v !== JOURNAL_VERSION ||
    (journal.phase !== 'staging' && journal.phase !== 'committing') ||
    typeof journal.tokenPath !== 'string' ||
    typeof journal.scopePath !== 'string' ||
    resolve(journal.tokenPath) !== resolve(resolvedToken) ||
    resolve(journal.scopePath) !== resolve(resolvedScope)
  ) {
    throw new Error('远端凭据恢复日志不匹配当前凭据路径');
  }

  const tokenDir = dirname(resolvedToken);
  const scopeDir = dirname(resolvedScope);
  const tempFiles = journal.tempFiles && typeof journal.tempFiles === 'object' ? journal.tempFiles : {};
  const stagedToken = typeof tempFiles.stagedToken === 'string' ? tempFiles.stagedToken : '';
  const stagedScope = typeof tempFiles.stagedScope === 'string' ? tempFiles.stagedScope : '';
  const previousScope = typeof tempFiles.previousScope === 'string' ? tempFiles.previousScope : '';
  const cleanedTempFiles = [];
  const cleanupTemp = (filePath, expectedDir) => {
    if (safeUnlinkManagedTemp(filePath, expectedDir)) cleanedTempFiles.push(filePath);
  };

  const slotTransaction = journal.slotTransaction;
  if (Object.hasOwn(journal, 'slotTransaction') || Object.hasOwn(tempFiles, 'stagedFlag')) {
    const { legacy, unified, flag } = resolveStandaloneTokenPaths({ tokenPath: resolvedToken });
    const credentials = new Set([legacy, unified, flag, resolvedScope]);
    const { targetTokenPath, snapshots } = slotTransaction || {};
    const staging = journal.phase === 'staging';
    const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    const invalid = () => { throw new Error('远端凭据恢复日志中的 slot 数据无效'); };
    if (journal.tokenPath !== legacy || journal.scopePath !== resolvedScope ||
        slotTransaction?.journalTokenPath !== legacy || slotTransaction.flagPath !== flag ||
        (targetTokenPath !== legacy && targetTokenPath !== unified) || !validHash(journal.targetTokenHash) ||
        !Array.isArray(snapshots) || snapshots.length !== 4 || credentials.size !== 4) invalid();

    // The writer stages each file beside its live destination. Derive directories locally.
    if (!['keep', 'clear', 'replace'].includes(journal.targetScopeMode) ||
        typeof journal.previousScopeExisted !== 'boolean' || Object.keys(tempFiles).length !== 4) invalid();
    const temps = new Map();
    function validateTemp(path, dir, required) {
      if (!required) {
        if (path !== '') invalid();
        return null;
      }
      if (!isSafeManagedTempPath(path, dir) || path !== join(dir, basename(path)) || path !== resolve(path) ||
          credentials.has(path) || temps.has(path)) invalid();
      const stat = assertWritableRegularTarget(path);
      if (stat && stat.nlink !== 1) invalid();
      temps.set(path, dir);
      return stat;
    }
    const stagedTokenExists = Boolean(validateTemp(tempFiles.stagedToken, tokenDir, true));
    validateTemp(tempFiles.stagedFlag, tokenDir, targetTokenPath === unified);
    validateTemp(tempFiles.stagedScope, scopeDir, journal.targetScopeMode === 'replace');
    validateTemp(tempFiles.previousScope, scopeDir, journal.targetScopeMode !== 'keep' && (staging || journal.previousScopeExisted));
    const remaining = new Set(credentials);
    for (const item of snapshots) {
      if (!remaining.delete(item?.path) || item.path !== resolve(item.path)) invalid();
      assertWritableRegularTarget(item.path);
      if (!staging && (typeof item.existed !== 'boolean' || (item.existed && !validHash(item.hash)))) invalid();
      if (staging && ('existed' in item || 'hash' in item)) invalid();
      validateTemp(item.backupPath, item.path === resolvedScope ? scopeDir : tokenDir, staging || item.existed);
    }

    const committed = !staging && !stagedTokenExists && readRegularFileHash(targetTokenPath).hash === journal.targetTokenHash;
    if (!staging && !committed) {
      // A previous recovery may have consumed some backups. Verify all sources before mutation.
      const restores = [];
      for (const item of [...snapshots].reverse()) {
        if (!item.existed) {
          if (assertWritableRegularTarget(item.path)) restores.push(item);
          continue;
        }
        const backup = readRegularFileHash(item.backupPath);
        if (backup.exists) {
          if (backup.hash !== item.hash) invalid();
          restores.push(item);
        } else if (readRegularFileHash(item.path).hash !== item.hash) invalid();
      }
      for (const item of restores) {
        if (item.existed) renameSync(item.backupPath, item.path);
        else unlinkSync(item.path);
      }
    }
    for (const [path, dir] of temps) cleanupTemp(path, dir);
    rmSync(journalPath, { force: true });
    const action = staging ? 'aborted-staging' : committed ? 'committed-cleanup' : 'rolled-back';
    return { ok: true, recovered: true, action, cleanedTempFiles };
  }

  if (journal.phase === 'staging') {
    cleanupTemp(stagedToken, tokenDir);
    cleanupTemp(stagedScope, scopeDir);
    cleanupTemp(previousScope, scopeDir);
    rmSync(journalPath, { force: true });
    return { ok: true, recovered: true, action: 'aborted-staging', cleanedTempFiles };
  }

  const liveToken = readRegularFileHash(resolvedToken);
  let stagedTokenExists = false;
  if (isSafeManagedTempPath(stagedToken, tokenDir)) {
    try {
      const st = lstatSync(stagedToken);
      stagedTokenExists = st.isFile() && !st.isSymbolicLink();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  const tokenCommitted = Boolean(
    liveToken.exists &&
    typeof journal.targetTokenHash === 'string' &&
    journal.targetTokenHash &&
    liveToken.hash === journal.targetTokenHash &&
    !stagedTokenExists
  );

  if (tokenCommitted) {
    cleanupTemp(previousScope, scopeDir);
    cleanupTemp(stagedScope, scopeDir);
    cleanupTemp(stagedToken, tokenDir);
    rmSync(journalPath, { force: true });
    return { ok: true, recovered: true, action: 'committed-cleanup', cleanedTempFiles };
  }

  if (journal.targetScopeMode === 'replace' || journal.targetScopeMode === 'clear') {
    if (journal.previousScopeExisted) {
      let restored = false;
      if (isSafeManagedTempPath(previousScope, scopeDir)) {
        const prevRes = readSafeRegularBuffer(previousScope, { allowEmpty: true });
        if (prevRes.exists) {
          if (!prevRes.ok || !prevRes.buf) {
            throw new Error('远端凭据恢复失败：原有 scope 备份文件无效');
          }
          let prevHash = '';
          try {
            prevHash = sha256Hex(prevRes.buf);
          } finally {
            prevRes.buf.fill(0);
          }
          if (journal.previousScopeHash && prevHash !== journal.previousScopeHash) {
            throw new Error('远端凭据恢复失败：原有 scope 备份校验不一致');
          }
          assertWritableRegularTarget(resolvedScope);
          renameSync(previousScope, resolvedScope);
          restored = true;
        }
      }
      if (!restored) {
        const liveScope = readRegularFileHash(resolvedScope);
        if (!(liveScope.exists && (!journal.previousScopeHash || liveScope.hash === journal.previousScopeHash))) {
          throw new Error('远端凭据恢复失败：缺少原有 scope 备份');
        }
      }
    } else if (journal.targetScopeMode === 'replace') {
      const liveScope = readRegularFileHash(resolvedScope);
      if (liveScope.exists && (!journal.targetScopeHash || liveScope.hash === journal.targetScopeHash)) {
        unlinkSync(resolvedScope);
      }
    }
  }

  cleanupTemp(stagedToken, tokenDir);
  cleanupTemp(stagedScope, scopeDir);
  cleanupTemp(previousScope, scopeDir);
  rmSync(journalPath, { force: true });
  return { ok: true, recovered: true, action: 'rolled-back', cleanedTempFiles };
}

export async function recoverStandaloneOAuthCommit({
  home = homedir(),
  env = process.env,
  tokenPath = '',
  scopePath = ''
} = {}) {
  const resolvedToken = resolveStandaloneTokenPaths({ home, env, tokenPath }).legacy;
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  const journalPath = journalPathFor(resolvedToken);
  try {
    lstatSync(journalPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: true, recovered: false, action: 'none', cleanedTempFiles: [] };
    }
    return { ok: false, recovered: false, action: 'error', cleanedTempFiles: [], error: error?.message || '读取恢复日志失败' };
  }
  let releaseLocks;
  try {
    const tokenPaths = resolveStandaloneTokenPaths({ home, env, tokenPath });
    const credentialPaths = [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag, resolvedScope].map(canonicalCredentialPath);
    if (new Set(credentialPaths).size !== credentialPaths.length) {
      return { ok: false, recovered: false, action: 'error', cleanedTempFiles: [], error: '远端 token 和 scope 指向同一文件' };
    }
    releaseLocks = await acquireCredentialSwitchLocks(credentialPaths);
    if (!releaseLocks) {
      return { ok: false, busy: true, recovered: false, action: 'busy', cleanedTempFiles: [] };
    }
    return recoverJournalUnlocked(resolvedToken, resolvedScope);
  } catch (error) {
    return { ok: false, recovered: false, action: 'error', cleanedTempFiles: [], error: error?.message || '恢复中断的远端凭据切换失败' };
  } finally {
    await releaseLocks?.();
  }
}

function readProcessCredentialPaths(procPath) {
  const raw = readFileSync(join(procPath, 'environ'));
  try {
    const env = Object.fromEntries(raw.toString('utf8').split('\0').flatMap(item => {
      const equal = item.indexOf('=');
      const key = item.slice(0, equal);
      return ['HOME', 'XDG_CONFIG_HOME', 'ANTIGRAVITY_STANDALONE_TOKEN_PATH', 'ANTIGRAVITY_STANDALONE_SCOPE_PATH'].includes(key)
        ? [[key, item.slice(equal + 1)]] : [];
    }));
    const tokenPaths = resolveStandaloneTokenPaths({ home: env.HOME || '', env });
    const paths = [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag, resolveStandaloneScopePath({ home: env.HOME || '', env })];
    if (paths.some(path => !isAbsolute(path))) throw new Error('无法确认远端进程使用的凭据路径');
    return paths.map(canonicalCredentialPath);
  } finally {
    raw.fill(0);
  }
}

const REMOTE_LS_BASE_RE = /^language_server(?:[_.-][a-z0-9_.-]+)?$/i;
const REMOTE_LS_INSTALL_RE = /\/(?:\.antigravity-hub-server\/bin\/(?:[^/]+\/)?|\.antigravity-server\/bin\/(?:[^/]+\/)?|antigravity\/(?:bin\/)?)language_server[^/]*$/i;

function isPossiblyOwnedLiveProcess(procDir, name, uid) {
  try {
    const st = lstatSync(join(procDir, name));
    if (procDir === '/proc' && process.platform === 'linux' && uid !== null && typeof st.uid === 'number' && st.uid !== uid) {
      return false;
    }
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

export function scanRemoteLanguageServers({
  procDir = '/proc',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  selfPid = process.pid,
  parentPid = process.ppid,
  platform = process.platform,
  customProcDir = false,
  credentialPaths = null
} = {}) {
  const pids = [];
  const uninspectableSet = new Set();
  const normalizedCredPaths = Array.isArray(credentialPaths) && credentialPaths.length
    ? credentialPaths.map(canonicalCredentialPath)
    : null;
  const markUninspectable = (pid, name) => {
    if (isPossiblyOwnedLiveProcess(procDir, name, uid)) uninspectableSet.add(pid);
  };
  if (platform !== 'linux' && !customProcDir && procDir === '/proc') {
    return { pids, unknownPids: [], uninspectablePids: [], supported: false };
  }
  let entries;
  try {
    entries = readdirSync(procDir);
  } catch {
    return { pids, unknownPids: [], uninspectablePids: [], supported: false };
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid || pid === parentPid) continue;
    try {
      let statusText;
      try {
        statusText = readFileSync(join(procDir, name, 'status'), 'utf8');
      } catch {
        markUninspectable(pid, name);
        continue;
      }
      if (/^State:\s*[ZX]\b/m.test(statusText)) continue;
      if (uid !== null) {
        const uidMatch = statusText.match(/^Uid:\s*(\d+)/m);
        if (!uidMatch) {
          markUninspectable(pid, name);
          continue;
        }
        if (Number(uidMatch[1]) !== uid) continue;
      }
      let rawCmd;
      try {
        rawCmd = readFileSync(join(procDir, name, 'cmdline'));
      } catch {
        markUninspectable(pid, name);
        continue;
      }
      if (!rawCmd.length) continue;
      const args = rawCmd.toString('utf8').split('\0').filter(Boolean);
      if (!args.length) continue;
      // The kernel's executable path identifies the installed server. Generic LS flags
      // are also used by other editors running under the same user.
      if (!REMOTE_LS_BASE_RE.test(basename(args[0]))) continue;
      const workspaceArg = args.indexOf('--workspace_id');
      const sshWorkspace = workspaceArg >= 0 && args[workspaceArg + 1] === 'agy-hub-ssh' && args.includes('--persistent_mode');
      let executable = args[0];
      if (procDir === '/proc') {
        try {
          executable = readlinkSync(join(procDir, name, 'exe')).replace(/ \(deleted\)$/, '');
        } catch {
          markUninspectable(pid, name);
          continue;
        }
      }
      if (!REMOTE_LS_BASE_RE.test(basename(executable)) || !(REMOTE_LS_INSTALL_RE.test(executable) || sshWorkspace)) continue;
      if (normalizedCredPaths) {
        try {
          const paths = readProcessCredentialPaths(join(procDir, name));
          if (!paths.some(path => normalizedCredPaths.includes(path))) continue;
        } catch {
          markUninspectable(pid, name);
          continue;
        }
      }
      pids.push(pid);
    } catch {
      markUninspectable(pid, name);
    }
  }
  pids.sort((a, b) => a - b);
  const uninspectablePids = [...uninspectableSet].sort((a, b) => a - b);
  return { pids, unknownPids: uninspectablePids.slice(), uninspectablePids, supported: true };
}

export function findRemoteLanguageServerPids(options) {
  return scanRemoteLanguageServers(options).pids;
}

export async function stopRemoteLanguageServers({
  procDir = '/proc',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  selfPid = process.pid,
  parentPid = process.ppid,
  platform = process.platform,
  customProcDir = false,
  credentialPaths = null,
  automatic = false,
  killFn = (pid, sig) => process.kill(pid, sig),
  sleepFn = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms)),
  termTimeoutMs = 3000,
  killTimeoutMs = 1500
} = {}) {
  const scan = () => scanRemoteLanguageServers({ procDir, uid, selfPid, parentPid, platform, customProcDir, credentialPaths });
  const { pids: targets, unknownPids, uninspectablePids, supported } = scan();
  if (!supported || unknownPids.length || uninspectablePids.length || (automatic && targets.length !== 1)) {
    const blockingUnknown = [...new Set([...unknownPids, ...uninspectablePids])].sort((a, b) => a - b);
    return {
      ok: false,
      ...(automatic ? { autoSwitchDeferred: true } : {}),
      error: '无法确认共享远端凭据的会话已安全停止，请稍候重试',
      remainingPids: [...targets, ...blockingUnknown],
      ...(uninspectablePids.length ? { uninspectablePids } : {})
    };
  }
  if (!targets.length) return { ok: true, stoppedPids: [], remainingPids: [] };

  const isAlive = pid => {
    try {
      killFn(pid, 0);
      try {
        const status = readFileSync(join(procDir, String(pid), 'status'), 'utf8');
        if (/^State:\s*[ZX]\b/m.test(status)) return false;
      } catch { /* The signal check still applies if procfs is unavailable. */ }
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  };
  const signal = (pid, sig) => {
    if (!credentialPaths || scan().pids.includes(pid)) killFn(pid, sig);
  };

  let remaining = [];
  for (const pid of targets) {
    try {
      signal(pid, 'SIGTERM');
      remaining.push(pid);
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        return { ok: false, stoppedPids: [], remainingPids: targets, error: error?.message || '无法向远端 language_server 发送退出信号' };
      }
    }
  }

  const waitUntilExited = async (pids, budgetMs) => {
    let alive = pids.filter(isAlive);
    const deadline = Date.now() + Math.max(0, budgetMs);
    while (alive.length && Date.now() < deadline) {
      await sleepFn(Math.min(100, Math.max(10, deadline - Date.now())));
      alive = alive.filter(isAlive);
    }
    return alive;
  };

  remaining = await waitUntilExited(remaining, termTimeoutMs);
  if (remaining.length) {
    for (const pid of remaining) {
      try {
        signal(pid, 'SIGKILL');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          return {
            ok: false,
            stoppedPids: targets.filter(p => !remaining.includes(p)),
            remainingPids: remaining,
            error: error?.message || '无法强制结束远端 language_server 进程'
          };
        }
      }
    }
    remaining = await waitUntilExited(remaining, killTimeoutMs);
  }

  const stoppedPids = targets.filter(pid => !remaining.includes(pid));
  if (credentialPaths && !remaining.length) {
    const after = scan();
    const afterUnknown = [...new Set([...after.unknownPids, ...after.uninspectablePids])].sort((a, b) => a - b);
    remaining = [...after.pids, ...afterUnknown];
    if (!after.supported || remaining.length) {
      return {
        ok: false,
        stoppedPids,
        remainingPids: remaining,
        ...(after.uninspectablePids.length ? { uninspectablePids: after.uninspectablePids } : {})
      };
    }
  }
  return {
    ok: remaining.length === 0,
    stoppedPids,
    remainingPids: remaining
  };
}

export function inspectStandaloneOAuthState({
  home = homedir(),
  env = process.env,
  tokenPath = '',
  scopePath = '',
  procDir = '/proc',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  selfPid = process.pid,
  parentPid = process.ppid,
  platform = process.platform,
  customProcDir = false
} = {}) {
  const tokenPaths = resolveStandaloneTokenPaths({ home, env, tokenPath });
  const resolvedToken = tokenPaths.active;
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  let credentialScopes = [];
  let lsPids = [];
  let uninspectablePids = [];
  let canManage = false;
  try {
    const credentialPaths = [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag, resolvedScope].map(canonicalCredentialPath);
    const writers = scanRemoteLanguageServers({ procDir, uid, selfPid, parentPid, platform, customProcDir, credentialPaths });
    lsPids = writers.pids;
    uninspectablePids = writers.uninspectablePids;
    canManage = writers.supported && !writers.unknownPids.length && !writers.uninspectablePids.length && new Set(credentialPaths).size === credentialPaths.length;
    credentialScopes = credentialPaths.map(path => createHash('sha256').update(JSON.stringify([hostname(), process.getuid?.(), path])).digest('hex'));
  } catch { /* No confirmed credential scope. */ }
  const tokenRes = readSafeRegularBuffer(resolvedToken);
  if (!tokenRes.ok || !tokenRes.buf) {
    return {
      exists: false,
      fileSupported: false,
      platform,
      email: '',
      refreshHash: '',
      hash: '',
      tokenMtimeMs: null,
      scopeExists: false,
      lsPids,
      ...(uninspectablePids.length ? { uninspectablePids } : {})
    };
  }
  let scopeRes = null;
  let envelopeBuf = null;
  try {
    scopeRes = readSafeRegularBuffer(resolvedScope, { allowEmpty: true });
    const { email, refreshHash, emailSource } = extractOAuthMeta(tokenRes.buf);
    envelopeBuf = Buffer.from(JSON.stringify({
      v: 1,
      token: tokenRes.buf.toString('base64'),
      scope: scopeRes.ok && scopeRes.buf ? scopeRes.buf.toString('base64') : null
    }), 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    return {
      exists: true,
      fileSupported: Boolean(email),
      safeToSwitch: canManage && (scopeRes.ok || !scopeRes.error),
      credentialScopes,
      platform,
      email,
      ...(emailSource ? { emailSource } : {}),
      refreshHash,
      hash,
      tokenMtimeMs: tokenRes.mtimeMs,
      scopeExists: Boolean(scopeRes.ok && scopeRes.buf),
      lsPids,
      ...(uninspectablePids.length ? { uninspectablePids } : {})
    };
  } finally {
    tokenRes.buf?.fill(0);
    scopeRes?.buf?.fill(0);
    envelopeBuf?.fill(0);
  }
}

export function readStandaloneOAuthEnvelope({
  home = homedir(),
  env = process.env,
  tokenPath = '',
  scopePath = '',
  expectedEmail = '',
  expectedHash = ''
} = {}) {
  const resolvedToken = resolveStandaloneTokenPath({ home, env, tokenPath });
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  const normalizedExpected = normalizeEmail(expectedEmail);
  if (expectedEmail && !normalizedExpected) return { ok: false, exists: false, error: '目标账号邮箱无效' };
  const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
  const tokenRes = readSafeRegularBuffer(resolvedToken);
  if (!tokenRes.ok || !tokenRes.buf) {
    return {
      ok: false,
      exists: false,
      error: tokenRes.error || '未检测到远端当前登录凭据文件（legacy 或 unified slot）'
    };
  }
  let scopeRes = null;
  let envelopeBuf = null;
  try {
    scopeRes = readSafeRegularBuffer(resolvedScope, { allowEmpty: true });
    if (!scopeRes.ok && scopeRes.error) return { ok: false, exists: true, error: scopeRes.error };
    const { email, refreshHash, emailSource } = extractOAuthMeta(tokenRes.buf);
    if (normalizedExpected && email !== normalizedExpected) {
      return {
        ok: false,
        exists: true,
        mismatch: true,
        actualEmail: email,
        expectedEmail: normalizedExpected,
        error: email
          ? `远端凭据属于 ${email}，与目标账号 ${normalizedExpected} 不一致，已跳过读取以防凭据串号`
          : `无法确认远端凭据属于目标账号 ${normalizedExpected}，已跳过读取以防凭据串号`
      };
    }
    envelopeBuf = Buffer.from(JSON.stringify({
      v: 1,
      token: tokenRes.buf.toString('base64'),
      scope: scopeRes.ok && scopeRes.buf ? scopeRes.buf.toString('base64') : null
    }), 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
      return { ok: false, exists: true, error: 'credential changed since inspection' };
    }
    return {
      ok: true,
      exists: true,
      envelope: envelopeBuf.toString('utf8'),
      bytes: envelopeBuf.length,
      hash,
      email,
      ...(emailSource ? { emailSource } : {}),
      refreshHash,
      tokenMtimeMs: tokenRes.mtimeMs
    };
  } finally {
    tokenRes.buf?.fill(0);
    scopeRes?.buf?.fill(0);
    envelopeBuf?.fill(0);
  }
}

export async function applyStandaloneOAuthEnvelope(
  envelopeText,
  {
    home = homedir(),
    env = process.env,
    tokenPath = '',
    scopePath = '',
    expectedEmail = '',
    expectedHash = '',
    expectedCurrentHash = '',
    stopLanguageServers = true,
    automatic = false,
    stopFn = stopRemoteLanguageServers,
    procDir = '/proc',
    uid = typeof process.getuid === 'function' ? process.getuid() : null,
    selfPid = process.pid,
    parentPid = process.ppid,
    platform = process.platform,
    customProcDir = false,
    onAfterScopeCommit = null,
    onAfterTokenCommit = null
  } = {}
) {
  if (typeof envelopeText !== 'string' || !envelopeText.trim()) {
    return { ok: false, error: '远端凭据备份内容为空' };
  }
  const normalizedExpected = normalizeEmail(expectedEmail);
  if (expectedEmail && !normalizedExpected) return { ok: false, error: '目标账号邮箱无效' };
  const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
  const tokenPaths = resolveStandaloneTokenPaths({ home, env, tokenPath });
  const resolvedToken = tokenPaths.legacy;
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  const journalPath = journalPathFor(resolvedToken);

  let envelopeBuf = null;
  let tokenBuf = null;
  let scopeBuf = null;
  let stagedToken = '';
  let stagedScope = '';
  let stagedFlag = '';
  let previousScope = '';
  let slotSnapshots = [];
  let targetTokenPath = '';
  let journalWritten = false;
  let keepJournalForRecovery = false;
  let releaseLocks;
  let stoppedPids = [];
  try {
    envelopeBuf = Buffer.from(envelopeText, 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
      return { ok: false, error: 'credential changed since inspection' };
    }
    const { token, scope, clearScope } = decodeStandaloneOAuthEnvelope(envelopeText);
    tokenBuf = token;
    scopeBuf = scope;
    const targetUnified = tokenUsesUnifiedSlot(tokenBuf);
    targetTokenPath = targetUnified ? tokenPaths.unified : tokenPaths.legacy;
    const { email, refreshHash, emailSource } = extractOAuthMeta(tokenBuf);
    if (normalizedExpected && email !== normalizedExpected) {
      return {
        ok: false,
        mismatch: true,
        actualEmail: email,
        expectedEmail: normalizedExpected,
        error: email
          ? `备份凭据属于 ${email}，与目标账号 ${normalizedExpected} 不一致，已跳过写入以防凭据串号`
          : `无法确认备份凭据属于目标账号 ${normalizedExpected}，已跳过写入以防凭据串号`
      };
    }

    for (const path of [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag]) assertWritableRegularTarget(path);
    assertWritableRegularTarget(resolvedScope);
    const credentialPaths = [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag, resolvedScope].map(canonicalCredentialPath);
    if (new Set(credentialPaths).size !== credentialPaths.length) {
      return { ok: false, error: '远端 token 和 scope 指向同一文件' };
    }
    releaseLocks = await acquireCredentialSwitchLocks(credentialPaths);
    if (!releaseLocks) {
      return { ok: false, ...(automatic ? { autoSwitchDeferred: true } : {}), error: '远端凭据正在切换，请稍候重试' };
    }

    // Recover any interrupted prior commit before inspecting or staging new credentials.
    recoverJournalUnlocked(resolvedToken, resolvedScope);

    const checkCurrentCredential = () => {
      if (!expectedCurrentHash) return;
      const current = readStandaloneOAuthEnvelope({ home, env, tokenPath, scopePath: resolvedScope, expectedHash: expectedCurrentHash });
      if (!current.ok) throw new Error('远端凭据在备份后已变化，请重新同步后切换');
    };
    checkCurrentCredential();

    // Record temp file locations durably before writing any 0600 temporary credential files.
    const plannedStagedToken = join(dirname(targetTokenPath), `.${randomUUID()}.tmp`);
    const plannedStagedScope = scopeBuf ? join(dirname(resolvedScope), `.${randomUUID()}.tmp`) : '';
    const plannedPreviousScope = (scopeBuf || clearScope) ? join(dirname(resolvedScope), `.${randomUUID()}.tmp`) : '';
    const snapshotPaths = [
      tokenPaths.legacy,
      tokenPaths.unified,
      tokenPaths.flag,
      resolvedScope
    ];
    const plannedSlotBackups = snapshotPaths.map(path => join(dirname(path), `.${randomUUID()}.tmp`));
    const plannedStagedFlag = targetUnified ? join(dirname(tokenPaths.flag), `.${randomUUID()}.tmp`) : '';
    const targetTokenHash = sha256Hex(tokenBuf);
    const targetScopeMode = scopeBuf ? 'replace' : (clearScope ? 'clear' : 'keep');
    const targetScopeHash = scopeBuf ? sha256Hex(scopeBuf) : null;

    writeCommitJournalAtomic(journalPath, {
      v: JOURNAL_VERSION,
      phase: 'staging',
      createdAtMs: Date.now(),
      tokenPath: resolvedToken,
      scopePath: resolvedScope,
      previousTokenHash: null,
      targetTokenHash,
      previousScopeExisted: false,
      previousScopeHash: null,
      targetScopeMode,
      targetScopeHash,
      tempFiles: {
        stagedToken: plannedStagedToken,
        stagedScope: plannedStagedScope,
        previousScope: plannedPreviousScope,
        stagedFlag: plannedStagedFlag
      },
      slotTransaction: {
        journalTokenPath: resolvedToken,
        targetTokenPath,
        flagPath: tokenPaths.flag,
        snapshots: snapshotPaths.map((path, index) => ({ path, backupPath: plannedSlotBackups[index] }))
      }
    });
    journalWritten = true;

    stagedToken = stageSecureBuffer(targetTokenPath, tokenBuf, plannedStagedToken);
    if (scopeBuf) stagedScope = stageSecureBuffer(resolvedScope, scopeBuf, plannedStagedScope);
    if (targetUnified) stagedFlag = stageSecureBuffer(tokenPaths.flag, Buffer.alloc(0), plannedStagedFlag);
    if (stopLanguageServers) {
      const stopRes = await stopFn({ procDir, uid, selfPid, parentPid, platform, customProcDir, credentialPaths, automatic });
      stoppedPids = Array.isArray(stopRes?.stoppedPids) ? stopRes.stoppedPids : [];
      if (!stopRes?.ok) {
        return {
          ok: false,
          ...(stopRes?.autoSwitchDeferred ? { autoSwitchDeferred: true } : {}),
          stoppedPids,
          error: stopRes?.error || '无法停止远端 language_server 进程，已中止写入以防止旧进程回写覆盖凭据',
          remainingPids: stopRes?.remainingPids || [],
          ...(stopRes?.uninspectablePids?.length ? { uninspectablePids: stopRes.uninspectablePids } : {})
        };
      }
    }

    for (const path of [tokenPaths.legacy, tokenPaths.unified, tokenPaths.flag]) assertWritableRegularTarget(path);
    assertWritableRegularTarget(resolvedToken);
    checkCurrentCredential();
    slotSnapshots = snapshotCredentialFiles(snapshotPaths, plannedSlotBackups);
    const previousTokenInfo = readRegularFileHash(resolvedToken);
    const scopeInfo = assertWritableRegularTarget(resolvedScope);
    let previousScopeHash = null;
    if (scopeInfo && (scopeBuf || clearScope)) {
      if (scopeInfo.size > MAX_TOKEN_FILE_BYTES) throw new Error('原有 scope 文件过大，无法安全回滚');
      const originalScope = readFileSync(resolvedScope);
      try {
        previousScopeHash = sha256Hex(originalScope);
        previousScope = stageSecureBuffer(resolvedScope, originalScope, plannedPreviousScope);
      } finally {
        originalScope.fill(0);
      }
    }

    // Persist durable recovery journal before mutating either live credential file.
    writeCommitJournalAtomic(journalPath, {
      v: JOURNAL_VERSION,
      phase: 'committing',
      createdAtMs: Date.now(),
      tokenPath: resolvedToken,
      scopePath: resolvedScope,
      previousTokenHash: previousTokenInfo.hash,
      targetTokenHash,
      previousScopeExisted: Boolean(scopeInfo),
      previousScopeHash,
      targetScopeMode,
      targetScopeHash,
      tempFiles: {
        stagedToken,
        stagedScope,
        previousScope,
        stagedFlag
      },
      slotTransaction: {
        journalTokenPath: resolvedToken,
        targetTokenPath,
        flagPath: tokenPaths.flag,
        snapshots: slotSnapshots
      }
    });

    // The token rename commits the switch. Keep the previous scope and journal until it succeeds.
    try {
      if (stagedScope) renameSync(stagedScope, resolvedScope);
      else if (clearScope && scopeInfo) unlinkSync(resolvedScope);

      const obsoleteTokenPath = targetUnified ? tokenPaths.legacy : tokenPaths.unified;
      const obsoleteToken = assertWritableRegularTarget(obsoleteTokenPath);
      if (obsoleteToken) unlinkSync(obsoleteTokenPath);
      const currentFlag = assertWritableRegularTarget(tokenPaths.flag);
      if (targetUnified) {
        if (!currentFlag && stagedFlag) renameSync(stagedFlag, tokenPaths.flag);
      } else if (currentFlag) {
        unlinkSync(tokenPaths.flag);
      }

      if (typeof onAfterScopeCommit === 'function') {
        await onAfterScopeCommit({
          journalPath,
          tokenPath: resolvedToken,
          scopePath: resolvedScope,
          tempFiles: { stagedToken, stagedScope, previousScope }
        });
      }
      renameSync(stagedToken, targetTokenPath);
    } catch (error) {
      try { restoreCredentialSnapshots(slotSnapshots); }
      catch {
        keepJournalForRecovery = true;
        throw new Error('远端凭据未切换，恢复 token slot 或 unified-session 标记失败');
      }
      throw error;
    }

    if (typeof onAfterTokenCommit === 'function') {
      await onAfterTokenCommit({
        journalPath,
        tokenPath: targetTokenPath,
        scopePath: resolvedScope,
        tempFiles: { stagedToken, stagedScope, previousScope }
      });
    }

    return {
      ok: true,
      hash,
      email,
      ...(emailSource ? { emailSource } : {}),
      refreshHash,
      stoppedPids
    };
  } catch (error) {
    return { ok: false, stoppedPids, error: error?.message || '写入远端凭据文件失败' };
  } finally {
    const cleanupPaths = keepJournalForRecovery
      ? [stagedToken, stagedScope, stagedFlag]
      : [stagedToken, stagedScope, stagedFlag, previousScope, ...slotSnapshots.map(item => item.backupPath)];
    for (const path of cleanupPaths) {
      if (path) {
        try { rmSync(path, { force: true }); } catch {}
      }
    }
    if (journalWritten && !keepJournalForRecovery) {
      try { rmSync(journalPath, { force: true }); } catch {}
    }
    envelopeBuf?.fill(0);
    tokenBuf?.fill(0);
    scopeBuf?.fill(0);
    await releaseLocks?.();
  }
}

export function readStandaloneOAuthAccount({ home = homedir(), env = process.env, tokenPath = '' } = {}) {
  const filePath = resolveStandaloneTokenPath({ home, env, tokenPath });
  if (!filePath) return null;
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_TOKEN_FILE_BYTES) {
    return null;
  }
  let buf = null;
  try {
    buf = readFileSync(filePath);
    const { email, refreshHash, emailSource } = extractOAuthMeta(buf);
    if (!email) return null;
    const tokenMtimeMs = Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? Math.floor(st.mtimeMs) : null;
    return {
      email,
      ...(emailSource ? { emailSource } : {}),
      ...(tokenMtimeMs !== null ? { tokenMtimeMs } : {}),
      ...(refreshHash ? { refreshHash } : {}),
      source: 'standalone-oauth-file'
    };
  } catch {
    return null;
  } finally {
    if (buf) buf.fill(0);
  }
}

function readTimelineJsonFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 512 * 1024) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return sanitizeAccountTimeline(Array.isArray(parsed) ? parsed : parsed?.timeline);
  } catch {
    return [];
  }
}

export function readRemoteAccountTimeline(appDataDir) {
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) return [];
  const pluginDir = join(appDataDir, 'plugin_data', 'agy-powertools');
  const nativeTimeline = readTimelineJsonFile(join(pluginDir, 'account-timeline.json'));
  const sshTimeline = readTimelineJsonFile(join(pluginDir, 'ssh-account-timeline.json'));
  return mergeAccountTimelines(nativeTimeline, sshTimeline);
}

function appendAccountToTimeline(timeline, { email, sinceMs, refreshHash = '' }, now = Date.now()) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return { timeline, changed: false };
  const cleanHash = normalizeRefreshHash(refreshHash);
  const clampedNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
  const anchorMs = Number.isFinite(sinceMs) && sinceMs > 0 && sinceMs <= clampedNow + FUTURE_SKEW_MS
    ? Math.floor(sinceMs)
    : clampedNow;

  const next = sanitizeAccountTimeline(timeline);
  if (!next.length) {
    next.push({ email: cleanEmail, sinceMs: anchorMs, ...(cleanHash ? { refreshHash: cleanHash } : {}) });
    return { timeline: next, changed: true };
  }
  const last = next[next.length - 1];
  if (last.email === cleanEmail) {
    let changed = false;
    // Keep the earliest valid anchor so token refreshes do not shrink historical coverage.
    if (anchorMs < last.sinceMs) {
      const prev = next.length >= 2 ? next[next.length - 2] : null;
      const floored = prev ? Math.max(anchorMs, prev.sinceMs + 1) : anchorMs;
      if (floored < last.sinceMs) {
        last.sinceMs = floored;
        changed = true;
      }
    }
    if (cleanHash && last.refreshHash !== cleanHash) {
      last.refreshHash = cleanHash;
      changed = true;
    }
    return { timeline: next, changed };
  }
  // Do not let an older token file overwrite a newer live account observation (e.g. chimera credential).
  if (Number.isFinite(sinceMs) && sinceMs > 0 && sinceMs < last.sinceMs) {
    return { timeline: next, changed: false };
  }
  const nextSince = Math.max(anchorMs, last.sinceMs + 1);
  next.push({ email: cleanEmail, sinceMs: nextSince, ...(cleanHash ? { refreshHash: cleanHash } : {}) });
  return { timeline: next.slice(-MAX_TIMELINE_ENTRIES), changed: true };
}

export function recordRemoteAccountObservation(appDataDir, rawAccount, { now = Date.now() } = {}) {
  const account = sanitizeRemoteAccount(rawAccount);
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) {
    return {
      account,
      timeline: account
        ? appendAccountToTimeline([], { email: account.email, sinceMs: account.tokenMtimeMs ?? now, refreshHash: account.refreshHash }, now).timeline
        : []
    };
  }
  const pluginDir = join(appDataDir, 'plugin_data', 'agy-powertools');
  const sshTimelinePath = join(pluginDir, 'ssh-account-timeline.json');
  const nativeTimeline = readTimelineJsonFile(join(pluginDir, 'account-timeline.json'));
  const existingSshTimeline = readTimelineJsonFile(sshTimelinePath);

  let nextSshTimeline = existingSshTimeline;
  if (account) {
    const updated = appendAccountToTimeline(
      existingSshTimeline,
      { email: account.email, sinceMs: account.tokenMtimeMs ?? now, refreshHash: account.refreshHash },
      now
    );
    nextSshTimeline = updated.timeline;
    if (updated.changed) {
      atomicWriteJsonSafe(sshTimelinePath, nextSshTimeline);
    }
  }
  return {
    account,
    timeline: mergeAccountTimelines(nativeTimeline, nextSshTimeline)
  };
}

export function sshConnectionKey(host) {
  if (typeof host?.host === 'string') return JSON.stringify([host.host, host.configFile || '']);
  return typeof host === 'string' ? host.trim() : '';
}

function trimPinnedRequests(requestsObj) {
  const keys = Object.keys(requestsObj);
  if (keys.length <= MAX_PINNED_REQUESTS_PER_HOST) return false;
  const excess = keys.length - MAX_PINNED_REQUESTS_PER_HOST;
  for (let i = 0; i < excess; i++) delete requestsObj[keys[i]];
  return true;
}

export function createSshAccountStore(dataDir) {
  const resolvedDir = typeof dataDir === 'string' && dataDir.trim() ? resolve(dataDir) : '';
  const ledgerPath = resolvedDir ? join(resolvedDir, 'ssh-accounts.json') : '';
  let loaded = false;
  const hosts = Object.create(null);

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!ledgerPath) return;
    try {
      const st = lstatSync(ledgerPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 16 * 1024 * 1024) return;
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const rawHosts = parsed?.hosts && typeof parsed.hosts === 'object' && !Array.isArray(parsed.hosts) ? parsed.hosts : {};
      for (const [hostKey, entry] of Object.entries(rawHosts).slice(0, MAX_LEDGER_HOSTS)) {
        const cleanHost = sshConnectionKey(hostKey);
        if (!cleanHost || !entry || typeof entry !== 'object') continue;
        const timeline = sanitizeAccountTimeline(entry.timeline);
        const requests = Object.create(null);
        if (entry.requests && typeof entry.requests === 'object' && !Array.isArray(entry.requests)) {
          for (const [reqId, rawEmail] of Object.entries(entry.requests)) {
            const cleanEmail = normalizeEmail(rawEmail);
            if (typeof reqId === 'string' && reqId && reqId.length <= 160 && cleanEmail) {
              requests[reqId] = cleanEmail;
            }
          }
          trimPinnedRequests(requests);
        }
        hosts[cleanHost] = {
          timeline,
          requests,
          lastSwitchAtMs: Number(entry.lastSwitchAtMs) || 0,
          conflicts: Array.isArray(entry.conflicts) ? entry.conflicts.filter(c => normalizeEmail(c?.fileEmail) && normalizeEmail(c?.windowEmail) && Number.isFinite(c.fromMs)).slice(-MAX_TIMELINE_ENTRIES) : [],
          updatedAtMs: Number.isFinite(entry.updatedAtMs) ? entry.updatedAtMs : 0
        };
      }
    } catch { /* Missing or unreadable ledger starts empty. */ }
  }

  function save() {
    if (!ledgerPath) return;
    const keys = Object.keys(hosts);
    if (keys.length > MAX_LEDGER_HOSTS) {
      keys.sort((a, b) => (hosts[a]?.updatedAtMs || 0) - (hosts[b]?.updatedAtMs || 0));
      for (let i = 0; i < keys.length - MAX_LEDGER_HOSTS; i++) delete hosts[keys[i]];
    }
    atomicWriteJsonSafe(ledgerPath, { version: LEDGER_VERSION, hosts });
  }

  function timelineFor(host) {
    ensureLoaded();
    return hosts[sshConnectionKey(host)]?.timeline || [];
  }

  let attributionVersion = 0;
  return {
    observe(host, {
      remoteAccount = null,
      remoteAccountTimeline = null,
      windowEmail = '',
      windowStartedAtMs = 0,
      switchApplied = false,
      requests = null,
      now = Date.now()
    } = {}) {
      const cleanHost = sshConnectionKey(host);
      if (!cleanHost) return { email: '', timeline: [] };
      const cleanRemote = sanitizeRemoteAccount(remoteAccount);
      ensureLoaded();
      const record = hosts[cleanHost] || { timeline: [], requests: Object.create(null), conflicts: [], lastSwitchAtMs: 0, updatedAtMs: 0 };
      // A renderer that predates an applied switch can keep reporting its cached user.
      const staleWindow = record.lastSwitchAtMs && !(windowStartedAtMs > record.lastSwitchAtMs);
      const cleanWindow = switchApplied || !staleWindow ? normalizeEmail(windowEmail) : '';
      const prevTimelineJson = JSON.stringify(record.timeline);
      let changed = false;
      if (switchApplied) {
        record.lastSwitchAtMs = now;
        changed = true;
      }

      // Remember intervals where the live account disagreed with the file. A token
      // refresh can advance its mtime without changing the stale email inside it.
      let conflict = record.conflicts.at(-1);
      if (conflict && conflict.untilMs == null &&
          (switchApplied || (cleanWindow && cleanWindow !== conflict.windowEmail) ||
           (cleanRemote && cleanRemote.email !== conflict.fileEmail) || (cleanWindow && cleanWindow === cleanRemote?.email))) {
        conflict.untilMs = now;
        changed = true;
      }
      if (cleanWindow && cleanRemote && cleanRemote.email !== cleanWindow && (!conflict || conflict.untilMs != null)) {
        conflict = { fileEmail: cleanRemote.email, windowEmail: cleanWindow, fromMs: now };
        record.conflicts.push(conflict);
        record.conflicts = record.conflicts.slice(-MAX_TIMELINE_ENTRIES);
        changed = true;
      }
      const cleanRemoteTimeline = sanitizeAccountTimeline(remoteAccountTimeline).filter(entry =>
        !record.conflicts.some(c => entry.email === c.fileEmail && entry.sinceMs >= c.fromMs && (c.untilMs == null || entry.sinceMs < c.untilMs))
      );
      if (cleanRemoteTimeline.length) record.timeline = mergeAccountTimelines(record.timeline, cleanRemoteTimeline);

      const openConflict = conflict && conflict.untilMs == null;
      const useFile = cleanRemote && !(openConflict && conflict.fileEmail === cleanRemote.email);
      const observedEmail = cleanWindow || (useFile ? cleanRemote.email : '');
      if (observedEmail) {
        const corroboratedFile = useFile && cleanRemote.email === observedEmail;
        record.timeline = appendAccountToTimeline(record.timeline, {
          email: observedEmail,
          sinceMs: !switchApplied && corroboratedFile ? cleanRemote.tokenMtimeMs ?? now : now,
          refreshHash: corroboratedFile ? cleanRemote.refreshHash : ''
        }, now).timeline;
      }
      const activeEmail = record.timeline.at(-1)?.email || '';

      if (JSON.stringify(record.timeline) !== prevTimelineJson) changed = true;

      if (Array.isArray(requests) && requests.length && activeEmail) {
        const clampedNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
        const prevEntry = record.timeline.length >= 2 ? record.timeline[record.timeline.length - 2] : null;
        for (const req of requests) {
          if (req?.unattributedExternal || req?.source === 't3' || req?.source === 'orca' || req?.source === 'acp' || normalizeEmail(req?.accountEmail)) continue;
          const reqId = typeof req?.id === 'string' ? req.id.trim() : '';
          if (!reqId || reqId.length > 160 || record.requests[reqId]) continue;
          const ts = Number(req?.timestampMs);
          if (!Number.isFinite(ts) || ts <= 0) continue;
          const byTimeline = resolveAccountFromTimeline(record.timeline, ts);
          if (byTimeline) {
            record.requests[reqId] = byTimeline;
            changed = true;
          } else if (
            cleanWindow && !cleanRemote && !cleanRemoteTimeline.length &&
            clampedNow - ts >= -FUTURE_SKEW_MS &&
            clampedNow - ts <= LIVE_PIN_GRACE_MS &&
            (!prevEntry || ts > prevEntry.sinceMs)
          ) {
            // Live request observed in an SSH window that lacks a standalone token file (e.g. macOS Keychain).
            record.requests[reqId] = activeEmail;
            changed = true;
          }
        }
        if (trimPinnedRequests(record.requests)) changed = true;
      }

      if (changed) {
        attributionVersion++;
        record.updatedAtMs = Number.isFinite(now) ? Math.floor(now) : Date.now();
        hosts[cleanHost] = record;
        save();
      } else if (!hosts[cleanHost] && (record.timeline.length || Object.keys(record.requests).length)) {
        hosts[cleanHost] = record;
      }

      return {
        email: activeEmail,
        timeline: record.timeline.map(e => ({ ...e }))
      };
    },

    revision() { return attributionVersion; },

    resolveRequestEmail(host, request) {
      const explicit = normalizeEmail(request?.accountEmail);
      if (explicit) return explicit;
      if (request?.unattributedExternal || request?.source === 't3' || request?.source === 'orca' || request?.source === 'acp') return '';
      const cleanHost = sshConnectionKey(host);
      if (!cleanHost) return '';
      ensureLoaded();
      const record = hosts[cleanHost];
      const reqId = typeof request?.id === 'string' ? request.id.trim() : '';
      if (reqId && record?.requests?.[reqId]) return record.requests[reqId];
      const timeline = timelineFor(cleanHost);
      return resolveAccountFromTimeline(timeline, Number(request?.timestampMs));
    },

    accounts(host) {
      const timeline = timelineFor(host);
      const seen = new Set();
      const out = [];
      for (let i = timeline.length - 1; i >= 0; i--) {
        const email = normalizeEmail(timeline[i]?.email);
        if (email && !seen.has(email)) {
          seen.add(email);
          out.push(email);
        }
      }
      return out;
    },

    activeEmail(host) {
      const timeline = timelineFor(host);
      return timeline.length ? normalizeEmail(timeline[timeline.length - 1].email) : '';
    }
  };
}
