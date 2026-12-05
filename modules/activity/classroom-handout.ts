import {
  factId, normalizeArtifact, stableId, verifyArtifactSecurityAndBindings,
  type FactId, type Json, type JsonObject, type Revision,
} from '@mangekyo/kernel';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/facts/study-method-template';
import { factIdParser, textValue } from './validation.ts';
import { object } from './values.ts';
import { workbookAttempt, workbookGradingVersion } from './workbook-values.ts';
import { compareRationals, numericAnswerRational } from '@mangekyo/module-content/facts/parse';

export class ClassroomConflict extends Error {}
export class ClassroomValidationError extends Error {}

export type HandoutBlockStatus = 'unpresented' | 'presented' | 'answered' | 'skipped';

export type HandoutMasterFirst30s = {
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

export type HandoutQuestionGradingKey = {
  readonly expected?: string;
  readonly explanation?: string;
};

export type HandoutQuestionAnswerState = {
  readonly answer: string;
  readonly result: 'correct' | 'incorrect' | 'partial' | 'self-check';
  readonly expected?: string;
  readonly explanation?: string;
  readonly submittedAt: string;
};

export type HandoutQuestionRef = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly source: 'iqdb' | 'work' | 'inline';
};

export type HandoutExplanationBlock = {
  readonly id: string;
  readonly kind: 'explanation';
  readonly title: string;
  readonly markdown: string;
  readonly conceptId?: string;
  readonly status: HandoutBlockStatus;
  readonly frozenAtRev?: number;
  readonly distilledToPageId?: string;
  readonly updatedByAiRev?: number;
};

export type HandoutQuestionBlock = {
  readonly id: string;
  readonly kind: 'question';
  readonly title: string;
  readonly questionRef: HandoutQuestionRef;
  readonly snapshot: HandoutQuestionSnapshot;
  readonly gradingKey?: HandoutQuestionGradingKey;
  readonly submissionRef?: { readonly id: FactId; readonly rev: Revision };
  readonly answerState?: HandoutQuestionAnswerState;
  readonly helpExposed?: boolean;
  readonly status: HandoutBlockStatus;
  readonly frozenAtRev?: number;
  readonly updatedByAiRev?: number;
};

export type HandoutArtifactBlock = {
  readonly id: string;
  readonly kind: 'artifact';
  readonly title: string;
  readonly view: JsonObject;
  readonly mountId?: string;
  readonly bridgeState?: JsonObject;
  readonly status: HandoutBlockStatus;
  readonly frozenAtRev?: number;
  readonly distilledToPageId?: string;
  readonly updatedByAiRev?: number;
};

export type HandoutBlock = HandoutExplanationBlock | HandoutQuestionBlock | HandoutArtifactBlock;

export type HandoutBlockDraft =
  | {
      readonly id?: string;
      readonly kind: 'explanation';
      readonly title: string;
      readonly markdown: string;
      readonly conceptId?: string;
    }
  | {
      readonly id?: string;
      readonly kind: 'question';
      readonly title: string;
      readonly questionRef?: Partial<HandoutQuestionRef>;
      readonly snapshot: HandoutQuestionSnapshot;
      readonly gradingKey?: HandoutQuestionGradingKey;
    }
  | {
      readonly id?: string;
      readonly kind: 'artifact';
      readonly title: string;
      readonly view: JsonObject;
      readonly mountId?: string;
    };

export type HandoutPatchOp =
  | { readonly op: 'insert'; readonly afterBlockId?: string; readonly block: HandoutBlockDraft }
  | { readonly op: 'replace'; readonly targetBlockId: string; readonly block: HandoutBlockDraft }
  | { readonly op: 'delete'; readonly targetBlockId: string }
  | { readonly op: 'skip'; readonly targetBlockId: string };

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

function bounded(value: unknown, limit: number, preserveWhitespace = false): string {
  return textValue(value, () => new Error('讲义块文本无效。'), { limit, preserveWhitespace, storable: false });
}

