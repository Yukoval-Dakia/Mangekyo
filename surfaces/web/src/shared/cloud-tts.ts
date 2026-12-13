import pcmWorkletUrl from './pcm-stream-player?worker&url';
import { commuteClips, type CommuteMode, type CommuteSegment } from './commute-audio';
import { openPcmPlayer, pcmMediaType, readPcmFrames } from './pcm-stream-player';
import { api, apiFetch } from '../api';
import { withClientLock } from '../offline/client-store';
import { observedDeletionWatermark, subscribeDeletionWatermark, synchronizeDeletion, validWatermark } from '../deletion-watermark';

export type TtsSettingsPublic = {
  enabled: boolean;
  mode: 'inherit' | 'custom';
  baseUrl: string;
  protocol: 'auto' | 'openai-speech' | 'mimo-tts';
  model: string;
  voice: string;
  instructions: string;
  speed: number;
  format: 'mp3' | 'opus' | 'wav';
  hasApiKey: boolean;
  available: boolean;
  resolvedSource: 'custom' | 'inherited' | 'env' | 'unconfigured';
  resolvedProtocol: 'openai-speech' | 'mimo-tts';
  resolvedBaseUrl?: string;
  resolvedLabel?: string;
  voiceConfigId?: string;
};

export type CloudSpeakOptions = {
  cacheScope?: string | undefined;
  voice?: string | undefined;
  speed?: number | undefined;
  format?: 'mp3' | 'opus' | 'wav' | undefined;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
  purpose?: 'turn_only' | undefined;
  commute?: { episode: string; segmentId: string; timeZone: string } | undefined;
};
export type CloudAudioResult =
  | { ok: true; blob: Blob; fromCache: boolean }
  | { ok: false; reason: 'unconfigured' | 'offline' | 'aborted' | 'failed'; message: string };

type CloudAudioFailure = Extract<CloudAudioResult, { ok: false }>;
const aborted = { ok: false, reason: 'aborted', message: '已停止朗读。' } as const;
const failed = { ok: false, reason: 'failed', message: '云端语音暂时不可用，已切为静音文字跟读。' } as const;
const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const offlineFailure = () => ({ ok: false, reason: 'offline', message: offlineMessage }) as const;
const CACHE_PREFIX = 'mangekyo-tts-v2:';
const unavailableMessage = '尚未配置云端语音，已切为静音文字跟读。';
const offlineMessage = '离线且本段尚无已缓存云端音频，已切为静音文字跟读。';
let settingsCache: TtsSettingsPublic | null = null;

export async function fetchTtsSettings(force = false): Promise<TtsSettingsPublic | null> {
  if (settingsCache && !force) return settingsCache;
  try {
    settingsCache = await api<TtsSettingsPublic>('/tts/settings', { cache: 'no-store' });
    setOfflineVoice(settingsCache.voiceConfigId ?? '');
    return settingsCache;
  } catch {
    return null;
  }
}

export function invalidateTtsSettingsCache(): void {
  settingsCache = null;
  setOfflineVoice('');
  cloudAudioPlayer.stop();
}

