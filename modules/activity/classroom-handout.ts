import {
  factId, normalizeArtifact, stableId, verifyArtifactSecurityAndBindings,
  type FactId, type Json, type JsonObject, type Revision,
} from '@mangekyo/kernel';
import { compareRationals, numericAnswerRational } from '@mangekyo/module-content/views/parse';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import type { HelpExposureEvent } from './help-exposure-values.ts';
import { factIdParser, int32Revision, isPositiveRevision, optionalRecord, textValue } from './validation.ts';
import { object } from './values.ts';
import { workbookAttempt, workbookGradingVersion } from './views/workbook-values.ts';

export class ClassroomConflict extends Error {}
export class ClassroomValidationError extends Error {}

export type HandoutBlockStatus = 'unpresented' | 'presented' | 'answered' | 'skipped';
type HandoutMasterFirst30s = {
  readonly problemEye: string;
  readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
};
export type HandoutQuestionSnapshot = {
  readonly prompt: string;
  readonly kind: 'choice' | 'short-answer' | 'rubric';
  readonly choices?: readonly string[];
  readonly conceptId?: string;
  readonly masterFirst30s?: HandoutMasterFirst30s;
};
type HandoutQuestionGradingKey = { readonly expected?: string; readonly explanation?: string };
export type HandoutQuestionAnswerState = {
  readonly answer: string;
  readonly result: 'correct' | 'incorrect' | 'partial' | 'self-check';
  readonly expected?: string;
  readonly explanation?: string;
  readonly submittedAt: string;
};
type HandoutQuestionRef = { readonly id: FactId; readonly rev: Revision; readonly source: 'iqdb' | 'work' | 'inline' };
type HandoutBlockBase = {
  readonly id: string;
  readonly title: string;
  readonly status: HandoutBlockStatus;
  readonly frozenAtRev?: number;
  readonly updatedByAiRev?: number;
};
export type HandoutQuestionBlock = HandoutBlockBase & {
  readonly kind: 'question';
  readonly questionRef: HandoutQuestionRef;
  readonly snapshot: HandoutQuestionSnapshot;
  readonly gradingKey?: HandoutQuestionGradingKey;
  readonly submissionRef?: { readonly id: FactId; readonly rev: Revision };
  readonly answerState?: HandoutQuestionAnswerState;
  readonly helpExposed?: boolean;
};
export type HandoutBlock =
  | (HandoutBlockBase & {
      readonly kind: 'explanation';
      readonly markdown: string;
      readonly conceptId?: string;
      readonly distilledToPageId?: string;
    })
  | HandoutQuestionBlock
  | (HandoutBlockBase & {
      readonly kind: 'artifact';
      readonly view: JsonObject;
      readonly mountId?: string;
      readonly bridgeState?: JsonObject;
      readonly distilledToPageId?: string;
    });
type HandoutBlockDraft =
  | { readonly id?: string; readonly kind: 'explanation'; readonly title: string; readonly markdown: string; readonly conceptId?: string }
  | {
      readonly id?: string;
      readonly kind: 'question';
      readonly title: string;
      readonly questionRef?: Partial<HandoutQuestionRef>;
      readonly snapshot: HandoutQuestionSnapshot;
      readonly gradingKey?: HandoutQuestionGradingKey;
    }
  | { readonly id?: string; readonly kind: 'artifact'; readonly title: string; readonly view: JsonObject; readonly mountId?: string };
export type HandoutPatchOp =
  | { readonly op: 'insert'; readonly afterBlockId?: string; readonly block: HandoutBlockDraft }
  | { readonly op: 'replace'; readonly targetBlockId: string; readonly block: HandoutBlockDraft }
  | { readonly op: 'delete' | 'skip' | 'present'; readonly targetBlockId: string };
export type HandoutDocument = {
  readonly version: 2;
  readonly rev: number;
  readonly preparedByJobId?: string;
  readonly blocks: readonly HandoutBlock[];
  readonly archivedSnapshot?: { readonly frozenAt: string; readonly rev: number };
};

