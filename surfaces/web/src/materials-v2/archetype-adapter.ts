import type { ArchetypeClusterProjectionWire } from '@mangekyo/kernel';
import { paperPracticePath } from '../builtin-packs';
import { formatIsoDate } from '../shared/format-time';
import { isQuestionStructure } from '../iqdb.tsx';
import { isRecord, isUlid, readSafeInt, readTrimmed } from '../shared/safe-values';
import type {
  BankQuestionStatus,
  NormalizedArchetypeCluster,
  NormalizedBankQuestion,
  NormalizedMasteryState,
  NormalizedMistakeItem,
  RawBankQuestion,
  RawMistakeEntry,
} from './types';

export const MASTERY_META: Readonly<
  Record<NormalizedMasteryState, { readonly label: string; readonly tone: NormalizedMasteryState }>
> = {
  steady: { label: '已稳', tone: 'steady' },
  due: { label: '待固', tone: 'due' },
  weak: { label: '未稳', tone: 'weak' },
  unknown: { label: '尚待核对', tone: 'unknown' },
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

function cleanHumanText(value: unknown): string | null {
  const trimmed = readTrimmed(value);
  return trimmed && !isUlid(trimmed) ? trimmed : null;
}

function isRevokedRecord(record: {
  readonly revoked?: boolean;
  readonly authorized?: boolean;
  readonly withdrawn?: boolean;
}): boolean {
  return record.revoked === true || record.authorized === false || record.withdrawn === true;
}

const VALID_BANK_STATUSES = new Set<BankQuestionStatus>([
  'draft',
  'needs_verification',
  'waiting',
  'answer_conflict',
  'restricted',
  'stopped',
  'withdrawn',
  'release_ready',
]);

function normalizeStatus(rawStatus: string): BankQuestionStatus {
  return VALID_BANK_STATUSES.has(rawStatus as BankQuestionStatus)
    ? (rawStatus as BankQuestionStatus)
    : 'needs_verification';
}

function practiceRefsOf(refs: readonly { readonly id: string; readonly rev: number }[] | undefined): readonly { readonly id: string; readonly rev: number }[] {
  return (refs ?? []).filter((ref): ref is { readonly id: string; readonly rev: number } => typeof ref?.id === 'string' && readSafeInt(ref.rev, 1) !== undefined);
}

export function normalizeBankQuestions(
  rawQuestions: readonly RawBankQuestion[] | undefined,
): NormalizedBankQuestion[] {
  if (!Array.isArray(rawQuestions)) return [];
  const results: NormalizedBankQuestion[] = [];
  for (const item of rawQuestions) {
    const id = readTrimmed(item?.id);
    if (!id || isRevokedRecord(item)) continue;
    const status = normalizeStatus(item.status);
    const rev = readSafeInt(item.rev, 1);
    if (rev === undefined) continue;
    const dateLabel = formatIsoDate(item.date);
    const sourceLabel = cleanHumanText(item.sourceLabel);
    const hasExplicitMastery = typeof item.mastery === 'string';
    results.push({
      key: `${item.id}:${rev}`,
      sourceRef: { id, rev },
      title: cleanHumanText(item.title) ?? '未命名题目',
      prompt: typeof item.prompt === 'string' ? item.prompt.trim() : '',
      status,
      statusLabel: BANK_STATUS_LABELS[status],
      canPractice: status === 'release_ready',
      teachingAuthorized: item.teachingAuthorized !== false,
      ...(hasExplicitMastery ? { mastery: normalizeMastery(item.mastery) } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(dateLabel ? { dateLabel } : {}),
      ...(item.compound && item.compound.partCount > 0 ? { compound: {
        key: item.compound.key, partCount: item.compound.partCount,
        practiceRefs: practiceRefsOf(item.compound.practiceRefs),
        readyCount: typeof item.compound.readyCount === 'number' ? item.compound.readyCount : 0,
      } } : {}),
      ...(isQuestionStructure(item.structure) ? { structure: item.structure, summary: item.structure.summary } : {}),
    });
  }
  return results;
}

export function normalizeMistakeItems(
  rawMistakes: readonly RawMistakeEntry[] | undefined,
): NormalizedMistakeItem[] {
  if (!Array.isArray(rawMistakes)) return [];
  const results: NormalizedMistakeItem[] = [];
  for (const entry of rawMistakes) {
    const paperId = readTrimmed(entry?.paperId);
    const questionId = readTrimmed(entry?.questionId);
    if (!paperId || !questionId) continue;
    const cluster = entry.recurringErrorCluster;
    const recurringCount = readSafeInt(cluster?.count, 2) ?? null;
    results.push({
      key: `${paperId}:${questionId}`,
      paperId,
      questionId,
      title: cleanHumanText(entry.title) ?? '原卷错题',
      prompt: readTrimmed(entry.prompt) ?? '',
      answer: readTrimmed(entry.answer) ?? '',
      expected: readTrimmed(entry.expected) ?? '',
      explanation: readTrimmed(entry.explanation) ?? null,
      occurredAt: formatIsoDate(entry.occurredAt),
      recurringCount,
      ...(cluster ? { recurringErrorCluster: cluster } : {}),
      ...(entry.sourceRef ? { sourceRef: entry.sourceRef } : {}),
      retryHref: paperPracticePath(paperId),
    });
  }
  return results;
}

function normalizeMastery(value: unknown): NormalizedMasteryState {
  return value === 'steady' || value === 'due' || value === 'weak' ? value : 'unknown';
}

export function normalizeArchetypeFolding(payload: ArchetypeClusterProjectionWire | undefined) {
  const clusters: NormalizedArchetypeCluster[] = [];
  for (const card of Array.isArray(payload?.cards) ? payload.cards : []) {
    if (!card?.archetypeId || !Array.isArray(card.coveredQuestions)) continue;
    const counts = { steady: 0, due: 0, weak: 0, unknown: 0, unsteady: 0 };
    let originalCount = 0;
    const members: NormalizedArchetypeCluster['members'][number][] = [];
    for (const member of card.coveredQuestions) {
      if (!isRecord(member) || typeof member.id !== 'string' || member.revoked === true || member.authorized === false || member.withdrawn === true) continue;
      const mastery = normalizeMastery(member.mastery);
      const original = typeof member.sourcePaperId === 'string';
      if (original) originalCount++;
      counts[mastery]++;
      members.push({
        id: member.id, mastery,
        title: cleanHumanText(member.title) ?? '未命名题目',
        sourceLabel: cleanHumanText(member.sourcePaperTitle) ?? (original ? '原卷题目' : '题库单题'),
      });
    }
    if (!members.length) continue;
    counts.unsteady = counts.due + counts.weak;
    clusters.push({
      key: card.archetypeId, title: cleanHumanText(card.title) ?? '未命名母题',
      originalCount, counts, members,
      variationDimensions: Array.isArray(card.variationDimensions)
        ? card.variationDimensions.filter((dimension: unknown): dimension is string => cleanHumanText(dimension) !== null) : [],
    });
  }
  return { clusters, standaloneQuestionIds: new Set(Array.isArray(payload?.standaloneQuestionIds) ? payload.standaloneQuestionIds : []) };
}

export function formatMasterySummary(cluster: NormalizedArchetypeCluster) {
  return `涵盖 ${cluster.members.length} 题 · 已稳 ${cluster.counts.steady} / 待固 ${cluster.counts.unsteady}`;
}
