import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { parseTextbookBlockBody, type ReflectionDecision } from './asset-contract.ts';
import { allowsPersonalSediments, readBlockAnnotations, stickyTextbookBlocks } from './textbook-elastic.ts';
import { compact, dedupeBy, isPlainObject, jsonDeepEqual } from './parse.ts';
import { restoreSelectedBlocks } from '../facts/textbook/revision.ts';
import type { TextbookBlock, TextbookBlockBody, TextbookPage } from './textbook-page.ts';

export const L1_UNDO_WINDOW_MS = 10_000;
export const MAX_L2_PARKED_PER_PAGE = 2;
export const L2_PARKED_TTL_MS = 14 * 86_400_000;

export type ClassroomDistillKind = 'explanation' | 'counterexample' | 'interaction' | 'mkx';
export type ClassroomDistillCandidate = {
  readonly id: string; readonly classroomId: string; readonly turnId?: string; readonly kind: ClassroomDistillKind;
  readonly targetBlockId: string; readonly operation: 'replace' | 'insert_after'; readonly newBlockId?: string;
  readonly body: TextbookBlockBody; readonly summary: string; readonly sourceLabel?: string;
};
export type L1UndoRecord = {
  readonly undoToken: `undo:classroom-patch:${string}`; readonly pageId: string; readonly appliedAt: string;
  readonly expiresAt: string; readonly previousBlocks: readonly TextbookBlock[]; readonly appliedBlockIds: readonly string[];
  readonly appliedBlocks: readonly TextbookBlock[];
};
export type L2ParkedPatch = {
  readonly patchId: string; readonly pageId: string; readonly targetBlockId: string;
  readonly candidate: ClassroomDistillCandidate; readonly parkedAt: string; readonly expiresAt: string;
  readonly status: 'parked' | 'archived' | 'accepted' | 'dismissed';
  readonly reason: 'learner_sticky_block' | 'pre_exam_calm_shield'; readonly badgeCount: 0;
};
export type ClassroomPatchResult = {
  readonly page: TextbookPage; readonly l1Applied: readonly ClassroomDistillCandidate[]; readonly l1Undo?: L1UndoRecord;
  readonly l2Parked: readonly L2ParkedPatch[]; readonly l2Archived: readonly L2ParkedPatch[];
  readonly skippedBlockIds: readonly string[]; readonly suppressedByShield: boolean;
};
export type L1RollbackResult =
  | { readonly ok: true; readonly page: TextbookPage; readonly restoredBlockIds: readonly string[] }
  | { readonly ok: false; readonly reason: 'invalid_token' | 'expired' | 'stale_head' };

const insertBlockId = (targetBlockId: string, id: string, newBlockId?: string) => newBlockId?.trim() || `${targetBlockId}-distill-${id}`;

export function distillClassroomBlocks(input: {
  readonly classroomId: string;
  readonly items: readonly (Omit<ClassroomDistillCandidate, 'classroomId' | 'operation'> & { readonly operation?: 'replace' | 'insert_after' })[];
}): readonly ClassroomDistillCandidate[] {
  const valid = input.items.flatMap(item => {
    const targetBlockId = item.targetBlockId.trim();
    const id = item.id.trim();
    if (!targetBlockId || !id || (item.body.kind === 'interaction' && !isPlainObject(item.body.view))) return [];
    const operation = item.operation ?? 'replace';
    const body = parseTextbookBlockBody(item.body);
    return [compact({
      id, classroomId: input.classroomId, turnId: item.turnId || undefined, kind: item.kind, targetBlockId, operation,
      newBlockId: operation === 'insert_after' ? insertBlockId(targetBlockId, id, item.newBlockId) : undefined,
      body, summary: body.kind === 'mkx' ? body.fallback : stripMkxToFallback(item.summary).trim(),
      sourceLabel: item.sourceLabel ? item.sourceLabel.trim() : undefined,
    })];
  });
  return dedupeBy(valid, item => `${item.targetBlockId}::${item.id}`, true);
}

export function pruneExpiredParkedPatches(patches: readonly L2ParkedPatch[], nowIso: string) {
  const nowMs = Date.parse(nowIso);
  const { archived = [], expired = [], live = [] } = Object.groupBy(patches, patch => patch.status !== 'parked' ? patch.status
    : nowMs >= Date.parse(patch.expiresAt) ? 'expired' : 'live');
  live.sort((a, b) => Date.parse(b.parkedAt) - Date.parse(a.parkedAt));
  return {
    active: live.slice(0, MAX_L2_PARKED_PER_PAGE),
    archived: [...archived, ...[...expired, ...live.slice(MAX_L2_PARKED_PER_PAGE)].map(p => ({ ...p, status: 'archived' as const }))],
  };
}

