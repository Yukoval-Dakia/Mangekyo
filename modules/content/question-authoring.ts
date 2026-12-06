import { factId, isJson, type FactId, type JsonObject, type LearnerId, type Revision, type Tick } from '@mangekyo/kernel';
import { assetType, buildSubQuestionAsset, freezeQuestionAssessment } from './views/asset-contract.ts';
import { isExtendedQuestionEvaluator, validateExtendedQuestionCriterion } from './views/assessment.ts';
import { parseEdgeWrite, spoilsNextValues, variantRelations } from './views/knowledge-edge.ts';
import { contentStableId } from './views/knowledge-entity.ts';
import {
  charBigramJaccard,
  compact,
  dedupeBy,
  fields,
  isPlainObject,
  key,
  opt,
  record,
  revision,
  safeSlice,
  text,
  tick,
  ulidPattern,
} from './views/parse.ts';
import { questionTagKey, validateQuestionMetaReferences } from './views/question-state.ts';
import { parseQuestionMetaProposal, parseQuestionWrite } from './views/question-writes.ts';
import { authoringEndpointKind, authoringSourceUse, authoringWitness, type AuthoringWitnessInput } from './textbook-authoring.ts';

const questionFields = ['title', 'prompt', 'response_schema', 'assessment_contract', 'interaction', 'sources', 'shared_materials'] as const;
const tagKinds = ['target_skill', 'prerequisite', 'optional_method', 'discriminator'] as const;

export class QuestionAuthoringError extends Error {
  readonly code: 'invalid_args' | 'limit_exceeded';
  readonly field: string;
  constructor(code: 'invalid_args' | 'limit_exceeded', field: string, message: string) {
    super(message);
    this.code = code;
    this.field = field;
  }
}

function invalid(field: string, message: string): never {
  throw new QuestionAuthoringError('invalid_args', field, message);
}
function guard<T>(field: string, message: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof QuestionAuthoringError) throw error;
    invalid(field, message);
  }
}
function bounded(value: unknown, field: string, length: number, allowEmpty = false) {
  if (typeof value === 'string' && value.length > length)
    throw new QuestionAuthoringError('limit_exceeded', field, `${field}超过 ${length} 字。`);
  return text(value, field, allowEmpty);
}
function array(value: unknown, field: string, limit: number, minimum = 0): unknown[] {
  if (!Array.isArray(value) || value.length < minimum) invalid(field, `${field}须为列表。`);
  if (value.length > limit) throw new QuestionAuthoringError('limit_exceeded', field, `${field}最多 ${limit} 项。`);
  return value;
}
function jsonObject(value: unknown, field: string): JsonObject {
  const obj = record(value);
  if (!isJson(obj)) invalid(field, `${field}须为 JSON 对象。`);
  if (JSON.stringify(obj).length > 48_000) throw new QuestionAuthoringError('limit_exceeded', field, `${field}载荷过大。`);
  return obj;
}
const source = (value: unknown) => bounded(value, '来源引用', 4096);
const jsonArray32 = (raw: unknown, field: string, label: string) =>
  opt(raw, v => array(v, field, 32, 1).map(entry => jsonObject(entry, label)));

function references(value: unknown, field: string) {
  const parsed = array(value, field, 8).map(source);
  if (new Set(parsed).size !== parsed.length) invalid(field, '已打开的引用不能重复。');
  return parsed;
}

function parseHintLadder(input: unknown) {
  const value = record(input);
  fields(value, 'l1', 'l2', 'l3', 'worked_example', 'source_ref');
  const l1 = bounded(value.l1, 'L1 方向轻推', 25);
  if (/[\r\n\u2028\u2029]/u.test(l1)) throw new Error('L1 方向轻推须为单行。');
  return {
    l1,
    l2: bounded(value.l2, 'L2 关键第一步', 1600),
    l3: bounded(value.l3, 'L3 完整思路与参考解', 4000),
    source_ref: source(value.source_ref),
    ...compact({ worked_example: opt(value.worked_example, v => bounded(v, 'L3 局部示范', 1600)) }),
  };
}

