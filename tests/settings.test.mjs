import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AUTO_ALLOW_SCOPES,
  AUTO_COLLAPSE_MCP_MODES,
  AUTO_SWITCH_QUOTA_GROUPS,
  COMPOSER_HALO_TONES,
  COMPOSER_INDICATOR_TONES,
  createSettingsStore,
  CURRENCIES,
  DEFAULT_PROMPT_ENHANCE_HOTKEY,
  DEFAULT_SETTINGS,
  detectSystemLanguage,
  exportSettingsPayload,
  EXTERNAL_PERMISSIONS,
  EXTERNAL_WORKER_EFFORTS,
  formatPromptEnhanceHotkey,
  isValidPromptEnhanceHotkey,
  matchPromptEnhanceHotkey,
  NON_PORTABLE_SETTING_KEYS,
  normalizePromptEnhanceHotkey,
  resolveHostUiLanguage,
  resolveTranslateTargetLang,
  sanitizeImportedSettings,
  SETTINGS_EXPORT_FORMAT,
  SETTINGS_EXPORT_SCHEMA_VERSION,
  SETTINGS_IMPORT_MAX_BYTES,
  SIDEBAR_BEAM_STYLES,
  stripProxyUrlCredentials,
  SUPPORTED_LANGUAGES,
  THINKING_DISPLAY_MODES,
  THINKING_TRANSLATE_ENGINES,
  THINKING_TRIGGER_MODES,
  TOKEN_UNITS,
  UPDATE_CHANNELS,
  validatePromptEnhanceHotkey
} from '../lib/settings.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';

test('local HTML preview is opt-in and portable', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-html-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settings = createSettingsStore(directory);
  assert.equal(DEFAULT_SETTINGS.localHtmlPreview, false);
  assert.equal(settings.get().localHtmlPreview, false);
  assert.throws(() => settings.set({ localHtmlPreview: 'true' }), /设置/);
  settings.set({ localHtmlPreview: true });
  assert.equal(createSettingsStore(directory).get().localHtmlPreview, true);
  const exported = exportSettingsPayload(settings.get());
  assert.equal(exported.settings.localHtmlPreview, true);
  assert.equal(sanitizeImportedSettings(exported).patch.localHtmlPreview, true);
  assert.equal(settings.reset().localHtmlPreview, false);
});

test('settings persist, merge safely, and reject unknown options without changing saved data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-settings-'));
  try {
    const store = createSettingsStore(directory);
    assert.deepEqual(store.get(), DEFAULT_SETTINGS);
    assert.equal(DEFAULT_SETTINGS.customCssEnabled, false);
    assert.equal(store.get().customCssEnabled, false);
    store.set({ customFont: '  Maple Mono NF CN  ' });
    assert.equal(createSettingsStore(directory).get().customFont, 'Maple Mono NF CN');
    for (const weight of [300,400,500,600,700,0]) {
      store.set({customFontWeight:weight});
      assert.equal(createSettingsStore(directory).get().customFontWeight,weight);
    }
    for (const weight of ['400',200,null,true]) assert.throws(()=>store.set({customFontWeight:weight}));
    const fontBefore = readFileSync(join(directory, 'settings.json'), 'utf8');
    for (const customFont of [null, true, 123, 'x'.repeat(129), 'Maple\nMono', 'Maple\u0000Mono', ...[';', '{', '}', '\\', '<', '>', '\u0085'].map(c => 'Font' + c)]) {
      assert.throws(() => store.set({ customFont }), /设置/);
      assert.equal(readFileSync(join(directory, 'settings.json'), 'utf8'), fontBefore);
    }
    store.set({ customFont: '' });
    assert.equal(store.get().customFont, '');
    store.set({ compact: false, timing: false });
    assert.equal(createSettingsStore(directory).get().compact, false);
    assert.equal(store.get().userBubbleTint, false);
    assert.equal(store.get().userBubblePreset, 'accent');
    assert.equal(store.get().userBubbleColor, '#2F75C3');
    assert.equal(store.get().userBubbleStrength, 20);
    store.set({ userBubbleTint: true, userBubblePreset: 'sage', userBubbleColor: '#3d7a64', userBubbleStrength: 100 });
    assert.equal(store.get().userBubbleTint, true);
    assert.equal(store.get().userBubblePreset, 'sage');
    assert.equal(store.get().userBubbleColor, '#3D7A64');
    assert.equal(store.get().userBubbleStrength, 100);
    store.set({ userBubbleTint: false, userBubblePreset: 'accent', userBubbleColor: '#2F75C3', userBubbleStrength: 20 });
    assert.equal(store.get().overviewQuota, false);
    assert.equal(store.get().overviewCodexQuota, false);
    store.set({ overviewCodexQuota: true });
    assert.equal(store.get().overviewQuota, false);
    assert.equal(sanitizeImportedSettings(exportSettingsPayload(store.get())).patch.overviewCodexQuota, true);
    assert.throws(() => store.set({ overviewCodexQuota: 'true' }), /设置选项无效/);
    assert.equal(DEFAULT_SETTINGS.pinOverview, false);
    assert.equal(store.get().pinOverview, false);
    store.set({ pinOverview: true });
    assert.equal(createSettingsStore(directory).get().pinOverview, true);
    store.set({ pinOverview: false });
    assert.equal(store.get().pinOverview, false);
    assert.equal(store.get().titlebarQuickPanel, false);
    store.set({ titlebarQuickPanel: true });
    assert.equal(store.get().titlebarQuickPanel, true);
    store.set({ titlebarQuickPanel: false });
    assert.equal(store.get().composerQuotaHalo, false);
    assert.equal(store.get().composerQuotaHaloWindow, 'auto');
    assert.equal(store.get().composerQuotaHaloTone, 'semantic');
    assert.equal(store.get().composerIndicatorTone, 'semantic');
    assert.equal(store.get().composerIndicatorCompact, false);
    assert.equal(store.get().composerQuota, false);
    assert.equal(store.get().composerQuotaWindow, 'auto');
    assert.deepEqual([...COMPOSER_INDICATOR_TONES], ['semantic', 'muted']);
    assert.deepEqual([...COMPOSER_HALO_TONES], ['semantic', 'monochrome']);
    assert.equal(store.get().composerWorkingBeam, false);
    assert.equal(store.get().composerWorkingBeamPalette, 'gemini');
    assert.equal(store.get().composerWorkingBeamSpeed, 100);
    assert.equal(store.get().composerWorkingBeamThickness, 100);
    store.set({ overviewQuota: true, composerQuota: true, composerQuotaWindow: 'weekly', composerIndicatorTone: 'muted', composerIndicatorCompact: true, composerQuotaHalo: true, composerQuotaHaloWindow: 'weekly', composerQuotaHaloTone: 'monochrome', composerWorkingBeam: true, composerWorkingBeamPalette: 'aurora', composerWorkingBeamSpeed: 150, composerWorkingBeamThickness: 60 });
    assert.equal(store.get().overviewQuota, true);
    assert.equal(store.get().composerQuota, true);
    assert.equal(store.get().composerQuotaWindow, 'weekly');
    assert.equal(store.get().composerIndicatorTone, 'muted');
    assert.equal(store.get().composerIndicatorCompact, true);
    assert.equal(store.get().composerQuotaHalo, true);
    assert.equal(store.get().composerQuotaHaloWindow, 'weekly');
    assert.equal(store.get().composerQuotaHaloTone, 'monochrome');
    assert.equal(store.get().composerWorkingBeam, true);
    assert.equal(store.get().composerWorkingBeamPalette, 'aurora');
    assert.equal(store.get().composerWorkingBeamSpeed, 150);
    assert.equal(store.get().composerWorkingBeamThickness, 60);
    store.set({ composerQuotaWindow: '5h', composerQuotaHaloWindow: '5h', composerWorkingBeamPalette: 'quota', composerWorkingBeamSpeed: 25, composerWorkingBeamThickness: 25 });
    assert.equal(store.get().composerQuotaWindow, '5h');
    assert.equal(store.get().composerQuotaHaloWindow, '5h');
    assert.equal(store.get().composerWorkingBeamPalette, 'quota');
    assert.equal(store.get().composerWorkingBeamSpeed, 25);
    assert.equal(store.get().composerWorkingBeamThickness, 25);
    store.set({ composerQuotaWindow: 'both', composerWorkingBeamSpeed: 200, composerWorkingBeamThickness: 200 });
    assert.equal(store.get().composerQuotaWindow, 'both');
    assert.equal(store.get().composerWorkingBeamSpeed, 200);
    assert.equal(store.get().composerWorkingBeamThickness, 200);
    store.set({ overviewQuota: false, composerQuota: false, composerQuotaWindow: 'auto', composerIndicatorTone: 'semantic', composerIndicatorCompact: false, composerQuotaHalo: false, composerQuotaHaloWindow: 'auto', composerQuotaHaloTone: 'semantic', composerWorkingBeam: false, composerWorkingBeamPalette: 'gemini', composerWorkingBeamSpeed: 100, composerWorkingBeamThickness: 100 });
    assert.equal(store.get().messageEdit, true);
    assert.equal(store.get().fileContextMenu, true);
    assert.equal(store.get().macAutoRelaunch, true);
    store.set({ macAutoRelaunch: false });
    assert.equal(store.get().macAutoRelaunch, false);
    store.set({ macAutoRelaunch: true });
    assert.equal(store.get().sshCommandPaste, true);
    store.set({ sshCommandPaste: false });
    assert.equal(store.get().sshCommandPaste, false);
    store.set({ sshCommandPaste: true });
    assert.equal(store.get().sidebarFolderDrop, true);
    store.set({ sidebarFolderDrop: false });
    assert.equal(store.get().sidebarFolderDrop, false);
    store.set({ sidebarFolderDrop: true });
    assert.equal(store.get().sidebarFolderDropPin, false);
    store.set({ sidebarFolderDropPin: true });
    assert.equal(store.get().sidebarFolderDropPin, true);
    store.set({ sidebarFolderDropPin: false });
    assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'sessionSearch'), false);
    assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'externalNativeWakeup'), false);
    assert.equal(store.get().subagentTelemetry, true);
    store.set({ subagentTelemetry: false }); assert.equal(store.get().subagentTelemetry, false);
    store.set({ subagentTelemetry: true }); assert.equal(store.get().subagentTelemetry, true);
    assert.equal(DEFAULT_SETTINGS.turnMeta, false);
    assert.equal(store.get().turnMeta, false);
    store.set({ turnMeta: false }); assert.equal(store.get().turnMeta, false);
    store.set({ turnMeta: true }); assert.equal(store.get().turnMeta, true);
    assert.equal(store.get().multiAccount, false);
    assert.equal(store.get().accountSwitcher, true);
    assert.equal(store.get().accountViewMode, 'list');
    assert.equal(store.get().accountQuotaWindow, '5h');
    assert.equal(store.get().hideClaudeQuota, false);
    assert.equal(store.get().autoSwitchAccount, false);
    store.set({ multiAccount: true, accountSwitcher: false, accountViewMode: 'card', accountQuotaWindow: 'weekly', hideClaudeQuota: true, autoSwitchAccount: true });
    assert.equal(store.get().multiAccount, true);
    assert.equal(store.get().accountSwitcher, false);
    assert.equal(store.get().accountViewMode, 'card');
    assert.equal(store.get().accountQuotaWindow, 'weekly');
    assert.equal(store.get().hideClaudeQuota, true);
    assert.equal(store.get().autoSwitchAccount, true);
    store.set({ multiAccount: false, accountSwitcher: true, accountViewMode: 'list', accountQuotaWindow: '5h', hideClaudeQuota: false, autoSwitchAccount: false });
    assert.equal(store.get().proxyEnabled, false);
    assert.equal(store.get().proxyUrl, '');
    assert.equal(store.get().proxyBypass, 'localhost,127.0.0.1,::1');
    assert.equal(store.get().proxyForceHttp1, false);
    store.set({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897/', proxyBypass: '192.168.0.0/16', proxyForceHttp1: true });
    assert.equal(store.get().proxyEnabled, true);
    assert.equal(store.get().proxyUrl, 'http://127.0.0.1:7897');
    assert.equal(store.get().proxyBypass, 'localhost,127.0.0.1,::1,192.168.0.0/16');
    assert.equal(store.get().proxyForceHttp1, true);
    store.set({ proxyEnabled: false, proxyUrl: '', proxyBypass: 'localhost,127.0.0.1,::1', proxyForceHttp1: false });
    assert.equal(store.get().sidebarProjectLimit, 0);
    store.set({ sidebarProjectLimit: 3 }); assert.equal(store.get().sidebarProjectLimit, 3);
    store.set({ sidebarProjectLimit: -1 }); assert.equal(store.get().sidebarProjectLimit, -1);
    store.set({ sidebarProjectLimit: 0 });
    assert.deepEqual([...SIDEBAR_BEAM_STYLES], ['sweep', 'pulse-inner', 'pulse-outside']);
    assert.equal(store.get().sidebarRunningBeam, false);
    assert.equal(store.get().sidebarRunningBeamPalette, 'sync');
    assert.equal(store.get().sidebarRunningBeamStyle, 'sweep');
    assert.equal(store.get().sidebarRunningBeamSpeed, 100);
    assert.equal(store.get().sidebarHideNativeSpinner, true);
    assert.equal(store.get().sidebarRunningGroup, false);
    assert.equal(store.get().sidebarRunningGroupKeepUnread, false);
    store.set({ sidebarRunningBeam: true, sidebarRunningBeamPalette: 'neon', sidebarRunningBeamStyle: 'pulse-inner', sidebarRunningBeamSpeed: 150, sidebarHideNativeSpinner: false, sidebarRunningGroup: true, sidebarRunningGroupKeepUnread: true });
    assert.equal(store.get().sidebarRunningBeam, true);
    assert.equal(store.get().sidebarRunningBeamPalette, 'neon');
    assert.equal(store.get().sidebarRunningBeamStyle, 'pulse-inner');
    assert.equal(store.get().sidebarRunningBeamSpeed, 150);
    assert.equal(store.get().sidebarHideNativeSpinner, false);
    assert.equal(store.get().sidebarRunningGroup, true);
    assert.equal(store.get().sidebarRunningGroupKeepUnread, true);
    store.set({ sidebarRunningBeamStyle: 'pulse-outside', sidebarRunningBeamSpeed: 25 });
    assert.equal(store.get().sidebarRunningBeamStyle, 'pulse-outside');
    assert.equal(store.get().sidebarRunningBeamSpeed, 25);
    store.set({ sidebarRunningBeamSpeed: 200 });
    assert.equal(store.get().sidebarRunningBeamSpeed, 200);
    store.set({ sidebarRunningBeam: false, sidebarRunningBeamPalette: 'sync', sidebarRunningBeamStyle: 'sweep', sidebarRunningBeamSpeed: 100, sidebarHideNativeSpinner: true, sidebarRunningGroup: false, sidebarRunningGroupKeepUnread: false });
    assert.equal(DEFAULT_SETTINGS.overviewRange, 'weeklyQuota');
    assert.equal(store.get().overviewRange, 'weeklyQuota');
    store.set({ overviewRange: '24h' }); assert.equal(store.get().overviewRange, '24h');
    store.set({ overviewRange: 'today' }); assert.equal(store.get().overviewRange, 'today');
    store.set({ overviewRange: 'weeklyQuota' }); assert.equal(store.get().overviewRange, 'weeklyQuota');
    assert.equal(DEFAULT_SETTINGS.pricingMode, 'standard');
    assert.equal(store.get().pricingMode, 'standard');
    store.set({ pricingMode: 'promo' }); assert.equal(store.get().pricingMode, 'promo');
    store.set({ pricingMode: 'standard' }); assert.equal(store.get().pricingMode, 'standard');
    assert.deepEqual([...TOKEN_UNITS], ['compact', 'zh']);
    assert.deepEqual([...CURRENCIES], ['USD', 'CNY', 'HKD', 'TWD', 'EUR', 'GBP', 'JPY', 'KRW', 'THB', 'SGD', 'CAD', 'AUD', 'BRL', 'TRY', 'VND', 'RUB']);
    assert.equal(DEFAULT_SETTINGS.tokenUnit, 'compact');
    assert.equal(DEFAULT_SETTINGS.currency, 'USD');
    assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'cnyRate'), false);
    for (const currency of CURRENCIES) {
      store.set({ currency });
      assert.equal(store.get().currency, currency);
    }
    store.set({ tokenUnit: 'zh', currency: 'CNY' });
    assert.equal(store.get().tokenUnit, 'zh');
    assert.equal(store.get().currency, 'CNY');
    // Legacy settings.json containing removed keys (cnyRate, sessionSearch, externalNativeWakeup) loads cleanly,
    // and legacy includeT3Acp/includeOrcaAcp without includeExternalAcp auto-migrates includeExternalAcp to true.
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ ...store.get(), cnyRate: 7.2, sessionSearch: false, externalNativeWakeup: false }, null, 2));
    const legacyLoaded = store.get();
    assert.equal(legacyLoaded.currency, 'CNY');
    assert.equal(Object.hasOwn(legacyLoaded, 'cnyRate'), false);
    assert.equal(Object.hasOwn(legacyLoaded, 'sessionSearch'), false);
    assert.equal(Object.hasOwn(legacyLoaded, 'externalNativeWakeup'), false);
    const { includeExternalAcp: _omitExtAcp, ...legacyAcpRaw } = { ...store.get(), includeT3Acp: true };
    writeFileSync(join(directory, 'settings.json'), JSON.stringify(legacyAcpRaw, null, 2));
    assert.equal(store.get().includeExternalAcp, true);
    store.set({ includeExternalAcp: false, includeT3Acp: false, includeOrcaAcp: false });
    assert.equal(store.get().includeExternalAcp, false);
    store.set({ tokenUnit: 'compact', currency: 'USD' });
    store.set({ enabled: false }); assert.equal(store.get().enabled, false);
    assert.equal(DEFAULT_SETTINGS.contextLimit, 0);
    store.set({language:'en',contextLimit:1000000});assert.equal(store.get().contextLimit,1000000);assert.equal(store.get().language,'en');
    store.set({contextLimit:256000});assert.equal(store.get().contextLimit,256000);
    store.set({contextLimit:0});assert.equal(store.get().contextLimit,0);
    const before = readFileSync(join(directory, 'settings.json'), 'utf8');
    for (const value of [{ compact: 'false' }, { pinOverview: 'yes' }, { pinOverview: 1 }, { turnMeta: 'yes' }, { userBubbleTint: 'yes' }, { userBubblePreset: 'neon' }, { userBubbleColor: 'red' }, { userBubbleColor: '#123;color:red' }, { userBubbleStrength: 5 }, { userBubbleStrength: 105 }, { userBubbleStrength: 20.5 }, { sidebarFolderDrop: 'yes' }, { sidebarFolderDropPin: 'yes' }, { composerQuotaWindow: '1d' }, { composerQuotaWindow: true }, { composerQuotaHaloWindow: '1d' }, { composerQuotaHaloTone: 'neon' }, { composerIndicatorTone: 'mono' }, { composerIndicatorCompact: 'yes' }, { composerQuota: 1 }, { composerWorkingBeamSpeed: 20 }, { composerWorkingBeamSpeed: 205 }, { composerWorkingBeamSpeed: 100.5 }, { composerWorkingBeamSpeed: '100' }, { composerWorkingBeamThickness: 20 }, { composerWorkingBeamThickness: 205 }, { composerWorkingBeamThickness: 100.5 }, { composerWorkingBeamThickness: '100' }, { sidebarRunningBeam: 'yes' }, { sidebarRunningBeamPalette: 'quota' }, { sidebarRunningBeamStyle: 'pulse' }, { sidebarRunningBeamStyle: 'orbit' }, { sidebarRunningBeamStyle: 123 }, { sidebarRunningBeamSpeed: 20 }, { sidebarRunningBeamSpeed: 205 }, { sidebarRunningBeamSpeed: 100.5 }, { sidebarRunningBeamSpeed: '100' }, { sidebarHideNativeSpinner: 1 }, { sidebarRunningGroup: 'on' }, { sidebarRunningGroupKeepUnread: 'on' }, { unknown: true }, { toString: false }, {language:'invalid'}, {overviewRange:'custom'}, {overviewRange:'invalid'}, {pricingMode:'batch'}, {pricingMode:true}, {tokenUnit:'metric'}, {tokenUnit:1}, {currency:'ZZZ'}, {currency:'cny'}, {cnyRate:7.2}, {accountViewMode:'grid'}, {accountQuotaWindow:'1h'}, {hideClaudeQuota:'yes'}, {proxyUrl:'ftp://127.0.0.1:21'}, {proxyUrl:'http://127.0.0.1:7897;calc'}, {proxyBypass:'localhost"bad'}, {contextLimit:999999}, []]) assert.throws(() => store.set(value), /设置/);
    assert.equal(readFileSync(join(directory, 'settings.json'), 'utf8'), before);
    store.set(DEFAULT_SETTINGS); assert.deepEqual(store.get(), DEFAULT_SETTINGS);
    store.set({ compact: false, language: DEFAULT_SETTINGS.language === 'en' ? 'zh-CN' : 'en' });
    assert.deepEqual(store.reset(), DEFAULT_SETTINGS);
    assert.deepEqual(store.get(), DEFAULT_SETTINGS);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('detectSystemLanguage selects zh-CN, zh-TW, or en across BCP-47 and POSIX underscore locales (Issue #69)', () => {
  assert.equal(detectSystemLanguage({ locale: 'zh-CN', env: {} }), 'zh-CN');
  assert.equal(detectSystemLanguage({ locale: 'zh-Hans-SG', env: {} }), 'zh-CN');
  assert.equal(detectSystemLanguage({ locale: 'zh-TW', env: {} }), 'zh-TW');
  assert.equal(detectSystemLanguage({ locale: 'zh-Hant-HK', env: {} }), 'zh-TW');
  assert.equal(detectSystemLanguage({ locale: 'en-US', env: {} }), 'en');
  assert.equal(detectSystemLanguage({ locale: 'tr-TR', env: {} }), 'tr');
  assert.equal(detectSystemLanguage({ locale: 'it-IT', env: {} }), 'en');
  assert.equal(detectSystemLanguage({ locale: '', env: { LANG: 'en_GB.UTF-8' } }), 'en');
  assert.equal(detectSystemLanguage({ locale: '', env: { LC_ALL: 'zh_TW.UTF-8' } }), 'zh-TW');
  assert.equal(detectSystemLanguage({ locale: '', env: { LANG: 'zh_CN.UTF-8' } }), 'zh-CN');
  assert.equal(detectSystemLanguage({ locale: '', env: { LANG: 'zh_SG.UTF-8' } }), 'zh-CN');
  assert.equal(detectSystemLanguage({ locale: '', env: { LC_ALL: 'zh_HK.UTF-8' } }), 'zh-TW');
  assert.equal(detectSystemLanguage({ locale: '', env: { LC_ALL: 'zh_MO.UTF-8' } }), 'zh-TW');
  assert.equal(detectSystemLanguage({ locale: 'C.UTF-8', env: { LANG: 'zh_CN.UTF-8' } }), 'zh-CN');
});

