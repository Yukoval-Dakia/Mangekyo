import { classifyKernelError, factId, type FactId, type FactSnapshot } from '@mangekyo/kernel';
import {
  AssetBasisError, assetBodyReference, isPurposeWidenedContinuation, parseAsset, questionAsset, sameJsonValue, strictlyWidens,
  type AssetBasis, type AssetReadContext, type QuestionAsset,
} from './asset-contract.ts';
import { getOrInit } from './content-guard.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { contentStableId, knowledgeName, normalizeKnowledgeName, openKnowledgeEntity, openKnowledgeName } from './knowledge-entity.ts';
import { choice, compact, dedupeBy, fields, findFact, opt, record as object, revision, storable } from './parse.ts';
import { intakeDiagramSourceType } from '../question-public-capture.ts';

export const confirmIntakeQuestionsCommand = 'content.confirmIntakeQuestions';
export const refreshIntakeQuestionSourcesCommand = 'content.refreshIntakeQuestionSources';
export class IntakeQuestionConfirmConflict extends Error {}
export const materialType = 'activity.textMaterial';
export const assetType = 'content.asset';
export const intakeConceptScope = 'intake-confirmed';

const answerStatuses = ['present', 'absent', 'unclear'] as const;
const redInkVerdicts = ['correct', 'wrong', 'partial', 'unclear', 'none'] as const;
const changedSource = () => new AssetBasisError('题目来源未授权教学用途或依据已变化。');
type IntakeRead = AssetReadContext['read'];

export const intakeQuestionId = (materialId: FactId, draftId: string, partId?: string): Promise<FactId> =>
  contentStableId('content.intakeQuestion', materialId, draftId, ...(partId === undefined ? [] : [partId]));
export const intakeConceptId = (name: string): Promise<FactId> =>
  contentStableId('content.intakeConcept', 'concept', normalizeKnowledgeName(knowledgeName(name)));
export const intakeQuestionConceptEdgeId = (questionId: FactId, conceptId: FactId): Promise<FactId> =>
  contentStableId(knowledgeEdgeType, 'targets_concept', questionId, conceptId);

async function openWidenedSource(read: IntakeRead, source: AssetBasis, expectedType: string, requireSameCurrentType = true) {
  const [pinned, current] = await Promise.all([read.fact(source.id, { mode: 'pinned', rev: source.rev }), read.fact(source.id, { mode: 'following' })]);
  if (pinned.type !== expectedType || (requireSameCurrentType && current.type !== expectedType)) throw changedSource();
  const changed = requireSameCurrentType ? current.ref.rev !== source.rev || current.accessEpoch !== source.epoch : current.accessEpoch !== source.epoch;
  if (changed && !(await isPurposeWidenedContinuation(read, pinned, source.epoch))) throw changedSource();
  return current;
}

export const openIntakeMaterial = (read: IntakeRead, source: AssetBasis) => openWidenedSource(read, source, materialType, true);

function rebindIntakeSources(asset: QuestionAsset, sources: ReadonlyMap<FactId, FactSnapshot>): QuestionAsset {
  const basis = (asset.basis ?? []).map(w => {
    const next = sources.get(w.id);
    return next ? { ...w, rev: next.ref.rev, epoch: next.accessEpoch } : w;
  });
  const blocks = asset.blocks.map(block => {
    const reference = assetBodyReference(block.body);
    const next = reference && sources.get(reference.fact.id);
    if (!next || reference.type !== next.type || reference.fact.learner !== next.ref.learner ||
        !asset.basis?.some(w => w.id === reference.fact.id && w.rev === reference.fact.rev && w.type === reference.type)) return block;
    const ref = { ...reference, fact: next.ref };
    return block.body.kind === 'reference' ? { ...block, body: { ...block.body, target: ref } }
      : block.body.kind === 'sharedMaterial' || block.body.kind === 'image' ? { ...block, body: { ...block.body, source: ref } } : block;
  });
  return { ...asset, basis, blocks };
}

