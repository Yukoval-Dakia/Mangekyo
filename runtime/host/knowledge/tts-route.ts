import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  configureSpeechPause,
  defaultTtsSettings,
  LlmTransportError,
  maxPcmFrameBytes,
  normalizeTtsSettings,
  ProviderTransportFailure,
  resolveTtsProtocol,
  speechOutputFormat,
  supportsPcmSpeech,
  synthesizeSpeech,
  synthesizeSpeechStream,
  ttsBaseUrl,
  type SynthesisTransportOptions,
  type TtsAudioFormat,
  type TtsResolvedProtocol,
  type TtsStoredSettings,
} from '@mangekyo/executor-llm-transport';
import type { ProviderProfile } from '@mangekyo/executor-llm-transport/settings';
import type { RoutePack } from '../core/context.ts';
import { RequestError, sendJson } from '../core/endpoint-kit.ts';
import { readHttpJsonObject } from '../core/http-kit.ts';
import { readSpeechSettings, readWorkspaceAccess, updateSpeechSettings, workspaceGrantRevision } from '../core/settings.ts';
import {
  DEFAULT_TTS_CACHE_DIR, putCachedSpeech, rememberTtsCacheDir, takeCachedSpeech,
} from '../core/tts-cache.ts';

export { purgeTtsCache } from '../core/tts-cache.ts';

type TtsRuntimeConfig = TtsStoredSettings & {
  readonly apiKey: string;
  readonly source: 'custom' | 'inherited' | 'env';
  readonly resolvedProtocol: TtsResolvedProtocol;
  readonly label: string;
};
class TtsUnavailableError extends Error {
  constructor(readonly code: 'tts_disabled' | 'tts_unconfigured') {
    super(code);
  }
}

type WorkspaceRoutes = Awaited<ReturnType<typeof readWorkspaceAccess>>['routes'];

const readGrantedRoutes = async (): Promise<WorkspaceRoutes> =>
  (await readWorkspaceAccess().catch(() => null))?.routes ?? {};

function runtimeTtsConfig(
  { settings, ttsApiKey }: Awaited<ReturnType<typeof readSpeechSettings>>,
  grantedRoutes: WorkspaceRoutes,
): TtsRuntimeConfig {
  const stored = settings.tts ?? defaultTtsSettings();
  if (!stored.enabled) throw new TtsUnavailableError('tts_disabled');
  const custom = stored.mode === 'custom';
  const baseUrl = process.env.MANGEKYO_TTS_BASE_URL?.trim() || (custom ? stored.baseUrl : '');
  const apiKey = (custom ? ttsApiKey : '') || process.env.MANGEKYO_TTS_API_KEY?.trim();
  if (baseUrl && apiKey) {
    const next = { ...stored, baseUrl: ttsBaseUrl(baseUrl) };
    return {
      ...next,
      apiKey,
      resolvedProtocol: resolveTtsProtocol(next),
      source: custom ? 'custom' : 'env',
      label: custom ? '自定义语音服务' : '环境变量语音服务',
    };
  }
  if (stored.mode === 'inherit') {
    const selected = settings.routes?.tts;
    const active = settings.providers.find(p => p.id === settings.activeProviderId);
    const candidates: (ProviderProfile | undefined)[] = selected ? [active] : [active, ...settings.providers.filter(p => p !== active)];
    for (const p of candidates) {
      if (!p || p.protocol !== 'openai' || !p.baseUrl.trim() || !p.apiKey.trim()) continue;
      // 继承的模型只读取已获准访问学习记录的 provider，撤权或未授权一律不发送朗读文本。
      if (!workspaceGrantRevision(grantedRoutes, p)) continue;
      const next = { ...stored, baseUrl: p.baseUrl, model: selected ? p.model : stored.model };
      return { ...next, apiKey: p.apiKey, source: 'inherited', resolvedProtocol: resolveTtsProtocol(next), label: p.label };
    }
  }
  throw new TtsUnavailableError('tts_unconfigured');
}

export { defaultTtsSettings };
export const resolveTtsRuntimeConfig = async (): Promise<TtsRuntimeConfig> =>
  runtimeTtsConfig(await readSpeechSettings(), await readGrantedRoutes());
export const getTtsSettings = async () => publicSpeech(await readSpeechSettings(), await readGrantedRoutes());

const voiceConfigId = (c: TtsRuntimeConfig) =>
  createHash('sha256')
    .update(JSON.stringify([c.resolvedProtocol, c.baseUrl, c.model, c.voice, c.speed, c.format, c.instructions]))
    .digest('hex');

