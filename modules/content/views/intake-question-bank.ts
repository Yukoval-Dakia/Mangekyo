import {
  factId, isFactMemoryHeld, isFactUnavailable, stableId, type CommandId, type FactId, type FactSnapshot,
} from '@mangekyo/kernel';
import {
  AssetBasisError, assetType, checkSharedMaterialProvenance, isPurposeWidenedContinuation,
  parseAsset, questionAsset, sameJsonValue, type AssetBasis, type AssetReadContext,
} from './asset-contract.ts';
import {
  changedSource, checkIntakeAssetContinuation, openIntakeMaterial, openWidenedSource, rebindIntakeSources,
} from '../facts/question/intake-sources.ts';
import { getOrInit } from './content-guard.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { extractDisciplines } from './knowledge-graph-overview.ts';
import {
  conceptNameKey, contentStableId, knowledgeName, normalizeKnowledgeName, openKnowledgeEntity, openKnowledgeName,
} from './knowledge-entity.ts';
import {
  choice, compact, dedupeBy, fields, findFact, hasPurpose, isPlainObject, opt, record as object, revision, storable,
} from './parse.ts';
import { intakeDiagramSourceType, intakeStructure, validDiagram } from './question-public-capture.ts';
import { materialType } from './text-material.ts';

export const confirmIntakeQuestionsCommand = 'content.confirmIntakeQuestions';
export const refreshIntakeQuestionSourcesCommand = 'content.refreshIntakeQuestionSources';
export class IntakeQuestionConfirmConflict extends Error {}
export { assetType, materialType };
export const intakeConceptScope = 'intake-confirmed';

const answerStatuses = ['present', 'absent', 'unclear'] as const;
const redInkVerdicts = ['correct', 'wrong', 'partial', 'unclear', 'none'] as const;
type IntakeRead = AssetReadContext['read'];

const intakeId = (materialId: string) => factId(stableId('intake-document', materialId));

function intakeSubject(document: Record<string, unknown> | undefined) {
  const extraction = document?.extraction;
  const drafts = isPlainObject(extraction) ? extraction.drafts : undefined;
  const subject = isPlainObject(drafts) && typeof drafts.subject === 'string' ? drafts.subject.trim() : undefined;
  return subject || undefined;
}

export async function readIntakeDocument(read: IntakeRead, materialId: FactId) {
  const intake = await findFact(read, intakeId(materialId));
  const document = intake?.type === intakeDiagramSourceType && isPlainObject(intake.value) &&
    intake.value.materialId === materialId ? intake.value : undefined;
  return { intake, document, discipline: intakeSubject(document) };
}

// 早期拍卷只记录材料，交入回执直接记录原件。显式学科不能绕过任一原件的授权。
export function conceptIntakeIds(value: unknown) {
  const ids = new Set<FactId>();
  if (isPlainObject(value) && value.kind === 'concept' && Array.isArray(value.basis)) {
    for (const source of value.basis) {
      if (source.type === materialType) ids.add(intakeId(source.id));
      if (source.type === intakeDiagramSourceType) ids.add(source.id);
    }
  }
  return ids;
}

// null 表示见证不可用或学科冲突，只有完整核验后仍无学科时才返回 undefined。
export function conceptDiscipline(
  value: unknown, purpose: readonly string[], ids: ReadonlySet<FactId>,
  documents: ReadonlyMap<FactId, { data: unknown; purpose: readonly string[] }>,
) {
  const subjects = extractDisciplines(value);
  for (const id of ids) {
    const doc = documents.get(id);
    if (!doc || !purpose.every(p => hasPurpose(doc.purpose, p)) || !isPlainObject(doc.data) ||
        typeof doc.data.materialId !== 'string' || intakeId(doc.data.materialId) !== id ||
        !isPlainObject(doc.data.extraction)) return null;
    const subject = intakeSubject(doc.data);
    if (subject) subjects.push(subject);
  }
  return new Set(subjects.map(normalizeKnowledgeName)).size > 1 ? null : subjects[0];
}

export const intakeQuestionId = (materialId: FactId, draftId: string, partId?: string): Promise<FactId> =>
  contentStableId('content.intakeQuestion', materialId, draftId, ...(partId === undefined ? [] : [partId]));
