import type { FactId, JsonObject, LearnerId, ManifestInput, Revision } from '@mangekyo/kernel';
import { submittedInputIds, validateInteractiveArtifactV1 } from '@mangekyo/presentation-runtime';
import { assetType, freezeQuestionAssessment, questionAsset } from './asset-contract.ts';
import { isExtendedQuestionEvaluator, validateExtendedQuestionCriterion } from './assessment.ts';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType, sourceUse } from './knowledge-edge.ts';
import { compact, dedupeBy, isPlainObject, opt, parseWireRef, ulidPattern } from './parse.ts';
import { parseQuestionMetaProposal, QuestionAuthoringError, type parseSaveQuestion } from './question-authoring.ts';
import { validateQuestionMetaReferences } from './question-state.ts';
import { parseQuestionDraft, patchAsset } from '../facts/question/draft.ts';
import type { parseSavePage } from './textbook-edits.ts';

export { assetType, isPlainObject };
export const ulidFactPattern = ulidPattern;
const wholeAnchor = { kind: 'whole' } as const;
export const workspaceQueryAllowedFields = [
  'query', 'kind', 'kinds', 'tags', 'since', 'submittedOn', 'exposureFilter',
  'related', 'cursor', 'conceptId', 'hops', 'direction', 'edgeKinds',
] as const;

export function projectWorkspacePreview<
  T extends { readonly id: string; readonly rev: number; readonly sourceRef: unknown; readonly title: string; readonly content: unknown },
>(source: T, anchorKind: string, wholePrompts?: string) {
  const { id, rev, sourceRef, title } = source;
  if (anchorKind === 'answer-slot') return { id, rev, sourceRef, title, content: null };
  if (anchorKind === 'question') return { id, rev, sourceRef, title, content: source.content };
  return wholePrompts === undefined ? source : { id, rev, sourceRef, title, content: wholePrompts };
}

type RelationRefLike = {
  readonly fact: { readonly id: string; readonly rev: number; readonly type: string };
  readonly anchor: { readonly kind: string; readonly blockId?: string };
  readonly textFact?: unknown;
};
export type RelationPickedItem<TWitness extends { readonly id: string; readonly rev: number; readonly epoch: string }> = {
  readonly ref: RelationRefLike;
  readonly witness: TWitness;
};

export function resolveOpenedRelationInputs<
  TWitness extends { readonly id: string; readonly rev: number; readonly epoch: string },
>(
  parsedInputs: readonly { readonly field: string; readonly ref: string | RelationRefLike | undefined }[],
  opened: ReadonlyMap<string, RelationPickedItem<TWitness>>,
  limit: number,
  modelBasis: readonly { readonly id: string; readonly rev: number; readonly epoch: string }[],
  hasVerification: boolean,
) {
  const failRetry = (code: 'invalid_args', field: string, message: string) =>
    ({ ok: false as const, code, field, message, retryKind: 'retry' as const });
  const failReopen = <C extends 'invalid_args' | 'version_conflict' | 'evidence_not_opened'>(
    code: C, field: string, message: string, reopenRefs: string,
  ) => ({ ok: false as const, code, field, message, retryKind: 'reopen' as const, reopenRefs });
  const picked: RelationPickedItem<TWitness>[] = [];
  const blockIds: (string | undefined)[] = [];
  for (const { field, ref } of parsedInputs) {
    const isEndpoint = field === 'from' || field === 'to';
    const isBlockAnchor = typeof ref !== 'string' && ref?.anchor.kind === 'block' &&
      typeof ref.anchor.blockId === 'string' && ref.anchor.blockId.length > 0;
    const validAnchor = typeof ref === 'string' || ref?.anchor.kind === 'whole' || (isEndpoint && isBlockAnchor);
    if (!ref || !validAnchor) {
      return failRetry(
        'invalid_args', field,
        isEndpoint ? '请传整份记录或块级锚点的 id 或固定 sourceRef。' : '请传整份记录的 id 或固定 sourceRef。',
      );
    }
    const id = typeof ref === 'string' ? ref : ref.fact.id;
    const versions = [...opened.values()].filter(item => item.ref.fact.id === id);
    const source = typeof ref === 'string' ? versions.at(-1) : opened.get(`${ref.fact.id}:${ref.fact.rev}`);
    const refMismatch =
      typeof ref !== 'string' &&
      (source?.ref.fact.type !== ref.fact.type ||
        JSON.stringify(source?.ref.textFact) !== JSON.stringify(ref.textFact));
    if (!source || refMismatch) {
      return versions.length
        ? failReopen('version_conflict', field, '引用版本与本轮打开的版本不符。', id)
        : failReopen(
            'evidence_not_opened', field, '请先打开本轮要引用的记录。',
            typeof ref === 'string' ? ref : JSON.stringify(ref),
          );
    }
    if (source.ref.textFact) {
      const reopen = JSON.stringify({ v: 1, fact: source.ref.textFact, anchor: wholeAnchor });
      return failReopen('invalid_args', field, '配对材料请把固定原件用作来源。', reopen);
    }
    if ((field === 'verification') !== (source.ref.fact.type === knowledgeEdgeEvidenceType)) {
      return failRetry('invalid_args', field, '核验证明只接受已打开的专用证明事实。');
    }
    const resolvedBlock = isEndpoint
      ? (isBlockAnchor ? ref.anchor.blockId
        : source.ref.anchor.kind === 'block' ? source.ref.anchor.blockId : undefined)
      : undefined;
    if (isEndpoint && isBlockAnchor && source.ref.anchor.kind === 'block' &&
        source.ref.anchor.blockId !== ref.anchor.blockId) {
      return failReopen(
        'evidence_not_opened', field, '请先打开本轮要引用的教材块。', JSON.stringify(ref),
      );
    }
    picked.push(source);
    blockIds.push(resolvedBlock);
  }
  const refs = [...new Set(picked.map(({ ref }) => ref.fact.id))].slice(0, limit);
  const uses = picked.map(({ witness: w }) => sourceUse({ id: w.id, rev: w.rev, accessEpoch: w.epoch }));
  const proof = hasVerification ? uses.pop()! : undefined;
  uses.push(...modelBasis.map(({ id, rev, epoch }) => sourceUse({ id, rev, accessEpoch: epoch })));
  return { ok: true as const, picked, blockIds, refs, uses, proof };
}

