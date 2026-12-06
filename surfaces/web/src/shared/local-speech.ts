import { useCallback, useEffect, useRef, useState } from 'react';
import { cloudAudioPlayer } from './cloud-tts';

/** Kept as a compatibility type for callers; voices are now selected by cloud settings. */
export type VoiceCandidate = {
  readonly lang: string;
  readonly localService: boolean;
  readonly default?: boolean;
  readonly name?: string;
};
export type LocalSpeechStatus = 'loading' | 'unavailable' | 'ready';

const normalizeLang = (value: string) => value.trim().toLowerCase().replace(/_/g, '-');

export function inferSpeechLang(text: string): string | null {
  if (/[぀-ヿ]/u.test(text)) return 'ja';
  if (/[가-힯]/u.test(text)) return 'ko';
  if (/[㐀-鿿]/u.test(text)) return 'zh';
  if (/[A-Za-z]/u.test(text)) return 'en';
  return null;
}

/** Pure legacy matcher kept for saved voice preferences and existing tests. */
export function matchLocalVoice<V extends VoiceCandidate>(voices: readonly V[], lang: string | null): V | undefined {
  if (!lang) return undefined;
  const target = normalizeLang(lang);
  const primary = target.split('-')[0]!;
  const local = voices.filter(voice => voice.localService === true);
  const exact = local.filter(voice => normalizeLang(voice.lang) === target);
  if (exact.length) return exact.find(voice => voice.default) ?? exact[0];
  const prefix = local.filter(voice => {
    const value = normalizeLang(voice.lang);
    return value === primary || value.startsWith(primary + '-');
  });
  return prefix.find(voice => voice.default) ?? prefix[0];
}

export function pickLocalVoice<V extends VoiceCandidate>(voices: readonly V[], text: string, lang?: string | null): V | undefined {
  return matchLocalVoice(voices, lang?.trim() ? lang : inferSpeechLang(text));
}

export function stopActiveSpeech(): void { cloudAudioPlayer.stop(); }

export function speakLocal(text: string, _voice: VoiceCandidate, onEnded: (completed: boolean) => void): (() => void) | undefined {
  if (typeof Audio === 'undefined') return undefined;
  void cloudAudioPlayer.play(text, { onEnded });
  return stopActiveSpeech;
}

/** Cloud speech shares the old synchronous-start API; availability is learned on the first request. */
export function useLocalSpeech(text: string, _lang?: string | null): {
  readonly status: LocalSpeechStatus;
  readonly voice: VoiceCandidate | null;
  readonly speak: (onEnded: (completed: boolean) => void) => boolean;
  readonly stop: () => void;
} {
  const [unavailable, setUnavailable] = useState(false);
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (active.current) cloudAudioPlayer.stop();
    };
  }, []);
  useEffect(() => { if (active.current) stopActiveSpeech(); }, [text]);
  const voice: VoiceCandidate = { lang: 'zh-CN', localService: false, name: '云端语音' };
  const speak = useCallback((onEnded: (completed: boolean) => void) => {
    if (typeof Audio === 'undefined' || !text.trim()) return false;
    active.current = true;
    void cloudAudioPlayer.play(text, {
      onEnded: completed => {
        active.current = false;
        if (mounted.current && !completed) setUnavailable(true);
        onEnded(completed);
      },
    });
    return true;
  }, [text]);
  const stop = useCallback(() => {
    active.current = false;
    cloudAudioPlayer.stop();
  }, []);
  return { status: typeof Audio === 'undefined' || unavailable ? 'unavailable' : 'ready', voice: unavailable ? null : voice, speak, stop };
}