export function parseQuestionMetadata(input: unknown, allowEmpty = false) {
  const value = record(input);
  fields(value, 'solutions', 'tags', 'hint_ladder');
  const ladder = opt(value.hint_ladder, parseHintLadder);
  const solutions = array(value.solutions ?? [], 'solutions', 8).map(entry => {
    const s = record(entry);
    fields(s, 'method', 'explanation', 'source_ref', 'steps', 'hints', 'discriminator');
    const steps = array(s.steps ?? [], 'steps', 16).map((step, i) => bounded(step, `步骤 ${i + 1}`, 1600));
    const hints = array(s.hints ?? [], 'hints', 3).map((hint, i) => bounded(hint, `提示 L${i + 1}`, 1600));
    return {
      method: bounded(s.method, '解法名称', 160),
      explanation: bounded(s.explanation, '解法步骤', 4000),
      ...compact({
        steps: steps.length ? steps : undefined,
        hints: hints.length ? hints : undefined,
        discriminator: opt(s.discriminator, v => bounded(v, '最短辨别题', 4000)),
        source_ref: opt(s.source_ref, source),
      }),
    };
  });
  const tags = array(value.tags ?? [], 'tags', 16).map(entry => {
    const tag = record(entry);
    fields(tag, 'kind', 'term', 'scope', 'source_ref', 'version', 'contrast');
    const kind = tagKinds.find(item => item === tag.kind) ?? invalid('tags', '术语标签类别无效。');
    const contrast = opt(tag.contrast, raw => {
      const c = record(raw);
      fields(c, 'change', 'before', 'after');
      if (kind !== 'discriminator') throw new Error('最小条件改变只属于辨别标签。');
      const after = array(c.after, '辨别结果', 2, 2).map(item => bounded(item, '改变后的预测', 500));
      if (after[0] === after[1]) throw new Error('变式后的两种预测必须分离。');
      return { change: bounded(c.change, '最小条件改变', 500), before: bounded(c.before, '原条件下的预测', 500), after };
    });
    return {
      kind,
      term: bounded(tag.term, '术语', 64),
      scope: bounded(tag.scope, '适用范围', 240),
      source_ref: source(tag.source_ref),
      ...compact({ version: opt(tag.version, key), contrast }),
    };
  });
  if (!allowEmpty && !solutions.length && !tags.length && !ladder) invalid('append_metadata', '请填写解法、术语标签或三阶微提示。');
  return { solutions, tags, ...compact({ hint_ladder: ladder }) };
}

const frozenFields = (value: Record<string, unknown>) =>
  compact({
    response_schema: jsonArray32(value.response_schema, 'response_schema', '作答位'),
    assessment_contract: jsonArray32(value.assessment_contract, 'assessment_contract', '评估标准'),
    interaction: opt(value.interaction, v => jsonObject(v, '交互块')),
    sources: opt(value.sources, v => references(v, 'sources')),
    shared_materials: opt(value.shared_materials, v => references(v, 'shared_materials')),
  });

export function parseSaveQuestion(input: unknown) {
  return guard('args', '请按题库新建参数或固定版本的局部修改格式填写。', () => {
    const value = record(input);
    const metadata = compact({ append_metadata: opt(value.append_metadata, parseQuestionMetadata) });
    if (value.ref === undefined) {
      fields(value, ...questionFields, 'append_metadata');
      return {
        kind: 'create' as const,
        question: {
          title: bounded(value.title, 'title', 240).trim(),
          prompt: bounded(value.prompt, 'prompt', 8000),
          ...frozenFields(value),
        },
        ...metadata,
      };
    }
    fields(value, 'ref', 'expected_rev', 'patch', 'append_metadata');
    const patch = value.patch === undefined ? {} : record(value.patch);
    fields(patch, ...questionFields);
    if (!Object.keys(patch).length && !metadata.append_metadata) invalid('patch', '请传局部修改或要追加的解法、标签。');
    const parsePromptPatch = (raw: unknown) => {
      const p = record(raw);
      fields(p, 'block_id', 'anchor', 'replacement');
      return {
        block_id: bounded(p.block_id, '题干块标识', 128),
        anchor: bounded(p.anchor, '题干锚点', 2000),
        replacement: bounded(p.replacement, '替换内容', 4000, true),
      };
    };
    return {
      kind: 'revise' as const,
      ref: source(value.ref),
      expected_rev: revision(value.expected_rev),
      patch: {
        ...compact({ title: opt(patch.title, v => bounded(v, 'title', 240).trim()), prompt: opt(patch.prompt, parsePromptPatch) }),
        ...frozenFields(patch),
      },
      ...metadata,
    };
  });
}