const idField = factIdParser(() => new Error('课堂讲义引用无效。'));
const validStatuses = new Set<HandoutBlockStatus>(['unpresented', 'presented', 'answered', 'skipped']);
const validKinds = new Set(['explanation', 'question', 'artifact']);
const validQuestionKinds = new Set(['choice', 'short-answer', 'rubric']);
const validSources = new Set(['iqdb', 'work', 'inline']);
const validPatchOps = new Set(['insert', 'replace', 'delete', 'skip', 'present']);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && Boolean(v.trim());
export const classroomPaperId = (classroomId: FactId, blockId: string): FactId =>
  factId(stableId('classroom-paper', classroomId, blockId));
const bounded = (value: unknown, limit: number, preserveWhitespace = false): string =>
  textValue(value, () => new Error('讲义块文本无效。'), { limit, preserveWhitespace, storable: false });
const optBounded = (value: unknown, limit: number, preserveWhitespace = false): string | undefined =>
  isNonEmptyStr(value) ? bounded(value, limit, preserveWhitespace) : undefined;
const parseRev = (value: unknown): Revision => int32Revision(value, () => new Error('讲义版本号无效。'));
const replaceBlock = (doc: HandoutDocument, idx: number, next: HandoutBlock): HandoutDocument => ({
  ...doc,
  rev: doc.rev + 1,
  blocks: doc.blocks.with(idx, next),
});

export function assertSafeArtifactView(raw: unknown): JsonObject {
  const view = optionalRecord(raw) as JsonObject | undefined;
  if (!view) throw new ClassroomValidationError('交互块视图必须是对象。');
  if (Buffer.byteLength(JSON.stringify(view)) > 131_072) throw new ClassroomValidationError('交互块体积超过 128 KB 上限。');
  const normalized = normalizeArtifact(view);
  if (!normalized.ok) throw new ClassroomValidationError(normalized.error || '交互块结构不符合统一 GenUI 契约。');
  const check = verifyArtifactSecurityAndBindings(normalized.view);
  if (!check.ok) throw new ClassroomValidationError(check.error || '交互块安全校验未通过。');
  return normalized.view as unknown as JsonObject;
}

function parseMasterFirst30s(raw: unknown): HandoutMasterFirst30s | undefined {
  if (raw === undefined) return undefined;
  const o = object(raw);
  const dead = object(o.temptingDeadEnd);
  if (!Array.isArray(o.candidateOpenings) || !o.candidateOpenings.length) return undefined;
  return {
    problemEye: bounded(o.problemEye, 300),
    candidateOpenings: o.candidateOpenings.slice(0, 4).map(item => bounded(item, 200)),
    temptingDeadEnd: { trap: bounded(dead.trap, 240), retreatSignal: bounded(dead.retreatSignal, 240) },
  };
}

function parseQuestionSnapshot(raw: unknown): HandoutQuestionSnapshot {
  const o = object(raw);
  const kind = o.kind ?? 'short-answer';
  if (typeof kind !== 'string' || !validQuestionKinds.has(kind)) throw new Error('题目块类型无效。');
  const choices = Array.isArray(o.choices) ? o.choices.slice(0, 8).map(c => bounded(c, 240)) : undefined;
  const conceptId = optBounded(o.conceptId, 64);
  const masterFirst30s = parseMasterFirst30s(o.masterFirst30s);
  return {
    prompt: bounded(o.prompt, 4000, true),
    kind: kind as HandoutQuestionSnapshot['kind'],
    ...(choices?.length ? { choices } : {}),
    ...(conceptId ? { conceptId } : {}),
    ...(masterFirst30s ? { masterFirst30s } : {}),
  };
}

