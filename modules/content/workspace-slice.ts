import type { FactId, JsonObject, LearnerId, ManifestInput, Revision } from '@mangekyo/kernel';
import { assetType, questionAsset } from './views/asset-contract.ts';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType, sourceUse } from './views/knowledge-edge.ts';
import { compact, dedupeBy, isPlainObject, opt, parseWireRef, ulidPattern } from './views/parse.ts';
import { QuestionAuthoringError, type parseSaveQuestion } from './question-authoring.ts';
import { validateQuestionMetaReferences } from './views/question-state.ts';
import { parseQuestionMetaProposal, parseQuestionWrite } from './views/question-writes.ts';
import type { parseSavePage } from './textbook-edits.ts';
import { textbookPageType } from './views/textbook-page.ts';

export { assetType, isPlainObject };
export const ulidFactPattern = ulidPattern;
const wholeAnchor = { kind: 'whole' } as const;
const advancedQueryKeys = ['conceptId', 'since', 'exposureFilter', 'tags', 'kinds'] as const;
export const workspaceQueryAllowedFields = [
  'query',
  'kind',
  'kinds',
  'tags',
  'since',
  'exposureFilter',
  'related',
  'cursor',
  'conceptId',
  'hops',
  'direction',
  'edgeKinds',
] as const;

const teachingFailureTable = {
  settings: [400, '开放设置无效。'],
  purpose: [400, '记录用途无效。'],
  revision: [400, '记录版本无效。'],
  missing: [404, '找不到这条学习记录。'],
  'source-type': [400, '请选择教材、试卷或来源题。'],
  conflict: [409, '这条记录已在别处更新。请刷新后再试。'],
  'intake-mismatch': [409, '材料与交入记录不匹配。'],
  'all-purposes': [409, '这条记录已设置为全部用途。'],
  'no-purpose': [409, '这条记录当前没有可用的读取用途。'],
} as const;

export type TeachingFailureReason = keyof typeof teachingFailureTable;
export const lookupTeachingFailure = (reason: TeachingFailureReason): readonly [number, string] => teachingFailureTable[reason];

export function validateRouteGrantInput(
  input: unknown,
  providerPattern: RegExp,
):
  | { readonly ok: true; readonly id: string; readonly enabled: boolean; readonly baseUrl: string; readonly protocol: string }
  | { readonly ok: false; readonly message: string } {
  const value = isPlainObject(input) ? input : null;
  if (!value || typeof value.enabled !== 'boolean') return { ok: false, message: '授权设置无效。' };
  if (typeof value.id !== 'string' || !providerPattern.test(value.id)) return { ok: false, message: '模型配置无效。' };
  if (typeof value.baseUrl !== 'string' || typeof value.protocol !== 'string') return { ok: false, message: '模型端点或协议无效。' };
  return { ok: true, id: value.id, enabled: value.enabled, baseUrl: value.baseUrl, protocol: value.protocol };
}

export function buildUpdatedRouteEntry<TProtocol extends string>(
  previous:
    | {
        readonly enabled: boolean;
        readonly baseUrl: string;
        readonly protocol: TProtocol;
        readonly revision: string;
        readonly credentialRevision?: string;
      }
    | undefined,
  provider: { readonly baseUrl: string; readonly protocol: TProtocol; readonly credentialRevision?: string },
  enabled: boolean,
  freshRevision: string,
) {
  const unchanged =
    previous?.enabled === enabled &&
    previous.baseUrl === provider.baseUrl &&
    previous.protocol === provider.protocol &&
    previous.credentialRevision === provider.credentialRevision;
  return {
    enabled,
    baseUrl: provider.baseUrl,
    protocol: provider.protocol,
    revision: unchanged ? previous.revision : freshRevision,
    ...compact({ credentialRevision: provider.credentialRevision || undefined }),
  };
}

export function parseAdvancedWorkspaceListParams(params: URLSearchParams): Record<string, unknown> | null {
  if (!advancedQueryKeys.some(k => params.has(k))) return null;
  const args: Record<string, unknown> = Object.fromEntries(params);
  for (const name of ['tags', 'kinds', 'edgeKinds']) if (params.has(name)) args[name] = params.getAll(name);
  if (params.has('hops')) args.hops = Number(params.get('hops'));
  return args;
}

export function projectWorkspacePreview<
  T extends { readonly id: string; readonly rev: number; readonly sourceRef: unknown; readonly title: string; readonly content: unknown },
