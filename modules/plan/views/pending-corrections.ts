import type { PlanCandidate } from './today.ts';
import { instant, object, oneOf, text } from '../facts/common/fields.ts';
import { integer } from './validation.ts';

export type PendingCorrectionItem = {
  unavailable?: true;
  itemId: string; outcome: 'correct' | 'incorrect' | 'partial'; source: 'attempt' | 'rubric' | 'formal'; corrected: boolean; evidenceRef: string;
};
export type PendingCorrectionSource = {
  paperId: string; paperRev: number; attemptId: string; attemptRev: number;
  title: string; topic?: string; submittedAt: string; goalId?: string; items: readonly PendingCorrectionItem[];
};
export type PendingCorrectionItemAttempt = {
  itemId: string; attemptId: string; attemptRev: number;
};
export type PendingCorrectionSummary = {
  incorrectCount: number; partialCount: number; itemIds: readonly string[]; attemptId: string; attemptRev: number;
  itemAttempts?: readonly PendingCorrectionItemAttempt[];
};

function parseItem(input: unknown): PendingCorrectionItem {
  const row = object(input);
  if (typeof row.corrected !== 'boolean') throw new Error('订正闭环标记无效。');
  return {
    itemId: text(row.itemId),
    outcome: oneOf(row.outcome, ['correct', 'incorrect', 'partial'] as const),
    source: oneOf(row.source, ['attempt', 'rubric', 'formal'] as const),
    corrected: row.corrected,
    ...(row.unavailable === true && { unavailable: true }),
    evidenceRef: text(row.evidenceRef),
  };
}

function parseSource(input: unknown): PendingCorrectionSource {
  const row = object(input);
  if (!Array.isArray(row.items)) throw new Error('订正题项需要列表。');
  return {
    paperId: text(row.paperId),
    paperRev: integer(row.paperRev, 1, Number.MAX_SAFE_INTEGER),
    attemptId: text(row.attemptId),
    attemptRev: integer(row.attemptRev, 1, Number.MAX_SAFE_INTEGER),
    title: text(row.title),
    ...(row.topic === undefined ? {} : { topic: text(row.topic) }),
    submittedAt: instant(row.submittedAt),
    ...(row.goalId === undefined ? {} : { goalId: text(row.goalId) }),
    items: row.items.map(parseItem),
  };
}

export function pendingCorrectionSummary(input: unknown): PendingCorrectionSummary {
  const row = object(input);
  const incorrectCount = integer(row.incorrectCount, 0, Number.MAX_SAFE_INTEGER);
  const partialCount = integer(row.partialCount, 0, Number.MAX_SAFE_INTEGER);
  if (incorrectCount + partialCount < 1) throw new Error('订正汇总为空。');
  if (!Array.isArray(row.itemIds) || !row.itemIds.length) throw new Error('订正题项需要列表。');
  const itemIds = row.itemIds.map(text);
  if (new Set(itemIds).size !== itemIds.length || incorrectCount + partialCount !== itemIds.length) {
    throw new Error('订正题项数量与汇总不一致。');
  }
  let itemAttempts: PendingCorrectionItemAttempt[] | undefined;
  if (row.itemAttempts !== undefined) {
    if (!Array.isArray(row.itemAttempts) || row.itemAttempts.length !== itemIds.length) {
      throw new Error('订正题项作答映射与题项不一致。');
    }
    itemAttempts = row.itemAttempts.map(entry => {
      const item = object(entry);
      return {
        itemId: text(item.itemId),
        attemptId: text(item.attemptId),
        attemptRev: integer(item.attemptRev, 1, Number.MAX_SAFE_INTEGER),
      };
    });
    const mappedIds = itemAttempts.map(item => item.itemId);
    if (new Set(mappedIds).size !== itemIds.length || mappedIds.some(id => !itemIds.includes(id))) {
      throw new Error('订正题项作答映射与题项不一致。');
    }
  }
  return {
    incorrectCount, partialCount, itemIds,
    attemptId: text(row.attemptId),
    attemptRev: integer(row.attemptRev, 1, Number.MAX_SAFE_INTEGER),
    ...(itemAttempts === undefined ? {} : { itemAttempts }),
  };
}

