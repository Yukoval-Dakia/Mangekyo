import { factId, stableId, type FactId, type Json, type JsonObject, type Revision } from '@mangekyo/kernel';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import { numericAnswerRational } from '@mangekyo/module-content/views/parse';
import { parseTextbookBlockBody, type TextbookBlockBody } from '@mangekyo/module-content/views/textbook-page';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import type { HelpExposureEvent } from './help-exposure-values.ts';
import { factIdParser, int32Revision, isUlid, isNonEmptyString, isPositiveRevision, optionalRecord, textValue } from './validation.ts';
import { object } from './study-values.ts';

export class ClassroomConflict extends Error {
  readonly reason:
    | 'not_found'
    | 'access_revoked'
    | 'basis_stale'
    | 'evidence_not_opened'
    | 'limit_exceeded'
    | 'version_conflict';
  constructor(message: string, reason: ClassroomConflict['reason'] = 'version_conflict') {
    super(message);
    this.reason = reason;
  }
}
export class ClassroomValidationError extends Error {}

export type HandoutBlockStatus = 'unpresented' | 'presented' | 'answered' | 'skipped';
type HandoutMasterFirst30s = {
  readonly problemEye: string; readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
};
export type HandoutQuestionSnapshot = {
  readonly prompt: string; readonly kind: 'choice' | 'short-answer' | 'rubric';
  readonly choices?: readonly string[]; readonly conceptIds?: readonly string[];
  readonly conceptId?: string; readonly masterFirst30s?: HandoutMasterFirst30s;
};
type HandoutQuestionGradingKey = { readonly expected?: string; readonly explanation?: string };
export type HandoutQuestionAnswerState = {
  readonly answer: string; readonly result: 'correct' | 'incorrect' | 'partial' | 'self-check';
  readonly expected?: string; readonly explanation?: string; readonly submittedAt: string;
};
type HandoutQuestionRef = { readonly id: FactId; readonly rev: Revision; readonly source: 'iqdb' | 'work' | 'inline' };
type HandoutBlockBase = {
  readonly readingState?: 'visible' | 'advanced';
  readonly id: string; readonly title: string; readonly status: HandoutBlockStatus;
  readonly teachBack?: string;
  readonly frozenAtRev?: number; readonly updatedByAiRev?: number;
};
export type HandoutQuestionBlock = HandoutBlockBase & {
  readonly kind: 'question'; readonly questionRef: HandoutQuestionRef; readonly snapshot: HandoutQuestionSnapshot;
  readonly gradingKey?: HandoutQuestionGradingKey; readonly submissionRef?: { readonly id: FactId; readonly rev: Revision };
  readonly answerState?: HandoutQuestionAnswerState; readonly helpExposed?: boolean;
};
type HandoutDiagram = Extract<TextbookBlockBody, { kind: 'mkx' }>;
export type HandoutBlock =
  | (HandoutBlockBase & HandoutDiagram & { readonly distilledToPageId?: string })
  | (HandoutBlockBase & { readonly kind: 'explanation'; readonly markdown: string; readonly conceptId?: string; readonly distilledToPageId?: string })
  | HandoutQuestionBlock
  | (HandoutBlockBase & {
      readonly kind: 'artifact'; readonly view: JsonObject; readonly mountId?: string;
      readonly bridgeState?: JsonObject; readonly distilledToPageId?: string;
    });
type HandoutBlockDraft =
  | (HandoutDiagram & { readonly id?: string; readonly teachBack?: string })
  | {
      readonly id?: string; readonly kind: 'explanation'; readonly title: string; readonly markdown: string;
      readonly conceptId?: string; readonly teachBack?: string;
    }
  | {
      readonly id?: string; readonly kind: 'question'; readonly title: string;
      readonly questionRef?: Partial<HandoutQuestionRef>; readonly snapshot: HandoutQuestionSnapshot; readonly gradingKey?: HandoutQuestionGradingKey;
    }
  | { readonly id?: string; readonly kind: 'artifact'; readonly title: string; readonly view: JsonObject; readonly mountId?: string };