function publicSpeech(loaded: Awaited<ReturnType<typeof readSpeechSettings>>, grantedRoutes: WorkspaceRoutes) {
  const stored = loaded.settings.tts ?? defaultTtsSettings();
  let resolved: TtsRuntimeConfig | undefined;
  try {
    resolved = runtimeTtsConfig(loaded, grantedRoutes);
  } catch (error) {
    if (!(error instanceof TtsUnavailableError)) throw error;
  }
  return {
    ...stored,
    hasApiKey: Boolean(loaded.ttsApiKey),
    available: Boolean(resolved),
    resolvedSource: resolved?.source ?? ('unconfigured' as const),
    resolvedProtocol: resolved?.resolvedProtocol ?? resolveTtsProtocol(stored),
    ...(resolved ? { resolvedBaseUrl: resolved.baseUrl, resolvedLabel: resolved.label, voiceConfigId: voiceConfigId(resolved) } : {}),
  };
}

export async function saveTtsSettings(input: Record<string, unknown>) {
  const bad = (message: string): never => {
    throw new RequestError(400, message, 'invalid_tts_settings');
  };
  const { apiKey, clearApiKey } = input;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.length > 8192 || /[\r\n\u0000]/.test(apiKey)))
    bad('语音服务密钥格式无效。');
  if (clearApiKey !== undefined && typeof clearApiKey !== 'boolean') bad('清除密钥参数格式无效。');
  try {
    return publicSpeech(
      await updateSpeechSettings((current, currentKey) => {
        const tts = normalizeTtsSettings({ ...current, ...input });
        if (tts.mode === 'custom' && !tts.baseUrl && !process.env.MANGEKYO_TTS_BASE_URL?.trim()) bad('自定义语音服务地址不能为空。');
        return { tts, apiKey: (typeof apiKey === 'string' && apiKey.trim()) || (clearApiKey === true ? '' : currentKey) };
      }),
      await readGrantedRoutes(),
    );
  } catch (error) {
    if (error instanceof LlmTransportError && error.code === 'invalid_input') return bad(error.message);
    throw error;
  }
}

type SpeakOptions = Omit<SynthesisTransportOptions, 'signal'> & {
  readonly cacheDir?: string;
  readonly carePaused?: () => Promise<boolean>;
};
const audioTypes = { mp3: 'audio/mpeg', opus: 'audio/ogg', wav: 'audio/wav' } as const;
const unconfiguredMessage = '尚未配置云端语音合成服务，请前往「我 → 设置」配置 OpenAI 兼容语音接口。';
const pcmMediaType = 'application/vnd.mangekyo.pcm-stream';
const pcmAudioFormat = 'pcm16le;rate=24000;channels=1';
let hostCarePaused: SpeakOptions['carePaused'];

export function bindTtsCarePause(read: () => Promise<boolean>): void {
  hostCarePaused = read;
  configureSpeechPause(read);
}

const acceptsPcm = (accept: string | undefined) =>
  accept?.split(',').some(range => {
    const [mediaType, ...params] = range
      .toLowerCase()
      .split(';')
      .map(p => p.trim());
    return mediaType === pcmMediaType && params.every(p => !/^q\s*=/.test(p) || Number(p.split('=')[1]) > 0);
  }) ?? false;

function pcmFrame(type: 0 | 1 | 2, payload: Buffer = Buffer.alloc(0)): Buffer {
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = type;
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function mapTtsError(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof ProviderTransportFailure && (error.httpStatus === 401 || error.httpStatus === 403))
    return { status: 502, body: { error: '语音服务鉴权未通过，请检查 API Key 后重试。', code: 'tts_upstream_auth' } };
  if (error instanceof ProviderTransportFailure && error.httpStatus === 429)
    return { status: 429, body: { error: '语音服务请求较多，请稍后再试。', code: 'tts_upstream_rate_limited' } };
  if (error instanceof LlmTransportError && (error.code === 'provider_response' || error.code === 'provider_incomplete')) {
    return {
      status: 502,
      body: { error: error.message, code: error.code === 'provider_response' ? 'tts_upstream_invalid' : 'tts_upstream_empty' },
    };
  }
  if (error instanceof TtsUnavailableError)
    return { status: 503, body: { error: error.code === 'tts_disabled' ? '云端语音合成已停用。' : unconfiguredMessage, code: error.code } };
  if (error instanceof RequestError)
    return { status: error.status, body: { error: error.message, ...(error.responseCode ? { code: error.responseCode } : {}) } };
  return { status: 502, body: { error: '语音合成暂时失败，请稍后重试。', code: 'tts_upstream_unavailable' } };
}

