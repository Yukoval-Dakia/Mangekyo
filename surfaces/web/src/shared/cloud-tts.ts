import { api } from '../api';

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
  voice?: string | undefined;
  speed?: number | undefined;
  format?: 'mp3' | 'opus' | 'wav' | undefined;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
};
export type CloudAudioResult =
  | { ok: true; blob: Blob; fromCache: boolean }
  | { ok: false; reason: 'unconfigured' | 'offline' | 'aborted' | 'failed'; message: string };

const CACHE_NAME = 'mangekyo-tts-v1';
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

function fnvHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function cacheKey(text: string, voice?: string, format?: string): string {
  return `https://mangekyo.local/tts-cache/${fnvHash(`${text}|${voice ?? ''}|${format ?? 'mp3'}`)}`;
}

async function audioCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try { return await caches.open(CACHE_NAME); } catch { return null; }
}

async function readCached(text: string, opts: { voice?: string | undefined; format?: 'mp3' | 'opus' | 'wav' | undefined }): Promise<Blob | null> {
  const cache = await audioCache();
  if (!cache) return null;
  try {
    const response = await cache.match(cacheKey(text, opts.voice, opts.format));
    return response ? await response.blob() : null;
  } catch { return null; }
}

export async function hasCachedCloudAudio(text: string, opts: { voice?: string | undefined; format?: 'mp3' | 'opus' | 'wav' | undefined } = {}): Promise<boolean> {
  return (await readCached(text, opts)) !== null;
}

export async function synthesizeCloudAudio(text: string, opts: CloudSpeakOptions = {}): Promise<CloudAudioResult> {
  if (!text.trim()) return { ok: false, reason: 'failed', message: '没有可朗读的文字。' };
  const cached = await readCached(text, opts);
  if (cached) return { ok: true, blob: cached, fromCache: true };
  if (opts.signal?.aborted) return { ok: false, reason: 'aborted', message: '已停止朗读。' };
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
    const cache = await audioCache();
    if (cache) {
      try { await cache.put(cacheKey(text, opts.voice, opts.format), new Response(blob, { headers: { 'Content-Type': blob.type || response.headers.get('Content-Type') || 'audio/mpeg' } })); }
      catch { /* private browsing and quota failures must not block playback */ }
    }
    return { ok: true, blob, fromCache: false };
  } catch (error) {
    if (opts.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) return { ok: false, reason: 'aborted', message: '已停止朗读。' };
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

  stop(): void {
    this.generation += 1;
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
    const external = opts.signal;
    const abort = () => this.controller?.abort();
    external?.addEventListener('abort', abort, { once: true });
    const result = await synthesizeCloudAudio(text, { ...opts, signal: this.controller.signal });
    external?.removeEventListener('abort', abort);
    if (generation !== this.generation || !result.ok) {
      if (generation === this.generation && !result.ok && result.reason !== 'aborted') opts.onEnded?.(false);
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
