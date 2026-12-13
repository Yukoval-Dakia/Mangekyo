import { factId, type FactId, type StudyMethodStepKindWire, type StudyMethodStepWire, type StudyMethodTemplateWire } from '@mangekyo/kernel';
import { choice, compact, fields, jsonDeepEqual, key, list, opt, positiveInt, record, requireIso, text } from './parse.ts';

export const studyMethodStepKinds = [
  'predict', 'try_first', 'worked_example', 'faded_example', 'counterexample',
  'teach_companion', 'independent_check', 'independent_transfer', 'self_explanation', 'reflection_summary',
] as const;
export const studyMethodAuthors = ['learner', 'companion', 'co_created'] as const;

export class StudyMethodInvariantError extends Error {
  override name = 'StudyMethodInvariantError';
}

export type StudyMethodStepKind = StudyMethodStepKindWire;
export type StudyMethodAuthor = StudyMethodTemplateWire['author'];
export type StudyMethodStep = StudyMethodStepWire;
export type StudyMethodTemplate = StudyMethodTemplateWire;
export type StudyMethodTemplateRevisionPatch = {
  readonly name?: string; readonly goal?: string; readonly disciplineTags?: readonly string[];
  readonly steps?: readonly StudyMethodStep[]; readonly observationRequirements?: readonly string[]; readonly author?: StudyMethodAuthor;
};
export type StudyMethodPlanStepInstance = StudyMethodStep & { readonly stepIndex: number; readonly status: 'pending' };
export type StudyMethodPlanInstance = {
  readonly instanceId: string; readonly templateId: string; readonly templateVersion: number; readonly templateName: string;
  readonly goal: string; readonly targetConceptIds: readonly FactId[]; readonly instantiatedAtIso: string;
  readonly observationRequirements: readonly string[]; readonly steps: readonly StudyMethodPlanStepInstance[]; readonly frozen: true;
};

const REVISION_FIELDS = ['name', 'goal', 'disciplineTags', 'steps', 'observationRequirements', 'author'] as const;
export const studyMethodTemplateFields = ['templateId', 'version', ...REVISION_FIELDS, 'replacesVersion', 'undoToken'] as const;
const textList = (value: unknown, label: string): readonly string[] => Object.freeze(list(value).map(entry => text(entry, label)));
const conceptIdList = (value: unknown): readonly FactId[] => list(value).map(id => factId(text(id, '目标概念标识')));

function parseInstanceId(value: unknown): string {
  const id = text(value, '执行实例标识');
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw new Error('执行实例标识格式无效。');
  return id;
}

function parseStep(value: unknown, seenIds: Set<string>, extraKeys: readonly string[] = []): StudyMethodStep {
  const row = record(value);
  fields(row, 'stepId', 'kind', 'title', 'promptHint', 'observationRequired', 'blocksSpoiler', 'maxMinutes', ...extraKeys);
  const stepId = key(row.stepId);
  if (seenIds.has(stepId)) throw new Error(`学法步骤标识重复：${stepId}。`);
  seenIds.add(stepId);
  if (typeof row.observationRequired !== 'boolean' || typeof row.blocksSpoiler !== 'boolean') throw new Error('学法步骤观测与防剧透开关须为布尔值。');
  const maxMinutes = opt(row.maxMinutes, v => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 120) throw new Error('学法步骤时长上限必须是 1..120 内的整数分钟。');
    return v;
  });
  return Object.freeze(compact({
    stepId, kind: choice(row.kind, studyMethodStepKinds, '学法步骤类型'), title: text(row.title, '学法步骤标题'),
    promptHint: text(row.promptHint, '学法步骤提示'), observationRequired: row.observationRequired, blocksSpoiler: row.blocksSpoiler, maxMinutes,
  }));
}

function parseValidatedSteps<T extends StudyMethodStep>(raw: unknown, label: string, build: (entry: unknown, index: number, seen: Set<string>) => T): readonly T[] {
  const rawSteps = list(raw);
  if (rawSteps.length < 2 || rawSteps.length > 8) throw new Error(`${label}步骤数量须在 2..8 之间。`);
  const seen = new Set<string>();
  const steps = Object.freeze(rawSteps.map((entry, idx) => build(entry, idx, seen)));
  const violation = steps.find((step, i) => step.kind === 'teach_companion' &&
    !steps.slice(i + 1).some(s => (s.kind === 'independent_transfer' || s.kind === 'independent_check') && s.blocksSpoiler));
  if (violation) {
    throw new StudyMethodInvariantError(`学法步骤 ${violation.stepId}（teach_companion）之后必须安排至少一个 blocksSpoiler=true 的 independent_transfer 或 independent_check 步骤。`);
  }
  return steps;
}

