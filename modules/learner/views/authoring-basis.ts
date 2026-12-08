import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { parseAsset, questionPrompt, questionSolutionFields } from '@mangekyo/module-content/views/asset-contract';
import {
  describeBasisFact, projectAgentRecordFlow, projectRecordFlow, recordFlowAttemptQuestions,
  type FlowGraphSnapshot, type RawFlowFact, type RecordFlowAttempt, type RecordFlowMasteryLevel, type RecordFlowView,
} from './record-flow.ts';
import { arr, formatErrorStageLabel, rec, str } from './mastery.ts';

export type ConceptAuthoringMode = 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
export type ConceptAuthoringQuery = {
  readonly topic?: string; readonly conceptId?: string; readonly conceptIds?: readonly string[];
  readonly sourceQuestionId?: string; readonly attemptId?: string; readonly mode?: ConceptAuthoringMode;
};
export type AuthoringBasisSnippet = {
  readonly id: string; readonly rev: number; readonly title: string; readonly excerpt: string;
  readonly kind: 'material' | 'external' | 'textbook' | 'note' | 'paper' | 'question'; readonly originLabel?: string;
};
export type AuthoringMistakeRecord = {
  readonly attemptId?: string; readonly paperId?: string; readonly paperTitle?: string; readonly itemId?: string;
  readonly questionId?: string; readonly questionPrompt?: string; readonly verdict?: string;
  readonly errorStage?: string; readonly errorStageLabel?: string; readonly summary: string;
  readonly learnerAnswer?: string; readonly occurredAt: string | null;
};
export type AuthoringStickingPoint = {
  readonly kind: 'misconception' | 'discussion'; readonly id: string; readonly title: string; readonly excerpt: string;
  readonly errorStage?: string; readonly errorStageLabel?: string; readonly occurredAt: string | null;
};
export type AuthoringSourceQuestionContext = {
  readonly id: string; readonly rev: number; readonly prompt: string;
  readonly answer?: string; readonly explanation?: string; readonly conceptIds: readonly string[];
  readonly attemptId?: string; readonly itemId?: string; readonly learnerAnswer?: string; readonly verdict?: string;
  readonly errorStage?: string; readonly errorStageLabel?: string; readonly mistakeSummary?: string;
};
export type AuthoringForgettingTrend = 'stable' | 'fading' | 'urgent' | 'unknown';
export type AuthoringMistakeCrystal = {
  readonly id: string; readonly conceptId: string; readonly rule: string; readonly sourceFactIds?: readonly string[];
};
export type ConceptAuthoringOptions = {
  readonly heldFactIds?: ReadonlySet<string>; readonly assembledContext?: AssembledLearnerContext;
  readonly goalBasis?: { readonly id: string; readonly title: string; readonly text?: string };
  readonly bootstrapSkeleton?: boolean; readonly mistakeCrystals?: readonly AuthoringMistakeCrystal[];
  readonly scene?: 'today_practice';
};
export type ConceptAuthoringContext = {
  readonly mode: ConceptAuthoringMode; readonly hasSufficientBasis: boolean; readonly topic: string;
  readonly emptyReason?: 'no_matching_concept_or_source' | 'source_question_not_found' | 'no_supporting_materials';
  readonly concept?: {
    readonly id: string; readonly rev: number; readonly title: string; readonly summary?: string; readonly subject?: string;
  };
  readonly conceptIds: readonly string[];
  readonly mastery: {
    readonly level: RecordFlowMasteryLevel; readonly score: number | null; readonly retrievability: number | null;
    readonly evidenceCount: number; readonly forgettingTrend: AuthoringForgettingTrend;
  };
  readonly relatedConcepts: readonly { readonly id: string; readonly title: string; readonly relation: string }[];
  readonly mistakes: readonly AuthoringMistakeRecord[]; readonly stickingPoints: readonly AuthoringStickingPoint[];
  readonly sourceSnippets: readonly AuthoringBasisSnippet[];
  readonly existingTextbookPages: readonly { readonly id: string; readonly rev: number; readonly title: string; readonly excerpt?: string }[];
  readonly existingQuestionPrompts: readonly string[]; readonly sourceQuestion?: AuthoringSourceQuestionContext;
  readonly witnessFactIds: readonly string[]; readonly assembledContext?: AssembledLearnerContext;
};
export type AuthoringBasisRequest = ConceptAuthoringQuery & Omit<ConceptAuthoringOptions, 'heldFactIds'> & {
  readonly snap: FlowGraphSnapshot;
  readonly heldFactIds: ReadonlySet<string>;
};
export type AuthoringBasisInput = Omit<AuthoringBasisRequest, 'snap' | 'heldFactIds' | 'assembledContext' | 'mistakeCrystals'>;