function applyCandidate(blocks: readonly TextbookBlock[], index: number, id: string, body: TextbookBlockBody): readonly TextbookBlock[] {
  if (index < 0) return blocks;
  if (blocks.some(block => block.id === id)) return blocks.map(block => block.id === id ? { ...block, body } : block);
  return [...blocks.slice(0, index + 1), { id, parentId: blocks[index]!.parentId, body }, ...blocks.slice(index + 1)];
}

const appliedId = (candidate: ClassroomDistillCandidate) => candidate.operation === 'replace' ? candidate.targetBlockId
  : insertBlockId(candidate.targetBlockId, candidate.id, candidate.newBlockId);

export function applyClassroomDistillPatch(input: {
  readonly pageId: string; readonly page: TextbookPage; readonly candidates: readonly ClassroomDistillCandidate[];
  readonly stickyBlockIds: ReadonlySet<string> | readonly string[]; readonly existingParked?: readonly L2ParkedPatch[];
  readonly nowIso: string; readonly preExamCalmShield?: boolean;
}): ClassroomPatchResult {
  const baseMs = Date.parse(input.nowIso) || 0;
  const prunedExisting = pruneExpiredParkedPatches(input.existingParked ?? [], input.nowIso);
  const suppressedByShield = input.preExamCalmShield === true;
  const stickySet = stickyTextbookBlocks(input.page);
  for (const id of input.stickyBlockIds) stickySet.add(id);
  let workingBlocks: readonly TextbookBlock[] = input.page.blocks;
  const l1Applied: ClassroomDistillCandidate[] = [];
  const skippedBlockIds: string[] = [];
  const newlyParked: L2ParkedPatch[] = [];
  for (const candidate of suppressedByShield ? [] : input.candidates) {
    const index = workingBlocks.findIndex(b => b.id === candidate.targetBlockId);
    if (index < 0) {
      skippedBlockIds.push(candidate.targetBlockId);
      continue;
    }
    const id = appliedId(candidate);
    if (stickySet.has(candidate.targetBlockId) || stickySet.has(id)) {
      newlyParked.push({
        patchId: `l2:${input.pageId}:${candidate.targetBlockId}:${candidate.id}`, pageId: input.pageId, targetBlockId: candidate.targetBlockId,
        candidate, parkedAt: input.nowIso, expiresAt: new Date(baseMs + L2_PARKED_TTL_MS).toISOString(),
        status: 'parked', reason: 'learner_sticky_block', badgeCount: 0,
      });
      continue;
    }
    workingBlocks = applyCandidate(workingBlocks, index, id, candidate.body);
    l1Applied.push(candidate);
  }
  const { active, archived } = pruneExpiredParkedPatches([...prunedExisting.active, ...newlyParked], input.nowIso);
  const appliedBlockIds = new Set(l1Applied.map(appliedId));
  const l1Undo: L1UndoRecord | undefined = l1Applied.length > 0 ? {
    undoToken: `undo:classroom-patch:${input.pageId}:${l1Applied.map(c => c.id).join('+')}`, pageId: input.pageId,
    appliedAt: input.nowIso, expiresAt: new Date(baseMs + L1_UNDO_WINDOW_MS).toISOString(), previousBlocks: input.page.blocks,
    appliedBlockIds: [...appliedBlockIds], appliedBlocks: workingBlocks.filter(block => appliedBlockIds.has(block.id)),
  } : undefined;
  return compact({
    page: l1Applied.length > 0 ? { ...input.page, blocks: workingBlocks } : input.page,
    l1Applied, l1Undo, l2Parked: suppressedByShield ? [] : active, l2Archived: [...prunedExisting.archived, ...archived],
    skippedBlockIds, suppressedByShield,
  });
}

export function rollbackClassroomPatchL1(input: {
  readonly page: TextbookPage; readonly undoRecord: L1UndoRecord; readonly undoToken: string; readonly nowIso: string;
}): L1RollbackResult {
  if (input.undoToken !== input.undoRecord.undoToken) return { ok: false, reason: 'invalid_token' };
  if (!(Date.parse(input.nowIso) <= Date.parse(input.undoRecord.expiresAt))) return { ok: false, reason: 'expired' };
  const { page, undoRecord: { appliedBlockIds, appliedBlocks, previousBlocks } } = input;
  if (appliedBlocks.some(block => !jsonDeepEqual(block, page.blocks.find(current => current.id === block.id))) ||
      page.movedBlocks?.some(move => appliedBlockIds.includes(move.blockId))) return { ok: false, reason: 'stale_head' };
  const restored = restoreSelectedBlocks(page, { blocks: previousBlocks }, appliedBlockIds, []);
  const retained = new Set(restored.blocks.map(block => block.id));
  if (restored.blocks.some(block => block.parentId !== null && !retained.has(block.parentId))) return { ok: false, reason: 'stale_head' };
  return { ok: true, page: restored, restoredBlockIds: appliedBlockIds };
}

