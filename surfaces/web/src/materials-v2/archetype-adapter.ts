import type { ArchetypeClusterProjectionWire } from '@mangekyo/kernel';
import { paperPracticePath } from '../builtin-packs';
import { formatIsoDate } from '../shared/format-time';
import { isQuestionStructure } from '../iqdb.tsx';
import { isRecord, isUlid, readArray, readSafeInt, readTrimmed } from '../shared/safe-values';
import type { ChipTone } from '../ui';
import type {
  BankQuestionStatus, NormalizedArchetypeCluster, NormalizedBankQuestion,
  NormalizedMasteryState, NormalizedMistakeItem, QuestionVersionRef, RawBankQuestion, RawMistakeEntry,
} from './types';

export const MASTERY_META: Readonly<
  Record<NormalizedMasteryState, { readonly label: string; readonly tone: NormalizedMasteryState; readonly chipTone: ChipTone }>
> = {
  steady: { label: '已稳', tone: 'steady', chipTone: 'sage' },
  due: { label: '待固', tone: 'due', chipTone: 'amber' },
  weak: { label: '未稳', tone: 'weak', chipTone: 'danger' },
  unknown: { label: '还没测过', tone: 'unknown', chipTone: 'neutral' },
};

export const BANK_STATUS_LABELS: Readonly<Record<BankQuestionStatus, string>> = {
  draft: '草稿',
  needs_verification: '待核验',
  waiting: '等待核验',
  answer_conflict: '答案冲突待处理',
  restricted: '已限制发放',
  stopped: '已暂停使用',
  withdrawn: '已撤回',
  release_ready: '可开练',
};

const humanText = (value: unknown): string | null => {
  const trimmed = readTrimmed(value);
  return trimmed && !isUlid(trimmed) ? trimmed : null;
};

const isRevoked = (r: { readonly revoked?: unknown; readonly authorized?: unknown; readonly withdrawn?: unknown }) =>
  r.revoked === true || r.authorized === false || r.withdrawn === true;

const toMastery = (value: unknown): NormalizedMasteryState =>
  value === 'steady' || value === 'due' || value === 'weak' ? value : 'unknown';

