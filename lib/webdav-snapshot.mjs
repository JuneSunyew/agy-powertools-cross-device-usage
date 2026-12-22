import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DEFAULT_SETTINGS, NON_PORTABLE_SETTING_KEYS, normalizeSettings, SUPPORTED_LANGUAGES } from './settings.mjs';
import { CUSTOM_CSS_MAX_BYTES, CUSTOM_CSS_THEMES_MAX_COUNT, normalizeCustomCss, validateUserCssTheme } from './custom-css-themes.mjs';
import { SNAPSHOT_MAX_BYTES, webdavError } from './webdav-client.mjs';

export const I18N_MAX_BYTES = 512 * 1024;
export const I18N_MAX_ENTRIES = 5000;
export const I18N_MAX_ENTRY_CHARS = 2000;
export const SECTIONS = { settings: 'webdavSyncSettings', css: 'webdavSyncThemes', i18n: 'webdavSyncI18n', accounts: 'webdavSyncAccountMeta' };
// Explicit allowlist. Current approved settings are scalar leaves. Compound settings
// require an explicit child schema before they can be made portable.
const SETTING_KEYS = `customCssEnabled customCssTheme animationFps pasteCollapse pasteCollapseThreshold
  sidebarTitleContext sidebarHideLocalMachine confirmArchive autoExpandThinking autoCollapseMcpTools autoCollapseMcpMode customFont customFontWeight
  compact userBubbleTint userBubblePreset userBubbleColor userBubbleStrength contextRing speedStats composerIndicatorTone
  composerIndicatorCompact composerQuota composerQuotaWindow composerHideVoiceButton timing toolDetails turnMeta responseBranch messageEdit
  progress progressOrb overviewQuota overviewCodexQuota titlebarQuickPanel composerQuotaHalo
  composerQuotaHaloWindow composerQuotaHaloTone composerWorkingBeam composerWorkingBeamPalette composerWorkingBeamSpeed composerWorkingBeamThickness
  sidebarRunningBeam sidebarRunningBeamPalette sidebarRunningBeamStyle sidebarRunningBeamSpeed sidebarHideNativeSpinner
  sidebarRunningGroup sidebarRunningGroupKeepUnread sidebarRunningGroupKeepRead subagentTelemetry keepTurnOutline
  keepOverviewOpen pinOverview taskbarBadge accountSwitcher accountViewMode accountQuotaWindow language localizeHostUi overviewRange
  pricingMode tokenUnit currency contextLimit sidebarProjectLimit`.split(/\s+/);
