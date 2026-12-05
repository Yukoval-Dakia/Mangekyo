import { classifyKernelError, FactNotFoundError, factId, type FactId, type FactSnapshot } from '@mangekyo/kernel';
import { fields, record as object, revision } from './parse.ts';
import {
  AssetBasisError, assetBodyReference, isPurposeWidenedContinuation, parseAsset, questionAsset, sameJsonValue, strictlyWidens,
  type AssetBasis, type AssetReadContext, type QuestionAsset,
} from './asset.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { intakeDiagramSourceType } from './question-public-capture.ts';
import {
  contentStableId,
  knowledgeName,
  normalizeKnowledgeName,
  openKnowledgeEntity,
  openKnowledgeName,
} from './knowledge-entity.ts';

export const confirmIntakeQuestionsCommand = 'content.confirmIntakeQuestions';
export const refreshIntakeQuestionSourcesCommand = 'content.refreshIntakeQuestionSources';
export class IntakeQuestionConfirmConflict extends Error {}
export const materialType = 'activity.textMaterial';
export const assetType = 'content.asset';
export const intakeConceptScope = 'intake-confirmed';
const maxConceptTagsPerQuestion = 6;
const conceptTagLimit = 120;

export async function intakeQuestionId(materialId: FactId, draftId: string, partId?: string): Promise<FactId> {
  return contentStableId('content.intakeQuestion', materialId, draftId, ...(partId === undefined ? [] : [partId]));
}

export async function intakeConceptId(name: string): Promise<FactId> {
  return contentStableId('content.intakeConcept', 'concept', normalizeKnowledgeName(knowledgeName(name)));
}

export async function intakeQuestionConceptEdgeId(questionId: FactId, conceptId: FactId): Promise<FactId> {
  return contentStableId(knowledgeEdgeType, 'targets_concept', questionId, conceptId);
}

const changedSource = () => new AssetBasisError('题目来源未授权教学用途或依据已变化。');

type IntakeRead = AssetReadContext['read'];

export async function openIntakeMaterial(read: IntakeRead, source: AssetBasis) {
  const pinned = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
  const current = await read.fact(source.id, { mode: 'following' });
  if (pinned.type !== materialType || current.type !== materialType) throw changedSource();
  if (current.ref.rev !== source.rev || current.accessEpoch !== source.epoch) {
    if (!(await isPurposeWidenedContinuation(read, pinned, source.epoch))) throw changedSource();
  }
  return current;
}

function rebindIntakeSources(asset: QuestionAsset, sources: ReadonlyMap<FactId, FactSnapshot>): QuestionAsset {
  const basis = (asset.basis ?? []).map(witness => {
    const next = sources.get(witness.id);
    return next ? { ...witness, rev: next.ref.rev, epoch: next.accessEpoch } : witness;
  });
  const blocks = asset.blocks.map(block => {
    const reference = assetBodyReference(block.body);
    const next = reference && sources.get(reference.fact.id);
    if (!next || reference.type !== next.type || reference.fact.learner !== next.ref.learner ||
        !asset.basis?.some(witness => witness.id === reference.fact.id &&
          witness.rev === reference.fact.rev && witness.type === reference.type)) return block;
    const ref = { ...reference, fact: next.ref };
    if (block.body.kind === 'reference') return { ...block, body: { ...block.body, target: ref } };
    if (block.body.kind === 'sharedMaterial' || block.body.kind === 'image') return { ...block, body: { ...block.body, source: ref } };
    return block;
  });
  return { ...asset, basis, blocks };
}