export const projectConfirmedRelationState = (
  fact: { readonly current_rev: number; readonly retracted_rev: number | null } | undefined,
  edgeId: string,
  undoToken: string,
) =>
  fact?.retracted_rev
    ? { status: 'withdrawn' as const }
    : fact?.current_rev === 1
      ? { status: 'saved' as const, rev: 1, ref: buildSavedEdgeRef(edgeId, 1), undo_token: undoToken }
      : { status: 'changed' as const };

export const extractAssessmentManifestFacts = (
  inputs: readonly ManifestInput[],
  attemptId: string,
  syntheticIds: ReadonlySet<string>,
): Extract<ManifestInput, { kind: 'fact' }>[] | null =>
  inputs.every((i): i is Extract<ManifestInput, { kind: 'fact' }> => i.kind === 'fact' && !syntheticIds.has(i.id))
    ? inputs.map(i => (i.id === attemptId ? { ...i, mode: 'following' as const } : i))
    : null;

export const findUnsupportedWorkspaceQueryFields = (args: Record<string, unknown>) =>
  Object.keys(args)
    .filter(k => !(workspaceQueryAllowedFields as readonly string[]).includes(k))
    .map(field => ({ field, reason: 'unsupported' as const, message: '此查询入口暂不支持该筛选。' }));

export const buildLearnerModelPayload = (observations: unknown, recentAttempts: unknown, goal: string | null, tasks: unknown) => ({
  id: 'learner',
  title: '学习者模型',
  observations,
  recentAttempts,
  goal,
  tasks,
  prerequisites: { tool: 'search_workspace', args: { hops: 2, direction: 'inbound', edgeKinds: ['prereq_of'] }, required: ['conceptId'] },
  note: '观察关联具体作答。按 id 打开依据，未观察到的能力保留未知。',
});

export function findUnopenedTextbookLink(
  references: readonly (string | { readonly fact: { readonly id: string; readonly rev: number; readonly type: string } })[],
  opened: ReadonlyMap<string, { readonly id: string; readonly rev: number; readonly type: string }>,
): string | null {
  const values = [...opened.values()];
  const missing = references.find(
    ref =>
      !values.some(
        w =>
          w.id === (typeof ref === 'string' ? ref : ref.fact.id) &&
          (typeof ref === 'string' || (w.rev === ref.fact.rev && w.type === ref.fact.type)),
      ),
  );
  return missing === undefined ? null : typeof missing === 'string' ? missing : missing.fact.id;
}

export function violatesTextbookBlockAnchor(base: unknown, parsed: ReturnType<typeof parseSavePage>): boolean {
  if (parsed.kind !== 'patch' || !isPlainObject(base) || !isPlainObject(base.anchor) || base.anchor.kind !== 'block') return false;
  const blockId = base.anchor.blockId;
  return parsed.edits.some(edit => (edit.kind === 'insert_after' ? edit.afterId : edit.blockId) !== blockId);
}