function parseRev(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
    throw new Error('讲义版本号无效。');
  }
  return value as Revision;
}

const UNSAFE_ARTIFACT_RE = /\beval\s*\(|new\s+Function\b|<iframe\b|<object\b|<embed\b|<meta\b|javascript:/i;

export function assertSafeArtifactView(raw: unknown): JsonObject {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ClassroomValidationError('交互块视图必须是对象。');
  }
  const view = raw as JsonObject;
  const serialized = JSON.stringify(view);
  if (Buffer.byteLength(serialized) > 131_072) {
    throw new ClassroomValidationError('交互块体积超过 128 KB 上限。');
  }
  if (serialized.includes('"assessment_contract"')) {
    throw new ClassroomValidationError('交互块不得包含隐藏评分契约。');
  }
  if (UNSAFE_ARTIFACT_RE.test(serialized)) {
    throw new ClassroomValidationError('交互块包含不安全脚本或嵌入标签。');
  }
  const normalized = normalizeArtifact(view);
  if (!normalized.ok) {
    throw new ClassroomValidationError(normalized.error || '交互块结构不符合统一 GenUI 契约。');
  }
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
    temptingDeadEnd: {
      trap: bounded(dead.trap, 240),
      retreatSignal: bounded(dead.retreatSignal, 240),
    },
  };
}

function parseQuestionSnapshot(raw: unknown): HandoutQuestionSnapshot {
  const o = object(raw);
  const kind = o.kind === undefined ? 'short-answer' : o.kind;
  if (typeof kind !== 'string' || !validQuestionKinds.has(kind)) throw new Error('题目块类型无效。');
  const choices = Array.isArray(o.choices) ? o.choices.slice(0, 8).map(c => bounded(c, 240)) : undefined;
  const conceptId = typeof o.conceptId === 'string' && o.conceptId.trim() ? bounded(o.conceptId, 64) : undefined;
  const masterFirst30s = parseMasterFirst30s(o.masterFirst30s);
  return {
    prompt: bounded(o.prompt, 4000, true),
    kind: kind as HandoutQuestionSnapshot['kind'],
    ...(choices && choices.length ? { choices } : {}),
    ...(conceptId ? { conceptId } : {}),
    ...(masterFirst30s ? { masterFirst30s } : {}),
  };
}

export function normalizeHandoutBlockDraft(raw: unknown, fallbackId: string, status: HandoutBlockStatus = 'unpresented'): HandoutBlock {
  const o = object(raw);
  const kind = o.kind;
  if (typeof kind !== 'string' || !validKinds.has(kind)) throw new Error('讲义块类别无效。');
  const id = typeof o.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(o.id.trim()) ? o.id.trim() : fallbackId;
  const title = bounded(o.title, 180);
  if (kind === 'explanation') {
    const conceptId = typeof o.conceptId === 'string' && o.conceptId.trim() ? bounded(o.conceptId, 64) : undefined;
    return {
      id,
      kind: 'explanation',
      title,
      markdown: bounded(o.markdown, 8000, true),
      ...(conceptId ? { conceptId } : {}),
      status,
    };
  }
  if (kind === 'question') {
    const snapshot = parseQuestionSnapshot(o.snapshot ?? o);
    const refRaw = o.questionRef && typeof o.questionRef === 'object' ? (o.questionRef as Record<string, unknown>) : {};
    const source = typeof refRaw.source === 'string' && validSources.has(refRaw.source)
      ? (refRaw.source as HandoutQuestionRef['source'])
      : 'inline';
    const qId = typeof refRaw.id === 'string' && refRaw.id.trim()
      ? idField(refRaw.id)
      : factId(stableId('handout-question', id, snapshot.prompt.slice(0, 64)));
    const qRev = typeof refRaw.rev === 'number' && Number.isSafeInteger(refRaw.rev) && refRaw.rev >= 1
      ? (refRaw.rev as Revision)
      : (1 as Revision);
    const gkRaw = o.gradingKey && typeof o.gradingKey === 'object' ? (o.gradingKey as Record<string, unknown>) : undefined;
    const expected = typeof gkRaw?.expected === 'string' && gkRaw.expected.trim() ? bounded(gkRaw.expected, 1000, true) : undefined;
    const explanation = typeof gkRaw?.explanation === 'string' && gkRaw.explanation.trim() ? bounded(gkRaw.explanation, 4000, true) : undefined;
    return {
      id,
      kind: 'question',
      title,
      questionRef: { id: qId, rev: qRev, source },
      snapshot,
      ...(expected || explanation ? { gradingKey: { ...(expected ? { expected } : {}), ...(explanation ? { explanation } : {}) } } : {}),
      status,
    };
  }
  const view = assertSafeArtifactView(o.view);
  const mountId = typeof o.mountId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(o.mountId) ? o.mountId : undefined;
  return {
    id,
    kind: 'artifact',
    title,
    view,
    ...(mountId ? { mountId } : {}),
    status,
  };
}