export async function checkIntakeAssetContinuation(
  read: IntakeRead, expectedEpoch: string, pinned: FactSnapshot, current: FactSnapshot, rebound: unknown,
) {
  let previous = pinned;
  let epoch = BigInt(expectedEpoch);
  let refreshed = false;
  if (pinned.type !== assetType || current.type !== assetType || current.ref.rev - pinned.ref.rev > 16) throw changedSource();
  for (let rev = pinned.ref.rev + 1; rev <= current.ref.rev; rev++) {
    const next = rev === current.ref.rev ? current : await read.fact(pinned.ref.id, { mode: 'pinned', rev: rev as AssetBasis['rev'] });
    if (sameJsonValue(previous.value, next.value) && strictlyWidens(previous.purpose, next.purpose)) epoch += 1n;
    else if (!refreshed && sameJsonValue(previous.purpose, next.purpose) && !sameJsonValue(previous.value, next.value) && sameJsonValue(parseAsset(next.value), rebound)) refreshed = true;
    else throw changedSource();
    previous = next;
  }
  if (epoch !== BigInt(current.accessEpoch)) throw changedSource();
}

export async function intakeSharedParentSources(read: IntakeRead, question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const materialSources = asset.basis?.filter(source => source.type === materialType) ?? [];
  const parents = asset.blocks.flatMap(({ body }) => (body.kind === 'sharedMaterial' && body.source.type === assetType ? [body.source] : []));
  const [reference] = parents;
  if (!materialSources.length || parents.length !== 1 || !reference || reference.anchor.kind !== 'block') return;
  if (reference.fact.learner !== question.ref.learner) throw changedSource();
  const parentId = reference.fact.id;
  const witness = asset.basis?.find(s => s.id === parentId && s.rev === reference.fact.rev && s.type === assetType);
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

export async function refreshIntakeQuestionSources(read: IntakeRead, question: FactSnapshot) {
  const asset = questionAsset(question.value);
  const shared = await intakeSharedParentSources(read, question);
  const sources = new Map<FactId, FactSnapshot>();
  if (shared) {
    sources.set(shared.parent.ref.id, shared.parent);
    sources.set(shared.material.ref.id, shared.material);
  } else {
    for (const witness of asset.basis ?? []) if (witness.type === materialType) sources.set(witness.id, await openIntakeMaterial(read, witness));
  }
  for (const witness of asset.basis ?? []) {
    if (witness.type !== intakeDiagramSourceType) continue;
    const current = await openWidenedSource(read, witness, witness.type, false);
    if (current.accessEpoch !== witness.epoch) sources.set(witness.id, current);
  }
  const next = rebindIntakeSources(asset, sources);
  return sources.size && !sameJsonValue(asset, next) ? next : undefined;
}

export type ConfirmIntakeQuestionsItem = {
  readonly draftId: string; readonly title: string; readonly stem: string;
  readonly options?: readonly { readonly label: string; readonly text: string }[];
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly {
    readonly partId: string; readonly label: string; readonly prompt: string;
    readonly studentAnswer?: ReturnType<typeof studentAnswer>; readonly redInk?: ReturnType<typeof redInk>;
  }[];
  readonly questionId?: FactId; readonly conceptTags?: readonly string[];
  readonly confirmedAnswer?: string; readonly expectedReferenceRev?: ReturnType<typeof revision>;
};
export type ConfirmIntakeQuestionsInput = {
  readonly confirmedByLearner: true; readonly materialId: FactId; readonly expectedMaterialRev: number;
  readonly expectedIntakeRev?: number; readonly purpose?: 'storage' | 'teaching';
  readonly linkConcepts?: boolean; readonly items: readonly ConfirmIntakeQuestionsItem[];
};
export type IntakeQuestionConfirmationSummary = {
  readonly questionIds: readonly FactId[]; readonly savedCount: number; readonly skippedCount: number;
  readonly conceptIds: readonly FactId[]; readonly createdConceptCount: number; readonly linkedEdgeCount: number;
};

const text = (input: unknown, label: string, limit: number, allowEmpty = false): string => {
  if (!storable(input) || (!allowEmpty && !input.trim()) || input.length > limit) throw new Error(`${label}无效。`);
  return input.trim();
};

function option(input: unknown) {
  const row = object(input);
  if (Object.keys(row).length !== 2) throw new Error('题目选项字段无效。');
  return { label: text(row.label, '选项字母', 40, true), text: text(row.text, '选项内容', 4_000) };
}

function parseConceptTags(input: unknown): readonly string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 6) throw new Error('单题知识点标签数量超过上限。');
  return dedupeBy(input.map(raw => {
    const cleaned = knowledgeName(text(raw, '知识点标签', 120));
    if (normalizeKnowledgeName(cleaned).length > 240) throw new Error('知识点标签无效。');
    return cleaned;
  }), normalizeKnowledgeName, true);
}