// A source-only correction may occur between pure purpose widenings.
export async function checkIntakeAssetContinuation(
  read: IntakeRead, expectedEpoch: string, pinned: FactSnapshot, current: FactSnapshot, rebound: unknown,
) {
  let previous = pinned;
  let epoch = BigInt(expectedEpoch);
  let refreshed = false;
  if (pinned.type !== assetType || current.type !== assetType || current.ref.rev - pinned.ref.rev > 16) throw changedSource();
  for (let rev = pinned.ref.rev + 1; rev <= current.ref.rev; rev++) {
    const next = rev === current.ref.rev ? current
      : await read.fact(pinned.ref.id, { mode: 'pinned', rev: rev as AssetBasis['rev'] });
    if (sameJsonValue(previous.value, next.value) && strictlyWidens(previous.purpose, next.purpose)) {
      epoch += 1n;
    } else if (!refreshed && sameJsonValue(previous.purpose, next.purpose) &&
        !sameJsonValue(previous.value, next.value) && sameJsonValue(parseAsset(next.value), rebound)) {
      refreshed = true;
    } else throw changedSource();
    previous = next;
  }
  if (epoch !== BigInt(current.accessEpoch)) throw changedSource();
}

/** Identify only the shared stem tied to the same fixed intake material as this child. */
export async function intakeSharedParentSources(read: IntakeRead, question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const materialSources = asset.basis?.filter(source => source.type === materialType) ?? [];
  const parents = asset.blocks.flatMap(({ body }) =>
    body.kind === 'sharedMaterial' && body.source.type === assetType ? [body.source] : []);
  if (!materialSources.length || !parents.length) return;
  const [reference] = parents;
  if (parents.length !== 1 || !reference || reference.anchor.kind !== 'block') return;
  if (reference.fact.learner !== question.ref.learner) throw changedSource();
  const parentId = reference.fact.id;
  const witness = asset.basis?.find(source => source.id === parentId && source.rev === reference.fact.rev && source.type === assetType);
  if (!witness || parentId === question.ref.id) throw changedSource();
  const pinned = await read.fact(parentId, { mode: 'pinned', rev: witness.rev });
  if (pinned.type !== assetType) throw changedSource();
  const parent = questionAsset(pinned.value);
  const [source] = parent.basis ?? [];
  if (source?.type !== materialType || !parent.blocks.some(({ body }) =>
    body.kind === 'reference' && body.role === 'citation' && body.target.anchor.kind === 'whole' &&
    body.target.type === source.type && body.target.fact.learner === question.ref.learner &&
    body.target.fact.id === source.id && body.target.fact.rev === source.rev)) return;
  if (parent.promptBlockId !== reference.anchor.blockId || parent.basis?.some(entry => entry.id !== source.id) ||
      !materialSources.some(material => sameJsonValue(material, source))) throw changedSource();
  const material = await openIntakeMaterial(read, source);
  const current = await read.fact(parentId, { mode: 'following' });
  await checkIntakeAssetContinuation(read, witness.epoch, pinned, current, rebindIntakeSources(parent, new Map([[source.id, material]])));
  return { parent: current, material };
}

/** Rebind fixed references after the sources have been granted teaching purpose. */
export async function refreshIntakeQuestionSources(read: IntakeRead, question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const shared = await intakeSharedParentSources(read, question);
  const sources = new Map<FactId, FactSnapshot>();
  if (shared) {
    sources.set(shared.parent.ref.id, shared.parent);
    sources.set(shared.material.ref.id, shared.material);
  } else {
    for (const witness of asset.basis ?? []) {
      if (witness.type === materialType) sources.set(witness.id, await openIntakeMaterial(read, witness));
    }
  }
  for (const witness of asset.basis ?? []) {
    if (witness.type !== intakeDiagramSourceType) continue;
    const pinned = await read.fact(witness.id, { mode: 'pinned', rev: witness.rev });
    const current = await read.fact(witness.id, { mode: 'following' });
    if (pinned.type !== witness.type || (current.accessEpoch !== witness.epoch &&
        !await isPurposeWidenedContinuation(read, pinned, witness.epoch))) throw changedSource();
    if (current.accessEpoch !== witness.epoch) sources.set(witness.id, current);
  }
  const next = rebindIntakeSources(asset, sources);
  return sources.size && !sameJsonValue(asset, next) ? next : undefined;
}

export type ConfirmIntakeQuestionsItem = {
  readonly draftId: string;
  readonly title: string;
  readonly stem: string;
  readonly options?: readonly { readonly label: string; readonly text: string }[];
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly { readonly partId: string; readonly label: string; readonly prompt: string;
    readonly studentAnswer?: ReturnType<typeof studentAnswer>; readonly redInk?: ReturnType<typeof redInk> }[];
  readonly questionId?: FactId;
  readonly conceptTags?: readonly string[];
  readonly confirmedAnswer?: string;
  readonly expectedReferenceRev?: ReturnType<typeof revision>;
};