export function parseHandoutDocument(input: unknown): HandoutDocument {
  const raw = object(input);
  if (raw.version !== 2) throw new Error('讲义版本无效。');
  const rev = parseRev(raw.rev);
  if (!Array.isArray(raw.blocks) || raw.blocks.length === 0 || raw.blocks.length > 32) {
    throw new Error('讲义块列表无效。');
  }
  const blocks = raw.blocks.map((entry, idx): HandoutBlock => {
    const o = object(entry);
    const status = o.status as HandoutBlockStatus;
    if (!validStatuses.has(status)) throw new Error('讲义块状态无效。');
    const base = normalizeHandoutBlockDraft(o, `blk-${idx + 1}`, status);
    const frozenAtRev = typeof o.frozenAtRev === 'number' && Number.isSafeInteger(o.frozenAtRev) && o.frozenAtRev >= 1 ? o.frozenAtRev : undefined;
    const updatedByAiRev = typeof o.updatedByAiRev === 'number' && Number.isSafeInteger(o.updatedByAiRev) && o.updatedByAiRev >= 1 ? o.updatedByAiRev : undefined;
    const distilledToPageId = typeof o.distilledToPageId === 'string' && o.distilledToPageId.trim() ? bounded(o.distilledToPageId, 64) : undefined;
    if (base.kind === 'question') {
      const subRaw = o.submissionRef && typeof o.submissionRef === 'object' ? (o.submissionRef as Record<string, unknown>) : undefined;
      const ansRaw = o.answerState && typeof o.answerState === 'object' ? (o.answerState as Record<string, unknown>) : undefined;
      return {
        ...base,
        ...(subRaw ? { submissionRef: { id: idField(subRaw.id), rev: parseRev(subRaw.rev) } } : {}),
        ...(ansRaw ? {
          answerState: {
            answer: bounded(ansRaw.answer, 4000, true),
            result: (['correct', 'incorrect', 'partial', 'self-check'].includes(String(ansRaw.result))
              ? String(ansRaw.result) : 'self-check') as HandoutQuestionAnswerState['result'],
            ...(typeof ansRaw.expected === 'string' ? { expected: bounded(ansRaw.expected, 1000, true) } : {}),
            ...(typeof ansRaw.explanation === 'string' ? { explanation: bounded(ansRaw.explanation, 4000, true) } : {}),
            submittedAt: bounded(ansRaw.submittedAt, 64),
          },
        } : {}),
        ...(o.helpExposed === true ? { helpExposed: true } : {}),
        ...(frozenAtRev ? { frozenAtRev } : {}),
        ...(updatedByAiRev ? { updatedByAiRev } : {}),
      };
    }
    if (base.kind === 'artifact') {
      const bridgeState = o.bridgeState && typeof o.bridgeState === 'object' && !Array.isArray(o.bridgeState)
        ? (o.bridgeState as JsonObject) : undefined;
      return {
        ...base,
        ...(bridgeState ? { bridgeState } : {}),
        ...(frozenAtRev ? { frozenAtRev } : {}),
        ...(distilledToPageId ? { distilledToPageId } : {}),
        ...(updatedByAiRev ? { updatedByAiRev } : {}),
      };
    }
    return {
      ...base,
      ...(frozenAtRev ? { frozenAtRev } : {}),
      ...(distilledToPageId ? { distilledToPageId } : {}),
      ...(updatedByAiRev ? { updatedByAiRev } : {}),
    };
  });
  const archRaw = raw.archivedSnapshot && typeof raw.archivedSnapshot === 'object'
    ? (raw.archivedSnapshot as Record<string, unknown>) : undefined;
  return {
    version: 2,
    rev,
    ...(typeof raw.preparedByJobId === 'string' && raw.preparedByJobId.trim() ? { preparedByJobId: bounded(raw.preparedByJobId, 80) } : {}),
    blocks,
    ...(archRaw ? { archivedSnapshot: { frozenAt: bounded(archRaw.frozenAt, 64), rev: parseRev(archRaw.rev) } } : {}),
  };
}

