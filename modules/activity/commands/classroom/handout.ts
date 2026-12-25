import { compareRationals, numericAnswerRational } from '@mangekyo/module-content/views/parse';
import { stableId, type FactId, type JsonObject, type Revision } from '@mangekyo/kernel';
import {
  buildHandoutFromDrafts, ClassroomConflict, ClassroomValidationError, normalizeHandoutBlockDraft,
  type HandoutBlock, type HandoutDocument, type HandoutPatchOp, type HandoutQuestionAnswerState, type HandoutQuestionBlock,
} from '../../views/classroom-handout.ts';
import { isNonEmptyString, optionalRecord, textValue } from '../../views/validation.ts';


const validPatchOps = new Set(['insert', 'replace', 'delete', 'skip', 'present', 'move', 'reorder']);
const bounded = (value: unknown, limit: number, preserveWhitespace = false): string =>
  textValue(value, () => new Error('讲义块文本无效。'), { limit, preserveWhitespace, storable: false });
const replaceBlock = (doc: HandoutDocument, idx: number, next: HandoutBlock): HandoutDocument => ({
  ...doc, rev: doc.rev + 1, blocks: doc.blocks.with(idx, next),
});

function normalizeDraftStrict(raw: unknown, fallbackId: string, op: 'insert' | 'replace'): HandoutBlock {
  const draft = optionalRecord(raw);
  if (!draft) throw new ClassroomValidationError(`${op} 操作必须提供 block 对象。`);
  if (draft.kind === 'artifact') throw new ClassroomValidationError('旧版图解仅供回看，请使用 mkx。');
  try { return normalizeHandoutBlockDraft(op === 'replace' ? { ...draft, id: fallbackId } : draft, fallbackId); }
  catch (err) {
    if (err instanceof ClassroomValidationError || err instanceof ClassroomConflict) throw err;
    throw new ClassroomValidationError(err instanceof Error ? err.message : '讲义块数据无效。');
  }
}

function findBlockIndex(blocks: readonly HandoutBlock[], blockId: string, missingMessage: string): number {
  const idx = blocks.findIndex(b => b.id === blockId);
  if (idx < 0) throw new ClassroomConflict(missingMessage, 'not_found');
  return idx;
}

const wasPresented = (block: HandoutBlock) => block.status === 'presented' || block.status === 'answered';

export function replaceDegradedHandout(
  classroomId: FactId, doc: HandoutDocument, drafts: readonly Record<string, unknown>[],
): HandoutDocument {
  if (doc.archivedSnapshot || doc.source !== 'fallback') throw new ClassroomConflict('只能重新准备进行中的自查草稿。');
  // The first placeholder was presented automatically. Keep actual progress and all references to learner work.
  const progressed = doc.blocks.some((b, i) => i > 0 && wasPresented(b) && b.readingState !== 'visible');
  const retained = doc.blocks.filter((block, index) =>
    block.status === 'answered' || block.status === 'skipped' || ((index > 0 || progressed) && wasPresented(block)) ||
    (block.kind === 'question' ? block.helpExposed || block.submissionRef || block.answerState : block.distilledToPageId) ||
    (block.kind === 'artifact' && block.bridgeState) || block.updatedByAiRev,
  );
  const rev = doc.rev + 1;
  // Never reuse a draft ID for a different question, even if a stale submission arrives after replacement.
  const fresh = buildHandoutFromDrafts(drafts.map((block, i) => ({
    ...block, id: stableId('reprepared-block', classroomId, String(rev), String(i)),
  })), { source: 'model', presentFirst: true });
  if (fresh.blocks.length + retained.length > 32) throw new ClassroomConflict('已有学习记录较多，已保留原讲义。');
  const blocks = fresh.blocks.map((block, i) => i ? block : { ...block, frozenAtRev: rev });
  return { ...fresh, rev, blocks: [...blocks, ...retained] };
}

function insertionIndex(blocks: readonly HandoutBlock[], anchor: unknown): number {
  if (anchor === undefined) return blocks.length;
  if (!isNonEmptyString(anchor)) throw new ClassroomValidationError('insert 操作的 afterBlockId 必须是非空字符串。');
  const index = findBlockIndex(blocks, anchor, `找不到插入锚点块：${anchor}`) + 1;
  if (blocks.findLastIndex(wasPresented) >= index)
    throw new ClassroomConflict('不能在已呈现或已作答的冻结块之前插入新块。', 'access_revoked');
  return index;
}