export function mistakeCrystalBasisInputs(
  crystals: readonly {
    readonly fact: { readonly ref: { readonly id: string } };
    readonly value: { readonly conceptId: string; readonly rule: string; readonly sourceRefs: readonly { readonly id: string }[] };
  }[],
  heldFactIds: ReadonlySet<string>,
): AuthoringMistakeCrystal[] {
  return crystals.flatMap(({ fact, value }) =>
    heldFactIds.has(fact.ref.id) || heldFactIds.has(value.conceptId) || value.sourceRefs.some(ref => heldFactIds.has(ref.id))
      ? []
      : [{ id: fact.ref.id, conceptId: value.conceptId, rule: value.rule, sourceFactIds: value.sourceRefs.map(ref => ref.id) }]);
}

type AttemptSelection = { readonly attempt: RawFlowFact; readonly itemId: string; readonly prompt: string; readonly sourceQuestionId: string };
type TopicQuery = { readonly normalized: string; readonly phrases: readonly string[]; readonly tokens: readonly string[] };
const SNIPPET_KINDS = new Set<AuthoringBasisSnippet['kind']>(['material', 'external', 'textbook', 'note', 'paper', 'question']);
const ORIGIN_LABELS: Readonly<Record<string, string>> = {
  material: '原件', external: '外部来源', textbook: '教材', note: '笔记', paper: '试卷', question: '题库',
};
const TOPIC_STOP_WORDS = new Set([
  '定律', '定理', '原理', '公式', '概念', '综合', '专题', '复习', '练习', '知识点', '入门', '基础', '与', '和', '及',
]);
const TOPIC_SPLIT_RE = /[\s,，、；;：:/|+&·•—–\-()（）【】\[\]《》「」『』]+|以及|或者|与|和|及|\b(?:and|or|with)\b/giu;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

const text = (value: unknown, max = 600) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';
const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isCrisis = (fact: RawFlowFact, snap: FlowGraphSnapshot) =>
  fact.type === 'activity.studyTurn' && Boolean(snap.feedbackByTurnId.get(fact.id)?.isCrisis);
const canUse = (fact: RawFlowFact | undefined, snap: FlowGraphSnapshot, held: ReadonlySet<string>): fact is RawFlowFact =>
  Boolean(fact && !held.has(fact.id) && !isCrisis(fact, snap));
const isConcept = (fact: RawFlowFact | undefined): fact is RawFlowFact =>
  Boolean(fact && describeBasisFact(fact.type, fact.data).kind === 'concept');
const unique = <T,>(values: Iterable<T>): T[] => [...new Set(values)];
const dedupeBy = <T,>(items: readonly T[], key: (item: T) => string): T[] =>
  [...new Map(items.map(item => [key(item), item])).values()];
const isoOrNull = (value: string | null) => {
  const ms = value ? Date.parse(value) : NaN;
  return value ? (Number.isFinite(ms) ? new Date(ms).toISOString() : value) : null;
};
const blockText = (fact?: Pick<RawFlowFact, 'data'>) =>
  arr(rec(fact?.data).blocks)
    .map(block => {
      const body = rec(rec(block).body);
      return text(body.text) || text(body.latex) || arr(body.rows).map(row => arr(row).map(cell => text(cell, 160)).join(' ｜ ')).join('\n');
    })
    .filter(Boolean)
    .join('\n');