export function normalizeHandoutBlockDraft(raw: unknown, fallbackId: string, status: HandoutBlockStatus = 'unpresented'): HandoutBlock {
  const o = object(raw);
  if (typeof o.kind !== 'string' || !validKinds.has(o.kind)) throw new Error('讲义块类别无效。');
  const id = typeof o.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(o.id.trim()) ? o.id.trim() : fallbackId;
  const title = bounded(o.title, 180);
  if (o.kind === 'explanation') {
    const conceptId = optBounded(o.conceptId, 64);
    return { id, kind: 'explanation', title, markdown: bounded(o.markdown, 8000, true), ...(conceptId ? { conceptId } : {}), status };
  }
  if (o.kind === 'question') {
    const snapshot = parseQuestionSnapshot(o.snapshot ?? o);
    const refRaw = optionalRecord(o.questionRef) ?? {};
    const source =
      typeof refRaw.source === 'string' && validSources.has(refRaw.source) ? (refRaw.source as HandoutQuestionRef['source']) : 'inline';
    const qId = isNonEmptyStr(refRaw.id) ? idField(refRaw.id) : factId(stableId('handout-question', id, snapshot.prompt.slice(0, 64)));
    const qRev = isPositiveRevision(refRaw.rev) ? refRaw.rev : (1 as Revision);
    const gkRaw = optionalRecord(o.gradingKey);
    const [expected, explanation] = [optBounded(gkRaw?.expected, 1000, true), optBounded(gkRaw?.explanation, 4000, true)];
    return {
      id, kind: 'question', title, questionRef: { id: qId, rev: qRev, source }, snapshot, status,
      ...(expected || explanation ? { gradingKey: { ...(expected ? { expected } : {}), ...(explanation ? { explanation } : {}) } } : {}),
    };
  }
  const mountId = typeof o.mountId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(o.mountId) ? o.mountId : undefined;
  return { id, kind: 'artifact', title, view: assertSafeArtifactView(o.view), ...(mountId ? { mountId } : {}), status };
}

export function parseHandoutDocument(input: unknown): HandoutDocument {
  const raw = object(input);
  if (raw.version !== 2) throw new Error('讲义版本无效。');
  const rev = parseRev(raw.rev);
  if (!Array.isArray(raw.blocks) || !raw.blocks.length || raw.blocks.length > 32) throw new Error('讲义块列表无效。');
  const blocks = raw.blocks.map((entry, idx): HandoutBlock => {
    const o = object(entry);
    const status = o.status as HandoutBlockStatus;
    if (!validStatuses.has(status)) throw new Error('讲义块状态无效。');
    const base = normalizeHandoutBlockDraft(o, `blk-${idx + 1}`, status);
    const revFields = {
      ...(isPositiveRevision(o.frozenAtRev) ? { frozenAtRev: o.frozenAtRev } : {}),
      ...(isPositiveRevision(o.updatedByAiRev) ? { updatedByAiRev: o.updatedByAiRev } : {}),
    };
    if (base.kind === 'question') {
      const [subRaw, ansRaw] = [optionalRecord(o.submissionRef), optionalRecord(o.answerState)];
      return {
        ...base,
        ...revFields,
        ...(o.helpExposed === true ? { helpExposed: true } : {}),
        ...(subRaw ? { submissionRef: { id: idField(subRaw.id), rev: parseRev(subRaw.rev) } } : {}),
        ...(ansRaw
          ? {
              answerState: {
                answer: bounded(ansRaw.answer, 4000, true),
                submittedAt: bounded(ansRaw.submittedAt, 64),
                result: (['correct', 'incorrect', 'partial', 'self-check'].includes(String(ansRaw.result))
                  ? String(ansRaw.result)
                  : 'self-check') as HandoutQuestionAnswerState['result'],
                ...(typeof ansRaw.expected === 'string' ? { expected: bounded(ansRaw.expected, 1000, true) } : {}),
                ...(typeof ansRaw.explanation === 'string' ? { explanation: bounded(ansRaw.explanation, 4000, true) } : {}),
              },
            }
          : {}),
      };
    }
    const distilledToPageId = optBounded(o.distilledToPageId, 64);
    const bridgeState = base.kind === 'artifact' ? (optionalRecord(o.bridgeState) as JsonObject | undefined) : undefined;
    return { ...base, ...revFields, ...(distilledToPageId ? { distilledToPageId } : {}), ...(bridgeState ? { bridgeState } : {}) };
  });
  const archRaw = optionalRecord(raw.archivedSnapshot);
  const preparedByJobId = optBounded(raw.preparedByJobId, 80);
  return {
    version: 2,
    rev,
    blocks,
    ...(preparedByJobId ? { preparedByJobId } : {}),
    ...(archRaw ? { archivedSnapshot: { frozenAt: bounded(archRaw.frozenAt, 64), rev: parseRev(archRaw.rev) } } : {}),
  };
}