export function createTtsRoutePack(options: SpeakOptions = {}): RoutePack {
  const checkPause = async () => {
    if (await (options.carePaused ?? hostCarePaused)?.()) throw new RequestError(409, '照护暂停期间可继续阅读文字。', 'speech_care_paused');
  };
  const cacheDir = options.cacheDir ?? DEFAULT_TTS_CACHE_DIR;
  rememberTtsCacheDir(cacheDir);
  return kit => {
    kit.get('/api/tts/settings', async () => publicSpeech(await readSpeechSettings(), await readGrantedRoutes()));
    kit.post('/api/tts/settings', input => saveTtsSettings(input));
    kit.raw('POST', '/api/tts/speak', async (req, res: ServerResponse) => {
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      try {
        const input = await readHttpJsonObject(req, (status, message, code) => new RequestError(status, message, code), 32_768);
        const turnOnly = input.purpose === 'turn_only';
        if (
          (input.purpose !== undefined && input.purpose !== 'learning' && !turnOnly) ||
          input.sourceId !== undefined ||
          input.turnId !== undefined ||
          input.segmentId !== undefined
        ) {
          throw new RequestError(403, '此素材的朗读用途无法确认。', 'tts_purpose_denied');
        }
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (!text || text.length > 4096) throw new RequestError(400, '朗读文本须为 1–4096 个字符。', 'invalid_tts_text');
        if (input.voice !== undefined && (typeof input.voice !== 'string' || !input.voice.trim() || input.voice.trim().length > 80))
          throw new RequestError(400, '声音名称须为 1–80 个字符。');
        if (input.instructions !== undefined && (typeof input.instructions !== 'string' || input.instructions.length > 400))
          throw new RequestError(400, '朗读风格指令不能超过 400 个字符。');
        await checkPause();
        const config = runtimeTtsConfig(await readSpeechSettings(), await readGrantedRoutes());
        const voice = typeof input.voice === 'string' ? input.voice.trim() : config.voice;
        const speed = input.speed === undefined ? config.speed : input.speed;
        if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2)
          throw new RequestError(400, '语速须为 0.5–2.0。');
        const format = (input.format === undefined ? config.format : input.format) as TtsAudioFormat;
        if (format !== 'mp3' && format !== 'opus' && format !== 'wav') throw new RequestError(400, '音频格式须为 mp3、opus 或 wav。');
        const instructions = typeof input.instructions === 'string' ? input.instructions : config.instructions;
        const request = { ...config, protocol: config.resolvedProtocol, text, voice, format, speed, instructions };
        const pcm = acceptsPcm(req.headers.accept) && supportsPcmSpeech(request);
        if (turnOnly && !pcm) throw new RequestError(409, '仅本轮朗读需要流式语音配置。', 'tts_pcm_required');
        const cacheable = !turnOnly && input.cacheAudio !== false;
        const configId = voiceConfigId(config);
        if (input.voiceConfigId !== undefined && input.voiceConfigId !== configId)
          throw new RequestError(409, '语音配置已变化，请重新准备音频。', 'tts_config_changed');
        res.setHeader('Vary', 'Accept');
        const key = createHash('sha256')
          .update(JSON.stringify([config.baseUrl, config.model, voice, speed, format, instructions, text, config.resolvedProtocol]))
          .digest('hex');
        let audio = cacheable ? takeCachedSpeech(key) : undefined;
        if (!audio && cacheable) {
          const cached = await readFile(join(cacheDir, key)).catch(() => undefined);
          if (cached?.length)
            audio = { bytes: cached, format: speechOutputFormat(config.resolvedProtocol, format), protocol: config.resolvedProtocol };
        }
        const cacheHit = Boolean(audio);
        if (!audio && pcm) {
          await checkPause();
          let nextCareCheck = 0;
          await synthesizeSpeechStream(
            request,
            async (bytes, signal) => {
              if (Date.now() >= nextCareCheck) {
                await checkPause();
                nextCareCheck = Date.now() + 1000;
              }
              signal.throwIfAborted();
              if (!res.headersSent)
                res.writeHead(200, {
                  'Content-Type': pcmMediaType,
                  'X-Audio-Format': pcmAudioFormat,
                  'Cache-Control': 'no-store, no-transform',
                  'X-TTS-Protocol': 'mimo-tts',
                  'X-Accel-Buffering': 'no',
                });
              if (bytes.length + 5 > maxPcmFrameBytes) throw new Error('Oversized PCM chunk');
              if (!res.write(pcmFrame(0, bytes))) await once(res, 'drain', { signal });
            },
            { ...options, signal: controller.signal },
          );
          res.end(pcmFrame(1));
          return;
        }
        if (!audio) {
          await checkPause();
          audio = await synthesizeSpeech(request, { ...options, signal: controller.signal });
          if (cacheable) {
            putCachedSpeech(key, audio);
            await mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
            await writeFile(join(cacheDir, key), audio.bytes, { mode: 0o600 }).catch(() => {});
          }
        }
        controller.signal.throwIfAborted();
        await checkPause();
        res
          .writeHead(200, {
            'Content-Type': audioTypes[audio.format],
            'Cache-Control': cacheable ? 'private, max-age=86400' : 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-TTS-Cache': cacheHit ? 'hit' : 'miss',
            'X-TTS-Protocol': audio.protocol,
            'X-TTS-Config': configId,
          })
          .end(audio.bytes);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (res.headersSent) {
          res.end(
            pcmFrame(2, Buffer.from(error instanceof RequestError ? (error.responseCode ?? 'tts_stream_failed') : 'tts_stream_failed')),
          );
          return;
        }
        const mapped = mapTtsError(error);
        sendJson(res, mapped.status, mapped.body);
      } finally {
        res.off('close', close);
      }
    });
  };
}