export type HandoutBankQuestionRef = {
  readonly id: string;
  readonly rev: number;
  readonly source?: 'iqdb' | 'work' | 'inline';
};
export type HandoutPatchOp =
  | {
      readonly op: 'insert';
      readonly afterBlockId?: string;
      readonly block?: HandoutBlockDraft;
      readonly questionRef?: HandoutBankQuestionRef;
    }
  | {
      readonly op: 'replace';
      readonly targetBlockId: string;
      readonly block?: HandoutBlockDraft;
      readonly questionRef?: HandoutBankQuestionRef;
    }
  | { readonly op: 'move'; readonly targetBlockId: string; readonly afterBlockId?: string }
  | { readonly op: 'reorder'; readonly blockIds: readonly string[] }
  | { readonly op: 'delete' | 'skip'; readonly targetBlockId: string }
  | { readonly op: 'present'; readonly targetBlockId: string; readonly displayOnly?: boolean };
export type HandoutDocument = {
  readonly activeBlockId?: string;
  readonly reading?: HandoutReading;
  readonly source?: 'caller' | 'model' | 'fallback';
  readonly version: 2; readonly rev: number; readonly preparedByJobId?: string;
  readonly blocks: readonly HandoutBlock[]; readonly archivedSnapshot?: { readonly frozenAt: string; readonly rev: number };
};

// Keep positions on the teaching fact. Text is projected afresh under the
// original classroom authority. It is never duplicated into these receipts.
type Range = { readonly start: number; readonly end: number };
export type HandoutReading = {
  readonly ref: string; readonly rev: number; readonly totalChars: number;
  readonly parts: readonly Range[]; readonly quote: Range;
};

function handoutReading(input: unknown): HandoutReading {
  const raw = optionalRecord(input);
  if (!raw || typeof raw.totalChars !== 'number' || !Number.isSafeInteger(raw.totalChars) || raw.totalChars <= 3000 ||
      !Array.isArray(raw.parts) || raw.parts.length < 2 || raw.parts.length > 3) throw new Error('无效的原文阅读记录。');
  const totalChars = raw.totalChars;
  const range = (input: unknown) => {
    const r = optionalRecord(input);
    if (!r || typeof r.start !== 'number' || !Number.isSafeInteger(r.start) || typeof r.end !== 'number' ||
        !Number.isSafeInteger(r.end) || r.start < 0 || r.end > totalChars || r.start >= r.end) throw new Error('无效原文区间。');
    return { start: r.start, end: r.end };
  };
  const merged: Range[] = [];
  for (const part of raw.parts.map(range)) {
    const last = merged.at(-1);
    if (last && last.end === part.start) merged[merged.length - 1] = { start: last.start, end: part.end };
    else merged.push(part);
  }
  const quote = range(raw.quote);
  if (merged.some((part, i) => i > 0 && merged[i - 1]!.end > part.start) ||
      merged.reduce((n, p) => n + p.end - p.start, 0) > 3000 || quote.end - quote.start > 320 ||
      !merged.some(p => p.start <= quote.start && quote.end <= p.end)) throw new Error('无法核对原文位置。');
  return { ref: idField(raw.ref), rev: parseRev(raw.rev), totalChars, parts: merged, quote };
}

const idField = factIdParser(() => new Error('课堂讲义引用无效。'));
const validStatuses = new Set<HandoutBlockStatus>(['unpresented', 'presented', 'answered', 'skipped']);
const validKinds = new Set(['explanation', 'question', 'artifact', 'mkx']);
const validQuestionKinds = new Set(['choice', 'short-answer', 'rubric']);
const validSources = new Set(['iqdb', 'work', 'inline']);
const validPatchOps = new Set(['insert', 'replace', 'delete', 'skip', 'present', 'move', 'reorder']);
export const classroomPaperId = (classroomId: FactId, blockId: string): FactId => factId(stableId('classroom-paper', classroomId, blockId));
const bounded = (value: unknown, limit: number, preserveWhitespace = false): string =>
  textValue(value, () => new Error('讲义块文本无效。'), { limit, preserveWhitespace, storable: false });
