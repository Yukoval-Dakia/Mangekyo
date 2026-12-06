import { cleanBody, cleanText, isRecord, stringList, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import {
  AuthoringError,
  mapTeachingErrorToAuthoringError,
  runBackgroundSkill,
  type AuthoringUsage,
  type BackgroundSkillOptions,
} from '../authoring-shared.ts';
import { submittedInputIds, validateInteractiveArtifactV1, type InteractiveArtifactV1 } from '@mangekyo/kernel';
import { sanitizeAssessmentContract, sanitizeResponseSchema } from './question-assessment-contract.ts';
import { numericAnswerValue } from '../python-ast-check.ts';
import { verifyAuthoredQuestionDraft, type AuthoredQuestionVerification, type PythonCheckVerifier } from './question-verifier-skill.ts';
import type { ConceptAuthoringContext } from './textbook-author-skill.ts';

export type { AuthoredQuestionVerification, PythonCheckVerifier } from './question-verifier-skill.ts';
export type { InteractiveArtifactV1 } from '@mangekyo/kernel';
export type QuestionAuthorMode = 'concept_gap' | 'mistake_variant';
export type QuestionAuthorFormat = 'text' | 'interactive' | 'auto';
export type QuestionDifficulty = 'foundation' | 'standard' | 'challenge';
export type AuthoredQuestionVariantRelation = 'single_condition' | 'representation_transfer' | 'numbers_only' | 'confusable';
export type AuthoredQuestionSpoilsNext = 'none' | 'former' | 'latter' | 'unknown';
export type AuthoredQuestionVariant = {
  readonly relation: AuthoredQuestionVariantRelation;
  readonly preserved: readonly string[];
  readonly changed: readonly string[];
  readonly spoilsNext: AuthoredQuestionSpoilsNext;
};
export type AuthoredQuestionDiscriminator = {
  readonly term: string;
  readonly scope: string;
  readonly change: string;
  readonly before: string;
  readonly after: readonly [string, string];
};
export type AuthoredQuestionPart = {
  readonly label: string;
  readonly prompt: string;
  readonly answer: string;
  readonly rubric?: string | readonly string[];
  readonly explanation?: string;
  readonly hints?: AuthoredQuestionDraft['hints'];
  readonly conceptIds?: readonly string[];
  readonly pythonCheck?: string;
  readonly variant?: AuthoredQuestionVariant;
};
export type AuthoredQuestionDraft = {
  readonly mode: QuestionAuthorMode;
  readonly title: string;
  readonly prompt: string;
  readonly answer: string;
  readonly explanation: string;
  readonly rubric: readonly string[];
  readonly hints: readonly [string, string, string];
  readonly difficulty: QuestionDifficulty;
  readonly conceptIds: readonly string[];
  readonly sourceIds: readonly string[];
  readonly sourceQuestionId?: string;
  readonly errorStage?: string;
  readonly mistakeReason?: string;
  readonly variantRationale?: string;
  readonly variant?: AuthoredQuestionVariant;
  readonly discriminator?: AuthoredQuestionDiscriminator;
  readonly pythonCheck?: string;
  readonly format?: 'text' | 'interactive';
  readonly interaction?: InteractiveArtifactV1;
  readonly response_schema?: readonly Record<string, unknown>[];
  readonly assessment_contract?: readonly Record<string, unknown>[];
  readonly parts?: readonly AuthoredQuestionPart[];
  readonly verification: AuthoredQuestionVerification;
};
export type QuestionAuthorOptions = BackgroundSkillOptions & {
  readonly mode: QuestionAuthorMode;
  readonly count?: number;
  readonly format?: QuestionAuthorFormat;
  readonly verify?: boolean;
  readonly pythonVerifier?: PythonCheckVerifier;
  readonly validateInteraction?: (artifact: unknown) => { readonly ok: true } | { readonly ok: false; readonly error: string };
};
export type QuestionAuthorResult = { readonly questions: readonly AuthoredQuestionDraft[]; readonly usage: AuthoringUsage };

type SanitizedQuestionCandidate = Omit<AuthoredQuestionDraft, 'verification'>;
type AuthorTaskInput = {
  readonly context: ConceptAuthoringContext;
  readonly mode: QuestionAuthorMode;
  readonly count: number;
  readonly format: QuestionAuthorFormat;
  readonly validateInteraction?: QuestionAuthorOptions['validateInteraction'];
};

const variantRelations = new Set<AuthoredQuestionVariantRelation>([
  'single_condition',
  'representation_transfer',
  'numbers_only',
  'confusable',
]);
const spoilsNextValues = new Set<AuthoredQuestionSpoilsNext>(['none', 'former', 'latter', 'unknown']);
const normalizedPrompt = (v: string) => cleanBody(v, 8_000);
const interactiveInstructions = [
  '若生成 interaction，必须是完整 JSON 对象并满足以下硬契约：顶层 {version:1, id, revision, title, fallback, sections:[{id,title,layout:"stack"|"columns",nodes:[...]}]}；id/revision 均 /^[a-z][a-z0-9_-]*$/；所有 section、node、scene.objects、selection.items 的 id 全图唯一；sections 1..12 个，每个 nodes 1..32 个。',
  '交互题必须包含至少一个可作答节点（selection 或 range），以及一个 intent:"submit" 的 action，其 inputs 引用这些作答节点。range.values 严格递增且 2..128 项，initial 是合法下标；selection.selected 引用合法且不重复的 item id；curve.source 指向同长度 range；listen.lanes 指向等长 beats selection。',
  '三类优先教学形态：①文言断句 selection layout:"passage"（items 为字间位置）配 multi-scheme-best@1；②节奏/序列选择 selection layout:"beats"（可加 listen）配 multi-scheme-best@1；③参数滑块 range + curve/scene 配 range-constraint@1 或 numeric-equivalence@1。',
  '同时给出 response_schema（每项 {slotId,schemaVersion,fields:[{path,kind}]}，kind 为 numeric|text|attachment|trace|structured，slotId 与作答节点同名）与 assessment_contract（每项 {criterionId,inputs:[{slotId,path}],evaluator:{id,version},parameters,maximum,missingEvidence}，不得含 source；evaluator 仅可用 multi-scheme-best@1、range-constraint@1、numeric-equivalence@1、selection-constraint@1）。',
  'multi-scheme-best parameters:{schemes:[{schemeId?,match?:"all"|"proportional",weight?(0<weight<=1),answers:[...]}]} 1..16 组，answers 长度等于 inputs 长度，每项是 AssessmentAnswerValue；range-constraint（单输入）parameters 为 {min,max,inclusiveMin?,inclusiveMax?} 或 {target,tolerance}；numeric-equivalence（单输入）parameters:{expected,tolerance,unit?,acceptedUnits?}；maximum 须为正数。answer 须可离开界面被独立盲解核对。',
];

function systemPrompt(mode: QuestionAuthorMode, count: number, format: QuestionAuthorFormat): string {
  return [
    '你是学习者的私人命题教师。每道题必须真实原创、可作答、答案与解析自洽；不得套静态模板、编造来源或只复述输入。',
    mode === 'concept_gap'
      ? '针对概念缺口与错因设计有区分度的原创练习，结合掌握度、来源和卡点，并避开 existingQuestionPrompts 中已有题干。'
      : '严格围绕 sourceQuestion 的核心考点与易错点生成同构变式：换情境、数值或问法，但不能换考点，也不能照抄原题；解析要说明原错法为何在此仍值得警惕。必须诚实输出 variant（preserved 与 changed 非空且互不重叠；若 relation 为 single_condition 则 changed 恰好 1 项；spoilsNext 为 "none"|"former"|"latter"|"unknown"，不能确定填 "unknown"），必要时附最小辨别对比 discriminator。',
    '若题型为可数值或逻辑验算的题目，可附一行纯 Python 验算表达式 pythonCheck（仅用基础算术、比较与 math/Fraction/Decimal，不含 import 或 lambda）。',
    ...(format === 'interactive'
      ? ['本批每道题都必须携带合法 interaction、response_schema、assessment_contract；不允许退回纯文字题。', ...interactiveInstructions]
      : format === 'auto'
        ? [
            '若某题适合交互表达，可携带合法 interaction、response_schema、assessment_contract；否则省略按普通文字题输出。',
            ...interactiveInstructions,
          ]
        : []),
    `恰好生成 ${count} 道题。hints 恰好三条：L1 仅给方向、单行且不超过25字；L2 给关键第一步；L3 给完整思路。`,
    ...(format === 'interactive'
      ? []
      : [
          '同一母题可用 parts 描述 1–6 个按顺序排列、可独立作答的小题。母题 prompt 只写共同题干，每小题含 label、prompt、answer，可附 rubric、explanation、三层 hints、conceptIds、pythonCheck、variant。普通单题省略 parts，组合题不混用交互契约。',
        ]),
    `仅输出 JSON：{"questions":[{"title":string,"prompt":string,"answer":string,"explanation":string,"rubric":[string],"hints":[string,string,string],"difficulty":"foundation"|"standard"|"challenge","conceptIds":[string],"sourceIds":[string],"errorStage":string,"mistakeReason":string,"variantRationale":string,"variant":{"relation":"single_condition"|"representation_transfer"|"numbers_only"|"confusable","preserved":[string],"changed":[string],"spoilsNext":"none"|"former"|"latter"|"unknown"},"discriminator":{"term":string,"scope":string,"change":string,"before":string,"after":[string,string]},"pythonCheck":string${format === 'interactive' ? '' : ',"parts"?:[object]'}${format === 'text' ? '' : ',"interaction":object,"response_schema":[object],"assessment_contract":[object]'}}]}。`,
  ].join('\n');
}

function sanitizeVariant(raw: unknown): AuthoredQuestionVariant | undefined {
  if (!isRecord(raw)) return undefined;
  const relation =
    typeof raw.relation === 'string' && variantRelations.has(raw.relation as AuthoredQuestionVariantRelation)
      ? (raw.relation as AuthoredQuestionVariantRelation)
      : null;
  const preserved = stringList(raw.preserved, 240, 12),
    changed = stringList(raw.changed, 240, 12);
  if (!relation || !preserved.length || !changed.length) return undefined;
  const pKeys = new Set(preserved.map(i => i.toLocaleLowerCase()));
  if (changed.some(i => pKeys.has(i.toLocaleLowerCase())) || (relation === 'single_condition' && changed.length !== 1)) return undefined;
  const s = raw.spoilsNext;
  const spoilsNext: AuthoredQuestionSpoilsNext | null =
    s == null || (typeof s === 'string' && !s.trim())
      ? 'unknown'
      : typeof s === 'string' && spoilsNextValues.has(s as AuthoredQuestionSpoilsNext)
        ? (s as AuthoredQuestionSpoilsNext)
        : null;
  return spoilsNext ? { relation, preserved, changed, spoilsNext } : undefined;
}

export function sanitizeContrast(
  raw: unknown,
): { readonly change: string; readonly before: string; readonly after: readonly [string, string] } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.after) || raw.after.length !== 2) return undefined;
  const change = cleanText(raw.change, 500),
    before = cleanText(raw.before, 500);
  const after0 = cleanText(raw.after[0], 500),
    after1 = cleanText(raw.after[1], 500);
  return change && before && after0 && after1 && after0 !== after1 ? { change, before, after: [after0, after1] } : undefined;
}

