import { evidenceTime, instant, record, text } from './memory-evidence.ts';
import { DAY_MS } from './mastery.ts';

export const CURIOSITY_PURPOSE = 'curiosity' as const;
export const openQuestionType = 'learner.openQuestion' as const;
export const manageOpenQuestionCommand = 'learner.manageOpenQuestion' as const;

const FORBIDDEN_UTILITARIAN_FIELDS = ['score', 'grade', 'mastery', 'dueAt', 'overdue', 'drill', 'quiz', 'retentionScore'] as const;
const REALITY_LENS_FORBIDDEN_WORDS = ['打卡', '截止', 'DDL', 'ddl', '限时', '必做', '提交作业'] as const;
const HYPOTHESIS_PATTERNS: readonly RegExp[] = [
  /如果.{0,24}(?:会怎样|会怎么样|会成立|还会|还成立|怎么办|会发生)/,
  /(?:要是|假如|假设|设想|假设说).{0,24}(?:呢|会|那)/,
  /(?:边界|极限|极端|临界|特例|反例).{0,24}(?:吗|呢|怎样|如何|会不会|[?？])/,
  /(?:会不会|是不是|能不能|可不可能|有没有可能|还(?:会|能)).{0,16}(?:推翻|矛盾|不成立|失败|反例|平衡|成立|守恒|为零|相等)/,
  /为什么.{0,16}(?:不能|不行|必须是|非.{0,4}不可)/,
];

export type CuriosityNote = {
  readonly id: string;
  readonly topic: string;
  readonly excerpt: string;
  readonly tags: readonly string[];
  readonly purpose: readonly ['curiosity'];
  readonly curiosityWilderness: true;
  readonly createdAt: string;
};
export type CuriosityEchoCandidate = {
  readonly noteId: string;
  readonly topic: string;
  readonly prompt: string;
  readonly resonanceScore: number;
  readonly ageDays: number;
};
export type RealityObservationLens = {
  readonly text: string;
  readonly optional: true;
  readonly hasDeadline: false;
  readonly hasCheckIn: false;
};

/** Detects a hypothetical or edge-case question at the curiosity boundary. */
export const isHypothesisBoundaryQuestion = (question: string): boolean =>
  HYPOTHESIS_PATTERNS.some(pattern => pattern.test(question));
/** Kernel-boundary defense-in-depth predicate isolating curiosity wilderness facts. */
export function isCuriosityIsolated(fact: { readonly type?: string; readonly purpose?: readonly string[]; readonly value?: unknown }): boolean {
  if (fact.type === openQuestionType) return true;
  if (Array.isArray(fact.purpose) && fact.purpose.includes(CURIOSITY_PURPOSE)) return true;
  if (fact.value && typeof fact.value === 'object' && !Array.isArray(fact.value)) {
    const val = fact.value as Record<string, unknown>;
    if (val.curiosityWilderness === true || val.purpose === CURIOSITY_PURPOSE) return true;
    if (Array.isArray(val.purpose) && val.purpose.includes(CURIOSITY_PURPOSE)) return true;
  }
  return false;
}

export function filterOutCuriosityFacts<T extends { readonly type?: string; readonly purpose?: readonly string[]; readonly value?: unknown }>(facts: readonly T[]): readonly T[] {
  return facts.filter(fact => !isCuriosityIsolated(fact));
}

export function assertCuriosityWildernessPure(entry: unknown): CuriosityNote {
  const raw = record(entry);
  for (const field of FORBIDDEN_UTILITARIAN_FIELDS) {
    if (raw[field] !== undefined) throw new Error(`无功利好奇心旷野禁止携带评估或复习债字段：${field}。`);
  }
  return {
    id: text(raw.id, 64).trim(),
    topic: text(raw.topic, 120).trim(),
    excerpt: text(raw.excerpt, 1200).trim(),
    tags: (Array.isArray(raw.tags) ? raw.tags : []).map(tag => text(tag, 48).trim()),
    purpose: [CURIOSITY_PURPOSE],
    curiosityWilderness: true,
    createdAt: instant(raw.createdAt),
  };
}

function tokenizeTerms(input: string): string[] {
  return input.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(token => token.length >= 2);
}

/** Selects at most one calm Echo of the Past when a >=7d curiosity note resonates with current lesson. */
export function selectCuriosityEcho(
  notes: readonly CuriosityNote[],
  context: { readonly keywords: readonly string[]; readonly nowIso: string; readonly lastEchoAtIso?: string | null; readonly hoursToNearestExam?: number | null },
): CuriosityEchoCandidate | null {
  if (context.hoursToNearestExam != null && context.hoursToNearestExam <= 48) return null;
  const nowMs = evidenceTime(context.nowIso);
  if (!Number.isFinite(nowMs)) return null;
  if (context.lastEchoAtIso) {
    const lastMs = evidenceTime(context.lastEchoAtIso);
    if (Number.isFinite(lastMs) && nowMs - lastMs < 14 * DAY_MS) return null;
  }
  const queryTerms = new Set(context.keywords.flatMap(k => [...tokenizeTerms(k), k.trim().toLowerCase()]).filter(t => t.length >= 2));
  if (!queryTerms.size) return null;

  let best: CuriosityEchoCandidate | null = null;
  for (const note of notes) {
    const createdMs = evidenceTime(note.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const ageDays = (nowMs - createdMs) / DAY_MS;
    if (ageDays < 7) continue;
    const corpus = `${note.topic} ${note.tags.join(' ')} ${note.excerpt}`.toLowerCase();
    let matched = 0;
    for (const term of queryTerms) if (corpus.includes(term)) matched += 1;
    const resonanceScore = matched / queryTerms.size;
    if (!(matched >= 2 || (queryTerms.size <= 2 && resonanceScore >= 0.5))) continue;
    if (!best || resonanceScore > best.resonanceScore) {
      best = {
        noteId: note.id,
        topic: note.topic,
        prompt: `旧日回声：之前你在好奇心旷野里记过「${note.topic}」，和今天这一节的结构有意思地呼应上了。`,
        resonanceScore: Number(resonanceScore.toFixed(3)),
        ageDays: Math.floor(ageDays),
      };
    }
  }
  return best;
}

export function formatRealityLens(input: { readonly concept: string; readonly everydayContact?: string | null; readonly prompt?: string | null }): RealityObservationLens | null {
  const contact = input.everydayContact?.trim();
  if (!contact) return null;
  const candidate = (input.prompt?.trim() || `留意身边的${contact}，顺眼看看${input.concept.trim()}。`).trim();
  if (REALITY_LENS_FORBIDDEN_WORDS.some(word => candidate.includes(word))) return null;
  const chars = Array.from(candidate);
  return {
    text: chars.length <= 40 ? candidate : `${chars.slice(0, 39).join('')}…`,
    optional: true,
    hasDeadline: false,
    hasCheckIn: false,
  };
}