const optBounded = (value: unknown, limit: number, preserveWhitespace = false): string | undefined =>
  isNonEmptyString(value) ? bounded(value, limit, preserveWhitespace) : undefined;
const parseRev = (value: unknown): Revision => int32Revision(value, () => new Error('讲义版本号无效。'));
const replaceBlock = (doc: HandoutDocument, idx: number, next: HandoutBlock): HandoutDocument => ({
  ...doc, rev: doc.rev + 1, blocks: doc.blocks.with(idx, next),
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

export function classroomConceptIds(o: Record<string, unknown>) {
  if (o.conceptIds === undefined) return isUlid(o.conceptId) ? { conceptIds: [o.conceptId] } : {};
  if (!Array.isArray(o.conceptIds) || o.conceptIds.length > 4 || !o.conceptIds.every(isUlid))
    throw new ClassroomValidationError('课堂概念标识无效。');
  return { conceptIds: [...new Set(o.conceptIds)] };
}

function parseQuestionSnapshot(raw: unknown): HandoutQuestionSnapshot {
  const o = object(raw);
  const kind = o.kind ?? 'short-answer';
  if (typeof kind !== 'string' || !validQuestionKinds.has(kind)) throw new Error('题目块类型无效。');
  if (Array.isArray(o.choices) && o.choices.length > 8) throw new ClassroomValidationError('每题最多 8 个选项。');
  const choices = Array.isArray(o.choices) ? o.choices.map(c => bounded(c, 240)) : undefined;
  const conceptId = optBounded(o.conceptId, 64);
  const masterFirst30s = parseMasterFirst30s(o.masterFirst30s);
  return {
    prompt: bounded(o.prompt, 4000, true), kind: kind as HandoutQuestionSnapshot['kind'],
    ...classroomConceptIds(o),
    ...(choices?.length ? { choices } : {}), ...(conceptId ? { conceptId } : {}), ...(masterFirst30s ? { masterFirst30s } : {}),
  };
}

export function normalizeHandoutBlockDraft(raw: unknown, fallbackId: string, status: HandoutBlockStatus = 'unpresented'): HandoutBlock {
  const block = parseHandoutBlock(raw, fallbackId, status);
  if (block.kind !== 'question' || block.snapshot.kind !== 'short-answer') return block;
  const expected = block.gradingKey?.expected;
  if (expected && numericAnswerRational(expected)) return block;
  return { ...block, snapshot: { ...block.snapshot, kind: 'rubric' } };
}

// Stored snapshots retain their original kind, including already presented short answers.
function parseHandoutBlock(raw: unknown, fallbackId: string, status: HandoutBlockStatus): HandoutBlock {
  const o = object(raw);
  if (typeof o.kind !== 'string' || !validKinds.has(o.kind)) throw new Error('讲义块类别无效。');
  const id = typeof o.id === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(o.id.trim()) ? o.id.trim() : fallbackId;
  const oral = o.teachBack === undefined ? {} : { teachBack: bounded(o.teachBack, 360) };
  if (o.teachBack !== undefined && o.kind !== 'explanation' && o.kind !== 'mkx')
    throw new ClassroomValidationError('口头复述应附在讲解或图解旁，不能放进答题块。');
  if (o.kind === 'mkx') {
    const { id: _id, status: _status, teachBack: _oral, frozenAtRev, updatedByAiRev, distilledToPageId, readingState, ...body } = o;
    const diagram = parseTextbookBlockBody(body);
    if (diagram.kind !== 'mkx') throw new ClassroomValidationError('讲义图解格式无效。');
    return { ...diagram, ...oral, id, status, title: diagram.title ?? '互动图解' };
  }
  const title = bounded(o.title, 180);
  if (o.kind === 'explanation') {
    const conceptId = typeof o.conceptId === 'string' ? o.conceptId.trim() : undefined;
    return {
      id, kind: 'explanation', title, markdown: bounded(o.markdown, 8000, true), status, ...oral,
      ...(isUlid(conceptId) && { conceptId }),
    };
  }
  if (o.kind === 'question') {
    const snapshot = parseQuestionSnapshot(o.snapshot ?? o);
    const refRaw = optionalRecord(o.questionRef) ?? {};
    const source = typeof refRaw.source === 'string' && validSources.has(refRaw.source) ? (refRaw.source as HandoutQuestionRef['source']) : 'inline';
    const qId = isNonEmptyString(refRaw.id) ? idField(refRaw.id) : factId(stableId('handout-question', id, snapshot.prompt.slice(0, 64)));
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
    const base = parseHandoutBlock(o, `blk-${idx + 1}`, status);
    const revFields = {
      ...(isPositiveRevision(o.frozenAtRev) ? { frozenAtRev: o.frozenAtRev } : {}),
      ...(isPositiveRevision(o.updatedByAiRev) ? { updatedByAiRev: o.updatedByAiRev } : {}),
    };
    if (base.kind === 'question') {
      const [subRaw, ansRaw] = [optionalRecord(o.submissionRef), optionalRecord(o.answerState)];
      return {
        ...base, ...revFields,
        ...(o.helpExposed === true ? { helpExposed: true } : {}),
        ...(subRaw ? { submissionRef: { id: idField(subRaw.id), rev: parseRev(subRaw.rev) } } : {}),
        ...(ansRaw ? {
          answerState: {
            answer: bounded(ansRaw.answer, 4000, true), submittedAt: bounded(ansRaw.submittedAt, 64),
            result: (['correct', 'incorrect', 'partial', 'self-check'].includes(String(ansRaw.result)) ? String(ansRaw.result) : 'self-check') as HandoutQuestionAnswerState['result'],
            ...(typeof ansRaw.expected === 'string' ? { expected: bounded(ansRaw.expected, 1000, true) } : {}),
            ...(typeof ansRaw.explanation === 'string' ? { explanation: bounded(ansRaw.explanation, 4000, true) } : {}),
          },
        } : {}),
      };
    }
    const distilledToPageId = optBounded(o.distilledToPageId, 64);
    const bridgeState = base.kind === 'artifact' ? (optionalRecord(o.bridgeState) as JsonObject | undefined) : undefined;
    const readingState = o.readingState === 'visible' || o.readingState === 'advanced' ? o.readingState : undefined;
    return {
      ...base, ...revFields, ...(readingState && { readingState }),
      ...(distilledToPageId ? { distilledToPageId } : {}), ...(bridgeState ? { bridgeState } : {}),
    };
  });
  const archRaw = optionalRecord(raw.archivedSnapshot);
  const first = blocks[0];
  const legacyDraft = first?.kind === 'explanation' && (
    (first.title === '先对照原题自查' && first.markdown.startsWith('讲义暂时没准备好，可以先做一次自查。')) ||
    first.markdown.endsWith('先建立直觉画面，再对齐关键条件与常见误区。随时可在右侧向随堂 AI 讲师插话追问或调整后续讲义。')
  );
  const source = raw.source === 'model' || raw.source === 'caller' || raw.source === 'fallback'
    ? raw.source : legacyDraft ? 'fallback' : undefined;
  const preparedByJobId = optBounded(raw.preparedByJobId, 80);
  return {
    ...(typeof raw.activeBlockId === 'string' && { activeBlockId: raw.activeBlockId }),
    version: 2, rev, blocks, ...(source ? { source } : {}),
    ...(raw.reading !== undefined && { reading: handoutReading(raw.reading) }),
    ...(preparedByJobId ? { preparedByJobId } : {}),
    ...(archRaw ? { archivedSnapshot: { frozenAt: bounded(archRaw.frozenAt, 64), rev: parseRev(archRaw.rev) } } : {}),
  };
}

export function projectHandoutStatus(doc?: HandoutDocument) {
  const handoutDegraded = doc?.source === 'fallback';
  return {
    ...(doc?.source ? { handoutSource: doc.source } : {}),
    handoutDegraded, handoutReady: Boolean(doc?.blocks.length) && !handoutDegraded,
  };
}

export const projectPublicHandout = (doc: HandoutDocument): HandoutDocument => ({
  ...doc,
  blocks: doc.blocks.map(block => {
    if (block.kind !== 'question') return block;
    const { gradingKey: _sealed, ...pub } = block;
    if (pub.answerState || !pub.snapshot.masterFirst30s) return pub;
    const { masterFirst30s: _spoiler, ...snapshot } = pub.snapshot;
    return { ...pub, snapshot };
  }),
});

export function buildHandoutFromDrafts(
  drafts: readonly unknown[],
  options: { readonly preparedByJobId?: string; readonly presentFirst?: boolean; readonly source?: HandoutDocument['source'] } = {},
): HandoutDocument {
  if (drafts.length > 24) throw new ClassroomValidationError('活讲义超过 24 个块。');
  const blocks = drafts.map((draft, idx) => {
    const status: HandoutBlockStatus = options.presentFirst && idx === 0 ? 'presented' : 'unpresented';
    const blk = normalizeHandoutBlockDraft(draft, `blk-${idx + 1}`, status);
    return status === 'presented' ? { ...blk, frozenAtRev: 1 } : blk;
  });
  if (!blocks.length) throw new Error('活讲义至少需要一个讲义块。');
  if (new Set(blocks.map(b => b.id)).size !== blocks.length) throw new ClassroomValidationError('讲义块标识重复。');
  return {
    version: 2, rev: 1, blocks, ...(options.source ? { source: options.source } : {}),
    ...(options.preparedByJobId ? { preparedByJobId: options.preparedByJobId } : {}),
  };
}

export function buildFallbackHandout(
  topic: string, steps?: readonly string[], plan?: StudyMethodPlanInstance, preparedByJobId?: string,
): HandoutDocument {
  const titles = steps?.length
    ? steps
    : plan?.steps.length ? plan.steps.map(s => s.title) : [`核心直觉：${topic}`, `关键例题与拆解：${topic}`, `独立检验：${topic}`];
  const drafts: HandoutBlockDraft[] = titles.slice(0, 8).map((title, idx) =>
    idx === titles.length - 1 && titles.length >= 2
      ? {
          id: `blk-${idx + 1}`, kind: 'question', title,
          snapshot: { prompt: `围绕「${topic}」：请用自己的话写出核心判定条件，并给出一个具体验证示例。`, kind: 'rubric' },
          gradingKey: { explanation: `核对要点：1) 核心条件准确完整；2) 举例能直接验证「${topic}」的关键边界。` },
        }
      : {
          id: `blk-${idx + 1}`, kind: 'explanation', title,
          markdown: `### ${title}\n\n本节围绕 **${topic}** 展开，先建立直觉画面，再对齐关键条件与常见误区。随时可在右侧向随堂 AI 讲师插话追问或调整后续讲义。`,
        },
  );
  return buildHandoutFromDrafts(drafts, { presentFirst: true, source: 'fallback', ...(preparedByJobId ? { preparedByJobId } : {}) });
}

export const unansweredHandoutQuestions = (doc: HandoutDocument | undefined): readonly HandoutQuestionBlock[] =>
  (doc?.blocks ?? []).filter((block): block is HandoutQuestionBlock => block.kind === 'question' && block.status !== 'answered' && block.status !== 'skipped');

export function handoutBlockToTextbookBlock(classroomId: FactId, block: HandoutBlock): {
  readonly id: string; readonly parentId: null; readonly title: string;
  readonly body:
    | HandoutDiagram
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'interaction'; readonly view: JsonObject; readonly bridgeState?: JsonObject };
} {
  // The fixed-width classroom ID and the full local ID fit the 128-character key, outside legacy cls_*.
  const id = `cls.${classroomId}.${block.id}`;
  if (block.kind === 'mkx') {
    const { title, source, fallback } = block;
    return { id, parentId: null, title, body: { kind: 'mkx', title, source, fallback } };
  }
  if (block.kind === 'artifact') {
    const bridgeState = block.bridgeState && Object.keys(block.bridgeState).length > 0 ? block.bridgeState : undefined;
    return { id, parentId: null, title: block.title, body: { kind: 'interaction' as const, view: assertSafeArtifactView(block.view), ...(bridgeState ? { bridgeState } : {}) } };
  }
  if (block.kind === 'explanation') return { id, parentId: null, title: block.title, body: { kind: 'text', text: `## ${block.title}\n\n${block.markdown}` } };
  const parts = [
    `## ${block.title}`, `**例题**：${block.snapshot.prompt}`,
    ...(block.answerState?.expected ? [`**参考答案**：${block.answerState.expected}`] : []),
    ...(block.answerState?.explanation ? [`**解析要点**：${block.answerState.explanation}`] : []),
  ];
  return { id, parentId: null, title: block.title, body: { kind: 'text', text: parts.join('\n\n') } };
}

