import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { atomicWriteFile } from './atomic-fs.mjs';
import { extractJwtEmail, extractStandaloneOAuthEnvelopeMeta, resolveStandaloneTokenPaths, sshConnectionKey } from './ssh-account.mjs';
import { appendWslEnv, isWslEnvironment, resolveWslWindowsSystemExe, wslDistroName } from './wsl.mjs';

export function clearStandaloneDictationToken(home = homedir(), remove = unlinkSync) {
  try {
    const verifiedHome = realpathSync.native(resolve(home));
    const logicalParent = join(verifiedHome, '.gemini');
    const parent = realpathSync.native(logicalParent);
    const identity = lstatSync(parent, { bigint: true });
    if (!identity.isDirectory() || !relative(parent, verifiedHome) || parent === dirname(parent)) {
      throw new Error('invalid-dictation-token-directory');
    }
    const paths = ['jetski-standalone-oauth-token', 'jetski-standalone-oauth-token-unified', 'jetski-standalone-oauth-token-unified-session']
      .map(name => join(parent, name));
    for (const path of paths) {
      let tokenStat;
      try { tokenStat = lstatSync(path); }
      catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
      if (!tokenStat.isFile() || tokenStat.isSymbolicLink() ||
          (path.endsWith('-unified-session') && tokenStat.size !== 0)) {
        throw new Error('invalid-dictation-token-file');
      }
    }
    const current = lstatSync(parent, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
        relative(parent, realpathSync.native(logicalParent))) throw new Error('dictation-token-directory-changed');
    for (const path of paths) {
      try { remove(path); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export const ACTIVE_TARGET = 'gemini:antigravity';
export const ACTIVE_USERNAME = 'antigravity';
export const ACTIVE_SERVICE = 'gemini';
export const UNIFIED_ACTIVE_TARGET = 'gemini:antigravity-unified';
export const UNIFIED_ACTIVE_USERNAME = 'antigravity-unified';
export const VAULT_SERVICE = 'agy-powertools-account';
export const SSH_VAULT_SERVICE = 'agy-powertools-ssh-account';
export const SECRET_SERVICE = 'agy-powertools-secret';

const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SSH_HOST_SCOPE_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,47}$/;
const SSH_HOST_UNSAFE_RE = /[\x00-\x20\x7f`'"\\;$|&<>]/;
const SSH_ENVELOPE_TARGET_RE = /^agy-powertools:(?:wsl:[^:]+:)?ssh:/;
const MAX_PROTECTED_SSH_ENVELOPE_BYTES = 256 * 1024;
const SECRET_HASH_RE = /^[a-f0-9]{16,64}$/;
const SECRET_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAC_UNAVAILABLE_RE = /-25308|-25293|interaction not allowed|keychain.*locked/i;
const LINUX_UNAVAILABLE_RE = /cannot autolaunch d-bus|org\.freedesktop\.secrets|no such interface|cannot connect to|dbus|keyring.*locked|serviceunknown/i;
const CRED_EMAIL_RE = /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/;
const REFRESH_HASH_RE = /^[a-f0-9]{12}$/;
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_UNWRAP_DEPTH = 2;
const LINUX_SECRET_LOOKUP_SCRIPT = `import sys

try:
    import gi
    gi.require_version("Secret", "1")
    from gi.repository import Secret
except Exception:
    sys.exit(4)

service = sys.argv[1]
account = sys.argv[2]
exists_only = len(sys.argv) > 3 and sys.argv[3] == "--exists"

def read_secret(item):
    try:
        sec = item.get_secret()
        if sec is None:
            item.load_secret_sync(None)
            sec = item.get_secret()
        return sec
    except Exception:
        return None

sec = None
found = False
try:
    svc = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION, None)
    sec = svc.lookup_sync(None, {"service": service, "username": account}, None)
    if sec is not None:
        found = True
except Exception:
    sec = None

if sec is None:
    collection_found = False
    try:
        svc = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION | Secret.ServiceFlags.LOAD_COLLECTIONS, None)
    except Exception:
        if found:
            sys.exit(4)
        sys.exit(3)
    for coll in svc.get_collections():
        try:
            if coll.get_locked():
                continue
            for candidate in coll.get_items():
                attrs = candidate.get_attributes() or {}
                if attrs.get("service") == service and attrs.get("username") == account:
                    found = True
                    collection_found = True
                    sec = read_secret(candidate)
                    break
        except Exception:
            continue
        if collection_found:
            break

if not found:
    sys.exit(3)
if sec is None:
    sys.exit(4)

try:
    val = sec.get()
    if val is None:
        sys.exit(4)
    if isinstance(val, str):
        raw = val.encode("utf-8")
    else:
        raw = bytes(val)
except Exception:
    sys.exit(4)

if not raw:
    sys.exit(4)
if exists_only:
    sys.exit(0)
sys.stdout.buffer.write(raw)
`;

function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  return CRED_EMAIL_RE.test(value) ? value : '';
}

function normalizeRefreshHash(value) {
  const clean = String(value || '').trim().toLowerCase();
  return REFRESH_HASH_RE.test(clean) ? clean : '';
}

function hashSecretLower(secret) {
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

function extractCredentialMetaInternal(bufferOrText, depth = 0, outerEmail = '') {
  if (!bufferOrText || depth > MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
  try {
    const text = Buffer.isBuffer(bufferOrText) ? bufferOrText.toString('utf8') : String(bufferOrText);
    const trimmed = text.trim();
    if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
      if (depth >= MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
      const decoded = decodeStrictBase64(trimmed.slice(GO_KEYRING_B64_PREFIX.length));
      if (!decoded) return { email: '', refreshHash: '' };
      try {
        return extractCredentialMetaInternal(decoded, depth + 1, outerEmail);
      } finally {
        decoded.fill(0);
      }
    }
    if (!trimmed.startsWith('{')) return { email: '', refreshHash: '' };
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const direct = normalizeEmail(parsed.id_token_email);
      const jwtEmail = extractJwtEmail(parsed.id_token);
      const tokenJwtEmail = extractJwtEmail(parsed.token?.id_token);
      let emailConflict = [jwtEmail, tokenJwtEmail].some(claim => claim &&
        ((direct && claim !== direct) || (outerEmail && claim !== outerEmail)));
      let email = direct;
      let emailSource;
      if (!email && (parsed.id_token_email == null || (typeof parsed.id_token_email === 'string' && !parsed.id_token_email.trim()))) {
        email = parsed.id_token == null ? tokenJwtEmail : jwtEmail;
        if (email) emailSource = 'unverified-jwt';
      }
      let refreshHash = hashSecretLower(
        (parsed.token && typeof parsed.token === 'object' ? parsed.token.refresh_token : '') ||
        (typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '')
      );
      if (typeof parsed.token === 'string' && parsed.token && depth < MAX_UNWRAP_DEPTH) {
        const inner = decodeStrictBase64(parsed.token);
        if (inner) {
          try {
            const nested = extractCredentialMetaInternal(inner, depth + 1, outerEmail || direct);
            emailConflict ||= nested.emailConflict === true;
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
      if (emailConflict) return { email: '', refreshHash, emailConflict: true };
      return { email, refreshHash, ...(emailSource ? { emailSource } : {}) };
    }
  } catch {}
  return { email: '', refreshHash: '' };
}

export function extractCredentialMeta(bufferOrText) {
  return extractCredentialMetaInternal(bufferOrText, 0);
}

export function extractCredentialEmail(bufferOrText) {
  return extractCredentialMetaInternal(bufferOrText, 0).email;
}

export function extractCredentialRefreshHash(bufferOrText) {
  return extractCredentialMetaInternal(bufferOrText, 0).refreshHash;
}

function mismatchResult(actualEmail, expectedEmail) {
  return {
    ok: false,
    mismatch: true,
    actualEmail,
    expectedEmail,
    error: !expectedEmail ? '凭据所属账号不一致，已跳过写入' : actualEmail
      ? `当前系统凭据属于 ${actualEmail}，与目标账号 ${expectedEmail} 不一致，已跳过写入以防凭据串号`
      : `无法确认当前系统凭据属于目标账号 ${expectedEmail}，已跳过写入以防凭据串号`
  };
}

export function vaultTargetFor(accountId, { wslDistro = '' } = {}) {
  const id = String(accountId || '').trim();
  if (!ACCOUNT_ID_RE.test(id)) throw new Error('账号标识无效');
  const distro = String(wslDistro || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  return distro ? `agy-powertools:wsl:${distro}:account:${id}` : `agy-powertools:account:${id}`;
}

export function sshHostScope(host) {
  const label = host?.host ?? host;
  if (typeof label !== 'string') throw new Error('无效的 SSH 主机标识');
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > 255 || trimmed.startsWith('-') || SSH_HOST_UNSAFE_RE.test(trimmed)) {
    throw new Error('无效的 SSH 主机标识');
  }
  const slug = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.-]+/, '_')
    .slice(0, 32) || 'host';
  const digest = createHash('sha256').update(sshConnectionKey(host), 'utf8').digest('hex').slice(0, typeof host === 'string' ? 8 : 15);
  return `${slug}-${digest}`;
}

export function sshVaultTargetFor(host, accountId, { wslDistro = '' } = {}) {
  const id = String(accountId || '').trim();
  if (!ACCOUNT_ID_RE.test(id)) throw new Error('账号标识无效');
  const scope = sshHostScope(host);
  const distro = String(wslDistro || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  return distro ? `agy-powertools:wsl:${distro}:ssh:${scope}:account:${id}` : `agy-powertools:ssh:${scope}:account:${id}`;
}

export function secretTargetFor(scopeKey, { wslDistro = '' } = {}) {
  const raw = typeof scopeKey === 'string' ? scopeKey.trim() : '';
  if (!raw || raw.length > 256 || SECRET_CONTROL_RE.test(raw)) throw new Error('凭据标识无效');
  if (/^webdav-password:[0-9a-f]{64}$/.test(raw)) return `agy-powertools-webdav:${raw.slice('webdav-password:'.length)}`;
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
  const distro = String(wslDistro || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  return distro ? `${SECRET_SERVICE}:wsl:${distro}:${digest}` : `${SECRET_SERVICE}:${digest}`;
}

function splitPosixTarget(target) {
  if (target === ACTIVE_TARGET) return { service: ACTIVE_SERVICE, account: ACTIVE_USERNAME };
  if (target === UNIFIED_ACTIVE_TARGET) return { service: ACTIVE_SERVICE, account: UNIFIED_ACTIVE_USERNAME };
  const prefix = 'agy-powertools:account:';
  if (target.startsWith(prefix)) {
    const account = target.slice(prefix.length);
    if (!ACCOUNT_ID_RE.test(account)) throw new Error('账号标识无效');
    return { service: VAULT_SERVICE, account };
  }
  const sshPrefix = 'agy-powertools:ssh:';
  if (target.startsWith(sshPrefix)) {
    const rest = target.slice(sshPrefix.length);
    const sep = rest.indexOf(':account:');
    if (sep <= 0) throw new Error('不支持的凭据目标');
    const hostScope = rest.slice(0, sep);
    const accountId = rest.slice(sep + ':account:'.length);
    if (!SSH_HOST_SCOPE_RE.test(hostScope) || hostScope.includes('..') || !ACCOUNT_ID_RE.test(accountId)) {
      throw new Error('凭据标识无效');
    }
    return { service: SSH_VAULT_SERVICE, account: `${hostScope}:${accountId}` };
  }
  const webdavPrefix = 'agy-powertools-webdav:';
  if (target.startsWith(webdavPrefix) && /^[0-9a-f]{64}$/.test(target.slice(webdavPrefix.length))) {
    return { service: 'agy-powertools-webdav', account: target.slice(webdavPrefix.length) };
  }
  const secretPrefix = `${SECRET_SERVICE}:`;
  if (target.startsWith(secretPrefix)) {
    const account = target.slice(secretPrefix.length);
    if (!SECRET_HASH_RE.test(account)) throw new Error('凭据标识无效');
    return { service: SECRET_SERVICE, account };
  }
  throw new Error('不支持的凭据目标');
}

function tokenUsesUnifiedSlot(buffer) {
  return tokenUsesUnifiedSlotAtDepth(buffer, 0);
}

function tokenUsesUnifiedSlotAtDepth(buffer, depth) {
  let decoded = null;
  try {
    if (!buffer || depth > MAX_UNWRAP_DEPTH) return false;
    const text = buffer.toString('utf8').trim();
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

function shortHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 12).toUpperCase();
}

const WIN32_POLICY_REASON = 'constrained-language';
const WIN32_POLICY_ERROR = 'Windows PowerShell 受限语言模式（ConstrainedLanguage）或应用控制策略阻止了凭据库所需的操作。请联系系统管理员，确认组织是否允许 Powertools 使用 Windows 凭据管理器和 DPAPI。';
const WIN32_DPAPI_ERROR = 'Windows DPAPI credential envelope operation failed';
const WIN32_POLICY_ERROR_ID = '(?:CannotDefineNewType|CannotDefineNewTypeConstrainedLanguage|MethodInvocationNotSupportedInConstrainedLanguage|PropertySetterNotSupportedInConstrainedLanguage)';
const WIN32_POLICY_STDERR_RE = new RegExp(
  String.raw`^\s*\+\s*FullyQualifiedErrorId\s*:\s*${WIN32_POLICY_ERROR_ID}\b|^\s*(?:Add-Type\s*:\s*)?Definition of new types is not supported in this language mode\b|^\s*Add-Type\s*:[^\r\n]*\bConstrainedLanguage\b`,
  'im'
);
const WIN32_ADD_TYPE_DENIED_RE = /^\s*\+\s*CategoryInfo\s*:\s*PermissionDenied\s*:[^\r\n]*\[Add-Type\]/im;
const WIN32_NATIVE_ERROR_RE = /^(?:read|write|delete) failed: \d{1,10}$/;

const WIN32_POLICY_CHECK = `
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -eq 'ConstrainedLanguage') {
  Write-Output '{"ok":false,"reason":"${WIN32_POLICY_REASON}"}'
  exit 1
}
`;

const WIN32_SCRIPT = `${WIN32_POLICY_CHECK}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -ReferencedAssemblies System.Web.Extensions.dll -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Web.Script.Serialization;

public static class AgyWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, int reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW([In] ref CREDENTIAL userCredential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredDeleteW(string target, uint type, int flags);

  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);

  // Keep the managed-to-unmanaged copy inside C# for Windows PowerShell under Electron Node.
  public static void CopyToCredentialBlob(byte[] bytes, IntPtr destination, int size) {
    Marshal.Copy(bytes, 0, destination, size);
  }

  public static string ShortHash(byte[] bytes) {
    using (var sha = SHA256.Create()) {
      return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").Substring(0, 12);
    }
  }

  private static Dictionary<string, object> ParseObject(string text) {
    if (string.IsNullOrEmpty(text)) return null;
    string trimmed = text.Trim();
    if (!trimmed.StartsWith("{", StringComparison.Ordinal)) return null;
    return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(trimmed);
  }

  private static bool IsSafeEmail(string value) {
    if (string.IsNullOrEmpty(value) || value.Length > 254) return false;
    int at = value.IndexOf('@');
    if (at <= 0 || at != value.LastIndexOf('@')) return false;
    int dot = value.IndexOf('.', at + 2);
    if (dot < 0 || dot >= value.Length - 1) return false;
    for (int i = 0; i < value.Length; i++) {
      char ch = value[i];
      if (ch <= 32 || ch >= 127 || ch == '"' || ch == '\\\\') return false;
    }
    return true;
  }

  private const string GoKeyringB64Prefix = "go-keyring-base64:";

  private static bool IsUnifiedDepth(string text, int depth) {
    if (string.IsNullOrEmpty(text) || depth > 2) return false;
    string trimmed = text.Trim();
    if (trimmed.StartsWith(GoKeyringB64Prefix, StringComparison.Ordinal)) {
      if (depth >= 2) return false;
      string encoded = System.Text.RegularExpressions.Regex.Replace(trimmed.Substring(GoKeyringB64Prefix.Length), @"\\s+", "");
      if (string.IsNullOrEmpty(encoded) || !System.Text.RegularExpressions.Regex.IsMatch(encoded, @"\\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\\z")) return false;
      byte[] decoded = null;
      try {
        decoded = Convert.FromBase64String(encoded);
        return decoded.Length > 0 && IsUnifiedDepth(System.Text.Encoding.UTF8.GetString(decoded), depth + 1);
      } catch { return false; }
      finally { if (decoded != null) Array.Clear(decoded, 0, decoded.Length); }
    }
    var data = ParseObject(trimmed);
    object unified;
    return data != null && data.TryGetValue("unified", out unified) && unified is bool && (bool)unified;
  }

  public static bool IsUnified(byte[] bytes) {
    if (bytes == null || bytes.Length == 0) return false;
    try { return IsUnifiedDepth(System.Text.Encoding.UTF8.GetString(bytes), 0); }
    catch { return false; }
  }

  private static string HashSecretLower(string secret) {
    if (string.IsNullOrEmpty(secret)) return "";
    string trimmed = secret.Trim();
    if (trimmed.Length == 0) return "";
    byte[] buf = System.Text.Encoding.UTF8.GetBytes(trimmed);
    try {
      using (var sha = SHA256.Create()) {
        return BitConverter.ToString(sha.ComputeHash(buf)).Replace("-", "").Substring(0, 12).ToLowerInvariant();
      }
    } finally {
      Array.Clear(buf, 0, buf.Length);
    }
  }

  private static byte[] DecodeJwtPart(string part) {
    if (!System.Text.RegularExpressions.Regex.IsMatch(part, @"\\A[A-Za-z0-9_-]+\\z") || part.Length % 4 == 1) throw new FormatException();
    byte[] bytes = Convert.FromBase64String(part.Replace('-', '+').Replace('_', '/').PadRight((part.Length + 3) / 4 * 4, '='));
    if (Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_') == part) return bytes;
    Array.Clear(bytes, 0, bytes.Length);
    throw new FormatException();
  }

  private static string ExtractJwtEmail(string token) {
    if (string.IsNullOrEmpty(token) || token.Length > 16384) return "";
    string[] parts = token.Split('.');
    if (parts.Length != 3) return "";
    byte[][] bytes = new byte[3][];
    try {
      for (int i = 0; i < 3; i++) bytes[i] = DecodeJwtPart(parts[i]);
      var utf8 = new System.Text.UTF8Encoding(false, true);
      var header = ParseObject(utf8.GetString(bytes[0]));
      var payload = ParseObject(utf8.GetString(bytes[1]));
      object value;
      if (header == null || !header.TryGetValue("alg", out value) || string.IsNullOrEmpty(value as string) ||
          string.Equals(value as string, "none", StringComparison.OrdinalIgnoreCase)) return "";
      if (payload == null || !payload.TryGetValue("email", out value)) return "";
      string email = value as string;
      if (string.IsNullOrEmpty(email) || email.Length > 254 || email.IndexOf('@') > 64 ||
          !System.Text.RegularExpressions.Regex.IsMatch(email, @"\\A[A-Za-z0-9_+%-]+(?:\\.[A-Za-z0-9_+%-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+[A-Za-z]{2,63}\\z")) return "";
      return email.ToLowerInvariant();
    } catch { return ""; }
    finally { foreach (byte[] part in bytes) if (part != null) Array.Clear(part, 0, part.Length); }
  }

  private static string ExtractEmailDepth(string text, int depth, string outerEmail, out bool unverified, out bool emailConflict) {
    unverified = false;
    emailConflict = false;
    if (string.IsNullOrEmpty(text) || depth > 2) return "";
    string trimmed = text.Trim();
    if (trimmed.StartsWith(GoKeyringB64Prefix, StringComparison.Ordinal)) {
      if (depth >= 2) return "";
      string b64 = trimmed.Substring(GoKeyringB64Prefix.Length).Trim();
      if (string.IsNullOrEmpty(b64)) return "";
      byte[] decoded = Convert.FromBase64String(b64);
      try {
        if (decoded.Length == 0) return "";
        return ExtractEmailDepth(System.Text.Encoding.UTF8.GetString(decoded), depth + 1, outerEmail, out unverified, out emailConflict);
      } finally {
        Array.Clear(decoded, 0, decoded.Length);
      }
    }
    var data = ParseObject(trimmed);
    if (data == null) return "";
    object emailField, jwt, token, nestedJwt = null;
    data.TryGetValue("id_token_email", out emailField);
    data.TryGetValue("id_token", out jwt);
    data.TryGetValue("token", out token);
    string direct = (emailField as string ?? "").Trim().ToLowerInvariant();
    if (!IsSafeEmail(direct)) direct = "";
    var nested = token as Dictionary<string, object>;
    if (nested != null) nested.TryGetValue("id_token", out nestedJwt);
    string jwtEmail = ExtractJwtEmail(jwt as string);
    string tokenJwtEmail = ExtractJwtEmail(nestedJwt as string);
    foreach (string claim in new[] { jwtEmail, tokenJwtEmail }) {
      if (claim.Length > 0 && ((direct.Length > 0 && claim != direct) || (outerEmail.Length > 0 && claim != outerEmail))) {
        emailConflict = true;
        return "";
      }
    }
    string email = direct;
    if (email.Length == 0 && (emailField == null || (emailField is string && string.IsNullOrWhiteSpace((string)emailField)))) {
      email = jwt == null ? tokenJwtEmail : jwtEmail;
      unverified = email.Length > 0;
    }
    if (depth < 2) {
      string b64 = (token as string ?? "").Trim();
      if (!string.IsNullOrEmpty(b64)) {
        byte[] inner = null;
        try {
          inner = Convert.FromBase64String(b64);
          if (inner.Length > 0) {
            bool nestedUnverified;
            string innerEmail = ExtractEmailDepth(System.Text.Encoding.UTF8.GetString(inner), depth + 1,
              outerEmail.Length > 0 ? outerEmail : direct, out nestedUnverified, out emailConflict);
            if (emailConflict) return "";
            if (email.Length == 0) { email = innerEmail; unverified = nestedUnverified; }
          }
        } catch {} finally {
          if (inner != null) Array.Clear(inner, 0, inner.Length);
        }
      }
    }
    return email;
  }

  private static string ExtractRefreshHashDepth(string text, int depth) {
    if (string.IsNullOrEmpty(text) || depth > 2) return "";
    string trimmed = text.Trim();
    if (trimmed.StartsWith(GoKeyringB64Prefix, StringComparison.Ordinal)) {
      if (depth >= 2) return "";
      string b64 = trimmed.Substring(GoKeyringB64Prefix.Length).Trim();
      if (string.IsNullOrEmpty(b64)) return "";
      byte[] decoded = Convert.FromBase64String(b64);
      try {
        if (decoded.Length == 0) return "";
        return ExtractRefreshHashDepth(System.Text.Encoding.UTF8.GetString(decoded), depth + 1);
      } finally {
        Array.Clear(decoded, 0, decoded.Length);
      }
    }
    var data = ParseObject(trimmed);
    if (data == null) return "";
    object field;
    if (data.TryGetValue("token", out field)) {
      var tokenObj = field as Dictionary<string, object>;
      object rtField;
      if (tokenObj != null && tokenObj.TryGetValue("refresh_token", out rtField)) {
        string rt = rtField as string;
        if (!string.IsNullOrEmpty(rt)) return HashSecretLower(rt);
      }
    }
    if (data.TryGetValue("refresh_token", out field)) {
      string rt = field as string;
      if (!string.IsNullOrEmpty(rt)) return HashSecretLower(rt);
    }
    if (depth < 2 && data.TryGetValue("token", out field)) {
      string b64 = (field as string ?? "").Trim();
      if (!string.IsNullOrEmpty(b64)) {
        byte[] inner = Convert.FromBase64String(b64);
        try {
          if (inner.Length > 0) {
            return ExtractRefreshHashDepth(System.Text.Encoding.UTF8.GetString(inner), depth + 1);
          }
        } finally {
          Array.Clear(inner, 0, inner.Length);
        }
      }
    }
    return "";
  }

  public static string ExtractEmail(byte[] bytes, out bool unverified, out bool emailConflict) {
    unverified = false;
    emailConflict = false;
    if (bytes == null || bytes.Length == 0) return "";
    try {
      return ExtractEmailDepth(System.Text.Encoding.UTF8.GetString(bytes), 0, "", out unverified, out emailConflict);
    } catch {}
    return "";
  }

  public static string ExtractRefreshHash(byte[] bytes) {
    if (bytes == null || bytes.Length == 0) return "";
    try {
      return ExtractRefreshHashDepth(System.Text.Encoding.UTF8.GetString(bytes), 0);
    } catch {}
    return "";
  }
}
"@
$op = $env:AGY_CRED_OP
$src = $env:AGY_CRED_SRC
$dst = $env:AGY_CRED_DST
$dstUser = $env:AGY_CRED_USER
$expectedEmail = if ([string]::IsNullOrEmpty($env:AGY_CRED_EXPECTED_EMAIL)) { '' } else { $env:AGY_CRED_EXPECTED_EMAIL.Trim().ToLowerInvariant() }
$expectedHash = if ([string]::IsNullOrEmpty($env:AGY_CRED_EXPECTED_HASH)) { '' } else { $env:AGY_CRED_EXPECTED_HASH.Trim().ToUpperInvariant() }
function Inspect-Credential($target) {
  $ptr = [IntPtr]::Zero
  if ([AgyWinCred]::CredReadW($target, 1, 0, [ref]$ptr)) {
    [byte[]]$bytes = $null
    try {
      $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type][AgyWinCred+CREDENTIAL])
      $size = [int]$c.CredentialBlobSize
      $bytes = New-Object byte[] $size
      if ($size -gt 0 -and $c.CredentialBlob -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $size)
      }
      $hash = [AgyWinCred]::ShortHash($bytes)
      $unverified = $false
      $emailConflict = $false
      $email = [AgyWinCred]::ExtractEmail($bytes, [ref]$unverified, [ref]$emailConflict)
      $refreshHash = [AgyWinCred]::ExtractRefreshHash($bytes)
      $unified = [AgyWinCred]::IsUnified($bytes)
      return @{ ok = $true; exists = $true; bytes = $size; hash = $hash; email = $email; emailSource = $(if ($unverified -and -not $emailConflict) { 'unverified-jwt' }); emailConflict = $emailConflict; refreshHash = $refreshHash; unified = $unified }
    } finally {
      if ($bytes -ne $null) { [Array]::Clear($bytes, 0, $bytes.Length) }
      [AgyWinCred]::CredFree($ptr)
    }
  } else {
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -eq 1168) {
      return @{ ok = $true; exists = $false; hash = '' }
    } else {
      return @{ ok = $false; error = ('read failed: ' + $err) }
    }
  }
}
if ($op -eq 'has' -or $op -eq 'inspect') {
  $item = Inspect-Credential $src
  Write-Output (ConvertTo-Json -InputObject $item -Compress)
  if (-not $item.ok) { exit 1 }
} elseif ($op -eq 'inspect-many') {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  $targets = ConvertFrom-Json ([Console]::In.ReadToEnd())
  $items = @($targets | ForEach-Object { Inspect-Credential ([string]$_) })
  Write-Output (ConvertTo-Json -InputObject @{ ok = $true; items = $items } -Compress -Depth 4)
} elseif ($op -eq 'copy') {
  $ptr = [IntPtr]::Zero
  if (-not [AgyWinCred]::CredReadW($src, 1, 0, [ref]$ptr)) {
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    Write-Output ('{"ok":false,"error":"read failed: ' + $err + '"}')
    exit 1
  }
  $blobCopy = [IntPtr]::Zero
  [byte[]]$bytes = $null
  try {
    $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type][AgyWinCred+CREDENTIAL])
    $size = [int]$c.CredentialBlobSize
    $bytes = New-Object byte[] $size
    if ($size -gt 0 -and $c.CredentialBlob -ne [IntPtr]::Zero) {
      [System.Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $size)
    }
    $unverified = $false
    $emailConflict = $false
    $email = [AgyWinCred]::ExtractEmail($bytes, [ref]$unverified, [ref]$emailConflict)
    $refreshHash = [AgyWinCred]::ExtractRefreshHash($bytes)
    if ($emailConflict -or (-not [string]::IsNullOrEmpty($expectedEmail) -and $email -ne $expectedEmail)) {
      Write-Output ('{"ok":false,"mismatch":true,"actualEmail":"' + $email + '","expectedEmail":"' + $expectedEmail + '","error":"credential email mismatch"}')
      exit 1
    }
    $hash = [AgyWinCred]::ShortHash($bytes)
    if (-not [string]::IsNullOrEmpty($expectedHash) -and $hash -ne $expectedHash) {
      Write-Output '{"ok":false,"error":"credential changed since inspection"}'
      exit 1
    }
    if ($size -gt 0) {
      $blobCopy = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
      [AgyWinCred]::CopyToCredentialBlob($bytes, $blobCopy, $size)
    }
    $next = New-Object AgyWinCred+CREDENTIAL
    $next.Flags = 0
    $next.Type = 1
    $next.TargetName = $dst
    $next.Comment = $c.Comment
    $next.CredentialBlobSize = [uint32]$size
    $next.CredentialBlob = $blobCopy
    $next.Persist = if ($c.Persist -ne 0) { $c.Persist } else { 2 }
    $next.AttributeCount = 0
    $next.Attributes = [IntPtr]::Zero
    $next.TargetAlias = $null
    $next.UserName = if ([string]::IsNullOrEmpty($dstUser)) { $c.UserName } else { $dstUser }
    if (-not [AgyWinCred]::CredWriteW([ref]$next, 0)) {
      $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      Write-Output ('{"ok":false,"error":"write failed: ' + $err + '"}')
      exit 1
    }
    $emailPart = if ([string]::IsNullOrEmpty($email)) { '' } else { ',"email":"' + $email + '"' }
    $refreshPart = if ([string]::IsNullOrEmpty($refreshHash)) { '' } else { ',"refreshHash":"' + $refreshHash + '"' }
    Write-Output ('{"ok":true,"bytes":' + $size + ',"hash":"' + $hash + '"' + $emailPart + $refreshPart + '}')
  } finally {
    if ($bytes -ne $null) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($blobCopy -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blobCopy) }
    if ($ptr -ne [IntPtr]::Zero) { [AgyWinCred]::CredFree($ptr) }
  }
} elseif ($op -eq 'probe') {
  Write-Output '{"ok":true}'
} elseif ($op -eq 'read') {
  $ptr = [IntPtr]::Zero
  if ([AgyWinCred]::CredReadW($src, 1, 0, [ref]$ptr)) {
    [byte[]]$bytes = $null
    try {
      $c = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type][AgyWinCred+CREDENTIAL])
      $size = [int]$c.CredentialBlobSize
      $bytes = New-Object byte[] $size
      if ($size -gt 0 -and $c.CredentialBlob -ne [IntPtr]::Zero) {
        [System.Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $size)
      }
      $hash = [AgyWinCred]::ShortHash($bytes)
      $b64 = [Convert]::ToBase64String($bytes)
      Write-Output ('{"ok":true,"exists":true,"bytes":' + $size + ',"hash":"' + $hash + '","data":"' + $b64 + '"}')
    } finally {
      if ($bytes -ne $null) { [Array]::Clear($bytes, 0, $bytes.Length) }
      if ($ptr -ne [IntPtr]::Zero) { [AgyWinCred]::CredFree($ptr) }
    }
  } else {
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -eq 1168) {
      Write-Output '{"ok":true,"exists":false,"hash":"","data":""}'
    } else {
      Write-Output ('{"ok":false,"error":"read failed: ' + $err + '"}')
      exit 1
    }
  }
} elseif ($op -eq 'write') {
  $raw = [Console]::In.ReadToEnd().Trim()
  if ([string]::IsNullOrEmpty($raw)) {
    Write-Output '{"ok":false,"error":"empty payload"}'
    exit 1
  }
  [byte[]]$bytes = $null
  $blobCopy = [IntPtr]::Zero
  try {
    $bytes = [Convert]::FromBase64String($raw)
    $size = $bytes.Length
    if ($size -gt 0) {
      $blobCopy = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)
      [AgyWinCred]::CopyToCredentialBlob($bytes, $blobCopy, $size)
    }
    $hash = [AgyWinCred]::ShortHash($bytes)
    $next = New-Object AgyWinCred+CREDENTIAL
    $next.Flags = 0
    $next.Type = 1
    $next.TargetName = $dst
    $next.Comment = if ($dst.StartsWith('agy-powertools-secret:')) { 'Agy Powertools secret' } elseif ($dst.Contains(':ssh:')) { 'Agy Powertools SSH account backup' } else { 'Agy Powertools WSL account backup' }
    $next.CredentialBlobSize = [uint32]$size
    $next.CredentialBlob = $blobCopy
    $next.Persist = 2
    $next.AttributeCount = 0
    $next.Attributes = [IntPtr]::Zero
    $next.TargetAlias = $null
    $next.UserName = if ([string]::IsNullOrEmpty($dstUser)) { 'antigravity' } else { $dstUser }
    if (-not [AgyWinCred]::CredWriteW([ref]$next, 0)) {
      $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      Write-Output ('{"ok":false,"error":"write failed: ' + $err + '"}')
      exit 1
    }
    Write-Output ('{"ok":true,"bytes":' + $size + ',"hash":"' + $hash + '"}')
  } finally {
    if ($bytes -ne $null) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($blobCopy -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blobCopy) }
  }
} elseif ($op -eq 'remove') {
  $ok = [AgyWinCred]::CredDeleteW($src, 1, 0)
  if (-not $ok) {
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -ne 1168) {
      Write-Output ('{"ok":false,"error":"delete failed: ' + $err + '"}')
      exit 1
    }
  }
  Write-Output '{"ok":true}'
} else {
  Write-Output '{"ok":false,"error":"unknown op"}'
  exit 1
}
`;

const WIN32_PROTECTED_ENVELOPE_SCRIPT = `${WIN32_POLICY_CHECK}
$inputBytes = $null
$outputBytes = $null
try {
  Add-Type -AssemblyName System.Security
  $inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
  $entropy = [Text.Encoding]::UTF8.GetBytes($env:AGY_CRED_SRC)
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($env:AGY_CRED_OP -eq 'protect-envelope') {
    $outputBytes = [Security.Cryptography.ProtectedData]::Protect($inputBytes, $entropy, $scope)
  } else {
    $outputBytes = [Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $entropy, $scope)
  }
  Write-Output ('{"ok":true,"data":"' + [Convert]::ToBase64String($outputBytes) + '"}')
} catch {
  if ($_.FullyQualifiedErrorId -match '^${WIN32_POLICY_ERROR_ID}(,|$)' -or
      ($_.CategoryInfo.Category -eq 'PermissionDenied' -and $_.CategoryInfo.Activity -eq 'Add-Type')) {
    Write-Output '{"ok":false,"reason":"${WIN32_POLICY_REASON}"}'
  } else {
    Write-Output '{"ok":false,"error":"${WIN32_DPAPI_ERROR}"}'
  }
  exit 1
} finally {
  if ($null -ne $inputBytes) { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }
  if ($null -ne $outputBytes) { [Array]::Clear($outputBytes, 0, $outputBytes.Length) }
}
`;

function atomicWriteSecure(filePath, buffer) {
  atomicWriteFile(filePath, buffer, { mode: 0o600, dirMode: 0o700 });
}

export function buildMacKeychainReadScript({ service, account }) {
  return [
    "ObjC.import('Foundation');",
    "ObjC.import('Security');",
    "ObjC.import('stdlib');",
    "let step = 'init';",
    'try {',
    "  if (typeof ObjC.bindFunction === 'function') {",
    "    ObjC.bindFunction('SecKeychainSetUserInteractionAllowed', ['int', ['bool']]);",
    "    ObjC.bindFunction('SecItemCopyMatching', ['int', ['id', 'id*']]);",
    '  }',
    "  if (typeof $.SecKeychainSetUserInteractionAllowed === 'function') $.SecKeychainSetUserInteractionAllowed(false);",
    "  const isRef = v => Boolean(v) && (Object.prototype.toString.call(v) === '[object Ref]' || String(v) === '[object Ref]');",
    "  const toObj = v => (isRef(v) && typeof ObjC.castRefToObject === 'function' ? ObjC.castRefToObject(v) : v);",
    `  const service = $(${JSON.stringify(String(service || ''))});`,
    `  const account = $(${JSON.stringify(String(account || ''))});`,
    "  const kClass = toObj($.kSecClass) || $('class');",
    "  const kGenp = toObj($.kSecClassGenericPassword) || $('genp');",
    "  const kSvc = toObj($.kSecAttrService) || $('svce');",
    "  const kAcct = toObj($.kSecAttrAccount) || $('acct');",
    "  const kRetData = toObj($.kSecReturnData) || $('r_Data');",
    "  const kMatchLimit = toObj($.kSecMatchLimit) || $('m_Limit');",
    "  const kMatchOne = toObj($.kSecMatchLimitOne) || $('m_LimitOne');",
    '  const query = $.NSMutableDictionary.alloc.init;',
    '  query.setObjectForKey(kGenp, kClass);',
    '  query.setObjectForKey(service, kSvc);',
    '  query.setObjectForKey(account, kAcct);',
    '  query.setObjectForKey($.NSNumber.numberWithBool(true), kRetData);',
    '  query.setObjectForKey(kMatchOne, kMatchLimit);',
    "  step = 'copy-matching';",
    '  const outRef = Ref();',
    '  const status = $.SecItemCopyMatching(query, outRef);',
    '  if (status !== 0) { console.log(step + " OSStatus " + status); $.exit(1); }',
    '  const dataObj = toObj(outRef[0]);',
    '  if (!dataObj || (typeof dataObj.isNil === \'function\' && dataObj.isNil())) { console.log("empty data"); $.exit(1); }',
    '  const b64 = ObjC.unwrap(dataObj.base64EncodedStringWithOptions(0));',
    '  const outData = $(b64 + "\\n").dataUsingEncoding($.NSUTF8StringEncoding);',
    '  $.NSFileHandle.fileHandleWithStandardOutput.writeData(outData);',
    '} catch (e) {',
    '  console.log(step + " exception: " + e);',
    '  $.exit(1);',
    '}'
  ].join('\n') + '\n';
}

export function buildMacKeychainWriteScript({ service, account, dataBase64 }) {
  return [
    "ObjC.import('Foundation');",
    "ObjC.import('Security');",
    "ObjC.import('stdlib');",
    "let step = 'init';",
    'try {',
    "  if (typeof ObjC.bindFunction === 'function') {",
    "    ObjC.bindFunction('SecItemUpdate', ['int', ['id', 'id']]);",
    "    ObjC.bindFunction('SecItemAdd', ['int', ['id', 'void*']]);",
    "    ObjC.bindFunction('SecTrustedApplicationCreateFromPath', ['int', ['string', 'id*']]);",
    "    ObjC.bindFunction('SecAccessCreate', ['int', ['id', 'id', 'id*']]);",
    "    ObjC.bindFunction('SecAccessCopyMatchingACLList', ['id', ['id', 'id']]);",
    "    ObjC.bindFunction('SecACLSetContents', ['int', ['id', 'void*', 'id', 'int']]);",
    "    ObjC.bindFunction('SecACLCreateWithSimpleContents', ['int', ['id', 'void*', 'id', 'int', 'id*']]);",
    "    ObjC.bindFunction('SecACLUpdateAuthorizations', ['int', ['id', 'id']]);",
    "    ObjC.bindFunction('SecCopyErrorMessageString', ['id', ['int', 'void*']]);",
    '  }',
    "  const isRef = v => Boolean(v) && (Object.prototype.toString.call(v) === '[object Ref]' || String(v) === '[object Ref]');",
    "  const toObj = v => (isRef(v) && typeof ObjC.castRefToObject === 'function' ? ObjC.castRefToObject(v) : v);",
    `  const service = $(${JSON.stringify(String(service || ''))});`,
    `  const account = $(${JSON.stringify(String(account || ''))});`,
    `  const data = $.NSData.alloc.initWithBase64EncodedStringOptions($(${JSON.stringify(String(dataBase64 || ''))}), 0);`,
    '  if (!data || data.isNil()) { console.log("invalid base64 payload"); $.exit(1); }',
    "  step = 'constants';",
    "  const kClass = toObj($.kSecClass) || $('class');",
    "  const kGenp = toObj($.kSecClassGenericPassword) || $('genp');",
    "  const kSvc = toObj($.kSecAttrService) || $('svce');",
    "  const kAcct = toObj($.kSecAttrAccount) || $('acct');",
    "  const kVal = toObj($.kSecValueData) || $('v_Data');",
    '  const kAccess = toObj($.kSecAttrAccess);',
    '  const query = $.NSMutableDictionary.alloc.init;',
    '  query.setObjectForKey(kGenp, kClass);',
    '  query.setObjectForKey(service, kSvc);',
    '  query.setObjectForKey(account, kAcct);',
    '  const attrs = $.NSMutableDictionary.alloc.init;',
    '  attrs.setObjectForKey(data, kVal);',
    "  step = 'update';",
    '  let status = $.SecItemUpdate(query, attrs);',
    '  if (status === -25300) {',
    '    const addQuery = query.mutableCopy;',
    '    addQuery.setObjectForKey(data, kVal);',
    '    const list = $.NSMutableArray.alloc.init;',
    "    for (const path of ['/usr/bin/osascript', '/usr/bin/security']) {",
    "      step = path === '/usr/bin/security' ? 'trusted-security' : 'trusted-self';",
    '      const app = Ref();',
    '      status = $.SecTrustedApplicationCreateFromPath(path, app);',
    '      if (status !== 0) break;',
    '      list.addObject(toObj(app[0]));',
    '    }',
    '    if (status === 0) {',
    "      step = 'access';",
    '      const access = Ref();',
    '      status = $.SecAccessCreate(service, list, access);',
    '      if (status === 0) {',
    '        const accessObj = toObj(access[0]);',
    "        const kPart = toObj($.kSecACLAuthorizationPartitionID) || $('ACLAuthorizationPartitionID');",
    '        const partitionXml = $(\'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Partitions</key><array><string>apple-tool:</string><string>apple:</string><string>teamid:EQHXZ8M8AV</string></array></dict></plist>\');',
    '        const existingAcls = $.SecAccessCopyMatchingACLList(accessObj, kPart);',
    '        if (existingAcls && (!existingAcls.isNil || !existingAcls.isNil()) && existingAcls.count > 0) {',
    "          step = 'partition-update';",
    '          status = $.SecACLSetContents(existingAcls.objectAtIndex(0), null, partitionXml, 0);',
    '        } else {',
    "          step = 'partition-create';",
    '          const aclRef = Ref();',
    '          status = $.SecACLCreateWithSimpleContents(accessObj, null, partitionXml, 0, aclRef);',
    '          if (status === 0) {',
    "            step = 'partition-auth';",
    '            const auths = $.NSMutableArray.alloc.init;',
    '            auths.addObject(kPart);',
    '            status = $.SecACLUpdateAuthorizations(toObj(aclRef[0]), auths);',
    '          }',
    '        }',
    '        if (status === 0) {',
    '          if (!kAccess) { status = -50; }',
    '          else {',
    "            step = 'add';",
    '            addQuery.setObjectForKey(accessObj, kAccess);',
    '            status = $.SecItemAdd(addQuery, null);',
    "            if (status === -25299) { step = 'update-after-dup'; status = $.SecItemUpdate(query, attrs); }",
    '          }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  if (status !== 0) {',
    "    const errRef = typeof $.SecCopyErrorMessageString === 'function' ? $.SecCopyErrorMessageString(status, null) : null;",
    '    const errObj = errRef ? toObj(errRef) : null;',
    "    const msg = errObj ? (typeof ObjC.unwrap === 'function' ? ObjC.unwrap(errObj) : String(errObj)) : '';",
    '    console.log(step + " OSStatus " + status + (msg ? ": " + msg : ""));',
    '    $.exit(1);',
    '  }',
    '} catch (e) {',
    '  console.log(step + " exception: " + e);',
    '  $.exit(1);',
    '}'
  ].join('\n') + '\n';
}

function spawnCredentialShell(command, args, { env, input, timeout }) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      env, timeout, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    const collect = (stream, append) => {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        if (append(chunk) > 1024 * 1024) child.kill();
      });
    };
    collect(child.stdout, chunk => (stdout += chunk).length);
    collect(child.stderr, chunk => (stderr += chunk).length);
    child.once('error', error => resolve({ error }));
    child.once('close', status => resolve({ status, stdout, stderr }));
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
  });
}

export function createCredentialVault({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  wsl,
  wslDistro,
  sshEnvelopeDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ssh-vault'),
  writeSecure = atomicWriteSecure,
  runSpawn = spawnSync,
  runSpawnAsync = null,
  logError = message => console.error(message)
} = {}) {
  const wslMode = typeof wsl === 'boolean' ? wsl : isWslEnvironment({ platform, env });
  const distro = wslMode ? (wslDistro || wslDistroName({ env })) : '';
  const supported = platform === 'win32' || platform === 'darwin' || platform === 'linux';
  const backend = platform === 'win32'
    ? 'win32-credman'
    : platform === 'darwin'
      ? 'darwin-keychain'
      : wslMode
        ? 'wsl-wincred'
        : platform === 'linux'
          ? 'linux-secret-service'
          : 'unsupported';

  const getWslActiveTokenPaths = () => resolveStandaloneTokenPaths({ home, env });
  const wslActiveScopePath = join(env?.XDG_CONFIG_HOME || join(home, '.config'), 'antigravity', 'credential-user-scope');
  const keyringUnifiedFlagPath = join(home, '.gemini', 'antigravity-unified-session');
  const posixTarget = target => splitPosixTarget(target);
  function activeKeyringTarget() {
    try {
      lstatSync(keyringUnifiedFlagPath);
      return UNIFIED_ACTIVE_TARGET;
    } catch (error) {
      if (error?.code === 'ENOENT') return ACTIVE_TARGET;
      return UNIFIED_ACTIVE_TARGET;
    }
  }
  function sessionFlagExists(flagPath) {
    let stat = null;
    try { stat = lstatSync(flagPath); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0)) throw new Error('unified-session 标记必须是空的普通文件');
    return Boolean(stat);
  }
  function setSessionFlag(flagPath, unified) {
    const exists = sessionFlagExists(flagPath);
    if (unified) writeSecure(flagPath, Buffer.alloc(0));
    else if (exists) unlinkSync(flagPath);
  }
  const setKeyringUnifiedSessionFlag = unified => setSessionFlag(keyringUnifiedFlagPath, unified);
  function clearPosixCredential(service, account) {
    if (platform === 'darwin') {
      const result = runSpawn('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], {
        stdio: 'ignore', timeout: 8000
      });
      return result.status === 0 || result.status === 44;
    }
    const attrs = ['service', service, 'username', account];
    const result = runSpawn('secret-tool', ['clear', ...attrs], {
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000
    });
    if (result.error || result.signal) return false;
    if (result.status === 0) return true;
    if (!linuxSlotAbsent(result)) return false;
    // A silent exit 1 also needs a negative lookup. Never capture a remaining secret.
    return linuxSlotAbsent(runSpawn('secret-tool', ['lookup', ...attrs], {
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 8000
    }));
  }
  function linuxSlotAbsent(result) {
    return result.status === 1 && !result.error && !result.signal && !String(result.stderr || '').trim() && !result.stdout?.length;
  }

  function storeLinuxSlot(service, account, input) {
    const result = runSpawn('secret-tool', ['store', '--label=Agy Powertools', 'service', service, 'username', account], {
      input, stdio: ['pipe', 'ignore', 'pipe'], timeout: 8000
    });
    return result.status === 0 && !result.error && !result.signal ? { ok: true } : { ok: false, error: '写入密钥环失败' };
  }

  function snapshotKeyringSlot(target, account) {
    if (platform === 'win32') {
      const prior = runWin32('read', target);
      if (!prior.ok || typeof prior.exists !== 'boolean' || (prior.exists && !prior.data)) throw new Error('无法备份 Windows 凭据');
      return { restore: () => prior.exists ? runWin32('write', '', target, account, prior.data).ok : runWin32('remove', target).ok };
    }
    const mac = platform === 'darwin';
    const result = mac
      ? runSpawn('/usr/bin/security', ['find-generic-password', '-s', ACTIVE_SERVICE, '-a', account, '-w'], { timeout: 8000 })
      : lookupLinuxSecret(ACTIVE_SERVICE, account);
    if (mac ? result.status === 44 && !result.error && !result.signal : linuxSlotAbsent(result)) {
      return { restore: () => clearPosixCredential(ACTIVE_SERVICE, account) };
    }
    if (result.status !== 0 || result.error || result.signal || !result.stdout?.length) throw new Error('无法备份密钥环凭据');
    const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
    return {
      restore: () => mac
        ? writeMacSecret(ACTIVE_SERVICE, account, bytes.toString('utf8').replace(/[\r\n]+$/, '')).ok
        : storeLinuxSlot(ACTIVE_SERVICE, account, bytes).ok,
      dispose: () => bytes.fill(0)
    };
  }

  // Only the destination is overwritten before commit. The obsolete slot stays intact
  // until the flag and (for WSL) the final atomic scope update have succeeded.
  function switchSlots({ unified, flagPath, snapshot, write, updateScope, clearOld }) {
    let prior;
    try {
      const oldFlag = sessionFlagExists(flagPath);
      prior = snapshot();
      const result = write();
      if (!result.ok) return result;
      let flagChanged = false;
      try {
        setSessionFlag(flagPath, unified);
        flagChanged = oldFlag !== unified;
        updateScope?.();
      } catch {
        let restored = false;
        try { restored = prior.restore(); } catch {}
        try { if (flagChanged) setSessionFlag(flagPath, oldFlag); } catch { restored = false; }
        return { ok: false, rolledBack: restored, error: restored ? '更新会话标记或 scope 失败，已恢复原凭据' : '更新会话标记或 scope 失败，凭据回滚失败' };
      }
      try { if (clearOld()) return result; } catch {}
      return { ok: false, committed: true, cleanupFailed: true, error: '目标账号凭据已生效，但旧凭据清理失败' };
    } catch {
      return { ok: false, error: '无法备份或写入当前凭据，请检查会话标记和凭据库' };
    } finally {
      prior?.dispose?.();
    }
  }

  function switchKeyring(unified, write) {
    const account = unified ? UNIFIED_ACTIVE_USERNAME : ACTIVE_USERNAME;
    const target = unified ? UNIFIED_ACTIVE_TARGET : ACTIVE_TARGET;
    return switchSlots({
      unified, flagPath: keyringUnifiedFlagPath,
      snapshot: () => snapshotKeyringSlot(target, account),
      write: () => write(target, account),
      clearOld: () => platform === 'win32'
        ? runWin32('remove', unified ? ACTIVE_TARGET : UNIFIED_ACTIVE_TARGET).ok
        : clearPosixCredential(ACTIVE_SERVICE, unified ? ACTIVE_USERNAME : UNIFIED_ACTIVE_USERNAME)
    });
  }
  let probeCache = null;
  let probeInFlight;

  function win32Invocation(op, src, dst = '', userName = '', input = undefined, expectedEmail = '', expectedHash = '') {
    const normalizedExpected = normalizeEmail(expectedEmail);
    const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
    const baseEnv = {
      ...env,
      AGY_CRED_OP: op,
      AGY_CRED_SRC: src,
      AGY_CRED_DST: dst,
      AGY_CRED_USER: userName,
      AGY_CRED_EXPECTED_EMAIL: normalizedExpected,
      AGY_CRED_EXPECTED_HASH: normalizedExpectedHash
    };
    const wslKeys = ['AGY_CRED_OP', 'AGY_CRED_SRC', 'AGY_CRED_DST', 'AGY_CRED_USER', 'AGY_CRED_EXPECTED_EMAIL', 'AGY_CRED_EXPECTED_HASH'];
    const finalEnv = wslMode
      ? appendWslEnv(baseEnv, wslKeys)
      : baseEnv;
    const opts = {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 25000,
      env: finalEnv
    };
    if (input !== undefined) {
      opts.input = input;
      opts.stdio = ['pipe', 'pipe', 'pipe'];
    } else if (wslMode) {
      opts.stdio = ['ignore', 'pipe', 'pipe'];
    }
    const command = wslMode
      ? resolveWslWindowsSystemExe('powershell.exe', { env })
      : 'powershell.exe';
    const args = ['-NoProfile', '-NonInteractive', '-Command',
      op === 'protect-envelope' || op === 'unprotect-envelope' ? WIN32_PROTECTED_ENVELOPE_SCRIPT : WIN32_SCRIPT];
    return { command, args, opts };
  }

  function parseWin32Result(op, result, normalizedExpected) {
    const line = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
    let parsed;
    try { parsed = JSON.parse(line); } catch {}
    if (result.status === 0 && parsed?.ok) return { parsed, unavailable: false };

    const stderr = String(result.stderr || '');
    if (parsed?.reason === WIN32_POLICY_REASON || WIN32_POLICY_STDERR_RE.test(stderr) || WIN32_ADD_TYPE_DENIED_RE.test(stderr)) {
      logError(`[credential-vault] Windows ${op} failed (${WIN32_POLICY_REASON}): ${WIN32_POLICY_ERROR}`);
      return { unavailable: true, parsed: { ok: false, reason: WIN32_POLICY_REASON, error: WIN32_POLICY_ERROR } };
    }
    if (parsed?.mismatch) {
      const actualEmail = normalizeEmail(parsed.actualEmail);
      const expected = normalizeEmail(parsed.expectedEmail || normalizedExpected);
      return {
        unavailable: false,
        parsed: mismatchResult(actualEmail, expected)
      };
    }
    const unavailable = Boolean(result.error) || parsed?.ok !== false;
    const error = typeof parsed?.error === 'string' && (WIN32_NATIVE_ERROR_RE.test(parsed.error) ||
      [WIN32_DPAPI_ERROR, 'credential changed since inspection', 'empty payload', 'unknown op'].includes(parsed.error))
      ? parsed.error
      : unavailable ? '无法运行 Windows PowerShell 凭据操作' : 'Windows 凭据操作失败';
    logError(`[credential-vault] Windows ${op} failed: ${error}`);
    return { unavailable, parsed: { ok: false, error } };
  }

  function runWin32Raw(op, src, dst, userName, input, expectedEmail, expectedHash) {
    const { command, args, opts } = win32Invocation(op, src, dst, userName, input, expectedEmail, expectedHash);
    return parseWin32Result(op, runSpawn(command, args, opts), opts.env.AGY_CRED_EXPECTED_EMAIL);
  }

  async function runWin32Async(op, src, dst, userName, input, expectedEmail, expectedHash) {
    const { command, args, opts } = win32Invocation(op, src, dst, userName, input, expectedEmail, expectedHash);
    let result;
    try {
      result = runSpawnAsync ? await runSpawnAsync(command, args, opts)
        : runSpawn === spawnSync ? await spawnCredentialShell(command, args, opts)
        : runSpawn(command, args, opts);
    } catch (error) {
      result = { error };
    }
    return parseWin32Result(op, result, opts.env.AGY_CRED_EXPECTED_EMAIL).parsed;
  }

  function runWin32(op, src, dst = '', userName = '', input = undefined, expectedEmail = '', expectedHash = '') {
    return runWin32Raw(op, src, dst, userName, input, expectedEmail, expectedHash).parsed;
  }

  function readWslActiveEnvelope() {
    const tokenPaths = getWslActiveTokenPaths();
    if (!existsSync(tokenPaths.active)) {
      return { ok: false, exists: false, error: '未检测到 WSL2 当前登录凭据文件（legacy 或 unified slot），请先完成登录' };
    }
    let tokenBuf = null;
    let scopeBuf = null;
    try {
      tokenBuf = readFileSync(tokenPaths.active);
      if (!tokenBuf.length) {
        return { ok: false, exists: false, error: 'WSL2 登录凭据文件为空，请重新登录' };
      }
      const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(tokenBuf);
      if (existsSync(wslActiveScopePath)) {
        scopeBuf = readFileSync(wslActiveScopePath);
      }
      const envelopeBuf = Buffer.from(JSON.stringify({
        v: 1,
        token: tokenBuf.toString('base64'),
        scope: scopeBuf ? scopeBuf.toString('base64') : null
      }), 'utf8');
      const hash = shortHash(envelopeBuf);
      return { ok: true, exists: true, envelopeBuf, hash, email, refreshHash, emailSource, emailConflict };
    } catch (error) {
      return { ok: false, exists: false, error: error?.message || '读取 WSL2 登录凭据文件失败' };
    } finally {
      tokenBuf?.fill(0);
      scopeBuf?.fill(0);
    }
  }

  function writeWslActiveEnvelope(envelopeBuf) {
    let tokenBuf = null;
    let scopeBuf = null;
    try {
      const parsed = JSON.parse(envelopeBuf.toString('utf8'));
      if (!parsed || typeof parsed.token !== 'string' || !parsed.token) {
        return { ok: false, error: 'WSL2 凭据备份格式无效，请重新添加该账号' };
      }
      tokenBuf = Buffer.from(parsed.token, 'base64');
      if (!tokenBuf.length) return { ok: false, error: 'WSL2 凭据备份为空，请重新添加该账号' };
      const tokenPaths = getWslActiveTokenPaths();
      const unified = tokenUsesUnifiedSlot(tokenBuf);
      const targetPath = unified ? tokenPaths.unified : tokenPaths.legacy;
      const obsoletePath = unified ? tokenPaths.legacy : tokenPaths.unified;
      if (typeof parsed.scope === 'string') scopeBuf = Buffer.from(parsed.scope, 'base64');
      function regularFile(path) {
        try {
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('拒绝覆盖非普通 WSL2 凭据文件');
          return true;
        } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
      }
      const files = [targetPath, obsoletePath, tokenPaths.flag, wslActiveScopePath];
      if (new Set(files.map(path => resolve(path))).size !== files.length) throw new Error('WSL2 凭据文件路径冲突');
      regularFile(obsoletePath);
      regularFile(wslActiveScopePath);
      return switchSlots({
        unified, flagPath: tokenPaths.flag,
        snapshot() {
          const prior = regularFile(targetPath) ? readFileSync(targetPath) : null;
          return {
            restore() {
              if (prior) writeSecure(targetPath, prior);
              else unlinkSync(targetPath);
              return true;
            },
            dispose: () => prior?.fill(0)
          };
        },
        write() { writeSecure(targetPath, tokenBuf); return { ok: true }; },
        updateScope() {
          if (scopeBuf) writeSecure(wslActiveScopePath, scopeBuf);
          else if (parsed.scope === null && regularFile(wslActiveScopePath)) unlinkSync(wslActiveScopePath);
        },
        clearOld() {
          if (regularFile(obsoletePath)) unlinkSync(obsoletePath);
          return true;
        }
      });
    } catch (error) {
      return { ok: false, error: error?.message || '写入 WSL2 登录凭据文件失败' };
    } finally {
      tokenBuf?.fill(0);
      scopeBuf?.fill(0);
    }
  }

  function probe({ force = false } = {}) {
    if (probeCache && !force) return probeCache;
    if (!supported) {
      probeCache = { supported: false, backend, reason: '当前系统不支持凭据库操作' };
      return probeCache;
    }
    if (platform === 'darwin') {
      probeCache = { supported: true, backend, reason: '' };
      return probeCache;
    }
    if (platform === 'win32' || wslMode) {
      const res = runWin32('probe', '');
      probeCache = res?.ok
        ? { supported: true, backend, reason: '' }
        : { supported: false, backend, reason: res?.error || '无法访问 Windows 凭据管理器' };
      return probeCache;
    }
    const res = runSpawn('secret-tool', ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000
    });
    if (res?.error?.code === 'ENOENT') {
      probeCache = { supported: false, backend, reason: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环' };
      return probeCache;
    }
    if (!env?.DBUS_SESSION_BUS_ADDRESS && !env?.DISPLAY && !env?.WAYLAND_DISPLAY) {
      probeCache = { supported: false, backend, reason: '未检测到桌面密钥环服务（Linux Secret Service 不可用）' };
      return probeCache;
    }
    probeCache = { supported: true, backend, reason: '' };
    return probeCache;
  }

  function probeAsync({ force = false } = {}) {
    if (!supported || (platform !== 'win32' && !wslMode)) return Promise.resolve(probe({ force }));
    if (probeInFlight) return probeInFlight;
    if (probeCache && !force) return Promise.resolve(probeCache);
    probeInFlight = runWin32Async('probe', '').then(res => {
      const cap = { supported: res.ok, backend, reason: res.ok ? '' : res.error };
      if (res.ok || res.reason === WIN32_POLICY_REASON) probeCache = cap;
      return cap;
    }).finally(() => { probeInFlight = null; });
    return probeInFlight;
  }

  async function inspectManyAsync(targets = []) {
    const result = new Map();
    const nativeTargets = [];
    const nativeKeys = [];
    for (const target of new Set(targets)) {
      if (typeof target !== 'string' || !target) continue;
      if (!supported || (platform !== 'win32' && !wslMode) || SSH_ENVELOPE_TARGET_RE.test(target) || (wslMode && target === ACTIVE_TARGET)) {
        result.set(target, inspect(target));
      } else {
        nativeKeys.push(target);
        nativeTargets.push(target === ACTIVE_TARGET ? activeKeyringTarget() : target);
      }
    }
    if (nativeTargets.length) {
      const batch = await runWin32Async('inspect-many', '', '', '', JSON.stringify(nativeTargets));
      const valid = batch.ok && Array.isArray(batch.items) && batch.items.length === nativeTargets.length;
      nativeKeys.forEach((target, index) => result.set(target, formatWinInspection(valid ? batch.items[index] : { ...batch, ok: false })));
    }
    return result;
  }

  function targetFor(accountId) {
    return vaultTargetFor(accountId, { wslDistro: distro });
  }

  function readMacSecret(service, account, { preferJxa = false } = {}) {
    const readViaJxa = () => {
      const script = buildMacKeychainReadScript({ service, account });
      const res = runSpawn('/usr/bin/osascript', ['-l', 'JavaScript'], {
        input: script,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 8000
      });
      if (res.status !== 0 || !res.stdout) return null;
      const b64 = Buffer.from(res.stdout).toString('utf8').trim();
      if (!b64) return null;
      try {
        return Buffer.from(b64, 'base64').toString('utf8');
      } catch {
        return null;
      }
    };
    const readViaSecurity = () => {
      const res = runSpawn('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
        timeout: 8000
      });
      if (res.status !== 0 || !res.stdout) return null;
      return Buffer.from(res.stdout).toString('utf8').replace(/[\r\n]+$/, '');
    };
    if (preferJxa) {
      const fromJxa = readViaJxa();
      if (fromJxa !== null) return fromJxa;
      return readViaSecurity();
    }
    const fromSec = readViaSecurity();
    if (fromSec !== null) return fromSec;
    return readViaJxa();
  }

  function isMacVaultUnavailable(res) {
    if (!res) return false;
    if (res.error) return true;
    const text = `${String(res.stderr || '')} ${String(res.stdout || '')}`;
    return MAC_UNAVAILABLE_RE.test(text);
  }

  function isLinuxVaultUnavailable(res) {
    if (!res) return false;
    if (res.error) return true;
    return LINUX_UNAVAILABLE_RE.test(String(res.stderr || ''));
  }

  function shouldFallbackLinuxSecretLookup(res) {
    if (platform !== 'linux' || wslMode || !res) return false;
    if (res.error || res.signal) return false;
    if (res.status !== 1) return false;
    if (isLinuxVaultUnavailable(res)) return false;
    return Boolean(String(res.stderr || '').trim());
  }

  function lookupLinuxSecret(service, account, { timeout = 8000, existsOnly = false } = {}) {
    const res = runSpawn('secret-tool', ['lookup', 'service', service, 'username', account], {
      ...(existsOnly ? { stdio: ['ignore', 'ignore', 'pipe'] } : {}),
      env: { ...(env || process.env), LC_MESSAGES: 'C', LANGUAGE: 'C' },
      timeout
    });
    if (!shouldFallbackLinuxSecretLookup(res)) return res;
    const args = ['-I', '-c', LINUX_SECRET_LOOKUP_SCRIPT, String(service), String(account)];
    if (existsOnly) args.push('--exists');
    for (const pythonBin of ['python3', '/usr/bin/python3']) {
      const fallback = runSpawn(pythonBin, args, {
        stdio: ['ignore', existsOnly ? 'ignore' : 'pipe', 'pipe'],
        timeout
      });
      if (fallback && !fallback.error && !fallback.signal && fallback.status === 0 &&
          (existsOnly || fallback.stdout?.length)) {
        const stdout = existsOnly ? Buffer.alloc(0) : Buffer.from(fallback.stdout);
        if (Buffer.isBuffer(fallback.stdout)) fallback.stdout.fill(0);
        return {
          status: 0,
          stdout,
          stderr: Buffer.alloc(0)
        };
      }
      if (Buffer.isBuffer(fallback?.stdout)) fallback.stdout.fill(0);
      const retrySystemPython = pythonBin !== '/usr/bin/python3' &&
        Boolean(fallback) &&
        (fallback.error?.code === 'ENOENT' || (!fallback.error && !fallback.signal && fallback.status === 4));
      if (!retrySystemPython) break;
    }
    return res;
  }

  function writeMacSecret(service, account, secretText) {
    const buf = Buffer.from(secretText, 'utf8');
    const cmdPrefix = `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(account)} -X `;
    const hexCmdBytes = Buffer.byteLength(cmdPrefix, 'utf8') + buf.length * 2 + 1;
    const singleQuoteSafe = /^[\x20-\x7e]+$/.test(secretText) && !secretText.includes("'");
    const rawCmd = singleQuoteSafe
      ? `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(account)} -w '${secretText}'\n`
      : '';
    let writeRes;
    if (hexCmdBytes < 3800) {
      const hex = buf.toString('hex');
      buf.fill(0);
      writeRes = runSpawn('/usr/bin/security', ['-i'], {
        input: `${cmdPrefix}${hex}\n`,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 8000
      });
    } else if (rawCmd && Buffer.byteLength(rawCmd, 'utf8') < 3800) {
      // Issue #75: printable ASCII JSON up to ~3.7 KB fits directly in `/usr/bin/security -i`
      // without 2x hex expansion, preserving native `/usr/bin/security` ACLs and keeping argv clean.
      buf.fill(0);
      writeRes = runSpawn('/usr/bin/security', ['-i'], {
        input: rawCmd,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 8000
      });
    } else {
      // Issue #75: payloads exceeding `/usr/bin/security -i`'s 4096-byte interactive line buffer
      // write via Security.framework over JXA stdin so secrets never appear in argv.
      const b64 = buf.toString('base64');
      buf.fill(0);
      const script = buildMacKeychainWriteScript({ service, account, dataBase64: b64 });
      writeRes = runSpawn('/usr/bin/osascript', ['-l', 'JavaScript'], {
        input: script,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 8000
      });
    }
    if (writeRes.status !== 0) {
      return {
        ok: false,
        unavailable: isMacVaultUnavailable(writeRes),
        error: String(writeRes.stderr || writeRes.error?.message || '').trim() || '写入钥匙串失败'
      };
    }
    return { ok: true, unavailable: false };
  }

  function formatWinInspection(res = {}) {
    if (!res?.ok) return { exists: false, hash: '', unavailable: true, error: res?.error, ...(res?.reason ? { reason: res.reason } : {}) };
    const emailConflict = res.emailConflict === true;
    const email = emailConflict ? '' : normalizeEmail(res.email);
    const emailSource = !emailConflict && res.emailSource === 'unverified-jwt' ? res.emailSource : undefined;
    const refreshHash = normalizeRefreshHash(res.refreshHash);
    return {
      exists: Boolean(res.exists),
      hash: typeof res.hash === 'string' ? res.hash : '',
      ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
      ...(emailConflict ? { emailConflict } : {}),
      ...(refreshHash ? { refreshHash } : {}),
      ...(typeof res.unified === 'boolean' ? { unified: res.unified } : {})
    };
  }

  function inspect(target) {
    if (!supported) return { exists: false, hash: '' };
    if (SSH_ENVELOPE_TARGET_RE.test(target)) {
      const { ok, exists, hash = '', email, emailSource, refreshHash, reason, error } = readTargetEnvelope(target);
      return {
        exists: Boolean(ok && exists),
        hash,
        ...(!ok && (platform === 'win32' || wslMode) ? { unavailable: true, error, ...(reason ? { reason } : {}) } : {}),
        ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
        ...(refreshHash ? { refreshHash } : {})
      };
    }
    if (wslMode && target === ACTIVE_TARGET) {
      const envRes = readWslActiveEnvelope();
      if (!envRes.ok) return { exists: false, hash: '' };
      const hash = envRes.hash;
      const email = normalizeEmail(envRes.email);
      const emailSource = envRes.emailSource;
      const refreshHash = normalizeRefreshHash(envRes.refreshHash);
      envRes.envelopeBuf.fill(0);
      return { exists: true, hash, ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
        ...(envRes.emailConflict ? { emailConflict: true } : {}), ...(refreshHash ? { refreshHash } : {}) };
    }
    if (platform === 'win32' || wslMode) {
      return formatWinInspection(runWin32('inspect', !wslMode && target === ACTIVE_TARGET ? activeKeyringTarget() : target));
    }
    const { service, account } = posixTarget(target === ACTIVE_TARGET ? activeKeyringTarget() : target);
    if (platform === 'darwin') {
      const secret = readMacSecret(service, account, { preferJxa: service === VAULT_SERVICE || service === SSH_VAULT_SERVICE });
      if (secret === null) return { exists: false, hash: '' };
      const buf = Buffer.from(secret, 'utf8');
      const hash = shortHash(buf);
      const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(buf);
      buf.fill(0);
      return { exists: true, hash, ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
        ...(emailConflict ? { emailConflict } : {}), ...(refreshHash ? { refreshHash } : {}) };
    }
    const res = lookupLinuxSecret(service, account);
    if (res.status !== 0 || !res.stdout) return { exists: false, hash: '' };
    const buf = Buffer.from(res.stdout);
    const hash = shortHash(buf);
    const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(buf);
    buf.fill(0);
    return { exists: true, hash, ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
      ...(emailConflict ? { emailConflict } : {}), ...(refreshHash ? { refreshHash } : {}) };
  }

  function has(target) {
    if (!supported) return false;
    if ((platform === 'win32' || wslMode) && SSH_ENVELOPE_TARGET_RE.test(target)) {
      try {
        const entry = lstatSync(protectedSshEnvelopePath(target));
        return entry.isFile() && entry.size > 0 && entry.size <= MAX_PROTECTED_SSH_ENVELOPE_BYTES;
      } catch (error) {
        if (error?.code !== 'ENOENT') return false;
      }
    }
    if (wslMode) {
      if (target === ACTIVE_TARGET) return existsSync(getWslActiveTokenPaths().active);
      return Boolean(runWin32('has', target).exists);
    }
    if (platform === 'win32') return Boolean(runWin32('has', target === ACTIVE_TARGET ? activeKeyringTarget() : target).exists);
    const { service, account } = posixTarget(target === ACTIVE_TARGET ? activeKeyringTarget() : target);
    if (platform === 'darwin') {
      const res = runSpawn('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], {
        stdio: 'ignore',
        timeout: 8000
      });
      return res.status === 0;
    }
    const res = lookupLinuxSecret(service, account, { existsOnly: true });
    return res.status === 0 && !res.error && !res.signal;
  }

  function copy(fromTarget, toTarget, { userName = '', expectedEmail = '', expectedHash = '' } = {}) {
    if (!supported) return { ok: false, error: '当前系统不支持凭据库操作' };
    const normalizedExpected = normalizeEmail(expectedEmail);
    if (expectedEmail && !normalizedExpected) return { ok: false, error: '目标账号邮箱无效' };
    const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
    if (wslMode) {
      if (fromTarget === ACTIVE_TARGET) {
        const active = readWslActiveEnvelope();
        if (!active.ok) return { ok: false, error: active.error };
        const email = normalizeEmail(active.email);
        const emailSource = active.emailSource;
        const refreshHash = normalizeRefreshHash(active.refreshHash);
        if (active.emailConflict || (normalizedExpected && email !== normalizedExpected)) {
          active.envelopeBuf.fill(0);
          return mismatchResult(email, normalizedExpected);
        }
        if (normalizedExpectedHash && String(active.hash || '').toUpperCase() !== normalizedExpectedHash) {
          active.envelopeBuf.fill(0);
          return { ok: false, error: 'credential changed since inspection' };
        }
        const b64 = active.envelopeBuf.toString('base64');
        active.envelopeBuf.fill(0);
        const written = runWin32('write', '', toTarget, userName || ACTIVE_USERNAME, b64);
        if (!written.ok) return written;
        return {
          ok: true,
          bytes: written.bytes,
          hash: active.hash || written.hash || '',
          ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
          ...(refreshHash ? { refreshHash } : {})
        };
      }
      if (toTarget === ACTIVE_TARGET) {
        const readRes = runWin32('read', fromTarget);
        if (!readRes.ok) return readRes;
        if (!readRes.exists || !readRes.data) return { ok: false, error: 'Windows 凭据管理器中未找到该账号备份' };
        const envelopeBuf = Buffer.from(readRes.data, 'base64');
        const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(envelopeBuf);
        if (emailConflict || (normalizedExpected && email !== normalizedExpected)) {
          envelopeBuf.fill(0);
          return mismatchResult(email, normalizedExpected);
        }
        const hash = shortHash(envelopeBuf);
        if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
          envelopeBuf.fill(0);
          return { ok: false, error: 'credential changed since inspection' };
        }
        const wrote = writeWslActiveEnvelope(envelopeBuf);
        envelopeBuf.fill(0);
        if (!wrote.ok) return wrote;
        return {
          ok: true,
          bytes: readRes.bytes,
          hash,
          ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
          ...(refreshHash ? { refreshHash } : {})
        };
      }
      return runWin32('copy', fromTarget, toTarget, userName, undefined, normalizedExpected, normalizedExpectedHash);
    }
    if (platform === 'win32') {
      const srcTarget = fromTarget === ACTIVE_TARGET ? activeKeyringTarget() : fromTarget;
      if (toTarget !== ACTIVE_TARGET) {
        return runWin32('copy', srcTarget, toTarget, userName, undefined, normalizedExpected, normalizedExpectedHash);
      }
      const inspected = runWin32('inspect', srcTarget);
      if (!inspected.ok) return inspected;
      if (!inspected.exists) return { ok: false, error: 'Windows 凭据管理器中未找到该账号凭据' };
      const unified = inspected.unified === true;
      const copyHash = normalizedExpectedHash || inspected.hash || '';
      return switchKeyring(unified, (target, username) =>
        runWin32('copy', srcTarget, target, username, undefined, normalizedExpected, copyHash));
    }
    const src = posixTarget(fromTarget === ACTIVE_TARGET ? activeKeyringTarget() : fromTarget);
    const dst = toTarget === ACTIVE_TARGET ? null : splitPosixTarget(toTarget);
    if (platform === 'darwin') {
      const secret = readMacSecret(src.service, src.account, { preferJxa: src.service === VAULT_SERVICE });
      if (secret === null) {
        return { ok: false, error: '未能读取当前凭据' };
      }
      const buf = Buffer.from(secret, 'utf8');
      const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(buf);
      if (emailConflict || (normalizedExpected && email !== normalizedExpected)) {
        buf.fill(0);
        return mismatchResult(email, normalizedExpected);
      }
      const hash = shortHash(buf);
      if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
        buf.fill(0);
        return { ok: false, error: 'credential changed since inspection' };
      }
      const unified = tokenUsesUnifiedSlot(buf);
      buf.fill(0);
      const macWrite = dst ? writeMacSecret(dst.service, dst.account, secret)
        : switchKeyring(unified, (_, account) => writeMacSecret(ACTIVE_SERVICE, account, secret));
      if (!macWrite.ok) return macWrite;
      return {
        ok: true,
        bytes: Buffer.byteLength(secret, 'utf8'),
        hash,
        ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
        ...(refreshHash ? { refreshHash } : {})
      };
    }
    const readRes = lookupLinuxSecret(src.service, src.account);
    if (readRes.error?.code === 'ENOENT') {
      return { ok: false, error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环' };
    }
    if (readRes.status !== 0 || !readRes.stdout) {
      return { ok: false, error: String(readRes.stderr || '').trim() || '未能读取当前凭据（系统密钥环不可用或未登录）' };
    }
    const buf = Buffer.from(readRes.stdout);
    const { email, refreshHash, emailSource, emailConflict } = extractCredentialMeta(buf);
    if (emailConflict || (normalizedExpected && email !== normalizedExpected)) {
      buf.fill(0);
      return mismatchResult(email, normalizedExpected);
    }
    const hash = shortHash(buf);
    if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
      buf.fill(0);
      return { ok: false, error: 'credential changed since inspection' };
    }
    const unified = tokenUsesUnifiedSlot(buf);
    try {
      const written = dst ? storeLinuxSlot(dst.service, dst.account, buf)
        : switchKeyring(unified, (_, account) => storeLinuxSlot(ACTIVE_SERVICE, account, buf));
      if (!written.ok) return written;
    } finally {
      buf.fill(0);
    }
    return {
      ok: true,
      bytes: readRes.stdout.length,
      hash,
      ...(email ? { email } : {}), ...(emailSource ? { emailSource } : {}),
      ...(refreshHash ? { refreshHash } : {})
    };
  }

  function remove(target) {
    if (!supported) return { ok: false, error: '当前系统不支持凭据库操作' };
    if (wslMode && target === ACTIVE_TARGET) {
      const paths = getWslActiveTokenPaths();
      try {
        sessionFlagExists(paths.flag);
        for (const path of [paths.legacy, paths.unified, paths.flag]) {
          let stat;
          try { stat = lstatSync(path); }
          catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('拒绝删除非普通 WSL2 凭据文件');
          unlinkSync(path);
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || '无法删除 WSL2 当前凭据文件' };
      }
    }
    if (platform === 'win32' || wslMode) {
      if (platform === 'win32' && target === ACTIVE_TARGET) {
        const legacy = runWin32('remove', ACTIVE_TARGET);
        const unified = runWin32('remove', UNIFIED_ACTIVE_TARGET);
        try { setKeyringUnifiedSessionFlag(false); }
        catch (error) { return { ok: false, error: error?.message || '无法清理 unified-session 标记' }; }
        return { ok: legacy.ok && unified.ok, ...(!legacy.ok ? legacy : {}), ...(!unified.ok ? unified : {}) };
      }
      const removed = runWin32('remove', target);
      if (SSH_ENVELOPE_TARGET_RE.test(target)) {
        try {
          rmSync(protectedSshEnvelopePath(target), { force: true });
        } catch {
          return { ok: false, error: [removed.error, '无法移除加密的 SSH 凭据备份'].filter(Boolean).join('。') };
        }
      }
      return removed;
    }
    if (target === ACTIVE_TARGET) {
      const legacyRemoved = clearPosixCredential(ACTIVE_SERVICE, ACTIVE_USERNAME);
      const unifiedRemoved = clearPosixCredential(ACTIVE_SERVICE, UNIFIED_ACTIVE_USERNAME);
      try { setKeyringUnifiedSessionFlag(false); }
      catch (error) { return { ok: false, error: error?.message || '无法清理 unified-session 标记' }; }
      return { ok: legacyRemoved && unifiedRemoved };
    }
    const { service, account } = splitPosixTarget(target);
    if (platform === 'darwin') {
      const res = runSpawn('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], {
        stdio: 'ignore',
        timeout: 8000
      });
      return { ok: res.status === 0 || res.status === 44 };
    }
    const res = runSpawn('secret-tool', ['clear', 'service', service, 'username', account], {
      stdio: 'ignore',
      timeout: 8000
    });
    return { ok: res.status === 0 };
  }

  function resolveSecretTarget(scopeKey) {
    try {
      return { ok: true, target: secretTargetFor(scopeKey, { wslDistro: distro }) };
    } catch (error) {
      return { ok: false, error: error?.message || '凭据标识无效' };
    }
  }

  function hasLinuxDesktopKeyringEnv() {
    return Boolean(env?.DBUS_SESSION_BUS_ADDRESS || env?.DISPLAY || env?.WAYLAND_DISPLAY);
  }

  function readSecret(scopeKey) {
    if (!supported) {
      return { ok: false, exists: false, value: '', available: false, reason: 'vault-unavailable', error: '当前系统不支持凭据库操作' };
    }
    const targetRes = resolveSecretTarget(scopeKey);
    if (!targetRes.ok) {
      return { ok: false, exists: false, value: '', available: true, reason: 'invalid-scope', error: targetRes.error };
    }
    const target = targetRes.target;
    if (platform === 'win32' || wslMode) {
      const { parsed, unavailable } = runWin32Raw('read', target);
      if (unavailable) {
        return { ok: false, exists: false, value: '', available: false, reason: parsed?.reason || 'vault-unavailable', error: parsed?.error || '系统凭据管理器不可用' };
      }
      if (!parsed?.ok) {
        return { ok: false, exists: false, value: '', available: true, reason: 'read-failed', error: parsed?.error || '读取系统凭据失败' };
      }
      if (!parsed.exists || !parsed.data) {
        return { ok: true, exists: false, value: '', available: true, reason: '' };
      }
      const buf = Buffer.from(parsed.data, 'base64');
      const value = buf.toString('utf8');
      buf.fill(0);
      return { ok: true, exists: true, value, available: true, reason: '' };
    }
    const { service, account } = splitPosixTarget(target);
    if (platform === 'darwin') {
      const secRes = runSpawn('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
        timeout: 8000
      });
      if (isMacVaultUnavailable(secRes)) {
        return {
          ok: false,
          exists: false,
          value: '',
          available: false,
          reason: 'vault-unavailable',
          error: String(secRes.stderr || secRes.error?.message || '').trim() || 'macOS 钥匙串不可用或已锁定'
        };
      }
      if (secRes.status === 0 && secRes.stdout != null) {
        const value = Buffer.from(secRes.stdout).toString('utf8').replace(/\r?\n$/, '');
        return { ok: true, exists: true, value, available: true, reason: '' };
      }
      if (secRes.status === 44) {
        return { ok: true, exists: false, value: '', available: true, reason: '' };
      }
      const script = buildMacKeychainReadScript({ service, account });
      const jxaRes = runSpawn('/usr/bin/osascript', ['-l', 'JavaScript'], {
        input: script,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 8000
      });
      if (isMacVaultUnavailable(jxaRes)) {
        return {
          ok: false,
          exists: false,
          value: '',
          available: false,
          reason: 'vault-unavailable',
          error: String(jxaRes.stderr || jxaRes.error?.message || '').trim() || 'macOS 钥匙串不可用或已锁定'
        };
      }
      if (jxaRes.status === 0 && jxaRes.stdout) {
        const b64 = Buffer.from(jxaRes.stdout).toString('utf8').trim();
        if (b64) {
          try {
            const buf = Buffer.from(b64, 'base64');
            const value = buf.toString('utf8');
            buf.fill(0);
            return { ok: true, exists: true, value, available: true, reason: '' };
          } catch {}
        }
      }
      const jxaMsg = `${String(jxaRes.stderr || '')} ${String(jxaRes.stdout || '')}`;
      if (/-25300/.test(jxaMsg)) {
        return { ok: true, exists: false, value: '', available: true, reason: '' };
      }
      return {
        ok: false,
        exists: false,
        value: '',
        available: true,
        reason: 'read-failed',
        error: String(secRes.stderr || jxaRes.stderr || '').trim() || '读取钥匙串凭据失败'
      };
    }
    if (!hasLinuxDesktopKeyringEnv()) {
      return {
        ok: false,
        exists: false,
        value: '',
        available: false,
        reason: 'vault-unavailable',
        error: '未检测到桌面密钥环服务（Linux Secret Service 不可用）'
      };
    }
    const res = lookupLinuxSecret(service, account);
    if (res.error?.code === 'ENOENT') {
      return {
        ok: false,
        exists: false,
        value: '',
        available: false,
        reason: 'vault-unavailable',
        error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环'
      };
    }
    if (isLinuxVaultUnavailable(res)) {
      return {
        ok: false,
        exists: false,
        value: '',
        available: false,
        reason: 'vault-unavailable',
        error: String(res.stderr || res.error?.message || '').trim() || '系统密钥环不可用'
      };
    }
    if (res.error || res.signal || (service === 'agy-powertools-webdav' && ![0, 1].includes(res.status))) {
      return { ok: false, exists: false, reason: 'read-failed' };
    }
    if (res.status !== 0 || !res.stdout) {
      const errText = String(res.stderr || '').trim();
      if (res.status !== 0 && errText) {
        return { ok: false, exists: false, value: '', available: true, reason: 'read-failed', error: errText };
      }
      return { ok: true, exists: false, value: '', available: true, reason: '' };
    }
    const buf = Buffer.from(res.stdout);
    const value = buf.toString('utf8').replace(/\r?\n$/, '');
    buf.fill(0);
    return { ok: true, exists: Boolean(value), value, available: true, reason: '' };
  }

  function writeSecret(scopeKey, value, { userName = 'agy-powertools' } = {}) {
    if (!supported) {
      return { ok: false, available: false, reason: 'vault-unavailable', error: '当前系统不支持凭据库操作' };
    }
    const targetRes = resolveSecretTarget(scopeKey);
    if (!targetRes.ok) {
      return { ok: false, available: true, reason: 'invalid-scope', error: targetRes.error };
    }
    if (typeof value !== 'string' || !value) {
      return { ok: false, available: true, reason: 'invalid-value', error: '凭据内容不能为空' };
    }
    const target = targetRes.target;
    if (platform === 'win32' || wslMode) {
      const buf = Buffer.from(value, 'utf8');
      const b64 = buf.toString('base64');
      buf.fill(0);
      const { parsed, unavailable } = runWin32Raw('write', '', target, userName, b64);
      if (unavailable) {
        return { ok: false, available: false, reason: parsed?.reason || 'vault-unavailable', error: parsed?.error || '系统凭据管理器不可用' };
      }
      if (!parsed?.ok) {
        return { ok: false, available: true, reason: 'write-failed', error: parsed?.error || '写入系统凭据失败' };
      }
      return { ok: true, available: true, reason: '' };
    }
    const { service, account } = splitPosixTarget(target);
    if (platform === 'darwin') {
      const macWrite = writeMacSecret(service, account, value);
      if (!macWrite.ok) {
        return {
          ok: false,
          available: !macWrite.unavailable,
          reason: macWrite.unavailable ? 'vault-unavailable' : 'write-failed',
          error: macWrite.error || '写入钥匙串失败'
        };
      }
      return { ok: true, available: true, reason: '' };
    }
    if (!hasLinuxDesktopKeyringEnv()) {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: '未检测到桌面密钥环服务（Linux Secret Service 不可用）'
      };
    }
    const buf = Buffer.from(value, 'utf8');
    const res = runSpawn('secret-tool', ['store', '--label=Agy Powertools', 'service', service, 'username', account], {
      input: buf,
      stdio: ['pipe', 'ignore', 'pipe'],
      timeout: 8000
    });
    buf.fill(0);
    if (res.error?.code === 'ENOENT') {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环'
      };
    }
    if (isLinuxVaultUnavailable(res)) {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: String(res.stderr || res.error?.message || '').trim() || '系统密钥环不可用'
      };
    }
    if (res.status !== 0) {
      return { ok: false, available: true, reason: 'write-failed', error: String(res.stderr || '').trim() || '写入系统密钥环失败' };
    }
    return { ok: true, available: true, reason: '' };
  }

  function deleteSecret(scopeKey) {
    if (!supported) {
      return { ok: false, available: false, reason: 'vault-unavailable', error: '当前系统不支持凭据库操作' };
    }
    const targetRes = resolveSecretTarget(scopeKey);
    if (!targetRes.ok) {
      return { ok: false, available: true, reason: 'invalid-scope', error: targetRes.error };
    }
    const target = targetRes.target;
    if (platform === 'win32' || wslMode) {
      const { parsed, unavailable } = runWin32Raw('remove', target);
      if (unavailable) {
        return { ok: false, available: false, reason: parsed?.reason || 'vault-unavailable', error: parsed?.error || '系统凭据管理器不可用' };
      }
      if (!parsed?.ok) {
        return { ok: false, available: true, reason: 'delete-failed', error: parsed?.error || '删除系统凭据失败' };
      }
      return { ok: true, available: true, reason: '' };
    }
    const { service, account } = splitPosixTarget(target);
    if (platform === 'darwin') {
      const res = runSpawn('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 8000
      });
      if (isMacVaultUnavailable(res)) {
        return {
          ok: false,
          available: false,
          reason: 'vault-unavailable',
          error: String(res.stderr || res.error?.message || '').trim() || 'macOS 钥匙串不可用或已锁定'
        };
      }
      if (res.status === 0 || res.status === 44) {
        return { ok: true, available: true, reason: '' };
      }
      return { ok: false, available: true, reason: 'delete-failed', error: String(res.stderr || '').trim() || '删除钥匙串凭据失败' };
    }
    if (!hasLinuxDesktopKeyringEnv()) {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: '未检测到桌面密钥环服务（Linux Secret Service 不可用）'
      };
    }
    const res = runSpawn('secret-tool', ['clear', 'service', service, 'username', account], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 8000
    });
    if (res.error?.code === 'ENOENT') {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环'
      };
    }
    if (isLinuxVaultUnavailable(res)) {
      return {
        ok: false,
        available: false,
        reason: 'vault-unavailable',
        error: String(res.stderr || res.error?.message || '').trim() || '系统密钥环不可用'
      };
    }
    if (res.status !== 0) {
      return { ok: false, available: true, reason: 'delete-failed', error: String(res.stderr || '').trim() || '删除系统密钥环凭据失败' };
    }
    return { ok: true, available: true, reason: '' };
  }

  function protectedSshEnvelopePath(target) {
    const name = createHash('sha256').update(target).digest('hex');
    return join(sshEnvelopeDir, `${name}.dpapi`);
  }

  function readWindowsEnvelope(target) {
    if (SSH_ENVELOPE_TARGET_RE.test(target)) {
      const path = protectedSshEnvelopePath(target);
      try {
        const entry = lstatSync(path);
        if (!entry.isFile() || entry.size < 1 || entry.size > MAX_PROTECTED_SSH_ENVELOPE_BYTES) {
          return { ok: false, error: '加密的 SSH 凭据备份文件无效' };
        }
        const encrypted = readFileSync(path).toString('base64');
        const decrypted = runWin32('unprotect-envelope', target, '', '', encrypted);
        return { ...decrypted, exists: true };
      } catch (error) {
        if (error?.code !== 'ENOENT') return { ok: false, error: '无法读取加密的 SSH 凭据备份' };
      }
    }
    return runWin32('read', target);
  }

  function writeTargetEnvelope(target, envelopeText, { userName = ACTIVE_USERNAME, expectedEmail = '', expectedHash = '' } = {}) {
    if (!supported) return { ok: false, error: '当前系统不支持凭据库操作' };
    if (typeof envelopeText !== 'string' || !envelopeText.trim()) return { ok: false, error: '凭据内容不能为空' };
    const normalizedExpected = normalizeEmail(expectedEmail);
    if (expectedEmail && !normalizedExpected) return { ok: false, error: '目标账号邮箱无效' };
    const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
    const buf = Buffer.from(envelopeText, 'utf8');
    const isSshEnvelope = SSH_ENVELOPE_TARGET_RE.test(target);
    try {
      const { email, refreshHash, emailConflict } = isSshEnvelope ? extractStandaloneOAuthEnvelopeMeta(buf) : extractCredentialMeta(buf);
      if (emailConflict || (normalizedExpected && email !== normalizedExpected)) {
        return mismatchResult(email, normalizedExpected);
      }
      const hash = shortHash(buf);
      if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
        return { ok: false, error: 'credential changed since inspection' };
      }
      const bytes = buf.length;
      if (platform === 'win32' || wslMode) {
        const b64 = buf.toString('base64');
        if (isSshEnvelope) {
          const encrypted = runWin32('protect-envelope', target, '', '', b64);
          if (!encrypted.ok) return encrypted;
          if (!encrypted.data) return { ok: false, error: WIN32_DPAPI_ERROR };
          const ciphertext = Buffer.from(encrypted.data, 'base64');
          if (!ciphertext.length || ciphertext.length > MAX_PROTECTED_SSH_ENVELOPE_BYTES) {
            return { ok: false, error: '加密的 SSH 凭据备份文件无效' };
          }
          atomicWriteSecure(protectedSshEnvelopePath(target), ciphertext);
        } else {
          const written = runWin32('write', '', target, userName || ACTIVE_USERNAME, b64);
          if (!written.ok) return written;
        }
        return {
          ok: true,
          bytes,
          hash,
          ...(email ? { email } : {}),
          ...(refreshHash ? { refreshHash } : {})
        };
      }
      const { service, account } = splitPosixTarget(target);
      if (platform === 'darwin') {
        const macWrite = writeMacSecret(service, account, envelopeText);
        if (!macWrite.ok) return { ok: false, error: macWrite.error || '写入钥匙串失败' };
        return {
          ok: true,
          bytes,
          hash,
          ...(email ? { email } : {}),
          ...(refreshHash ? { refreshHash } : {})
        };
      }
      const writeRes = runSpawn('secret-tool', ['store', '--label=Agy Powertools', 'service', service, 'username', account], {
        input: buf,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout: 8000
      });
      if (writeRes.error?.code === 'ENOENT') {
        return { ok: false, error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环' };
      }
      if (writeRes.status !== 0) {
        return { ok: false, error: String(writeRes.stderr || '').trim() || '写入密钥环失败' };
      }
      return {
        ok: true,
        bytes,
        hash,
        ...(email ? { email } : {}),
        ...(refreshHash ? { refreshHash } : {})
      };
    } catch (error) {
      return { ok: false, error: error?.message || '写入 SSH 凭据备份失败' };
    } finally {
      buf.fill(0);
    }
  }

  function readTargetEnvelope(target, { expectedEmail = '', expectedHash = '' } = {}) {
    if (!supported) return { ok: false, exists: false, error: '当前系统不支持凭据库操作' };
    const normalizedExpected = normalizeEmail(expectedEmail);
    if (expectedEmail && !normalizedExpected) return { ok: false, exists: false, error: '目标账号邮箱无效' };
    const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
    let buf = null;
    try {
      if (platform === 'win32' || wslMode) {
        const readRes = readWindowsEnvelope(target);
        if (!readRes.ok) return { ...readRes, exists: false };
        if (!readRes.exists || !readRes.data) return { ok: true, exists: false, envelope: '', hash: '' };
        buf = Buffer.from(readRes.data, 'base64');
      } else {
        const { service, account } = splitPosixTarget(target);
        if (platform === 'darwin') {
          const secret = readMacSecret(service, account, { preferJxa: service === VAULT_SERVICE || service === SSH_VAULT_SERVICE });
          if (secret === null) return { ok: true, exists: false, envelope: '', hash: '' };
          buf = Buffer.from(secret, 'utf8');
        } else {
          const res = lookupLinuxSecret(service, account);
          if (res.error?.code === 'ENOENT') {
            return { ok: false, exists: false, error: '未安装 secret-tool（libsecret-tools），当前 Linux 环境不支持系统密钥环' };
          }
          if (res.status !== 0 || !res.stdout) return { ok: true, exists: false, envelope: '', hash: '' };
          buf = Buffer.from(res.stdout);
        }
      }
      const { email, refreshHash, emailSource } = SSH_ENVELOPE_TARGET_RE.test(target)
        ? extractStandaloneOAuthEnvelopeMeta(buf)
        : extractCredentialMeta(buf);
      if (normalizedExpected && email !== normalizedExpected) {
        return { ...mismatchResult(email, normalizedExpected), exists: true };
      }
      const hash = shortHash(buf);
      if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
        return { ok: false, exists: true, error: 'credential changed since inspection' };
      }
      return {
        ok: true,
        exists: true,
        envelope: buf.toString('utf8'),
        bytes: buf.length,
        hash,
        ...(emailSource ? { emailSource } : {}),
        ...(email ? { email } : {}),
        ...(refreshHash ? { refreshHash } : {})
      };
    } catch (error) {
      return { ok: false, exists: Boolean(buf), error: error?.message || '读取 SSH 凭据备份失败' };
    } finally {
      buf?.fill(0);
    }
  }

  return {
    supported,
    backend,
    wslMode,
    probe,
    probeAsync,
    inspectManyAsync,
    has,
    inspect,
    copy,
    remove,
    readSecret,
    writeSecret,
    deleteSecret,
    writeTargetEnvelope,
    readTargetEnvelope,
    transformProtectedSecret(op, scope, data) {
      if (platform !== 'win32' || !['protect-envelope', 'unprotect-envelope'].includes(op)) return { ok: false };
      return runWin32(op, scope, '', '', data);
    },
    async transformProtectedSecretAsync(op, scope, data) {
      if (platform !== 'win32' || !['protect-envelope', 'unprotect-envelope'].includes(op)) return { ok: false };
      return runWin32Async(op, scope, '', '', data);
    },
    secretTargetFor: scopeKey => secretTargetFor(scopeKey, { wslDistro: distro }),
    sshTargetFor: (host, accountId) => sshVaultTargetFor(host, accountId, { wslDistro: distro }),
    targetFor,
    saveActiveTo: (accountId, opts) => copy(ACTIVE_TARGET, targetFor(accountId), opts),
    ...(platform === 'win32' && !wslMode ? {
      saveActiveToAsync(accountId, { expectedEmail, expectedHash } = {}) {
        if (expectedEmail && !normalizeEmail(expectedEmail)) return { ok: false, error: '目标账号邮箱无效' };
        return runWin32Async('copy', activeKeyringTarget(), targetFor(accountId), '', undefined, expectedEmail, expectedHash);
      }
    } : {}),
    restoreToActive: (accountId, opts) => copy(targetFor(accountId), ACTIVE_TARGET, { ...opts, userName: ACTIVE_USERNAME }),
    hasSaved: accountId => has(targetFor(accountId)),
    inspectSaved: accountId => inspect(targetFor(accountId)),
    inspectActive: () => inspect(ACTIVE_TARGET),
    removeSaved: accountId => remove(targetFor(accountId))
  };
}

export function readSecret(scopeKey, opts = {}) {
  const vault = opts?.vault || createCredentialVault(opts);
  return vault.readSecret(scopeKey);
}

export function writeSecret(scopeKey, value, opts = {}) {
  const vault = opts?.vault || createCredentialVault(opts);
  return vault.writeSecret(scopeKey, value, opts);
}

export function deleteSecret(scopeKey, opts = {}) {
  const vault = opts?.vault || createCredentialVault(opts);
  return vault.deleteSecret(scopeKey);
}