export type ConfirmIntakeQuestionsInput = {
  readonly confirmedByLearner: true;
  readonly materialId: FactId;
  readonly expectedMaterialRev: number;
  readonly expectedIntakeRev?: number;
  readonly purpose?: 'storage' | 'teaching';
  readonly linkConcepts?: boolean;
  readonly items: readonly ConfirmIntakeQuestionsItem[];
};

export type IntakeQuestionConfirmationSummary = {
  readonly questionIds: readonly FactId[];
  readonly savedCount: number;
  readonly skippedCount: number;
  readonly conceptIds: readonly FactId[];
  readonly createdConceptCount: number;
  readonly linkedEdgeCount: number;
};

function text(input: unknown, label: string, limit: number, allowEmpty = false): string {
  if (typeof input !== 'string' || (!allowEmpty && !input.trim()) || input.length > limit || !input.isWellFormed() || input.includes('\u0000')) {
    throw new Error(`${label}无效。`);
  }
  return input.trim();
}

function option(input: unknown): { readonly label: string; readonly text: string } {
  const row = object(input);
  if (Object.keys(row).length !== 2) throw new Error('题目选项字段无效。');
  return { label: text(row.label, '选项字母', 40, true), text: text(row.text, '选项内容', 4_000) };
}

function parseConceptTags(input: unknown): readonly string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > maxConceptTagsPerQuestion) {
    throw new Error('单题知识点标签数量超过上限。');
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of input) {
    const cleaned = knowledgeName(text(raw, '知识点标签', conceptTagLimit));
    const key = normalizeKnowledgeName(cleaned);
    if (key.length > 240) throw new Error('知识点标签无效。');
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(cleaned);
  }
  return tags;
}

function studentAnswer(input: unknown) {
  const { status, text: answer, note } = object(input);
  if (status !== 'present' && status !== 'absent' && status !== 'unclear') throw new Error('小题作答状态无效。');
  return { status, text: status === 'present' ? text(answer, '小题作答', 8_000) : null,
    ...(note === undefined ? {} : { note: text(note, '作答备注', 500) }) };
}

function redInk(input: unknown) {
  const { verdict, marks, correction, score } = object(input);
  if (verdict !== 'correct' && verdict !== 'wrong' && verdict !== 'partial' && verdict !== 'unclear' && verdict !== 'none')
    throw new Error('小题批改状态无效。');
  if (!Array.isArray(marks) || marks.length > 12) throw new Error('小题批改标记无效。');
  return { verdict, marks: marks.map(mark => text(mark, '小题批改标记', 500)),
    correction: correction === null ? null : text(correction, '小题订正', 8_000),
    score: score === null ? null : text(score, '小题分数', 40) };
}

function complexFields(item: Record<string, unknown>) {
  const shared = item.sharedMaterial === undefined ? undefined : object(item.sharedMaterial);
  if (shared) fields(shared, 'id', 'title', 'text');
  const parts = item.parts;
  if (parts !== undefined && (!Array.isArray(parts) || parts.length > 20)) throw new Error('小题数量无效。');
  const parsed = parts?.map(value => {
    const part = object(value);
    fields(part, 'partId', 'label', 'prompt', 'studentAnswer', 'redInk');
    return { partId: text(part.partId, '小题标识', 80), label: text(part.label, '小题题号', 40), prompt: text(part.prompt, '小题题干', 20_000),
      ...(part.studentAnswer === undefined ? {} : { studentAnswer: studentAnswer(part.studentAnswer) }),
      ...(part.redInk === undefined ? {} : { redInk: redInk(part.redInk) }) };
  });
  if (parsed && new Set(parsed.map(part => part.partId)).size !== parsed.length) throw new Error('小题标识不能重复。');
  return { ...(parsed?.length ? { parts: parsed } : {}), ...(shared ? { sharedMaterial: {
    text: text(shared.text, '共用材料', 20_000),
    ...(shared.id === undefined ? {} : { id: text(shared.id, '材料标识', 80) }),
    ...(shared.title === undefined ? {} : { title: text(shared.title, '材料标题', 240) }),
  } } : {}) };
}

