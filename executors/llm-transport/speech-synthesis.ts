import { lookup as dnsLookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { assertPublicUrl, assertSafeEndpointUrl, cancelBody, isLoopbackHost, readBoundedBytes, type DnsLookup } from '@mangekyo/executor-connectors/http';
import { readSseFrames } from './provider-stream.ts';
import { createStreamWatchdog } from './stream-watchdog.ts';
import { LlmTransportError, ProviderTransportFailure } from './provider.ts';
import type { TtsAudioFormat, TtsResolvedProtocol } from './tts-options.ts';

export * from './tts-options.ts';

export type SpeechAudio = { readonly bytes: Buffer; readonly format: TtsAudioFormat; readonly protocol: TtsResolvedProtocol };
export type SynthesisTransportOptions = { readonly fetchImpl?: typeof fetch; readonly lookup?: DnsLookup; readonly signal?: AbortSignal };
type SpeechRequest = {
  readonly baseUrl: string; readonly model: string; readonly apiKey: string;
  readonly protocol: TtsResolvedProtocol; readonly text: string; readonly voice: string;
  readonly format: TtsAudioFormat; readonly speed: number; readonly instructions: string;
};

export function speechOutputFormat(protocol: TtsResolvedProtocol, format: TtsAudioFormat): TtsAudioFormat {
  return protocol === 'mimo-tts' && format === 'opus' ? 'wav' : format;
}

function mimoPayload(config: { model: string }, text: string, voice: string, format: TtsAudioFormat | 'pcm16', speed: number, instructions: string) {
  const voicedesign = config.model === 'mimo-v2.5-tts-voicedesign';
  const style = instructions || (voicedesign ? '温和沉稳、吐字清晰的中文伴读声音，语速自然适中。' : '');
  const speedHint = speed !== 1 && !/(语速|speed)/i.test(style) ? `${style ? '\n' : ''}请以${speed}倍语速朗读。` : '';
  return {
    model: config.model,
    messages: [...(style || speedHint ? [{ role: 'user', content: style + speedHint }] : []), { role: 'assistant', content: text }],
    audio: { format: format === 'opus' ? 'wav' : format, ...(voicedesign ? {} : { voice: voice || 'mimo_default' }) },
  };
}
function openaiPayload(config: { model: string }, text: string, voice: string, format: TtsAudioFormat, speed: number, instructions: string) {
  return { model: config.model, input: text, voice, response_format: format, speed, ...(instructions ? { instructions } : {}) };
}

const maxResponseBytes = 32 * 1024 * 1024;

export function supportsPcmSpeech(config: Pick<SpeechRequest, 'model' | 'protocol'>): boolean {
  return config.protocol === 'mimo-tts' && config.model === 'mimo-v2.5-tts';
}

export const maxPcmFrameBytes = 16 * 1024;
const maxPcmPayload = (maxPcmFrameBytes - 5) & ~1;

export async function speechEndpoint(baseUrl: string, suffix: string, signal: AbortSignal, customLookup?: DnsLookup): Promise<URL> {
  const url = assertSafeEndpointUrl(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith(suffix)) url.pathname = (path || '/v1') + suffix;
  else url.pathname = path;
  signal.throwIfAborted();
  if (!isLoopbackHost(url.hostname)) {
    const abort = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => abort.reject(signal.reason));
    const baseLookup: DnsLookup = customLookup ?? (host => dnsLookup(host, { all: true }));
    const lookup: DnsLookup = async host => {
      const rows = await baseLookup(host);
      return url.protocol === 'https:' && rows.length > 0 && rows.every(r => /^198\.1[89]\.\d+\.\d+$/.test(r.address))
        ? [{ address: '93.184.216.34' }]
        : rows;
    };
    try { await Promise.race([assertPublicUrl(url.href, lookup), abort.promise]); }
    finally { listener[Symbol.dispose](); }
  }
  signal.throwIfAborted();
  return url;
}