export const projectPublicHandout = (doc: HandoutDocument): HandoutDocument => ({
  ...doc,
  blocks: doc.blocks.map(block => {
    if (block.kind !== 'question') return block;
    const { gradingKey: _sealed, ...pub } = block;
    if (!pub.answerState && pub.snapshot.masterFirst30s) {
      const { masterFirst30s: _spoiler, ...snapshot } = pub.snapshot;
      return { ...pub, snapshot };
    }
    return pub;
  }),
});

export function buildHandoutFromDrafts(
  drafts: readonly unknown[],
  options: { readonly preparedByJobId?: string; readonly presentFirst?: boolean } = {},
): HandoutDocument {
  const blocks = drafts.slice(0, 24).map((draft, idx) => {
    const status: HandoutBlockStatus = options.presentFirst && idx === 0 ? 'presented' : 'unpresented';
    const blk = normalizeHandoutBlockDraft(draft, `blk-${idx + 1}`, status);
    return status === 'presented' ? { ...blk, frozenAtRev: 1 } : blk;
  });
  if (!blocks.length) throw new Error('活讲义至少需要一个讲义块。');
  return { version: 2, rev: 1, ...(options.preparedByJobId ? { preparedByJobId: options.preparedByJobId } : {}), blocks };
}

export function buildFallbackHandout(
  topic: string,
  steps?: readonly string[],
  plan?: StudyMethodPlanInstance,
  preparedByJobId?: string,
): HandoutDocument {
  const titles = steps?.length
    ? steps
    : plan?.steps.length
      ? plan.steps.map(s => s.title)
      : [`核心直觉：${topic}`, `关键例题与拆解：${topic}`, `独立检验：${topic}`];
  const drafts: HandoutBlockDraft[] = titles.slice(0, 8).map((title, idx) =>
    idx === titles.length - 1 && titles.length >= 2
      ? {
          id: `blk-${idx + 1}`,
          kind: 'question',
          title,
          snapshot: { prompt: `围绕「${topic}」：请用自己的话写出核心判定条件，并给出一个具体验证示例。`, kind: 'rubric' },
          gradingKey: { explanation: `核对要点：1) 核心条件准确完整；2) 举例能直接验证「${topic}」的关键边界。` },
        }
      : {
          id: `blk-${idx + 1}`,
          kind: 'explanation',
          title,
          markdown: `### ${title}\n\n本节围绕 **${topic}** 展开，先建立直觉画面，再对齐关键条件与常见误区。随时可在右侧向随堂 AI 讲师插话追问或调整后续讲义。`,
        },
  );
  return buildHandoutFromDrafts(drafts, { presentFirst: true, ...(preparedByJobId ? { preparedByJobId } : {}) });
}

function normalizeDraftStrict(raw: unknown, fallbackId: string, op: string): HandoutBlock {
  if (!optionalRecord(raw)) throw new ClassroomValidationError(`${op} 操作必须提供 block 对象。`);
  try {
    return normalizeHandoutBlockDraft(raw, fallbackId, 'unpresented');
  } catch (err) {
    if (err instanceof ClassroomValidationError || err instanceof ClassroomConflict) throw err;
    throw new ClassroomValidationError(err instanceof Error ? err.message : '讲义块数据无效。');
  }
}