function questionFields(fact?: Pick<RawFlowFact, 'data'>) {
  const data = rec(fact?.data);
  try {
    const blocks = arr(data.blocks).map(raw => {
      const block = rec(raw);
      return { ...block, parentId: block.parentId ?? null, body: { kind: 'text', ...rec(block.body) } };
    });
    const asset = parseAsset({ ...data, kind: 'question', blocks });
    if (asset.kind !== 'question') throw new Error('not a question');
    const solution = questionSolutionFields(asset);
    let prompt = '';
    try { prompt = questionPrompt(asset); } catch { /* legacy fallback below */ }
    return {
      prompt: text(prompt, 2400) || text(data.prompt, 2400),
      answer: text(solution.answer, 1600) || text(data.answer, 1600) || text(data.expected, 1600),
      explanation: text(solution.rubric, 1600) || text(data.explanation, 1600) || text(data.rubric, 1600),
    };
  } catch {
    const promptBlock = arr(data.blocks).find(block => str(rec(block).id) === str(data.promptBlockId));
    return {
      prompt: text(data.prompt, 2400) || text(rec(rec(promptBlock).body).text, 2400),
      answer: text(data.answer, 1600) || text(data.expected, 1600),
      explanation: text(data.explanation, 1600) || text(data.rubric, 1600) || text(rec(data.assessment_contract).explanation, 1600),
    };
  }
}

function excerptOf(fact: RawFlowFact): string {
  const data = rec(fact.data);
  const paperPrompts = fact.type === 'activity.workbookPaper'
    ? arr(data.questions).map(q => text(rec(q).prompt, 240)).filter(Boolean).join('；') : '';
  return text(data.summary) || text(data.excerpt) || text(data.text) || questionFields(fact).prompt || text(blockText(fact)) ||
    text(data.answer) || text(paperPrompts);
}

function snippetFromFact(fact: RawFlowFact): AuthoringBasisSnippet[] {
  const meta = describeBasisFact(fact.type, fact.data);
  const excerpt = excerptOf(fact);
  if (!meta.kind || !SNIPPET_KINDS.has(meta.kind as AuthoringBasisSnippet['kind']) || !excerpt) return [];
  return [{
    id: fact.id, rev: fact.rev, kind: meta.kind as AuthoringBasisSnippet['kind'], title: meta.title ?? fact.id, excerpt,
    ...(ORIGIN_LABELS[meta.kind] ? { originLabel: ORIGIN_LABELS[meta.kind] } : {}),
  }];
}

function selectAttempt(
  snap: FlowGraphSnapshot, attemptId: string, held: ReadonlySet<string>, wantedSourceQuestionId?: string,
): AttemptSelection | undefined {
  const attempt = snap.factsById.get(attemptId);
  if (!canUse(attempt, snap, held) || attempt.type !== 'activity.workbookAttempt') return undefined;
  const data = rec(attempt.data);
  const paper = snap.factsById.get(str(data.paperId));
  if (paper && !canUse(paper, snap, held)) return undefined;
  const questionsById = recordFlowAttemptQuestions(data, paper?.data);
  const rows = arr(data.feedback).map(rec);
  const isWrong = (row: Record<string, unknown>) =>
    ['incorrect', 'partial'].includes(snap.assessmentsByKey.get(`${attemptId}:${str(row.questionId)}`)?.verdict ?? str(row.result));
  const sourceOf = (row: Record<string, unknown>) => str(rec(questionsById.get(str(row.questionId))?.sourceQuestionRef).id);
  const row = (wantedSourceQuestionId
    ? rows.find(item => sourceOf(item) === wantedSourceQuestionId && isWrong(item)) ?? rows.find(item => sourceOf(item) === wantedSourceQuestionId)
    : undefined) ?? rows.find(isWrong) ?? rows[0];
  const itemId = str(row?.questionId) || [...questionsById.keys()][0] || '';
  const question = questionsById.get(itemId) ?? [...questionsById.values()][0];
  const sourceQuestionId = str(rec(question?.sourceQuestionRef).id);
  if (!canUse(snap.factsById.get(sourceQuestionId), snap, held)) return undefined;
  return { attempt, itemId: itemId || str(row?.questionId), prompt: text(question?.prompt, 2400), sourceQuestionId };
}

