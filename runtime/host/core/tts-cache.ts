import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpeechAudio } from '@mangekyo/executor-llm-transport';

export type CachedSpeechEntry = {
  readonly audio: SpeechAudio;
  readonly cachedAtMs: number;
};

export const DEFAULT_TTS_CACHE_DIR = join(tmpdir(), 'mangekyo-tts-cache');
const memory = new Map<string, CachedSpeechEntry>();
const knownCacheDirs = new Set<string>([DEFAULT_TTS_CACHE_DIR]);

function learnerNamespace(learnerId: string): string {
  const scoped = learnerId.trim();
  if (!scoped) throw new Error('TTS cache requires a non-empty learnerId.');
  return createHash('sha256').update(scoped).digest('hex');
}

function memoryKey(learnerId: string, key: string): string {
  return `${learnerNamespace(learnerId)}:${key}`;
}

export function learnerTtsCacheDir(cacheDir: string, learnerId: string): string {
  return join(cacheDir, learnerNamespace(learnerId));
}

export function rememberTtsCacheDir(cacheDir: string): void {
  knownCacheDirs.add(cacheDir);
}

export function peekCachedSpeech(learnerId: string, key: string): CachedSpeechEntry | undefined {
  return memory.get(memoryKey(learnerId, key));
}

export function takeCachedSpeech(learnerId: string, key: string): SpeechAudio | undefined {
  const scoped = memoryKey(learnerId, key);
  const entry = memory.get(scoped);
  if (entry) {
    memory.delete(scoped);
    memory.set(scoped, entry);
  }
  return entry?.audio;
}

export function putCachedSpeech(
  learnerId: string,
  key: string,
  audio: SpeechAudio,
  cachedAtMs = Date.now(),
): void {
  const scoped = memoryKey(learnerId, key);
  memory.set(scoped, { audio, cachedAtMs });
  if (memory.size > 48) memory.delete(memory.keys().next().value!);
}

export async function purgeTtsCache(cacheDir?: string): Promise<void> {
  memory.clear();
  await Promise.all(
    (cacheDir ? [cacheDir] : [...knownCacheDirs]).map(dir =>
      rm(dir, { recursive: true, force: true }).catch(() => {}),
    ),
  );
}