function findBlockIndex(blocks: readonly HandoutBlock[], blockId: string, missingMessage: string): number {
  const idx = blocks.findIndex(b => b.id === blockId);
  if (idx < 0) throw new ClassroomConflict(missingMessage);
  return idx;
}

function editableBlock<K extends HandoutBlock['kind']>(
  doc: HandoutDocument,
  blockId: string,
  kind: K,
  messages: readonly [archived: string, missing: string, wrongKind: string],
): { idx: number; current: Extract<HandoutBlock, { kind: K }> } {
  if (doc.archivedSnapshot) throw new ClassroomConflict(messages[0]);
  const idx = findBlockIndex(doc.blocks, blockId, messages[1]);
  const current = doc.blocks[idx]!;
  if (current.kind !== kind) throw new ClassroomConflict(messages[2]);
  return { idx, current: current as Extract<HandoutBlock, { kind: K }> };
}

export function applyHandoutPatch(
  doc: HandoutDocument,
  ops: readonly HandoutPatchOp[],
  classroomStatus: 'active' | 'finished' | 'archived',
): { readonly handout: HandoutDocument; readonly changedBlockIds: readonly string[] } {
  if (classroomStatus !== 'active' || doc.archivedSnapshot) throw new ClassroomConflict('已结课或已归档的课堂讲义已冻结，不可再修改。');
  if (!Array.isArray(ops) || !ops.length || ops.length > 8) throw new ClassroomValidationError('讲义修订操作须为 1 到 8 项。');
  const nextRev = doc.rev + 1;
  const blocks: HandoutBlock[] = [...doc.blocks];
  const changed: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = optionalRecord(ops[i]);
    if (!op || typeof op.op !== 'string' || !validPatchOps.has(op.op))
      throw new ClassroomValidationError(`第 ${i + 1} 项讲义修订操作无效。`);
    if (op.op === 'insert') {
      if (op.afterBlockId !== undefined && !isNonEmptyStr(op.afterBlockId)) {
        throw new ClassroomValidationError('insert 操作的 afterBlockId 必须是非空字符串。');
      }
      const insertAt =
        op.afterBlockId === undefined ? blocks.length : findBlockIndex(blocks, op.afterBlockId, `找不到插入锚点块：${op.afterBlockId}`) + 1;
      if (blocks.slice(insertAt).some(b => b.status === 'presented' || b.status === 'answered')) {
        throw new ClassroomConflict('不能在已呈现或已作答的冻结块之前插入新块。');
      }
      if (blocks.length >= 32) throw new ClassroomConflict('讲义块数量已达上限。');
      const rawDraftId = optionalRecord(op.block)?.id;
      const draftId = isNonEmptyStr(rawDraftId) ? rawDraftId.trim() : undefined;
      const fallbackId = draftId && !blocks.some(b => b.id === draftId) ? draftId : `blk-r${nextRev}-${i + 1}`;
      const created: HandoutBlock = { ...normalizeDraftStrict(op.block, fallbackId, 'insert'), updatedByAiRev: nextRev };
      blocks.splice(insertAt, 0, created);
      changed.push(created.id);
      continue;
    }
    if (!isNonEmptyStr(op.targetBlockId)) throw new ClassroomValidationError(`${op.op} 操作必须提供有效的 targetBlockId。`);
    const idx = findBlockIndex(blocks, op.targetBlockId, `找不到目标讲义块：${op.targetBlockId}`);
    const target = blocks[idx]!;
    if (op.op === 'present') {
      if (target.status === 'presented' || target.status === 'answered') continue;
      if (target.status === 'skipped') throw new ClassroomConflict(`讲义块「${target.title}」已跳过，不可再标记呈现。`);
      blocks[idx] = { ...target, status: 'presented', frozenAtRev: nextRev };
      changed.push(target.id);
      continue;
    }
    if (target.status !== 'unpresented') throw new ClassroomConflict(`讲义块「${target.title}」已呈现或已作答，严格冻结不可修改。`);
    if (op.op === 'delete') {
      if (blocks.length <= 1) throw new ClassroomConflict('讲义至少保留一个块。');
      blocks.splice(idx, 1);
    } else if (op.op === 'skip') {
      blocks[idx] = { ...target, status: 'skipped', updatedByAiRev: nextRev };
    } else {
      const replacement = optionalRecord(op.block);
      blocks[idx] = {
        ...normalizeDraftStrict(replacement ? { ...replacement, id: target.id } : op.block, target.id, 'replace'),
        updatedByAiRev: nextRev,
      };
    }
    changed.push(target.id);
  }
  if (!changed.length) return { handout: doc, changedBlockIds: [] };
  return { handout: { ...doc, rev: nextRev, blocks }, changedBlockIds: changed };
}