// 微卷只继承初始确认题及其纯授权、同源见证更新，不接收后来编辑的题面。
export async function checkOriginalIntakeQuestion(read: IntakeRead, current: FactSnapshot) {
  const first = await read.fact(current.ref.id, { mode: 'pinned', rev: revision(1) });
  await checkIntakeAssetContinuation(read, '0', first, current, current.value);
}
export const intakeConceptId = (name: string, confirmation?: CommandId): Promise<FactId> =>
  contentStableId('content.intakeConcept', 'concept', normalizeKnowledgeName(knowledgeName(name)),
    ...(confirmation ? [confirmation] : []));
export const intakeQuestionConceptEdgeId = (questionId: FactId, conceptId: FactId): Promise<FactId> =>
  contentStableId(knowledgeEdgeType, 'targets_concept', questionId, conceptId);
export const intakePartEdgeId = (child: FactId, parent: FactId) => contentStableId(knowledgeEdgeType, 'part_of', child, parent);
export const intakeSharedId = (materialId: FactId, rev: number, shared: string) =>
  contentStableId('content.intakeSharedMaterial', materialId, String(rev), shared);

// 历史卷不重新认领后来增加的边。使用证据时逐项复核冻结见证与当前读取用途。
export async function currentIntakeBasis(
  reader: IntakeRead, basis: readonly AssetBasis[], held?: ReadonlySet<string>,
) {
  const checked = new Set<FactId>();
  const read: IntakeRead = {
    async fact(id, options) {
      if (!checked.has(id) && (held?.has(id) ?? await isFactMemoryHeld(reader, id))) throw new AssetBasisError();
      checked.add(id);
      return reader.fact(id, options);
    },
  };
  try {
    const witnesses = [...basis];
    for (const [index, w] of basis.entries()) {
      const current = await read.fact(w.id, { mode: 'following' });
      if (current.type !== w.type) return false;
      if (current.ref.rev === w.rev && current.accessEpoch === w.epoch) continue;
      if (current.type !== assetType) return false;
      const asset = parseAsset(current.value);
      const pinned = await read.fact(w.id, { mode: 'pinned', rev: w.rev });
      if (asset.kind === 'question') {
        if (!await isPurposeWidenedContinuation(read, pinned, w.epoch)) return false;
        continue;
      }
      // 仅延续同一授权代次、相邻且只增加合并指针的概念，并重新打开整条重定向链。
      if (asset.kind !== 'concept' || !asset.merged_into || current.ref.rev !== w.rev + 1 ||
          current.accessEpoch !== w.epoch || !sameJsonValue(parseAsset(pinned.value), { ...asset, merged_into: null }))
        return false;
      await openKnowledgeEntity(read, w.id);
      witnesses[index] = { ...w, rev: current.ref.rev };
    }
    await checkSharedMaterialProvenance(read, witnesses);
    return true;
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof AssetBasisError) return false;
    throw error;
  }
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
  const [source, document, ...extra] = parent.basis ?? [];
  if (source?.type !== materialType || !parent.blocks.some(({ body }) =>
    body.kind === 'reference' && body.role === 'citation' && body.target.anchor.kind === 'whole' &&
    body.target.type === source.type && body.target.fact.learner === question.ref.learner &&
    body.target.fact.id === source.id && body.target.fact.rev === source.rev)) return;
  if (parent.promptBlockId !== reference.anchor.blockId || extra.length ||
      !materialSources.some(material => sameJsonValue(material, source))) throw changedSource();
  const material = await openIntakeMaterial(read, source);
  const sources = new Map([[source.id, material]]);
  if (document) {
    if (document.type !== intakeDiagramSourceType || !asset.basis?.some(w => sameJsonValue(w, document))) throw changedSource();
    sources.set(document.id, await openWidenedSource(read, document, intakeDiagramSourceType));
  }
  const current = await read.fact(parentId, { mode: 'following' });
  await checkIntakeAssetContinuation(read, witness.epoch, pinned, current, rebindIntakeSources(parent, sources));
  return { parent: current, material, parentWitness: witness, materialWitness: source };
}

