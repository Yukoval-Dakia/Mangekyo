import { readBoundedBytes, withBoundedFetch } from '@mangekyo/executor-connectors/http';
import { speechEndpoint } from './speech-synthesis.ts';

export const MAX_SPEECH_DURATION_SECONDS = 60;
export const SPEECH_CHUNK_SECONDS = 15;

const extensions: Readonly<Record<string, string>> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
};
type Fail = (status: number, message: string, code: string) => Error;

let readSpeechPause: (() => Promise<boolean>) | undefined;

export function configureSpeechPause(read: () => Promise<boolean>): void {
  readSpeechPause = read;
}

const validDuration = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_SPEECH_DURATION_SECONDS);

export async function transcribeSpeech(input: Record<string, unknown>, signal: AbortSignal, fail: Fail) {
  const { audio, mimeType, retainAudio = false, purpose, chunkIndex, maxDurationSeconds, durationSeconds } = input;
  if (retainAudio !== false) {
    throw fail(400, '本入口只提供即时转写，音频原件可在材料页单独上传。', 'audio_retention_unsupported');
  }
  if ((purpose !== undefined && purpose !== 'turn_only') || input.sourceId !== undefined || input.turnId !== undefined) {
    throw fail(403, '此入口仅支持即时口述。', 'speech_purpose_denied');
  }
  if (!validDuration(maxDurationSeconds) || !validDuration(durationSeconds)) {
    throw fail(400, '单次口述时长上限为 60 秒。', 'speech_duration_exceeded');
  }
  if (chunkIndex !== undefined && (typeof chunkIndex !== 'number' || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 11)) {
    throw fail(400, '录音分段序号无效。', 'invalid_audio');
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
    const payload = await withBoundedFetch(
      mimo ? await speechEndpoint(base, '/chat/completions', deadline) : endpoint,
      { method: 'POST', body, signal: deadline, redirect: 'error', timeoutMs: 30_000,
        headers: { ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}), ...(mimo ? { 'Content-Type': 'application/json' } : {}) } },
      async (response, signal) => !response.ok ? undefined : JSON.parse(new TextDecoder().decode(
        await readBoundedBytes(response, 256 * 1024, undefined, signal))) as
        { text?: unknown; choices?: { message?: { content?: unknown } }[] } | null,
    );
    text = mimo ? payload?.choices?.[0]?.message?.content : payload?.text;
  } catch { /* The configured provider failed or the request was cancelled. */ }
  finally { clearInterval(timer); }
  if (careAbort.signal.aborted || await readPause?.()) throw pauseError();
  if (typeof text !== 'string') {
    throw fail(502, '录音转写服务未返回可用文字，请重试或继续打字。', 'speech_failed');
  }
  const clean = text.trim().slice(0, 4000);
  return chunkIndex === undefined ? { text: clean } : { text: clean, chunkIndex, maxDurationSeconds: MAX_SPEECH_DURATION_SECONDS };
}