export function presentHandoutBlock(
  doc: HandoutDocument,
  blockId: string,
  classroomStatus: 'active' | 'finished' | 'archived' = 'active',
): { readonly handout: HandoutDocument; readonly changed: boolean } {
  const res = applyHandoutPatch(doc, [{ op: 'present', targetBlockId: blockId }], classroomStatus);
  return { handout: res.handout, changed: res.changedBlockIds.length > 0 };
}

export function markHandoutQuestionHelpExposed(
  doc: HandoutDocument,
  blockId: string,
): { readonly handout: HandoutDocument; readonly changed: boolean } {
  if (doc.archivedSnapshot) return { handout: doc, changed: false };
  const idx = doc.blocks.findIndex(b => b.id === blockId);
  const current = idx >= 0 ? doc.blocks[idx] : undefined;
  if (!current || current.kind !== 'question' || current.status === 'answered' || current.helpExposed === true) {
    return { handout: doc, changed: false };
  }
  return { handout: replaceBlock(doc, idx, { ...current, helpExposed: true }), changed: true };
}

export const unansweredHandoutQuestions = (doc: HandoutDocument | undefined): readonly HandoutQuestionBlock[] =>
  (doc?.blocks ?? []).filter(
    (block): block is HandoutQuestionBlock => block.kind === 'question' && block.status !== 'answered' && block.status !== 'skipped',
  );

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
  const { idx, current } = editableBlock(doc, blockId, 'question', [
    '已归档课堂不可提交作答。', '找不到对应讲义题目块。', '目标讲义块不是题目块。',
  ]);
  if (current.status === 'answered') throw new ClassroomConflict('该题已作答并冻结。');
  const cleanAnswer = bounded(payload.answer, 4000, true);
  const expected = current.gradingKey?.expected;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '');
  const [actualNum, targetNum] = expected ? [numericAnswerRational(cleanAnswer), numericAnswerRational(expected)] : [null, null];
  const matched =
    actualNum !== null && targetNum !== null
      ? compareRationals(actualNum, targetNum) === 0
      : Boolean(expected && norm(cleanAnswer) === norm(expected));
  const result: HandoutQuestionAnswerState['result'] =
    current.snapshot.kind === 'rubric' || !expected ? 'self-check' : matched ? 'correct' : 'incorrect';
  const helpExposed = current.helpExposed === true || payload.helpExposed === true;
  const block: HandoutQuestionBlock = {
    ...current,
    status: 'answered',
    frozenAtRev: doc.rev + 1,
    submissionRef: payload.submissionRef,
    ...(helpExposed ? { helpExposed: true } : {}),
    answerState: {
      answer: cleanAnswer,
      result,
      ...(expected ? { expected } : {}),
      ...(current.gradingKey?.explanation ? { explanation: current.gradingKey.explanation } : {}),
      submittedAt: payload.submittedAt,
    },
  };
  return { handout: replaceBlock(doc, idx, block), block };
}

