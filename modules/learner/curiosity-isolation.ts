import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { evidenceTime, instant, integer, record, text } from './memory-evidence.ts';

export const CURIOSITY_PURPOSE = 'curiosity' as const;
export const openQuestionType = 'learner.openQuestion' as const;
export const manageOpenQuestionCommand = 'learner.manageOpenQuestion' as const;

export const OPEN_QUESTIONS_MIN_RECOMMENDED = 3;
export const OPEN_QUESTIONS_MAX = 7;
export const ECHO_MIN_AGE_DAYS = 7;
export const ECHO_COOLDOWN_DAYS = 14;
export const ECHO_EXAM_SILENCE_HOURS = 48;
export const REALITY_LENS_MAX_CHARS = 40;

const MS_PER_DAY = 86_400_000;

const FORBIDDEN_UTILITARIAN_FIELDS = [
  'score',
  'grade',
  'mastery',
  'dueAt',
  'overdue',
  'drill',
  'quiz',
  'retentionScore',
] as const;

const REALITY_LENS_FORBIDDEN_WORDS = ['打卡', '截止', 'DDL', 'ddl', '限时', '必做', '提交作业'] as const;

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

export type OpenQuestionStatus = 'active' | 'archived';

export type OpenQuestion = {
  readonly question: string;
  readonly domain?: string;
  readonly notes?: string;
  readonly status: OpenQuestionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ManageOpenQuestionInput =
  | {
      readonly action: 'add';
      readonly id: FactId;
      readonly question: string;
      readonly domain?: string;
      readonly notes?: string;
      readonly now: string;
    }
  | {
      readonly action: 'update';
      readonly id: FactId;
      readonly expectedRev: Revision;
      readonly question?: string;
      readonly domain?: string;
      readonly notes?: string;
      readonly now: string;
    }
  | {
      readonly action: 'archive';
      readonly id: FactId;
      readonly expectedRev: Revision;
      readonly now: string;
    };

/**
 * Kernel-boundary defense-in-depth predicate: returns true for any fact belonging
 * to the non-utilitarian curiosity wilderness so cognition@6.1, model-competition@1,
 * plan, and Today overdue queues maintain a strict 0.0% hit rate.
 */
export function isCuriosityIsolated(fact: {
  readonly type?: string;
  readonly purpose?: readonly string[];
  readonly value?: unknown;
}): boolean {
  if (fact.type === openQuestionType) return true;
  if (Array.isArray(fact.purpose) && fact.purpose.includes(CURIOSITY_PURPOSE)) {
    return true;
  }
  if (fact.value && typeof fact.value === 'object' && !Array.isArray(fact.value)) {
    const val = fact.value as Record<string, unknown>;
    if (val.curiosityWilderness === true || val.purpose === CURIOSITY_PURPOSE) return true;
    if (Array.isArray(val.purpose) && val.purpose.includes(CURIOSITY_PURPOSE)) return true;
  }
  return false;
}

export function filterOutCuriosityFacts<
  T extends { readonly type?: string; readonly purpose?: readonly string[]; readonly value?: unknown },
>(facts: readonly T[]): readonly T[] {
  return facts.filter(fact => !isCuriosityIsolated(fact));
}

export function assertCuriosityWildernessPure(entry: unknown): CuriosityNote {
  const raw = record(entry);
  for (const field of FORBIDDEN_UTILITARIAN_FIELDS) {
    if (raw[field] !== undefined) {
      throw new Error(`无功利好奇心旷野禁止携带评估或复习债字段：${field}。`);
    }
  }
  const id = text(raw.id, 64).trim();
  const topic = text(raw.topic, 120).trim();
  const excerpt = text(raw.excerpt, 1200).trim();
  const createdAt = instant(raw.createdAt);
  const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
  const tags = rawTags.map(tag => text(tag, 48).trim());
  return {
    id,
    topic,
    excerpt,
    tags,
    purpose: [CURIOSITY_PURPOSE],
    curiosityWilderness: true,
    createdAt,
  };
}

function tokenizeTerms(input: string): Set<string> {
  const tokens = input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(token => token.length >= 2);
  return new Set(tokens);
}

/**
 * Selects at most one calm "Echo of the Past" when a >=7-day-old curiosity note
 * strongly resonates with the current formal lesson.
 * Hard guardrails:
 *  - Silenced within 48h before any exam.
 *  - Rate-limited to <= 1 echo per 14 days.
 *  - Only fires on notes >= 7 days old with high resonance.
 */
export function selectCuriosityEcho(
  notes: readonly CuriosityNote[],
  context: {
    readonly keywords: readonly string[];
    readonly nowIso: string;
    readonly lastEchoAtIso?: string | null;
    readonly hoursToNearestExam?: number | null;
  },
): CuriosityEchoCandidate | null {
  if (context.hoursToNearestExam !== undefined && context.hoursToNearestExam !== null) {
    if (context.hoursToNearestExam <= ECHO_EXAM_SILENCE_HOURS) {
      return null;
    }
  }
  const nowMs = evidenceTime(context.nowIso);
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  if (context.lastEchoAtIso) {
    const lastMs = evidenceTime(context.lastEchoAtIso);
    if (Number.isFinite(lastMs) && nowMs - lastMs < ECHO_COOLDOWN_DAYS * MS_PER_DAY) {
      return null;
    }
  }
  const queryTerms = new Set(
    context.keywords
      .flatMap(keyword => [...tokenizeTerms(keyword), keyword.trim().toLowerCase()])
      .filter(term => term.length >= 2),
  );
  if (queryTerms.size === 0) {
    return null;
  }

  let best: CuriosityEchoCandidate | null = null;
  for (const note of notes) {
    const createdMs = evidenceTime(note.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const ageDays = (nowMs - createdMs) / MS_PER_DAY;
    if (ageDays < ECHO_MIN_AGE_DAYS) continue;

    const noteCorpus = `${note.topic} ${note.tags.join(' ')} ${note.excerpt}`.toLowerCase();
    let matched = 0;
    for (const term of queryTerms) {
      if (noteCorpus.includes(term)) matched += 1;
    }
    const resonanceScore = matched / queryTerms.size;
    const qualifies = matched >= 2 || (queryTerms.size <= 2 && resonanceScore >= 0.5);
    if (!qualifies) continue;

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

/**
 * Formats an optional <=40-char Reality Observation Lens only when genuine
 * low-friction everyday sensory contact exists (zero deadline, zero check-in).
 */
export function formatRealityLens(input: {
  readonly concept: string;
  readonly everydayContact?: string | null;
  readonly prompt?: string | null;
}): RealityObservationLens | null {
  const contact = input.everydayContact?.trim();
  if (!contact) return null;
  const candidate = (input.prompt?.trim() || `留意身边的${contact}，顺眼看看${input.concept.trim()}。`).trim();
  if (REALITY_LENS_FORBIDDEN_WORDS.some(word => candidate.includes(word))) {
    return null;
  }
  const chars = Array.from(candidate);
  const clipped = chars.length <= REALITY_LENS_MAX_CHARS
    ? candidate
    : `${chars.slice(0, REALITY_LENS_MAX_CHARS - 1).join('')}…`;
  return {
    text: clipped,
    optional: true,
    hasDeadline: false,
    hasCheckIn: false,
  };
}

export function parseOpenQuestion(value: unknown): OpenQuestion {
  const raw = record(value);
  const question = text(raw.question, 240).trim();
  const domain = raw.domain === undefined ? undefined : text(raw.domain, 80).trim();
  const notes = raw.notes === undefined ? undefined : text(raw.notes, 600).trim();
  const status = raw.status === 'active' || raw.status === 'archived' ? raw.status : undefined;
  if (!status) {
    throw new Error('常伴问题状态必须是 active 或 archived。');
  }
  const createdAt = instant(raw.createdAt);
  const updatedAt = instant(raw.updatedAt);
  return {
    question,
    ...(domain ? { domain } : {}),
    ...(notes ? { notes } : {}),
    status,
    createdAt,
    updatedAt,
  };
}

export function parseManageOpenQuestionInput(value: unknown): ManageOpenQuestionInput {
  const raw = record(value);
  const action = raw.action;
  const id = factId(text(raw.id, 26));
  const now = instant(raw.now);
  if (action === 'add') {
    const question = text(raw.question, 240).trim();
    const domain = raw.domain === undefined ? undefined : text(raw.domain, 80).trim();
    const notes = raw.notes === undefined ? undefined : text(raw.notes, 600).trim();
    return {
      action: 'add',
      id,
      question,
      ...(domain ? { domain } : {}),
      ...(notes ? { notes } : {}),
      now,
    };
  }
  const expectedRev = integer(raw.expectedRev, 1) as Revision;
  if (action === 'archive') {
    return { action: 'archive', id, expectedRev, now };
  }
  if (action === 'update') {
    const question = raw.question === undefined ? undefined : text(raw.question, 240).trim();
    const domain = raw.domain === undefined ? undefined : text(raw.domain, 80).trim();
    const notes = raw.notes === undefined ? undefined : text(raw.notes, 600).trim();
    if (!question && !domain && !notes) {
      throw new Error('更新常伴问题至少需要一个变更字段。');
    }
    return {
      action: 'update',
      id,
      expectedRev,
      ...(question ? { question } : {}),
      ...(domain ? { domain } : {}),
      ...(notes ? { notes } : {}),
      now,
    };
  }
  throw new Error('常伴问题操作必须是 add、update 或 archive。');
}
