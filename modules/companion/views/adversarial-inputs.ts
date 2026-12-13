import { assetType, parseAsset, questionPrompt, questionSolutionFields } from '@mangekyo/module-content/views/asset-contract';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { compact } from '@mangekyo/module-content/views/parse';
import { canonicalErrorStage, formatErrorStageLabel } from '@mangekyo/module-learner/views/mastery';
import type { FlowGraphSnapshot, RawFlowFact } from '@mangekyo/module-learner/views/record-flow';
import { independentConceptMasteryFromSnap } from '@mangekyo/module-learner/views/question-selection';
import { optionalRecord, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { isUlidToken } from './recall-budget.ts';

export class AdversarialInputError extends Error {
  readonly reason: 'malformed' | 'unavailable' | 'ineligible';
  constructor(reason: AdversarialInputError['reason'], message: string, readonly field?: string) {
    super(message);
    this.reason = reason;
  }
}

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

const text = (v: unknown, limit = 500) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, limit) || undefined : undefined;
const conceptOf = (fact: RawFlowFact | undefined, id = fact?.id) => {
  const data = optionalRecord(fact?.data);
  return id !== undefined && data?.kind === 'concept' ? { id, title: text(data.title, 120) } : undefined;
};
const optionalUlid = (value: unknown, label: string, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (!isUlidToken(value)) throw new AdversarialInputError('malformed', `${label}无效。`, field);
  return value;
};

export function parseAdversarialInput(raw: unknown): AdversarialRequestInput {
  const v = optionalRecord(raw) ?? {};
  if (v.kind !== 'spot_the_flaw' && v.kind !== 'mastery_bridge')
    throw new AdversarialInputError('malformed', '活动类型无效。', 'kind');
  return compact({
    kind: v.kind,
    questionId: optionalUlid(v.questionId, '题目标识', 'questionId'),
    attemptId: optionalUlid(v.attemptId, '作答标识', 'attemptId'),
    conceptId: optionalUlid(v.conceptId, '概念标识', 'conceptId'),
    targetConceptId: optionalUlid(v.targetConceptId, '目标概念标识', 'targetConceptId'),
    learnerStickingPoint: text(v.learnerStickingPoint),
  } as const);
}

export function prepareAdversarialInput(
  snap: FlowGraphSnapshot, request: AdversarialRequestInput, asOfAt: string,
): PreparedAdversarialInput {
  if (request.kind === 'spot_the_flaw') {
    const extracted = extractSpotTheFlawInput(snap, request);
    if (!extracted) throw new AdversarialInputError('unavailable', '缺少可授权读取的题目与作答依据。');
    return { kind: 'spot_the_flaw', input: extracted };
  }
  if (request.targetConceptId === undefined) throw new AdversarialInputError('ineligible', '桥接类比需要目标概念标识。');
  const bridge = extractMasteryBridgeInput(snap, request.targetConceptId, independentConceptMasteryFromSnap(snap, asOfAt));
  if (!bridge) throw new AdversarialInputError('unavailable', '目标概念不存在或当前不可授权读取。');
  if (!bridge.masteredAnchors.length) throw new AdversarialInputError('ineligible', '缺少已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点，无法生成个性化桥接类比。');
  return { kind: 'mastery_bridge', input: { ...bridge, ...compact({ learnerStickingPoint: request.learnerStickingPoint }) } };
}

type SpotOptions = { questionId?: string; attemptId?: string; conceptId?: string };

function spotQuestion(snap: FlowGraphSnapshot, { questionId, attemptId }: SpotOptions) {
  if (attemptId === undefined) {
    return questionId === undefined ? undefined : { questionId, sourceIds: [questionId], feedback: undefined, assessment: undefined };
  }
  const fact = snap.factsById.get(attemptId);
  if (fact?.type !== workbookAttemptType) return undefined;
  const attempt = tryOr(() => workbookAttempt(fact.data));
  if (!attempt) return undefined;
  // workbookAttempt 已按试卷题序对齐反馈。错因阶段来自独立索引的已生效评阅。
  const items = attempt.paper.questions.flatMap(({ sourceQuestionRef: ref }, i) =>
    ref && (questionId === undefined || ref.id === questionId) ? [{ questionId: ref.id, feedback: attempt.feedback[i]! }] : []);
  const chosen = items.find(item => item.feedback.result === 'incorrect') ?? items.find(item => item.feedback.result === 'partial')
    ?? (items.length === 1 ? items[0] : undefined);
  if (!chosen) return undefined;
  const assessment = snap.assessmentsByKey.get(`${fact.id}:${chosen.feedback.questionId}`);
  return { ...chosen, assessment, sourceIds: [fact.id, chosen.questionId] };
}