>(source: T, anchorKind: string, wholePrompts?: string) {
  const { id, rev, sourceRef, title } = source;
  if (anchorKind === 'answer-slot') return { id, rev, sourceRef, title, content: null };
  if (anchorKind === 'question') return { id, rev, sourceRef, title, content: source.content };
  return wholePrompts === undefined ? source : { id, rev, sourceRef, title, content: wholePrompts };
}

export const buildWorkspaceTeachingCommand = (
  currentType: string,
  use: string,
  itemId: FactId,
  expectedRev: number,
  enabled: boolean,
  defaultCommand: string,
  intakeId?: string,
) => ({
  type:
    currentType === textbookPageType
      ? use === 'teaching'
        ? 'content.setTextbookTeaching'
        : 'content.setTextbookResearch'
      : defaultCommand,
  input: {
    id: itemId,
    expectedRev,
    enabled,
    ...compact({
      use: use === 'background-research' && currentType !== textbookPageType ? use : undefined,
      intakeId: intakeId || undefined,
    }),
  },
});

type RelationRefLike = {
  readonly fact: { readonly id: string; readonly rev: number; readonly type: string };
  readonly anchor: { readonly kind: string };
  readonly textFact?: unknown;
};
export type RelationPickedItem<TWitness extends { readonly id: string; readonly rev: number; readonly epoch: string }> = {
  readonly ref: RelationRefLike;
  readonly witness: TWitness;
};

export function resolveOpenedRelationInputs<TWitness extends { readonly id: string; readonly rev: number; readonly epoch: string }>(
  parsedInputs: readonly { readonly field: string; readonly ref: string | RelationRefLike | undefined }[],
  opened: ReadonlyMap<string, RelationPickedItem<TWitness>>,
  limit: number,
  modelBasis: readonly { readonly id: string; readonly rev: number; readonly epoch: string }[],
  hasVerification: boolean,
) {
  const picked: RelationPickedItem<TWitness>[] = [];
  for (const { field, ref } of parsedInputs) {
    if (!ref || (typeof ref !== 'string' && ref.anchor.kind !== 'whole'))
      return {
        ok: false as const,
        code: 'invalid_args' as const,
        field,
        message: '请传整份记录的 id 或固定 sourceRef。',
        retryKind: 'retry' as const,
      };
    const id = typeof ref === 'string' ? ref : ref.fact.id;
    const versions = [...opened.values()].filter(item => item.ref.fact.id === id);
    const source = typeof ref === 'string' ? versions.at(-1) : opened.get(`${ref.fact.id}:${ref.fact.rev}`);
    if (
      !source ||
      (typeof ref !== 'string' &&
        (source.ref.fact.type !== ref.fact.type || JSON.stringify(source.ref.textFact) !== JSON.stringify(ref.textFact)))
    ) {
      return versions.length
        ? {
            ok: false as const,
            code: 'version_conflict' as const,
            field,
            message: '引用版本与本轮打开的版本不符。',
            retryKind: 'reopen' as const,
            reopenRefs: id,
          }
        : {
            ok: false as const,
            code: 'evidence_not_opened' as const,
            field,
            message: '请先打开本轮要引用的记录。',
            retryKind: 'reopen' as const,
            reopenRefs: typeof ref === 'string' ? ref : JSON.stringify(ref),
          };
    }
    if (source.ref.textFact)
      return {
        ok: false as const,
        code: 'invalid_args' as const,
        field,
        message: '配对材料请把固定原件用作来源。',
        retryKind: 'reopen' as const,
        reopenRefs: JSON.stringify({ v: 1, fact: source.ref.textFact, anchor: wholeAnchor }),
      };
    if ((field === 'verification') !== (source.ref.fact.type === knowledgeEdgeEvidenceType))
      return {
        ok: false as const,
        code: 'invalid_args' as const,
        field,
        message: '核验证明只接受已打开的专用证明事实。',
        retryKind: 'retry' as const,
      };
    picked.push(source);
  }
  const refs = [...new Set(picked.map(({ ref }) => ref.fact.id))].slice(0, limit);
  const uses = picked.map(({ witness: w }) => sourceUse({ id: w.id, rev: w.rev, accessEpoch: w.epoch }));
  const proof = hasVerification ? uses.pop()! : undefined;
  uses.push(...modelBasis.map(({ id, rev, epoch }) => sourceUse({ id, rev, accessEpoch: epoch })));
  return { ok: true as const, picked, refs, uses, proof };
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

export function classifyTextbookWriteError(
  message: string,
): {
  readonly code: 'version_conflict' | 'basis_stale' | 'invalid_args';
  readonly field: string;
  readonly message: string;
  readonly reopen: boolean;
} | null {
  if (message.startsWith('Fact revision conflict:') || message === 'Only an unedited companion draft can be revised') {
    return { code: 'version_conflict', field: 'expected_rev', message: '教材版本已变更，请重新打开。', reopen: true };
  }
  if (message === '教材依据已变更。') return { code: 'basis_stale', field: 'links', message: '教材来源已变更。', reopen: true };
  return /^(教材|请先打开教材块|引用|插入位置|来源)/.test(message)
    ? { code: 'invalid_args', field: 'patch', message, reopen: false }
    : null;
}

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
  const { prompt, title, interaction, sources, shared_materials, ...contract } = parsed.question;
  return questionAsset({
    kind: 'question',
    title,
    promptBlockId: 'prompt',
    ...contract,
    basis,
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: prompt } },
      ...(interaction === undefined ? [] : [{ id: 'interaction', parentId: null, body: { kind: 'interaction', view: interaction } }]),
      ...(refBlocks(sources, 'sources', basis, options?.learner) ?? []),
      ...(refBlocks(shared_materials, 'shared_materials', basis, options?.learner) ?? []),
    ],
  });
}