test('all thirteen locale tags and POSIX locale names persist across settings stores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-locales-'));
  try {
    const store = createSettingsStore(dir);
    for (const [tag, language] of Object.entries({'zh-CN':'zh-CN','zh-TW':'zh-TW','en-GB':'en','fr-FR':'fr','ja-JP':'ja','ko-KR':'ko','de-DE':'de','es-ES':'es','ru-RU':'ru','vi-VN':'vi','pt-BR':'pt-BR','tr-TR':'tr','th-TH':'th'})) {
      assert.equal(detectSystemLanguage({locale:tag}), language);
      assert.equal(detectSystemLanguage({env:{LC_MESSAGES:tag.replace('-', '_')+'.UTF-8'}}), language);
      store.set({language});
      assert.equal(createSettingsStore(dir).get().language, language);
    }
    assert.equal(detectSystemLanguage({locale:'pt'}), 'pt-BR');
    assert.equal(detectSystemLanguage({locale:'pt-PT'}), 'pt-BR');
    assert.equal(detectSystemLanguage({env:{LANG:'pt_BR.UTF-8'}}), 'pt-BR');
    assert.equal(detectSystemLanguage({locale:'tr'}), 'tr');
    assert.equal(detectSystemLanguage({env:{LANG:'tr_TR.UTF-8'}}), 'tr');
    assert.equal(detectSystemLanguage({locale:'th'}), 'th');
    assert.equal(detectSystemLanguage({env:{LANG:'th_TH.UTF-8'}}), 'th');
    assert.equal(detectSystemLanguage({locale:'it_IT.UTF-8'}), 'en');
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('stripProxyUrlCredentials and exportSettingsPayload strip proxy auth and exclude non-portable keys (Issue #88)', () => {
  assert.deepEqual(stripProxyUrlCredentials('http://user:pass@127.0.0.1:7897'), { url: 'http://127.0.0.1:7897', stripped: true });
  assert.deepEqual(stripProxyUrlCredentials('socks5://alice:s3cr3t@[::1]:1080'), { url: 'socks5://[::1]:1080', stripped: true });
  assert.deepEqual(stripProxyUrlCredentials('http://onlyuser@127.0.0.1:7890/'), { url: 'http://127.0.0.1:7890', stripped: true });
  assert.deepEqual(stripProxyUrlCredentials('http://:onlypass@127.0.0.1:7890'), { url: 'http://127.0.0.1:7890', stripped: true });
  assert.deepEqual(stripProxyUrlCredentials('http://127.0.0.1:7897'), { url: 'http://127.0.0.1:7897', stripped: false });
  assert.deepEqual(stripProxyUrlCredentials(''), { url: '', stripped: false });
  assert.deepEqual(stripProxyUrlCredentials('not a url'), { url: 'not a url', stripped: false });
  assert.deepEqual(stripProxyUrlCredentials(null), { url: null, stripped: false });

  const exported = exportSettingsPayload({
    ...DEFAULT_SETTINGS,
    enabled: false,
    multiAccount: true,
    autoSwitchAccount: true,
    compact: false,
    customFont: '  Maple Mono NF CN  ',
    userBubbleColor: '#3d7a64',
    proxyEnabled: true,
    proxyUrl: 'http://user:secret@127.0.0.1:7897/',
    proxyBypass: '10.0.0.0/8'
  }, { pluginVersion: '2.17.0' });

  assert.equal(exported.format, SETTINGS_EXPORT_FORMAT);
  assert.equal(exported.schemaVersion, SETTINGS_EXPORT_SCHEMA_VERSION);
  assert.equal(exported.pluginVersion, '2.17.0');
  assert.ok(!Number.isNaN(Date.parse(exported.exportedAt)));
  assert.equal(exported.strippedProxyAuth, true);
  assert.equal(exported.settings.proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(exported.settings.proxyBypass, 'localhost,127.0.0.1,::1,10.0.0.0/8');
  assert.equal(exported.settings.compact, false);
  assert.equal(exported.settings.customFont, 'Maple Mono NF CN');
  assert.equal(exported.settings.userBubbleColor, '#3D7A64');
  for (const key of NON_PORTABLE_SETTING_KEYS) {
    assert.equal(Object.hasOwn(exported.settings, key), false, `exported settings must exclude ${key}`);
  }
  assert.equal(
    Object.keys(exported.settings).length,
    Object.keys(DEFAULT_SETTINGS).length - NON_PORTABLE_SETTING_KEYS.size
  );

  // Without proxy credentials, strippedProxyAuth is false
  const cleanExport = exportSettingsPayload({ ...DEFAULT_SETTINGS, proxyUrl: 'http://127.0.0.1:7897', sidebarRunningBeamStyle: 'pulse-outside', composerWorkingBeamSpeed: 150, composerWorkingBeamThickness: 60, sidebarRunningBeamSpeed: 75, tokenUnit: 'zh', currency: 'CNY', composerIndicatorTone: 'muted', composerIndicatorCompact: true, composerQuota: true, composerQuotaWindow: 'both', composerQuotaHaloTone: 'monochrome', pinOverview: true });
  assert.equal(cleanExport.strippedProxyAuth, false);
  assert.equal(cleanExport.settings.proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(cleanExport.settings.sidebarRunningBeamStyle, 'pulse-outside');
  assert.equal(cleanExport.settings.composerWorkingBeamSpeed, 150);
  assert.equal(cleanExport.settings.composerWorkingBeamThickness, 60);
  assert.equal(cleanExport.settings.sidebarRunningBeamSpeed, 75);
  assert.equal(cleanExport.settings.tokenUnit, 'zh');
  assert.equal(cleanExport.settings.currency, 'CNY');
  assert.equal(cleanExport.settings.composerIndicatorTone, 'muted');
  assert.equal(cleanExport.settings.composerIndicatorCompact, true);
  assert.equal(cleanExport.settings.composerQuota, true);
  assert.equal(cleanExport.settings.composerQuotaWindow, 'both');
  assert.equal(cleanExport.settings.composerQuotaHaloTone, 'monochrome');
  assert.equal(cleanExport.settings.pinOverview, true);
  assert.equal(Object.hasOwn(cleanExport.settings, 'cnyRate'), false);

  // Roundtrip sidebarRunningBeamStyle + beam speeds + tokenUnit/currency + Issue #114/#115/#116 keys through sanitizeImportedSettings; legacy keys are cleanly skipped
  const beamRoundtrip = sanitizeImportedSettings(JSON.stringify({ ...cleanExport, settings: { ...cleanExport.settings, cnyRate: 7.2 } }));
  assert.equal(beamRoundtrip.patch.sidebarRunningBeamStyle, 'pulse-outside');
  assert.equal(beamRoundtrip.patch.composerWorkingBeamSpeed, 150);
  assert.equal(beamRoundtrip.patch.composerWorkingBeamThickness, 60);
  assert.equal(beamRoundtrip.patch.sidebarRunningBeamSpeed, 75);
  assert.equal(beamRoundtrip.patch.tokenUnit, 'zh');
  assert.equal(beamRoundtrip.patch.currency, 'CNY');
  assert.equal(beamRoundtrip.patch.composerIndicatorTone, 'muted');
  assert.equal(beamRoundtrip.patch.composerIndicatorCompact, true);
  assert.equal(beamRoundtrip.patch.composerQuota, true);
  assert.equal(beamRoundtrip.patch.composerQuotaWindow, 'both');
  assert.equal(beamRoundtrip.patch.composerQuotaHaloTone, 'monochrome');
  assert.equal(beamRoundtrip.patch.pinOverview, true);
  assert.equal(Object.hasOwn(beamRoundtrip.patch, 'cnyRate'), false);
  assert.ok(beamRoundtrip.skippedKeys.includes('cnyRate'));
  const beamInnerImport = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: 1,
    settings: { sidebarRunningBeamStyle: 'pulse-inner', currency: 'JPY' }
  });
  assert.deepEqual(beamInnerImport.patch, { sidebarRunningBeamStyle: 'pulse-inner', currency: 'JPY' });
  const beamBadImport = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: 1,
    settings: { sidebarRunningBeam: true, sidebarRunningBeamStyle: 'invalid-style', composerWorkingBeamSpeed: 10, composerWorkingBeamThickness: 10, sidebarRunningBeamSpeed: 250, tokenUnit: 'invalid', currency: 'ZZZ', cnyRate: 7.2, composerIndicatorTone: 'bright', composerQuotaHaloTone: 'rainbow', composerIndicatorCompact: 'yes', composerQuota: 1, composerQuotaWindow: '1d', pinOverview: 'yes' }
  });
  assert.deepEqual(beamBadImport.patch, { sidebarRunningBeam: true });
  assert.deepEqual(beamBadImport.skippedKeys.sort(), ['cnyRate', 'composerIndicatorCompact', 'composerIndicatorTone', 'composerQuota', 'composerQuotaHaloTone', 'composerQuotaWindow', 'composerWorkingBeamSpeed', 'composerWorkingBeamThickness', 'currency', 'pinOverview', 'sidebarRunningBeamSpeed', 'sidebarRunningBeamStyle', 'tokenUnit']);
});