function sourceContext(
  snap: FlowGraphSnapshot, questionId: string, held: ReadonlySet<string>, selection?: AttemptSelection,
): AuthoringSourceQuestionContext | undefined {
  const fact = snap.factsById.get(questionId);
  if (!canUse(fact, snap, held) || describeBasisFact(fact.type, fact.data).kind !== 'question') return undefined;
  const fields = questionFields(fact);
  const prompt = fields.prompt || selection?.prompt || '';
  const conceptIds = unique((snap.neighborsById.get(fact.id) ?? [])
    .filter(edge => isConcept(snap.factsById.get(edge.targetId)))
    .map(edge => edge.targetId));
  const base = {
    id: fact.id, rev: fact.rev, prompt, conceptIds,
    ...(fields.answer ? { answer: fields.answer } : {}), ...(fields.explanation ? { explanation: fields.explanation } : {}),
  };
  if (!selection) return base;
  const attempt = selection.attempt;
  const row = arr(rec(attempt.data).feedback).map(rec).find(item => str(item.questionId) === selection.itemId);
  const assessment = snap.assessmentsByKey.get(`${attempt.id}:${selection.itemId}`);
  const verdict = assessment?.verdict || str(row?.result) || undefined;
  const errorStage = assessment?.errorStage || str(row?.errorStage) || undefined;
  const learnerAnswer = text(row?.answer, 1600) || text(rec(rec(attempt.data).answers)[selection.itemId], 1600);
  const misconception = (snap.assertionsByRef.get(attempt.id) ?? [])
    .filter(assertion => canUse(assertion, snap, held))
    .flatMap(assertion => arr(rec(assertion.data).evidence).map(rec)
      .filter(evidence => str(evidence.id) === attempt.id && str(evidence.itemId) === selection.itemId)
      .map(() => text(rec(assertion.data).text)))
    .find(Boolean);
  const mistakeSummary = misconception || (errorStage
    ? `${formatErrorStageLabel(errorStage)}：作答需要针对该环节复盘。`
    : verdict === 'incorrect' || verdict === 'partial' ? '本次作答未完全正确，需对照原题与作答复盘。' : undefined);
  return {
    ...base, attemptId: attempt.id,
    ...(selection.itemId ? { itemId: selection.itemId } : {}), ...(learnerAnswer ? { learnerAnswer } : {}),
    ...(verdict ? { verdict } : {}),
    ...(errorStage ? { errorStage, errorStageLabel: formatErrorStageLabel(errorStage) } : {}),
    ...(mistakeSummary ? { mistakeSummary } : {}),
  };
}

function topicQuery(raw: string): TopicQuery {
  const value = normalized(raw).trim();
  const words = [...segmenter.segment(value)]
    .filter(part => part.isWordLike)
    .map(part => normalized(part.segment).trim())
    .filter(part => part.length >= 2 && !TOPIC_STOP_WORDS.has(part));
  const phrases = value.split(TOPIC_SPLIT_RE).map(part => part.trim()).filter(part => part.length >= 2);
  return { normalized: value, phrases: unique(phrases).slice(0, 8), tokens: unique(words).slice(0, 16) };
}

function conceptTopicScore(fact: RawFlowFact, query: TopicQuery): number {
  const data = rec(fact.data);
  const names = [str(data.title), str(data.canonicalName), ...arr(data.aliases).map(alias => str(alias))]
    .filter(Boolean).map(normalized);
  let score = 0;
  for (const name of names) {
    if (query.phrases.some(phrase => phrase === name || phrase.includes(name) || (phrase.length >= 4 && name.includes(phrase)))) {
      score = Math.max(score, 3);
      continue;
    }
    const words = unique([...segmenter.segment(name)]
      .filter(part => part.isWordLike)
      .map(part => normalized(part.segment))
      .filter(part => part.length >= 2 && !TOPIC_STOP_WORDS.has(part)));
    if (words.length && words.every(word => query.normalized.includes(word))) score = Math.max(score, 2);
  }
  return score;
}

function topicMatchesText(value: string, query: TopicQuery): boolean {
  if (!query.normalized) return false;
  const haystack = normalized(value);
  return query.phrases.some(phrase => haystack.includes(phrase)) || query.tokens.some(token => haystack.includes(token));
}

