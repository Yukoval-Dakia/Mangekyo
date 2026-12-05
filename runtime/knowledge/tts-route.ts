import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutePack } from '../host-core/context.ts';
import { readHttpJsonObject } from '../host-core/http-kit.ts';
import { RequestError, sendJson } from '../host-core/endpoint-kit.ts';
import { LlmTransportError, ProviderTransportFailure, speechOutputFormat, synthesizeSpeech, type SpeechAudio, type SynthesisTransportOptions, type TtsAudioFormat } from '@mangekyo/executor-llm-transport';
import { getTtsSettings, resolveTtsRuntimeConfig, saveTtsSettings, TtsUnavailableError } from '../host-core/tts-settings.ts';

type SpeakOptions = Omit<SynthesisTransportOptions, 'signal'> & { readonly cacheDir?: string };
const audioTypes = { mp3: 'audio/mpeg', opus: 'audio/ogg', wav: 'audio/wav' } as const;
const unconfiguredMessage = '尚未配置云端语音合成服务，请前往「我 → 设置」配置 OpenAI 兼容语音接口。';
const memory = new Map<string, SpeechAudio>();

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
export function createTtsRoutePack(options: SpeakOptions = {}): RoutePack {
  const cacheDir = options.cacheDir ?? join(tmpdir(), 'mangekyo-tts-cache');
  return kit => {
    kit.get('/api/tts/settings', () => getTtsSettings());
    kit.post('/api/tts/settings', input => saveTtsSettings(input));
    kit.raw('POST', '/api/tts/speak', async (req, res) => {
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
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
            audio = { bytes: cached, format: speechOutputFormat(config.resolvedProtocol, format), protocol: config.resolvedProtocol };
            cacheHit = true;
          }
        }
        if (!audio) {
          audio = await synthesizeSpeech({ ...config, protocol: config.resolvedProtocol, text, voice, format, speed, instructions },
            { ...options, signal: controller.signal });
          memory.set(key, audio);
          if (memory.size > 48) memory.delete(memory.keys().next().value!);
          await mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
          await writeFile(join(cacheDir, key), audio.bytes, { mode: 0o600 }).catch(() => {});
        }
        res.writeHead(200, {
          'Content-Type': audioTypes[audio.format], 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'X-TTS-Cache': cacheHit ? 'hit' : 'miss', 'X-TTS-Protocol': audio.protocol,
        }).end(audio.bytes);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ProviderTransportFailure && (error.httpStatus === 401 || error.httpStatus === 403)) {
          sendJson(res, 502, { error: '语音服务鉴权未通过，请检查 API Key 后重试。', code: 'tts_upstream_auth' });
          return;
        }
        if (error instanceof ProviderTransportFailure && error.httpStatus === 429) {
          sendJson(res, 429, { error: '语音服务请求较多，请稍后再试。', code: 'tts_upstream_rate_limited' });
          return;
        }
        if (error instanceof LlmTransportError && (error.code === 'provider_response' || error.code === 'provider_incomplete')) {
          sendJson(res, 502, { error: error.message, code: error.code === 'provider_response' ? 'tts_upstream_invalid' : 'tts_upstream_empty' });
          return;
        }
        if (error instanceof TtsUnavailableError) {
          sendJson(res, 503, { error: error.code === 'tts_disabled' ? '云端语音合成已停用。' : unconfiguredMessage, code: error.code });
          return;
        }
        if (error instanceof RequestError) { sendJson(res, error.status, { error: error.message, ...(error.responseCode ? { code: error.responseCode } : {}) }); return; }
        sendJson(res, 502, { error: '语音合成暂时失败，请稍后重试。', code: 'tts_upstream_unavailable' });
      } finally {
        res.off('close', close);
      }
    });
  };
}
