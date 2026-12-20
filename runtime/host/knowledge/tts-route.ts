import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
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
  type TtsResolvedProtocol,
  type TtsStoredSettings,
} from '@mangekyo/executor-llm-transport';
import type { RoutePack } from '../core/context.ts';
import { RequestError, requestError, sendJson } from '../core/endpoint-kit.ts';
import { readHttpJsonObject } from '../core/http-kit.ts';
import { studioLearner } from '../core/identity.ts';
import { readSpeechSettings, readWorkspaceAccess, updateSpeechSettings, workspaceGrantRevision } from '../core/settings.ts';
import {
  DEFAULT_TTS_CACHE_DIR, learnerTtsCacheDir, peekCachedSpeech, putCachedSpeech, rememberTtsCacheDir,
  takeCachedSpeech,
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
): TtsRuntimeConfig | TtsUnavailableError['code'] {
  const stored = settings.tts ?? defaultTtsSettings();
  if (!stored.enabled) return 'tts_disabled';
  const resolve = (source: TtsRuntimeConfig['source'], label: string, baseUrl: string, apiKey: string, model = stored.model) => {
    const next = { ...stored, baseUrl, model };
    return { ...next, apiKey, source, label, resolvedProtocol: resolveTtsProtocol(next) };
  };
  const custom = stored.mode === 'custom';
  const baseUrl = process.env.MANGEKYO_TTS_BASE_URL?.trim() || (custom ? stored.baseUrl : '');
  const apiKey = (custom ? ttsApiKey : '') || process.env.MANGEKYO_TTS_API_KEY?.trim();
  if (baseUrl && apiKey)
    return resolve(custom ? 'custom' : 'env', custom ? '自定义语音服务' : '环境变量语音服务', ttsBaseUrl(baseUrl), apiKey);
  if (stored.mode !== 'inherit') return 'tts_unconfigured';
  const selected = settings.routes?.tts;
  const active = settings.providers.find(p => p.id === settings.activeProviderId);
  const candidates = selected ? [active] : [active, ...settings.providers.filter(p => p !== active)];
  for (const p of candidates) {
    if (p?.protocol !== 'openai' || !p.baseUrl.trim() || !p.apiKey.trim()) continue;
    // 继承的模型只读取已获准访问学习记录的 provider，撤权或未授权一律不发送朗读文本。
    if (workspaceGrantRevision(grantedRoutes, p))
      return resolve('inherited', p.label, p.baseUrl, p.apiKey, selected ? p.model : stored.model);
  }
  return 'tts_unconfigured';
}

export { defaultTtsSettings };
export const resolveTtsRuntimeConfig = async (): Promise<TtsRuntimeConfig> => {
  const config = runtimeTtsConfig(await readSpeechSettings(), await readGrantedRoutes());
  if (typeof config === 'string') throw new TtsUnavailableError(config);
  return config;
};
export const getTtsSettings = async () => publicSpeech(await readSpeechSettings(), await readGrantedRoutes());

const voiceConfigId = (c: TtsRuntimeConfig) =>
  createHash('sha256')
    .update(JSON.stringify([c.resolvedProtocol, c.baseUrl, c.model, c.voice, c.speed, c.format, c.instructions]))
    .digest('hex');

export function speechCacheKey(
  c: Pick<TtsRuntimeConfig, 'baseUrl' | 'model' | 'voice' | 'speed' | 'format' | 'instructions'> & {
    readonly protocol: TtsResolvedProtocol;
  },
  text: string,
  learnerId: string,
): string {
  const scoped = learnerId.trim();
  if (!scoped) throw new Error('speechCacheKey requires a non-empty learnerId.');
  return createHash('sha256')
    .update(JSON.stringify([
      scoped, c.baseUrl, c.model, c.voice, c.speed, c.format, c.instructions, text, c.protocol,
    ]))
    .digest('hex');
}

export type PreparedSpeechProbe =
  | { readonly ready: false }
  | {
      readonly ready: true;
      readonly format: 'mp3' | 'opus' | 'wav';
      readonly bytes: number;
      readonly voiceConfigId: string;
      readonly mtimeMs?: number;
    };

/** Read-only readiness check for pre-synthesized audio bytes; never synthesizes or calls upstream TTS. */
export async function probePreparedSpeechAudio(
  text: string,
  options: {
    readonly learnerId: string;
    readonly cacheDir?: string;
    readonly carePaused?: () => Promise<boolean>;
  },
): Promise<PreparedSpeechProbe> {
  const learnerId = options.learnerId.trim();
  if (!learnerId) return { ready: false };
  const clean = text.trim();
  if (!clean || clean.length > 4096) return { ready: false };
  if (await (options.carePaused ?? hostCarePaused)?.()) return { ready: false };
  let config: TtsRuntimeConfig;
  try {
    config = await resolveTtsRuntimeConfig();
  } catch {
    return { ready: false };
  }
  const key = speechCacheKey({ ...config, protocol: config.resolvedProtocol }, clean, learnerId);
  const configId = voiceConfigId(config);
  const inMemory = peekCachedSpeech(learnerId, key);
  if (inMemory?.audio.bytes.length) {
    return {
      ready: true,
      format: inMemory.audio.format,
      bytes: inMemory.audio.bytes.length,
      voiceConfigId: configId,
      mtimeMs: Math.floor(inMemory.cachedAtMs),
    };
  }
  const cacheDir = learnerTtsCacheDir(options.cacheDir ?? DEFAULT_TTS_CACHE_DIR, learnerId);
  const info = await stat(join(cacheDir, key)).catch(() => undefined);
  if (!info?.isFile() || info.size <= 0) return { ready: false };
  return {
    ready: true,
    format: speechOutputFormat(config.resolvedProtocol, config.format),
    bytes: info.size,
    voiceConfigId: configId,
    mtimeMs: Math.floor(info.mtimeMs),
  };
}