async function digestText(input: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function openAudioCache(text: string, opts: CloudSpeakOptions, generation: string) {
  if (typeof caches === 'undefined' || !globalThis.crypto?.subtle || !validWatermark(generation)) return null;
  const input = JSON.stringify([opts.cacheScope, text, opts.voice, opts.format, opts.speed, opts.instructions]);
  try {
    const name = CACHE_PREFIX + generation;
    if (typeof caches.keys === 'function') {
      for (const stale of await caches.keys()) {
        const previous = stale.slice(CACHE_PREFIX.length);
        if (
          stale === 'mangekyo-tts-v1' ||
          (stale.startsWith(CACHE_PREFIX) && validWatermark(previous) && BigInt(previous) < BigInt(generation))
        )
          await caches.delete(stale).catch(() => {});
      }
    }
    const hash = await digestText(input);
    return { cache: await caches.open(name), key: `https://mangekyo.local/tts-cache/${hash}` };
  } catch {
    return null;
  }
}

export async function hasCachedCloudAudio(text: string, opts: CloudSpeakOptions = {}): Promise<boolean> {
  const generation = observedDeletionWatermark();
  const entry = await openAudioCache(text, opts, generation);
  const hit = await entry?.cache.match(entry.key).catch(() => undefined);
  return Boolean(hit) && observedDeletionWatermark() === generation;
}

function requestAudio(text: string, opts: CloudSpeakOptions, accept: string, signal?: AbortSignal, voiceConfigId?: string) {
  const { voice, speed, format, instructions, purpose } = opts;
  return apiFetch('/api/tts/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: accept },
    signal: signal ?? null,
    cache: 'no-store',
    body: JSON.stringify({
      text,
      voice,
      speed,
      format,
      instructions,
      purpose,
      voiceConfigId,
      ...(opts.commute || purpose ? { cacheAudio: false } : {}),
    }),
  });
}

async function audioFailure(response: Response): Promise<CloudAudioFailure & { retryFull: boolean }> {
  const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string } | null;
  return {
    ok: false,
    reason: body?.code === 'tts_unconfigured' ? 'unconfigured' : 'failed',
    message: body?.error ?? failed.message,
    retryFull: body?.code === 'tts_upstream_invalid' || body?.code === 'tts_upstream_empty' || body?.code === 'tts_upstream_unavailable',
  };
}

export async function synthesizeCloudAudio(text: string, opts: CloudSpeakOptions = {}): Promise<CloudAudioResult> {
  if (!text.trim()) return { ...failed, message: '没有可朗读的文字。' };
  if (opts.purpose) return failed;
  const generation = observedDeletionWatermark();
  const stopped = () => opts.signal?.aborted || observedDeletionWatermark() !== generation;
  if (stopped()) return aborted;
  const entry = await openAudioCache(text, opts, generation);
  const cached = await entry?.cache
    .match(entry.key)
    .then(hit => hit?.blob())
    .catch(() => undefined);
  if (stopped()) return aborted;
  if (cached) return { ok: true, blob: cached, fromCache: true };
  if (offline()) return offlineFailure();
  try {
    const response = await requestAudio(text, opts, 'audio/*', opts.signal);
    if (!response.ok) return await audioFailure(response);
    const blob = await response.blob();
    if (stopped()) return aborted;
    if (entry) await entry.cache.put(entry.key, new Response(blob)).catch(() => {});
    return stopped() ? aborted : { ok: true, blob, fromCache: false };
  } catch {
    return stopped() ? aborted : offline() ? offlineFailure() : failed;
  }
}

async function carePaused(signal?: AbortSignal) {
  const response = await api<{ pause: { active: boolean } }>('/care/support', { cache: 'no-store', ...(signal ? { signal } : {}) });
  return response.pause.active;
}

const commuteCacheName = 'mangekyo-commute-audio-v1';
const commuteCacheKey = 'https://mangekyo.local/tts-cache/commute';
const maxEpisode = 8 * 1024 * 1024;
const ttl = 24 * 60 * 60 * 1000;
type EpisodeManifest = {
  episode: string;
  generation: string;
  voice: string;
  expires: number;
  startedAt: number;
  parts: [string, number, string][];
};
const setOfflineVoice = (voice: string) => {
  try {
    localStorage.setItem(commuteCacheName, voice);
  } catch {
    /* storage may be disabled */
  }
};