export function projectPublicHandout(doc: HandoutDocument): HandoutDocument {
  return {
    ...doc,
    blocks: doc.blocks.map(block => {
      if (block.kind !== 'question') return block;
      const { gradingKey: _sealed, ...pub } = block;
      if (!pub.answerState && pub.snapshot.masterFirst30s) {
        const { masterFirst30s: _spoiler, ...cleanSnap } = pub.snapshot;
        return { ...pub, snapshot: cleanSnap };
      }
      return pub;
    }),
  };
}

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
  return {
    version: 2,
    rev: 1,
    ...(options.preparedByJobId ? { preparedByJobId: options.preparedByJobId } : {}),
    blocks,
  };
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
  const drafts: HandoutBlockDraft[] = titles.slice(0, 8).map((title, idx) => {
    const isLast = idx === titles.length - 1 && titles.length >= 2;
    if (isLast) {
      return {
        id: `blk-${idx + 1}`,
        kind: 'question',
        title,
        snapshot: {
          prompt: `围绕「${topic}」：请用自己的话写出核心判定条件，并给出一个具体验证示例。`,
          kind: 'rubric',
        },
        gradingKey: {
          explanation: `核对要点：1) 核心条件准确完整；2) 举例能直接验证「${topic}」的关键边界。`,
        },
      };
    }
    return {
      id: `blk-${idx + 1}`,
      kind: 'explanation',
      title,
      markdown: `### ${title}\n\n本节围绕 **${topic}** 展开，先建立直觉画面，再对齐关键条件与常见误区。随时可在右侧向随堂 AI 讲师插话追问或调整后续讲义。`,
    };
  });
  return buildHandoutFromDrafts(drafts, { presentFirst: true, ...(preparedByJobId ? { preparedByJobId } : {}) });
}

const VALID_PATCH_OPS = new Set(['insert', 'replace', 'delete', 'skip']);

function normalizeDraftStrict(raw: unknown, fallbackId: string): HandoutBlock {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ClassroomValidationError('讲义修订操作缺少有效的 block 对象。');
  }
  try {
    return normalizeHandoutBlockDraft(raw, fallbackId, 'unpresented');
  } catch (err) {
    if (err instanceof ClassroomValidationError || err instanceof ClassroomConflict) throw err;
    throw new ClassroomValidationError(err instanceof Error ? err.message : '讲义块数据无效。');
  }
}