function compareAttempts(a: PendingCorrectionSource, b: PendingCorrectionSource) {
  const at = Date.parse(a.submittedAt) - Date.parse(b.submittedAt);
  if (at !== 0) return at;
  if (a.attemptRev !== b.attemptRev) return a.attemptRev - b.attemptRev;
  return a.attemptId.localeCompare(b.attemptId);
}

export function projectPendingCorrectionCandidates(
  sources: readonly PendingCorrectionSource[], refusedItems?: ReadonlySet<string>,
): PlanCandidate[] {
  const byPaper = new Map<string, PendingCorrectionSource[]>();
  for (const source of sources.map(parseSource)) byPaper.set(source.paperId, [...byPaper.get(source.paperId) ?? [], source]);
  const candidates: PlanCandidate[] = [];
  for (const attempts of byPaper.values()) {
    attempts.sort(compareAttempts);
    const source = attempts[attempts.length - 1]!;
    const latestByItem = new Map<string, { item: PendingCorrectionItem; attempt: PendingCorrectionSource }>();
    for (const attempt of attempts) for (const item of attempt.items) latestByItem.set(item.itemId, { item, attempt });
    // 先确定每题的最新作答，再排除拒绝项，避免回退到更早的错答。
    const items = [...latestByItem.values()]
      .filter(({ item, attempt }) => !item.unavailable && !refusedItems?.has(`${attempt.attemptId}:${item.itemId}`))
      .flatMap(({ item, attempt }) => item.outcome === 'correct' || item.corrected ? [] : [{ item, attempt }])
      .sort((a, b) => a.item.itemId.localeCompare(b.item.itemId));
    if (!items.length) continue;
    const itemIds = items.map(({ item }) => item.itemId);
    const incorrectCount = items.filter(({ item }) => item.outcome === 'incorrect').length;
    const partialCount = itemIds.length - incorrectCount;
    const reason = incorrectCount > 0 && partialCount > 0
      ? `上次作答有 ${incorrectCount} 道错题与 ${partialCount} 道部分正确待订正。`
      : incorrectCount > 0 ? `上次作答有 ${incorrectCount} 道错题待订正。` : `上次作答有 ${partialCount} 道部分正确待订正。`;
    const attemptRefs = [...new Set(items.map(({ attempt }) => `${attempt.attemptId}@${attempt.attemptRev}`))].sort();
    const oldestPending = items.reduce((held, row) => compareAttempts(row.attempt, held.attempt) < 0 ? row : held, items[0]!).attempt;
    candidates.push({
      id: `correction:${source.paperId}@${source.paperRev}`,
      title: source.title.includes('订正') ? source.title : `${source.title} · 错题订正`,
      topic: source.topic?.trim() || source.title.trim(),
      kind: 'review',
      minutes: Math.min(15, Math.max(3, itemIds.length * 3)),
      durationBasis: itemIds.length > 5
        ? `共 ${itemIds.length} 题待订正，本轮先安排 15 分钟优先订正。`
        : `按待订正 ${itemIds.length} 题、每题约 3 分钟估算。`,
      input: 'write',
      open: { kind: 'activity', id: source.paperId, rev: source.paperRev },
      reason,
      evidence: [...new Set([...attemptRefs, ...items.map(({ item }) => item.evidenceRef)])],
      delayImpact: '推迟后，已暴露的错题与部分正确失分点会继续悬空，容易在下次同类题重犯。',
      ...(source.goalId === undefined ? {} : { goalId: source.goalId }),
      pendingCorrection: {
        incorrectCount, partialCount, itemIds, attemptId: oldestPending.attemptId, attemptRev: oldestPending.attemptRev,
        itemAttempts: items.map(({ item, attempt }) => ({
          itemId: item.itemId, attemptId: attempt.attemptId, attemptRev: attempt.attemptRev,
        })),
      },
    });
  }
  return candidates.sort((a, b) => a.id.localeCompare(b.id));
}