export function updateHandoutArtifactState(doc: HandoutDocument, blockId: string, patch: JsonObject): HandoutDocument {
  const { idx, current } = editableBlock(doc, blockId, 'artifact', [
    '已归档课堂的交互状态已冻结，不可修改。', '找不到对应交互讲义块。', '目标讲义块不是交互块。',
  ]);
  if (Buffer.byteLength(JSON.stringify(patch)) > 16_384) throw new ClassroomConflict('交互状态载荷过大。');
  return replaceBlock(doc, idx, {
    ...current,
    bridgeState: { ...(current.bridgeState ?? {}), ...patch },
    status: current.status === 'unpresented' ? 'presented' : current.status,
    frozenAtRev: current.frozenAtRev ?? doc.rev + 1,
  });
}

export function markHandoutBlockDistilled(doc: HandoutDocument, blockId: string, pageId: string): HandoutDocument {
  const idx = doc.archivedSnapshot ? -1 : doc.blocks.findIndex(b => b.id === blockId);
  const current = idx >= 0 ? doc.blocks[idx] : undefined;
  return !current || current.kind === 'question' ? doc : replaceBlock(doc, idx, { ...current, distilledToPageId: pageId });
}

export const freezeHandoutArchive = (doc: HandoutDocument, frozenAt: string): HandoutDocument =>
  doc.archivedSnapshot
    ? doc
    : {
        ...doc,
        blocks: doc.blocks.map(b =>
          b.status === 'presented' || b.status === 'answered' ? { ...b, frozenAtRev: b.frozenAtRev ?? doc.rev } : b,
        ),
        archivedSnapshot: { frozenAt, rev: doc.rev },
      };

export function handoutBlockToTextbookBlock(block: HandoutBlock): {
  readonly id: string;
  readonly parentId: null;
  readonly title: string;
  readonly body:
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'interaction'; readonly view: JsonObject; readonly bridgeState?: JsonObject };
} {
  const id = `cls_${block.id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 48)}`;
  if (block.kind === 'artifact') {
    const bridgeState = block.bridgeState && Object.keys(block.bridgeState).length > 0 ? block.bridgeState : undefined;
    const body = { kind: 'interaction' as const, view: assertSafeArtifactView(block.view), ...(bridgeState ? { bridgeState } : {}) };
    return { id, parentId: null, title: block.title, body };
  }
  if (block.kind === 'explanation') {
    return { id, parentId: null, title: block.title, body: { kind: 'text', text: `## ${block.title}\n\n${block.markdown}` } };
  }
  const parts = [`## ${block.title}`, `**例题**：${block.snapshot.prompt}`];
  if (block.answerState?.expected) parts.push(`**参考答案**：${block.answerState.expected}`);
  if (block.answerState?.explanation) parts.push(`**解析要点**：${block.answerState.explanation}`);
  return { id, parentId: null, title: block.title, body: { kind: 'text', text: parts.join('\n\n') } };
}

export function buildClassroomHelpExposure(params: {
  readonly classroomId: FactId;
  readonly classroomRev: Revision;
  readonly block: HandoutQuestionBlock;
}): HelpExposureEvent {
  const paperId = classroomPaperId(params.classroomId, params.block.id);
  const alsoAppliesTo = [
    { itemId: params.block.id },
    ...(params.block.questionRef.source === 'iqdb' ? [{ itemId: params.block.questionRef.id }] : []),
  ];
  return {
    kind: 'displayed',
    mount: {
      activityId: paperId,
      issuance: { id: params.classroomId, rev: params.classroomRev },
      item: { itemId: 'q1' },
    },
    alsoAppliesTo,
    content: { id: params.classroomId, rev: params.classroomRev },
    step: { kind: 'hint', order: 1 },
    learnerRequested: true,
  };
}