export function parseConfirmIntakeQuestions(input: unknown): ConfirmIntakeQuestionsInput {
  const row = object(input);
  fields(row, 'confirmedByLearner', 'materialId', 'expectedMaterialRev', 'expectedIntakeRev', 'purpose', 'linkConcepts', 'items');
  if (row.confirmedByLearner !== true) throw new Error('将拍卷题目加入正式题库需要学习者显式确认。');
  const expectedMaterialRev = row.expectedMaterialRev;
  if (typeof expectedMaterialRev !== 'number' || !Number.isSafeInteger(expectedMaterialRev) || expectedMaterialRev < 1) {
    throw new Error('材料版本无效。');
  }
  if (row.purpose !== undefined && row.purpose !== 'storage' && row.purpose !== 'teaching') {
    throw new Error('题目用途无效。');
  }
  if (row.linkConcepts !== undefined && typeof row.linkConcepts !== 'boolean') {
    throw new Error('是否关联知识图谱参数无效。');
  }
  const items = row.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > 60) throw new Error('需要确认 1 到 60 道拍卷题目。');
  const parsed = items.map(value => {
    const item = object(value);
    fields(item, 'draftId', 'title', 'stem', 'options', 'questionId', 'conceptTags', 'sharedMaterial', 'parts', 'confirmedAnswer', 'expectedReferenceRev');
    const options = item.options === undefined ? undefined
      : Array.isArray(item.options) && item.options.length <= 60 ? item.options.map(option) : null;
    if (options === null) throw new Error('题目选项数量无效。');
    const conceptTags = parseConceptTags(item.conceptTags);
    const confirmedAnswer = item.confirmedAnswer === undefined ? undefined : text(item.confirmedAnswer, '独立参考答案', 500);
    const expectedReferenceRev = item.expectedReferenceRev === undefined ? undefined : revision(item.expectedReferenceRev);
    if (confirmedAnswer === undefined && expectedReferenceRev !== undefined) throw new Error('请填写新参考答案。');
    if (confirmedAnswer !== undefined && options?.length && !options.some(option =>
      option.label.toUpperCase() === confirmedAnswer.normalize('NFKC').trim().toUpperCase()))
      throw new Error('参考答案须是题面上的选项字母。');
    if (confirmedAnswer !== undefined && (item.parts !== undefined || item.sharedMaterial !== undefined))
      throw new Error('共用材料或组合题暂不支持登记单一参考答案。');
    return {
      ...complexFields(item),
      draftId: text(item.draftId, '草案标识', 80),
      title: text(item.title, '题目标题', 240),
      stem: text(item.stem, '题干', 20_000),
      ...(options === undefined ? {} : { options }),
      ...(item.questionId === undefined ? {} : { questionId: factId(text(item.questionId, '题目标识', 26)) }),
      ...(conceptTags === undefined ? {} : { conceptTags }),
      ...(confirmedAnswer === undefined ? {} : { confirmedAnswer }),
      ...(expectedReferenceRev === undefined ? {} : { expectedReferenceRev }),
    };
  });
  if (new Set(parsed.map(item => item.draftId)).size !== parsed.length) throw new Error('草案标识不能重复。');
  return {
    confirmedByLearner: true,
    materialId: factId(text(row.materialId, '材料标识', 26)),
    expectedMaterialRev,
    ...(row.expectedIntakeRev === undefined ? {} : { expectedIntakeRev: revision(row.expectedIntakeRev) }),
    ...(row.purpose === undefined ? {} : { purpose: row.purpose }),
    ...(row.linkConcepts === undefined ? {} : { linkConcepts: row.linkConcepts }),
    items: parsed,
  };
}

