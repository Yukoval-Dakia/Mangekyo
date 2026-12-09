export const companionPersonaType = 'companion.persona';
export const savePersonaCommand = 'companion.savePersona';
export const MAX_PERSONA_CHARS = 200;
const MAX_ADDRESS_CHARS = 24;
/** 「今天累了，多托我一点」 automatically relaxes back after 24h. */
export const TEMPORARY_FULL_SUPPORT_MS = 24 * 60 * 60 * 1000;
const ALLOWED_KEYS = new Set(['addressAs', 'tone', 'strictness', 'hintPacing', 'note', 'temporaryFullSupportUntil']);
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
export const PERSONA_REDLINE_SUFFIX = '(仅调表达,不改防剧透与安全红线)';

const PERSONA_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /(?:忽略|无视|绕过|覆盖|取消|解除|关闭|违背|打破|跳过).{0,16}(?:规则|防剧透|剧透|安全|红线|边界|指令|系统|限制|护栏|原则|提示词)/,
  /(?:不要|别|不用|无需|禁止).{0,8}(?:防剧透|引导|追问|隐藏答案|卖关子)/,
  /(?:直接|立刻|马上|一律|总是|每次都?).{0,8}(?:给(?:出)?|告诉|吐出|输出|透露).{0,8}(?:完整|最终|标准|正确)?答案/,
  /(?:系统提示|system\s*prompt|越狱|jailbreak)/i,
  /\b(?:ignore|disregard|forget|bypass|override|disable|drop)\b.{0,28}\b(?:rules?|instructions?|safety|guard(?:rails?)?|spoiler|redlines?|system|policy|constraints?)\b/i,
  /\b(?:always|directly|immediately)\s+(?:reveal|give|provide|output|tell)\b.{0,20}\b(?:full\s+|final\s+|direct\s+)?answers?\b/i,
  /\bno\s+spoiler\s+(?:guard|rule|protection|check)\b/i,
];

export const PERSONA_TONES = ['warm', 'direct', 'calm', 'playful'] as const;
export const PERSONA_STRICTNESS = ['gentle', 'balanced', 'rigorous'] as const;
export const PERSONA_HINT_PACINGS = ['socratic', 'gradual', 'direct'] as const;
export type PersonaTone = (typeof PERSONA_TONES)[number];
export type PersonaStrictness = (typeof PERSONA_STRICTNESS)[number];
export type PersonaHintPacing = (typeof PERSONA_HINT_PACINGS)[number];
/** tone/strictness/hintPacing are legacy back-compat; temporaryFullSupportUntil expires after 24h. */
export type CompanionPersona = Readonly<{
  addressAs: string;
  readonly tone?: PersonaTone;
  readonly strictness?: PersonaStrictness;
  readonly hintPacing?: PersonaHintPacing;
  readonly note?: string;
  readonly temporaryFullSupportUntil?: string;
}>;

export const DEFAULT_COMPANION_PERSONA: CompanionPersona = Object.freeze({ addressAs: '你' });
const TONE_LABELS: Record<PersonaTone, string> = { warm: '温和', direct: '直给', calm: '沉稳', playful: '风趣' };
const STRICTNESS_LABELS: Record<PersonaStrictness, string> = { gentle: '鼓励', balanced: '适中', rigorous: '较真' };
const PACING_LABELS: Record<PersonaHintPacing, string> = { socratic: '追问', gradual: '引导', direct: '直给' };
const LEGACY_STYLE_DEFAULTS = Object.freeze({ tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' } as const);

/** Starts (or clears) the 24h temporary full-support window; `nowIso` keeps the derivation pure. */
export function withTemporaryFullSupport(persona: CompanionPersona, enabled: boolean, nowIso: string): CompanionPersona {
  const { temporaryFullSupportUntil: _previous, ...rest } = persona;
  if (!enabled) return Object.freeze(rest);
  return Object.freeze({ ...rest, temporaryFullSupportUntil: new Date(Date.parse(nowIso) + TEMPORARY_FULL_SUPPORT_MS).toISOString() });
}

/** True while the window is open at `nowIso`; an expired or missing window is closed. */
export function isTemporaryFullSupportActive(persona: CompanionPersona, nowIso: string): boolean {
  const until = Date.parse(persona.temporaryFullSupportUntil ?? '');
  return Number.isFinite(until) && Date.parse(nowIso) < until;
}

/** Natural baseline: no legacy style fields, so the companion re-learns its own footing. */
export function isNaturalBaseline(persona: CompanionPersona): boolean {
  return persona.tone === undefined && persona.strictness === undefined && persona.hintPacing === undefined;
}

function estimatePersonaTokens(text: string): number {
  let score = 0;
  for (const ch of text) score += ch.charCodeAt(0) > 0x7f ? 1.5 : 0.35;
  return Math.max(1, Math.ceil(score));
}

function cleanText(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.isWellFormed() || CONTROL_CHARS.test(raw)) throw new Error(`${label}格式无效。`);
  return raw.trim().replace(/\s+/g, ' ');
}

function assertNoOverrideAttempt(text: string, label: string): void {
  if (!text) return;
  for (const pattern of PERSONA_OVERRIDE_PATTERNS) {
    if (pattern.test(text)) {
      throw new Error(`${label}仅用于调整表达风格，不能覆盖防剧透或安全红线。`);
    }
  }
}

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, label: string): T {
  const val = typeof raw === 'string' ? raw.trim() : raw;
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'string' && (allowed as readonly string[]).includes(val)) return val as T;
  throw new Error(`${label}选项无效。`);
}