function linkedConcept(snap: FlowGraphSnapshot, questionId: string) {
  let first: ReturnType<typeof conceptOf>;
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    try {
      const edge = parseKnowledgeEdge(fact.data);
      if (edge.kind !== 'targets_concept' || edge.from.sourceUse.id !== questionId) continue;
      const id = edge.to.sourceUse.id;
      if (first && id.localeCompare(first.id) >= 0) continue;
      first = conceptOf(snap.factsById.get(id), id) ?? first;
    } catch { continue; }
  }
  return first;
}

function firstMisconception(snap: FlowGraphSnapshot, id: string) {
  for (const fact of snap.assertionsByRef.get(id) ?? []) {
    const data = optionalRecord(fact.data);
    if (!data || (typeof data.status === 'string' && data.status !== 'active' && data.status !== 'observed')) continue;
    const summary = text(data.text) ?? text(data.summary) ?? text(data.claim);
    if (summary) return summary;
  }
  return undefined;
}

export function extractSpotTheFlawInput(snap: FlowGraphSnapshot, options: SpotOptions): AdversarialSpotInput | undefined {
  const selected = spotQuestion(snap, options);
  if (!selected) return undefined;
  const { questionId, sourceIds, feedback, assessment } = selected;
  const fact = snap.factsById.get(questionId);
  if (fact?.type !== assetType) return undefined;
  const asset = tryOr(() => parseAsset(fact.data));
  if (asset?.kind !== 'question') return undefined;
  const prompt = questionPrompt(asset).trim();
  if (!prompt) return undefined;
  const solution = questionSolutionFields(asset);
  const concept = options.conceptId === undefined ? linkedConcept(snap, questionId) : conceptOf(snap.factsById.get(options.conceptId));
  if (options.conceptId !== undefined && !concept) return undefined;
  if (concept) sourceIds.push(concept.id);
  const errorStage = canonicalErrorStage(assessment?.errorStage);
  return compact({
    questionId, prompt, sourceIds,
    title: text(asset.title, 120),
    correctAnswer: solution.answer || undefined,
    correctSolution: solution.rubric || undefined,
    conceptId: concept?.id,
    conceptTitle: concept?.title,
    ...(errorStage === null ? {} : { errorStage, errorStageLabel: formatErrorStageLabel(errorStage) }),
    misconceptionSummary: firstMisconception(snap, questionId) ?? (concept && firstMisconception(snap, concept.id)),
    learnerAnswer: text(feedback?.answer, 400),
  });
}

export function extractMasteryBridgeInput(
  snap: FlowGraphSnapshot, targetConceptId: string, masteryByConcept: ReadonlyMap<string, number>,
): MasteryBridgeTarget | undefined {
  const targetTitle = conceptOf(snap.factsById.get(targetConceptId))?.title;
  if (!targetTitle) return undefined;
  const anchors: { id: string; kind: 'concept'; title: string; mastery: number }[] = [];
  for (const fact of snap.factsById.values()) {
    if (fact.id === targetConceptId) continue;
    const score = masteryByConcept.get(fact.id);
    if (score !== undefined && score >= 0.8) {
      const title = conceptOf(fact)?.title;
      if (title) anchors.push({ id: fact.id, kind: 'concept', title, mastery: Math.round(score * 1000) / 1000 });
    }
  }
  return {
    targetConceptId,
    targetConceptTitle: targetTitle,
    masteredAnchors: anchors.sort((a, b) => b.mastery - a.mastery || a.id.localeCompare(b.id)).slice(0, 8),
  };
}