export function buildClassroomAttemptFact(params: {
  readonly classroomId: FactId;
  readonly topic: string;
  readonly block: HandoutQuestionBlock;
  readonly requestId: string;
  readonly helpExposed?: boolean;
}): Json {
  const { classroomId, topic, block, requestId } = params;
  const state = block.answerState;
  if (!state) throw new ClassroomConflict('题目尚未作答，无法生成提交记录。');
  const helpExposed = params.helpExposed === true || block.helpExposed === true;
  const expectedVal = state.expected?.trim() || state.answer.trim() || 'self-check';
  const req = /^[A-Za-z0-9_-]{8,100}$/.test(requestId) ? requestId : `cls_${stableId('cls-req', requestId)}`;
  const sourceRef =
    block.questionRef.source === 'iqdb' ? { sourceQuestionRef: { id: block.questionRef.id, rev: block.questionRef.rev } } : {};
  const selfCheck = helpExposed || state.result === 'self-check';
  const recordedResult: HandoutQuestionAnswerState['result'] = selfCheck ? 'self-check' : state.result;
  const baseExplanation = state.explanation?.trim() || null;
  const explanation = helpExposed
    ? [baseExplanation, '[随堂已受助 · 不计独立掌握]'].filter(Boolean).join('\n')
    : baseExplanation;
  return workbookAttempt({
    paperId: classroomPaperId(classroomId, block.id),
    requestId: req,
    submittedAt: state.submittedAt,
    gradingVersion: workbookGradingVersion,
    paper: {
      title: `${topic} · ${block.title}`.slice(0, 180),
      materialId: null,
      savedAt: state.submittedAt,
      questions: [{
        id: 'q1',
        kind: 'exact',
        prompt: block.snapshot.prompt,
        answers: [expectedVal],
        selfCheck,
        explanation,
        ...sourceRef,
      }],
    },
    answers: { q1: state.answer },
    feedback: [{
      questionId: 'q1',
      result: recordedResult,
      answer: state.answer,
      expected: { kind: 'exact', values: [expectedVal] },
      explanation,
    }],
  }) as unknown as Json;
}

export const syncHandoutSteps = (doc: HandoutDocument, lastTurnId: FactId) =>
  doc.blocks.map(b => ({
    id: b.id,
    title: b.title,
    status: b.status === 'unpresented' ? ('pending' as const) : b.status === 'skipped' ? ('skipped' as const) : ('presented' as const),
    ...(b.status === 'presented' || b.status === 'answered' ? { turnId: lastTurnId } : {}),
  }));

export function composeClassroomChatPrompt(
  doc: HandoutDocument | undefined,
  message: string,
  blockId?: string,
  options?: { readonly sealed?: boolean },
): string {
  const focused = blockId ? doc?.blocks.find(b => b.id === blockId) : undefined;
  const bridge =
    focused?.kind === 'artifact' && focused.bridgeState
      ? `，交互状态=${JSON.stringify(focused.bridgeState).slice(0, 280)}`
      : '';
  const blockCtx = focused ? `[当前聚焦讲义块 ${focused.id}（${focused.kind}/${focused.status}）《${focused.title}》${bridge}]\n` : '';
  const unpresented = doc?.blocks.filter(b => b.status === 'unpresented').map(b => `${b.id}:${b.title}`) ?? [];
  const unanswered = unansweredHandoutQuestions(doc);
  const focusedUnanswered = focused?.kind === 'question' && focused.status !== 'answered' && focused.status !== 'skipped';
  const spoilerGuard =
    (options?.sealed || focusedUnanswered) && unanswered.length > 0
      ? `[防剧透护栏：未作答题目块（${unanswered.map(b => `${b.id}:${b.title}`).join('、')}）提交前严禁给出最终答案、数值结果或完整解答，仅可做审题引导]\n`
      : '';
  return `${blockCtx}${spoilerGuard}${unpresented.length ? `[可原地改写的未呈现块：${unpresented.join('、')}]\n` : ''}${message}`.slice(0, 4000);
}
