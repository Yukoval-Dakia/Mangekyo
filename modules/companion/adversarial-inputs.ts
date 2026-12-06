import { assetType, parseAsset, questionPrompt, questionSolutionFields } from '@mangekyo/module-content/views/asset-contract';
import { RequestError } from '@mangekyo/module-capture/views/request';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { type FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { independentConceptMasteryFromSnap } from '@mangekyo/module-learner/views/question-selection';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { isUlidToken } from './views/recall-budget.ts';

export type AdversarialSpotInput = {
  readonly questionId?: string; readonly title?: string; readonly prompt: string;
  readonly correctAnswer?: string; readonly correctSolution?: string;
  readonly conceptId?: string; readonly conceptTitle?: string;
  readonly errorStage?: string; readonly errorStageLabel?: string;
  readonly misconceptionSummary?: string; readonly learnerAnswer?: string; readonly sourceIds: readonly string[];
};
export type AdversarialRequestInput = {
  readonly kind: 'spot_the_flaw' | 'mastery_bridge';
  readonly questionId?: string; readonly attemptId?: string; readonly conceptId?: string;
  readonly targetConceptId?: string; readonly learnerStickingPoint?: string;
};
export type MasteryBridgeTarget = {
  readonly targetConceptId: string; readonly targetConceptTitle: string; readonly targetConceptSummary?: string;
  readonly masteredAnchors: readonly { readonly id: string; readonly kind: 'concept' | 'question' | 'method' | 'note'; readonly title: string; readonly summary?: string; readonly mastery: number }[];
};
export type PreparedAdversarialInput =
  | { readonly kind: 'spot_the_flaw'; readonly input: AdversarialSpotInput }
  | { readonly kind: 'mastery_bridge'; readonly input: MasteryBridgeTarget & { readonly learnerStickingPoint?: string } };

const STAGE_LABELS: Readonly<Record<string, string>> = {
  reading: '审题漏条件', modeling: '概念模型错误', strategy: '思路卡壳', execution: '计算或执行失误', expression: '表达规范丢分',
};
const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const clip = (t: string, limit: number) => t.replace(/\s+/g, ' ').trim().slice(0, limit) || undefined;
const text = (v: unknown) => (typeof v === 'string' ? clip(v, 500) : undefined);
const factTitleOf = (data: unknown) => (typeof record(data).title === 'string' ? clip(record(data).title as string, 120) : undefined);
const entityKind = (data: unknown): 'concept' | 'question' | 'method' | undefined => {
  const k = record(data).kind;
  return k === 'concept' || k === 'question' || k === 'method' ? k : undefined;
};
const optionalUlid = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined;
  if (!isUlidToken(value)) throw new RequestError(400, `${label}无效。`);
  return value;
};