function studentAnswer(input: unknown) {
  const { status, text: answer, note } = object(input);
  const validStatus = choice(status, answerStatuses, '小题作答状态无效。');
  return { status: validStatus, text: validStatus === 'present' ? text(answer, '小题作答', 8_000) : null, ...compact({ note: opt(note, v => text(v, '作答备注', 500)) }) };
}

function redInk(input: unknown) {
  const { verdict, marks, correction, score } = object(input);
  const validVerdict = choice(verdict, redInkVerdicts, '小题批改状态无效。');
  if (!Array.isArray(marks) || marks.length > 12) throw new Error('小题批改标记无效。');
  return {
    verdict: validVerdict, marks: marks.map(m => text(m, '小题批改标记', 500)),
    correction: correction === null ? null : text(correction, '小题订正', 8_000),
    score: score === null ? null : text(score, '小题分数', 40),
  };
}

function complexFields(item: Record<string, unknown>) {
  const shared = opt(item.sharedMaterial, object);
  if (shared) fields(shared, 'id', 'title', 'text');
  if (item.parts !== undefined && (!Array.isArray(item.parts) || item.parts.length > 20)) throw new Error('小题数量无效。');
  const parsed = item.parts?.map(value => {
    const part = object(value);
    fields(part, 'partId', 'label', 'prompt', 'studentAnswer', 'redInk');
    return {
      partId: text(part.partId, '小题标识', 80), label: text(part.label, '小题题号', 40), prompt: text(part.prompt, '小题题干', 20_000),
      ...compact({ studentAnswer: opt(part.studentAnswer, studentAnswer), redInk: opt(part.redInk, redInk) }),
    };
  });
  if (parsed && new Set(parsed.map(p => p.partId)).size !== parsed.length) throw new Error('小题标识不能重复。');
  return compact({
    parts: parsed?.length ? parsed : undefined,
    sharedMaterial: shared ? {
      text: text(shared.text, '共用材料', 20_000),
      ...compact({ id: opt(shared.id, v => text(v, '材料标识', 80)), title: opt(shared.title, v => text(v, '材料标题', 240)) }),
    } : undefined,
  });
}

export function parseConfirmIntakeQuestions(input: unknown): ConfirmIntakeQuestionsInput {
  const row = object(input);
  fields(row, 'confirmedByLearner', 'materialId', 'expectedMaterialRev', 'expectedIntakeRev', 'purpose', 'linkConcepts', 'items');
  if (row.confirmedByLearner !== true) throw new Error('将拍卷题目加入正式题库需要学习者显式确认。');
  const expectedMaterialRev = row.expectedMaterialRev;
  if (typeof expectedMaterialRev !== 'number' || !Number.isSafeInteger(expectedMaterialRev) || expectedMaterialRev < 1) throw new Error('材料版本无效。');
  const purpose = opt(row.purpose, p => choice(p, ['storage', 'teaching'] as const, '题目用途无效。'));
  if (row.linkConcepts !== undefined && typeof row.linkConcepts !== 'boolean') throw new Error('是否关联知识图谱参数无效。');
  if (!Array.isArray(row.items) || !row.items.length || row.items.length > 60) throw new Error('需要确认 1 到 60 道拍卷题目。');
  const parsed = row.items.map(value => {
    const item = object(value);
    fields(item, 'draftId', 'title', 'stem', 'options', 'questionId', 'conceptTags', 'sharedMaterial', 'parts', 'confirmedAnswer', 'expectedReferenceRev');
    const options = item.options === undefined ? undefined : Array.isArray(item.options) && item.options.length <= 60 ? item.options.map(option) : null;
    if (options === null) throw new Error('题目选项数量无效。');
    const conceptTags = parseConceptTags(item.conceptTags);
    const confirmedAnswer = opt(item.confirmedAnswer, v => text(v, '独立参考答案', 500));
    const expectedReferenceRev = opt(item.expectedReferenceRev, revision);
    if (confirmedAnswer === undefined && expectedReferenceRev !== undefined) throw new Error('请填写新参考答案。');
    if (confirmedAnswer !== undefined && options?.length && !options.some(o => o.label.toUpperCase() === confirmedAnswer.normalize('NFKC').trim().toUpperCase())) throw new Error('参考答案须是题面上的选项字母。');
    if (confirmedAnswer !== undefined && (item.parts !== undefined || item.sharedMaterial !== undefined)) throw new Error('共用材料或组合题暂不支持登记单一参考答案。');
    return {
      draftId: text(item.draftId, '草案标识', 80), title: text(item.title, '题目标题', 240), stem: text(item.stem, '题干', 20_000),
      ...complexFields(item),
      ...compact({ options, conceptTags, confirmedAnswer, expectedReferenceRev, questionId: opt(item.questionId, v => factId(text(v, '题目标识', 26))) }),
    };
  });
  if (new Set(parsed.map(i => i.draftId)).size !== parsed.length) throw new Error('草案标识不能重复。');
  return {
    confirmedByLearner: true as const, materialId: factId(text(row.materialId, '材料标识', 26)), expectedMaterialRev, items: parsed,
    ...compact({ expectedIntakeRev: opt(row.expectedIntakeRev, revision), purpose, linkConcepts: row.linkConcepts }),
  };
}