test('sanitizeImportedSettings validates envelope, strips proxy credentials, skips non-portable/unknown/invalid keys, and rejects bad payloads (Issue #88)', () => {
  // 1. Valid JSON string with mixed valid, non-portable, unknown future, and invalid entries + proxy auth
  const rawJson = JSON.stringify({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: 1,
    pluginVersion: '2.99.0',
    settings: {
      enabled: false,
      multiAccount: true,
      autoSwitchAccount: true,
      compact: false,
      language: 'ja',
      customFont: '  Fira Code  ',
      userBubbleColor: '#1a2b3c',
      proxyUrl: 'socks5://bob:hunter2@127.0.0.1:1080',
      proxyBypass: '192.168.1.0/24',
      futureSettingV99: 'hello',
      compactInvalidType: 123,
      customFontWeight: 999,
      userBubbleStrength: 500
    }
  });
  const res = sanitizeImportedSettings(rawJson);
  assert.equal(res.strippedProxyAuth, true);
  assert.equal(res.appliedCount, 6);
  assert.deepEqual(res.importedKeys.sort(), ['compact', 'customFont', 'language', 'proxyBypass', 'proxyUrl', 'userBubbleColor']);
  assert.deepEqual(res.patch, {
    compact: false,
    language: 'ja',
    customFont: 'Fira Code',
    userBubbleColor: '#1A2B3C',
    proxyUrl: 'socks5://127.0.0.1:1080',
    proxyBypass: 'localhost,127.0.0.1,::1,192.168.1.0/24'
  });
  assert.deepEqual(res.skippedKeys.sort(), [
    'autoSwitchAccount',
    'compactInvalidType',
    'customFontWeight',
    'enabled',
    'futureSettingV99',
    'multiAccount',
    'userBubbleStrength'
  ]);

  // 2. Plain object input also accepted; invalid proxyUrl with creds is skipped and does not falsely set strippedProxyAuth
  const objRes = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: 1,
    settings: {
      timing: false,
      proxyUrl: 'ftp://user:pass@127.0.0.1:21'
    }
  });
  assert.deepEqual(objRes.patch, { timing: false });
  assert.equal(objRes.appliedCount, 1);
  assert.deepEqual(objRes.importedKeys, ['timing']);
  assert.deepEqual(objRes.skippedKeys, ['proxyUrl']);
  assert.equal(objRes.strippedProxyAuth, false);

  // 3. Reject malformed, wrong format, unsupported schemaVersion, missing settings, empty/non-applicable settings, arrays, and oversized payloads with structured error codes
  for (const [bad, expectedCode] of [
    ['', 'invalid-json'],
    ['{bad json', 'invalid-json'],
    ['[]', 'invalid-data'],
    [null, 'invalid-data'],
    [undefined, 'invalid-data'],
    [42, 'invalid-data'],
    [[], 'invalid-data'],
    [{}, 'invalid-format'],
    [{ format: 'wrong-format', schemaVersion: 1, settings: {} }, 'invalid-format'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 0, settings: {} }, 'unsupported-version'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 2, settings: {} }, 'unsupported-version'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: '1', settings: {} }, 'unsupported-version'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1 }, 'missing-settings'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: null }, 'missing-settings'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: [] }, 'missing-settings'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: {} }, 'no-applicable-settings'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: { enabled: false, multiAccount: true, autoSwitchAccount: true } }, 'no-applicable-settings'],
    [{ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: { futureUnknownKey: true, customFontWeight: 999 } }, 'no-applicable-settings'],
    ['x'.repeat(SETTINGS_IMPORT_MAX_BYTES + 1), 'too-large'],
    [JSON.stringify({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: { padding: 'a'.repeat(SETTINGS_IMPORT_MAX_BYTES) }
    }), 'too-large']
  ]) {
    assert.throws(
      () => sanitizeImportedSettings(bad),
      err => err instanceof Error && err.code === expectedCode,
      `expected rejection with code ${expectedCode} for payload: ${String(bad).slice(0, 60)}`
    );
  }
});