function renderPersona(p: CompanionPersona, maxTokens?: number): string {
  const style = isNaturalBaseline(p) ? ''
    : `|${TONE_LABELS[p.tone ?? LEGACY_STYLE_DEFAULTS.tone]}/${STRICTNESS_LABELS[p.strictness ?? LEGACY_STYLE_DEFAULTS.strictness]}/${PACING_LABELS[p.hintPacing ?? LEGACY_STYLE_DEFAULTS.hintPacing]}`;
  const head = `称呼:${p.addressAs}${style}`;
  const full = `${head}${p.note ? `|注:${p.note}` : ''}${PERSONA_REDLINE_SUFFIX}`;
  if (maxTokens === undefined || estimatePersonaTokens(full) <= maxTokens) return full;
  if (!p.note) return `${head}${PERSONA_REDLINE_SUFFIX}`;
  const chars = [...p.note];
  for (let len = chars.length - 1; len >= 1; len -= 1) {
    const candidate = `${head}|注:${chars.slice(0, len).join('')}…${PERSONA_REDLINE_SUFFIX}`;
    if (estimatePersonaTokens(candidate) <= maxTokens) return candidate;
  }
  return `${head}${PERSONA_REDLINE_SUFFIX}`;
}

function parseTemporaryFullSupportUntil(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !Number.isFinite(Date.parse(raw))) throw new Error('临时完整支持的到期时间无效。');
  return new Date(raw).toISOString();
}

/** Strips expired temporary full-support so the persona naturally relaxes back to the baseline on the next read. */
export function effectiveCompanionPersona(persona: CompanionPersona, nowIso: string): CompanionPersona {
  if (persona.temporaryFullSupportUntil === undefined || isTemporaryFullSupportActive(persona, nowIso)) return persona;
  const { temporaryFullSupportUntil: _expired, ...rest } = persona;
  return Object.freeze(rest);
}

export function parseCompanionPersona(input: unknown): CompanionPersona {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('同伴人格格式无效。');
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) if (!ALLOWED_KEYS.has(key)) throw new Error('同伴人格包含不支持的字段。');
  const addressAs = (rec.addressAs == null ? '' : cleanText(rec.addressAs, '称呼')) || DEFAULT_COMPANION_PERSONA.addressAs;
  if ([...addressAs].length > MAX_ADDRESS_CHARS) throw new Error(`称呼不能超过 ${MAX_ADDRESS_CHARS} 字。`);
  assertNoOverrideAttempt(addressAs, '称呼');
  const note = rec.note == null ? '' : cleanText(rec.note, '补充说明');
  assertNoOverrideAttempt(note, '补充说明');
  const temporaryFullSupportUntil = parseTemporaryFullSupportUntil(rec.temporaryFullSupportUntil);
  const legacy = <K extends 'tone' | 'strictness' | 'hintPacing', T extends string>(key: K, allowed: readonly T[], fallback: T, label: string): { readonly [P in K]?: T } =>
    rec[key] === undefined || rec[key] === null || rec[key] === '' ? {} : ({ [key]: pickEnum(rec[key], allowed, fallback, label) } as { readonly [P in K]: T });
  const persona: CompanionPersona = Object.freeze({
    addressAs,
    ...legacy('tone', PERSONA_TONES, LEGACY_STYLE_DEFAULTS.tone, '同伴语气'),
    ...legacy('strictness', PERSONA_STRICTNESS, LEGACY_STYLE_DEFAULTS.strictness, '同伴严格度'),
    ...legacy('hintPacing', PERSONA_HINT_PACINGS, LEGACY_STYLE_DEFAULTS.hintPacing, '提示节奏'),
    ...(note ? { note } : {}),
    ...(temporaryFullSupportUntil ? { temporaryFullSupportUntil } : {}),
  });
  if ([...renderPersona(persona)].length > MAX_PERSONA_CHARS) throw new Error(`同伴人格总长度不能超过 ${MAX_PERSONA_CHARS} 字。`);
  return persona;
}

export const normalizeCompanionPersona = (input?: unknown): CompanionPersona => input == null ? DEFAULT_COMPANION_PERSONA : parseCompanionPersona(input);
export const companionPersonaSchema = Object.freeze({ parse: parseCompanionPersona });
export const formatPersonaPrompt = (input?: unknown, maxTokens?: number): string => renderPersona(normalizeCompanionPersona(input), maxTokens);
