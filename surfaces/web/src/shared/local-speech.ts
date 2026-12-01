import { useCallback, useEffect, useRef, useState } from 'react';

/** 只选浏览器声明完全本地合成的声音；绝不静默回落网络合成、绝不跨语种硬读。 */
export type VoiceCandidate = {
  readonly lang: string;
  readonly localService: boolean;
  readonly default?: boolean;
  readonly name?: string;
};
export type LocalSpeechStatus = 'loading' | 'unavailable' | 'ready';

const normalizeLang = (value: string) => value.trim().toLowerCase().replace(/_/g, '-');

/** 从原句文本确定性推断脚本语言；纯数字或标点不强行猜测。 */
export function inferSpeechLang(text: string): string | null {
  if (/[぀-ヿ]/u.test(text)) return 'ja';
  if (/[가-힯]/u.test(text)) return 'ko';
  if (/[㐀-鿿]/u.test(text)) return 'zh';
  if (/[A-Za-z]/u.test(text)) return 'en';
  return null;
}

/** 严格本机声音匹配：完整标签优先、主语种前缀其次，跨语种与非 localService 一律不选。 */
export function matchLocalVoice<V extends VoiceCandidate>(
  voices: readonly V[], lang: string | null,
): V | undefined {
  if (!lang) return undefined;
  const target = normalizeLang(lang);
  const primary = target.split('-')[0]!;
  const local = voices.filter(voice => voice.localService === true);
  const exact = local.filter(voice => normalizeLang(voice.lang) === target);
  if (exact.length) return exact.find(voice => voice.default) ?? exact[0];
  const prefix = local.filter(voice => normalizeLang(voice.lang).startsWith(primary));
  return prefix.find(voice => voice.default) ?? prefix[0];
}

/** 为一句跟读原句选声音：节点 lang 优先，否则按文本推断。 */
export function pickLocalVoice<V extends VoiceCandidate>(
  voices: readonly V[], text: string, lang?: string | null,
): V | undefined {
  const wanted = lang && lang.trim() ? lang : inferSpeechLang(text);
  return matchLocalVoice(voices, wanted);
}

let stopActive: (() => void) | undefined;

/** 模块级单声道仲裁：新朗读启动前必须停掉旧朗读，绝不叠音。 */
export function stopActiveSpeech() {
  const stop = stopActive;
  stopActive = undefined;
  stop?.();
}

/**
 * 用已选定的本机声音朗读；`utterance.voice` 必设，防止浏览器静默切到网络声音。
 * 返回停止函数；自然结束或非取消类错误都会触发 onEnded。
 */
export function speakLocal(
  text: string, voice: VoiceCandidate, onEnded: () => void,
): (() => void) | undefined {
  const synthesis = typeof window === 'undefined' ? undefined : window.speechSynthesis;
  if (!synthesis) return undefined;
  stopActiveSpeech();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = voice.lang;
  utterance.voice = voice as SpeechSynthesisVoice;
  utterance.onend = () => {
    if (!utterance.onend) return;
    utterance.onend = null;
    if (stopActive === stop) stopActive = undefined;
    onEnded();
  };
  utterance.onerror = event => {
    if (!utterance.onend && !utterance.onerror) return;
    utterance.onend = null;
    utterance.onerror = null;
    if (stopActive === stop) stopActive = undefined;
    if (event.error !== 'canceled' && event.error !== 'interrupted') onEnded();
  };
  const stop = () => {
    utterance.onend = null;
    utterance.onerror = null;
    if (stopActive === stop) stopActive = undefined;
    synthesis.cancel();
  };
  stopActive = stop;
  synthesis.speak(utterance);
  return stop;
}

/**
 * 读取本机朗读声音，声音列表异步加载时封顶 1500ms 等待 voiceschanged，超时收敛为 unavailable。
 * 每次 text / lang 变化重新选声音并停掉旧朗读。
 */
export function useLocalSpeech(text: string, lang?: string | null): {
  readonly status: LocalSpeechStatus;
  readonly voice: VoiceCandidate | null;
  readonly speak: (onEnded: () => void) => boolean;
  readonly stop: () => void;
} {
  const [state, setState] = useState<{ status: LocalSpeechStatus; voice: VoiceCandidate | null }>({
    status: 'loading', voice: null,
  });
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => {
    const synthesis = typeof window === 'undefined' ? undefined : window.speechSynthesis;
    if (!synthesis) {
      setState({ status: 'unavailable', voice: null });
      return;
    }
    let timer: number | undefined;
    let done = false;
    const finish = (next: { status: LocalSpeechStatus; voice: VoiceCandidate | null }) => {
      if (done) return;
      done = true;
      synthesis.removeEventListener('voiceschanged', check);
      if (timer !== undefined) window.clearTimeout(timer);
      setState(next);
    };
    const check = () => {
      const voice = pickLocalVoice(synthesis.getVoices(), text, lang);
      if (voice) finish({ status: 'ready', voice });
    };
    const initial = pickLocalVoice(synthesis.getVoices(), text, lang);
    if (initial) {
      finish({ status: 'ready', voice: initial });
    } else if (synthesis.getVoices().length === 0) {
      setState({ status: 'loading', voice: null });
      synthesis.addEventListener('voiceschanged', check);
      timer = window.setTimeout(() => finish({ status: 'unavailable', voice: null }), 1500);
    } else {
      finish({ status: 'unavailable', voice: null });
    }
    return () => {
      done = true;
      if (timer !== undefined) window.clearTimeout(timer);
      synthesis.removeEventListener('voiceschanged', check);
      stop.current?.();
      stop.current = null;
    };
  }, [text, lang]);
  const speak = useCallback((onEnded: () => void) => {
    if (!state.voice) return false;
    stop.current?.();
    stop.current = null;
    stop.current = speakLocal(text, state.voice, onEnded) ?? null;
    return stop.current !== null;
  }, [text, state.voice]);
  const stopSpeech = useCallback(() => {
    stop.current?.();
    stop.current = null;
  }, []);
  return { status: state.status, voice: state.voice, speak, stop: stopSpeech };
}