function sanitizeDiscriminator(raw: unknown): AuthoredQuestionDiscriminator | undefined {
  const contrast = sanitizeContrast(raw);
  if (!contrast || !isRecord(raw)) return undefined;
  const term = cleanText(raw.term, 120),
    scope = cleanText(raw.scope, 240);
  return term && scope ? { term, scope, ...contrast } : undefined;
}

const cleanPythonCheck = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim().length <= 500 ? v.trim() : undefined);

function sanitizeHints(raw: unknown): AuthoredQuestionDraft['hints'] | undefined {
  if (!Array.isArray(raw) || raw.length !== 3) return undefined;
  const [l1, l2, l3] = raw.map(v => cleanText(v, 1_600));
  return l1 && l2 && l3 && !/[\r\n\u2028\u2029]/u.test(l1) && [...l1].length <= 25 ? [l1, l2, l3] : undefined;
}

function contractConsistent(view: InteractiveArtifactV1, contract: readonly Record<string, unknown>[], answer: string): boolean {
  const nodes = new Map(view.sections.flatMap(s => s.nodes).map(n => [n.id, n]));
  const numAns = numericAnswerValue(answer);
  for (const c of contract) {
    const ev = c.evaluator as { id: string; version: string },
      key = `${ev.id}@${ev.version}`;
    const inputs = c.inputs as readonly { slotId: string }[],
      first = inputs.length === 1 ? nodes.get(inputs[0]!.slotId) : undefined;
    if (key === 'multi-scheme-best@1') {
      for (const sc of (c.parameters as { schemes: readonly { answers: readonly unknown[] }[] }).schemes) {
        for (let i = 0; i < sc.answers.length; i++) {
          const exp = sc.answers[i];
          if (
            !isRecord(exp) ||
            exp.kind !== 'structured' ||
            !isRecord(exp.value) ||
            (exp.value.kind !== 'selection' && exp.value.kind !== 'breaks')
          )
            continue;
          const node = nodes.get(inputs[i]?.slotId ?? '');
          if (!node || node.kind !== 'selection') return false;
          const items = new Set(node.items.map(it => it.id));
          if (!Array.isArray(exp.value.ids) || exp.value.ids.some(id => typeof id !== 'string' || !items.has(id))) return false;
        }
      }
    }
    if (numAns !== null && first) {
      const p = c.parameters as Record<string, unknown>;
      if (key === 'numeric-equivalence@1') {
        const exp =
          typeof p.expected === 'number' && Number.isFinite(p.expected)
            ? p.expected
            : typeof p.expected === 'string'
              ? numericAnswerValue(p.expected.trim())
              : null;
        const tol = typeof p.tolerance === 'number' && Number.isFinite(p.tolerance) ? p.tolerance : 0;
        if (exp !== null && Math.abs(numAns - exp) > tol) return false;
      } else if (key === 'range-constraint@1') {
        if (typeof p.min === 'number' && typeof p.max === 'number' && (numAns < p.min || numAns > p.max)) return false;
        if (
          !(typeof p.min === 'number' && typeof p.max === 'number') &&
          typeof p.target === 'number' &&
          typeof p.tolerance === 'number' &&
          Math.abs(numAns - p.target) > p.tolerance
        )
          return false;
      }
    }
  }
  return true;
}

