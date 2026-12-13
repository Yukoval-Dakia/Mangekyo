import { teachingSkillSections } from '../skill-content.ts';
import { cleanBody, cleanText, isRecord, stringList, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import {
  AuthoringError, mapTeachingErrorToAuthoringError, runBackgroundSkill, type AuthoringUsage, type BackgroundSkillOptions,
} from '../authoring-shared.ts';
import { submittedInputIds, validateInteractiveArtifactV1, type InteractiveArtifactV1 } from '@mangekyo/presentation-runtime';
import {
  sanitizeAssessmentContract, sanitizeMkxQuestion, sanitizeResponseSchema, type MkxQuestionFields,
} from './question-assessment-contract.ts';
import { hasPythonCalculation, numericAnswerValue } from '../python-ast-check.ts';
import {
  canSaveAuthoredQuestion, verifyAuthoredQuestionDraft, type AuthoredQuestionVerification, type PythonCheckVerifier,
} from './question-verifier-skill.ts';
import { passesRigorCheck, questionPromptWithMaterials, rigorSelfCheck, type QuestionDiscipline } from './question-rigor.ts';
import type { ConceptAuthoringContext } from './textbook-author-skill.ts';

export type { AuthoredQuestionVerification, PythonCheckVerifier } from './question-verifier-skill.ts';
export { isSelfContainedPrompt } from './question-rigor.ts';
export type { InteractiveArtifactV1 } from '@mangekyo/kernel';
export type QuestionAuthorMode = 'concept_gap' | 'mistake_variant';
export type QuestionAuthorFormat = 'text' | 'interactive' | 'auto';
export type QuestionDifficulty = 'foundation' | 'standard' | 'challenge';
export type AuthoredQuestionVariantRelation = 'single_condition' | 'representation_transfer' | 'numbers_only' | 'confusable';
export type AuthoredQuestionSpoilsNext = 'none' | 'former' | 'latter' | 'unknown';
export type AuthoredQuestionVariant = {
  readonly relation: AuthoredQuestionVariantRelation; readonly preserved: readonly string[];
  readonly changed: readonly string[]; readonly spoilsNext: AuthoredQuestionSpoilsNext;
};
export type AuthoredQuestionDiscriminator = {
  readonly term: string; readonly scope: string; readonly change: string;
  readonly before: string; readonly after: readonly [string, string];
};
export type AuthoredQuestionPart = {
  readonly label: string; readonly prompt: string; readonly answer: string;
  readonly rubric?: string | readonly string[]; readonly explanation?: string;
  readonly hints?: AuthoredQuestionDraft['hints']; readonly conceptIds?: readonly string[];
  readonly pythonCheck?: string; readonly variant?: AuthoredQuestionVariant;
};
export type AuthoredQuestionDraft = MkxQuestionFields & {
  readonly mode: QuestionAuthorMode; readonly title: string; readonly prompt: string; readonly answer: string;
  readonly explanation: string; readonly rubric: readonly string[]; readonly hints: readonly [string, string, string];
  readonly difficulty: QuestionDifficulty; readonly conceptIds: readonly string[]; readonly sourceIds: readonly string[];
  readonly sourceQuestionId?: string; readonly errorStage?: string; readonly mistakeReason?: string;
  readonly variantRationale?: string; readonly variant?: AuthoredQuestionVariant; readonly discriminator?: AuthoredQuestionDiscriminator;
  readonly pythonCheck?: string; readonly format?: 'text' | 'interactive'; readonly interaction?: InteractiveArtifactV1;
  readonly parts?: readonly AuthoredQuestionPart[]; readonly verification: AuthoredQuestionVerification;
};
export type QuestionAuthorOptions = BackgroundSkillOptions & {
  readonly mode: QuestionAuthorMode; readonly count?: number; readonly format?: QuestionAuthorFormat;
  readonly mkxCanary?: boolean;
  readonly verify?: boolean; readonly pythonVerifier?: PythonCheckVerifier;
  readonly validateInteraction?: (artifact: unknown) => { readonly ok: true } | { readonly ok: false; readonly error: string };
};
export type QuestionAuthorResult = { readonly questions: readonly AuthoredQuestionDraft[]; readonly usage: AuthoringUsage };

type SanitizedQuestionCandidate = Omit<AuthoredQuestionDraft, 'verification'>;
type QuestionContext = ConceptAuthoringContext & { readonly discipline_context?: QuestionDiscipline };
type AuthorTaskInput = {
  readonly mkxCanary?: boolean;
  readonly context: QuestionContext; readonly mode: QuestionAuthorMode; readonly count: number;
  readonly format: QuestionAuthorFormat; readonly validateInteraction?: QuestionAuthorOptions['validateInteraction'];
};

const variantRelations = new Set<AuthoredQuestionVariantRelation>(['single_condition', 'representation_transfer', 'numbers_only', 'confusable']);
const spoilsNextValues = new Set<AuthoredQuestionSpoilsNext>(['none', 'former', 'latter', 'unknown']);
const normalizedPrompt = (v: string) => cleanBody(v, 8_000);
const questionText = teachingSkillSections('question-author-skill');
const interactiveInstructions = questionText('interaction');

function systemPrompt(mode: QuestionAuthorMode, count: number, format: QuestionAuthorFormat, mkxCanary = false): string {
  const mkx = mkxCanary && format !== 'text';
  const block = mkx ? 'mkx' : 'interaction';
  const schema = ',"' + block + '":object,"response_schema":[object],"assessment_contract":[object]';
  const requirement = format === 'interactive' ? 'required' : 'optional';
  const instructions = mkx ? [questionText('mkx'), questionText('mkx-' + requirement)] :
    [questionText('interaction-' + requirement), interactiveInstructions];
  return [
    questionText('role'),
    mode === 'concept_gap'
      ? questionText('concept-gap')
      : questionText('variant'),
    questionText('python-check'),
    rigorSelfCheck,
    ...(format === 'text' ? [] : instructions),
    questionText('count-and-hints').replace('{{count}}', String(count)),
    ...(format === 'interactive' ? [] : [questionText('composite')]),
    questionText('schema')
      .replace('{{parts}}', format === 'interactive' ? '' : ',"parts"?:[object]')
      .replace('{{interaction}}', format === 'text' ? '' : schema),
  ].join('\n');
}

function sanitizeVariant(raw: unknown): AuthoredQuestionVariant | undefined {
  if (!isRecord(raw)) return undefined;
  const relation =
    typeof raw.relation === 'string' && variantRelations.has(raw.relation as AuthoredQuestionVariantRelation)
      ? (raw.relation as AuthoredQuestionVariantRelation)
      : null;
  const preserved = stringList(raw.preserved, 12, 240),
    changed = stringList(raw.changed, 12, 240);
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

function cleanPythonCheck(value: unknown) {
  const expression = typeof value === 'string' ? value.trim() : '';
  return expression.length <= 500 && hasPythonCalculation(expression) ? expression : undefined;
}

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

function sanitizeParts(
  raw: unknown, concepts: ReadonlySet<string>, shared: string, calculatorAllowed?: boolean,
): readonly AuthoredQuestionPart[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) return null;
  const parts: AuthoredQuestionPart[] = [],
    labels = new Set<string>();
  for (const v of raw) {
    if (!isRecord(v)) return null;
    const label = cleanText(v.label, 40),
      prompt = questionPromptWithMaterials(v),
      answer = cleanBody(v.answer, 4_000);
    if (!label || !prompt || !answer || labels.has(label)) return null;
    if (!passesRigorCheck(v.rigor, shared + '\n' + prompt, calculatorAllowed)) return null;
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
  { context, mode, format, validateInteraction, mkxCanary }: AuthorTaskInput,
): SanitizedQuestionCandidate[] {
  if (!Array.isArray(raw.questions)) throw new AuthoringError('model_failed', '没能生成题目，请再试一次。');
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
      prompt = questionPromptWithMaterials(item, 8_000, raw),
      answer = cleanBody(item.answer, 4_000),
      explanation = cleanBody(item.explanation, 8_000),
      hints = sanitizeHints(item.hints);
    const promptKey = normalizedPrompt(prompt);
    if (!title || !prompt || !answer || !explanation || !hints || existing.has(promptKey)) continue;
    const calculatorAllowed = context.discipline_context?.calculatorAllowed;
    const wantsMkx = mkxCanary && format !== 'text' && item.mkx !== undefined;
    const mkx = wantsMkx ? sanitizeMkxQuestion(item) : null;
    if (wantsMkx && (!mkx || item.interaction !== undefined || item.parts !== undefined)) continue;
    const interactionPayload = format === 'text' || item.interaction === undefined ? null : sanitizeInteraction(item, validateInteraction);
    if (!passesRigorCheck(item.rigor, prompt, calculatorAllowed, interactionPayload?.interaction ?? mkx?.mkx)) continue;
    const parts = item.parts === undefined ? undefined : sanitizeParts(item.parts, concepts, prompt, calculatorAllowed);
    if (
      parts === null ||
      (parts &&
        (format === 'interactive' ||
          item.interaction !== undefined ||
          item.response_schema !== undefined ||
          item.assessment_contract !== undefined))
    )
      continue;
    if (format === 'interactive' && !interactionPayload && !mkx) continue;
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
      ...(mkx ? { format: 'interactive' as const, ...mkx } : interactionPayload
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
  buildPrompt: ({ context, mode, count, format, mkxCanary }) => [
    { role: 'system', content: systemPrompt(mode, count, format, mkxCanary) },
    { role: 'user', content: `请围绕「${context.topic.trim() || '当前错题'}」出题。上下文：\n${JSON.stringify(context)}` },
  ],
  parse(extracted, _raw, input) {
    const candidates = sanitizeQuestions(extracted, input).slice(0, input.count);
    if (!candidates.length) throw new AuthoringError('model_failed', '新题还没通过检查，请再试一次。');
    return candidates;
  },
};

export async function authorQuestionsWithModel(
  context: QuestionContext,
  options: QuestionAuthorOptions,
): Promise<QuestionAuthorResult> {
  if (options.mode === 'mistake_variant' && !context.sourceQuestion?.prompt?.trim())
    throw new AuthoringError('invalid_input', '错题同构变式需要非空原题题干。');
  const count = Math.max(1, Math.min(3, Math.trunc(options.count ?? (options.mode === 'concept_gap' ? 2 : 1))));
  const mkxCanary = options.mkxCanary === true;
  const format = options.format ?? (mkxCanary ? 'auto' : 'text');
  try {
    const { output: candidates, usage } = await runBackgroundSkill(
      QuestionAuthorSkill,
      { context, mode: options.mode, count, format, mkxCanary, validateInteraction: options.validateInteraction },
      options,
    );
    const verified = await Promise.all(
      candidates.map(async (c, index) => ({
        ...c,
        verification: await verifyAuthoredQuestionDraft(
          {
            ...c, topic: context.topic,
            ...(context.discipline_context && { discipline_context: context.discipline_context }),
            ...(c.parts && {
              prompt: [c.prompt, ...c.parts.map(p => `${p.label} ${p.prompt}`)].join('\n\n'),
              partAnswers: c.parts.map(p => p.answer),
              partPythonChecks: c.parts.flatMap(p => (p.pythonCheck ? [p.pythonCheck] : [])),
            }),
          },
          { ...options, ...(options.requestId !== undefined ? { requestId: `${options.requestId}:${index}` } : {}) },
        ),
      })),
    );
    const questions = verified.filter(q => canSaveAuthoredQuestion(q.verification));
    if (!questions.length) throw new AuthoringError('model_failed', '本次生成的题目均存在实质答案冲突，未加入题库。');
    return { questions, usage };
  } catch (error) {
    throw mapTeachingErrorToAuthoringError(error);
  }
}