async function savedEpisode(episode: string, generation: string, signal?: AbortSignal) {
  if (typeof caches === 'undefined' || !validWatermark(generation)) return;
  const cache = await caches.open(commuteCacheName);
  const saved = await withClientLock(commuteCacheName, async () => {
    const response = await cache.match(commuteCacheKey);
    if (!response) return null;
    const manifest = parseEpisode(response);
    if (manifest?.generation === generation && manifest.expires > Date.now()) return { response, manifest };
    if (generation === observedDeletionWatermark()) await cache.delete(commuteCacheKey);
    return null;
  });
  if (!saved) return;
  const { manifest } = saved;
  if (manifest.episode !== episode) return;
  if (offline()) {
    if (manifest.voice !== localStorage.getItem(commuteCacheName)) return;
  } else {
    const current = await synchronizeDeletion();
    const voice = await fetchTtsSettings(true);
    if (current !== generation || voice?.voiceConfigId !== manifest.voice || (await carePaused(signal))) return;
  }
  if (signal?.aborted || generation !== observedDeletionWatermark()) return;
  return saved;
}

function parseEpisode(response: Response): EpisodeManifest | null {
  try {
    return JSON.parse(decodeURIComponent(response.headers.get('x-episode') ?? 'null'));
  } catch {
    return null;
  }
}

export async function offlineCommuteExpiry(episode: string, generation: string, mode: CommuteMode = 'recall'): Promise<number> {
  try {
    const saved = await savedEpisode(episode, generation);
    if (!saved || (mode === 'listen' && saved.manifest.parts.some(([id]) => id.endsWith(':prompt')))) return 0;
    return saved.manifest.expires;
  } catch {
    return 0;
  }
}

async function confirmCommuteSegment(timeZone: string, id: string, text: string, signal: AbortSignal) {
  const current = await api<{ version: string; segments: CommuteSegment[] }>(
    `/today/commute-audio?timeZone=${encodeURIComponent(timeZone)}`,
    { cache: 'no-store', signal },
  );
  const matches = (clip: CommuteSegment) => clip.segmentId === id && clip.spokenText === text;
  if (current.version !== 'commute-audio@2' || !current.segments.some(s => matches(s) || commuteClips(s, 'recall').some(matches))) {
    throw new Error('本段内容已变化，请刷新通勤串讲。');
  }
}

async function savedCommuteSegment(opts: NonNullable<CloudSpeakOptions['commute']>, text: string, generation: string, signal: AbortSignal) {
  const { episode, segmentId } = opts;
  const saved = await savedEpisode(episode, generation, signal);
  if (!saved) return;
  let start = 0;
  for (const [id, size, digest] of saved.manifest.parts) {
    if (id === segmentId && (await digestText(text)) === digest) {
      const blob = await saved.response.blob();
      if (blob.size >= start + size && blob.size <= maxEpisode) return blob.slice(start, start + size, 'audio/mpeg');
      return;
    }
    start += size;
  }
  return;
}

async function boundedMp3(response: Response, budget: number): Promise<Blob> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('语音段落为空。');
  const chunks: ArrayBuffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      budget -= value.byteLength;
      if (budget < 0) throw new Error('本集语音超过 8 MiB，可继续阅读文字。');
      const chunk = new Uint8Array(value);
      chunks.push(chunk.buffer);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new Blob(chunks, { type: 'audio/mpeg' });
}