function sanitizeInteraction(item: Record<string, unknown>, validate?: QuestionAuthorOptions['validateInteraction']) {
  const checked = validateInteractiveArtifactV1(item.interaction);
  if (!checked.ok || (validate && !validate(checked.view).ok)) return null;
  const responseSchema = sanitizeResponseSchema(item.response_schema, submittedInputIds(checked.view));
  const assessmentContract = responseSchema ? sanitizeAssessmentContract(item.assessment_contract, responseSchema) : null;
  if (
    !responseSchema ||
    !assessmentContract ||
    !contractConsistent(checked.view, assessmentContract, typeof item.answer === 'string' ? item.answer : '')
  )
    return null;
  return { interaction: checked.view, responseSchema, assessmentContract };
}

function sanitizeParts(raw: unknown, concepts: ReadonlySet<string>): readonly AuthoredQuestionPart[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) return null;
  const parts: AuthoredQuestionPart[] = [],
    labels = new Set<string>();
  for (const v of raw) {
    if (!isRecord(v)) return null;
    const label = cleanText(v.label, 40),
      prompt = cleanBody(v.prompt, 8_000),
      answer = cleanBody(v.answer, 4_000);
    if (!label || !prompt || !answer || labels.has(label)) return null;
    const explanation = cleanBody(v.explanation, 4_000);
    const rubric = Array.isArray(v.rubric)
      ? v.rubric.map(i => cleanText(i, 500))
      : v.rubric === undefined
        ? undefined
        : cleanBody(v.rubric, 8_000);
    const hints = sanitizeHints(v.hints),
      variant = sanitizeVariant(v.variant),
      pythonCheck = cleanPythonCheck(v.pythonCheck);
    if (
      (Array.isArray(rubric) ? rubric.length > 12 || rubric.some(i => !i) : rubric === '') ||
      (v.explanation !== undefined && !explanation) ||
      (v.hints !== undefined && !hints) ||
      (v.variant !== undefined && !variant) ||
      (v.conceptIds !== undefined && (!Array.isArray(v.conceptIds) || v.conceptIds.some(id => typeof id !== 'string')))
    )
      return null;
    labels.add(label);
    parts.push({
      label,
      prompt,
      answer,
      ...(explanation ? { explanation } : {}),
      ...(hints ? { hints } : {}),
      ...(pythonCheck ? { pythonCheck } : {}),
      ...(variant ? { variant } : {}),
      ...(rubric === undefined ? {} : { rubric }),
      ...(v.conceptIds === undefined ? {} : { conceptIds: whitelistedIds(v.conceptIds, concepts, 12) }),
    });
  }
  return parts;
}

