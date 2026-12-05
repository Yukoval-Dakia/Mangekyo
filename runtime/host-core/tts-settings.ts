import { createHash } from 'node:crypto';
import {
  defaultTtsSettings, LlmTransportError, normalizeTtsSettings, resolveTtsProtocol, ttsBaseUrl,
  type TtsAudioFormat, type TtsProtocol, type TtsResolvedProtocol, type TtsStoredSettings,
} from '@mangekyo/executor-llm-transport';
import type { ProviderProfile } from '@mangekyo/executor-llm-transport/settings';
import { RequestError } from './endpoint-kit.ts';
import { readSpeechSettings, updateSpeechSettings } from './settings.ts';

export { defaultTtsSettings };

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
  readonly voiceConfigId?: string;
};

export type TtsRuntimeConfig = TtsStoredSettings & {
  readonly apiKey: string;
  readonly source: Exclude<TtsSettingsPublic['resolvedSource'], 'unconfigured'>;
  readonly resolvedProtocol: TtsResolvedProtocol;
  readonly label: string;
};

export class TtsUnavailableError extends Error {
  constructor(readonly code: 'tts_disabled' | 'tts_unconfigured') { super(code); }
}

type LoadedSpeech = Awaited<ReturnType<typeof readSpeechSettings>>;

function inheritedConfig(stored: TtsStoredSettings, provider: ProviderProfile, routed: boolean): TtsRuntimeConfig | undefined {
  if (provider.protocol !== 'openai' || !provider.baseUrl.trim() || !provider.apiKey.trim()) return undefined;
  const next = { ...stored, baseUrl: provider.baseUrl, model: routed ? provider.model : stored.model };
  return { ...next, apiKey: provider.apiKey, source: 'inherited', resolvedProtocol: resolveTtsProtocol(next), label: provider.label };
}

function runtimeConfig({ settings, ttsApiKey }: LoadedSpeech): TtsRuntimeConfig {
  const stored = settings.tts ?? defaultTtsSettings();
  if (!stored.enabled) throw new TtsUnavailableError('tts_disabled');
  const envUrl = process.env.MANGEKYO_TTS_BASE_URL?.trim();
  const envKey = process.env.MANGEKYO_TTS_API_KEY?.trim();
  const baseUrl = envUrl || (stored.mode === 'custom' ? stored.baseUrl : '');
  const apiKey = (stored.mode === 'custom' ? ttsApiKey : '') || envKey;
  if (baseUrl && apiKey) {
    const next = { ...stored, baseUrl: ttsBaseUrl(baseUrl) };
    return { ...next, apiKey, resolvedProtocol: resolveTtsProtocol(next),
      source: stored.mode === 'custom' ? 'custom' : 'env',
      label: stored.mode === 'custom' ? '自定义语音服务' : '环境变量语音服务' };
  }
  if (stored.mode === 'inherit') {
    const selected = settings.routes?.tts;
    const active = settings.providers.find(provider => provider.id === settings.activeProviderId);
    const candidates = selected ? [active] : [active, ...settings.providers.filter(provider => provider !== active)];
    for (const provider of candidates) {
      const inherited = provider && inheritedConfig(stored, provider, Boolean(selected));
      if (inherited) return inherited;
    }
  }
  throw new TtsUnavailableError('tts_unconfigured');
}

export async function resolveTtsRuntimeConfig(): Promise<TtsRuntimeConfig> {
  return runtimeConfig(await readSpeechSettings());
}

export function voiceConfigId(config: TtsRuntimeConfig): string {
  return createHash('sha256').update(JSON.stringify([
    config.resolvedProtocol, config.baseUrl, config.model, config.voice, config.speed, config.format, config.instructions,
  ])).digest('hex');
}

function publicSpeech(loaded: LoadedSpeech): TtsSettingsPublic {
  const stored = loaded.settings.tts ?? defaultTtsSettings();
  let resolved: TtsRuntimeConfig | undefined;
  try { resolved = runtimeConfig(loaded); } catch (error) {
    if (!(error instanceof TtsUnavailableError)) throw error;
  }
  return {
    ...stored, hasApiKey: Boolean(loaded.ttsApiKey), available: Boolean(resolved),
    resolvedSource: resolved?.source ?? 'unconfigured', resolvedProtocol: resolved?.resolvedProtocol ?? resolveTtsProtocol(stored),
    ...(resolved ? { resolvedBaseUrl: resolved.baseUrl, resolvedLabel: resolved.label, voiceConfigId: voiceConfigId(resolved) } : {}),
  };
}

export async function getTtsSettings(): Promise<TtsSettingsPublic> {
  return publicSpeech(await readSpeechSettings());
}

export async function saveTtsSettings(input: Record<string, unknown>): Promise<TtsSettingsPublic> {
  const bad = (message: string): never => { throw new RequestError(400, message, 'invalid_tts_settings'); };
  const { apiKey, clearApiKey } = input;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 8192 || /[\r\n\u0000]/.test(apiKey))) bad('语音服务密钥格式无效。');
  if (clearApiKey !== undefined && typeof clearApiKey !== 'boolean') bad('清除密钥参数格式无效。');
  try {
    return publicSpeech(await updateSpeechSettings((current, currentKey) => {
      const tts = normalizeTtsSettings({ ...current, ...input });
      if (tts.mode === 'custom' && !tts.baseUrl && !process.env.MANGEKYO_TTS_BASE_URL?.trim()) bad('自定义语音服务地址不能为空。');
      return { tts, apiKey: (typeof apiKey === 'string' && apiKey.trim()) || (clearApiKey === true ? '' : currentKey) };
    }));
  } catch (error) {
    if (error instanceof LlmTransportError && error.code === 'invalid_input') return bad(error.message);
    throw error;
  }
}