function publicSpeech(loaded: Awaited<ReturnType<typeof readSpeechSettings>>, grantedRoutes: WorkspaceRoutes) {
  const stored = loaded.settings.tts ?? defaultTtsSettings();
  const config = runtimeTtsConfig(loaded, grantedRoutes);
  const resolved = typeof config === 'string' ? undefined : config;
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
  readonly learnerId?: string;
  readonly cacheDir?: string;
  readonly carePaused?: () => Promise<boolean>;
};
const audioTypes = { mp3: 'audio/mpeg', opus: 'audio/ogg', wav: 'audio/wav' } as const;
const unconfiguredMessage = '尚未开启语音朗读服务，请前往「我 → 偏好与隐私 → 模型配置」开启语音服务，现在可继续查看文字版。';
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

function speechInput(input: Record<string, unknown>) {
  const turnOnly = input.purpose === 'turn_only';
  const hasReference = ['sourceId', 'turnId', 'segmentId'].some(key => input[key] !== undefined);
  if (hasReference || (input.purpose !== undefined && input.purpose !== 'learning' && !turnOnly))
    throw new RequestError(403, '此素材的朗读用途无法确认。', 'tts_purpose_denied');
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > 4096) throw new RequestError(400, '朗读文本须为 1–4096 个字符。', 'invalid_tts_text');
  const requestedVoice = typeof input.voice === 'string' ? input.voice.trim() : input.voice;
  if (requestedVoice !== undefined && (typeof requestedVoice !== 'string' || !requestedVoice || requestedVoice.length > 80))
    throw new RequestError(400, '声音名称须为 1–80 个字符。');
  if (input.instructions !== undefined && (typeof input.instructions !== 'string' || input.instructions.length > 400))
    throw new RequestError(400, '朗读风格指令不能超过 400 个字符。');
  return { turnOnly, text, requestedVoice, style: input.instructions };
}

async function prepareSpeech(input: Record<string, unknown>, accept: string | undefined, checkPause: () => Promise<void>) {
  const { turnOnly, text, requestedVoice, style } = speechInput(input);
  await checkPause();
  const config = await resolveTtsRuntimeConfig();
  const voice = requestedVoice ?? config.voice;
  const { speed = config.speed, format = config.format } = input;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2)
    throw new RequestError(400, '语速须为 0.5–2.0。');
  if (format !== 'mp3' && format !== 'opus' && format !== 'wav') throw new RequestError(400, '音频格式须为 mp3、opus 或 wav。');
  const instructions = style ?? config.instructions;
  const request = { ...config, protocol: config.resolvedProtocol, text, voice, format, speed, instructions } as const;
  const pcm = acceptsPcm(accept) && supportsPcmSpeech(request);
  if (turnOnly && !pcm) throw new RequestError(409, '仅本轮朗读需要流式语音配置。', 'tts_pcm_required');
  const cacheable = !turnOnly && input.cacheAudio !== false;
  const configId = voiceConfigId(config);
  if (input.voiceConfigId !== undefined && input.voiceConfigId !== configId)
    throw new RequestError(409, '语音配置已变化，请重新准备音频。', 'tts_config_changed');
  return { request, pcm, cacheable, configId };
}

export function createTtsRoutePack(options: SpeakOptions = {}): RoutePack {
  const checkPause = async () => {
    if (await (options.carePaused ?? hostCarePaused)?.()) throw new RequestError(409, '照护暂停期间可继续阅读文字。', 'speech_care_paused');
  };
  const learnerId = options.learnerId ?? studioLearner;
  const rootCacheDir = options.cacheDir ?? DEFAULT_TTS_CACHE_DIR;
  rememberTtsCacheDir(rootCacheDir);
  const cacheDir = learnerTtsCacheDir(rootCacheDir, learnerId);
  return kit => {
    kit.get('/api/tts/settings', getTtsSettings);
    kit.post('/api/tts/settings', saveTtsSettings);
    kit.raw('POST', '/api/tts/speak', async (req, res) => {
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      try {
        const input = await readHttpJsonObject(req, requestError, 32_768);
        const { request, pcm, cacheable, configId } = await prepareSpeech(input, req.headers.accept, checkPause);
        res.setHeader('Vary', 'Accept');
        const key = speechCacheKey(request, request.text, learnerId);
        let audio = cacheable ? takeCachedSpeech(learnerId, key) : undefined;
        if (!audio && cacheable) {
          const cached = await readFile(join(cacheDir, key)).catch(() => undefined);
          if (cached?.length)
            audio = {
              bytes: cached,
              format: speechOutputFormat(request.protocol, request.format),
              protocol: request.protocol,
            };
        }
        const cacheHit = Boolean(audio);
        if (!audio) await checkPause();
        const transport = { ...options, signal: controller.signal };
        if (!audio && pcm) {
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
            transport,
          );
          res.end(pcmFrame(1));
          return;
        }
        if (!audio) {
          audio = await synthesizeSpeech(request, transport);
          if (cacheable) {
            putCachedSpeech(learnerId, key, audio);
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