function editableBlock<K extends HandoutBlock['kind']>(
  doc: HandoutDocument, blockId: string, kind: K, messages: readonly [archived: string, missing: string, wrongKind: string],
): { idx: number; current: Extract<HandoutBlock, { kind: K }> } {
  if (doc.archivedSnapshot) throw new ClassroomConflict(messages[0]);
  const idx = findBlockIndex(doc.blocks, blockId, messages[1]);
  const current = doc.blocks[idx]!;
  if (current.kind !== kind) throw new ClassroomConflict(messages[2]);
  return { idx, current: current as Extract<HandoutBlock, { kind: K }> };
}

export type ApplyHandoutPatchOptions = {
  readonly resolvedQuestions?: ReadonlyMap<string, Record<string, unknown>> | undefined;
  readonly strictQuestionRef?: boolean | undefined;
};

function resolveDraftFromOp(
  op: Record<string, unknown>,
  fallbackId: string,
  kind: 'insert' | 'replace',
  options?: ApplyHandoutPatchOptions,
): HandoutBlock {
  if (op.questionRef !== undefined && !optionalRecord(op.questionRef)) {
    throw new ClassroomValidationError('questionRef 必须是对象。');
  }
  const opRef = optionalRecord(op.questionRef);
  const draft = optionalRecord(op.block);
  if (draft?.questionRef !== undefined && !optionalRecord(draft.questionRef)) {
    throw new ClassroomValidationError('questionRef 必须是对象。');
  }
  const blockRef = draft ? optionalRecord(draft.questionRef) : undefined;
  if (opRef && blockRef) throw new ClassroomValidationError('请仅在一处提供 questionRef。');
  const ref = opRef ?? blockRef;
  const usesBankRef = Boolean(ref && (options?.strictQuestionRef || opRef || ref.source !== 'inline'));
  if (!usesBankRef) return normalizeDraftStrict(op.block, fallbackId, kind);
  const refId = typeof ref?.id === 'string' ? ref.id.trim() : '';
  const refRev = typeof ref?.rev === 'number' && Number.isSafeInteger(ref.rev) && ref.rev >= 1 ? ref.rev : 0;
  if (!refId || !refRev) throw new ClassroomValidationError('questionRef 必须包含有效的 id 与 rev。');
  if (draft) {
    const forbidden = [
      'snapshot', 'gradingKey', 'markdown', 'source', 'fallback', 'view', 'teachBack',
      'prompt', 'choices', 'conceptId', 'conceptIds',
    ];
    if (forbidden.some(k => draft[k] !== undefined) || (draft.kind !== undefined && draft.kind !== 'question')) {
      throw new ClassroomValidationError('引用题库题目时不能改写题面或评分依据。');
    }
  }
  const approved = options?.resolvedQuestions?.get(`${refId}:${refRev}`);
  if (!approved) throw new ClassroomConflict('只能引用已核准且可读的题库题面。', 'access_revoked');
  const customTitle = draft && isNonEmptyString(draft.title) ? draft.title.trim() : undefined;
  return normalizeDraftStrict(
    { ...approved, ...(customTitle ? { title: customTitle } : {}), id: fallbackId },
    fallbackId,
    kind,
  );
}

function applyMoveOp(
  blocks: HandoutBlock[],
  op: Record<string, unknown>,
  nextRev: number,
  changed: string[],
) {
  if (!isNonEmptyString(op.targetBlockId)) throw new ClassroomValidationError('move 操作必须提供有效的 targetBlockId。');
  const idx = findBlockIndex(blocks, op.targetBlockId, `找不到目标讲义块：${op.targetBlockId}`);
  const target = blocks[idx]!;
  if (target.status !== 'unpresented') {
    throw new ClassroomConflict(`讲义块「${target.title}」已呈现或已作答，严格冻结不可移动。`, 'access_revoked');
  }
  const frozenEnd = blocks.findLastIndex(wasPresented);
  if (idx <= frozenEnd) {
    throw new ClassroomConflict('不能移动位于已呈现或已作答冻结块之前的讲义块。', 'access_revoked');
  }
  if (op.afterBlockId !== undefined) {
    if (!isNonEmptyString(op.afterBlockId)) throw new ClassroomValidationError('move 操作的 afterBlockId 必须是非空字符串。');
    if (op.afterBlockId === op.targetBlockId) throw new ClassroomValidationError('不能将讲义块移动到自身之后。');
    findBlockIndex(blocks, op.afterBlockId, `找不到移动锚点块：${op.afterBlockId}`);
  }
  const remaining = blocks.filter((_, k) => k !== idx);
  const dest = op.afterBlockId === undefined
    ? remaining.length
    : findBlockIndex(remaining, op.afterBlockId as string, `找不到移动锚点块：${op.afterBlockId}`) + 1;
  if (remaining.findLastIndex(wasPresented) >= dest) {
    throw new ClassroomConflict('不能将讲义块移动到已呈现或已作答的冻结块之前。', 'access_revoked');
  }
  if (dest === idx) return;
  blocks.splice(idx, 1);
  blocks.splice(dest, 0, { ...target, updatedByAiRev: nextRev });
  changed.push(target.id);
}