function sanitizeQuestions(
  raw: Record<string, unknown>,
  { context, mode, format, validateInteraction }: AuthorTaskInput,
): SanitizedQuestionCandidate[] {
  if (!Array.isArray(raw.questions)) throw new AuthoringError('model_failed', '模型出题回复缺少 questions。');
  const concepts = new Set([
    ...(context.concept ? [context.concept.id] : []),
    ...(context.relatedConcepts?.map(c => c.id) ?? []),
    ...(context.sourceQuestion?.conceptIds ?? []),
  ]);
  const sources = new Set([
    ...(context.sourceSnippets?.map(s => s.id) ?? []),
    ...(context.concept ? [context.concept.id] : []),
    ...(context.sourceQuestion ? [context.sourceQuestion.id] : []),
    ...(context.witnessFactIds ?? []),
  ]);
  const existing = new Set(context.existingQuestionPrompts?.map(normalizedPrompt) ?? []);
  if (context.sourceQuestion?.prompt.trim()) existing.add(normalizedPrompt(context.sourceQuestion.prompt));
  const drafts: SanitizedQuestionCandidate[] = [];
  for (const item of raw.questions) {
    if (!isRecord(item)) continue;
    const title = cleanText(item.title, 240),
      prompt = cleanBody(item.prompt, 8_000),
      answer = cleanBody(item.answer, 4_000),
      explanation = cleanBody(item.explanation, 8_000),
      hints = sanitizeHints(item.hints);
    const promptKey = normalizedPrompt(prompt);
    if (!title || !prompt || !answer || !explanation || !hints || existing.has(promptKey)) continue;
    const interactionPayload = format === 'text' || item.interaction === undefined ? null : sanitizeInteraction(item, validateInteraction);
    const parts = item.parts === undefined ? undefined : sanitizeParts(item.parts, concepts);
    if (
      parts === null ||
      (parts &&
        (format === 'interactive' ||
          item.interaction !== undefined ||
          item.response_schema !== undefined ||
          item.assessment_contract !== undefined))
    )
      continue;
    if (format === 'interactive' && !interactionPayload) continue;
    const pythonCheck = cleanPythonCheck(item.pythonCheck),
      errorStage = cleanText(item.errorStage, 80) || context.sourceQuestion?.errorStage || undefined;
    const mistakeReason = cleanText(item.mistakeReason, 500),
      variantRationale = cleanText(item.variantRationale, 800);
    const variant = sanitizeVariant(item.variant),
      discriminator = sanitizeDiscriminator(item.discriminator);
    existing.add(promptKey);
    drafts.push({
      mode,
      title,
      prompt,
      answer,
      explanation,
      rubric: Array.isArray(item.rubric)
        ? item.rubric
            .map(v => cleanText(v, 500))
            .filter(Boolean)
            .slice(0, 12)
        : [],
      ...(parts ? { parts } : {}),
      hints,
      difficulty: item.difficulty === 'foundation' || item.difficulty === 'challenge' ? item.difficulty : 'standard',
      conceptIds: whitelistedIds(item.conceptIds, concepts, 12),
      sourceIds: whitelistedIds(item.sourceIds, sources, 12),
      ...(context.sourceQuestion ? { sourceQuestionId: context.sourceQuestion.id } : {}),
      ...(errorStage ? { errorStage } : {}),
      ...(mistakeReason ? { mistakeReason } : {}),
      ...(variantRationale ? { variantRationale } : {}),
      ...(variant ? { variant } : {}),
      ...(discriminator ? { discriminator } : {}),
      ...(pythonCheck ? { pythonCheck } : {}),
      ...(interactionPayload
        ? {
            format: 'interactive' as const,
            interaction: interactionPayload.interaction,
            response_schema: interactionPayload.responseSchema,
            assessment_contract: interactionPayload.assessmentContract,
          }
        : format === 'interactive' || format === 'auto'
          ? { format: 'text' as const }
          : {}),
    });
  }
  return drafts;
}