export function normalizeBankQuestions(rawQuestions: readonly RawBankQuestion[] | undefined): NormalizedBankQuestion[] {
  return readArray(rawQuestions, item => {
    if (!isRecord(item) || isRevoked(item)) return null;
    const q = item as unknown as RawBankQuestion;
    const id = readTrimmed(q.id);
    const rev = readSafeInt(q.rev, 1);
    if (!id || rev === undefined) return null;
    const status: BankQuestionStatus = q.status in BANK_STATUS_LABELS ? (q.status as BankQuestionStatus) : 'needs_verification';
    const dateLabel = formatIsoDate(q.date);
    const verificationSummary = humanText(q.verificationSummary);
    const exposureCount = q.teachingAuthorized ? readSafeInt(q.exposureCount, 1) : undefined;
    const sourceLabel = humanText(q.sourceLabel);
    const refs = readArray(q.compound?.practiceRefs, ref =>
      isRecord(ref) && typeof ref.id === 'string' && readSafeInt(ref.rev, 1) !== undefined
        ? (ref as unknown as QuestionVersionRef)
        : null,
    );
    return {
      key: `${id}:${rev}`,
      sourceRef: { id, rev },
      title: humanText(q.title) ?? '未命名题目',
      prompt: typeof q.prompt === 'string' ? q.prompt.trim() : '',
      status,
      statusLabel: BANK_STATUS_LABELS[status],
      ...(verificationSummary ? { verificationSummary } : {}),
      canPractice: q.teachingAuthorized === true && !q.sourceTeachingRequired && (status === 'release_ready' ||
        (q.practiceReady === true && q.verificationStatus === 'unverified_ai' &&
          (status === 'draft' || status === 'needs_verification'))),
      ...(q.verificationStatus === 'rejected' && { rejected: true }),
      ...(q.sourceTeachingRequired === true && { sourceTeachingRequired: true }),
      ...(typeof q.sourceMaterialId === 'string' && q.sourceMaterialId && { sourceMaterialId: q.sourceMaterialId }),
      teachingAuthorized: q.teachingAuthorized === true,
      ...(exposureCount && { exposureCount }),
      ...(typeof q.mastery === 'string' ? { mastery: toMastery(q.mastery) } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(dateLabel ? { dateLabel } : {}),
      ...(q.compound && q.compound.partCount > 0 ? {
        compound: {
          key: q.compound.key,
          partCount: q.compound.partCount,
          practiceRefs: refs,
          readyCount: typeof q.compound.readyCount === 'number' ? q.compound.readyCount : 0,
        },
      } : {}),
      ...(isQuestionStructure(q.structure) ? { structure: q.structure, summary: q.structure.summary } : {}),
    };
  });
}

export function normalizeMistakeItems(rawMistakes: readonly RawMistakeEntry[] | undefined): NormalizedMistakeItem[] {
  return readArray(rawMistakes, raw => {
    if (!isRecord(raw)) return null;
    const entry = raw as unknown as RawMistakeEntry;
    const paperId = readTrimmed(entry.paperId);
    const questionId = readTrimmed(entry.questionId);
    if (!paperId || !questionId) return null;
    const cluster = entry.recurringErrorCluster;
    const attemptId = readTrimmed(entry.attemptId);
    const conceptId = Array.isArray(entry.conceptIds) && readTrimmed(entry.conceptIds[0]);
    return {
      key: `${paperId}:${questionId}`,
      paperId,
      questionId,
      ...(attemptId ? { attemptId } : {}),
      ...(conceptId ? { conceptId } : {}),
      title: humanText(entry.title) ?? '原卷错题',
      prompt: readTrimmed(entry.prompt) ?? '',
      answer: readTrimmed(entry.answer) ?? '',
      expected: readTrimmed(entry.expected) ?? '',
      explanation: readTrimmed(entry.explanation) ?? null,
      occurredAt: formatIsoDate(entry.occurredAt),
      recurringCount: readSafeInt(cluster?.count, 2) ?? null,
      ...(cluster ? { recurringErrorCluster: cluster } : {}),
      ...(entry.sourceRef ? { sourceRef: entry.sourceRef } : {}),
      retryHref: paperPracticePath(paperId),
    };
  });
}

export function normalizeArchetypeFolding(payload: ArchetypeClusterProjectionWire | undefined) {
  const clusters = readArray(payload?.cards, card => {
    if (!isRecord(card) || typeof card.archetypeId !== 'string' || !Array.isArray(card.coveredQuestions)) return null;
    const counts = { steady: 0, due: 0, weak: 0, unknown: 0, unsteady: 0 };
    let originalCount = 0;
    const members = readArray(card.coveredQuestions, m => {
      if (!isRecord(m) || typeof m.id !== 'string' || isRevoked(m)) return null;
      const mastery = toMastery(m.mastery);
      const original = typeof m.sourcePaperId === 'string';
      if (original) originalCount += 1;
      counts[mastery] += 1;
      return {
        id: m.id,
        mastery,
        title: humanText(m.title) ?? '未命名题目',
        sourceLabel: humanText(m.sourcePaperTitle) ?? (original ? '原卷题目' : '题库单题'),
      };
    });
    if (!members.length) return null;
    counts.unsteady = counts.due + counts.weak;
    return {
      key: card.archetypeId,
      title: humanText(card.title) ?? '未命名母题',
      originalCount,
      counts,
      members,
      variationDimensions: readArray(card.variationDimensions, d => humanText(d)),
    } satisfies NormalizedArchetypeCluster;
  });
  return {
    clusters,
    standaloneQuestionIds: new Set(Array.isArray(payload?.standaloneQuestionIds) ? payload.standaloneQuestionIds : []),
  };
}

export const formatMasterySummary = (cluster: NormalizedArchetypeCluster): string =>
  `涵盖 ${cluster.members.length} 题 · 已稳 ${cluster.counts.steady} / 待固 ${cluster.counts.unsteady}`;