export async function saveOfflineCommute(
  episode: string,
  timeZone: string,
  segments: readonly CommuteSegment[],
  generation: string,
  signal: AbortSignal,
  mode: CommuteMode = 'recall',
): Promise<void> {
  if (typeof caches === 'undefined' || !globalThis.crypto?.subtle || !segments.length || !validWatermark(generation))
    throw new Error('当前浏览器无法保存本集语音。');
  const validate = async () => {
    signal.throwIfAborted();
    if ((await synchronizeDeletion()) !== generation) throw new Error('阅读授权已变化，请刷新本集。');
    if (await carePaused(signal)) throw new Error('照护暂停期间可继续阅读文字。');
    signal.throwIfAborted();
  };
  const startedAt = Date.now();
  await validate();
  const voice = (await fetchTtsSettings(true))?.voiceConfigId;
  if (!voice) throw new Error(unavailableMessage);
  const parts: EpisodeManifest['parts'] = [];
  const blobs: Blob[] = [];
  let remaining = maxEpisode;
  const decoder = new OfflineAudioContext(1, 1, 24_000);
  for (const { segmentId, spokenText } of segments.flatMap(segment => commuteClips(segment, mode))) {
    await validate();
    await confirmCommuteSegment(timeZone, segmentId, spokenText, signal);
    const response = await requestAudio(
      spokenText,
      { format: 'mp3', commute: { episode, segmentId, timeZone } },
      'audio/mpeg',
      signal,
      voice,
    );
    if (!response.ok) throw new Error((await audioFailure(response)).message);
    if (response.headers.get('x-tts-config') !== voice || response.headers.get('content-type') !== 'audio/mpeg') {
      await response.body?.cancel();
      throw new Error('无法验证本集语音格式或语音配置。');
    }
    const blob = await boundedMp3(response, remaining);
    if (!blob.size || !(await decoder.decodeAudioData(await blob.arrayBuffer())).length) throw new Error('语音段落无法播放。');
    remaining -= blob.size;
    parts.push([segmentId, blob.size, await digestText(spokenText)]);
    blobs.push(blob);
  }
  await validate();
  if ((await fetchTtsSettings(true))?.voiceConfigId !== voice) throw new Error('语音配置已变化，请重新保存。');
  const cache = await caches.open(commuteCacheName);
  await withClientLock(commuteCacheName, async () => {
    const existing = await cache.match(commuteCacheKey);
    if (existing && (parseEpisode(existing)?.startedAt ?? 0) > startedAt) throw new Error('另一页面已更新离线语音。');
    signal.throwIfAborted();
    if (observedDeletionWatermark() !== generation) throw new Error('阅读授权已变化，请刷新本集。');
    const manifest = { episode, generation, voice, startedAt, expires: Date.now() + ttl, parts } satisfies EpisodeManifest;
    // One atomic Cache.put makes a complete replacement visible to all readers.
    await cache.put(
      commuteCacheKey,
      new Response(new Blob(blobs), { headers: { 'X-Episode': encodeURIComponent(JSON.stringify(manifest)) } }),
    );
  });
}

type PlaybackResult = CloudAudioFailure | { ok: true; fromCache: boolean };
export class CloudAudioPlayer {
  private audio: HTMLAudioElement | undefined;
  private objectUrl: string | undefined;
  private controller: AbortController | undefined;
  private generation = 0;
  private ended: ((completed: boolean) => void) | undefined;
  private cleanup: (() => void) | undefined;
  private pcm: Awaited<ReturnType<typeof openPcmPlayer>> | undefined;
  private context?: AudioContext;
  private worklet: Promise<void> | undefined;
  private rate = 1;
  private paused = false;
  private carePaused = false;
  private silence?: { remaining: number; started: number; timer?: number };

  setCarePaused(active: boolean): void {
    this.carePaused = active;
    if (active) this.stop();
  }

  stop(): void {
    this.complete(this.generation, false);
  }

  // Keep the gap in the same playback lifecycle so another speaker can interrupt it.
  waitForSilence(ms: number, onEnded: (completed: boolean) => void): void {
    this.stop();
    if (this.carePaused) return onEnded(false);
    this.ended = onEnded;
    this.silence = { remaining: ms, started: 0 };
    this.cleanup = this.guardPlayback(observedDeletionWatermark(), this.generation);
    this.resume();
  }

  pause(): void {
    this.paused = true;
    const gap = this.silence;
    if (gap?.timer !== undefined) {
      window.clearTimeout(gap.timer);
      delete gap.timer;
      gap.remaining = Math.max(0, gap.remaining - (performance.now() - gap.started));
    }
    this.audio?.pause();
    if (this.pcm) void this.context?.suspend().catch(() => {});
  }