export function applyHandoutPatch(
  doc: HandoutDocument,
  ops: readonly HandoutPatchOp[],
  classroomStatus: 'active' | 'finished' | 'archived',
): { readonly handout: HandoutDocument; readonly changedBlockIds: readonly string[] } {
  if (classroomStatus !== 'active' || doc.archivedSnapshot) {
    throw new ClassroomConflict('已结课或已归档的课堂讲义已冻结，不可再修改。');
  }
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 8) {
    throw new ClassroomValidationError('讲义修订操作须为 1 到 8 项。');
  }
  const nextRev = doc.rev + 1;
  const blocks: HandoutBlock[] = [...doc.blocks];
  const changed: string[] = [];

  for (let i = 0; i < ops.length; i++) {
    const rawOp = ops[i] as unknown;
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
      throw new ClassroomValidationError(`第 ${i + 1} 项讲义修订操作必须是对象。`);
    }
    const op = rawOp as Record<string, unknown>;
    if (typeof op.op !== 'string' || !VALID_PATCH_OPS.has(op.op)) {
      throw new ClassroomValidationError(`第 ${i + 1} 项讲义修订操作类型无效。`);
    }
    if (op.op === 'insert') {
      if (op.afterBlockId !== undefined && (typeof op.afterBlockId !== 'string' || !op.afterBlockId.trim())) {
        throw new ClassroomValidationError('insert 操作的 afterBlockId 必须是非空字符串。');
      }
      const afterId = op.afterBlockId as string | undefined;
      const insertAt = afterId === undefined
        ? blocks.length
        : (() => {
            const idx = blocks.findIndex(b => b.id === afterId);
            if (idx < 0) throw new ClassroomConflict(`找不到插入锚点块：${afterId}`);
            return idx + 1;
          })();
      if (blocks.slice(insertAt).some(b => b.status === 'presented' || b.status === 'answered')) {
        throw new ClassroomConflict('不能在已呈现或已作答的冻结块之前插入新块。');
      }
      if (blocks.length >= 32) throw new ClassroomConflict('讲义块数量已达上限。');
      const blockDraft = op.block && typeof op.block === 'object' && !Array.isArray(op.block) ? (op.block as Record<string, unknown>) : null;
      if (!blockDraft) throw new ClassroomValidationError('insert 操作必须提供 block 对象。');
      const draftId = typeof blockDraft.id === 'string' && blockDraft.id.trim() ? blockDraft.id.trim() : undefined;
      const baseId = draftId && !blocks.some(b => b.id === draftId) ? draftId : `blk-r${nextRev}-${i + 1}`;
      const created: HandoutBlock = {
        ...normalizeDraftStrict(blockDraft, baseId),
        updatedByAiRev: nextRev,
      };
      blocks.splice(insertAt, 0, created);
      changed.push(created.id);
      continue;
    }
    if (typeof op.targetBlockId !== 'string' || !op.targetBlockId.trim()) {
      throw new ClassroomValidationError(`${op.op} 操作必须提供有效的 targetBlockId。`);
    }
    const idx = blocks.findIndex(b => b.id === op.targetBlockId);
    if (idx < 0) throw new ClassroomConflict(`找不到目标讲义块：${op.targetBlockId}`);
    const target = blocks[idx]!;
    if (target.status !== 'unpresented') {
      throw new ClassroomConflict(`讲义块「${target.title}」已呈现或已作答，严格冻结不可修改。`);
    }
    if (op.op === 'delete') {
      if (blocks.length <= 1) throw new ClassroomConflict('讲义至少保留一个块。');
      blocks.splice(idx, 1);
      changed.push(target.id);
    } else if (op.op === 'skip') {
      blocks[idx] = { ...target, status: 'skipped', updatedByAiRev: nextRev };
      changed.push(target.id);
    } else if (op.op === 'replace') {
      if (!op.block || typeof op.block !== 'object' || Array.isArray(op.block)) {
        throw new ClassroomValidationError('replace 操作必须提供 block 对象。');
      }
      blocks[idx] = {
        ...normalizeDraftStrict({ ...(op.block as Record<string, unknown>), id: target.id }, target.id),
        updatedByAiRev: nextRev,
      };
      changed.push(target.id);
    }
  }
  return { handout: { ...doc, rev: nextRev, blocks }, changedBlockIds: changed };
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
  if (doc.archivedSnapshot) throw new ClassroomConflict('已归档课堂不可提交作答。');
  const idx = doc.blocks.findIndex(b => b.id === blockId);
  if (idx < 0) throw new ClassroomConflict('找不到对应讲义题目块。');
  const current = doc.blocks[idx]!;
  if (current.kind !== 'question') throw new ClassroomConflict('目标讲义块不是题目块。');
  if (current.status === 'answered') throw new ClassroomConflict('该题已作答并冻结。');
  const cleanAnswer = bounded(payload.answer, 4000, true);
  const expected = current.gradingKey?.expected;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '');
  // MAN-32 × MAN-29 seam: when both sides parse as exact rationals, grade by exact
  // numeric equivalence (the MAN-29 numeric-equivalence evaluator semantics) so
  // '1/2' == '0.5' == '50%'; otherwise fall back to normalized exact text match.
  const numericMatch = (() => {
    if (!expected) return undefined;
    const actual = numericAnswerRational(cleanAnswer), target = numericAnswerRational(expected);
    if (actual === null || target === null) return undefined;
    return compareRationals(actual, target) === 0;
  })();
  const result: HandoutQuestionAnswerState['result'] =
    current.snapshot.kind === 'rubric' || !expected
      ? 'self-check'
      : (numericMatch ?? norm(cleanAnswer) === norm(expected))
        ? 'correct'
        : 'incorrect';
  const nextRev = doc.rev + 1;
  const updated: HandoutQuestionBlock = {
    ...current,
    status: 'answered',
    frozenAtRev: nextRev,
    submissionRef: payload.submissionRef,
    ...(payload.helpExposed ? { helpExposed: true } : {}),
    answerState: {
      answer: cleanAnswer,
      result,
      ...(expected ? { expected } : {}),
      ...(current.gradingKey?.explanation ? { explanation: current.gradingKey.explanation } : {}),
      submittedAt: payload.submittedAt,
    },
  };
  const blocks = [...doc.blocks];
  blocks[idx] = updated;
  return { handout: { ...doc, rev: nextRev, blocks }, block: updated };
}