export type AuthoredQuestionMode = 'concept_gap' | 'mistake_variant';
export type AuthoredQuestionDraftInput = {
  readonly title?: string;
  readonly prompt: string;
  readonly answer: string;
  readonly explanation?: string;
  readonly parts?: readonly {
    readonly label: string;
    readonly prompt: string;
    readonly answer: string;
    readonly rubric?: string | readonly string[];
    readonly explanation?: string;
    readonly conceptIds?: readonly string[];
    readonly hints?: readonly string[];
    readonly variant?: NonNullable<AuthoredQuestionDraftInput['variant']>;
  }[];
  readonly rubric?: string | readonly string[];
  readonly hints?: readonly string[];
  readonly difficulty?: string;
  readonly conceptIds?: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly sourceQuestionId?: string;
  readonly errorStage?: string;
  readonly mistakeReason?: string;
  readonly variantRationale?: string;
  readonly variant?: {
    readonly familyId?: string;
    readonly preserved?: readonly string[];
    readonly changed?: readonly string[];
    readonly relation?: (typeof variantRelations)[number];
    readonly spoilsNext?: (typeof spoilsNextValues)[number];
  };
  readonly discriminator?: {
    readonly term?: string;
    readonly scope?: string;
    readonly change: string;
    readonly before: string;
    readonly after: readonly [string, string];
  };
  readonly verification?: { readonly status: string; readonly method?: string; readonly summary?: string };
  readonly format?: 'text' | 'interactive';
  readonly interaction?: Readonly<Record<string, unknown>>;
  readonly response_schema?: readonly Readonly<Record<string, unknown>>[];
  readonly assessment_contract?: readonly Readonly<Record<string, unknown>>[];
};
export type AuthoredQuestionCommand = {
  readonly key: string;
  readonly type: 'content.saveQuestion' | 'content.createKnowledgeEdge' | 'content.proposeQuestionMeta';
  readonly input: JsonObject;
};
export type QuestionMetaOptions = {
  readonly purpose: 'storage' | 'teaching';
  readonly questionEpoch?: string;
  readonly basis?: readonly { readonly id: string; readonly rev: number; readonly epoch: string; readonly type: string }[];
  readonly concepts?: readonly { readonly id: string; readonly title?: string | undefined }[];
};

function authoredText(value: unknown, field: string, limit: number) {
  const result = bounded(value, field, limit).trim();
  if (!result) invalid(field, `${field}不能为空。`);
  return result;
}
const rubricText = (value: unknown, field = 'rubric') =>
  value === undefined
    ? undefined
    : Array.isArray(value)
      ? array(value, field, 16)
          .map(item => authoredText(item, field, 1000))
          .join('\n') || undefined
      : authoredText(value, field, 8000);

function authoredVariant(draft: AuthoredQuestionDraftInput, sourceQuestionId: FactId) {
  const input = draft.variant;
  if (
    input !== undefined &&
    (!isPlainObject(input) || Object.keys(input).some(f => !['familyId', 'relation', 'preserved', 'changed', 'spoilsNext'].includes(f)))
  ) {
    invalid('variant', '变式条件须为对象。');
  }
  const conditions = (value: readonly string[] | undefined, fallback: string) => {
    if (
      value !== undefined &&
      (!Array.isArray(value) ||
        value.length > 32 ||
        !value.length ||
        value.some(item => typeof item !== 'string' || !item.trim() || item.length > 1000))
    ) {
      invalid('variant', '保留条件与改变条件须为非空字符串列表。');
    }
    return value?.map(item => item.trim()) ?? [fallback];
  };
  const preserved = conditions(input?.preserved, '核心考查目标与解题模型');
  const changed = conditions(input?.changed, draft.variantRationale?.trim() || draft.mistakeReason?.trim() || '题面条件与具体情境');
  if (preserved.some(item => changed.includes(item))) invalid('variant', '保留条件与改变条件不能重叠。');
  const relation = input?.relation ?? (changed.length === 1 ? 'single_condition' : 'representation_transfer');
  const spoilsNext = input?.spoilsNext ?? 'unknown';
  if (
    !variantRelations.includes(relation) ||
    !spoilsNextValues.includes(spoilsNext) ||
    (relation === 'single_condition' && changed.length !== 1)
  ) {
    invalid('variant', '变式关系、改变条件或剧透方向无效。');
  }
  const familyId = input?.familyId?.trim() || sourceQuestionId;
  guard('variant', '变式族标识无效。', () => key(familyId));
  return { familyId, relation, preserved, changed, spoilsNext };
}

