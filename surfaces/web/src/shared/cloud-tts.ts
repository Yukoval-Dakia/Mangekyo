import { api } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark, validWatermark } from '../deletion-watermark';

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
};

export type CloudSpeakOptions = {
  cacheScope?: string | undefined;
  voice?: string | undefined;
  speed?: number | undefined;
  format?: 'mp3' | 'opus' | 'wav' | undefined;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
};
export type CloudAudioResult =
  | { ok: true; blob: Blob; fromCache: boolean }
  | { ok: false; reason: 'unconfigured' | 'offline' | 'aborted' | 'failed'; message: string };

const CACHE_PREFIX = 'mangekyo-tts-v2:';
const unavailableMessage = '尚未配置云端语音，已切为静音文字跟读。';
const offlineMessage = '离线且本段尚无已缓存云端音频，已切为静音文字跟读。';
let settingsCache: TtsSettingsPublic | null = null;

export async function fetchTtsSettings(force = false): Promise<TtsSettingsPublic | null> {
  if (settingsCache && !force) return settingsCache;
  try {
    settingsCache = await api<TtsSettingsPublic>('/tts/settings');
    return settingsCache;
  } catch { return null; }
}

export function invalidateTtsSettingsCache(): void { settingsCache = null; }

async function openAudioCache(text: string, opts: CloudSpeakOptions, generation: string) {
  if (typeof caches === 'undefined' || !globalThis.crypto?.subtle || !validWatermark(generation)) return null;
  const input = JSON.stringify([opts.cacheScope, text, opts.voice, opts.format, opts.speed, opts.instructions]);
  try {
    const name = CACHE_PREFIX + generation;
    if (typeof caches.keys === 'function') {
      for (const stale of await caches.keys()) {
        const previous = stale.slice(CACHE_PREFIX.length);
        if (stale === 'mangekyo-tts-v1' || (stale.startsWith(CACHE_PREFIX) && validWatermark(previous) && BigInt(previous) < BigInt(generation)))
          await caches.delete(stale).catch(() => {});
      }
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { cache: await caches.open(name), key: `https://mangekyo.local/tts-cache/${hash}` };
  } catch { return null; }
}

export async function hasCachedCloudAudio(text: string, opts: CloudSpeakOptions = {}): Promise<boolean> {
  const generation = observedDeletionWatermark();
  const entry = await openAudioCache(text, opts, generation);
  const hit = await entry?.cache.match(entry.key).catch(() => undefined);
  return Boolean(hit) && observedDeletionWatermark() === generation;
}

export async function synthesizeCloudAudio(text: string, opts: CloudSpeakOptions = {}): Promise<CloudAudioResult> {
  if (!text.trim()) return { ok: false, reason: 'failed', message: '没有可朗读的文字。' };
  const generation = observedDeletionWatermark();
  const stopped = () => opts.signal?.aborted || observedDeletionWatermark() !== generation;
  const aborted = { ok: false, reason: 'aborted', message: '已停止朗读。' } as const;
  if (stopped()) return aborted;
  const entry = await openAudioCache(text, opts, generation);
  const cached = await entry?.cache.match(entry.key).then(hit => hit?.blob()).catch(() => undefined);
  if (stopped()) return aborted;
  if (cached) return { ok: true, blob: cached, fromCache: true };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, reason: 'offline', message: offlineMessage };
  try {
    const response = await fetch('/api/tts/speak', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: opts.signal ?? null,
      body: JSON.stringify({ text, ...(opts.voice ? { voice: opts.voice } : {}), ...(opts.speed !== undefined ? { speed: opts.speed } : {}), ...(opts.format ? { format: opts.format } : {}), ...(opts.instructions ? { instructions: opts.instructions } : {}) }),
    });
    if (!response.ok) {
      let message = '云端语音暂时不可用，已切为静音文字跟读。';
      let code = '';
      try {
        const body = await response.json() as { error?: string; code?: string };
        if (body.error) message = body.error;
        code = body.code ?? '';
      } catch { /* audio proxy may return a non-JSON error */ }
      return { ok: false, reason: response.status === 503 && code === 'tts_unconfigured' ? 'unconfigured' : 'failed', message };
    }
    const blob = await response.blob();
    if (stopped()) return aborted;
    if (entry) await entry.cache.put(entry.key, new Response(blob)).catch(() => {});
    return stopped() ? aborted : { ok: true, blob, fromCache: false };
  } catch (error) {
    if (stopped() || (error instanceof DOMException && error.name === 'AbortError')) return aborted;
    return { ok: false, reason: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'failed', message: typeof navigator !== 'undefined' && navigator.onLine === false ? offlineMessage : '云端语音暂时不可用，已切为静音文字跟读。' };
  }
}

export class CloudAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private objectUrl: string | null = null;
  private controller: AbortController | null = null;
  private generation = 0;
  private ended: ((completed: boolean) => void) | undefined;
  private reportStop = true;
  private unsubscribe: (() => void) | undefined;

  stop(): void {
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.controller?.abort();
    this.controller = null;
    if (this.audio) { this.audio.onended = null; this.audio.onerror = null; this.audio.pause(); }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    if (this.reportStop) this.ended?.(false);
    this.ended = undefined;
    this.reportStop = true;
  }

  pause(): void { this.audio?.pause(); }
  resume(): void { void this.audio?.play().catch(() => {}); }
  setRate(rate: number): void { if (this.audio) this.audio.playbackRate = rate; }

  async play(text: string, opts: CloudSpeakOptions & { rate?: number; onEnded?: (completed: boolean) => void } = {}): Promise<CloudAudioResult> {
    this.stop();
    if (typeof Audio === 'undefined') return { ok: false, reason: 'failed', message: unavailableMessage };
    const generation = this.generation;
    this.controller = new AbortController();
    const watermark = observedDeletionWatermark();
    this.unsubscribe = subscribeDeletionWatermark(() => {
      if (observedDeletionWatermark() !== watermark) this.stop();
    });
    const external = opts.signal;
    const abort = () => this.controller?.abort();
    external?.addEventListener('abort', abort, { once: true });
    if (external?.aborted) abort();
    const result = await synthesizeCloudAudio(text, { ...opts, signal: this.controller.signal });
    external?.removeEventListener('abort', abort);
    if (generation !== this.generation || !result.ok) {
      if (generation === this.generation) {
        this.stop();
        if (!result.ok && result.reason !== 'aborted') opts.onEnded?.(false);
      }
      return result;
    }
    this.ended = opts.onEnded;
    this.objectUrl = URL.createObjectURL(result.blob);
    this.audio = new Audio(this.objectUrl);
    this.audio.playbackRate = opts.rate ?? 1;
    this.audio.onended = () => this.complete(generation, true);
    this.audio.onerror = () => this.complete(generation, false);
    try { await this.audio.play(); }
    catch {
      if (generation === this.generation) {
        this.complete(generation, false);
        return { ok: false, reason: 'failed', message: '音频未能播放，可以直接默读文字。' };
      }
    }
    return result;
  }

  prefetch(text: string, opts: CloudSpeakOptions = {}): void { void synthesizeCloudAudio(text, opts).catch(() => {}); }

  private complete(generation: number, completed: boolean): void {
    if (generation !== this.generation) return;
    const callback = this.ended;
    this.reportStop = false;
    this.stop();
    if (completed) callback?.(true);
  }
}

export const cloudAudioPlayer = new CloudAudioPlayer();
