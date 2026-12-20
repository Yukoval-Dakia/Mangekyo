import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpeechAudio } from '@mangekyo/executor-llm-transport';

export const DEFAULT_TTS_CACHE_DIR = join(tmpdir(), 'mangekyo-tts-cache');
const memory = new Map<string, SpeechAudio>();
const knownCacheDirs = new Set<string>([DEFAULT_TTS_CACHE_DIR]);

export function rememberTtsCacheDir(cacheDir: string): void {
  knownCacheDirs.add(cacheDir);
}

export function peekCachedSpeech(key: string): SpeechAudio | undefined {
  return memory.get(key);
}

export function takeCachedSpeech(key: string): SpeechAudio | undefined {
  const audio = memory.get(key);
  if (audio) {
    memory.delete(key);
    memory.set(key, audio);
  }
  return audio;
}

export function putCachedSpeech(key: string, audio: SpeechAudio): void {
  memory.set(key, audio);
  if (memory.size > 48) memory.delete(memory.keys().next().value!);
}

export async function purgeTtsCache(cacheDir?: string): Promise<void> {
  memory.clear();
  await Promise.all(
    (cacheDir ? [cacheDir] : [...knownCacheDirs]).map(dir => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
}