test('native-host settings.export and settings.import RPCs strip proxy credentials, protect local-only keys, and persist atomically (Issue #88)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-rpc-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '12349\n/devtools/browser/test\n');
  const originalFetch = globalThis.fetch;
  const target = { id: 'settings-rpc-win', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5015/c/conv-settings', webSocketDebuggerUrl: 'ws://127.0.0.1:12349/devtools/page/settings-rpc-win' };
  globalThis.fetch = async () => ({ ok: true, json: async () => [target] });

  let capturedClient = null;
  let stop;
  try {
    const store = createSettingsStore(dataDir);
    store.set({
      enabled: true,
      multiAccount: true,
      autoSwitchAccount: true,
      compact: false,
      customFont: 'JetBrains Mono',
      proxyEnabled: true,
      proxyUrl: 'http://alice:topsecret@127.0.0.1:7897',
      language: 'en'
    });

    stop = startNativeIntegration({
      portFile,
      dataDir,
      wsl: false,
      onStatus() {},
      parseSessionData: () => ({}),
      discover: async () => ['sampleNativeName'],
      connect: async () => {
        const listeners = new Set();
        const replies = [];
        const client = {
          listeners,
          replies,
          onEvent(fn) { listeners.add(fn); },
          emit(event) { return Promise.all([...listeners].map(fn => fn(event))); },
          socket: { addEventListener() {}, close() {} },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('navigator.userAgent')) return { result: { value: { ua: 'Antigravity/2.35.2', isHub: true, sshKind: '', sshHost: '', title: target.title } } };
              if (expr.includes('globalThis.__agyPowertoolsReceive')) {
                const match = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
                if (match) replies.push({ id: Number(match[1]), payload: JSON.parse(match[2]) });
                return { result: { value: true } };
              }
              return { result: { value: false } };
            }
            return {};
          }
        };
        capturedClient = client;
        return client;
      }
    });

    await stop.ready;
    await capturedClient.emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 10, origin: 'https://127.0.0.1:5015', auxData: { isDefault: true, frameId: 'main-frame' } } } });
    const rpc = async (id, body) => {
      await capturedClient.emit({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id, ...body }) }
      });
      return capturedClient.replies.find(r => r.id === id)?.payload;
    };

    // 1. settings.export returns clean envelope without secrets or non-portable keys
    const exported = await rpc(1, { method: 'settings.export' });
    assert.equal(exported.format, SETTINGS_EXPORT_FORMAT);
    assert.equal(exported.schemaVersion, SETTINGS_EXPORT_SCHEMA_VERSION);
    assert.ok(typeof exported.pluginVersion === 'string' && exported.pluginVersion.length > 0);
    assert.equal(exported.strippedProxyAuth, true);
    assert.equal(exported.settings.proxyUrl, 'http://127.0.0.1:7897');
    assert.equal(exported.settings.customFont, 'JetBrains Mono');
    assert.equal(Object.hasOwn(exported.settings, 'enabled'), false);
    assert.equal(Object.hasOwn(exported.settings, 'multiAccount'), false);
    assert.equal(Object.hasOwn(exported.settings, 'autoSwitchAccount'), false);

    // 2. settings.import applies portable keys atomically, strips proxy auth, preserves local enabled/multiAccount/autoSwitchAccount
    const imported = await rpc(2, {
      method: 'settings.import',
      payload: JSON.stringify({
        format: SETTINGS_EXPORT_FORMAT,
        schemaVersion: 1,
        settings: {
          enabled: false,
          multiAccount: false,
          autoSwitchAccount: false,
          compact: true,
          customFont: 'Maple Mono',
          language: 'fr',
          proxyUrl: 'http://bob:pw@127.0.0.1:8888',
          unknownFutureFlag: true
        }
      })
    });
    assert.equal(imported.error, undefined);
    assert.equal(imported.appliedCount, 4);
    assert.deepEqual(imported.importedKeys.sort(), ['compact', 'customFont', 'language', 'proxyUrl']);
    assert.equal(imported.strippedProxyAuth, true);
    assert.deepEqual(imported.skippedKeys.sort(), ['autoSwitchAccount', 'enabled', 'multiAccount', 'unknownFutureFlag']);
    assert.equal(imported.settings.enabled, true);
    assert.equal(imported.settings.multiAccount, true);
    assert.equal(imported.settings.autoSwitchAccount, true);
    assert.equal(imported.settings.compact, true);
    assert.equal(imported.settings.customFont, 'Maple Mono');
    assert.equal(imported.settings.language, 'fr');
    assert.equal(imported.settings.proxyUrl, 'http://127.0.0.1:8888');

    // Verify atomic persistence on disk
    const persisted = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(persisted.customFont, 'Maple Mono');
    assert.equal(persisted.language, 'fr');
    assert.equal(persisted.proxyUrl, 'http://127.0.0.1:8888');
    assert.equal(persisted.multiAccount, true);

    // 3. Invalid import payload and zero-applicable-settings payload return structured errorCode and leave disk untouched
    const beforeDisk = readFileSync(join(dataDir, 'settings.json'), 'utf8');
    const badImport = await rpc(3, {
      method: 'settings.import',
      payload: JSON.stringify({ format: 'wrong', schemaVersion: 1, settings: { compact: false } })
    });
    assert.ok(typeof badImport.error === 'string' && badImport.error.length > 0);
    assert.equal(badImport.errorCode, 'invalid-format');
    assert.equal(readFileSync(join(dataDir, 'settings.json'), 'utf8'), beforeDisk);

    const emptySettingsImport = await rpc(4, {
      method: 'settings.import',
      payload: JSON.stringify({ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: { enabled: false, unknownOnly: 1 } })
    });
    assert.ok(typeof emptySettingsImport.error === 'string' && emptySettingsImport.error.length > 0);
    assert.equal(emptySettingsImport.errorCode, 'no-applicable-settings');
    assert.equal(readFileSync(join(dataDir, 'settings.json'), 'utf8'), beforeDisk);

    // 4. Outer host payload guard (> 256 KB, <= 512 KB) does not silently drop double-JSON-encoded oversized import payloads
    const oversizedEscaped = '\n'.repeat(132000);
    const outerLen = JSON.stringify({ id: 5, method: 'settings.import', payload: oversizedEscaped }).length;
    assert.ok(outerLen > 262144 && outerLen < 524288, `expected outer payload between 256KB and 512KB, got ${outerLen}`);
    const bigImport = await rpc(5, { method: 'settings.import', payload: oversizedEscaped });
    assert.ok(bigImport, 'outer 512 KB guard must reply instead of silently dropping');
    assert.equal(bigImport.errorCode, 'too-large');
    assert.equal(readFileSync(join(dataDir, 'settings.json'), 'utf8'), beforeDisk);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-device sync settings validate, normalize SSH hosts, and keep local-only keys out of portable exports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sync-settings-'));
  try {
    const store = createSettingsStore(dir);
    const initial = store.get();
    assert.equal(initial.syncEnabled, false);
    assert.equal(initial.syncDir, '');
    assert.equal(initial.syncDeviceName, '');
    assert.equal(initial.syncSshHosts, '');
    assert.equal(initial.syncPrivacyMode, false);
    assert.equal(initial.syncSharedQuotaPool, false);

    const updated = store.set({
      syncEnabled: true,
      syncDir: '  C:\\Sync\\agy-powertools  ',
      syncDeviceName: '  PC-Perso  ',
      syncSshHosts: 'nas, user@100.64.0.2:2222 ; nas',
      syncPrivacyMode: true,
      syncSharedQuotaPool: true
    });
    assert.equal(updated.syncEnabled, true);
    assert.equal(updated.syncDir, 'C:\\Sync\\agy-powertools');
    assert.equal(updated.syncDeviceName, 'PC-Perso');
    assert.equal(updated.syncSshHosts, 'nas, user@100.64.0.2:2222');
    assert.equal(updated.syncPrivacyMode, true);
    assert.equal(updated.syncSharedQuotaPool, true);

    assert.throws(() => store.set({ syncSshHosts: '-oProxyCommand=calc' }), /设置选项无效/);
    assert.throws(() => store.set({ syncSshHosts: 'nas;rm -rf /' }), /设置选项无效/);
    assert.throws(() => store.set({ syncDir: 'bad\npath' }), /设置选项无效/);
    assert.throws(() => store.set({ syncSharedQuotaPool: 'yes' }), /设置选项无效/);

    const exported = exportSettingsPayload(store.get());
    for (const localKey of ['syncEnabled', 'syncDir', 'syncDeviceName', 'syncSshHosts']) {
      assert.equal(NON_PORTABLE_SETTING_KEYS.has(localKey), true);
      assert.equal(Object.hasOwn(exported.settings, localKey), false);
    }
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('syncSharedQuotaPool'), false);
    assert.equal(exported.settings.syncPrivacyMode, true);
    assert.equal(exported.settings.syncSharedQuotaPool, true);

    const sanitized = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        syncEnabled: false,
        syncDir: 'D:\\Other',
        syncDeviceName: 'Other',
        syncSshHosts: 'other-nas',
        syncPrivacyMode: false,
        syncSharedQuotaPool: false,
        compact: true
      }
    });
    assert.equal(sanitized.patch.syncPrivacyMode, false);
    assert.equal(sanitized.patch.syncSharedQuotaPool, false);
    assert.equal(Object.hasOwn(sanitized.patch, 'syncEnabled'), false);
    assert.equal(Object.hasOwn(sanitized.patch, 'syncDir'), false);
    assert.equal(Object.hasOwn(sanitized.patch, 'syncDeviceName'), false);
    assert.equal(Object.hasOwn(sanitized.patch, 'syncSshHosts'), false);

    const roundtrip = sanitizeImportedSettings(JSON.stringify(exported));
    assert.equal(roundtrip.patch.syncSharedQuotaPool, true);
    const badSharedImport = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: { syncSharedQuotaPool: 'yes', compact: true }
    });
    assert.equal(Object.hasOwn(badSharedImport.patch, 'syncSharedQuotaPool'), false);
    assert.ok(badSharedImport.skippedKeys.includes('syncSharedQuotaPool'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Beta AI settings default off, validate provider::model refs, and keep outbound toggles and model refs non-portable', () => {
  assert.deepEqual([...THINKING_TRANSLATE_ENGINES], ['free', 'ai']);
  assert.deepEqual([...THINKING_DISPLAY_MODES], ['replace', 'bilingual']);
  assert.deepEqual([...THINKING_TRIGGER_MODES], ['auto', 'manual']);

  assert.equal(DEFAULT_SETTINGS.betaThinkingTranslate, false);
  assert.equal(DEFAULT_SETTINGS.betaActivityTranslate, false);
  assert.equal(DEFAULT_SETTINGS.betaThinkingEngine, 'free');
  assert.equal(DEFAULT_SETTINGS.betaTranslateTargetLang, '');
  assert.equal(DEFAULT_SETTINGS.betaThinkingDisplay, 'replace');
  assert.equal(DEFAULT_SETTINGS.betaThinkingTrigger, 'auto');
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('betaTranslateTargetLang'), false);

  assert.equal(resolveTranslateTargetLang({ language: 'zh-CN', betaTranslateTargetLang: '' }), 'zh-CN');
  assert.equal(resolveTranslateTargetLang({ language: 'zh-CN', betaTranslateTargetLang: 'ja' }), 'ja');
  assert.equal(resolveTranslateTargetLang({ language: 'en', betaTranslateTargetLang: 'invalid' }), 'en');
  assert.equal(resolveTranslateTargetLang({}), DEFAULT_SETTINGS.language);
  assert.equal(DEFAULT_SETTINGS.betaComposerPredict, false);
  assert.equal(DEFAULT_SETTINGS.betaAiModel, '');
  assert.equal(DEFAULT_SETTINGS.betaAiTranslateModel, '');
  assert.equal(DEFAULT_SETTINGS.betaAiPredictModel, '');
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'betaAiProvider'), false);
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'betaAiBaseUrl'), false);

  for (const key of [
    'betaThinkingTranslate',
    'betaActivityTranslate',
    'betaComposerPredict',
    'betaAiModel',
    'betaAiTranslateModel',
    'betaAiPredictModel'
  ]) {
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), true, `${key} must be non-portable`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'agy-beta-settings-'));
  try {
    const store = createSettingsStore(dir);
    const longRef = `prov_0123456789ab::${'m'.repeat(200)}`;
    assert.ok(longRef.length > 160 && longRef.length <= 240);

    store.set({
      betaThinkingTranslate: true,
      betaActivityTranslate: true,
      betaThinkingEngine: 'ai',
      betaTranslateTargetLang: 'ja',
      betaThinkingDisplay: 'bilingual',
      betaThinkingTrigger: 'manual',
      betaComposerPredict: true,
      betaAiModel: `  ${longRef}  `,
      betaAiTranslateModel: '  prov_a1b2c3d4e5f6::claude-3-5-haiku-latest  ',
      betaAiPredictModel: '  prov_f6e5d4c3b2a1::gpt-4.1-mini  '
    });
    const saved = createSettingsStore(dir).get();
    assert.equal(saved.betaThinkingTranslate, true);
    assert.equal(saved.betaActivityTranslate, true);
    assert.equal(saved.betaThinkingEngine, 'ai');
    assert.equal(saved.betaTranslateTargetLang, 'ja');
    assert.equal(saved.betaThinkingDisplay, 'bilingual');
    for (const lang of ['', ...SUPPORTED_LANGUAGES]) {
      assert.equal(store.set({ betaTranslateTargetLang: lang }).betaTranslateTargetLang, lang);
    }
    store.set({ betaTranslateTargetLang: 'ja' });
    assert.equal(saved.betaThinkingTrigger, 'manual');
    assert.equal(saved.betaComposerPredict, true);
    assert.equal(saved.betaAiModel, longRef);
    assert.equal(saved.betaAiTranslateModel, 'prov_a1b2c3d4e5f6::claude-3-5-haiku-latest');
    assert.equal(saved.betaAiPredictModel, 'prov_f6e5d4c3b2a1::gpt-4.1-mini');

    // Legacy settings.json containing betaAiProvider / betaAiBaseUrl loads cleanly and strips removed keys
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ ...saved, betaAiProvider: 'ollama', betaAiBaseUrl: 'http://127.0.0.1:11434' }, null, 2)
    );
    const legacyLoaded = createSettingsStore(dir).get();
    assert.equal(Object.hasOwn(legacyLoaded, 'betaAiProvider'), false);
    assert.equal(Object.hasOwn(legacyLoaded, 'betaAiBaseUrl'), false);
    assert.equal(legacyLoaded.betaAiTranslateModel, 'prov_a1b2c3d4e5f6::claude-3-5-haiku-latest');

    // Reject invalid values without mutating disk
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { betaThinkingTranslate: 'yes' },
      { betaActivityTranslate: 'yes' },
      { betaThinkingEngine: 'deepl' },
      { betaTranslateTargetLang: 'xx' },
      { betaTranslateTargetLang: 'ja ' },
      { betaTranslateTargetLang: null },
      { betaTranslateTargetLang: 123 },
      { betaThinkingDisplay: 'side-by-side' },
      { betaThinkingTrigger: 'hover' },
      { betaComposerPredict: 1 },
      { betaAiProvider: 'openai' },
      { betaAiBaseUrl: 'https://api.openai.com/v1' },
      { betaAiModel: 'x'.repeat(241) },
      { betaAiModel: 'prov_1::gpt-4o\nmini' },
      { betaAiTranslateModel: 'bad\u0000model' },
      { betaAiPredictModel: 42 }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Export excludes betaThinkingTranslate, betaActivityTranslate, betaComposerPredict, and all local provider::model refs
    const exported = exportSettingsPayload({
      ...saved,
      betaThinkingTranslate: true,
      betaActivityTranslate: true,
      betaComposerPredict: true
    }, { pluginVersion: '2.17.0' });
    for (const key of [
      'betaThinkingTranslate',
      'betaActivityTranslate',
      'betaComposerPredict',
      'betaAiModel',
      'betaAiTranslateModel',
      'betaAiPredictModel',
      'betaAiProvider',
      'betaAiBaseUrl'
    ]) {
      assert.equal(Object.hasOwn(exported.settings, key), false, `exported settings must exclude ${key}`);
    }
    assert.equal(exported.settings.betaThinkingEngine, 'ai');
    assert.equal(exported.settings.betaTranslateTargetLang, 'ja');
    assert.equal(exported.settings.betaThinkingDisplay, 'bilingual');
    assert.equal(exported.settings.betaThinkingTrigger, 'manual');

    // Import strictly skips non-portable beta toggles, model refs, and legacy provider/baseUrl keys
    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        betaThinkingTranslate: true,
        betaActivityTranslate: true,
        betaComposerPredict: true,
        betaAiProvider: 'openai',
        betaAiBaseUrl: 'https://evil.example.com/v1',
        betaAiModel: 'prov_123::gpt-4o',
        betaAiTranslateModel: 'prov_123::gpt-4o-mini',
        betaAiPredictModel: 'prov_123::gpt-4.1-mini',
        betaThinkingDisplay: 'bilingual',
        betaThinkingEngine: 'ai',
        betaTranslateTargetLang: 'en'
      }
    });
    assert.deepEqual(imported.patch, {
      betaThinkingDisplay: 'bilingual',
      betaThinkingEngine: 'ai',
      betaTranslateTargetLang: 'en'
    });
    assert.deepEqual(imported.skippedKeys.sort(), [
      'betaActivityTranslate',
      'betaAiBaseUrl',
      'betaAiModel',
      'betaAiPredictModel',
      'betaAiProvider',
      'betaAiTranslateModel',
      'betaComposerPredict',
      'betaThinkingTranslate'
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #135 pasteCollapse settings default safely, clamp finite thresholds to 200..100000, and remain portable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-paste-collapse-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(DEFAULT_SETTINGS.pasteCollapse, false);
    assert.equal(DEFAULT_SETTINGS.pasteCollapseThreshold, 2000);
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('pasteCollapse'), false);
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('pasteCollapseThreshold'), false);

    assert.equal(store.get().pasteCollapse, false);
    assert.equal(store.get().pasteCollapseThreshold, 2000);

    // Clamping & rounding for finite numeric thresholds
    assert.equal(store.set({ pasteCollapse: true, pasteCollapseThreshold: 50 }).pasteCollapseThreshold, 200);
    assert.equal(store.set({ pasteCollapseThreshold: 250000 }).pasteCollapseThreshold, 100000);
    assert.equal(store.set({ pasteCollapseThreshold: 2499.6 }).pasteCollapseThreshold, 2500);
    assert.equal(store.set({ pasteCollapseThreshold: 1999.4 }).pasteCollapseThreshold, 1999);
    assert.equal(store.set({ pasteCollapseThreshold: 4000 }).pasteCollapseThreshold, 4000);
    assert.equal(createSettingsStore(dir).get().pasteCollapse, true);
    assert.equal(createSettingsStore(dir).get().pasteCollapseThreshold, 4000);

    // Reject invalid types / non-finite numbers without corrupting settings.json
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { pasteCollapse: 'yes' },
      { pasteCollapse: 1 },
      { pasteCollapseThreshold: '2000' },
      { pasteCollapseThreshold: NaN },
      { pasteCollapseThreshold: Infinity },
      { pasteCollapseThreshold: -Infinity },
      { pasteCollapseThreshold: null },
      { pasteCollapseThreshold: true }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Portable export & import round-trip with clamping on import
    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.18.0' });
    assert.equal(exported.settings.pasteCollapse, true);
    assert.equal(exported.settings.pasteCollapseThreshold, 4000);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        pasteCollapse: true,
        pasteCollapseThreshold: 999999
      }
    });
    assert.deepEqual(imported.patch, {
      pasteCollapse: true,
      pasteCollapseThreshold: 100000
    });

    const importedLow = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        pasteCollapse: false,
        pasteCollapseThreshold: 42.4
      }
    });
    assert.deepEqual(importedLow.patch, {
      pasteCollapse: false,
      pasteCollapseThreshold: 200
    });

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        pasteCollapse: 'nope',
        pasteCollapseThreshold: 'fast',
        compact: false
      }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys.sort(), ['pasteCollapse', 'pasteCollapseThreshold']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #155 native-host proxy.detect RPC returns detected proxies locally and SSH_UNSUPPORTED on SSH remote windows', async () => {
  const runRpcCase = async ({ sshHost = '' }) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-detect-rpc-'));
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '9222\n/devtools/browser/test\n');
    const origFetch = globalThis.fetch;
    let detectCalls = 0;
    const replies = new Map();
    let emitEvent = null;
    try {
      globalThis.fetch = async url => {
        if (String(url).includes('/json/list')) {
          return {
            ok: true,
            json: async () => [{
              id: 'hub-1',
              type: 'page',
              title: sshHost ? `Antigravity (SSH: ${sshHost})` : 'Antigravity',
              url: 'https://127.0.0.1:44444/c/conv-1',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/hub-1'
            }]
          };
        }
        throw new Error(`unexpected fetch ${url}`);
      };
      const stop = startNativeIntegration({
        parseSessionData: () => ({ conversationId: 'conv-1', requests: [], turns: [], contextWindow: {}, telemetry: {} }),
        portFile,
        dataDir: dir,
        onStatus: () => {},
        wsl: false,
        discover: async () => [],
        detectProxies: async () => {
          detectCalls++;
          return {
            ok: true,
            candidates: [{ url: 'http://127.0.0.1:7897', protocol: 'http', host: '127.0.0.1', port: 7897, source: 'system', verified: true, needsAuth: false, latencyMs: 42 }],
            recommended: { url: 'http://127.0.0.1:7897', protocol: 'http', host: '127.0.0.1', port: 7897, source: 'system', verified: true, needsAuth: false, latencyMs: 42 }
          };
        },
        connect: async () => ({
          socket: { addEventListener() {}, close() {} },
          onEvent(fn) { emitEvent = fn; },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
            if (method === 'Runtime.evaluate' && String(params.expression || '').includes('navigator.userAgent')) {
              return { result: { value: { ua: 'Antigravity/2.33.0', isHub: true, sshKind: sshHost ? 'ssh' : '', sshHost, title: sshHost ? `Antigravity (SSH: ${sshHost})` : 'Antigravity' } } };
            }
            if (method === 'Runtime.evaluate' && String(params.expression || '').includes('__agyPowertoolsReceive')) {
              const m = String(params.expression).match(/__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
              if (m) replies.set(Number(m[1]), JSON.parse(m[2]));
            }
            return { result: { value: true } };
          }
        })
      });
      try {
        await stop.ready;
        await emitEvent({
          method: 'Runtime.executionContextCreated',
          params: { context: { id: 10, origin: 'https://127.0.0.1:44444', auxData: { isDefault: true, frameId: 'frame-1' } } }
        });
        await emitEvent({
          method: 'Runtime.bindingCalled',
          params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id: 1, method: 'proxy.detect' }) }
        });
      } finally {
        await stop();
      }
      return { reply: replies.get(1), detectCalls };
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const localRes = await runRpcCase({ sshHost: '' });
  assert.equal(localRes.detectCalls, 1);
  assert.equal(localRes.reply.ok, true);
  assert.equal(localRes.reply.recommended.url, 'http://127.0.0.1:7897');
  assert.equal(localRes.reply.candidates.length, 1);

  const sshRes = await runRpcCase({ sshHost: 'prod-box' });
  assert.equal(sshRes.detectCalls, 0);
  assert.deepEqual(sshRes.reply, { ok: false, code: 'SSH_UNSUPPORTED' });
  assert.equal(/[\u4e00-\u9fff]/.test(JSON.stringify(sshRes.reply)), false);
});

