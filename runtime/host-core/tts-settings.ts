import { createCredentialVault } from '@mangekyo/executor-connectors';
import { readJsonConfig, writeJsonConfig } from '@mangekyo/executor-llm-transport/local-config';
import type { ProviderProfile } from '@mangekyo/executor-llm-transport/settings';
import { RequestError } from './endpoint-kit.ts';
import { loadSettings } from './settings.ts';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type TtsProtocol = 'auto' | 'openai-speech' | 'mimo-tts';
export type TtsResolvedProtocol = Exclude<TtsProtocol, 'auto'>;
export type TtsAudioFormat = 'mp3' | 'opus' | 'wav';
export type TtsSettingsPublic = {
  readonly enabled: boolean;
  readonly mode: 'inherit' | 'custom';
  readonly protocol: TtsProtocol;
  readonly baseUrl: string;
  readonly model: string;
  readonly voice: string;
  readonly speed: number;
  readonly format: TtsAudioFormat;
  readonly instructions: string;
  readonly hasApiKey: boolean;
  readonly available: boolean;
  readonly resolvedSource: 'custom' | 'inherited' | 'env' | 'unconfigured';
  readonly resolvedProtocol: TtsResolvedProtocol;
  readonly resolvedBaseUrl?: string;
  readonly resolvedLabel?: string;
};

export type TtsStoredSettings = Omit<TtsSettingsPublic, 'hasApiKey' | 'available' | 'resolvedSource' | 'resolvedProtocol' | 'resolvedBaseUrl' | 'resolvedLabel'>;
export type TtsRuntimeConfig = TtsStoredSettings & {
  readonly apiKey: string;
  readonly source: Exclude<TtsSettingsPublic['resolvedSource'], 'unconfigured'>;
  readonly resolvedProtocol: TtsResolvedProtocol;
  readonly label: string;
};

export const defaultTtsSettings = (): TtsStoredSettings => ({
  enabled: true, mode: 'inherit', protocol: 'auto', baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy', speed: 1, format: 'mp3', instructions: '',
});

export function resolveTtsProtocol(settings: Pick<TtsStoredSettings, 'protocol' | 'model' | 'baseUrl'>): TtsResolvedProtocol {
  if (settings.protocol !== 'auto') return settings.protocol;
  return settings.model.toLowerCase().includes('mimo') || settings.baseUrl.toLowerCase().includes('xiaomimimo') ? 'mimo-tts' : 'openai-speech';
}

const ttsFile = () => process.env.MANGEKYO_TTS_SETTINGS_FILE?.trim()
  || (process.env.MANGEKYO_SETTINGS_FILE?.trim() ? join(dirname(process.env.MANGEKYO_SETTINGS_FILE.trim()), 'tts.json') : join(homedir(), '.config', 'mangekyo', 'tts.json'));
const ttsVault = () => createCredentialVault({ dir: join(dirname(ttsFile()), 'vault') });
const bad = (message: string): never => { throw new RequestError(400, message, 'invalid_tts_settings'); };

function baseUrl(value: unknown, allowEmpty = false) {
  if (allowEmpty && value === '') return '';
  if (typeof value !== 'string') return bad('语音服务地址格式无效。');
  let url: URL;
  try { url = new URL(value.trim()); } catch { return bad('语音服务地址须是有效的 HTTP(S) URL。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return bad('语音服务地址须是有效的 HTTP(S) URL。');
  return url.href.replace(/\/+$/, '');
}
const text = (value: unknown, max: number, label: string, fallback = '') => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) return bad(`${label}须为 1–${max} 个字符。`);
  return value.trim();
};
const speed = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 2 ? value : bad('语速须为 0.5–2.0。');
const format = (value: unknown): TtsAudioFormat => value === 'mp3' || value === 'opus' || value === 'wav' ? value : bad('音频格式须为 mp3、opus 或 wav。');
const protocol = (value: unknown): TtsProtocol => value === 'auto' || value === 'openai-speech' || value === 'mimo-tts' ? value : bad('语音协议无效。');
const instructions = (value: unknown) => typeof value === 'string' && value.length <= 400 ? value : bad('朗读风格指令不能超过 400 个字符。');

function normalize(value: unknown): TtsStoredSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad('语音设置格式无效。');
  const input = value as Record<string, unknown>;
  const defaults = defaultTtsSettings();
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : bad('语音开关格式无效。'),
    mode: input.mode === 'inherit' || input.mode === 'custom' ? input.mode : bad('语音配置模式无效。'),
    protocol: protocol(input.protocol), baseUrl: baseUrl(input.baseUrl, true),
    model: text(input.model, 120, '语音模型'), voice: text(input.voice, 80, '声音名称'), speed: speed(input.speed), format: format(input.format), instructions: instructions(input.instructions ?? defaults.instructions),
  };
}