export function buildAuthoredQuestionMetaProposal(
  questionRef: { readonly id: FactId },
  draft: AuthoredQuestionDraftInput,
  options: QuestionMetaOptions,
) {
  const { id } = questionRef;
  const promptSourceRef = JSON.stringify({ v: 1, fact: { id, rev: 1, type: assetType }, anchor: { kind: 'block', blockId: 'prompt' } });
  const basis = dedupeBy(
    [{ id, rev: 1 as Revision, epoch: options.questionEpoch ?? '0', type: assetType }, ...(options.basis ?? [])],
    w => `${w.id}:${w.rev}`,
  );
  const answer = authoredText(draft.answer, 'answer', 4000);
  const rubric = rubricText(draft.rubric) ?? '';
  let explanation = [
    draft.explanation?.trim(),
    `参考答案：${answer}`,
    rubric && `评分要点：${rubric}`,
    draft.verification?.status === 'verified' &&
      `独立验算：${draft.verification.summary?.trim() || draft.verification.method?.trim() || '已通过独立验算'}`,
  ]
    .filter(Boolean)
    .join('\n');
  const steps: string[] = [];
  if (explanation.length > 4000 && explanation.isWellFormed()) {
    const head = explanation.slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '');
    for (let tail = explanation.slice(head.length); tail; ) {
      const step = tail.slice(0, 1600).replace(/[\uD800-\uDBFF]$/u, '');
      steps.push(step);
      tail = tail.slice(step.length);
    }
    explanation = head;
  }
  const disc = draft.discriminator;
  if (
    disc &&
    (!Array.isArray(disc.after) ||
      disc.after.length !== 2 ||
      authoredText(disc.after[0], 'discriminator.after', 500) === authoredText(disc.after[1], 'discriminator.after', 500))
  ) {
    invalid('discriminator', '变式后的两种预测必须分离。');
  }
  const tags: {
    kind: string;
    term: string;
    scope: string;
    source_ref: string;
    contrast?: { change: string; before: string; after: [string, string] };
  }[] = [
    ...(options.concepts ?? []).map(c => ({
      kind: 'target_skill',
      term: safeSlice(c.title?.trim() || c.id, 64),
      scope: '本题考查目标',
      source_ref: promptSourceRef,
    })),
    ...(disc
      ? [
          {
            kind: 'discriminator',
            term: disc.term?.trim() || '最小条件辨别',
            scope: safeSlice(disc.scope?.trim() || '辨别条件改变前后的预测', 240),
            source_ref: promptSourceRef,
            contrast: { change: disc.change, before: disc.before, after: [disc.after[0], disc.after[1]] as [string, string] },
          },
        ]
      : []),
  ];
  const append_metadata = {
    solutions: [
      {
        method: '参考解法',
        explanation,
        source_ref: promptSourceRef,
        ...compact({ steps: steps.length ? steps : undefined, hints: draft.hints?.length ? [...draft.hints] : undefined }),
      },
    ],
    tags: dedupeBy(tags, questionTagKey),
    ...compact({
      hint_ladder:
        options.purpose === 'teaching' && draft.hints?.length === 3
          ? { l1: draft.hints[0]!, l2: draft.hints[1]!, l3: draft.hints[2]!, source_ref: promptSourceRef }
          : undefined,
    }),
  };
  return guard('append_metadata', '题目活元信息或来源引用无效。', () => {
    const parsedMeta = parseQuestionMetaProposal({ id, expectedRev: 1, append_metadata, basis });
    validateQuestionMetaReferences({ ...parsedMeta, sticky: true });
    return {
      key: '',
      type: 'content.proposeQuestionMeta' as const,
      input: { id, expectedRev: 1, append_metadata: parsedMeta.append_metadata, basis: parsedMeta.basis } as unknown as JsonObject,
    };
  });
}

const normalizedPrompt = (value: string) =>
  value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}+*/=<>^≠≤≥-]+/gu, '');