async function requestSpeech(input: SpeechRequest, options: SynthesisTransportOptions, signal: AbortSignal, stream: boolean) {
  const { protocol, text, voice, format, speed, instructions } = input;
  let response: Response;
  try {
    const suffix = protocol === 'mimo-tts' ? '/chat/completions' : '/audio/speech';
    const url = await speechEndpoint(input.baseUrl, suffix, signal, options.lookup);
    const payload = protocol === 'mimo-tts'
      ? mimoPayload(input, text, voice, stream ? 'pcm16' : format, speed, instructions)
      : openaiPayload(input, text, voice, format, speed, instructions);
    response = await (options.fetchImpl ?? fetch)(url.href, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json', ...(stream ? { Accept: 'text/event-stream' } : {}) },
      body: JSON.stringify(stream ? { ...payload, stream: true } : payload),
    });
  } catch {
    if (signal.aborted) throw new ProviderTransportFailure('provider_timeout', '语音请求已取消或超时。');
    throw new ProviderTransportFailure('provider_unavailable', '语音服务暂时无法连接，请稍后重试。');
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new ProviderTransportFailure('provider_unavailable', '语音服务暂时不可用，请稍后重试。', response.status);
  }
  return response;
}

export async function synthesizeSpeech(input: SpeechRequest, options: SynthesisTransportOptions = {}): Promise<SpeechAudio> {
  const { protocol, format } = input;
  const deadline = AbortSignal.timeout(30_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const response = await requestSpeech(input, options, signal, false);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await readBoundedBytes(response, maxResponseBytes));
    if (protocol === 'mimo-tts') {
      const body = JSON.parse(bytes.toString('utf8')) as { choices?: { message?: { audio?: { data?: unknown } } }[] } | null;
      const data = body?.choices?.[0]?.message?.audio?.data;
      bytes = typeof data === 'string' ? Buffer.from(data.replace(/^data:audio\/[^;]+;base64,/i, ''), 'base64') : Buffer.alloc(0);
    }
  } catch {
    if (signal.aborted) throw new ProviderTransportFailure('provider_timeout', '语音请求已取消或超时。');
    throw new LlmTransportError('provider_response', '语音服务返回了无法识别的响应，请稍后重试。');
  }
  if (!bytes.length) throw new LlmTransportError('provider_incomplete', '语音服务未返回有效音频，请稍后重试。');
  return { bytes, format: speechOutputFormat(protocol, format), protocol };
}

const invalidStream = () => new LlmTransportError('provider_response', '语音服务返回了无法识别的流式音频。');

export async function synthesizeSpeechStream(
  input: SpeechRequest, onPcm: (bytes: Buffer, signal: AbortSignal) => Promise<void>, options: SynthesisTransportOptions = {},
): Promise<void> {
  if (!supportsPcmSpeech(input)) throw new LlmTransportError('invalid_input', '此语音配置不支持 PCM 流。');
  const watchdog = createStreamWatchdog({ signal: options.signal, ttftMs: 30_000, idleMs: 30_000 });
  const { signal } = watchdog;
  let hasAudio = false;
  let finished = false;
  try {
    const response = await requestSpeech(input, options, signal, true);
    if (response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'text/event-stream') {
      await cancelBody(response);
      throw invalidStream();
    }
    await readSseFrames(response, async ({ data, event }) => {
      if (event === 'error') throw invalidStream();
      if (!data.trim()) return;
      if (data.trim() === '[DONE]') { finished = true; return true; }
      const payload = JSON.parse(data) as { error?: unknown; choices?: { finish_reason?: string; delta?: { audio?: { data?: unknown } } }[] };
      const choice = payload?.choices?.[0];
      if (payload?.error || (choice?.finish_reason && choice.finish_reason !== 'stop')) throw invalidStream();
      const encoded = choice?.delta?.audio?.data;
      if (encoded === undefined || encoded === null || encoded === '') return;
      if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalidStream();
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length % 2 !== 0 || bytes.toString('base64') !== encoded) throw invalidStream();
      hasAudio = true;
      for (let start = 0; start < bytes.length; start += maxPcmPayload) {
        signal.throwIfAborted();
        watchdog.touch();
        await onPcm(bytes.subarray(start, start + maxPcmPayload), signal);
      }
      return;
    }, { signal, strictEof: true, maxFrameBytes: 256 * 1024, maxStreamBytes: maxResponseBytes });
  } catch (error) {
    if (signal.aborted) throw new ProviderTransportFailure('provider_timeout', '语音请求已取消或超时。');
    if (error instanceof LlmTransportError || error instanceof ProviderTransportFailure) throw error;
    throw invalidStream();
  } finally {
    watchdog.dispose();
  }
  if (!finished) throw invalidStream();
  if (!hasAudio) throw new LlmTransportError('provider_incomplete', '语音服务未返回有效音频，请稍后重试。');
}