export const findTextbookPreviewFailure = (
  draft: boolean,
  items: readonly { readonly state: string; readonly reason?: string }[],
): string | null =>
  (draft && items.some(i => i.state === 'invalid')) || items.every(i => i.state === 'invalid')
    ? (items.find(i => i.state === 'invalid')?.reason ?? '教材修改无效。')
    : null;

type QuestionWitness = { readonly id: FactId; readonly rev: number; readonly epoch: string; readonly type: string };

function openedQuestionWitness(
  witnesses: readonly QuestionWitness[],
  ref: string,
  field: 'sources' | 'shared_materials',
  notOpened: string,
) {
  const wire = ulidFactPattern.test(ref) ? undefined : parseWireRef(ref);
  if (!ulidFactPattern.test(ref) && !wire) throw new QuestionAuthoringError('invalid_args', field, notOpened);
  const rawId = wire ? wire.fact.id : ref;
  const matches = witnesses.filter(w => w.id === rawId && (!wire || (w.rev === wire.fact.rev && w.type === wire.fact.type)));
  const witness = wire
    ? matches[0]
    : matches.reduce<QuestionWitness | undefined>((best, e) => (!best || e.rev > best.rev ? e : best), undefined);
  if (!witness) throw new QuestionAuthoringError('invalid_args', field, notOpened);
  return { witness, anchor: wire?.anchor };
}

function refBlocks(
  refs: readonly string[] | undefined,
  field: 'sources' | 'shared_materials',
  basis: readonly QuestionWitness[],
  learner: LearnerId | undefined,
) {
  if (refs === undefined) return undefined;
  if (learner === undefined) throw new QuestionAuthoringError('invalid_args', field, '带引用或共享材料的题目需要当前学习者标识。');
  const notOpened = field === 'sources' ? '题目引用的来源尚未在本轮打开。' : '共享材料尚未在本轮打开。';
  return refs.map((ref, i) => {
    const { witness, anchor } = openedQuestionWitness(basis, ref, field, notOpened);
    const target = {
      fact: { learner, id: witness.id, rev: witness.rev as Revision },
      type: witness.type,
      anchor: anchor === undefined ? wholeAnchor : anchor,
    };
    return field === 'sources'
      ? { id: `source-${i + 1}`, parentId: null, body: { kind: 'reference', role: 'citation', target } }
      : { id: `shared-material-${i + 1}`, parentId: null, body: { kind: 'sharedMaterial', source: target } };
  });
}

export function buildDraftQuestionAsset(
  parsed: Extract<ReturnType<typeof parseSaveQuestion>, { kind: 'create' }>,
  basis: readonly QuestionWitness[],
  options?: { readonly learner?: LearnerId },
) {
  const { prompt, title, interaction, mkx, sources, shared_materials, ...contract } = parsed.question;
  return questionAsset({
    kind: 'question',
    title,
    promptBlockId: 'prompt',
    ...contract,
    basis,
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } },
      ...(mkx ? [{ id: 'mkx', parentId: null, body: mkx }] : []),
      ...(interaction === undefined ? [] : [{ id: 'interaction', parentId: null, body: { kind: 'interaction', view: interaction } }]),
      ...(refBlocks(sources, 'sources', basis, options?.learner) ?? []),
      ...(refBlocks(shared_materials, 'shared_materials', basis, options?.learner) ?? []),
    ],
  });
}

export type WorkspaceQuestionDraftOptions = {
  readonly id: FactId;
  readonly learner?: LearnerId;
  readonly purpose?: 'storage' | 'teaching';
  readonly basis: readonly QuestionWitness[];
  readonly current?: unknown;
  readonly questionEpoch?: string;
  readonly expectedMetaRev?: Revision;
};

function factIdLike(ref: string): string {
  if (ulidFactPattern.test(ref)) return ref;
  const wire = parseWireRef(ref);
  if (wire) return wire.fact.id;
  try {
    const parsed = JSON.parse(ref) as { fact?: { id?: unknown } };
    if (typeof parsed?.fact?.id === 'string') return parsed.fact.id;
  } catch {
    /* bare ID or wire ref */
  }
  throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识无效。');
}

