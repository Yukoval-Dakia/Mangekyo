import { lookup as dnsLookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { assertPublicUrl, assertSafeEndpointUrl, cancelBody, isLoopbackHost, readBoundedBytes, type DnsLookup } from '@mangekyo/executor-connectors/http';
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

function mimoPayload(config: { model: string }, text: string, voice: string, format: TtsAudioFormat, speed: number, instructions: string) {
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

export async function synthesizeSpeech(input: SpeechRequest, options: SynthesisTransportOptions = {}): Promise<SpeechAudio> {
  const { protocol, text, voice, format, speed, instructions } = input;
  const deadline = AbortSignal.timeout(30_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  let response: Response;
  try {
    const url = assertSafeEndpointUrl(input.baseUrl);
    const suffix = protocol === 'mimo-tts' ? '/chat/completions' : '/audio/speech';
    const path = url.pathname.replace(/\/+$/, '');
    if (!path.endsWith(suffix)) url.pathname = (path || '/v1') + suffix;
    signal.throwIfAborted();
    if (!isLoopbackHost(url.hostname)) {
      const abort = Promise.withResolvers<never>();
      const listener = addAbortListener(signal, () => abort.reject(signal.reason));
      const baseLookup: DnsLookup = options.lookup ?? (host => dnsLookup(host, { all: true }));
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
    const payload = protocol === 'mimo-tts'
      ? mimoPayload(input, text, voice, format, speed, instructions)
      : openaiPayload(input, text, voice, format, speed, instructions);
    response = await (options.fetchImpl ?? fetch)(url.href, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${input.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    if (signal.aborted) throw new ProviderTransportFailure('provider_timeout', '语音请求已取消或超时。');
    throw new ProviderTransportFailure('provider_unavailable', '语音服务暂时无法连接，请稍后重试。');
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new ProviderTransportFailure('provider_unavailable', '语音服务暂时不可用，请稍后重试。', response.status);
  }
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
