import { assertSafeEndpointUrl } from '@mangekyo/executor-connectors/http';
import { LlmTransportError } from './provider.ts';

export type TtsProtocol = 'auto' | 'openai-speech' | 'mimo-tts';
export type TtsResolvedProtocol = Exclude<TtsProtocol, 'auto'>;
export type TtsAudioFormat = 'mp3' | 'opus' | 'wav';
export type TtsStoredSettings = {
  readonly enabled: boolean;
  readonly mode: 'inherit' | 'custom';
  readonly protocol: TtsProtocol;
  readonly baseUrl: string;
  readonly model: string;
  readonly voice: string;
  readonly speed: number;
  readonly format: TtsAudioFormat;
  readonly instructions: string;
};

export const defaultTtsSettings = (): TtsStoredSettings => ({
  enabled: true, mode: 'inherit', protocol: 'auto', baseUrl: '', model: 'gpt-4o-mini-tts', voice: 'alloy', speed: 1, format: 'mp3', instructions: '',
});

export function resolveTtsProtocol(settings: Pick<TtsStoredSettings, 'protocol' | 'model' | 'baseUrl'>): TtsResolvedProtocol {
  if (settings.protocol !== 'auto') return settings.protocol;
  return settings.model.toLowerCase().includes('mimo') || settings.baseUrl.toLowerCase().includes('xiaomimimo') ? 'mimo-tts' : 'openai-speech';
}

const bad = (message: string): never => { throw new LlmTransportError('invalid_input', message); };

export function ttsBaseUrl(value: unknown, allowEmpty = false) {
  if (allowEmpty && value === '') return '';
  if (typeof value !== 'string' || value.length > 2000) return bad('语音服务地址格式无效。');
  try { return assertSafeEndpointUrl(value.trim()).href.replace(/\/+$/, ''); }
  catch { return bad('语音服务地址须使用 HTTPS 或本机 HTTP。'); }
}
const text = (value: unknown, max: number, label: string) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) return bad(`${label}须为 1–${max} 个字符。`);
  return value.trim();
};
const speed = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 2 ? value : bad('语速须为 0.5–2.0。');
const format = (value: unknown): TtsAudioFormat => value === 'mp3' || value === 'opus' || value === 'wav' ? value : bad('音频格式须为 mp3、opus 或 wav。');
const protocol = (value: unknown): TtsProtocol => value === 'auto' || value === 'openai-speech' || value === 'mimo-tts' ? value : bad('语音协议无效。');
const instructions = (value: unknown) => typeof value === 'string' && value.length <= 400 ? value : bad('朗读风格指令不能超过 400 个字符。');

export function normalizeTtsSettings(value: unknown): TtsStoredSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad('语音设置格式无效。');
  const input = value as Record<string, unknown>;
  const defaults = defaultTtsSettings();
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : bad('语音开关格式无效。'),
    mode: input.mode === 'inherit' || input.mode === 'custom' ? input.mode : bad('语音配置模式无效。'),
    protocol: protocol(input.protocol), baseUrl: ttsBaseUrl(input.baseUrl, true),
    model: text(input.model, 120, '语音模型'), voice: text(input.voice, 80, '声音名称'), speed: speed(input.speed), format: format(input.format), instructions: instructions(input.instructions ?? defaults.instructions),
  };
}