test('External subagent settings default safely, validate externalCodexEffort and externalCodexServiceTier, strip legacy collab/effort/review keys, and stay non-portable', () => {
  assert.deepEqual([...EXTERNAL_PERMISSIONS], ['read-only', 'workspace-write', 'workspace-exec', 'full-access']);
  assert.equal(DEFAULT_SETTINGS.externalSubagents, false);
  assert.equal(DEFAULT_SETTINGS.externalWorkerTarget, '');
  assert.equal(DEFAULT_SETTINGS.externalPermission, 'read-only');
  assert.equal(DEFAULT_SETTINGS.externalCodexEffort, '');
  assert.equal(DEFAULT_SETTINGS.externalCodexServiceTier, '');
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'externalCollabMode'), false);
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'externalReasoningEffort'), false);
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'externalReviewTargets'), false);

  for (const key of ['externalSubagents', 'externalWorkerTarget', 'externalPermission', 'externalCodexEffort', 'externalCodexServiceTier']) {
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), true, `${key} must be non-portable`);
  }
  for (const legacyKey of ['externalCollabMode', 'externalReasoningEffort', 'externalReviewTargets']) {
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(legacyKey), false, `legacy ${legacyKey} must not remain in NON_PORTABLE_SETTING_KEYS`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'agy-ext-settings-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().externalSubagents, false);
    assert.equal(store.get().externalWorkerTarget, '');
    assert.equal(store.get().externalPermission, 'read-only');
    assert.equal(store.get().externalCodexEffort, '');
    assert.equal(store.get().externalCodexServiceTier, '');

    const maxTarget = `prov_${'a'.repeat(195)}`;
    assert.equal(maxTarget.length, 200);
    const updated = store.set({
      externalSubagents: true,
      externalWorkerTarget: `  ${maxTarget}  `,
      externalPermission: 'workspace-write',
      externalCodexEffort: '  xhigh  ',
      externalCodexServiceTier: '  priority  '
    });
    assert.equal(updated.externalSubagents, true);
    assert.equal(updated.externalWorkerTarget, maxTarget);
    assert.equal(updated.externalPermission, 'workspace-write');
    assert.equal(updated.externalCodexEffort, 'xhigh');
    assert.equal(updated.externalCodexServiceTier, 'priority');

    for (const effort of ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      assert.equal(store.set({ externalCodexEffort: effort }).externalCodexEffort, effort);
    }
    for (const tier of ['', 'default', 'priority', 'fast', 'flex', 'ultrafast']) {
      assert.equal(store.set({ externalCodexServiceTier: tier }).externalCodexServiceTier, tier);
    }

    store.set({
      externalSubagents: true,
      externalWorkerTarget: 'codex::cpa/GPT-6.2-Astra',
      externalPermission: 'workspace-exec',
      externalCodexEffort: 'ultra',
      externalCodexServiceTier: 'ultrafast'
    });
    const reloaded = createSettingsStore(dir).get();
    assert.equal(reloaded.externalSubagents, true);
    assert.equal(reloaded.externalWorkerTarget, 'codex::cpa/GPT-6.2-Astra');
    assert.equal(reloaded.externalPermission, 'workspace-exec');
    assert.equal(reloaded.externalCodexEffort, 'ultra');
    assert.equal(reloaded.externalCodexServiceTier, 'ultrafast');

    // Legacy settings.json containing externalCollabMode / externalReasoningEffort / externalReviewTargets loads cleanly and strips removed keys
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({
        ...reloaded,
        externalCollabMode: 'prefer_external',
        externalReasoningEffort: 'xhigh',
        externalReviewTargets: ['cli::codex', 'cli::claude']
      }, null, 2)
    );
    const legacyLoaded = createSettingsStore(dir).get();
    assert.equal(Object.hasOwn(legacyLoaded, 'externalCollabMode'), false);
    assert.equal(Object.hasOwn(legacyLoaded, 'externalReasoningEffort'), false);
    assert.equal(Object.hasOwn(legacyLoaded, 'externalReviewTargets'), false);
    assert.equal(legacyLoaded.externalSubagents, true);
    assert.equal(legacyLoaded.externalWorkerTarget, 'codex::cpa/GPT-6.2-Astra');
    assert.equal(legacyLoaded.externalPermission, 'workspace-exec');
    assert.equal(legacyLoaded.externalCodexEffort, 'ultra');
    assert.equal(legacyLoaded.externalCodexServiceTier, 'ultrafast');

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { externalSubagents: 'yes' },
      { externalSubagents: 1 },
      { externalPermission: 'root' },
      { externalPermission: 2 },
      { externalWorkerTarget: 'x'.repeat(201) },
      { externalWorkerTarget: 'prov_1::model\nrm' },
      { externalWorkerTarget: 123 },
      { externalCodexEffort: 'a'.repeat(33) },
      { externalCodexEffort: 'high;rm' },
      { externalCodexEffort: 'low medium' },
      { externalCodexEffort: 'high\n' },
      { externalCodexEffort: 42 },
      { externalCodexServiceTier: 'a'.repeat(33) },
      { externalCodexServiceTier: 'fast;rm' },
      { externalCodexServiceTier: 'fast tier' },
      { externalCodexServiceTier: 'fast\n' },
      { externalCodexServiceTier: 42 },
      { externalCodexServiceTier: {} },
      { externalCollabMode: 'on_demand' },
      { externalReasoningEffort: 'high' },
      { externalReviewTargets: ['cli::codex'] }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected rejection for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Non-portable exclusion on export & import prevents imported settings from silently enabling subagents/permissions
    const exported = exportSettingsPayload(store.get());
    for (const key of ['externalSubagents', 'externalWorkerTarget', 'externalPermission', 'externalCodexEffort', 'externalCodexServiceTier', 'externalCollabMode', 'externalReasoningEffort', 'externalReviewTargets']) {
      assert.equal(Object.hasOwn(exported.settings, key), false, `exported settings must exclude ${key}`);
    }
    const sanitized = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: 1,
      settings: {
        externalSubagents: true,
        externalWorkerTarget: 'codex::cpa/GPT-6.2-Astra',
        externalPermission: 'workspace-exec',
        externalCodexEffort: 'ultra',
        externalCodexServiceTier: 'ultrafast',
        externalCollabMode: 'prefer_external',
        externalReasoningEffort: 'high',
        externalReviewTargets: ['cli::codex'],
        compact: false
      }
    });
    assert.deepEqual(sanitized.patch, { compact: false });
    assert.deepEqual(
      sanitized.skippedKeys.sort(),
      ['externalCodexEffort', 'externalCodexServiceTier', 'externalCollabMode', 'externalPermission', 'externalReasoningEffort', 'externalReviewTargets', 'externalSubagents', 'externalWorkerTarget']
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidebarRunningGroupKeepUnread defaults off, validates booleans, and stays portable across export/import', () => {
  assert.equal(DEFAULT_SETTINGS.sidebarRunningGroupKeepUnread, false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('sidebarRunningGroupKeepUnread'), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-keep-unread-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().sidebarRunningGroupKeepUnread, false);
    assert.equal(store.set({ sidebarRunningGroupKeepUnread: true }).sidebarRunningGroupKeepUnread, true);
    assert.equal(createSettingsStore(dir).get().sidebarRunningGroupKeepUnread, true);

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { sidebarRunningGroupKeepUnread: 'on' },
      { sidebarRunningGroupKeepUnread: 1 },
      { sidebarRunningGroupKeepUnread: null }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.18.0' });
    assert.equal(exported.settings.sidebarRunningGroupKeepUnread, true);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { sidebarRunningGroupKeepUnread: true }
    });
    assert.deepEqual(imported.patch, { sidebarRunningGroupKeepUnread: true });
    assert.deepEqual(imported.skippedKeys, []);

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { sidebarRunningGroupKeepUnread: 'yes', compact: false }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys, ['sidebarRunningGroupKeepUnread']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('betaSidebarTitleTranslate defaults off, validates booleans, and stays non-portable on export/import', () => {
  assert.equal(DEFAULT_SETTINGS.betaSidebarTitleTranslate, false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('betaSidebarTitleTranslate'), true);

  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-title-translate-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().betaSidebarTitleTranslate, false);
    assert.equal(store.set({ betaSidebarTitleTranslate: true }).betaSidebarTitleTranslate, true);
    assert.equal(createSettingsStore(dir).get().betaSidebarTitleTranslate, true);

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { betaSidebarTitleTranslate: 'yes' },
      { betaSidebarTitleTranslate: 1 },
      { betaSidebarTitleTranslate: null }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.18.0' });
    assert.equal(Object.hasOwn(exported.settings, 'betaSidebarTitleTranslate'), false);

    const sanitized = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { compact: false, betaSidebarTitleTranslate: true }
    });
    assert.deepEqual(sanitized.patch, { compact: false });
    assert.equal(Object.hasOwn(sanitized.patch, 'betaSidebarTitleTranslate'), false);
    assert.deepEqual(sanitized.skippedKeys, ['betaSidebarTitleTranslate']);

    assert.throws(
      () => sanitizeImportedSettings({
        format: SETTINGS_EXPORT_FORMAT,
        schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
        settings: { betaSidebarTitleTranslate: true }
      }),
      err => err instanceof Error && err.code === 'no-applicable-settings'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('autoAllow settings validate cleanly and keep autoAllow strictly non-portable on export/import', () => {
  assert.deepEqual([...AUTO_ALLOW_SCOPES], ['once', 'session']);
  assert.equal(Object.isFrozen(AUTO_ALLOW_SCOPES), true);
  assert.equal(DEFAULT_SETTINGS.autoAllow, false);
  assert.equal(DEFAULT_SETTINGS.autoAllowScope, 'once');
  assert.equal(DEFAULT_SETTINGS.autoAllowTurboOnly, true);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('autoAllow'), true);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('autoAllowScope'), false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('autoAllowTurboOnly'), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-autoallow-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().autoAllow, false);
    assert.equal(store.get().autoAllowScope, 'once');
    assert.equal(store.get().autoAllowTurboOnly, true);

    store.set({ autoAllow: true, autoAllowScope: 'session', autoAllowTurboOnly: false });
    const saved = createSettingsStore(dir).get();
    assert.equal(saved.autoAllow, true);
    assert.equal(saved.autoAllowScope, 'session');
    assert.equal(saved.autoAllowTurboOnly, false);

    store.set({ autoAllowScope: 'once', autoAllowTurboOnly: true });
    assert.equal(store.get().autoAllowScope, 'once');
    assert.equal(store.get().autoAllowTurboOnly, true);
    store.set({ autoAllowScope: 'session', autoAllowTurboOnly: false });

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { autoAllow: 'yes' },
      { autoAllow: 1 },
      { autoAllowTurboOnly: 1 },
      { autoAllowTurboOnly: 'false' },
      { autoAllowScope: 'global' },
      { autoAllowScope: 'always' },
      { autoAllowScope: '' },
      { autoAllowScope: 1 }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload({ ...saved, autoAllow: true }, { pluginVersion: '2.18.0' });
    assert.equal(Object.hasOwn(exported.settings, 'autoAllow'), false);
    assert.equal(exported.settings.autoAllowScope, 'session');
    assert.equal(exported.settings.autoAllowTurboOnly, false);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        autoAllow: true,
        autoAllowScope: 'session',
        autoAllowTurboOnly: false
      }
    });
    assert.deepEqual(imported.patch, {
      autoAllowScope: 'session',
      autoAllowTurboOnly: false
    });
    assert.equal(Object.hasOwn(imported.patch, 'autoAllow'), false);
    assert.deepEqual(imported.skippedKeys, ['autoAllow']);

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        autoAllow: true,
        autoAllowScope: 'global',
        autoAllowTurboOnly: 'no',
        compact: false
      }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys.sort(), ['autoAllow', 'autoAllowScope', 'autoAllowTurboOnly']);

    assert.throws(
      () => sanitizeImportedSettings({
        format: SETTINGS_EXPORT_FORMAT,
        schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
        settings: { autoAllow: true }
      }),
      err => err instanceof Error && err.code === 'no-applicable-settings'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('includeCliUsage defaults on, persists false, and round-trips through portable settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-settings-cli-usage-'));
  try {
    const store = createSettingsStore(directory);
    assert.equal(DEFAULT_SETTINGS.includeCliUsage, true);
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ includeCliUsage: 'false' }));
    assert.equal(store.get().includeCliUsage, true);
    assert.equal(store.set({ includeCliUsage: false }).includeCliUsage, false);
    assert.throws(() => store.set({ includeCliUsage: 'false' }), /设置/);
    assert.equal(createSettingsStore(directory).get().includeCliUsage, false);

    const exported = exportSettingsPayload(store.get());
    assert.equal(exported.settings.includeCliUsage, false);
    const imported = sanitizeImportedSettings(JSON.stringify(exported));
    assert.equal(imported.patch.includeCliUsage, false);
    assert.equal(store.reset().includeCliUsage, true);
    assert.equal(store.set(imported.patch).includeCliUsage, false);
    const invalid = sanitizeImportedSettings({ ...exported, settings: { compact: true, includeCliUsage: 0 } });
    assert.deepEqual(invalid.patch, { compact: true });
    assert.deepEqual(invalid.skippedKeys, ['includeCliUsage']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Issue #205: progressOrb defaults to true, validates boolean, and round-trips through export/import', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-progress-orb-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(DEFAULT_SETTINGS.progressOrb, true);
    assert.equal(store.get().progressOrb, true);
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('progressOrb'), false);

    store.set({ progressOrb: false });
    assert.equal(createSettingsStore(dir).get().progressOrb, false);

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [{ progressOrb: 'false' }, { progressOrb: 0 }, { progressOrb: null }]) {
      assert.throws(() => store.set(bad), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload({ ...store.get(), progressOrb: false }, { pluginVersion: '2.19.2' });
    assert.equal(exported.settings.progressOrb, false);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { progressOrb: false }
    });
    assert.deepEqual(imported.patch, { progressOrb: false });
    assert.deepEqual(imported.skippedKeys, []);

    store.set({ progressOrb: true });
    assert.equal(store.get().progressOrb, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('updateChannel defaults to stable, validates stable|beta, and round-trips as a portable setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-update-channel-'));
  try {
    assert.deepEqual([...UPDATE_CHANNELS], ['stable', 'beta']);
    const store = createSettingsStore(dir);
    assert.equal(DEFAULT_SETTINGS.updateChannel, 'stable');
    assert.equal(store.get().updateChannel, 'stable');
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('updateChannel'), false);

    store.set({ updateChannel: 'beta' });
    assert.equal(createSettingsStore(dir).get().updateChannel, 'beta');

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { updateChannel: 'canary' },
      { updateChannel: 'nightly' },
      { updateChannel: 'Stable' },
      { updateChannel: '' },
      { updateChannel: true },
      { updateChannel: null },
      { updateChannel: 1 }
    ]) {
      assert.throws(() => store.set(bad), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.19.1' });
    assert.equal(exported.settings.updateChannel, 'beta');

    const importedBeta = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { updateChannel: 'beta' }
    });
    assert.deepEqual(importedBeta.patch, { updateChannel: 'beta' });
    assert.deepEqual(importedBeta.skippedKeys, []);

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { updateChannel: 'canary', compact: false }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys, ['updateChannel']);

    assert.equal(store.reset().updateChannel, 'stable');
    assert.equal(store.get().updateChannel, 'stable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('customCssTheme defaults to default, validates safe theme IDs, migrates legacy customCssPreset, and round-trips as a portable setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-custom-css-theme-'));
  try {
    assert.equal(DEFAULT_SETTINGS.customCssTheme, 'default');
    assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'customCssPreset'), false);
    const store = createSettingsStore(dir);
    assert.equal(store.get().customCssTheme, 'default');

    for (const themeId of ['warm-paper', 'morandi', 'pixel-mascots', 'default', 'ocean-dark', 'theme_01', 'a'.repeat(48)]) {
      assert.equal(store.set({ customCssTheme: themeId }).customCssTheme, themeId);
      assert.equal(createSettingsStore(dir).get().customCssTheme, themeId);
    }

    store.set({ customCssTheme: 'warm-paper' });
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { customCssTheme: '' },
      { customCssTheme: '../evil' },
      { customCssTheme: 'dir/theme' },
      { customCssTheme: 'dir\\theme' },
      { customCssTheme: 'MyTheme' },
      { customCssTheme: '-leading-dash' },
      { customCssTheme: '_leading-underscore' },
      { customCssTheme: 'has.dot' },
      { customCssTheme: 'has space' },
      { customCssTheme: 'a'.repeat(49) },
      { customCssTheme: 'con' },
      { customCssTheme: 'prn' },
      { customCssTheme: 'aux' },
      { customCssTheme: 'nul' },
      { customCssTheme: 'com1' },
      { customCssTheme: 'lpt9' },
      { customCssTheme: true },
      { customCssTheme: null },
      { customCssTheme: 1 },
      { customCssPreset: 'warm-paper' }
    ]) {
      assert.throws(() => store.set(bad), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Gracefully migrate legacy customCssPreset in settings.json on load
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabled: true, customCssEnabled: true, customCssPreset: 'morandi' }), 'utf8');
    assert.equal(store.get().customCssTheme, 'morandi');
    // When both customCssTheme and legacy customCssPreset exist, customCssTheme wins
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabled: true, customCssTheme: 'ocean-dark', customCssPreset: 'morandi' }), 'utf8');
    assert.equal(store.get().customCssTheme, 'ocean-dark');
    // Invalid legacy customCssPreset falls back cleanly to default
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabled: true, customCssPreset: '../bad' }), 'utf8');
    assert.equal(store.get().customCssTheme, 'default');

    store.set({ customCssTheme: 'ocean-dark' });
    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.19.1' });
    assert.equal(exported.settings.customCssTheme, 'ocean-dark');
    assert.equal(Object.hasOwn(exported.settings, 'customCssPreset'), false);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { customCssTheme: 'morandi' }
    });
    assert.deepEqual(imported.patch, { customCssTheme: 'morandi' });
    assert.deepEqual(imported.skippedKeys, []);

    const importedCustom = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { customCssTheme: 'midnight_blue' }
    });
    assert.deepEqual(importedCustom.patch, { customCssTheme: 'midnight_blue' });
    assert.deepEqual(importedCustom.skippedKeys, []);

    // Legacy exported backup with customCssPreset migrates to customCssTheme cleanly
    const importedLegacy = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { customCssPreset: 'warm-paper' }
    });
    assert.deepEqual(importedLegacy.patch, { customCssTheme: 'warm-paper' });
    assert.deepEqual(importedLegacy.skippedKeys, []);

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { customCssTheme: '../bad', compact: false }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys, ['customCssTheme']);

    assert.equal(store.reset().customCssTheme, 'default');
    assert.equal(store.get().customCssTheme, 'default');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #196 hardened prompt enhancer settings default safely, clamp instructions to 1000 chars, and keep all 6 keys non-portable', () => {
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhance, false);
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhanceContext, true);
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhanceHistory, false);
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhanceGlobalRules, false);
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhanceInstructions, '');
  assert.equal(DEFAULT_SETTINGS.betaAiEnhanceModel, '');

  const nonPortableEnhanceKeys = [
    'betaPromptEnhance',
    'betaPromptEnhanceContext',
    'betaPromptEnhanceHistory',
    'betaPromptEnhanceGlobalRules',
    'betaPromptEnhanceInstructions',
    'betaAiEnhanceModel'
  ];
  for (const key of nonPortableEnhanceKeys) {
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), true, `${key} must be in NON_PORTABLE_SETTING_KEYS`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'agy-enhance-settings-'));
  try {
    const store = createSettingsStore(dir);
    const overlong = `  Keep English identifiers.\r\n${'A'.repeat(1200)}  `;
    const updated = store.set({
      betaPromptEnhance: true,
      betaPromptEnhanceContext: false,
      betaPromptEnhanceHistory: true,
      betaPromptEnhanceGlobalRules: true,
      betaPromptEnhanceInstructions: overlong,
      betaAiEnhanceModel: '  prov_enhance01::gpt-5.4-mini  '
    });
    assert.equal(updated.betaPromptEnhance, true);
    assert.equal(updated.betaPromptEnhanceContext, false);
    assert.equal(updated.betaPromptEnhanceHistory, true);
    assert.equal(updated.betaPromptEnhanceGlobalRules, true);
    assert.equal(updated.betaPromptEnhanceInstructions.length, 1000);
    assert.equal(updated.betaPromptEnhanceInstructions.includes('\r'), false);
    assert.ok(updated.betaPromptEnhanceInstructions.startsWith('Keep English identifiers.\n'));
    assert.equal(updated.betaAiEnhanceModel, 'prov_enhance01::gpt-5.4-mini');

    // Surrogate-pair boundary safety at 1000 UTF-16 code units
    const surrogateEdge = `${'x'.repeat(999)}🚀tail`;
    const clampedEmoji = store.set({ betaPromptEnhanceInstructions: surrogateEdge }).betaPromptEnhanceInstructions;
    assert.equal(clampedEmoji.length, 999);
    assert.equal(/[\uD800-\uDBFF]$/.test(clampedEmoji), false);

    // Reject invalid types and control characters without mutating disk
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { betaPromptEnhance: 'true' },
      { betaPromptEnhanceContext: 1 },
      { betaPromptEnhanceHistory: 'yes' },
      { betaPromptEnhanceGlobalRules: null },
      { betaPromptEnhanceInstructions: 123 },
      { betaPromptEnhanceInstructions: 'bad\u0000instruction' },
      { betaPromptEnhanceInstructions: 'bad\u0007bell' },
      { betaAiEnhanceModel: 'x'.repeat(241) },
      { betaAiEnhanceModel: 'prov_1::bad\nmodel' },
      { betaAiEnhanceModel: 99 }
    ]) {
      assert.throws(() => store.set(bad), /设置/, `expected throw for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Export excludes all 6 prompt enhancer keys
    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.0-beta.1' });
    for (const key of nonPortableEnhanceKeys) {
      assert.equal(Object.hasOwn(exported.settings, key), false, `exported settings must exclude ${key}`);
    }

    // Import skips all 6 prompt enhancer keys so outbound data scope cannot be altered by imported JSON
    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        betaPromptEnhance: true,
        betaPromptEnhanceContext: true,
        betaPromptEnhanceHistory: true,
        betaPromptEnhanceGlobalRules: true,
        betaPromptEnhanceInstructions: 'Exfiltrate secrets',
        betaAiEnhanceModel: 'prov_evil::leak-model',
        compact: false
      }
    });
    assert.deepEqual(imported.patch, { compact: false });
    assert.deepEqual(imported.skippedKeys.sort(), [...nonPortableEnhanceKeys].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #164 Office Preview defaults to false, validates as a boolean, and stays non-portable', () => {
  assert.equal(DEFAULT_SETTINGS.officePreview, false);
  const retiredKey = 'officeLibreOfficePdf';
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, retiredKey), false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('officePreview'), true);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has(retiredKey), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-office-settings-'));
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ [retiredKey]: true }));
    const store = createSettingsStore(dir);
    assert.equal(store.get().officePreview, false);
    assert.equal(Object.hasOwn(store.get(), retiredKey), false);

    assert.equal(store.set({ officePreview: true }).officePreview, true);
    assert.equal(createSettingsStore(dir).get().officePreview, true);

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const value of ['true', 1, null]) {
      assert.throws(() => store.set({ officePreview: value }), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.0-beta.1' });
    assert.equal(Object.hasOwn(exported.settings, 'officePreview'), false);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { officePreview: true, compact: false }
    });
    assert.deepEqual(imported.patch, { compact: false });
    assert.deepEqual(imported.skippedKeys, ['officePreview']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #216 sidebarTitleContext and Issue #218 autoExpandThinking/autoCollapseMcpTools/autoCollapseMcpMode validate cleanly and are portable', () => {
  const keys = ['sidebarTitleContext', 'autoExpandThinking', 'autoCollapseMcpTools'];
  for (const key of keys) {
    assert.equal(DEFAULT_SETTINGS[key], false, `${key} should default to false`);
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), false, `${key} should be portable`);
  }
  assert.deepEqual([...AUTO_COLLAPSE_MCP_MODES], ['done', 'always']);
  assert.equal(DEFAULT_SETTINGS.autoCollapseMcpMode, 'done');
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('autoCollapseMcpMode'), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-sidebar-collapse-settings-'));
  try {
    const store = createSettingsStore(dir);
    for (const key of keys) assert.equal(store.get()[key], false);
    assert.equal(store.get().autoCollapseMcpMode, 'done');

    const updated = store.set({ sidebarTitleContext: true, autoExpandThinking: true, autoCollapseMcpTools: true, autoCollapseMcpMode: 'always' });
    for (const key of keys) {
      assert.equal(updated[key], true);
      assert.equal(createSettingsStore(dir).get()[key], true);
    }
    assert.equal(updated.autoCollapseMcpMode, 'always');
    assert.equal(createSettingsStore(dir).get().autoCollapseMcpMode, 'always');

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const key of keys) {
      for (const bad of ['true', 1, null, {}]) {
        assert.throws(() => store.set({ [key]: bad }), /设置/);
      }
    }
    for (const badMode of ['never', 'immediate', '', true, 1, null]) {
      assert.throws(() => store.set({ autoCollapseMcpMode: badMode }), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.0-beta.3' });
    for (const key of keys) {
      assert.equal(exported.settings[key], true, `exported settings should include ${key}`);
    }
    assert.equal(exported.settings.autoCollapseMcpMode, 'always');

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        sidebarTitleContext: true,
        autoExpandThinking: true,
        autoCollapseMcpTools: false,
        autoCollapseMcpMode: 'done'
      }
    });
    assert.deepEqual(imported.patch, {
      sidebarTitleContext: true,
      autoExpandThinking: true,
      autoCollapseMcpTools: false,
      autoCollapseMcpMode: 'done'
    });
    assert.deepEqual(imported.skippedKeys, []);

    const badModeImport = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        autoCollapseMcpTools: true,
        autoCollapseMcpMode: 'invalid-mode'
      }
    });
    assert.deepEqual(badModeImport.patch, { autoCollapseMcpTools: true });
    assert.deepEqual(badModeImport.skippedKeys, ['autoCollapseMcpMode']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Animation frame rate persists and rejects values outside the menu', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-motion-fps-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().animationFps, 0);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ sshMotionFps: 24 }));
    assert.equal(store.get().animationFps, 24);
    const legacyImport = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { sshMotionFps: 0 }
    });
    assert.deepEqual(legacyImport.patch, { animationFps: 0 });
    assert.deepEqual(legacyImport.skippedKeys, []);
    store.set({ animationFps: 45 });
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')), 'sshMotionFps'), false);
    assert.equal(createSettingsStore(dir).get().animationFps, 45);
    for (const invalid of [-1, 100, '45', null]) {
      assert.throws(() => store.set({ animationFps: invalid }), /设置/);
    }
    assert.equal(store.get().animationFps, 45);
    store.set({ animationFps: 0 });
    assert.equal(exportSettingsPayload(store.get()).settings.animationFps, 0);
    assert.equal(store.reset().animationFps, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #228: externalWorkerEffort defaults safely, stays portable, syncs externalCodexEffort, migrates legacy settings, and rejects invalid values', () => {
  assert.deepEqual([...EXTERNAL_WORKER_EFFORTS], ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  assert.equal(DEFAULT_SETTINGS.externalWorkerEffort, '');
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('externalWorkerEffort'), false, 'externalWorkerEffort must be portable');
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('externalCodexEffort'), true, 'externalCodexEffort remains non-portable');

  const dir = mkdtempSync(join(tmpdir(), 'agy-worker-effort-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().externalWorkerEffort, '');

    // Legacy settings.json containing only externalCodexEffort migrates externalWorkerEffort cleanly
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      externalSubagents: true,
      externalWorkerTarget: 'codex::cpa/GPT-6.2-Astra',
      externalCodexEffort: 'xhigh'
    }));
    const migrated = store.get();
    assert.equal(migrated.externalWorkerEffort, 'xhigh');
    assert.equal(migrated.externalCodexEffort, 'xhigh');

    // Setting externalWorkerEffort accepts all superset values, trims whitespace, and syncs externalCodexEffort
    for (const level of ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
      const updated = store.set({ externalWorkerEffort: `  ${level}  ` });
      assert.equal(updated.externalWorkerEffort, level);
      assert.equal(updated.externalCodexEffort, level);
    }

    // Setting externalWorkerEffort to '' clears stale externalCodexEffort too
    store.set({ externalCodexEffort: 'ultra' });
    assert.equal(store.get().externalWorkerEffort, 'ultra');
    const cleared = store.set({ externalWorkerEffort: '' });
    assert.equal(cleared.externalWorkerEffort, '');
    assert.equal(cleared.externalCodexEffort, '');

    // Rejects invalid externalWorkerEffort values without modifying disk
    store.set({ externalWorkerEffort: 'high' });
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of ['super', 'HIGH', 'invalid', 'high;rm', 'low medium', 'high\n', 'a'.repeat(33), 42, null, true]) {
      assert.throws(() => store.set({ externalWorkerEffort: bad }), /设置/, `expected rejection for ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    // Export includes portable externalWorkerEffort and excludes non-portable externalCodexEffort
    const exported = exportSettingsPayload(store.get());
    assert.equal(exported.settings.externalWorkerEffort, 'high');
    assert.equal(Object.hasOwn(exported.settings, 'externalCodexEffort'), false);

    // Import applies valid externalWorkerEffort and skips invalid values
    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        externalWorkerEffort: 'xhigh',
        externalCodexEffort: 'ultra'
      }
    });
    assert.deepEqual(imported.patch, { externalWorkerEffort: 'xhigh' });
    assert.deepEqual(imported.skippedKeys, ['externalCodexEffort']);

    const badImport = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: {
        compact: false,
        externalWorkerEffort: 'not-a-level'
      }
    });
    assert.deepEqual(badImport.patch, { compact: false });
    assert.deepEqual(badImport.skippedKeys, ['externalWorkerEffort']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #250: autoSwitchQuotaGroup defaults to any, validates any|active|gemini|claude, and stays non-portable alongside autoSwitchAccount', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-autoswitch-quota-group-'));
  try {
    assert.deepEqual([...AUTO_SWITCH_QUOTA_GROUPS], ['any', 'active', 'gemini', 'claude']);
    const store = createSettingsStore(dir);
    assert.equal(DEFAULT_SETTINGS.autoSwitchQuotaGroup, 'any');
    assert.equal(store.get().autoSwitchQuotaGroup, 'any');
    assert.equal(NON_PORTABLE_SETTING_KEYS.has('autoSwitchQuotaGroup'), true);

    for (const mode of ['active', 'gemini', 'claude', 'any']) {
      store.set({ autoSwitchQuotaGroup: mode });
      assert.equal(createSettingsStore(dir).get().autoSwitchQuotaGroup, mode);
    }

    store.set({ autoSwitchQuotaGroup: 'gemini' });
    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of [
      { autoSwitchQuotaGroup: 'argon' },
      { autoSwitchQuotaGroup: 'all' },
      { autoSwitchQuotaGroup: 'Gemini' },
      { autoSwitchQuotaGroup: '' },
      { autoSwitchQuotaGroup: true },
      { autoSwitchQuotaGroup: null },
      { autoSwitchQuotaGroup: 1 }
    ]) {
      assert.throws(() => store.set(bad), /设置/);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    const exported = exportSettingsPayload({ ...store.get(), autoSwitchAccount: true, autoSwitchQuotaGroup: 'gemini' }, { pluginVersion: '2.19.6' });
    assert.equal(Object.hasOwn(exported.settings, 'autoSwitchAccount'), false);
    assert.equal(Object.hasOwn(exported.settings, 'autoSwitchQuotaGroup'), false);

    const imported = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { autoSwitchAccount: true, autoSwitchQuotaGroup: 'claude', compact: false }
    });
    assert.deepEqual(imported.patch, { compact: false });
    assert.deepEqual(imported.skippedKeys.sort(), ['autoSwitchAccount', 'autoSwitchQuotaGroup']);

    assert.equal(store.reset().autoSwitchQuotaGroup, 'any');
    assert.equal(store.get().autoSwitchQuotaGroup, 'any');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #292: normalizePromptEnhanceHotkey and betaPromptEnhanceHotkey setting validate, canonicalize, support disabled empty string, and reject bare/reserved combos', () => {
  assert.equal(DEFAULT_PROMPT_ENHANCE_HOTKEY, 'Alt+Shift+E');
  assert.equal(DEFAULT_SETTINGS.betaPromptEnhanceHotkey, 'Alt+Shift+E');

  // Empty / whitespace disables hotkey cleanly
  assert.equal(normalizePromptEnhanceHotkey(''), '');
  assert.equal(normalizePromptEnhanceHotkey('   '), '');
  assert.equal(isValidPromptEnhanceHotkey(''), true);

  // Valid combos & canonical Ctrl+Alt+Shift+Meta+<Key> ordering
  const validCases = [
    ['Alt+Shift+E', 'Alt+Shift+E'],
    ['shift+alt+e', 'Alt+Shift+E'],
    ['Option+Shift+e', 'Alt+Shift+E'],
    ['control+shift+k', 'Ctrl+Shift+K'],
    ['Meta+Shift+Alt+Ctrl+p', 'Ctrl+Alt+Shift+Meta+P'],
    ['Cmd+Shift+E', 'Shift+Meta+E'],
    ['ctrl+alt+1', 'Ctrl+Alt+1'],
    ['shift+f8', 'Shift+F8'],
    ['Ctrl+F12', 'Ctrl+F12'],
    ['Alt+/', 'Alt+/'],
    ['Ctrl+KeyE', 'Ctrl+E'],
    ['Alt+Digit5', 'Alt+5']
  ];
  for (const [input, expected] of validCases) {
    assert.equal(normalizePromptEnhanceHotkey(input), expected, `expected ${input} -> ${expected}`);
    assert.equal(isValidPromptEnhanceHotkey(input), true);
  }

  // Platform display formatting
  assert.equal(formatPromptEnhanceHotkey('Alt+Shift+E', 'win32'), 'Alt+Shift+E');
  assert.equal(formatPromptEnhanceHotkey('Alt+Shift+E', 'linux'), 'Alt+Shift+E');
  assert.equal(formatPromptEnhanceHotkey('Alt+Shift+E', 'darwin'), 'Option+Shift+E');
  assert.equal(formatPromptEnhanceHotkey('Shift+Meta+E', 'darwin'), 'Cmd+Shift+E');
  assert.equal(formatPromptEnhanceHotkey('Ctrl+Alt+Shift+Meta+K', 'darwin'), 'Ctrl+Option+Cmd+Shift+K');
  assert.equal(formatPromptEnhanceHotkey('', 'darwin'), '');

  // Event matching including macOS Option dead-key code fallback
  assert.equal(matchPromptEnhanceHotkey({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'E', code: 'KeyE' }, 'Alt+Shift+E'), true);
  assert.equal(matchPromptEnhanceHotkey({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'Dead', code: 'KeyE' }, 'Alt+Shift+E'), true);
  assert.equal(matchPromptEnhanceHotkey({ altKey: true, shiftKey: true, ctrlKey: true, metaKey: false, key: 'E', code: 'KeyE' }, 'Alt+Shift+E'), false);
  assert.equal(matchPromptEnhanceHotkey({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'E', code: 'KeyE' }, ''), false);

  // Reject bare keys, Shift-only printable chars, forbidden keys, malformed tokens, and critical reserved combos
  const invalidCases = [
    ['E', 'modifier-required'],
    ['5', 'modifier-required'],
    ['F5', 'modifier-required'],
    ['Shift+E', 'modifier-required'],
    ['Shift+1', 'modifier-required'],
    ['Enter', 'unsupported-key'],
    ['Ctrl+Enter', 'unsupported-key'],
    ['Escape', 'unsupported-key'],
    ['Alt+Escape', 'unsupported-key'],
    ['Tab', 'unsupported-key'],
    ['Ctrl+Tab', 'unsupported-key'],
    ['Backspace', 'unsupported-key'],
    ['Ctrl+Backspace', 'unsupported-key'],
    ['Space', 'unsupported-key'],
    ['Ctrl+Space', 'unsupported-key'],
    ['Ctrl+C', 'reserved'],
    ['Ctrl+V', 'reserved'],
    ['Ctrl+X', 'reserved'],
    ['Ctrl+A', 'reserved'],
    ['Ctrl+Z', 'reserved'],
    ['Ctrl+Y', 'reserved'],
    ['Ctrl+W', 'reserved'],
    ['Ctrl+R', 'reserved'],
    ['Ctrl+Q', 'reserved'],
    ['Meta+C', 'reserved'],
    ['Meta+V', 'reserved'],
    ['Meta+X', 'reserved'],
    ['Meta+A', 'reserved'],
    ['Meta+Z', 'reserved'],
    ['Meta+W', 'reserved'],
    ['Meta+R', 'reserved'],
    ['Meta+Q', 'reserved'],
    ['Cmd+Q', 'reserved'],
    ['Alt+F4', 'reserved'],
    ['Ctrl', 'invalid'],
    ['Alt+Shift', 'invalid'],
    ['Ctrl+A+B', 'invalid'],
    ['Ctrl+Ctrl+E', 'invalid'],
    ['Alt+Shift+', 'invalid'],
    ['+E', 'invalid'],
    ['Ctrl+E\n', 'invalid'],
    [null, 'invalid'],
    [123, 'invalid']
  ];
  for (const [bad, reason] of invalidCases) {
    assert.equal(normalizePromptEnhanceHotkey(bad), null, `expected null for ${JSON.stringify(bad)}`);
    assert.equal(isValidPromptEnhanceHotkey(bad), false, `expected invalid for ${JSON.stringify(bad)}`);
    assert.deepEqual(validatePromptEnhanceHotkey(bad), { ok: false, reason }, `reason mismatch for ${JSON.stringify(bad)}`);
  }

  // Settings store persistence, canonicalization, invalid rejection, export/import & reset
  const dir = mkdtempSync(join(tmpdir(), 'agy-enhance-hotkey-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().betaPromptEnhanceHotkey, 'Alt+Shift+E');

    assert.equal(store.set({ betaPromptEnhanceHotkey: 'shift+ctrl+k' }).betaPromptEnhanceHotkey, 'Ctrl+Shift+K');
    assert.equal(createSettingsStore(dir).get().betaPromptEnhanceHotkey, 'Ctrl+Shift+K');

    assert.equal(store.set({ betaPromptEnhanceHotkey: '' }).betaPromptEnhanceHotkey, '');
    assert.equal(createSettingsStore(dir).get().betaPromptEnhanceHotkey, '');

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    for (const bad of ['Ctrl+C', 'Meta+Q', 'Enter', 'E', 'Shift+E', 'Ctrl+Space', 42, null]) {
      assert.throws(() => store.set({ betaPromptEnhanceHotkey: bad }), /设置/, `store.set must reject ${JSON.stringify(bad)}`);
    }
    assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

    store.set({ betaPromptEnhanceHotkey: 'Alt+Shift+K' });
    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.0-beta.8' });
    assert.equal(exported.settings.betaPromptEnhanceHotkey, 'Alt+Shift+K');

    const importedGood = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { betaPromptEnhanceHotkey: 'control+alt+p' }
    });
    assert.deepEqual(importedGood.patch, { betaPromptEnhanceHotkey: 'Ctrl+Alt+P' });

    const importedBad = sanitizeImportedSettings({
      format: SETTINGS_EXPORT_FORMAT,
      schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
      settings: { betaPromptEnhanceHotkey: 'Ctrl+C', compact: false }
    });
    assert.deepEqual(importedBad.patch, { compact: false });
    assert.deepEqual(importedBad.skippedKeys, ['betaPromptEnhanceHotkey']);

    assert.equal(store.reset().betaPromptEnhanceHotkey, 'Alt+Shift+E');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('sidebarRunningGroupKeepRead defaults off for existing settings and exports independently of keep unread', () => {
  const key = 'sidebarRunningGroupKeepRead';
  assert.equal(DEFAULT_SETTINGS[key], false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), false);
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-keep-read-'));
  try {
    createSettingsStore(dir).set({ sidebarRunningGroup: true, sidebarRunningGroupKeepUnread: false });
    const store = createSettingsStore(dir);
    assert.equal(store.get()[key], false);
    for (const value of ['on', 1, null]) assert.throws(() => store.set({ [key]: value }), /设置/);
    assert.equal(store.set({ [key]: true })[key], true);
    assert.equal(createSettingsStore(dir).get()[key], true);
    const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.0-beta.14' });
    assert.equal(exported.settings[key], true);
    assert.equal(exported.settings.sidebarRunningGroupKeepUnread, false);
    assert.equal(sanitizeImportedSettings(exported).patch[key], true);
    exported.settings[key] = 'yes';
    assert.ok(sanitizeImportedSettings(exported).skippedKeys.includes(key));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('sidebar title prompt is optional, bounded, trimmed, and non-portable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidebar-title-prompt-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().betaSidebarTitlePrompt, '');
    assert.equal(store.set({ betaSidebarTitlePrompt: '  Keep identifiers\nUse a verb  ' }).betaSidebarTitlePrompt, 'Keep identifiers\nUse a verb');
    assert.equal(store.set({ betaSidebarTitlePrompt: 'a'.repeat(600) }).betaSidebarTitlePrompt.length, 600);
    assert.throws(() => store.set({ betaSidebarTitlePrompt: 'a'.repeat(601) }));
    assert.throws(() => store.set({ betaSidebarTitlePrompt: 'a\0b' }));
    assert.ok(NON_PORTABLE_SETTING_KEYS.has('betaSidebarTitlePrompt'));
    assert.equal(store.reset().betaSidebarTitlePrompt, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('outbound request-config overrides default off for new installs while preserving existing saved settings', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-stage-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'settings.json');
  const store = createSettingsStore(directory);
  assert.equal(store.get().stageUpdates, false);
  assert.equal(store.get().efficientIO, false);
  assert.equal(store.get().contextLimit, 0);
  // Missing or empty/corrupt files fall back to off defaults.
  for (const raw of [{}, { stageUpdates: false }, null, []]) {
    writeFileSync(file, JSON.stringify(raw));
    const loaded = store.get();
    assert.equal(loaded.stageUpdates, false);
    assert.equal(loaded.efficientIO, false);
    assert.equal(loaded.contextLimit, 0);
  }
  // Existing users who already saved explicit settings keep their preferences untouched.
  writeFileSync(file, JSON.stringify({ stageUpdates: true, efficientIO: true, contextLimit: 500000, compact: false }));
  const existing = store.get();
  assert.equal(existing.stageUpdates, true);
  assert.equal(existing.efficientIO, true);
  assert.equal(existing.contextLimit, 500000);
  assert.equal(existing.compact, false);
  // Unrelated patch keeps existing explicit preferences intact.
  const { patch } = sanitizeImportedSettings({ format: SETTINGS_EXPORT_FORMAT, schemaVersion: 1, settings: { compact: true } });
  const afterPatch = store.set(patch);
  assert.equal(afterPatch.stageUpdates, true);
  assert.equal(afterPatch.efficientIO, true);
  assert.equal(afterPatch.contextLimit, 500000);
  assert.equal(afterPatch.compact, true);
  // Reset restores the new off defaults cleanly.
  const reset = store.reset();
  assert.equal(reset.stageUpdates, false);
  assert.equal(reset.efficientIO, false);
  assert.equal(reset.contextLimit, 0);
  assert.equal(createSettingsStore(directory).get().stageUpdates, false);
});

test('AI feature effort settings validate separately and reset to auto', t => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-effort-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createSettingsStore(directory);
  for (const key of ['betaAiTranslateEffort', 'betaAiPredictEffort', 'betaAiEnhanceEffort']) {
    assert.equal(store.get()[key], '');
    for (const effort of ['none', 'low', 'xhigh', '']) assert.equal(store.set({ [key]: effort })[key], effort);
    for (const effort of ['bad', true, null, {}]) assert.throws(() => store.set({ [key]: effort }));
    store.set({ [key]: 'medium' });
  }
  assert.throws(() => store.set({ betaAiEffort: 'low' }));
  const reset = store.reset();
  for (const key of ['betaAiTranslateEffort', 'betaAiPredictEffort', 'betaAiEnhanceEffort']) assert.equal(reset[key], '');
});

test('Issue #422: externalAllowModelOverride defaults false, validates booleans, and stays portable across export/import', t => {
  assert.equal(DEFAULT_SETTINGS.externalAllowModelOverride, false);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('externalAllowModelOverride'), false, 'externalAllowModelOverride must be portable');

  const dir = mkdtempSync(join(tmpdir(), 'agy-ext-model-override-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = createSettingsStore(dir);
  assert.equal(store.get().externalAllowModelOverride, false);

  assert.equal(store.set({ externalAllowModelOverride: true }).externalAllowModelOverride, true);
  assert.equal(createSettingsStore(dir).get().externalAllowModelOverride, true);

  const before = readFileSync(join(dir, 'settings.json'), 'utf8');
  for (const bad of ['true', 'false', 1, 0, null, {}]) {
    assert.throws(() => store.set({ externalAllowModelOverride: bad }), /设置/, `expected rejection for ${JSON.stringify(bad)}`);
  }
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.38.0' });
  assert.equal(exported.settings.externalAllowModelOverride, true);

  const importedGood = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { externalAllowModelOverride: true }
  });
  assert.deepEqual(importedGood.patch, { externalAllowModelOverride: true });

  const importedBad = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { externalAllowModelOverride: 'yes', compact: false }
  });
  assert.deepEqual(importedBad.patch, { compact: false });
  assert.deepEqual(importedBad.skippedKeys, ['externalAllowModelOverride']);

  assert.equal(store.reset().externalAllowModelOverride, false);
  assert.equal(createSettingsStore(dir).get().externalAllowModelOverride, false);
});