export type ConfirmIntakeQuestionsItem = {
  readonly clarificationConfirmed?: boolean;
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
    fields(item, 'draftId', 'title', 'stem', 'options', 'questionId', 'conceptTags', 'sharedMaterial',
      'parts', 'confirmedAnswer', 'expectedReferenceRev', 'clarificationConfirmed');
    if (item.clarificationConfirmed !== undefined && typeof item.clarificationConfirmed !== 'boolean') {
      throw new Error('题面复核标记无效。');
    }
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
      ...compact({ clarificationConfirmed: item.clarificationConfirmed }),
      ...compact({ options, conceptTags, confirmedAnswer, expectedReferenceRev, questionId: opt(item.questionId, v => factId(text(v, '题目标识', 26))) }),
    };
  });
  if (new Set(parsed.map(i => i.draftId)).size !== parsed.length) throw new Error('草案标识不能重复。');
  return {
    confirmedByLearner: true as const, materialId: factId(text(row.materialId, '材料标识', 26)), expectedMaterialRev, items: parsed,
    ...compact({ expectedIntakeRev: opt(row.expectedIntakeRev, revision), purpose, linkConcepts: row.linkConcepts }),
  };
}

export function distinctChoices(multiple: boolean, options: readonly unknown[]) {
  if (options.length < 2 || options.length > 60) return null;
  if (!options.every((o): o is { label: string; text: string } =>
    isPlainObject(o) && storable(o.label) && storable(o.text))) return null;
  const labels = options.map(o => o.label.normalize('NFKC').trim().toUpperCase());
  const texts = options.map(o => o.text.normalize('NFKC').trim());
  if (labels.some(l => !l || l.length > 40 || /[,，、\s]/u.test(l)) || texts.some(t => !t) ||
      texts.some((text, index) => labels.some((label, i) => i !== index && label === text.toUpperCase())) ||
      new Set(labels).size !== options.length || new Set(texts).size !== options.length) return null;
  return { multiple, options: options.map((option, index) => ({ label: labels[index]!, text: option.text })) };
}

// 只认原件中的题型和作答结构。不能用请求里的答案、选项或复核勾选把图注升级成题。
export function answerableDraft(draft: Record<string, unknown>) {
  const { stem, options, parts } = draft;
  if (typeof stem !== 'string' || !stem.trim() || !Array.isArray(options)) return false;
  if (draft.kind !== undefined && draft.kind !== 'question') return false;
  const type = draft.questionType;
  if (typeof type !== 'string') return false;
  const choice = type === 'single_choice' || type === 'multiple_choice';
  const typed = ['fill_blank', 'short_answer', 'calculation', 'proof', 'code'].includes(type);
  if (!typed && !choice && type !== 'other') return false;
  const hasChoices = distinctChoices(type === 'multiple_choice', options) !== null;
  if (draft.diagramRequired || draft.diagramDescription || draft.diagramCropRef) {
    if (!validDiagram(draft.diagramCropRef) || typeof draft.diagramDescription !== 'string' ||
        !draft.diagramDescription.trim() || draft.diagramDescription === stem) return false;
    if (draft.diagramRequired && !draft.task && !(Array.isArray(parts) && parts.length)) return false;
  }
  if (choice || options.length) return hasChoices;
  if (Array.isArray(parts) && parts.length) return true;
  if (typeof draft.task === 'string' && draft.task.trim() && stem.includes(draft.task)) return true;
  // 旧版无 task 的明确作答题型仍可核对。含图或「其他」不能只凭非空文字判断。
  return typed && !draft.diagramCropRef && !draft.diagramDescription && draft.kind === undefined;
}

export function reviewIntakeDraft(
  draft: Record<string, unknown>, confirmed: boolean | undefined, expectedRev: number | undefined, intakeRev: number | undefined,
) {
  if (!answerableDraft(draft) || !Array.isArray(draft.unclearSegments)) {
    throw new IntakeQuestionConfirmConflict('缺少可作答的设问，请核对题面和选项。');
  }
  const unclear = draft.needsClarification === true || draft.unclearSegments.length > 0;
  if (unclear && (confirmed !== true || intakeRev === undefined || expectedRev !== intakeRev)) {
    throw new IntakeQuestionConfirmConflict('请逐题核对原卷中的模糊位置并确认。');
  }
  return unclear
    ? { intakeConfirmed: true, manualClarificationVerified: true } as const
    : { intakeConfirmed: true } as const;
}