const similarPrompt = (left: string, right: string) =>
  normalizedPrompt(left) === normalizedPrompt(right) || charBigramJaccard(left, right, normalizedPrompt) >= 0.85;

function authoredHints(value: readonly string[] | undefined, minimum = 0) {
  if (value === undefined) return undefined;
  const hints = array(value, 'hints', 3, minimum).map((item, i) => authoredText(item, `hints[${i}]`, i === 0 ? 25 : 1600));
  if (hints.length === 3 && /[\r\n\u2028\u2029]/u.test(hints[0]!)) invalid('hints', 'L1 方向轻推须为单行。');
  return hints;
}

const questionEdge = (id: FactId, purpose: 'storage' | 'teaching', edge: JsonObject): JsonObject =>
  guard('conceptIds', '题目关系或依据无效。', () => parseEdgeWrite({ id, purpose, edge }) as unknown as JsonObject);

type Witness = NonNullable<ReturnType<typeof authoringWitness>>;

export async function buildAuthoredQuestionCommands(input: {
  readonly requestId: string;
  readonly mode: AuthoredQuestionMode;
  readonly drafts: readonly AuthoredQuestionDraftInput[];
  readonly witnesses: readonly AuthoringWitnessInput[];
  readonly conceptIds?: readonly string[];
  readonly sourceQuestionId?: string;
  readonly mistakeWitnessId?: string;
  readonly existingQuestionPrompts?: readonly string[];
  readonly purpose?: 'storage' | 'teaching';
  readonly questionEpoch?: string;
  readonly learner?: LearnerId;
}) {
  const requestId = authoredText(input.requestId, 'requestId', 128);
  if (input.mode !== 'concept_gap' && input.mode !== 'mistake_variant') invalid('mode', '题目创作模式无效。');
  const drafts = array(input.drafts, 'drafts', 3, 1) as readonly AuthoredQuestionDraftInput[];
  const purpose = input.purpose ?? 'teaching';
  const questionEpoch = guard('questionEpoch', '题目访问代次无效。', () => tick(input.questionEpoch ?? '0'));
  if (purpose !== 'storage' && purpose !== 'teaching') invalid('purpose', '题目用途无效。');
  const witnesses = new Map(
    dedupeBy(
      input.witnesses.map(authoringWitness).filter((w): w is Witness => w !== undefined),
      w => w.id,
      true,
    ).map(w => [w.id, w]),
  );
  const sourceQuestionId = input.sourceQuestionId ?? drafts.find(d => d.sourceQuestionId)?.sourceQuestionId;
  const sourceQuestion = sourceQuestionId === undefined ? undefined : witnesses.get(sourceQuestionId);
  if (
    input.mode === 'mistake_variant' &&
    (!sourceQuestionId ||
      !ulidPattern.test(sourceQuestionId) ||
      !sourceQuestion ||
      (!['content.asset:question', 'activity.workspaceEntry:question'].includes(sourceQuestion.type) &&
        !(sourceQuestion.type === 'content.asset' && sourceQuestion.kind === undefined)))
  ) {
    invalid('sourceQuestionId', '错题变式需要原题的固定版本见证。');
  }
  const concepts = [...witnesses.values()].filter(w => w.type === 'content.asset:concept' || w.type === 'activity.workspaceEntry:concept');
  const existing = array(input.existingQuestionPrompts ?? [], 'existingQuestionPrompts', 128).map(item =>
    authoredText(item, 'existingQuestionPrompts', 8000),
  );
  const accepted: { readonly draft: AuthoredQuestionDraftInput; readonly prompt: string; readonly draftIndex: number }[] = [];
  for (const [draftIndex, draft] of drafts.entries()) {
    const prompt = authoredText(draft.prompt, 'prompt', 8000);
    if (!accepted.some(item => similarPrompt(item.prompt, prompt)) && !existing.some(item => similarPrompt(item, prompt)))
      accepted.push({ draft, prompt, draftIndex });
  }
  if (!accepted.length) invalid('drafts', '没有通过校验且不与现有题重复的新题。');

  const questions: { readonly id: FactId; readonly prompt: string; readonly difficulty?: string; readonly draftIndex: number }[] = [];
  const commands: AuthoredQuestionCommand[] = [];
  const entries = (
    await Promise.all(
      accepted.map(async ({ draft, prompt, draftIndex }, index) => {
        const id = await contentStableId('content.authoredQuestion', requestId, input.mode, String(index), normalizedPrompt(prompt));
        const parent = { id, rev: 1 as Revision, accessEpoch: questionEpoch };
        const entry = {
          draft,
          prompt,
          id,
          draftIndex,
          key: String(index + 1),
          conceptIds: draft.conceptIds?.length ? draft.conceptIds : (input.conceptIds ?? []),
        };
        if (draft.parts === undefined) return [entry];
        if (!input.learner || draft.format === 'interactive' || draft.interaction || draft.response_schema || draft.assessment_contract)
          invalid('parts', '组合题需要内核学习者作用域和文字题契约。');
        const labels = new Set<string>();
        array(draft.parts, 'parts', 6, 1);
        const children = await Promise.all(
          draft.parts.map(async (value, partIndex) => {
            const part = record(value);
            const label = authoredText(part.label, 'parts.label', 40);
            if (labels.has(label)) invalid('parts', '小题题号不能重复。');
            labels.add(label);
            const order = partIndex + 1;
            const childPrompt = `${label} ${authoredText(part.prompt, 'parts.prompt', 8000)}`;
            const conceptIds =
              part.conceptIds === undefined
                ? entry.conceptIds
                : array(part.conceptIds, 'parts.conceptIds', 16).map(v => factId(authoredText(v, 'parts.conceptIds', 26)));
            const child: AuthoredQuestionDraftInput = {
              title: safeSlice(`${draft.title?.trim() || safeSlice(prompt, 70)} ${label}`, 240),
              prompt: childPrompt,
              answer: authoredText(part.answer, 'parts.answer', 4000),
              ...compact({
                sourceIds: draft.sourceIds,
                difficulty: draft.difficulty,
                verification: draft.verification,
                variant: value.variant ?? draft.variant,
                explanation: part.explanation === undefined ? draft.explanation : authoredText(part.explanation, 'parts.explanation', 4000),
                hints: value.hints === undefined ? draft.hints : authoredHints(value.hints, 3),
                rubric: opt(part.rubric, v => rubricText(v, 'parts.rubric')),
              }),
            };
            return {
              draft: child,
              prompt: childPrompt,
              id: await contentStableId('content.authoredQuestionPart', id, String(order)),
              draftIndex,
              key: `${entry.key}-${order}`,
              conceptIds,
              parent,
              order,
            };
          }),
        );
        return [{ ...entry, isParent: true as const }, ...children];
      }),
    )
  ).flat();

  for (const item of entries) {
    const { draft, id, key: entryKey } = item;
    const questionUse = { id, rev: 1 as Revision, accessEpoch: questionEpoch };
    const parent = 'parent' in item ? item.parent : undefined;
    const isParent = 'isParent' in item;
    const answer = isParent ? '' : authoredText(draft.answer, 'answer', 4000);
    const explanation = isParent ? undefined : opt(draft.explanation, v => authoredText(v, 'explanation', 8000));
    const rubric = isParent ? undefined : rubricText(draft.rubric);
    if (!isParent && !parent && !explanation && !rubric) invalid('explanation', '每道题需要解析或评分要点。');
    const hints = isParent ? undefined : authoredHints(draft.hints);
    const draftConcepts = concepts.filter(c => item.conceptIds.includes(c.id));
    const basis = dedupeBy(
      [...witnesses.values()]
        .filter(w => draftConcepts.some(c => c.id === w.id) || w.id === sourceQuestionId || (draft.sourceIds ?? []).includes(w.id))
        .map(w => ({ id: w.id, rev: w.rev, epoch: w.epoch, type: w.type.split(':')[0]! })),
      w => w.id,
    );
    if (draft.format !== undefined && draft.format !== 'text' && draft.format !== 'interactive') invalid('format', '题目形式无效。');
    const interaction = opt(draft.interaction, v => jsonObject(v, 'interaction'));
    const title = draft.title?.trim() || safeSlice(item.prompt, 80);
    const sub = parent
      ? buildSubQuestionAsset({ learner: input.learner!, parent, title, prompt: item.prompt, answer, ...compact({ rubric }) })
      : null;
    if (sub?.basis) basis.push(...sub.basis);
    const blocks = [
      ...(sub?.blocks ?? [
        { id: 'prompt', parentId: null, body: { kind: 'text', text: item.prompt } },
        ...(isParent
          ? []
          : [
              { id: 'answer', parentId: null, body: { kind: 'text', text: `参考答案：${answer}${rubric ? `\n评分要点：${rubric}` : ''}` } },
            ]),
      ]),
      ...(interaction ? [{ id: 'interaction', parentId: null, body: { kind: 'interaction', view: interaction } }] : []),
      ...(explanation ? [{ id: 'explanation', parentId: null, body: { kind: 'text', text: explanation } }] : []),
      ...(hints?.length
        ? [{ id: 'hints', parentId: null, body: { kind: 'text', text: hints.map((h, n) => `提示 L${n + 1}：${h}`).join('\n') } }]
        : []),
    ];
    const asset = {
      kind: 'question',
      title,
      promptBlockId: 'prompt',
      blocks,
      ...compact({
        response_schema: jsonArray32(draft.response_schema, 'response_schema', '作答位'),
        assessment_contract: jsonArray32(draft.assessment_contract, 'assessment_contract', '评估标准'),
        basis: basis.length ? basis : undefined,
      }),
    };
    guard('drafts', '题目不符合题库事实契约。', () => {
      const parsed = parseQuestionWrite({ id, asset, purpose });
      if (!('asset' in parsed)) throw new Error('题目缺少资产体。');
      if (parsed.asset.response_schema !== undefined && parsed.asset.assessment_contract !== undefined) {
        const frozen = freezeQuestionAssessment(parsed.asset, { id, rev: 1 as Revision }).items[0]!;
        for (const criterion of frozen.criteria)
          if (isExtendedQuestionEvaluator(criterion.evaluator)) validateExtendedQuestionCriterion(criterion, frozen.slots);
      }
      commands.push({
        key: `question-${entryKey}`,
        type: 'content.saveQuestion',
        input: { id, asset: parsed.asset, purpose } as unknown as JsonObject,
      });
    });
    if (isParent) continue;
    if (parent && 'order' in item) {
      commands.push({
        key: `part-of-${entryKey}`,
        type: 'content.createKnowledgeEdge',
        input: questionEdge(await contentStableId('content.authoredQuestionEdge', id, 'part_of', parent.id), purpose, {
          kind: 'part_of',
          from: { kind: 'question', sourceUse: questionUse },
          to: { kind: 'question', sourceUse: parent },
          sourceUses: [questionUse, parent],
          scope: `question-part:${item.order}`,
        }),
      });
    }
    commands.push({
      ...buildAuthoredQuestionMetaProposal({ id }, draft, {
        purpose,
        questionEpoch,
        basis,
        concepts: draftConcepts.map(c => ({ id: c.id, title: c.title })),
      }),
      key: `meta-${entryKey}`,
    });
    questions.push({ id, prompt: item.prompt, draftIndex: item.draftIndex, ...compact({ difficulty: draft.difficulty || undefined }) });
    const addEdge = async (kind: string, name: string, to: Witness, extra: JsonObject = {}) => {
      const targetKind = authoringEndpointKind(to) ?? invalid('witnesses', '知识边端点体裁无效。');
      const target = authoringSourceUse(to);
      const edgeId = await contentStableId('content.authoredQuestionEdge', id, kind, to.id, String(to.rev));
      commands.push({
        key: `${name}-${entryKey}`,
        type: 'content.createKnowledgeEdge',
        input: questionEdge(edgeId, purpose, {
          kind,
          from: { kind: 'question', sourceUse: questionUse },
          to: { kind: targetKind, sourceUse: target },
          sourceUses: [questionUse, target],
          scope: safeSlice(draft.variantRationale ?? draft.mistakeReason ?? draft.explanation ?? item.prompt, 1000),
          ...extra,
        }),
      });
    };
    for (const concept of draftConcepts) await addEdge('targets_concept', `concept-${concept.id}`, concept);
    if (sourceQuestion)
      await addEdge('variant_of', 'variant', sourceQuestion, { variant: authoredVariant(draft, factId(sourceQuestion.id)) });
    const mistake = input.mistakeWitnessId === undefined ? undefined : witnesses.get(input.mistakeWitnessId);
    if (mistake && ['work', 'claim'].includes(authoringEndpointKind(mistake) ?? '')) await addEdge('addresses_pitfall', 'mistake', mistake);
  }
  return { questions, commands };
}