export function parseAdversarialInput(raw: unknown): AdversarialRequestInput {
  const v = record(raw);
  if (v.kind !== 'spot_the_flaw' && v.kind !== 'mastery_bridge') throw new RequestError(400, '活动类型无效。');
  const questionId = optionalUlid(v.questionId, '题目标识');
  const attemptId = optionalUlid(v.attemptId, '作答标识');
  const conceptId = optionalUlid(v.conceptId, '概念标识');
  const targetConceptId = optionalUlid(v.targetConceptId, '目标概念标识');
  const learnerStickingPoint = text(v.learnerStickingPoint);
  return {
    kind: v.kind,
    ...(questionId !== undefined ? { questionId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(conceptId !== undefined ? { conceptId } : {}),
    ...(targetConceptId !== undefined ? { targetConceptId } : {}),
    ...(learnerStickingPoint !== undefined ? { learnerStickingPoint } : {}),
  };
}

export function prepareAdversarialInput(snap: FlowGraphSnapshot, request: AdversarialRequestInput): PreparedAdversarialInput {
  if (request.kind === 'spot_the_flaw') {
    const extracted = extractSpotTheFlawInput(snap, {
      ...(request.questionId !== undefined ? { questionId: request.questionId } : {}),
      ...(request.attemptId !== undefined ? { attemptId: request.attemptId } : {}),
      ...(request.conceptId !== undefined ? { conceptId: request.conceptId } : {}),
    });
    if (!extracted) throw new RequestError(404, '缺少可授权读取的题目与作答依据。', 'invalid_input');
    return { kind: 'spot_the_flaw', input: extracted };
  }
  if (request.targetConceptId === undefined) throw new RequestError(400, '桥接类比需要目标概念标识。', 'invalid_input');
  const bridge = extractMasteryBridgeInput(snap, { targetConceptId: request.targetConceptId });
  if (!bridge) throw new RequestError(404, '目标概念不存在或当前不可授权读取。', 'invalid_input');
  if (!bridge.masteredAnchors.length) throw new RequestError(400, '缺少已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点，无法生成个性化桥接类比。', 'invalid_input');
  return { kind: 'mastery_bridge', input: { ...bridge, ...(request.learnerStickingPoint !== undefined ? { learnerStickingPoint: request.learnerStickingPoint } : {}) } };
}

export function extractSpotTheFlawInput(
  snap: FlowGraphSnapshot, options: { questionId?: string; attemptId?: string; conceptId?: string },
): AdversarialSpotInput | undefined {
  let questionId = options.questionId;
  let errorStage: string | undefined;
  let learnerAnswer: string | undefined;
  const sourceIds: string[] = [];

  if (options.attemptId !== undefined) {
    const fact = snap.factsById.get(options.attemptId);
    if (!fact || fact.type !== workbookAttemptType) return undefined;
    let attempt: ReturnType<typeof workbookAttempt>;
    try { attempt = workbookAttempt(fact.data); } catch { return undefined; }
    const items = attempt.paper.questions.filter(q => q.sourceQuestionRef && (questionId === undefined || q.sourceQuestionRef.id === questionId));
    const feedbacks = attempt.feedback.filter(f => items.some(q => q.id === f.questionId));
    const chosen = feedbacks.find(f => f.result === 'incorrect') ?? feedbacks.find(f => f.result === 'partial')
      ?? (items.length === 1 ? feedbacks.find(f => f.questionId === items[0]!.id) : undefined);
    const question = chosen ? items.find(q => q.id === chosen.questionId) : undefined;
    if (!chosen || !question?.sourceQuestionRef) return undefined;
    questionId = question.sourceQuestionRef.id;
    errorStage = typeof chosen.errorStage === 'string' ? chosen.errorStage : undefined;
    if (typeof chosen.answer === 'string') learnerAnswer = clip(chosen.answer, 400);
    sourceIds.push(fact.id);
  }
  if (questionId === undefined) return undefined;

  const qFact = snap.factsById.get(questionId);
  if (!qFact || qFact.type !== assetType) return undefined;
  let asset: ReturnType<typeof parseAsset>;
  try { asset = parseAsset(qFact.data); } catch { return undefined; }
  if (asset.kind !== 'question') return undefined;
  const prompt = questionPrompt(asset).trim();
  if (!prompt) return undefined;
  const title = clip(asset.title, 120);
  const solution = questionSolutionFields(asset);
  sourceIds.push(questionId);

  let concept: { id: string; title?: string } | undefined;
  if (options.conceptId !== undefined) {
    const fact = snap.factsById.get(options.conceptId);
    if (!fact || entityKind(fact.data) !== 'concept') return undefined;
    const cTitle = factTitleOf(fact.data);
    concept = { id: fact.id, ...(cTitle !== undefined ? { title: cTitle } : {}) };
  } else {
    const linked: { id: string; title?: string }[] = [];
    for (const fact of snap.factsById.values()) {
      if (fact.type !== 'content.knowledgeEdge') continue;
      try {
        const edge = parseKnowledgeEdge(fact.data);
        if (edge.kind !== 'targets_concept' || edge.from.sourceUse.id !== questionId) continue;
        const cFact = snap.factsById.get(edge.to.sourceUse.id);
        if (!cFact || entityKind(cFact.data) !== 'concept') continue;
        const cTitle = factTitleOf(cFact.data);
        linked.push({ id: edge.to.sourceUse.id, ...(cTitle ? { title: cTitle } : {}) });
      } catch { continue; }
    }
    concept = linked.sort((a, b) => a.id.localeCompare(b.id))[0];
  }
  if (concept) sourceIds.push(concept.id);

  let misconception: string | undefined;
  for (const tid of [questionId, ...(concept ? [concept.id] : [])]) {
    for (const fact of snap.assertionsByRef.get(tid) ?? []) {
      const d = record(fact.data);
      if (typeof d.status === 'string' && d.status !== 'active' && d.status !== 'observed') continue;
      const cand = text(d.text) ?? text(d.summary) ?? text(d.claim);
      if (cand) { misconception = cand; break; }
    }
    if (misconception) break;
  }

  return {
    questionId, prompt, sourceIds,
    ...(title !== undefined ? { title } : {}),
    ...(solution.answer ? { correctAnswer: solution.answer } : {}),
    ...(solution.rubric ? { correctSolution: solution.rubric } : {}),
    ...(concept !== undefined ? { conceptId: concept.id, ...(concept.title !== undefined ? { conceptTitle: concept.title } : {}) } : {}),
    ...(errorStage !== undefined ? { errorStage, errorStageLabel: STAGE_LABELS[errorStage] ?? errorStage } : {}),
    ...(misconception !== undefined ? { misconceptionSummary: misconception } : {}),
    ...(learnerAnswer !== undefined ? { learnerAnswer } : {}),
  };
}

export function extractMasteryBridgeInput(snap: FlowGraphSnapshot, options: { targetConceptId: string }): MasteryBridgeTarget | undefined {
  const targetFact = snap.factsById.get(options.targetConceptId);
  const targetTitle = targetFact && entityKind(targetFact.data) === 'concept' ? factTitleOf(targetFact.data) : undefined;
  if (!targetTitle) return undefined;
  const masteryByConcept = independentConceptMasteryFromSnap(snap);
  const anchors: { id: string; kind: 'concept'; title: string; mastery: number }[] = [];
  for (const fact of snap.factsById.values()) {
    if (fact.id === options.targetConceptId || entityKind(fact.data) !== 'concept') continue;
    const score = masteryByConcept.get(fact.id);
    const title = score !== undefined && score >= 0.8 ? factTitleOf(fact.data) : undefined;
    if (title) anchors.push({ id: fact.id, kind: 'concept', title, mastery: Math.round(score! * 1000) / 1000 });
  }
  return {
    targetConceptId: options.targetConceptId,
    targetConceptTitle: targetTitle,
    masteredAnchors: anchors.sort((a, b) => b.mastery - a.mastery || a.id.localeCompare(b.id)).slice(0, 8),
  };
}