export function parseBankConfirmRequest(materialId: string, value: Record<string, unknown>): ConfirmIntakeQuestionsInput {
  if (value.confirmedByLearner !== true) throw new Error('加入题库需要学习者显式确认。');
  return parseConfirmIntakeQuestions({
    confirmedByLearner: true, materialId, expectedMaterialRev: value.expectedMaterialRev, items: value.items,
    ...compact({ expectedIntakeRev: value.expectedIntakeRev, purpose: value.purpose, linkConcepts: value.linkConcepts }),
  });
}

export function classifyConfirmIntakeError(error: unknown, isUnavailable?: boolean): { readonly status: 404 | 409; readonly message: string } | null {
  const { kind } = classifyKernelError(error);
  if (isUnavailable ?? (kind === 'not_found' || kind === 'denied')) return { status: 404, message: '找不到这份拍卷材料。' };
  if (error instanceof IntakeQuestionConfirmConflict) return { status: 409, message: error.message };
  if (kind === 'revision_conflict' || kind === 'duplicate_command' || (error instanceof Error && error.message.startsWith('材料版本已变化'))) {
    return { status: 409, message: '拍卷题目或材料版本已变化，请重新核对。' };
  }
  return null;
}

export function intakeQuestionFullPrompt(item: ConfirmIntakeQuestionsItem): string {
  const optionText = (item.options ?? []).map(o => (o.label ? `${o.label}. ${o.text}` : `- ${o.text}`)).join('\n');
  const prompt = optionText ? `${item.stem}\n${optionText}` : item.stem;
  if (!storable(prompt)) throw new Error('完整题干包含无效字符。');
  return prompt;
}

export async function resolveIntakeConceptEntity(read: IntakeRead, name: string) {
  const named = await openKnowledgeName(read, 'concept', name);
  const id = named?.snapshot.ref.id ?? await intakeConceptId(name);
  const opened = named ?? (await findFact(read, id) ? await openKnowledgeEntity(read, id) : undefined);
  return { id: opened?.snapshot.ref.id ?? id, opened };
}

export async function summarizeIntakeQuestionConfirmation(
  read: IntakeRead, input: ConfirmIntakeQuestionsInput, wrote: readonly { readonly id: FactId }[],
): Promise<IntakeQuestionConfirmationSummary> {
  const wroteIds = new Set(wrote.map(ref => ref.id));
  const idsByItem = await Promise.all(input.items.map(item => Promise.all(item.parts?.length
    ? item.parts.map(part => intakeQuestionId(input.materialId, item.draftId, part.partId)) : [intakeQuestionId(input.materialId, item.draftId)])));
  const questionIds = idsByItem.flat();
  const savedCount = questionIds.filter(id => wroteIds.has(id)).length;
  const skippedCount = questionIds.length - savedCount;
  if (input.linkConcepts !== true) return { questionIds, savedCount, skippedCount, conceptIds: [], createdConceptCount: 0, linkedEdgeCount: 0 };
  const conceptIdByNormalized = new Map<string, Promise<FactId>>();
  const conceptIds = new Set<FactId>();
  const edgeIds = new Set<FactId>();
  for (const [index, item] of input.items.entries()) {
    for (const tag of item.conceptTags ?? []) {
      const conceptId = await getOrInit(conceptIdByNormalized, normalizeKnowledgeName(tag), () => resolveIntakeConceptEntity(read, tag).then(r => r.id));
      conceptIds.add(conceptId);
      for (const id of idsByItem[index]!) edgeIds.add(await intakeQuestionConceptEdgeId(id, conceptId));
    }
  }
  const conceptList = [...conceptIds];
  return {
    questionIds, savedCount, skippedCount, conceptIds: conceptList,
    createdConceptCount: conceptList.filter(id => wroteIds.has(id)).length,
    linkedEdgeCount: [...edgeIds].filter(id => wroteIds.has(id)).length,
  };
}