function filterAssembled(
  assembled: AssembledLearnerContext | undefined, snap: FlowGraphSnapshot, held: ReadonlySet<string>,
): { readonly value?: AssembledLearnerContext; readonly ids: ReadonlySet<string>; readonly unchanged: boolean } {
  if (!assembled) return { ids: new Set(), unchanged: true };
  let unchanged = true;
  const allowed = (id: string | undefined) => {
    if (!id) return true;
    const fact = snap.factsById.get(id);
    const keep = !held.has(id) && (!fact || !isCrisis(fact, snap));
    if (!keep) unchanged = false;
    return keep;
  };
  const value = {
    ...assembled,
    blocks: assembled.blocks.map(block => ({ ...block, items: block.items.filter(item => allowed(item.factId)) })),
    witnesses: assembled.witnesses.filter(witness => allowed(witness.id)),
  };
  const ids = new Set<string>();
  for (const witness of value.witnesses) if (snap.factsById.has(witness.id)) ids.add(witness.id);
  for (const block of value.blocks) for (const item of block.items) if (item.factId && snap.factsById.has(item.factId)) ids.add(item.factId);
  return { value, ids, unchanged };
}

function directAuthoringBasis(request: AuthoringBasisRequest): ConceptAuthoringContext {
  const { snap, heldFactIds: held } = request;
  const topic = str(request.topic);
  const mode = request.mode ?? (request.scene === 'today_practice' ? 'concept_gap' : request.sourceQuestionId || request.attemptId ? 'mistake_variant' : 'full');
  const explicitQuestionId = str(request.sourceQuestionId);
  const attemptSel = request.attemptId ? selectAttempt(snap, request.attemptId, held, explicitQuestionId || undefined) : undefined;
  const selection = attemptSel && (!explicitQuestionId || explicitQuestionId === attemptSel.sourceQuestionId) ? attemptSel : undefined;
  const requestedQuestionId = explicitQuestionId || selection?.sourceQuestionId || '';
  const sourceQuestion = requestedQuestionId ? sourceContext(snap, requestedQuestionId, held, selection) : undefined;
  const hasExplicitAnchor = Boolean(request.conceptId || request.conceptIds?.length || explicitQuestionId || request.attemptId);
  const explicitConcepts = unique([...(request.conceptId ? [request.conceptId] : []), ...(request.conceptIds ?? [])])
    .map(conceptId => snap.factsById.get(conceptId))
    .filter((fact): fact is RawFlowFact => canUse(fact, snap, held) && isConcept(fact));
  const assembled = filterAssembled(request.assembledContext, snap, held);
  const assembledConcepts = hasExplicitAnchor ? [] : [...assembled.ids]
    .map(factId => snap.factsById.get(factId))
    .filter((fact): fact is RawFlowFact => canUse(fact, snap, held) && isConcept(fact))
    .sort((a, b) => compareId(a.id, b.id));
  const parsedTopic = topicQuery(topic);
  const topicConcepts = hasExplicitAnchor || assembledConcepts.length ? [] : [...snap.factsById.values()]
    .filter((fact): fact is RawFlowFact => canUse(fact, snap, held) && isConcept(fact))
    .map(fact => ({ fact, score: conceptTopicScore(fact, parsedTopic) }))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || compareId(a.fact.id, b.fact.id))
    .slice(0, 4)
    .map(hit => hit.fact);
  const sourceConcepts = sourceQuestion ? sourceQuestion.conceptIds
    .map(conceptId => snap.factsById.get(conceptId))
    .filter((fact): fact is RawFlowFact => canUse(fact, snap, held) && isConcept(fact)) : [];
  const selectedConcepts = hasExplicitAnchor
    ? (explicitConcepts.length ? explicitConcepts : sourceConcepts)
    : (assembledConcepts.length ? assembledConcepts : topicConcepts);
  const conceptFact = selectedConcepts[0];
  const selectedFlows = selectedConcepts.map(fact => projectRecordFlow(fact.id, snap)).filter((flow): flow is RecordFlowView => Boolean(flow));
  const flow = selectedFlows[0] ?? (sourceQuestion ? projectRecordFlow(sourceQuestion.id, snap) : null);
  const conceptData = rec(conceptFact?.data);
  const summary = text(conceptData.summary) || text(blockText(conceptFact)) || text(conceptData.body);
  const concept = conceptFact && flow ? {
    id: conceptFact.id, rev: conceptFact.rev, title: flow.identity.title,
    ...(summary ? { summary } : {}), ...(flow.identity.subject ? { subject: flow.identity.subject } : {}),
  } : undefined;
  const conceptIds = selectedConcepts.map(fact => fact.id);
  const mastery = flow?.mastery ?? { level: 'unknown' as const, score: null, retrievability: null, evidenceCount: 0 };
  const forgettingTrend: AuthoringForgettingTrend = mastery.retrievability === null ? 'unknown'
    : mastery.retrievability < 0.55 ? 'urgent' : mastery.retrievability < 0.78 ? 'fading' : 'stable';
  const relatedConcepts = dedupeBy([
    ...selectedFlows.flatMap(item => item.graphNeighbors.filter(neighbor => neighbor.kind === 'concept')),
    ...selectedConcepts.slice(1).map(fact => ({ id: fact.id, title: describeBasisFact(fact.type, fact.data).title ?? fact.id, relation: '联合主题' })),
  ], item => item.id).slice(0, 10);
  const usableAttempts = dedupeBy(selectedFlows.flatMap(item => item.attempts), attempt => `${attempt.attemptId}:${attempt.itemId}`)
    .filter(attempt => canUse(snap.factsById.get(attempt.attemptId), snap, held) && canUse(snap.factsById.get(attempt.paperId), snap, held));
  const questionByItem = new Map<string, { id: string; prompt: string }>();
  for (const attempt of usableAttempts) {
    for (const raw of arr(rec(snap.factsById.get(attempt.paperId)?.data).questions)) {
      const item = rec(raw);
      questionByItem.set(`${attempt.attemptId}:${str(item.id)}`, { id: str(rec(item.sourceQuestionRef).id), prompt: text(item.prompt, 1200) });
    }
  }
  const answerOf = (attempt: RecordFlowAttempt) => {
    const fact = snap.factsById.get(attempt.attemptId);
    const row = arr(rec(fact?.data).feedback).map(rec).find(item => str(item.questionId) === attempt.itemId);
    return text(row?.answer, 800) || text(rec(rec(fact?.data).answers)[attempt.itemId], 800);
  };
  const mistakes: AuthoringMistakeRecord[] = usableAttempts
    .filter(attempt => attempt.verdict === 'incorrect' || attempt.verdict === 'partial' || Boolean(attempt.errorStage))
    .slice(0, 10)
    .map(attempt => {
      const question = questionByItem.get(`${attempt.attemptId}:${attempt.itemId}`);
      const questionId = question?.id && canUse(snap.factsById.get(question.id), snap, held) ? question.id : undefined;
      const questionPrompt = question?.prompt || (questionId ? questionFields(snap.factsById.get(questionId)).prompt : '') || undefined;
      const assertion = (snap.assertionsByRef.get(attempt.attemptId) ?? []).find(fact =>
        canUse(fact, snap, held) && arr(rec(fact.data).evidence).some(raw => str(rec(raw).itemId) === attempt.itemId));
      const learnerAnswer = answerOf(attempt);
      return {
        attemptId: attempt.attemptId, paperId: attempt.paperId, paperTitle: attempt.paperTitle, itemId: attempt.itemId,
        ...(questionId ? { questionId } : {}), ...(questionPrompt ? { questionPrompt } : {}), verdict: attempt.verdict,
        ...(attempt.errorStage ? { errorStage: attempt.errorStage, errorStageLabel: formatErrorStageLabel(attempt.errorStage) } : {}),
        summary: text(rec(assertion?.data).text) ||
          `${attempt.paperTitle}（题 ${attempt.itemId}）${attempt.errorStage ? `出现${formatErrorStageLabel(attempt.errorStage)}阶段错因` : '作答未完全正确，需要复盘'}`,
        ...(learnerAnswer ? { learnerAnswer } : {}), occurredAt: isoOrNull(attempt.occurredAt),
      };
    });
  const crystals = (request.mistakeCrystals ?? []).filter(crystal =>
    !held.has(crystal.id) && !(crystal.sourceFactIds ?? []).some(factId => held.has(factId)) &&
    (conceptIds.length ? conceptIds.includes(crystal.conceptId)
      : assembled.ids.has(crystal.id) || topicMatchesText(crystal.rule, parsedTopic)));
  mistakes.push(...crystals.slice(0, 4).map(crystal => ({ summary: crystal.rule, occurredAt: null })));

  const stickingPoints: AuthoringStickingPoint[] = [
    ...selectedFlows.flatMap(item => item.misconceptions)
      .filter(item => !held.has(item.id) && canUse(snap.factsById.get(item.id), snap, held))
      .map(item => {
        const label = item.errorStage ? formatErrorStageLabel(item.errorStage) : undefined;
        return {
          kind: 'misconception' as const, id: item.id, title: label ? `${label}错因` : '薄弱错因', excerpt: item.summary,
          ...(item.errorStage && label ? { errorStage: item.errorStage, errorStageLabel: label } : {}),
          occurredAt: isoOrNull(snap.factsById.get(item.id)?.createdTick ?? null),
        };
      }),
    ...selectedFlows.flatMap(item => item.discussions)
      .filter(item => !held.has(item.turnId) && !snap.feedbackByTurnId.get(item.turnId)?.isCrisis)
      .map(item => ({ kind: 'discussion' as const, id: item.turnId, title: item.title, excerpt: item.excerpt, occurredAt: isoOrNull(item.occurredAt) })),
  ].slice(0, 8);

  const relatedIds = new Set<string>([
    ...selectedFlows.flatMap(item => [...item.graphNeighbors, ...item.provenance, ...item.derived])
      .map(item => item.id).filter(factId => factId !== 'onboarding' && !held.has(factId)),
    ...conceptIds,
    ...(!hasExplicitAnchor ? assembled.ids : []),
    ...crystals.map(crystal => crystal.id),
    ...(sourceQuestion ? [sourceQuestion.id] : []),
    ...mistakes.flatMap(mistake => [mistake.paperId, mistake.questionId].filter((factId): factId is string => Boolean(factId))),
  ]);
  const candidates = [...snap.factsById.values()].filter(fact => canUse(fact, snap, held) &&
    (relatedIds.has(fact.id) || topicMatchesText(
      `${describeBasisFact(fact.type, fact.data).title ?? ''} ${excerptOf(fact)} ${text(rec(fact.data).subject)} ${blockText(fact)}`,
      parsedTopic,
    )));
  const sourceSnippets = candidates.flatMap(snippetFromFact).slice(0, 10);
  const existingTextbookPages = candidates.filter(fact => fact.type === 'content.textbookPage').slice(0, 6).map(fact => ({
    id: fact.id, rev: fact.rev, title: describeBasisFact(fact.type, fact.data).title ?? fact.id,
    ...(excerptOf(fact) ? { excerpt: excerptOf(fact) } : {}),
  }));
  const existingQuestionPrompts: string[] = [];
  const pushPrompt = (prompt: string) => {
    if (prompt && !existingQuestionPrompts.includes(prompt)) existingQuestionPrompts.push(prompt);
  };
  for (const fact of candidates) {
    if (describeBasisFact(fact.type, fact.data).kind === 'question') pushPrompt(questionFields(fact).prompt);
    if (fact.type === 'activity.workbookPaper') for (const raw of arr(rec(fact.data).questions)) pushPrompt(text(rec(raw).prompt, 1200));
    if (existingQuestionPrompts.length >= 12) break;
  }

  const goalBasisId = request.goalBasis?.id && !held.has(request.goalBasis.id) ? request.goalBasis.id : undefined;
  const hasGoalSkeleton = (mode === 'full' || mode === 'cheatsheet') && Boolean(concept) && Boolean(goalBasisId || request.bootstrapSkeleton);
  const baseWitnesses = selectedConcepts.length
    ? selectedConcepts.flatMap(fact => projectAgentRecordFlow(fact.id, snap)?.witnessFactIds ?? [])
    : sourceQuestion ? (projectAgentRecordFlow(sourceQuestion.id, snap)?.witnessFactIds ?? []) : [];
  const witnessFactIds = unique([
    ...baseWitnesses, ...(hasGoalSkeleton ? conceptIds : []), ...(hasGoalSkeleton && goalBasisId ? [goalBasisId] : []),
    ...relatedIds, ...sourceSnippets.map(snippet => snippet.id),
    ...mistakes.flatMap(mistake => [mistake.attemptId, mistake.paperId].filter((factId): factId is string => Boolean(factId))),
    ...stickingPoints.map(point => point.id.startsWith('error:') ? (point.id.slice(6).split(':')[0] ?? '') : point.id),
  ]).filter(factId => {
    if (factId === 'onboarding' || held.has(factId)) return false;
    if (hasGoalSkeleton && goalBasisId && factId === goalBasisId) return true;
    if (crystals.some(crystal => crystal.id === factId)) return true;
    const fact = snap.factsById.get(factId);
    return Boolean(fact && canUse(fact, snap, held));
  });

  const hasBasisMaterial = Boolean(summary || sourceSnippets.length || mistakes.length || stickingPoints.length ||
    existingTextbookPages.length || existingQuestionPrompts.length || hasGoalSkeleton);
  const emptyReason = mode === 'mistake_variant' && !sourceQuestion?.prompt ? 'source_question_not_found'
    : !concept && !sourceSnippets.length && !existingTextbookPages.length && !mistakes.length ? 'no_matching_concept_or_source'
      : concept && !hasBasisMaterial ? 'no_supporting_materials' : undefined;
  return {
    mode, hasSufficientBasis: emptyReason === undefined, ...(emptyReason ? { emptyReason } : {}),
    topic: topic || concept?.title || '', ...(concept ? { concept } : {}), conceptIds,
    mastery: { ...mastery, forgettingTrend }, relatedConcepts, mistakes, stickingPoints, sourceSnippets, existingTextbookPages,
    existingQuestionPrompts: existingQuestionPrompts.slice(0, 12), ...(sourceQuestion ? { sourceQuestion } : {}), witnessFactIds,
    ...(assembled.value && assembled.unchanged ? { assembledContext: assembled.value } : {}),
  };
}

