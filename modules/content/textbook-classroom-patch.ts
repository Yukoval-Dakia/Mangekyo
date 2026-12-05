import type { JsonObject } from '@mangekyo/kernel';
import type { TextbookBlock, TextbookBlockBody, TextbookPage } from './textbook-page.ts';

export const L1_UNDO_WINDOW_MS = 10_000;
export const MAX_L2_PARKED_PER_PAGE = 2;
export const L2_PARKED_TTL_MS = 14 * 86_400_000;

export type ClassroomDistillKind = 'explanation' | 'counterexample' | 'interaction';

export type ClassroomDistillCandidate = {
  readonly id: string;
  readonly classroomId: string;
  readonly turnId?: string;
  readonly kind: ClassroomDistillKind;
  readonly targetBlockId: string;
  readonly operation: 'replace' | 'insert_after';
  readonly newBlockId?: string;
  readonly body: TextbookBlockBody;
  readonly summary: string;
  readonly sourceLabel?: string;
};

export type L1UndoRecord = {
  readonly undoToken: `undo:classroom-patch:${string}`;
  readonly pageId: string;
  readonly appliedAt: string;
  readonly expiresAt: string;
  readonly previousBlocks: readonly TextbookBlock[];
  readonly appliedBlockIds: readonly string[];
};

export type L2ParkedPatch = {
  readonly patchId: string;
  readonly pageId: string;
  readonly targetBlockId: string;
  readonly candidate: ClassroomDistillCandidate;
  readonly parkedAt: string;
  readonly expiresAt: string;
  readonly status: 'parked' | 'archived' | 'accepted' | 'dismissed';
  readonly reason: 'learner_sticky_block' | 'pre_exam_calm_shield';
  readonly badgeCount: 0;
};

export type ClassroomPatchResult = {
  readonly page: TextbookPage;
  readonly l1Applied: readonly ClassroomDistillCandidate[];
  readonly l1Undo?: L1UndoRecord;
  readonly l2Parked: readonly L2ParkedPatch[];
  readonly l2Archived: readonly L2ParkedPatch[];
  readonly skippedBlockIds: readonly string[];
  readonly suppressedByShield: boolean;
};

export type L1RollbackResult =
  | { readonly ok: true; readonly page: TextbookPage; readonly restoredBlockIds: readonly string[] }
  | { readonly ok: false; readonly reason: 'invalid_token' | 'expired' };

function isPlainRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function distillClassroomBlocks(input: {
  readonly classroomId: string;
  readonly items: readonly {
    readonly id: string;
    readonly turnId?: string;
    readonly kind: ClassroomDistillKind;
    readonly targetBlockId: string;
    readonly operation?: 'replace' | 'insert_after';
    readonly newBlockId?: string;
    readonly body: TextbookBlockBody;
    readonly summary: string;
    readonly sourceLabel?: string;
  }[];
}): readonly ClassroomDistillCandidate[] {
  const seen = new Set<string>();
  const out: ClassroomDistillCandidate[] = [];
  for (const item of input.items) {
    const targetBlockId = item.targetBlockId.trim();
    const id = item.id.trim();
    if (!targetBlockId || !id) continue;
    if (item.body.kind === 'interaction' && !isPlainRecord(item.body.view)) continue;
    const dedupeKey = `${targetBlockId}::${id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const operation = item.operation ?? 'replace';
    out.push({
      id,
      classroomId: input.classroomId,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      kind: item.kind,
      targetBlockId,
      operation,
      ...(operation === 'insert_after' ? { newBlockId: item.newBlockId?.trim() || `${targetBlockId}-distill-${id}` } : {}),
      body: item.body,
      summary: item.summary.trim(),
      ...(item.sourceLabel ? { sourceLabel: item.sourceLabel.trim() } : {}),
    });
  }
  return out;
}

export function pruneExpiredParkedPatches(
  patches: readonly L2ParkedPatch[],
  nowIso: string,
): { readonly active: readonly L2ParkedPatch[]; readonly archived: readonly L2ParkedPatch[] } {
  const nowMs = Date.parse(nowIso);
  const activePool: L2ParkedPatch[] = [];
  const archived: L2ParkedPatch[] = [];
  for (const patch of patches) {
    if (patch.status !== 'parked') {
      if (patch.status === 'archived') archived.push(patch);
      continue;
    }
    const expMs = Date.parse(patch.expiresAt);
    if (Number.isFinite(nowMs) && Number.isFinite(expMs) && nowMs >= expMs) {
      archived.push({ ...patch, status: 'archived' });
    } else {
      activePool.push(patch);
    }
  }
  const sorted = [...activePool].sort((a, b) => Date.parse(b.parkedAt) - Date.parse(a.parkedAt));
  return {
    active: sorted.slice(0, MAX_L2_PARKED_PER_PAGE),
    archived: [...archived, ...sorted.slice(MAX_L2_PARKED_PER_PAGE).map(p => ({ ...p, status: 'archived' as const }))],
  };
}

function applySingleCandidateToBlocks(blocks: readonly TextbookBlock[], candidate: ClassroomDistillCandidate): readonly TextbookBlock[] | null {
  const index = blocks.findIndex(b => b.id === candidate.targetBlockId);
  if (index < 0) return null;
  const target = blocks[index]!;
  if (candidate.operation === 'replace') {
    return [...blocks.slice(0, index), { id: target.id, parentId: target.parentId, body: candidate.body }, ...blocks.slice(index + 1)];
  }
  const newBlockId = candidate.newBlockId ?? `${target.id}-distill-${candidate.id}`;
  if (blocks.some(b => b.id === newBlockId)) {
    return blocks.map(b => (b.id === newBlockId ? { id: b.id, parentId: b.parentId, body: candidate.body } : b));
  }
  return [...blocks.slice(0, index + 1), { id: newBlockId, parentId: target.parentId, body: candidate.body }, ...blocks.slice(index + 1)];
}

export function applyClassroomDistillPatch(input: {
  readonly pageId: string;
  readonly page: TextbookPage;
  readonly candidates: readonly ClassroomDistillCandidate[];
  readonly stickyBlockIds: ReadonlySet<string> | readonly string[];
  readonly existingParked?: readonly L2ParkedPatch[];
  readonly nowIso: string;
  readonly preExamCalmShield?: boolean;
}): ClassroomPatchResult {
  const nowMs = Date.parse(input.nowIso);
  const prunedExisting = pruneExpiredParkedPatches(input.existingParked ?? [], input.nowIso);
  if (input.preExamCalmShield) {
    return { page: input.page, l1Applied: [], l2Parked: [], l2Archived: prunedExisting.archived, skippedBlockIds: [], suppressedByShield: true };
  }

  const stickySet = input.stickyBlockIds instanceof Set ? input.stickyBlockIds : new Set<string>(input.stickyBlockIds);
  const previousBlocks = input.page.blocks;
  let workingBlocks: readonly TextbookBlock[] = previousBlocks;
  const l1Applied: ClassroomDistillCandidate[] = [];
  const appliedBlockIds: string[] = [];
  const skippedBlockIds: string[] = [];
  const newlyParked: L2ParkedPatch[] = [];

  for (const candidate of input.candidates) {
    if (!workingBlocks.some(b => b.id === candidate.targetBlockId)) {
      skippedBlockIds.push(candidate.targetBlockId);
      continue;
    }
    const resolvedNewId = candidate.operation === 'insert_after' ? (candidate.newBlockId ?? `${candidate.targetBlockId}-distill-${candidate.id}`) : undefined;
    if (stickySet.has(candidate.targetBlockId) || (resolvedNewId !== undefined && stickySet.has(resolvedNewId))) {
      newlyParked.push({
        patchId: `l2:${input.pageId}:${candidate.targetBlockId}:${candidate.id}`,
        pageId: input.pageId,
        targetBlockId: candidate.targetBlockId,
        candidate,
        parkedAt: input.nowIso,
        expiresAt: new Date((Number.isFinite(nowMs) ? nowMs : 0) + L2_PARKED_TTL_MS).toISOString(),
        status: 'parked',
        reason: 'learner_sticky_block',
        badgeCount: 0,
      });
      continue;
    }
    const updated = applySingleCandidateToBlocks(workingBlocks, candidate);
    if (updated) {
      workingBlocks = updated;
      l1Applied.push(candidate);
      appliedBlockIds.push(candidate.operation === 'insert_after' ? (candidate.newBlockId ?? candidate.targetBlockId) : candidate.targetBlockId);
    }
  }

  const combinedParked = pruneExpiredParkedPatches([...prunedExisting.active, ...newlyParked], input.nowIso);
  const l1Undo: L1UndoRecord | undefined =
    l1Applied.length > 0
      ? {
          undoToken: `undo:classroom-patch:${input.pageId}:${l1Applied.map(c => c.id).join('+')}`,
          pageId: input.pageId,
          appliedAt: input.nowIso,
          expiresAt: new Date((Number.isFinite(nowMs) ? nowMs : 0) + L1_UNDO_WINDOW_MS).toISOString(),
          previousBlocks,
          appliedBlockIds,
        }
      : undefined;

  return {
    page: l1Applied.length > 0 ? { ...input.page, blocks: workingBlocks } : input.page,
    l1Applied,
    ...(l1Undo ? { l1Undo } : {}),
    l2Parked: combinedParked.active,
    l2Archived: [...prunedExisting.archived, ...combinedParked.archived],
    skippedBlockIds,
    suppressedByShield: false,
  };
}

export function rollbackClassroomPatchL1(input: {
  readonly page: TextbookPage;
  readonly undoRecord: L1UndoRecord;
  readonly undoToken: string;
  readonly nowIso: string;
}): L1RollbackResult {
  if (input.undoToken !== input.undoRecord.undoToken) return { ok: false, reason: 'invalid_token' };
  const nowMs = Date.parse(input.nowIso);
  const expMs = Date.parse(input.undoRecord.expiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expMs) || nowMs > expMs) return { ok: false, reason: 'expired' };
  return { ok: true, page: { ...input.page, blocks: input.undoRecord.previousBlocks }, restoredBlockIds: input.undoRecord.appliedBlockIds };
}

export function resolveParkedPatch(input: {
  readonly page: TextbookPage;
  readonly parked: readonly L2ParkedPatch[];
  readonly patchId: string;
  readonly decision: 'accept' | 'dismiss';
}): { readonly page: TextbookPage; readonly parked: readonly L2ParkedPatch[]; readonly resolved?: L2ParkedPatch } {
  const target = input.parked.find(item => item.patchId === input.patchId && item.status === 'parked');
  if (!target) return { page: input.page, parked: input.parked };
  const nextPage =
    input.decision === 'accept'
      ? { ...input.page, blocks: applySingleCandidateToBlocks(input.page.blocks, target.candidate) ?? input.page.blocks }
      : input.page;
  const resolved: L2ParkedPatch = { ...target, status: input.decision === 'accept' ? 'accepted' : 'dismissed' };
  return { page: nextPage, parked: input.parked.filter(item => item.patchId !== target.patchId), resolved };
}