function applyReorderOp(
  blocks: HandoutBlock[],
  op: Record<string, unknown>,
  nextRev: number,
  changed: string[],
) {
  const rawIds = op.blockIds;
  if (!Array.isArray(rawIds) || rawIds.length < 2 || rawIds.length > 32 || !rawIds.every(isNonEmptyString)) {
    throw new ClassroomValidationError('reorder 操作必须提供 2 到 32 个有效块标识。');
  }
  const ids = rawIds.map(id => id.trim());
  if (new Set(ids).size !== ids.length) throw new ClassroomValidationError('reorder 操作不能包含重复的块标识。');
  const indices = ids.map(id => findBlockIndex(blocks, id, `找不到目标讲义块：${id}`));
  const frozenEnd = blocks.findLastIndex(wasPresented);
  const isPinned = (block: HandoutBlock, index: number) => block.status !== 'unpresented' || index <= frozenEnd;
  if (ids.length === blocks.length) {
    for (let k = 0; k < blocks.length; k++) {
      if (isPinned(blocks[k]!, k) && ids[k] !== blocks[k]!.id) {
        throw new ClassroomConflict('不能通过重排改变已呈现、已作答或已冻结讲义块的位置。', 'access_revoked');
      }
    }
    const byId = new Map(blocks.map(b => [b.id, b]));
    for (let k = 0; k < blocks.length; k++) {
      const nextBlock = byId.get(ids[k]!)!;
      if (nextBlock.id !== blocks[k]!.id) {
        blocks[k] = { ...nextBlock, updatedByAiRev: nextRev };
        changed.push(nextBlock.id);
      }
    }
    return;
  }
  for (const idx of indices) {
    if (isPinned(blocks[idx]!, idx)) {
      throw new ClassroomConflict('不能通过重排改变已呈现、已作答或已冻结的讲义块。', 'access_revoked');
    }
  }
  const slots = [...indices].sort((a, b) => a - b);
  const byId = new Map(ids.map((id, k) => [id, blocks[indices[k]!]!]));
  for (let k = 0; k < slots.length; k++) {
    const slot = slots[k]!;
    const nextBlock = byId.get(ids[k]!)!;
    if (blocks[slot]!.id !== nextBlock.id) {
      blocks[slot] = { ...nextBlock, updatedByAiRev: nextRev };
      changed.push(nextBlock.id);
    }
  }
}