export const QuestionAuthorSkill: StructuredSkillSpec<AuthorTaskInput, SanitizedQuestionCandidate[]> = {
  id: 'question-author',
  mode: 'background_deep',
  autoRepairRounds: 0,
  buildPrompt: ({ context, mode, count, format }) => [
    { role: 'system', content: systemPrompt(mode, count, format) },
    { role: 'user', content: `请围绕「${context.topic.trim() || '当前错题'}」出题。上下文：\n${JSON.stringify(context)}` },
  ],
  parse(extracted, _raw, input) {
    const candidates = sanitizeQuestions(extracted, input).slice(0, input.count);
    if (!candidates.length) throw new AuthoringError('model_failed', '模型未返回通过校验的有效题目。');
    return candidates;
  },
};

export async function authorQuestionsWithModel(
  context: ConceptAuthoringContext,
  options: QuestionAuthorOptions,
): Promise<QuestionAuthorResult> {
  if (options.mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim())
    throw new AuthoringError('invalid_input', '错题同构变式需要非空原题题干。');
  const count = Math.max(1, Math.min(3, Math.trunc(options.count ?? (options.mode === 'concept_gap' ? 2 : 1))));
  const format = options.format ?? 'text';
  try {
    const { output: candidates, usage } = await runBackgroundSkill(
      QuestionAuthorSkill,
      { context, mode: options.mode, count, format, validateInteraction: options.validateInteraction },
      options,
    );
    const verified = await Promise.all(
      candidates.map(async (c, index) => ({
        ...c,
        verification: await verifyAuthoredQuestionDraft(
          c.parts
            ? {
                ...c,
                prompt: [c.prompt, ...c.parts.map(p => `${p.label} ${p.prompt}`)].join('\n\n'),
                partAnswers: c.parts.map(p => p.answer),
                partPythonChecks: c.parts.flatMap(p => (p.pythonCheck ? [p.pythonCheck] : [])),
              }
            : c,
          { ...options, ...(options.requestId !== undefined ? { requestId: `${options.requestId}:${index}` } : {}) },
        ),
      })),
    );
    const requireVerified = options.verify !== false;
    const questions = verified.filter(q => (requireVerified ? q.verification.status === 'verified' : q.verification.status !== 'conflict'));
    if (!questions.length) throw new AuthoringError('model_failed', '模型生成的题目未能通过独立验算或存在答案冲突。');
    return { questions, usage };
  } catch (error) {
    throw mapTeachingErrorToAuthoringError(error);
  }
}