export function updateHandoutArtifactState(
  doc: HandoutDocument,
  blockId: string,
  patch: JsonObject,
): HandoutDocument {
  if (doc.archivedSnapshot) throw new ClassroomConflict('已归档课堂的交互状态已冻结，不可修改。');
  const idx = doc.blocks.findIndex(b => b.id === blockId);
  if (idx < 0) throw new ClassroomConflict('找不到对应交互讲义块。');
  const current = doc.blocks[idx]!;
  if (current.kind !== 'artifact') throw new ClassroomConflict('目标讲义块不是交互块。');
  if (Buffer.byteLength(JSON.stringify(patch)) > 16_384) throw new ClassroomConflict('交互状态载荷过大。');
  const nextRev = doc.rev + 1;
  const blocks = [...doc.blocks];
  blocks[idx] = {
    ...current,
    bridgeState: { ...(current.bridgeState ?? {}), ...patch },
    status: current.status === 'unpresented' ? 'presented' : current.status,
    frozenAtRev: current.frozenAtRev ?? nextRev,
  };
  return { ...doc, rev: nextRev, blocks };
}

export function markHandoutBlockDistilled(doc: HandoutDocument, blockId: string, pageId: string): HandoutDocument {
  if (doc.archivedSnapshot) return doc;
  const idx = doc.blocks.findIndex(b => b.id === blockId);
  if (idx < 0) return doc;
  const current = doc.blocks[idx]!;
  if (current.kind === 'question') return doc;
  const blocks = [...doc.blocks];
  blocks[idx] = { ...current, distilledToPageId: pageId };
  return { ...doc, rev: doc.rev + 1, blocks };
}

export function freezeHandoutArchive(doc: HandoutDocument, frozenAt: string): HandoutDocument {
  if (doc.archivedSnapshot) return doc;
  return {
    ...doc,
    blocks: doc.blocks.map(b =>
      b.status === 'presented' || b.status === 'answered' ? { ...b, frozenAtRev: b.frozenAtRev ?? doc.rev } : b,
    ),
    archivedSnapshot: { frozenAt, rev: doc.rev },
  };
}