  resume(): void {
    this.paused = false;
    const gap = this.silence;
    if (gap && gap.timer === undefined) {
      const generation = this.generation;
      gap.started = performance.now();
      const timer = window.setTimeout(() => {
        if (gap.timer === timer && !this.paused) this.complete(generation, true);
      }, gap.remaining);
      gap.timer = timer;
    }
    void this.audio?.play().catch(() => {});
    if (this.pcm) void this.context?.resume().catch(() => {});
  }

  setRate(rate: number): void {
    this.rate = Math.min(2, Math.max(0.5, rate));
    if (this.audio) this.audio.playbackRate = this.rate;
    this.pcm?.setRate(this.rate);
  }

  prepare(): boolean {
    try {
      this.context ??= new AudioContext({ latencyHint: 'interactive' });
      void this.context.resume().catch(() => {});
      this.worklet ??= this.context.audioWorklet?.addModule(pcmWorkletUrl);
      void this.worklet?.catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  private guardPlayback(watermark: string, generation: number) {
    const stop = () => this.complete(generation, false);
    const unsubscribe = subscribeDeletionWatermark(() => {
      if (observedDeletionWatermark() !== watermark) stop();
    });
    const hide = () => {
      if (document.hidden) stop();
    };
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('pagehide', stop);
      document.removeEventListener('visibilitychange', hide);
      unsubscribe();
    };
  }

  async play(
    text: string,
    opts: CloudSpeakOptions & { rate?: number; onEnded?: (completed: boolean) => void } = {},
  ): Promise<PlaybackResult> {
    if (this.carePaused) {
      opts.onEnded?.(false);
      return aborted;
    }
    this.stop();
    if (typeof Audio === 'undefined') return { ...failed, message: unavailableMessage };
    const generation = this.generation;
    const controller = (this.controller = new AbortController());
    const signal = controller.signal;
    const watermark = observedDeletionWatermark();
    this.ended = opts.onEnded;
    this.setRate(opts.rate ?? 1);
    this.paused = false;
    const stop = () => this.complete(generation, false);
    let checking = false;
    const checkCare = async () => {
      if (checking || signal.aborted || offline()) return;
      checking = true;
      try {
        if (await carePaused(signal)) stop();
      } catch {
        /* live speech also checks the host gate */
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void checkCare(), 1000);
    const unguard = this.guardPlayback(watermark, generation);
    opts.signal?.addEventListener('abort', stop, { once: true });
    this.cleanup = () => {
      window.clearInterval(timer);
      unguard();
      opts.signal?.removeEventListener('abort', stop);
    };
    if (opts.signal?.aborted) {
      stop();
      return aborted;
    }
    const canStream = this.prepare();
    try {
      const result = await this.load(text, opts, watermark, generation, signal, canStream);
      if (signal.aborted) return aborted;
      if (!result.ok) {
        stop();
        return result;
      }
      if ('blob' in result) await this.playBlob(result.blob, generation);
      return signal.aborted ? aborted : { ok: true, fromCache: result.fromCache };
    } catch {
      if (signal.aborted) return aborted;
      stop();
      return offline() ? offlineFailure() : failed;
    }
  }

  private async load(
    text: string,
    opts: CloudSpeakOptions,
    watermark: string,
    generation: number,
    signal: AbortSignal,
    canStream: boolean,
  ) {
    const entry = opts.commute || opts.purpose ? null : await openAudioCache(text, opts, watermark);
    if (opts.commute) {
      if (!offline()) {
        try {
          await confirmCommuteSegment(opts.commute.timeZone, opts.commute.segmentId, text, signal);
        } catch (error) {
          return { ...failed, message: error instanceof Error ? error.message : failed.message };
        }
      }
      const blob = await savedCommuteSegment(opts.commute, text, watermark, signal).catch(() => undefined);
      if (blob) return { ok: true, blob, fromCache: true } as const;
    } else if (entry) {
      const cached = await entry?.cache
        .match(entry.key)
        .then(hit => hit?.blob())
        .catch(() => undefined);
      if (cached && (offline() || !(await carePaused(signal)))) return { ok: true, blob: cached, fromCache: true } as const;
    }
    signal.throwIfAborted();
    if (offline()) return offlineFailure();
    if (opts.purpose && !canStream) return failed;
    const whole = async (response: Response) => {
      if (!response.ok) return audioFailure(response);
      const blob = await response.blob();
      signal.throwIfAborted();
      if (entry && blob.size) void entry.cache.put(entry.key, new Response(blob)).catch(() => {});
      return { ok: true, blob, fromCache: response.headers.get('x-tts-cache') === 'hit' } as const;
    };
    if (canStream) {
      const attempt = new AbortController();
      const streamSignal = AbortSignal.any([signal, attempt.signal]);
      try {
        const response = await requestAudio(text, opts, pcmMediaType, streamSignal);
        if (response.ok && response.headers.get('content-type')?.split(';', 1)[0] === pcmMediaType) {
          const context = this.context!;
          const pcm = await openPcmPlayer(context, this.worklet ?? Promise.reject(new Error('No AudioWorklet')), streamSignal);
          this.pcm = pcm;
          pcm.setRate(this.rate);
          if (this.paused) void context.suspend().catch(() => {});
          let started = false;
          const first = pcm.started.then(() => {
            started = true;
            return { ok: true, fromCache: false } as const;
          });
          const read = readPcmFrames(response, pcm.push, streamSignal).then(() => pcm.finish());
          const finished = Promise.all([read, pcm.drained]).then(([, completed]) => completed);
          void pcm.drained.then(completed => {
            if (!completed) attempt.abort();
          });
          void finished.then(
            completed => {
              if (started) window.setTimeout(() => this.complete(generation, completed), 0);
            },
            () => {
              if (started) this.complete(generation, false);
            },
          );
          const result = await Promise.race([first, finished.then<PlaybackResult>(completed => (completed ? first : failed))]);
          if (result.ok || opts.purpose) return result;
        } else if (response.ok) {
          if (!opts.purpose) return await whole(response);
          await response.body?.cancel();
          return failed;
        } else {
          const error = await audioFailure(response);
          if (!error.retryFull || opts.purpose) return error;
        }
      } catch (error) {
        if (opts.purpose || signal.aborted || (error instanceof Error && error.message === 'speech_care_paused')) throw error;
      }
      attempt.abort();
      signal.throwIfAborted();
      this.pcm?.close();
      this.pcm = undefined;
    }
    signal.throwIfAborted();
    return whole(await requestAudio(text, opts, 'audio/*', signal));
  }

  private async playBlob(blob: Blob, generation: number) {
    if (!blob.size) throw new Error('Empty audio');
    this.objectUrl = URL.createObjectURL(blob);
    const audio = (this.audio = new Audio(this.objectUrl));
    audio.playbackRate = this.rate;
    audio.onended = () => this.complete(generation, true);
    audio.onerror = () => this.complete(generation, false);
    if (!this.paused) await audio.play();
  }

  prefetch(text: string, opts: CloudSpeakOptions = {}): void {
    if (this.carePaused) return;
    void synthesizeCloudAudio(text, opts).catch(() => {});
  }

  private complete(generation: number, completed: boolean): void {
    if (generation !== this.generation) return;
    this.generation += 1;
    if (this.silence) window.clearTimeout(this.silence.timer);
    delete this.silence;
    const callback = this.ended;
    this.ended = undefined;
    this.cleanup?.();
    this.cleanup = undefined;
    this.pcm?.close();
    this.pcm = undefined;
    if (this.context?.state === 'running') void this.context.suspend().catch(() => {});
    this.controller?.abort();
    this.controller = undefined;
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.pause();
    }
    this.audio = undefined;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
    callback?.(completed);
  }
}

export const cloudAudioPlayer = new CloudAudioPlayer();
