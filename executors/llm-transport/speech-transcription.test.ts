import { afterEach, describe, expect, it, vi } from 'vitest';
import { withBoundedFetch } from '@mangekyo/executor-connectors/http';
import {
  configureSpeechPause, MAX_SPEECH_DURATION_SECONDS, SPEECH_CHUNK_SECONDS, transcribeSpeech,
} from './speech-transcription.ts';

vi.mock('@mangekyo/executor-connectors/http', async importOriginal => {
  const actual = await importOriginal<typeof import('@mangekyo/executor-connectors/http')>();
  return { ...actual, withBoundedFetch: vi.fn(actual.withBoundedFetch) };
});

const fail = (_status: number, _message: string, code: string) => new Error(code);

describe('MAN-59: unified 60s chunk-safe cloud speech transcription & carePause guard', () => {
  afterEach(() => {
    configureSpeechPause(async () => false);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.mocked(withBoundedFetch).mockClear();
    vi.useRealTimers();
  });

  it('accepts sequential 15s chunks up to 60s maxDurationSeconds while preserving retainAudio=false and turn_only', async () => {
    expect(MAX_SPEECH_DURATION_SECONDS).toBe(60);
    expect(SPEECH_CHUNK_SECONDS).toBe(15);
    vi.stubEnv('MANGEKYO_SPEECH_BASE_URL', 'http://127.0.0.1:9000/v1');
    vi.stubEnv('MANGEKYO_SPEECH_MODEL', 'whisper-1');
    const upstream = vi.fn(async () => new Response(JSON.stringify({ text: ' 第一段口述内容 ' }), { status: 200 }));
    vi.stubGlobal('fetch', upstream);

    const chunkResult = await transcribeSpeech(
      { audio: 'AQI=', mimeType: 'audio/wav', retainAudio: false, purpose: 'turn_only', chunkIndex: 2, durationSeconds: 15, maxDurationSeconds: 60 },
      new AbortController().signal,
      fail,
    );
    expect(chunkResult).toEqual({ text: '第一段口述内容', chunkIndex: 2, maxDurationSeconds: 60 });

    const plainResult = await transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav' }, new AbortController().signal, fail);
    expect(plainResult).toEqual({ text: '第一段口述内容' });

    await expect(
      transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav', maxDurationSeconds: 61 }, new AbortController().signal, fail),
    ).rejects.toThrow('speech_duration_exceeded');
    await expect(
      transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav', chunkIndex: -1 }, new AbortController().signal, fail),
    ).rejects.toThrow('invalid_audio');
    await expect(
      transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav', retainAudio: true }, new AbortController().signal, fail),
    ).rejects.toThrow('audio_retention_unsupported');
    await expect(
      transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav', purpose: 'storage' }, new AbortController().signal, fail),
    ).rejects.toThrow('speech_purpose_denied');
  });

  it('routes transcription through withBoundedFetch and fails closed on oversized or 5xx responses', async () => {
    vi.stubEnv('MANGEKYO_SPEECH_BASE_URL', 'http://127.0.0.1:9000/v1');
    vi.stubEnv('MANGEKYO_SPEECH_MODEL', 'whisper-1');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ text: ' 口述 ' })));

    await expect(transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav' }, new AbortController().signal, fail))
      .resolves.toEqual({ text: '口述' });
    const bounded = vi.mocked(withBoundedFetch);
    expect(bounded).toHaveBeenCalledTimes(1);
    const [url, options] = bounded.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:9000/v1/audio/transcriptions');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', timeoutMs: 30_000 });
    expect(options?.signal).toBeInstanceOf(AbortSignal);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ text: 'x'.repeat(256 * 1024) })));
    await expect(transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav' }, new AbortController().signal, fail))
      .rejects.toThrow('speech_failed');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    await expect(transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav' }, new AbortController().signal, fail))
      .rejects.toThrow('speech_failed');
    expect(bounded).toHaveBeenCalledTimes(3);
  });

  it('hard-aborts before fetch and mid-flight when carePause turns active', async () => {
    vi.stubEnv('MANGEKYO_SPEECH_BASE_URL', 'http://127.0.0.1:9000/v1');
    vi.stubEnv('MANGEKYO_SPEECH_MODEL', 'whisper-1');
    let paused = true;
    configureSpeechPause(async () => paused);
    const upstream = vi.fn(async (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    );
    vi.stubGlobal('fetch', upstream);

    await expect(
      transcribeSpeech({ audio: 'AQI=', mimeType: 'audio/wav', retainAudio: false, purpose: 'turn_only' }, new AbortController().signal, fail),
    ).rejects.toThrow('speech_care_paused');
    expect(upstream).not.toHaveBeenCalled();

    paused = false;
    vi.useFakeTimers();
    const pending = transcribeSpeech(
      { audio: 'AQI=', mimeType: 'audio/wav', retainAudio: false, purpose: 'turn_only', chunkIndex: 0, maxDurationSeconds: 60 },
      new AbortController().signal,
      fail,
    );
    const settled = pending.then(() => 'ok', err => (err instanceof Error ? err.message : String(err)));
    await vi.advanceTimersByTimeAsync(100);
    expect(upstream).toHaveBeenCalledTimes(1);
    paused = true;
    await vi.advanceTimersByTimeAsync(1100);
    expect(await settled).toBe('speech_care_paused');
  });
});