export function parseBankConfirmRequest(materialId: string, value: Record<string, unknown>): ConfirmIntakeQuestionsInput {
  if (value.confirmedByLearner !== true) throw new Error('加入题库需要学习者显式确认。');
  return parseConfirmIntakeQuestions({
    confirmedByLearner: true, materialId, expectedMaterialRev: value.expectedMaterialRev, items: value.items,
    ...(value.expectedIntakeRev === undefined ? {} : { expectedIntakeRev: value.expectedIntakeRev }),
    ...(value.purpose === undefined ? {} : { purpose: value.purpose }),
    ...(value.linkConcepts === undefined ? {} : { linkConcepts: value.linkConcepts }),
  });
}

export function classifyConfirmIntakeError(error: unknown, isUnavailable?: boolean): { readonly status: 404 | 409; readonly message: string } | null {
  const { kind } = classifyKernelError(error);
  if (isUnavailable ?? (kind === 'not_found' || kind === 'denied')) return { status: 404, message: '找不到这份拍卷材料。' };
  if (error instanceof IntakeQuestionConfirmConflict) return { status: 409, message: error.message };
  if (kind === 'revision_conflict' || kind === 'duplicate_command' || (error instanceof Error && error.message.startsWith('材料版本已变化')))
    return { status: 409, message: '拍卷题目或材料版本已变化，请重新核对。' };
  return null;
}

export function intakeQuestionFullPrompt(item: ConfirmIntakeQuestionsItem): string {
  const options = item.options ?? [];
  const optionText = options.map(option => (option.label ? `${option.label}. ${option.text}` : `- ${option.text}`)).join('\n');
  const prompt = optionText ? `${item.stem}\n${optionText}` : item.stem;
  if (!prompt.isWellFormed() || prompt.includes('\u0000')) throw new Error('完整题干包含无效字符。');
  return prompt;
}

export async function summarizeIntakeQuestionConfirmation(
  read: AssetReadContext['read'],
  input: ConfirmIntakeQuestionsInput,
  wrote: readonly { readonly id: FactId }[],
): Promise<IntakeQuestionConfirmationSummary> {
  const wroteIds = new Set(wrote.map(ref => ref.id));
  const idsByItem = await Promise.all(input.items.map(item => Promise.all(item.parts?.length
    ? item.parts.map(part => intakeQuestionId(input.materialId, item.draftId, part.partId))
    : [intakeQuestionId(input.materialId, item.draftId)])));
  const questionIds = idsByItem.flat();
  const savedCount = questionIds.filter(id => wroteIds.has(id)).length;
  const skippedCount = questionIds.length - savedCount;
  if (input.linkConcepts !== true) {
    return { questionIds, savedCount, skippedCount, conceptIds: [], createdConceptCount: 0, linkedEdgeCount: 0 };
  }
  const conceptIdByNormalized = new Map<string, FactId>();
  const conceptIds: FactId[] = [];
  const seenConceptIds = new Set<FactId>();
  const edgeIds = new Set<FactId>();
  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;

    for (const tag of item.conceptTags ?? []) {
      const normalized = normalizeKnowledgeName(tag);
      let conceptId = conceptIdByNormalized.get(normalized);
      if (!conceptId) {
        const named = await openKnowledgeName(read, 'concept', tag);
        if (named) {
          conceptId = named.snapshot.ref.id;
        } else {
          const fallbackId = await intakeConceptId(tag);
          try {
            const opened = await openKnowledgeEntity(read, fallbackId);
            conceptId = opened.snapshot.ref.id;
          } catch (error) {
            if (!(error instanceof FactNotFoundError)) throw error;
            conceptId = fallbackId;
          }
        }
        conceptIdByNormalized.set(normalized, conceptId);
      }
      if (!seenConceptIds.has(conceptId)) {
        seenConceptIds.add(conceptId);
        conceptIds.push(conceptId);
      }
      for (const id of idsByItem[index]!) edgeIds.add(await intakeQuestionConceptEdgeId(id, conceptId));
    }
  }
  const createdConceptCount = conceptIds.filter(id => wroteIds.has(id)).length;
  const linkedEdgeCount = [...edgeIds].filter(id => wroteIds.has(id)).length;
  return { questionIds, savedCount, skippedCount, conceptIds, createdConceptCount, linkedEdgeCount };
}
