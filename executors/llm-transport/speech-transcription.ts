import { readBoundedBytes, withBoundedFetch } from '@mangekyo/executor-connectors/http';
import { speechEndpoint } from './speech-synthesis.ts';

export const MAX_SPEECH_DURATION_SECONDS = 60;
export const SPEECH_CHUNK_SECONDS = 15;

const extensions: Readonly<Record<string, string>> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
};
type Fail = (status: number, message: string, code: string) => Error;
const pcmBytesPerSecond = 16_000 * 2;
const wavHeaderBytes = 44;
const maxVoiceBytes = pcmBytesPerSecond * MAX_SPEECH_DURATION_SECONDS + wavHeaderBytes;
const maxVoiceBase64 = Math.ceil(maxVoiceBytes / 3) * 4;
export const MAX_VOICE_BODY_BYTES = maxVoiceBase64 + 4096;

let readSpeechPause: (() => Promise<boolean>) | undefined;

export function configureSpeechPause(read: () => Promise<boolean>): void {
  readSpeechPause = read;
}

const validDuration = (v: unknown) =>
  v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_SPEECH_DURATION_SECONDS);
const validBase64 = (audio: unknown, limit: number): audio is string =>
  typeof audio === 'string' && audio.length > 0 && audio.length <= limit &&
  audio.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(audio);
const durationError = (fail: Fail) => fail(400, '单次口述时长上限为 60 秒。', 'speech_duration_exceeded');
const pauseError = (fail: Fail) => fail(409, '照护暂停期间可继续打字。', 'speech_care_paused');

export async function assertSpeechAvailable(readPause: (() => Promise<boolean>) | undefined, fail: Fail) {
  if (await readPause?.()) throw pauseError(fail);
}

export function decodeVoiceRecording(input: Record<string, unknown>, fail: Fail) {
  if (!validDuration(input.durationSeconds) || !validDuration(input.maxDurationSeconds)) throw durationError(fail);
  const { audio } = input;
  const invalid = () => fail(400, '录音格式无效或超过大小限制。', 'invalid_audio');
  if (input.mimeType !== 'audio/wav' || !validBase64(audio, maxVoiceBase64)) throw invalid();
  const bytes = Buffer.from(audio, 'base64');
  if (bytes.length > maxVoiceBytes) throw durationError(fail);
  // Match the mono PCM WAV emitted by SpeechControls and check the sample count on the server.
  const dataSize = bytes.length - wavHeaderBytes;
  if (dataSize <= 0 || dataSize % 2 !== 0 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1 ||
      bytes.readUInt32LE(24) !== 16_000 || bytes.readUInt32LE(28) !== pcmBytesPerSecond ||
      bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16 ||
      bytes.toString('ascii', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== dataSize) throw invalid();
  return bytes;
}

export function transcribeVoiceRecording(
  recording: ReturnType<typeof decodeVoiceRecording>, signal: AbortSignal, readPause: () => Promise<boolean>, fail: Fail,
) {
  return transcribeAudio(recording.toString('base64'), 'audio/wav', 'wav', signal, readPause, fail);
}

export async function transcribeSpeech(input: Record<string, unknown>, signal: AbortSignal, fail: Fail) {
  const { audio, mimeType, retainAudio = false, purpose, chunkIndex, maxDurationSeconds, durationSeconds } = input;
  if (retainAudio !== false) {
    throw fail(400, '本入口只提供即时转写，音频原件可在材料页单独上传。', 'audio_retention_unsupported');
  }
  if ((purpose !== undefined && purpose !== 'turn_only') || input.sourceId !== undefined || input.turnId !== undefined) {
    throw fail(403, '此入口仅支持即时口述。', 'speech_purpose_denied');
  }
  if (!validDuration(maxDurationSeconds) || !validDuration(durationSeconds)) {
    throw durationError(fail);
  }
  if (chunkIndex !== undefined && (typeof chunkIndex !== 'number' || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 11)) {
    throw fail(400, '录音分段序号无效。', 'invalid_audio');
  }
  const extension = typeof mimeType === 'string' && Object.hasOwn(extensions, mimeType) ? extensions[mimeType] : undefined;
  const mimo = process.env.MANGEKYO_SPEECH_MODEL?.trim() === 'mimo-v2.5-asr';
  if (typeof mimeType !== 'string' || !extension || (mimo && extension !== 'wav' && extension !== 'mp3') ||
      !validBase64(audio, 983_040)) {
    throw fail(400, '录音格式无效或超过大小限制。', 'invalid_audio');
  }
  const text = await transcribeAudio(audio, mimeType, extension, signal, readSpeechPause, fail);
  return chunkIndex === undefined ? { text } : { text, chunkIndex, maxDurationSeconds: MAX_SPEECH_DURATION_SECONDS };
}

async function transcribeAudio(
  audio: string, mimeType: string, extension: string, signal: AbortSignal,
  readPause: (() => Promise<boolean>) | undefined, fail: Fail,
) {
  const model = process.env.MANGEKYO_SPEECH_MODEL?.trim();
  const mimo = model === 'mimo-v2.5-asr';
  await assertSpeechAvailable(readPause, fail);
  signal.throwIfAborted();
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
    body.set('file', new Blob([Buffer.from(audio, 'base64')], { type: mimeType }), 'recording.' + extension);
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
  if (careAbort.signal.aborted) throw pauseError(fail);
  await assertSpeechAvailable(readPause, fail);
  if (typeof text !== 'string') {
    throw fail(502, '录音转写服务未返回可用文字，请重试或继续打字。', 'speech_failed');
  }
  return text.trim().slice(0, 4000).toWellFormed();
}