function partIdentity(value: unknown) {
  const { partId, label, prompt } = object(value);
  return { partId, label, prompt };
}

export function intakeDraftReviews(intake: FactSnapshot | undefined, input: ConfirmIntakeQuestionsInput) {
  const document = intake?.value;
  if (intake?.type !== intakeDiagramSourceType || !isPlainObject(document) ||
      document.materialId !== input.materialId || !isPlainObject(document.extraction)) {
    throw new IntakeQuestionConfirmConflict('请重新打开拍卷原件。');
  }
  const { drafts } = document.extraction;
  const reviews = new Map<string, {
    intakeConfirmed: true;
    manualClarificationVerified?: true;
    intakeStructure?: ReturnType<typeof intakeStructure>;
  }>();
  // 普通文本材料可手工划题，没有视觉草稿的核对凭证。
  if (!drafts && document.requestedExtraction !== 'vision_llm' &&
      !input.items.some(item => item.clarificationConfirmed)) return reviews;
  if (!isPlainObject(drafts) || !Array.isArray(drafts.questions)) {
    throw new IntakeQuestionConfirmConflict('原件没有可核对的题卡。');
  }
  const byId = new Map(drafts.questions.filter(isPlainObject).map(draft => [draft.draftId, draft]));
  if (byId.size !== drafts.questions.length) throw new IntakeQuestionConfirmConflict('原件题卡标识冲突。');
  for (const item of input.items) {
    const draft = byId.get(item.draftId);
    if (!draft ||
        (draft.parts !== undefined && !Array.isArray(draft.parts)) ||
        draft.stem !== item.stem || !sameJsonValue(draft.options, item.options ?? []) ||
        !sameJsonValue(draft.sharedMaterial, item.sharedMaterial) ||
        !sameJsonValue(draft.parts?.map(partIdentity) ?? [], item.parts?.map(partIdentity) ?? [])) {
      throw new IntakeQuestionConfirmConflict('题面与原件不符，请重新核对。');
    }
    const review = reviewIntakeDraft(draft, item.clarificationConfirmed, input.expectedIntakeRev, intake.ref.rev);
    const corrections = Array.isArray(draft.corrections) && draft.corrections.length
      ? ['extraction', 'drafts', 'questions', String(drafts.questions.indexOf(draft)), 'corrections'] : undefined;
    const choices = item.options?.length ? item.options : undefined;
    reviews.set(item.draftId, choices || corrections ? {
      ...review,
      intakeStructure: intakeStructure({
        draftId: item.draftId, choices, multiple: draft.questionType === 'multiple_choice', corrections,
      }),
    } : review);
  }
  return reviews;
}

export function intakeQuestionFullPrompt(item: ConfirmIntakeQuestionsItem): string {
  const optionText = (item.options ?? []).map(o => (o.label ? `${o.label}. ${o.text}` : `- ${o.text}`)).join('\n');
  const prompt = optionText ? `${item.stem}\n${optionText}` : item.stem;
  if (!storable(prompt)) throw new Error('完整题干包含无效字符。');
  return prompt;
}

export type IntakeConceptMatch = FactId | { confirmationId: CommandId; claimName: boolean };
export type ReceiptConceptClaim = { claimName: boolean; discipline?: string };

export async function resolveIntakeConceptEntity(
  read: IntakeRead & { conceptMatches?: ReadonlyMap<string, IntakeConceptMatch> }, name: string,
) {
  const match = read.conceptMatches?.get(conceptNameKey(name));
  if (match && typeof match !== 'string') {
    return { id: await intakeConceptId(name, match.confirmationId), opened: undefined, ...match };
  }
  const named = match ? await openKnowledgeEntity(read, match) : await openKnowledgeName(read, 'concept', name);
  const id = named?.snapshot.ref.id ?? await intakeConceptId(name);
  const opened = named ?? (await findFact(read, id) ? await openKnowledgeEntity(read, id) : undefined);
  return { id: opened?.snapshot.ref.id ?? id, opened, claimName: true, confirmationId: undefined };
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