function fallbackConceptIds(request: AuthoringBasisRequest): string[] {
  const goalLinked = new Set<string>();
  for (const fact of request.snap.factsById.values()) {
    if (describeBasisFact(fact.type, fact.data).kind !== 'goal' || !canUse(fact, request.snap, request.heldFactIds)) continue;
    for (const edge of request.snap.neighborsById.get(fact.id) ?? []) {
      if (isConcept(request.snap.factsById.get(edge.targetId))) goalLinked.add(edge.targetId);
    }
  }
  return [...request.snap.factsById.values()]
    .filter((fact): fact is RawFlowFact => canUse(fact, request.snap, request.heldFactIds) && isConcept(fact))
    .sort((a, b) => {
      const rank = (fact: RawFlowFact) => {
        const mastery = request.snap.masteryByConcept?.get(fact.id);
        if (mastery?.level === 'fragile') return 0;
        if (mastery?.retrievability !== null && mastery?.retrievability !== undefined && mastery.retrievability < 0.55) return 1;
        if (!mastery || mastery.level === 'unknown' || mastery.evidenceCount === 0) return 2;
        if (goalLinked.has(fact.id)) return 3;
        return mastery.level === 'developing' ? 4 : 5;
      };
      const retrieval = (fact: RawFlowFact) => request.snap.masteryByConcept?.get(fact.id)?.retrievability ?? 2;
      return rank(a) - rank(b) || retrieval(a) - retrieval(b) || compareId(a.id, b.id);
    })
    .map(fact => fact.id);
}

/** Unified L1-L4 deterministic authoring recall. heldFactIds is mandatory at this public privacy boundary. */
export function buildAuthoringBasis(request: AuthoringBasisRequest): ConceptAuthoringContext {
  const direct = directAuthoringBasis(request);
  const fallbackAllowed = (request.mode === 'concept_gap' || (request.scene === 'today_practice' && request.mode === undefined)) &&
    !request.conceptId && !request.conceptIds?.length && !request.sourceQuestionId && !request.attemptId;
  if (!fallbackAllowed || direct.emptyReason !== 'no_matching_concept_or_source') return direct;
  for (const conceptId of fallbackConceptIds(request).slice(0, 8)) {
    const fallback = directAuthoringBasis({ ...request, conceptId, conceptIds: [conceptId] });
    if (fallback.hasSufficientBasis) return fallback;
  }
  return direct;
}