export function methodUndoToken(id: string, version: number, from?: number) {
  const base = `undo:method-template:${id}:v${version}` as const;
  return from === undefined ? base : `${base}:from-v${from}` as const;
}

export function parseStudyMethodTemplate(input: unknown): StudyMethodTemplate {
  const row = record(input);
  fields(row, ...studyMethodTemplateFields);
  const templateId = key(row.templateId);
  const version = positiveInt(row.version, '学法模板版本');
  const replacesVersion = opt(row.replacesVersion, v => positiveInt(v, '替代版本'));
  if (replacesVersion !== undefined && replacesVersion >= version) throw new Error('替代版本必须严格小于当前版本号。');
  const undoToken = opt(row.undoToken, v => {
    const candidate = text(v, '撤销令牌');
    if (!/^undo:method-template:/.test(candidate)) throw new Error('学法模板撤销令牌必须以 undo:method-template: 开头。');
    return candidate as StudyMethodTemplateWire['undoToken'];
  });
  if (undoToken !== undefined && replacesVersion !== undefined && undoToken !== methodUndoToken(templateId, version, replacesVersion)) {
    throw new Error('学法模板撤销令牌与版本链不匹配。');
  }
  return Object.freeze(compact({
    templateId, version, name: text(row.name, '学法模板名称'), goal: text(row.goal, '学法模板目标'),
    disciplineTags: textList(row.disciplineTags, '学科标签'),
    steps: parseValidatedSteps(row.steps, '学法模板', (entry, _, seen) => parseStep(entry, seen)),
    observationRequirements: textList(row.observationRequirements, '观测要求'),
    author: choice(row.author, studyMethodAuthors, '学法模板作者'), replacesVersion, undoToken,
  }));
}

export function reviseStudyMethodTemplate(previous: StudyMethodTemplate, patch: StudyMethodTemplateRevisionPatch): StudyMethodTemplate {
  const base = parseStudyMethodTemplate(previous);
  const delta = record(patch);
  fields(delta, ...REVISION_FIELDS);
  if (!REVISION_FIELDS.some(field => delta[field] !== undefined && !jsonDeepEqual(delta[field], base[field]))) {
    throw new Error('学法模板修订需要至少一项实质变更。');
  }
  const nextVersion = base.version + 1;
  return parseStudyMethodTemplate({
    templateId: base.templateId, version: nextVersion,
    ...Object.fromEntries(REVISION_FIELDS.map(field => [field, delta[field] === undefined ? base[field] : delta[field]])),
    replacesVersion: base.version, undoToken: methodUndoToken(base.templateId, nextVersion, base.version),
  });
}

export function instantiateStudyMethodPlan(
  template: StudyMethodTemplate,
  context: { readonly instanceId: string; readonly instantiatedAtIso: string; readonly targetConceptIds?: readonly FactId[] },
): StudyMethodPlanInstance {
  const parsed = parseStudyMethodTemplate(template);
  const ctx = record(context);
  fields(ctx, 'instanceId', 'instantiatedAtIso', 'targetConceptIds');
  return Object.freeze({
    instanceId: parseInstanceId(ctx.instanceId), templateId: parsed.templateId, templateVersion: parsed.version, templateName: parsed.name,
    goal: parsed.goal, instantiatedAtIso: requireIso(ctx.instantiatedAtIso, '实例化时间'), observationRequirements: parsed.observationRequirements,
    targetConceptIds: Object.freeze(ctx.targetConceptIds === undefined ? [] : [...new Set(conceptIdList(ctx.targetConceptIds))]),
    steps: Object.freeze(parsed.steps.map((step, stepIndex) => Object.freeze({ ...step, stepIndex, status: 'pending' as const }))),
    frozen: true as const,
  });
}

/** Validate one frozen plan instance stored inside a classroom fact; facts survive later template edits verbatim. */
export function parseStudyMethodPlanInstance(input: unknown): StudyMethodPlanInstance {
  const row = record(input);
  fields(row, 'instanceId', 'templateId', 'templateVersion', 'templateName', 'goal', 'targetConceptIds', 'instantiatedAtIso', 'observationRequirements', 'steps', 'frozen');
  if (row.frozen !== true) throw new Error('学法执行实例必须冻结。');
  const steps = parseValidatedSteps(row.steps, '学法执行实例', (entry, stepIndex, seen) => {
    const step = parseStep(entry, seen, ['stepIndex', 'status']);
    const extra = record(entry);
    if (extra.stepIndex !== stepIndex) throw new Error('学法执行实例步骤序号无效。');
    if (extra.status !== 'pending') throw new Error('学法执行实例步骤必须保持待办。');
    return Object.freeze({ ...step, stepIndex, status: 'pending' as const });
  });
  return Object.freeze({
    instanceId: parseInstanceId(row.instanceId), templateId: key(row.templateId), templateVersion: positiveInt(row.templateVersion, '模板版本'),
    templateName: text(row.templateName, '模板名称'), goal: text(row.goal, '学法模板目标'),
    targetConceptIds: Object.freeze(conceptIdList(row.targetConceptIds)),
    instantiatedAtIso: requireIso(row.instantiatedAtIso, '实例化时间'), observationRequirements: textList(row.observationRequirements, '观测要求'),
    steps, frozen: true as const,
  });
}

