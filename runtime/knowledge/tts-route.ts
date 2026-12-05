import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutePack } from '../host-core/context.ts';
import { readHttpJsonObject } from '../host-core/http-kit.ts';
import { RequestError, sendJson } from '../host-core/endpoint-kit.ts';
import {
  getTtsSettings, resolveTtsRuntimeConfig, saveTtsSettings, TtsUnavailableError,
  type TtsAudioFormat, type TtsResolvedProtocol, type TtsRuntimeConfig,
} from '../host-core/tts-settings.ts';

type FetchImpl = typeof fetch;
type SpeakOptions = { readonly fetchImpl?: FetchImpl; readonly cacheDir?: string };
type Audio = { readonly bytes: Buffer; readonly format: 'mp3' | 'wav' | 'opus'; readonly protocol: TtsResolvedProtocol };
const audioTypes = { mp3: 'audio/mpeg', opus: 'audio/ogg', wav: 'audio/wav' } as const;
const unconfiguredMessage = '尚未配置云端语音合成服务，请前往「我 → 设置」配置 OpenAI 兼容语音接口。';
const memory = new Map<string, Audio>();

function endpoint(baseUrl: string, protocol: TtsResolvedProtocol) {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = protocol === 'mimo-tts' ? '/chat/completions' : '/audio/speech';
  return base.endsWith(suffix) ? base : base + suffix;
}
function validSpeed(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.5 || value > 2) throw new RequestError(400, '语速须为 0.5–2.0。');
  return value;
}
function validFormat(value: unknown, fallback: TtsAudioFormat): TtsAudioFormat {
  if (value === undefined) return fallback;
  if (value === 'mp3' || value === 'opus' || value === 'wav') return value;
  throw new RequestError(400, '音频格式须为 mp3、opus 或 wav。');
}
function mimoPayload(config: TtsRuntimeConfig, text: string, voice: string, format: TtsAudioFormat, speed: number, instructions: string) {
  const voicedesign = config.model === 'mimo-v2.5-tts-voicedesign';
  const style = instructions || (voicedesign ? '温和沉稳、吐字清晰的中文伴读声音，语速自然适中。' : '');
  const speedHint = speed !== 1 && !/(语速|speed)/i.test(style) ? `${style ? '\n' : ''}请以${speed}倍语速朗读。` : '';
  return {
    model: config.model,
    messages: [...(style || speedHint ? [{ role: 'user', content: style + speedHint }] : []), { role: 'assistant', content: text }],
    audio: { format: format === 'opus' ? 'wav' : format, ...(voicedesign ? {} : { voice: voice || 'mimo_default' }) },
  };
}
function openaiPayload(config: TtsRuntimeConfig, text: string, voice: string, format: TtsAudioFormat, speed: number, instructions: string) {
  return { model: config.model, input: text, voice, response_format: format, speed, ...(instructions ? { instructions } : {}) };
}

async function decode(response: Response, protocol: TtsResolvedProtocol, requested: TtsAudioFormat): Promise<Audio> {
  if (protocol === 'openai-speech') return { bytes: Buffer.from(await response.arrayBuffer()), format: requested, protocol };
  let body: unknown;
  try { body = await response.json(); } catch { throw new RequestError(502, '语音服务返回了无法识别的响应，请稍后重试。', 'tts_upstream_invalid'); }
  const root = body as { choices?: { message?: { audio?: { data?: unknown } } }[] };
  let data = root?.choices?.[0]?.message?.audio?.data as string | undefined;
  if (typeof data !== 'string' || !data.trim()) throw new RequestError(502, '语音服务未返回音频，请稍后重试。', 'tts_upstream_empty');
  data = data.replace(/^data:audio\/[^;]+;base64,/i, '');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) throw new RequestError(502, '语音服务未返回有效音频，请稍后重试。', 'tts_upstream_empty');
  return { bytes, format: requested === 'mp3' ? 'mp3' : 'wav', protocol };
}