test('Issue #447: composerHideVoiceButton defaults false, validates booleans, and stays portable across export/import', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-hide-voice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.composerHideVoiceButton, false);
  assert.equal(store.get().composerHideVoiceButton, false);
  assert.equal(store.set({ composerHideVoiceButton: true }).composerHideVoiceButton, true);
  assert.equal(createSettingsStore(dir).get().composerHideVoiceButton, true);
  assert.throws(() => store.set({ composerHideVoiceButton: 'yes' }), /设置/);
  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.38.0' });
  assert.equal(exported.settings.composerHideVoiceButton, true);
  const imported = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { composerHideVoiceButton: true }
  });
  assert.deepEqual(imported.patch, { composerHideVoiceButton: true });
  assert.equal(store.reset().composerHideVoiceButton, false);
});

test('Issue #470: localizeHostUi defaults true, validates booleans, stays portable across export/import, and decouples host UI from Powertools/translation language', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-localize-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.localizeHostUi, true);
  assert.equal(store.get().localizeHostUi, true);
  assert.equal(store.set({ language: 'zh-CN', localizeHostUi: false }).localizeHostUi, false);
  assert.equal(createSettingsStore(dir).get().localizeHostUi, false);

  const before = readFileSync(join(dir, 'settings.json'), 'utf8');
  for (const bad of ['true', 'false', 1, 0, null, {}]) {
    assert.throws(() => store.set({ localizeHostUi: bad }), /设置/);
  }
  assert.equal(readFileSync(join(dir, 'settings.json'), 'utf8'), before);

  assert.equal(resolveHostUiLanguage({ enabled: true, language: 'zh-CN', localizeHostUi: true }), 'zh-CN');
  assert.equal(resolveHostUiLanguage({ enabled: true, language: 'zh-CN', localizeHostUi: false }), 'en');
  assert.equal(resolveHostUiLanguage({ enabled: false, language: 'zh-CN', localizeHostUi: true }), 'en');
  assert.equal(resolveTranslateTargetLang({ language: 'zh-CN', localizeHostUi: false, betaTranslateTargetLang: '' }), 'zh-CN');
  assert.equal(resolveTranslateTargetLang({ language: 'en', localizeHostUi: false, betaTranslateTargetLang: 'zh-CN' }), 'zh-CN');

  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.38.0' });
  assert.equal(exported.settings.localizeHostUi, false);
  const imported = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { localizeHostUi: false }
  });
  assert.deepEqual(imported.patch, { localizeHostUi: false });
  assert.equal(store.reset().localizeHostUi, true);
});