export async function loadTtsStoredSettings(): Promise<TtsStoredSettings> {
  return readJsonConfig(ttsFile(), defaultTtsSettings, normalize);
}

export class TtsUnavailableError extends Error {
  constructor(readonly code: 'tts_disabled' | 'tts_unconfigured') { super(code); }
}

function customConfig(stored: TtsStoredSettings): TtsRuntimeConfig | undefined {
  const url = process.env.MANGEKYO_TTS_BASE_URL?.trim() || stored.baseUrl;
  const apiKey = ttsVault().resolveSecretSync('cloud-tts', 'apiKey', ['MANGEKYO_TTS_API_KEY']) || '';
  if (!url || !apiKey) return undefined;
  return { ...stored, baseUrl: baseUrl(url), apiKey, source: 'custom', resolvedProtocol: resolveTtsProtocol({ ...stored, baseUrl: url }), label: '自定义语音服务' };
}
function inheritedConfig(stored: TtsStoredSettings, provider: ProviderProfile): TtsRuntimeConfig | undefined {
  if (provider.protocol !== 'openai' || !provider.baseUrl.trim() || !provider.apiKey.trim()) return undefined;
  return { ...stored, baseUrl: provider.baseUrl, apiKey: provider.apiKey, source: 'inherited', resolvedProtocol: resolveTtsProtocol({ ...stored, baseUrl: provider.baseUrl }), label: provider.label };
}

export async function resolveTtsRuntimeConfig(): Promise<TtsRuntimeConfig> {
  const stored = await loadTtsStoredSettings();
  if (!stored.enabled) throw new TtsUnavailableError('tts_disabled');
  if (stored.mode === 'custom') {
    const custom = customConfig(stored);
    if (custom) return custom;
    throw new TtsUnavailableError('tts_unconfigured');
  }
  const envUrl = process.env.MANGEKYO_TTS_BASE_URL?.trim();
  const envKey = process.env.MANGEKYO_TTS_API_KEY?.trim();
  if (envUrl && envKey) return { ...stored, baseUrl: baseUrl(envUrl), apiKey: envKey, source: 'env', resolvedProtocol: resolveTtsProtocol({ ...stored, baseUrl: envUrl }), label: '环境变量语音服务' };
  const settings = await loadSettings();
  const active = settings.providers.find(provider => provider.id === settings.activeProviderId);
  for (const provider of [active, ...settings.providers.filter(provider => provider.id !== active?.id)]) {
    if (provider) {
      const inherited = inheritedConfig(stored, provider);
      if (inherited) return inherited;
    }
  }
  throw new TtsUnavailableError('tts_unconfigured');
}

export async function getTtsSettings(): Promise<TtsSettingsPublic> {
  const stored = await loadTtsStoredSettings();
  let resolved: TtsRuntimeConfig | undefined;
  try { resolved = await resolveTtsRuntimeConfig(); } catch (error) {
    if (!(error instanceof TtsUnavailableError)) throw error;
  }
  return {
    ...stored, hasApiKey: Boolean(ttsVault().resolveSecretSync('cloud-tts', 'apiKey', [])), available: Boolean(resolved),
    resolvedSource: resolved?.source ?? 'unconfigured', resolvedProtocol: resolved?.resolvedProtocol ?? resolveTtsProtocol(stored),
    ...(resolved ? { resolvedBaseUrl: resolved.baseUrl, resolvedLabel: resolved.label } : {}),
  };
}

let updating: Promise<unknown> = Promise.resolve();
export function saveTtsSettings(input: Record<string, unknown>): Promise<TtsSettingsPublic> {
  const update = updating.then(async () => {
    const prior = await loadTtsStoredSettings();
    const candidate = { ...prior, ...input } as Record<string, unknown>;
    if (input.apiKey !== undefined && (typeof input.apiKey !== 'string' || input.apiKey.length > 8192 || /[\r\n\u0000]/.test(input.apiKey))) bad('语音服务密钥格式无效。');
    delete candidate.apiKey;
    delete candidate.clearApiKey;
    const next = normalize(candidate);
    if (next.mode === 'custom' && !next.baseUrl && !process.env.MANGEKYO_TTS_BASE_URL?.trim()) bad('自定义语音服务地址不能为空。');
    if (input.clearApiKey !== undefined && typeof input.clearApiKey !== 'boolean') bad('清除密钥参数格式无效。');
    const vault = ttsVault();
    if (input.clearApiKey === true) vault.deleteSync('cloud-tts');
    if (typeof input.apiKey === 'string' && input.apiKey.trim()) vault.setSync('cloud-tts', { apiKey: input.apiKey.trim() });
    await writeJsonConfig(ttsFile(), next);
    return getTtsSettings();
  });
  updating = update.catch(() => {});
  return update;
}