export function buildClassroomHelpExposure(params: {
  readonly classroomId: FactId; readonly classroomRev: Revision; readonly block: HandoutQuestionBlock;
}): HelpExposureEvent {
  return {
    kind: 'displayed',
    mount: { activityId: classroomPaperId(params.classroomId, params.block.id), issuance: { id: params.classroomId, rev: params.classroomRev }, item: { itemId: 'q1' } },
    alsoAppliesTo: [{ itemId: params.block.id }, ...(params.block.questionRef.source === 'iqdb' ? [{ itemId: params.block.questionRef.id }] : [])],
    content: { id: params.classroomId, rev: params.classroomRev },
    step: { kind: 'hint', order: 1 }, learnerRequested: true,
  };
}

export function composeClassroomChatPrompt(
  doc: HandoutDocument | undefined, message: string, blockId?: string, options?: { readonly sealed?: boolean },
): string {
  const focused = blockId ? doc?.blocks.find(b => b.id === blockId) : undefined;
  const bridge = focused?.kind === 'artifact' && focused.bridgeState ? `，交互状态=${JSON.stringify(focused.bridgeState).slice(0, 280)}` : '';
  const blockCtx = focused ? `[当前聚焦讲义块 ${focused.id}（${focused.kind}/${focused.status}）《${focused.title}》${bridge}]\n` : '';
  const unpresented = doc?.blocks.filter(b => b.status === 'unpresented').map(b => `${b.id}:${b.title}`) ?? [];
  const unanswered = unansweredHandoutQuestions(doc);
  const focusedUnanswered = focused?.kind === 'question' && focused.status !== 'answered' && focused.status !== 'skipped';
  const spoilerGuard = (options?.sealed || focusedUnanswered) && unanswered.length > 0
    ? `[防剧透护栏：未作答题目块（${unanswered.map(b => `${b.id}:${b.title}`).join('、')}）提交前严禁给出最终答案、数值结果或完整解答，仅可做审题引导]\n`
    : '';
  return `${blockCtx}${spoilerGuard}${unpresented.length ? `[可原地改写的未呈现块：${unpresented.join('、')}]\n` : ''}${message}`.slice(0, 4000);
}