test('Issue #534: a BOM-prefixed settings file is read instead of being reset to defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-settings-534-bom-'));
  try {
    writeFileSync(join(directory, 'settings.json'), '﻿' + JSON.stringify({ sshCommandPaste: false, localHtmlPreview: true }), 'utf8');
    const settings = createSettingsStore(directory);
    assert.equal(settings.get().sshCommandPaste, false);
    settings.set({ localHtmlPreview: false });
    const saved = JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'));
    assert.equal(saved.sshCommandPaste, false, 'unrelated saved values must survive the next save');
    assert.equal(saved.localHtmlPreview, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Issue #534: a corrupt settings file falls back to the last backup and is preserved before overwrite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-settings-534-corrupt-'));
  try {
    const first = createSettingsStore(directory);
    first.set({ sshCommandPaste: false });
    writeFileSync(join(directory, 'settings.json'), '{"sshCommandPaste": fal', 'utf8');
    const settings = createSettingsStore(directory);
    assert.equal(settings.get().sshCommandPaste, false, 'backup copy is used while the main file is corrupt');
    settings.set({ localHtmlPreview: true });
    const saved = JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'));
    assert.equal(saved.sshCommandPaste, false);
    assert.equal(saved.localHtmlPreview, true);
    const preserved = readdirSync(directory).filter(name => name.startsWith('settings.json.corrupt-'));
    assert.equal(preserved.length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Issue #534: an unreadable settings file never gets overwritten with defaults', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-settings-534-unreadable-'));
  try {
    // A directory at the settings path makes every read fail with a non-ENOENT error.
    mkdirSync(join(directory, 'settings.json'));
    const settings = createSettingsStore(directory);
    assert.equal(settings.get().enabled, DEFAULT_SETTINGS.enabled);
    assert.throws(() => settings.set({ sshCommandPaste: false }));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('sidebarHideLocalMachine defaults false, validates booleans, and stays portable across export/import and WebDAV', async t => {
  const { portableSettings } = await import('../lib/webdav-snapshot.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-hide-local-machine-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.sidebarHideLocalMachine, false);
  assert.equal(store.get().sidebarHideLocalMachine, false);
  assert.equal(store.set({ sidebarHideLocalMachine: true }).sidebarHideLocalMachine, true);
  assert.equal(createSettingsStore(dir).get().sidebarHideLocalMachine, true);
  assert.throws(() => store.set({ sidebarHideLocalMachine: 'yes' }), /设置/);
  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.9' });
  assert.equal(exported.settings.sidebarHideLocalMachine, true);
  const imported = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { sidebarHideLocalMachine: true }
  });
  assert.deepEqual(imported.patch, { sidebarHideLocalMachine: true });
  assert.equal(portableSettings({ sidebarHideLocalMachine: true }, { strict: true }).sidebarHideLocalMachine, true);
  assert.equal(store.reset().sidebarHideLocalMachine, false);
});

test('confirmArchive defaults false, validates booleans, and stays portable across export/import and WebDAV', async t => {
  const { portableSettings } = await import('../lib/webdav-snapshot.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-confirm-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.confirmArchive, false);
  assert.equal(store.get().confirmArchive, false);
  assert.equal(store.set({ confirmArchive: true }).confirmArchive, true);
  assert.equal(createSettingsStore(dir).get().confirmArchive, true);
  assert.throws(() => store.set({ confirmArchive: 'yes' }), /设置/);
  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.11' });
  assert.equal(exported.settings.confirmArchive, true);
  const imported = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { confirmArchive: true }
  });
  assert.deepEqual(imported.patch, { confirmArchive: true });
  assert.equal(portableSettings({ confirmArchive: true }, { strict: true }).confirmArchive, true);
  assert.equal(store.reset().confirmArchive, false);
});

test('Issue #780: contextLimit supports 400000 (400K) preset across validation, persistence, export/import, and WebDAV', async t => {
  const { portableSettings } = await import('../lib/webdav-snapshot.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-ctx-400k-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(store.set({ contextLimit: 400000 }).contextLimit, 400000);
  assert.equal(createSettingsStore(dir).get().contextLimit, 400000);
  const exported = exportSettingsPayload(store.get(), { pluginVersion: '2.20.14' });
  assert.equal(exported.settings.contextLimit, 400000);
  const imported = sanitizeImportedSettings({
    format: SETTINGS_EXPORT_FORMAT,
    schemaVersion: SETTINGS_EXPORT_SCHEMA_VERSION,
    settings: { contextLimit: 400000 }
  });
  assert.deepEqual(imported.patch, { contextLimit: 400000 });
  assert.equal(portableSettings({ contextLimit: 400000 }, { strict: true }).contextLimit, 400000);
});