export function resolveParkedPatch(input: {
  readonly page: TextbookPage; readonly parked: readonly L2ParkedPatch[];
  readonly patchId: string; readonly decision: 'accept' | 'dismiss';
}): { readonly page: TextbookPage; readonly parked: readonly L2ParkedPatch[]; readonly resolved?: L2ParkedPatch } {
  const target = input.parked.find(item => item.patchId === input.patchId && item.status === 'parked');
  if (!target) return { page: input.page, parked: input.parked };
  const { candidate } = target;
  const blocks = input.page.blocks;
  const updated = input.decision === 'accept' ? applyCandidate(blocks,
    blocks.findIndex(block => block.id === candidate.targetBlockId), appliedId(candidate), candidate.body) : blocks;
  return {
    page: updated === blocks ? input.page : { ...input.page, blocks: updated },
    parked: input.parked.filter(item => item.patchId !== target.patchId),
    resolved: { ...target, status: input.decision === 'accept' ? 'accepted' : 'dismissed' },
  };
}

// 原话只在本次授权的读取快照中展开。教材修订仅记录该来源的决定，避免撤权后留下正文副本。
export type LearnerReflection = Omit<ReflectionDecision, 'kind' | 'decision'> & {
  readonly author: string;
  readonly purposes: readonly string[];
  readonly tombstoned: boolean;
} & (
  | { readonly origin: 'workbook'; readonly note: string; readonly questionLabel: string; readonly corrected: boolean }
  | { readonly origin: 'companion'; readonly question: string; readonly answer: string; readonly proposed: boolean }
);

export type ReflectionPatch = Omit<ReflectionDecision, 'decision'> & {
  readonly level: 2; readonly badgeCount: 0; readonly sourceLabel: string; readonly thoughtPin: string;
  readonly sticky: boolean;
};

function learnerWords(source: LearnerReflection) {
  if (source.author !== 'learner' || source.tombstoned || !allowsPersonalSediments(source.purposes)) return;
  if (source.origin === 'workbook') return source.corrected && source.note.trim() ? source.note : undefined;
  const { question, answer, quoteRange } = source;
  if (!source.proposed || !(answer.trim() === question || answer.trim().endsWith('\n\n' + question))) return;
  if (!quoteRange) return question.trim() ? question : undefined; // previously confirmed, full quotation
  const { start, end } = quoteRange;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start ||
      end > question.length || end - start > 1200) return;
  const quote = question.slice(start, end);
  return quote.trim() && quote.isWellFormed() ? quote : undefined;
}

export function projectReflectionPins(page: TextbookPage, sources: readonly LearnerReflection[]) {
  const decisions = new Map(page.reflectionDecisions?.map(item => [item.sourceId, item]));
  const blocks = new Set(page.blocks.map(block => block.id));
  const seen = new Set<string>();
  const words = new Set(page.blocks.map(block => readBlockAnnotations(block).thoughtPin?.trim()));
  const pending: ReflectionPatch[] = [];
  const pinned: ReflectionPatch[] = [];
  for (const source of sources) {
    const { sourceId, sourceRev, accessEpoch, blockId, conceptId } = source;
    if (!conceptId || !blocks.has(blockId) || seen.has(sourceId)) continue;
    const decision = decisions.get(sourceId);
    if (decision && (decision.quoteRange?.start !== source.quoteRange?.start ||
        decision.quoteRange?.end !== source.quoteRange?.end)) continue;
    if (decision && (decision.decision !== 'accept' || decision.sourceRev !== sourceRev ||
        decision.accessEpoch !== accessEpoch || decision.conceptId !== conceptId || decision.blockId !== blockId)) continue;
    const thoughtPin = learnerWords(source);
    if (!thoughtPin || words.has(thoughtPin.trim())) continue;
    seen.add(sourceId);
    words.add(thoughtPin.trim());
    const sourceLabel = source.origin === 'workbook' ? `上次做【${source.questionLabel}】你自己记下了这句` : '上次和同伴聊到这里，你说';
    const patch: ReflectionPatch = {
      kind: 'learner_reflection_pin', level: 2, badgeCount: 0, sourceId, sourceRev, accessEpoch,
      blockId, conceptId, thoughtPin, sourceLabel, sticky: Boolean(decision),
      ...(source.quoteRange && { quoteRange: source.quoteRange }),
    };
    if (decision) pinned.push(patch);
    else if (pending.length < MAX_L2_PARKED_PER_PAGE) pending.push(patch);
  }
  return { pending, pinned };
}