const SENSITIVE_FIELD = /(?:auth|credential|password|secret|proxy|private|webdav|path|token(?!Unit$)|api.?key)/i;
const LEAK = /(?:\bsk-[A-Za-z0-9_-]{8,}|\bAIza[A-Za-z0-9_-]{12,}|\bya29\.[A-Za-z0-9_-]{6,}|\bgh[pousr]_[A-Za-z0-9_]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bbearer\s+[A-Za-z0-9._~+\/=-]+|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|https?:\/\/[^/\s"'<>]*@|[?&](?:access_token|api_key|token|signature|password|secret)=\S)/i;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SHAPE = { schemaVersion: 1, phase: 1, containsSecrets: false };
const field = (value, key) => Object.hasOwn(value, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => { throw webdavError('webdavSnapshot'); };
export const hashWebdav = data => createHash('sha256').update(data).digest('hex');
export const sameWebdavValue = (a, b) => canonical(a) === canonical(b);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!record(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function exactKeys(value, keys) {
  if (!record(value) || Object.keys(value).some(key => !keys.includes(key))) invalid();
}

export function scanWebdavText(text) {
  if (LEAK.test(text)) throw webdavError('webdavSecret');
  return text;
}

export function portableSettings(value, { strict = false } = {}) {
  if (!record(value)) invalid();
  const checked = {};
  for (const [key, item] of Object.entries(value)) {
    const allowed = SETTING_KEYS.includes(key) && !NON_PORTABLE_SETTING_KEYS.has(key) && !SENSITIVE_FIELD.test(key);
    const defaultValue = allowed ? DEFAULT_SETTINGS[key] : undefined;
    const scalar = ['string', 'boolean', 'number'].includes(typeof item) && typeof item === typeof defaultValue;
    const localPath = key === 'customFont' && typeof item === 'string' && /[\\/:]|^~/.test(item);
    if (!allowed || !scalar || localPath) {
      if (strict) invalid();
      continue;
    }
    if (typeof item === 'string' && LEAK.test(item)) {
      if (strict) throw webdavError('webdavSecret');
      continue;
    }
    const normalized = normalizeSettings({ [key]: item })[key];
    if (strict && normalized !== item) invalid();
    checked[key] = normalized;
  }
  return checked;
}

function cssText(value, scan) {
  if (typeof value !== 'string') invalid();
  if (Buffer.byteLength(value) > CUSTOM_CSS_MAX_BYTES) throw webdavError('webdavLimit');
  return normalizeCustomCss(scan ? scanWebdavText(value) : value);
}

export function validateWebdavCss(value, { scan = true } = {}) {
  exactKeys(value, ['custom', 'themes']);
  if (!Array.isArray(value.themes) || value.themes.length > CUSTOM_CSS_THEMES_MAX_COUNT) invalid();
  const ids = new Set();
  const themes = value.themes.map(theme => {
    exactKeys(theme, ['id', 'name', 'css']);
    let name;
    try { name = validateUserCssTheme(theme.id, theme.name); } catch { invalid(); }
    if (ids.has(theme.id)) invalid();
    ids.add(theme.id);
    return { id: theme.id, name: scan ? scanWebdavText(name) : name, css: cssText(theme.css, scan) };
  });
  return { custom: cssText(value.custom, scan), themes: themes.sort((a, b) => a.id.localeCompare(b.id)) };
}

export function validateWebdavI18n(value, { scan = true } = {}) {
  if (!record(value)) invalid();
  const result = {};
  for (const [language, dictionary] of Object.entries(value)) {
    if (!SUPPORTED_LANGUAGES.includes(language)) invalid();
    const pairs = Array.isArray(dictionary) ? dictionary : record(dictionary) ? Object.entries(dictionary) : null;
    if (!pairs || pairs.length > I18N_MAX_ENTRIES) invalid();
    const entries = new Map();
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 || pair.some(text => typeof text !== 'string' || !text.trim() || text.trim().length > I18N_MAX_ENTRY_CHARS)) invalid();
      const [key, translation] = pair.map(text => (scan ? scanWebdavText(text) : text).trim());
      if (UNSAFE_KEYS.has(key)) invalid();
      entries.set(key, translation);
    }
    if (entries.size) result[language] = Object.fromEntries(entries);
  }
  if (Buffer.byteLength(JSON.stringify(result)) + 1 > I18N_MAX_BYTES) throw webdavError('webdavLimit');
  return result;
}

export function validateWebdavAccounts(value, { scan = true } = {}) {
  if (!Array.isArray(value) || value.length > 500) invalid();
  const ids = new Set();
  function text(value, limit) {
    if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) invalid();
    return scan ? scanWebdavText(value) : value;
  }
  return value.map(entry => {
    exactKeys(entry, ['id', 'alias', 'note', 'group', 'tags']);
    const { id, alias, note, group, tags } = entry;
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || ids.has(id) || !Array.isArray(tags) || tags.length > 32) invalid();
    ids.add(id);
    return { id, alias: text(alias, 40), note: text(note, 2000), group: text(group ?? '', 80), tags: tags.map(tag => text(tag, 80)) };
  });
}

function validateContent(value) {
  exactKeys(value, Object.keys(SECTIONS));
  if (!Object.keys(value).length) invalid();
  const result = {};
  if (field(value, 'settings')) result.settings = portableSettings(value.settings, { strict: true });
  if (field(value, 'css')) result.css = validateWebdavCss(value.css);
  if (field(value, 'i18n')) result.i18n = validateWebdavI18n(value.i18n);
  if (field(value, 'accounts')) result.accounts = validateWebdavAccounts(value.accounts);
  return result;
}

export function encodeWebdavSnapshot(value) {
  const content = validateContent(value);
  const json = canonical({ ...SHAPE, content });
  if (Buffer.byteLength(json) > SNAPSHOT_MAX_BYTES) throw webdavError('webdavLimit');
  const bytes = gzipSync(json);
  if (bytes.length > SNAPSHOT_MAX_BYTES) throw webdavError('webdavLimit');
  return { bytes, fingerprint: hashWebdav(canonical(content)) };
}

export function decodeWebdavSnapshot(bytes, fingerprint) {
  if (bytes.length > SNAPSHOT_MAX_BYTES) throw webdavError('webdavLimit');
  let snapshot;
  try { snapshot = JSON.parse(gunzipSync(bytes, { maxOutputLength: SNAPSHOT_MAX_BYTES }).toString('utf8')); } catch (error) {
    throw webdavError(error.code === 'ERR_BUFFER_TOO_LARGE' ? 'webdavLimit' : 'webdavSnapshot');
  }
  exactKeys(snapshot, [...Object.keys(SHAPE), 'content']);
  if (Object.entries(SHAPE).some(([key, value]) => snapshot[key] !== value)) invalid();
  const content = validateContent(snapshot.content);
  if (hashWebdav(canonical(content)) !== fingerprint) invalid();
  return content;
}