export function buildWorkspaceQuestionDraft(parsed: ReturnType<typeof parseSaveQuestion>, options: WorkspaceQuestionDraftOptions) {
  const { id, learner } = options;
  let question: ReturnType<typeof parseQuestionDraft> | undefined;
  let metaRev: number;
  if (parsed.kind === 'create') {
    question = parseQuestionDraft({
      id,
      asset: buildDraftQuestionAsset(parsed, options.basis, learner === undefined ? undefined : { learner }),
      ...compact({ purpose: options.purpose }),
    });
    metaRev = 1;
  } else {
    if (factIdLike(parsed.ref) !== id) throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识与本轮修订目标不一致。');
    metaRev = parsed.expected_rev;
    if (Object.keys(parsed.patch).length > 0) {
      const converted = compact({
        mkx: opt(parsed.patch.mkx, body => [{ id: 'mkx', parentId: null, body }]),
        interaction: opt(parsed.patch.interaction, view => [{ id: 'interaction', parentId: null, body: { kind: 'interaction', view } }]),
        sources: refBlocks(parsed.patch.sources, 'sources', options.basis, learner),
        shared_materials: refBlocks(parsed.patch.shared_materials, 'shared_materials', options.basis, learner),
      });
      question = parseQuestionDraft({
        id,
        expectedRev: parsed.expected_rev,
        patch: { ...parsed.patch, ...converted },
        basis: options.basis,
      });
      metaRev = parsed.expected_rev + 1;
    }
  }
  if (question) {
    const asset = question.expectedRev === undefined ? question.asset : patchAsset(questionAsset(options.current), question);
    const interaction = asset.blocks.find(b => b.body.kind === 'interaction')?.body;
    const mkx = asset.blocks.some(b => b.body.kind === 'mkx');
    if (mkx && interaction) throw new QuestionAuthoringError('invalid_args', 'mkx', '请只选择一种交互题面。');
    if (Boolean(asset.response_schema) !== Boolean(asset.assessment_contract) || (mkx && !asset.response_schema))
      throw new QuestionAuthoringError('invalid_args', 'response_schema', '作答位和评分标准须配套。');
    const frozen = asset.response_schema && freezeQuestionAssessment(asset, { id, rev: metaRev as Revision }).items[0];
    if (frozen) for (const criterion of frozen.criteria)
      if (isExtendedQuestionEvaluator(criterion.evaluator)) validateExtendedQuestionCriterion(criterion, frozen.slots);
    if (interaction?.kind === 'interaction') {
      const checked = validateInteractiveArtifactV1(interaction.view);
      const inputs = checked.ok && submittedInputIds(checked.view);
      if (!inputs || frozen?.slots.some(slot => !inputs.has(slot.slotId)))
        throw new QuestionAuthoringError('invalid_args', 'interaction', '交互题面或作答位无效。');
    }
  }
  let meta: JsonObject | undefined;
  if (parsed.append_metadata) {
    const basis = dedupeBy(
      [{ id, rev: metaRev, epoch: options.questionEpoch ?? '0', type: assetType }, ...options.basis],
      w => `${w.id}:${w.rev}`,
    );
    const proposal = parseQuestionMetaProposal({
      id,
      expectedRev: metaRev,
      append_metadata: parsed.append_metadata,
      basis,
      ...compact({ expectedMetaRev: options.expectedMetaRev }),
    });
    validateQuestionMetaReferences({ ...proposal, sticky: true });
    const { expectedMetaRev, ...draft } = proposal;
    meta = { ...draft, ...compact({ expectedMetaRev }) } as unknown as JsonObject;
  }
  return compact({ question: question as unknown as JsonObject | undefined, meta });
}

export const hasAttemptAnswerContent = (answers: Record<string, string | number | undefined | null>): boolean =>
  Object.values(answers).some(answer => typeof answer === 'number' || Boolean(answer?.trim()));
export const sortStudyObjectBasis = <T extends { readonly id: string; readonly rev: number }>(witnesses: Iterable<T>): T[] =>
  [...witnesses].sort((a, b) => a.id.localeCompare(b.id) || a.rev - b.rev);
export const buildSavedEdgeRef = (id: string, rev: number) => ({
  v: 1 as const,
  fact: { id, rev, type: knowledgeEdgeType },
  anchor: wholeAnchor,
});
export const validateWorkspaceGraphParams = (
  isValidConceptId: boolean,
  hops: unknown,
  direction: unknown,
  hasIncompatibleFilters: boolean,
): string | null =>
  !isValidConceptId ||
  (hops !== 0 && hops !== 1 && hops !== 2) ||
  (direction !== 'both' && direction !== 'inbound' && direction !== 'outbound')
    ? 'conceptId 须为概念 id，hops 可选 0、1、2，direction 可选 inbound、outbound、both。'
    : hasIncompatibleFilters
      ? '概念图查询使用 conceptId、hops、edgeKinds 及记录过滤。'
      : null;
export const pickOpenLearningBatchFailure = <T extends { readonly ok?: boolean; readonly code?: string }>(items: readonly T[]) => {
  const failures = items.filter(item => item.ok === false);
  return !failures.length ? null : failures.length < items.length ? ('partial_success' as const) : failures[0]!.code!;
};