const mkStep = (stepId: string, kind: StudyMethodStepKind, title: string, promptHint: string, observationRequired: boolean, blocksSpoiler: boolean, maxMinutes: number): StudyMethodStep =>
  ({ stepId, kind, title, promptHint, observationRequired, blocksSpoiler, maxMinutes });

const predictCounterexampleCheck = parseStudyMethodTemplate({
  templateId: 'predict_counterexample_check', version: 1, name: '预测-反例-独立检验',
  goal: '先暴露直觉假设，再用反例校准边界，最后通过独立检验确认掌握。',
  disciplineTags: ['stem', 'general'], author: 'co_created',
  observationRequirements: ['learner_prediction', 'counterexample_response', 'independent_check_result'],
  steps: [
    mkStep('predict_1', 'predict', '先做直觉预测', '给出结论预测并写下依据，不提前看解析。', true, true, 5),
    mkStep('counterexample_2', 'counterexample', '反例冲击与边界修正', '检验极端或反例情形并修正原假设。', true, true, 6),
    mkStep('check_3', 'independent_check', '无提示独立检验', '在不展示答案的前提下独立完成同结构检验题。', true, true, 8),
    mkStep('reflect_4', 'reflection_summary', '一句话边界总结', '记录最易混淆的前提条件与适用边界。', false, false, 3),
  ],
});
const workedFadedIndependent = parseStudyMethodTemplate({
  templateId: 'worked_faded_independent', version: 1, name: '样例-渐隐-独立完成',
  goal: '先观察完整示范，再补全渐隐关键步，最后独立完成迁移检验。',
  disciplineTags: ['stem', 'coding', 'general'], author: 'co_created',
  observationRequirements: ['faded_step_completion', 'independent_check_result', 'self_explanation_note'],
  steps: [
    mkStep('worked_1', 'worked_example', '精读标准样例', '拆解样例中每一步转化的触发条件。', false, false, 5),
    mkStep('faded_2', 'faded_example', '渐隐空步补全', '独立补全被隐去的关键推导或代码段。', true, true, 6),
    mkStep('independent_3', 'independent_check', '独立整题检验', '屏蔽提示与答案，独立完成新变式检验。', true, true, 10),
    mkStep('explain_4', 'self_explanation', '自解释关键决策', '用自己的话说明关键一步为何成立。', true, false, 4),
  ],
});
const teachCompanionTransfer = parseStudyMethodTemplate({
  templateId: 'teach_companion_transfer', version: 1, name: '费曼教导-独立迁移检验',
  goal: '通过先试做与向学伴讲透原理暴露盲区，再以防剧透独立迁移检验闭环验证。',
  disciplineTags: ['general', 'stem', 'humanities'], author: 'co_created',
  observationRequirements: ['initial_attempt', 'teach_companion_transcript', 'independent_transfer_result'],
  steps: [
    mkStep('try_1', 'try_first', '先试做探底', '独立尝试起步并标出卡点。', true, true, 5),
    mkStep('teach_2', 'teach_companion', '费曼讲给学伴听', '用自己的语言向学伴讲解原理并回应追问。', true, true, 8),
    mkStep('transfer_3', 'independent_transfer', '防剧透独立迁移检验', '在新情境下屏蔽提示与答案，独立完成迁移题。', true, true, 10),
    mkStep('summary_4', 'reflection_summary', '沉淀迁移口诀', '提炼跨情境可复用的判断条件。', false, false, 3),
  ],
});

export const builtInStudyMethodTemplates: readonly StudyMethodTemplate[] = Object.freeze([predictCounterexampleCheck, workedFadedIndependent, teachCompanionTransfer]);
export const builtInStudyMethodTemplateById: Readonly<Record<'predict_counterexample_check' | 'worked_faded_independent' | 'teach_companion_transfer', StudyMethodTemplate>> = Object.freeze({
  predict_counterexample_check: predictCounterexampleCheck, worked_faded_independent: workedFadedIndependent, teach_companion_transfer: teachCompanionTransfer,
});