export function applyHandoutPatch(
  doc: HandoutDocument,
  ops: readonly HandoutPatchOp[],
  classroomStatus: 'active' | 'finished' | 'archived',
  options?: ApplyHandoutPatchOptions,
): { readonly handout: HandoutDocument; readonly changedBlockIds: readonly string[] } {
  if (classroomStatus !== 'active' || doc.archivedSnapshot)
    throw new ClassroomConflict('已结课或已归档的课堂讲义已冻结，不可再修改。', 'access_revoked');
  if (!Array.isArray(ops) || !ops.length || ops.length > 8) throw new ClassroomValidationError('讲义修订操作须为 1 到 8 项。');
  const nextRev = doc.rev + 1;
  const blocks: HandoutBlock[] = [...doc.blocks];
  let activeBlockId = doc.activeBlockId;
  const changed: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = optionalRecord(ops[i]);
    if (!op || typeof op.op !== 'string' || !validPatchOps.has(op.op)) throw new ClassroomValidationError(`第 ${i + 1} 项讲义修订操作无效。`);
    if (op.op === 'insert') {
      const insertAt = insertionIndex(blocks, op.afterBlockId);
      if (blocks.length >= 32) throw new ClassroomConflict('讲义块数量已达上限。', 'limit_exceeded');
      const rawDraftId = optionalRecord(op.block)?.id;
      const draftId = isNonEmptyString(rawDraftId) ? rawDraftId.trim() : undefined;
      const fallbackId = draftId && !blocks.some(b => b.id === draftId) ? draftId : `blk-r${nextRev}-${i + 1}`;
      const created: HandoutBlock = {
        ...resolveDraftFromOp(op, fallbackId, 'insert', options),
        updatedByAiRev: nextRev,
      };
      blocks.splice(insertAt, 0, created);
      changed.push(created.id);
      continue;
    }
    if (op.op === 'move') {
      applyMoveOp(blocks, op, nextRev, changed);
      continue;
    }
    if (op.op === 'reorder') {
      applyReorderOp(blocks, op, nextRev, changed);
      continue;
    }
    if (!isNonEmptyString(op.targetBlockId)) throw new ClassroomValidationError(`${op.op} 操作必须提供有效的 targetBlockId。`);
    const idx = findBlockIndex(blocks, op.targetBlockId, `找不到目标讲义块：${op.targetBlockId}`);
    const target = blocks[idx]!;
    if (op.op === 'present') {
      const passive = op.displayOnly === true && (target.kind === 'explanation' || target.kind === 'mkx');
      if (wasPresented(target) && (passive || target.readingState !== 'visible')) continue;
      if (target.status === 'skipped') throw new ClassroomConflict(`讲义块「${target.title}」已跳过，不可再标记呈现。`);
      const { readingState: _, ...selected } = target;
      blocks[idx] = {
        ...selected, status: 'presented', frozenAtRev: target.frozenAtRev ?? nextRev,
        ...(passive && { readingState: 'visible' as const }),
      };
      if (!passive) activeBlockId = target.id;
    } else if (target.status !== 'unpresented') {
      throw new ClassroomConflict(`讲义块「${target.title}」已呈现或已作答，严格冻结不可修改。`, 'access_revoked');
    } else if (op.op === 'delete') {
      if (blocks.length <= 1) throw new ClassroomConflict('讲义至少保留一个块。');
      blocks.splice(idx, 1);
    } else if (op.op === 'skip') {
      blocks[idx] = { ...target, status: 'skipped', updatedByAiRev: nextRev };
    } else {
      blocks[idx] = { ...resolveDraftFromOp(op, target.id, 'replace', options), updatedByAiRev: nextRev };
    }
    changed.push(target.id);
  }
  const uniqueChanged = [...new Set(changed)];
  const handout = uniqueChanged.length
    ? { ...doc, rev: nextRev, blocks, ...(activeBlockId && { activeBlockId }) }
    : doc;
  return { handout, changedBlockIds: uniqueChanged };
}

export function presentHandoutBlock(
  doc: HandoutDocument, blockId: string, classroomStatus: 'active' | 'finished' | 'archived' = 'active',
): { readonly handout: HandoutDocument; readonly changed: boolean } {
  const res = applyHandoutPatch(doc, [{ op: 'present', targetBlockId: blockId }], classroomStatus);
  return { handout: res.handout, changed: res.changedBlockIds.length > 0 };
}

export function markHandoutQuestionHelpExposed(
  doc: HandoutDocument, blockId: string,
): { readonly handout: HandoutDocument; readonly changed: boolean } {
  const idx = doc.archivedSnapshot ? -1 : doc.blocks.findIndex(b => b.id === blockId);
  const current = idx >= 0 ? doc.blocks[idx] : undefined;
  if (!current || current.kind !== 'question' || current.status === 'answered' || current.helpExposed === true) {
    return { handout: doc, changed: false };
  }
  return { handout: replaceBlock(doc, idx, { ...current, helpExposed: true }), changed: true };
}

function choicePosition(value: string) {
  if (/^[A-Za-z]$/.test(value)) return value.toUpperCase().charCodeAt(0) - 65;
  return /^[1-9]\d*$/.test(value) ? Number(value) - 1 : undefined;
}

function choiceParts(raw: string) {
  const text = raw.trim();
  // Keep decimal options intact, including when a full-width point is used.
  if (/^\d+[.．]\d/.test(text)) return { body: text };
  const prefix = /^(?:\(([A-Za-z]|\d+)\)|（([A-Za-z]|\d+)）|([A-Za-z]|\d+)[.．、:：)）])\s*/.exec(text);
  if (!prefix) return { body: text };
  const label = prefix[1] ?? prefix[2] ?? prefix[3]!;
  return { body: text.slice(prefix[0].length), position: choicePosition(label) ?? -1 };
}