export function handoutBlockToTextbookBlock(
  block: HandoutBlock,
): {
  readonly id: string;
  readonly parentId: null;
  readonly title: string;
  readonly body: { readonly kind: 'text'; readonly text: string } | { readonly kind: 'interaction'; readonly view: JsonObject };
} {
  const id = `cls_${block.id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 48)}`;
  if (block.kind === 'artifact') {
    const view = assertSafeArtifactView(block.view);
    return { id, parentId: null, title: block.title, body: { kind: 'interaction', view } };
  }
  if (block.kind === 'explanation') {
    return { id, parentId: null, title: block.title, body: { kind: 'text', text: `## ${block.title}\n\n${block.markdown}` } };
  }
  const parts = [`## ${block.title}`, `**例题**：${block.snapshot.prompt}`];
  if (block.answerState?.expected) parts.push(`**参考答案**：${block.answerState.expected}`);
  if (block.answerState?.explanation) parts.push(`**解析要点**：${block.answerState.explanation}`);
  return { id, parentId: null, title: block.title, body: { kind: 'text', text: parts.join('\n\n') } };
}

export function buildClassroomAttemptFact(params: {
  readonly classroomId: FactId;
  readonly topic: string;
  readonly block: HandoutQuestionBlock;
  readonly requestId: string;
}): Json {
  const { classroomId, topic, block, requestId } = params;
  const state = block.answerState;
  if (!state) throw new ClassroomConflict('题目尚未作答，无法生成提交记录。');
  const selfCheck = state.result === 'self-check';
  const expectedVal = state.expected?.trim() || state.answer.trim() || 'self-check';
  const req = /^[A-Za-z0-9_-]{8,100}$/.test(requestId) ? requestId : `cls_${stableId('cls-req', requestId)}`;
  const sourceRef = block.questionRef.source === 'iqdb'
    ? { sourceQuestionRef: { id: block.questionRef.id, rev: block.questionRef.rev } }
    : {};
  const raw = {
    paperId: factId(stableId('classroom-paper', classroomId, block.id)),
    requestId: req,
    submittedAt: state.submittedAt,
    gradingVersion: workbookGradingVersion,
    paper: {
      title: `${topic} · ${block.title}`.slice(0, 180),
      materialId: null,
      savedAt: state.submittedAt,
      questions: [{
        id: 'q1',
        kind: 'exact' as const,
        prompt: block.snapshot.prompt,
        answers: [expectedVal],
        selfCheck,
        explanation: state.explanation ?? null,
        ...sourceRef,
      }],
    },
    answers: { q1: state.answer },
    feedback: [{
      questionId: 'q1',
      result: state.result,
      answer: state.answer,
      expected: { kind: 'exact' as const, values: [expectedVal] },
      explanation: state.explanation ?? null,
    }],
  };
  return workbookAttempt(raw) as unknown as Json;
}

export function syncHandoutSteps(doc: HandoutDocument, lastTurnId: FactId) {
  return doc.blocks.map(b => ({
    id: b.id,
    title: b.title,
    status: b.status === 'unpresented' ? ('pending' as const) : b.status === 'skipped' ? ('skipped' as const) : ('presented' as const),
    ...(b.status === 'presented' || b.status === 'answered' ? { turnId: lastTurnId } : {}),
  }));
}

export function composeClassroomChatPrompt(doc: HandoutDocument | undefined, message: string, blockId?: string): string {
  const focused = blockId ? doc?.blocks.find(b => b.id === blockId) : undefined;
  const blockCtx = focused
    ? `[当前聚焦讲义块 ${focused.id}（${focused.kind}/${focused.status}）《${focused.title}》${focused.kind === 'artifact' && focused.bridgeState ? `，交互状态=${JSON.stringify(focused.bridgeState).slice(0, 280)}` : ''}]\n`
    : '';
  const unpresented = doc?.blocks.filter(b => b.status === 'unpresented').map(b => `${b.id}:${b.title}`) ?? [];
  const outlineHint = unpresented.length ? `[可原地改写的未呈现块：${unpresented.join('、')}]\n` : '';
  return `${blockCtx}${outlineHint}${message}`.slice(0, 4000);
}
