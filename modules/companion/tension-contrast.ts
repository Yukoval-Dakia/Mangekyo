export type TensionForkKind = 'general_vs_clever' | 'principle_vs_stoploss';

export const MAX_TENSION_CONTRAST_CHARS = 180;

export type TensionContrastInput = {
  readonly fork: TensionForkKind;
  readonly topic?: string;
  readonly primaryAngle?: string;
  readonly alternateAngle?: string;
  readonly recommendation?: string;
};

export type TensionContrastBlock = {
  readonly fork: TensionForkKind;
  readonly singleCompanion: true;
  readonly text: string;
  readonly charLength: number;
};

const CLEAN_RE = /[\p{Cc}\p{Cf}\s]+/gu;
const clean = (value: string | undefined, max: number): string => {
  const normalized = (value ?? '').replace(CLEAN_RE, ' ').trim();
  return normalized.length <= max ? normalized : normalized.slice(0, max - 1).trimEnd() + '…';
};

const DEFAULTS: Readonly<Record<TensionForkKind, { readonly a: string; readonly b: string; readonly cue: string }>> = Object.freeze({
  general_vs_clever: {
    a: '通法稳拿：按标准步骤走，条件不易漏且可迁移',
    b: '巧法省时：抓对称/特值结构一步直达，前提要看清',
    cue: '由同一位同伴一句话对照两条路，让你按当下精力自选，不搞多人角色扮演。',
  },
  principle_vs_stoploss: {
    a: '底层补根：拆透因果与边界，后续同族题不再反复',
    b: '考前止损：先锁高频得分步与易错红线，保住当下分数',
    cue: '由同一位同伴直白摆出取舍，你定节奏，不拉多角色群聊。',
  },
});

/** Detect whether the current learning fork warrants a compact single-companion dual-perspective contrast. */
export function detectTensionFork(
  question?: string,
  signals?: { readonly examSoon?: boolean; readonly stuckCount?: number },
): TensionForkKind | null {
  const q = (question ?? '').replace(/\p{Cf}/gu, '');
  if (/通法|巧法|巧解|更快|简便|有没有别的做法|换种方法/.test(q)) return 'general_vs_clever';
  if (/来不及|考前|止损|直接背|补基础|还是先刷|抓重点/.test(q)) return 'principle_vs_stoploss';
  if (signals?.examSoon === true && (signals.stuckCount ?? 0) >= 2) return 'principle_vs_stoploss';
  return null;
}

/** Build a <=180-char single-companion dual-perspective contrast (zero multi-avatar group theater). */
export function formatTensionContrast(input: TensionContrastInput): TensionContrastBlock {
  const preset = DEFAULTS[input.fork];
  const topic = clean(input.topic, 24);
  const a = clean(input.primaryAngle, 56) || preset.a;
  const b = clean(input.alternateAngle, 56) || preset.b;
  const cue = clean(input.recommendation, 48) || preset.cue;
  const head = topic ? `【双视角对照·${topic}】` : '【双视角对照】';
  const raw = `${head}①${a}；②${b}。${cue}`;
  const text = raw.length <= MAX_TENSION_CONTRAST_CHARS
    ? raw
    : raw.slice(0, MAX_TENSION_CONTRAST_CHARS - 1).trimEnd() + '…';
  return { fork: input.fork, singleCompanion: true, text, charLength: text.length };
}