export function createTtsRoutePack(options: SpeakOptions = {}): RoutePack {
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheDir = options.cacheDir ?? join(tmpdir(), 'mangekyo-tts-cache');
  return kit => {
    kit.get('/api/tts/settings', () => getTtsSettings());
    kit.post('/api/tts/settings', input => saveTtsSettings(input));
    kit.raw('POST', '/api/tts/speak', async (req, res) => {
      try {
        const input = await readHttpJsonObject(req, (status, message, code) => new RequestError(status, message, code), 32_768);
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (!text || text.length > 4096) throw new RequestError(400, '朗读文本须为 1–4096 个字符。', 'invalid_tts_text');
        if (input.voice !== undefined && (typeof input.voice !== 'string' || !input.voice.trim() || input.voice.trim().length > 80)) throw new RequestError(400, '声音名称须为 1–80 个字符。');
        if (input.instructions !== undefined && (typeof input.instructions !== 'string' || input.instructions.length > 400)) throw new RequestError(400, '朗读风格指令不能超过 400 个字符。');
        const config = await resolveTtsRuntimeConfig();
        const voice = typeof input.voice === 'string' ? input.voice.trim() : config.voice;
        const speed = validSpeed(input.speed, config.speed);
        const format = validFormat(input.format, config.format);
        const instructions = typeof input.instructions === 'string' ? input.instructions : config.instructions;
        const key = createHash('sha256').update(JSON.stringify([config.baseUrl, config.model, voice, speed, format, instructions, text, config.resolvedProtocol])).digest('hex');
        let audio = memory.get(key);
        let cacheHit = Boolean(audio);
        if (audio) {
          memory.delete(key);
          memory.set(key, audio);
        } else {
          const cached = await readFile(join(cacheDir, key)).catch(() => undefined);
          if (cached) {
            audio = { bytes: cached, format: format === 'opus' && config.resolvedProtocol === 'mimo-tts' ? 'wav' : format, protocol: config.resolvedProtocol };
            cacheHit = true;
          }
        }
        if (!audio) {
          let response: Response;
          try {
            response = await fetchImpl(endpoint(config.baseUrl, config.resolvedProtocol), {
              method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(config.resolvedProtocol === 'mimo-tts' ? mimoPayload(config, text, voice, format, speed, instructions) : openaiPayload(config, text, voice, format, speed, instructions)),
              signal: AbortSignal.timeout(30_000),
            });
          } catch { throw new RequestError(502, '语音服务暂时无法连接，请稍后重试。', 'tts_upstream_unavailable'); }
          if (response.status === 401 || response.status === 403) throw new RequestError(502, '语音服务鉴权未通过，请检查 API Key 后重试。', 'tts_upstream_auth');
          if (response.status === 429) throw new RequestError(429, '语音服务请求较多，请稍后再试。', 'tts_upstream_rate_limited');
          if (!response.ok) throw new RequestError(502, '语音服务暂时不可用，请稍后重试。', 'tts_upstream_unavailable');
          audio = await decode(response, config.resolvedProtocol, format);
          memory.set(key, audio);
          if (memory.size > 48) memory.delete(memory.keys().next().value!);
          await mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
          await writeFile(join(cacheDir, key), audio.bytes, { mode: 0o600 }).catch(() => {});
        }
        res.writeHead(200, {
          'Content-Type': audioTypes[audio.format], 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'X-TTS-Cache': cacheHit ? 'hit' : 'miss', 'X-TTS-Protocol': audio.protocol,
        }).end(audio.bytes);
      } catch (error) {
        if (error instanceof TtsUnavailableError) {
          sendJson(res, 503, { error: error.code === 'tts_disabled' ? '云端语音合成已停用。' : unconfiguredMessage, code: error.code });
          return;
        }
        if (error instanceof RequestError) { sendJson(res, error.status, { error: error.message, ...(error.responseCode ? { code: error.responseCode } : {}) }); return; }
        sendJson(res, 502, { error: '语音合成暂时失败，请稍后重试。', code: 'tts_upstream_unavailable' });
      }
    });
  };
}
