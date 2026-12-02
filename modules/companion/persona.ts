export const companionPersonaType = 'companion.persona';
export const MAX_PERSONA_CHARS = 200;
const MAX_ADDRESS_CHARS = 24;
const ALLOWED_KEYS = new Set(['addressAs', 'tone', 'strictness', 'hintPacing', 'note']);
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const PERSONA_TONES = ['warm', 'direct', 'calm', 'playful'] as const;
export const PERSONA_STRICTNESS = ['gentle', 'balanced', 'rigorous'] as const;
export const PERSONA_HINT_PACINGS = ['socratic', 'gradual', 'direct'] as const;
export type PersonaTone = (typeof PERSONA_TONES)[number];
export type PersonaStrictness = (typeof PERSONA_STRICTNESS)[number];
export type PersonaHintPacing = (typeof PERSONA_HINT_PACINGS)[number];
export type CompanionPersona = Readonly<{ addressAs: string; tone: PersonaTone; strictness: PersonaStrictness; hintPacing: PersonaHintPacing; note?: string }>;

export const DEFAULT_COMPANION_PERSONA: CompanionPersona = Object.freeze({ addressAs: '你', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' });
const TONE_LABELS: Record<PersonaTone, string> = { warm: '温暖平等', direct: '直截了当', calm: '沉稳克制', playful: '轻松风趣' };
const STRICTNESS_LABELS: Record<PersonaStrictness, string> = { gentle: '温和鼓励', balanced: '平衡客观', rigorous: '严谨较真' };
const PACING_LABELS: Record<PersonaHintPacing, string> = { socratic: '追问引导', gradual: '阶梯渐进', direct: '精炼直给' };

function cleanText(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.isWellFormed() || CONTROL_CHARS.test(raw)) throw new Error(`${label}格式无效。`);
  return raw.trim().replace(/\s+/g, ' ');
}

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, label: string): T {
  const val = typeof raw === 'string' ? raw.trim() : raw;
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'string' && (allowed as readonly string[]).includes(val)) return val as T;
  throw new Error(`${label}选项无效。`);
}

function renderPersona(p: CompanionPersona): string {
  const extra = p.note ? `；补充：${p.note}` : '';
  return `同伴人格（仅调表达，不改防剧透与安全边界）：称呼「${p.addressAs}」；语气${TONE_LABELS[p.tone]}；严格度${STRICTNESS_LABELS[p.strictness]}；提示节奏${PACING_LABELS[p.hintPacing]}${extra}。`;
}

export function parseCompanionPersona(input: unknown): CompanionPersona {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('同伴人格格式无效。');
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) if (!ALLOWED_KEYS.has(key)) throw new Error('同伴人格包含不支持的字段。');
  const addressAs = (rec.addressAs == null ? '' : cleanText(rec.addressAs, '称呼')) || DEFAULT_COMPANION_PERSONA.addressAs;
  if ([...addressAs].length > MAX_ADDRESS_CHARS) throw new Error(`称呼不能超过 ${MAX_ADDRESS_CHARS} 字。`);
  const note = rec.note == null ? '' : cleanText(rec.note, '补充说明');
  const persona: CompanionPersona = Object.freeze({
    addressAs, tone: pickEnum(rec.tone, PERSONA_TONES, DEFAULT_COMPANION_PERSONA.tone, '同伴语气'),
    strictness: pickEnum(rec.strictness, PERSONA_STRICTNESS, DEFAULT_COMPANION_PERSONA.strictness, '同伴严格度'),
    hintPacing: pickEnum(rec.hintPacing, PERSONA_HINT_PACINGS, DEFAULT_COMPANION_PERSONA.hintPacing, '提示节奏'),
    ...(note ? { note } : {}),
  });
  if ([...renderPersona(persona)].length > MAX_PERSONA_CHARS) throw new Error(`同伴人格总长度不能超过 ${MAX_PERSONA_CHARS} 字。`);
  return persona;
}

export const normalizeCompanionPersona = (input?: unknown): CompanionPersona => input == null ? DEFAULT_COMPANION_PERSONA : parseCompanionPersona(input);
export const companionPersonaSchema = Object.freeze({ parse: parseCompanionPersona });
export const formatPersonaPrompt = (input?: unknown): string => renderPersona(normalizeCompanionPersona(input));
