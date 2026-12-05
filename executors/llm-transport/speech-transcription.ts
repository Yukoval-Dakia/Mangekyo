import { readBoundedBytes } from '@mangekyo/executor-connectors/http';
import { speechEndpoint } from './speech-synthesis.ts';

const extensions: Readonly<Record<string, string>> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
};
type Fail = (status: number, message: string, code: string) => Error;

let readSpeechPause: (() => Promise<boolean>) | undefined;

export function configureSpeechPause(read: () => Promise<boolean>): void {
  readSpeechPause = read;
}

export async function transcribeSpeech(input: Record<string, unknown>, signal: AbortSignal, fail: Fail) {
  const { audio, mimeType, retainAudio = false, purpose } = input;
  if (retainAudio !== false) {
    throw fail(400, '本入口只提供即时转写，音频原件可在材料页单独上传。', 'audio_retention_unsupported');
  }
  if ((purpose !== undefined && purpose !== 'turn_only') || input.sourceId !== undefined || input.turnId !== undefined) {
    throw fail(403, '此入口仅支持即时口述。', 'speech_purpose_denied');
  }
  const extension = typeof mimeType === 'string' && Object.hasOwn(extensions, mimeType) ? extensions[mimeType] : undefined;
  const model = process.env.MANGEKYO_SPEECH_MODEL?.trim();
  const mimo = model === 'mimo-v2.5-asr';
  if (!extension || (mimo && extension !== 'wav' && extension !== 'mp3') || typeof audio !== 'string' || !audio || audio.length > 983_040 ||
      audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) {
    throw fail(400, '录音格式无效或超过大小限制。', 'invalid_audio');
  }
  const readPause = readSpeechPause;
  const pauseError = () => fail(409, '照护暂停期间可继续打字。', 'speech_care_paused');
  if (await readPause?.()) throw pauseError();
  const base = process.env.MANGEKYO_SPEECH_BASE_URL?.trim();
  if (!base || !model) {
    throw fail(503, '本站尚未配置录音转写服务。你可以继续打字或使用系统听写。', 'speech_unavailable');
  }
  const endpoint = URL.parse(base);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw fail(503, '录音转写服务配置无效。', 'speech_unavailable');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/audio/transcriptions';
  let body: string | FormData;
  if (mimo) {
    body = JSON.stringify({
      model, messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:${mimeType};base64,${audio}` } }] }],
      asr_options: { language: 'auto' },
    });
  } else {
    body = new FormData();
    body.set('file', new Blob([Buffer.from(audio, 'base64')], { type: mimeType as string }), 'recording.' + extension);
    body.set('model', model);
  }
  const apiKey = process.env.MANGEKYO_SPEECH_API_KEY?.trim();
  const careAbort = new AbortController();
  const deadline = AbortSignal.any([signal, careAbort.signal, AbortSignal.timeout(30_000)]);
  let checking = false;
  const timer = readPause && setInterval(async () => {
    if (checking || deadline.aborted) return;
    checking = true;
    try { if (await readPause()) careAbort.abort(); }
    catch { careAbort.abort(); }
    finally { checking = false; }
  }, 1000);
  let text: unknown;
  try {
    const response = await fetch(mimo ? await speechEndpoint(base, '/chat/completions', deadline) : endpoint, {
      method: 'POST', body, signal: deadline, redirect: 'error',
      headers: { ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}), ...(mimo ? { 'Content-Type': 'application/json' } : {}) },
    });
    if (response.ok) {
      const payload = JSON.parse(new TextDecoder().decode(await readBoundedBytes(response, 256 * 1024))) as
        { text?: unknown; choices?: { message?: { content?: unknown } }[] } | null;
      text = mimo ? payload?.choices?.[0]?.message?.content : payload?.text;
    } else await response.body?.cancel();
  } catch { /* The configured provider failed or the request was cancelled. */ }
  finally { clearInterval(timer); }
  if (careAbort.signal.aborted || await readPause?.()) throw pauseError();
  if (typeof text !== 'string') {
    throw fail(502, '录音转写服务未返回可用文字，请重试或继续打字。', 'speech_failed');
  }
  return { text: text.trim().slice(0, 4000) };
}
