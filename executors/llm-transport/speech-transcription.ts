const extensions: Readonly<Record<string, string>> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4' };
type Fail = (status: number, message: string, code: string) => Error;

export async function transcribeSpeech(input: Record<string, unknown>, signal: AbortSignal, fail: Fail) {
  const { audio, mimeType, retainAudio = false } = input;
  const extension = typeof mimeType === 'string' && Object.hasOwn(extensions, mimeType) ? extensions[mimeType] : undefined;
  if (!extension || typeof audio !== 'string' || !audio || audio.length > 983_040 ||
      audio.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) {
    throw fail(400, '录音格式无效或超过大小限制。', 'invalid_audio');
  }
  if (retainAudio !== false) {
    throw fail(400, '本入口只提供即时转写，音频原件可在材料页单独上传。', 'audio_retention_unsupported');
  }
  const base = process.env.MANGEKYO_SPEECH_BASE_URL?.trim();
  const model = process.env.MANGEKYO_SPEECH_MODEL?.trim();
  if (!base || !model) {
    throw fail(503, '浏览器转写不可用，且本站尚未配置录音转写服务。你可以继续打字或使用系统听写。', 'speech_unavailable');
  }
  const endpoint = URL.parse(base);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw fail(503, '录音转写服务配置无效。', 'speech_unavailable');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/audio/transcriptions';
  const form = new FormData();
  form.set('file', new Blob([Buffer.from(audio, 'base64')], { type: mimeType as string }), 'recording.' + extension);
  form.set('model', model);
  const apiKey = process.env.MANGEKYO_SPEECH_API_KEY?.trim();
  let payload: unknown;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      redirect: 'error',
      ...(apiKey ? { headers: { Authorization: 'Bearer ' + apiKey } } : {}),
    });
    payload = response.ok ? await response.json() : null;
    if (!response.ok) await response.body?.cancel();
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== 'object' || !('text' in payload) || typeof payload.text !== 'string') {
    throw fail(502, '录音转写服务未返回可用文字，请重试或继续打字。', 'speech_failed');
  }
  return { text: payload.text.trim().slice(0, 4000) };
}