function gradeHandoutQuestion(block: HandoutQuestionBlock, answer: string): HandoutQuestionAnswerState['result'] {
  const { kind, choices } = block.snapshot;
  const expected = block.gradingKey?.expected;
  if (!expected || kind === 'rubric') return 'self-check';
  if (kind === 'choice') {
    if (!choices?.length) return 'self-check';
    const options = choices.map(choiceParts);
    if (options.some(({ body, position }, i) => !body || (position !== undefined && position !== i))) return 'self-check';

    function resolve(value: string) {
      const { body, position } = choiceParts(value);
      // A bare label can also be another option's literal text. Neither interpretation wins.
      const ordinal = position === undefined ? choicePosition(body) : undefined;
      let match: number | undefined;
      for (const [i, option] of options.entries()) {
        if (option.body !== body && ordinal !== i) continue;
        if (match !== undefined || (position !== undefined && position !== i)) return undefined;
        match = i;
      }
      return match;
    }

    const key = resolve(expected);
    const selected = resolve(answer);
    if (key === undefined || selected === undefined) return 'self-check';
    return key === selected ? 'correct' : 'incorrect';
  }

  // Previously presented short answers may still carry a prose reference.
  const target = numericAnswerRational(expected);
  if (!target) return 'self-check';
  const actual = numericAnswerRational(answer);
  if (!actual) return 'self-check';
  return compareRationals(actual, target) === 0 ? 'correct' : 'incorrect';
}

export function recordHandoutQuestionAnswer(
  doc: HandoutDocument,
  blockId: string,
  payload: {
    readonly answer: string;
    readonly submissionRef: { readonly id: FactId; readonly rev: Revision };
    readonly submittedAt: string;
    readonly helpExposed?: boolean;
  },
): { readonly handout: HandoutDocument; readonly block: HandoutQuestionBlock } {
  const { idx, current } = editableBlock(doc, blockId, 'question', ['已归档课堂不可提交作答。', '找不到对应讲义题目块。', '目标讲义块不是题目块。']);
  if (current.status === 'skipped') throw new ClassroomConflict('该题已经跳过。');
  if (current.status === 'answered') throw new ClassroomConflict('该题已作答并冻结。');
  const cleanAnswer = bounded(payload.answer, 4000, true);
  const expected = current.gradingKey?.expected;
  const result = gradeHandoutQuestion(current, cleanAnswer);
  const helpExposed = current.helpExposed === true || payload.helpExposed === true;
  const block: HandoutQuestionBlock = {
    ...current, status: 'answered', frozenAtRev: doc.rev + 1, submissionRef: payload.submissionRef,
    ...(helpExposed ? { helpExposed: true } : {}),
    answerState: {
      answer: cleanAnswer, result, submittedAt: payload.submittedAt,
      ...(expected ? { expected } : {}), ...(current.gradingKey?.explanation ? { explanation: current.gradingKey.explanation } : {}),
    },
  };
  return { handout: replaceBlock(doc, idx, block), block };
}

export function updateHandoutArtifactState(doc: HandoutDocument, blockId: string, patch: JsonObject): HandoutDocument {
  const { idx, current } = editableBlock(doc, blockId, 'artifact', ['已归档课堂的交互状态已冻结，不可修改。', '找不到对应交互讲义块。', '目标讲义块不是交互块。']);
  if (current.view.version === 2) throw new ClassroomConflict('旧版图解仅供回看。');
  if (Buffer.byteLength(JSON.stringify(patch)) > 16_384) throw new ClassroomConflict('交互状态载荷过大。');
  return replaceBlock(doc, idx, {
    ...current, bridgeState: { ...(current.bridgeState ?? {}), ...patch },
    status: current.status === 'unpresented' ? 'presented' : current.status,
    frozenAtRev: current.frozenAtRev ?? doc.rev + 1,
  });
}

export function markHandoutBlocksDistilled(
  doc: HandoutDocument, blockIds: readonly string[], pageId: string,
): HandoutDocument {
  if (doc.archivedSnapshot) return doc;
  const blocks = doc.blocks.map(block =>
    block.kind === 'question' || !blockIds.includes(block.id) || block.distilledToPageId === pageId
      ? block : { ...block, distilledToPageId: pageId });
  return blocks.some((block, i) => block !== doc.blocks[i]) ? { ...doc, blocks, rev: doc.rev + 1 } : doc;
}

export const freezeHandoutArchive = (doc: HandoutDocument, frozenAt: string): HandoutDocument =>
  doc.archivedSnapshot ? doc : {
    ...doc,
    blocks: doc.blocks.map(b => (wasPresented(b) ? { ...b, frozenAtRev: b.frozenAtRev ?? doc.rev } : b)),
    archivedSnapshot: { frozenAt, rev: doc.rev },
  };