export type WorkspaceQuestionCommandOptions = {
  readonly id: FactId;
  readonly learner?: LearnerId;
  readonly purpose?: 'storage' | 'teaching';
  readonly basis: readonly QuestionWitness[];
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

/** Build the create/revise write batch for one authored question, including append-only metadata. */
export function buildWorkspaceQuestionCommands(parsed: ReturnType<typeof parseSaveQuestion>, options: WorkspaceQuestionCommandOptions) {
  const { id, learner } = options;
  const commands: {
    readonly key: string;
    readonly type: 'content.saveQuestion' | 'content.proposeQuestionMeta';
    readonly input: JsonObject;
  }[] = [];
  let metaRev: number;
  if (parsed.kind === 'create') {
    const checked = parseQuestionWrite({
      id,
      asset: buildDraftQuestionAsset(parsed, options.basis, learner === undefined ? undefined : { learner }),
      ...compact({ purpose: options.purpose }),
    });
    commands.push({
      key: 'question',
      type: 'content.saveQuestion',
      input: { id: checked.id, asset: checked.asset, ...compact({ purpose: options.purpose }) } as unknown as JsonObject,
    });
    metaRev = 1;
  } else {
    if (factIdLike(parsed.ref) !== id) throw new QuestionAuthoringError('invalid_args', 'ref', '题目标识与本轮修订目标不一致。');
    metaRev = parsed.expected_rev;
    if (Object.keys(parsed.patch).length > 0) {
      const converted = compact({
        interaction: opt(parsed.patch.interaction, view => [{ id: 'interaction', parentId: null, body: { kind: 'interaction', view } }]),
        sources: refBlocks(parsed.patch.sources, 'sources', options.basis, learner),
        shared_materials: refBlocks(parsed.patch.shared_materials, 'shared_materials', options.basis, learner),
      });
      const checked = parseQuestionWrite({
        id,
        expectedRev: parsed.expected_rev,
        patch: { ...parsed.patch, ...converted },
        basis: options.basis,
      });
      if (!('expectedRev' in checked)) throw new QuestionAuthoringError('invalid_args', 'patch', '题目修改需要局部差异。');
      commands.push({
        key: 'question',
        type: 'content.saveQuestion',
        input: { id, expectedRev: checked.expectedRev, patch: checked.patch, basis: checked.basis } as unknown as JsonObject,
      });
      metaRev = parsed.expected_rev + 1;
    }
  }
  if (parsed.append_metadata) {
    const basis = dedupeBy(
      [{ id, rev: metaRev, epoch: options.questionEpoch ?? '0', type: assetType }, ...options.basis],
      w => `${w.id}:${w.rev}`,
    );
    const meta = parseQuestionMetaProposal({
      id,
      expectedRev: metaRev,
      append_metadata: parsed.append_metadata,
      basis,
      ...compact({ expectedMetaRev: options.expectedMetaRev }),
    });
    validateQuestionMetaReferences({ ...meta, sticky: true });
    commands.push({
      key: 'meta',
      type: 'content.proposeQuestionMeta',
      input: {
        id,
        expectedRev: meta.expectedRev,
        append_metadata: meta.append_metadata,
        basis: meta.basis,
        ...compact({ expectedMetaRev: meta.expectedMetaRev }),
      } as unknown as JsonObject,
    });
  }
  return { commands };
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
