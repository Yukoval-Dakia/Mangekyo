import type { AssembledLearnerContext } from '@mangekyo/kernel';
import {
  assetBasisLimit, parseAsset, parseDisciplineContext, questionPrompt, questionSolutionFields, type DisciplineContext,
} from '@mangekyo/module-content/views/asset-contract';
import { fragmentPreview, matchRecentFragments, recentLearningFragments } from '@mangekyo/module-content/views/recent-fragment-homing';
import { textbookConceptLimit } from '@mangekyo/module-content/views/textbook-authoring';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  describeBasisFact, agentFlowFromRecord, projectRecordFlow, recordFlowAttemptQuestions,
  type FlowGraphSnapshot, type RawFlowFact, type RecordFlowMasteryLevel, type RecordFlowView,
} from './record-flow.ts';
import { mistakeSummary } from './record-flow-mistakes.ts';
import { type ErrorStage, arr, compareId, formatErrorStageLabel, rec, str } from './mastery.ts';
import { getOrInit } from '@mangekyo/module-content/views/content-guard';

export type ConceptAuthoringMode = 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
export type ConceptAuthoringQuery = {
  readonly topic?: string; readonly conceptId?: string; readonly conceptIds?: readonly string[];
  readonly sourceQuestionId?: string; readonly attemptId?: string; readonly mode?: ConceptAuthoringMode;
  readonly mistakeItemId?: string; readonly subject?: string;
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
export type ConceptAuthoringOptions = {
  readonly prioritySourceIds?: readonly string[];
  readonly heldFactIds?: ReadonlySet<string>; readonly assembledContext?: AssembledLearnerContext;
  readonly goalBasis?: { readonly id: string; readonly title: string; readonly text?: string };
  readonly bootstrapSkeleton?: boolean; readonly misconceptions?: readonly {
    fact: { ref: { id: string } }; sources: readonly { ref: { id: string } }[];
    value: {
      conceptId: string; rule: string; errorStage?: ErrorStage | undefined;
      sourceRefs?: readonly { id: string; itemId: string }[];
    };
  }[];
  readonly scene?: 'today_practice';
};
export const textbookQuestionLimit = 12;
export type AuthoringCandidateQuestion = {
  readonly questionId: string; readonly rev: number; readonly prompt: string; readonly conceptIds: readonly string[];
};
export type ConceptAuthoringContext = {
  readonly candidateQuestions?: readonly AuthoringCandidateQuestion[];
  readonly discipline_context?: DisciplineContext;
  readonly mode: ConceptAuthoringMode; readonly hasSufficientBasis: boolean; readonly topic: string;
  readonly emptyReason?: 'no_matching_concept_or_source' | 'source_question_not_found' | 'no_supporting_materials';
  readonly concept?: {
    readonly id: string; readonly rev: number; readonly title: string; readonly summary?: string; readonly subject?: string;
  };
  readonly conceptIds: readonly string[];
  readonly mastery: {
    readonly level: RecordFlowMasteryLevel; readonly score: number | null; readonly retrievability: number | null;
    readonly beliefState?: 'observed' | 'prior_belief' | 'unknown'; readonly independentCount?: number;
    readonly evidenceCount: number; readonly forgettingTrend: AuthoringForgettingTrend;
  };
  readonly relatedConcepts: readonly { readonly id: string; readonly title: string; readonly relation: string }[];
  readonly mistakes: readonly AuthoringMistakeRecord[]; readonly stickingPoints: readonly AuthoringStickingPoint[];
  readonly sourceSnippets: readonly AuthoringBasisSnippet[];
  readonly existingTextbookPages: readonly {
    readonly id: string; readonly rev: number; readonly title: string; readonly excerpt?: string
  }[];
  readonly existingQuestionPrompts: readonly string[]; readonly sourceQuestion?: AuthoringSourceQuestionContext;
  readonly witnessFactIds: readonly string[]; readonly assembledContext?: AssembledLearnerContext;
};
export type AuthoringBasisRequest = ConceptAuthoringQuery & Omit<ConceptAuthoringOptions, 'heldFactIds'> & {
  readonly snap: FlowGraphSnapshot;
  readonly heldFactIds: ReadonlySet<string>;
};
export type AuthoringBasisInput = Omit<AuthoringBasisRequest, 'snap' | 'heldFactIds' | 'assembledContext' | 'misconceptions'>;

type AttemptSelection = {
  readonly attempt: RawFlowFact; readonly itemId: string; readonly prompt: string; readonly sourceQuestionId: string
};
type TopicQuery = { readonly normalized: string; readonly phrases: readonly string[]; readonly tokens: readonly string[] };
const isSnippetKind = (kind?: string): kind is AuthoringBasisSnippet['kind'] => !!kind && Object.hasOwn(ORIGIN_LABELS, kind);
const ORIGIN_LABELS: Readonly<Record<AuthoringBasisSnippet['kind'], string>> = {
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

function authoringMaterial(fact: RawFlowFact, query?: TopicQuery) {
  const { kind, title } = describeBasisFact(fact.type, fact.data);
  if (!isSnippetKind(kind)) return;
  const data = rec(fact.data);
  const questions = fact.type === 'activity.workbookPaper' ? arr(data.questions).map(rec) : [];
  const capture = fact.type === 'capture.source' ? fragmentPreview(data) : undefined;
  const body = text(data.summary) || text(data.excerpt) || text(data.text) || text(capture?.text);
  const prompt = !body || kind === 'question' ? questionFields(fact).prompt : '';
  const blocks = blockText(fact);
  const excerpt = body || prompt || text(blocks) ||
    text(data.answer) || text(questions.map(q => text(q.prompt, 240)).filter(Boolean).join('；'));
  if (query && !topicMatchesText(`${title ?? ''} ${excerpt} ${text(data.subject)} ${blocks}`, query)) return;
  return { kind, title: capture?.title || title || fact.id, excerpt, prompt, questions };
}

export function recentFlowFragments(snap: FlowGraphSnapshot, asOfMs: number, held?: ReadonlySet<string>) {
  const fragments = recentLearningFragments(snap.factsById, asOfMs, held);
  const concepts = [...snap.factsById.values()].filter(fact =>
    (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') && !held?.has(fact.id) && isConcept(fact),
  ).map(({ id, data }) => {
    const value = rec(data);
    const linkedIds = new Set<string>();
    const absorbedIds = new Set<string>();
    for (const link of snap.neighborsById.get(id) ?? []) {
      const other = snap.factsById.get(link.targetId);
      if (!other || held?.has(other.id)) continue;
      linkedIds.add(other.id);
      if (other.type !== 'content.textbookPage' || rec(other.data).archived) continue;
      for (const ref of arr(rec(other.data).basis)) absorbedIds.add(str(rec(ref).id));
    }
    return {
      id, title: str(value.canonicalName) || str(value.title), aliases: arr(value.aliases).map(a => str(a)),
      linkedIds, absorbedIds, discipline: extractDiscipline(data),
    };
  });
  return matchRecentFragments(concepts, fragments);
}

function authoringMaterials(request: AuthoringBasisRequest, related: ReadonlySet<string>, query: TopicQuery) {
  const sourceSnippets: AuthoringBasisSnippet[] = [];
  const existingTextbookPages: ConceptAuthoringContext['existingTextbookPages'][number][] = [];
  const prompts = new Set<string>();
  const promptSources = new Set<string>();
  const priority = new Set(request.prioritySourceIds);
  const facts = request.snap.factsById;
  for (const id of new Set([...priority, ...facts.keys()])) {
    const fact = facts.get(id);
    if (!fact) continue;
    const { rev } = fact;
    const linked = priority.has(id) || related.has(id);
    if ((!linked && !query.normalized) || !canUse(fact, request.snap, request.heldFactIds)) continue;
    const material = authoringMaterial(fact, linked ? undefined : query);
    if (!material) continue;
    const { kind, title, excerpt, prompt, questions } = material;
    if (excerpt && sourceSnippets.length < 10) sourceSnippets.push({ id, rev, kind, title, excerpt, originLabel: ORIGIN_LABELS[kind] });
    if (fact.type === 'content.textbookPage' && existingTextbookPages.length < 6) {
      existingTextbookPages.push({ id, rev, title, ...(excerpt ? { excerpt } : {}) });
    }
    if (prompts.size >= 12) continue;
    const before = prompts.size;
    if (kind === 'question' && prompt) prompts.add(prompt);
    for (const q of questions) {
      const value = text(q.prompt, 1200);
      if (value) prompts.add(value);
      if (prompts.size >= 12) break;
    }
    if (prompts.size > before) promptSources.add(id);
  }
  return { promptSources, sourceSnippets, existingTextbookPages, existingQuestionPrompts: [...prompts] };
}

function itemAnswer(attempt: RawFlowFact, itemId: string, limit: number) {
  const data = rec(attempt.data);
  const row = arr(data.feedback).map(rec).find(item => str(item.questionId) === itemId);
  return { row, learnerAnswer: text(row?.answer, limit) || text(rec(data.answers)[itemId], limit) };
}

function selectAttempt(
  snap: FlowGraphSnapshot, attemptId: string, held: ReadonlySet<string>, wantedSourceQuestionId?: string, mistakeItemId?: string,
): AttemptSelection | undefined {
  const attempt = snap.factsById.get(attemptId);
  if (!canUse(attempt, snap, held) || attempt.type !== 'activity.workbookAttempt') return undefined;
  const data = rec(attempt.data);
  const paper = snap.factsById.get(str(data.paperId));
  if ((paper || mistakeItemId) && !canUse(paper, snap, held)) return undefined;
  const questionsById = recordFlowAttemptQuestions(data, paper?.data);
  const focusIds = data.focusIds;
  const rows = arr(data.feedback).map(rec)
    .filter(row => !Array.isArray(focusIds) || focusIds.includes(str(row.questionId)));
  const isWrong = (row: Record<string, unknown>) =>
    ['incorrect', 'partial'].includes(snap.assessmentsByKey.get(`${attemptId}:${str(row.questionId)}`)?.verdict ?? str(row.result));
  const sourceOf = (row: Record<string, unknown>) => str(rec(questionsById.get(str(row.questionId))?.sourceQuestionRef).id);
  if (mistakeItemId) {
    const row = rows.find(item => str(item.questionId) === mistakeItemId);
    if (!row || !isWrong(row)) return undefined;
    const sourceQuestionId = sourceOf(row);
    if (wantedSourceQuestionId && sourceQuestionId !== wantedSourceQuestionId) return undefined;
    if (sourceQuestionId && !canUse(snap.factsById.get(sourceQuestionId), snap, held)) return undefined;
    const prompt = text(questionsById.get(mistakeItemId)?.prompt, 2400);
    return prompt ? { attempt, itemId: mistakeItemId, prompt, sourceQuestionId } : undefined;
  }
  const matches = wantedSourceQuestionId ? rows.filter(item => sourceOf(item) === wantedSourceQuestionId) : rows;
  const choices = matches.length ? matches : rows;
  const row = choices.find(isWrong) ?? choices[0];
  const itemId = str(row?.questionId) || questionsById.keys().next().value || '';
  const question = questionsById.get(itemId) ?? questionsById.values().next().value;
  const sourceQuestionId = str(rec(question?.sourceQuestionRef).id);
  if (wantedSourceQuestionId && sourceQuestionId !== wantedSourceQuestionId) return undefined;
  if (!canUse(snap.factsById.get(sourceQuestionId), snap, held)) return undefined;
  return { attempt, itemId, prompt: text(question?.prompt, 2400), sourceQuestionId };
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
  const { row, learnerAnswer } = itemAnswer(attempt, selection.itemId, 1600);
  const assessment = snap.assessmentsByKey.get(`${attempt.id}:${selection.itemId}`);
  const verdict = assessment?.verdict || str(row?.result) || undefined;
  const errorStage = assessment?.errorStage || str(row?.errorStage) || undefined;
  const errorStageLabel = formatErrorStageLabel(errorStage);
  const mistakeSummary = (errorStageLabel
    ? `${errorStageLabel}：作答需要针对该环节复盘。`
    : verdict === 'incorrect' || verdict === 'partial' ? '本次作答未完全正确，需对照原题与作答复盘。' : undefined);
  return {
    ...base, attemptId: attempt.id,
    ...(selection.itemId ? { itemId: selection.itemId } : {}), ...(learnerAnswer ? { learnerAnswer } : {}),
    ...(verdict ? { verdict } : {}),
    ...(errorStage && errorStageLabel ? { errorStage, errorStageLabel } : {}),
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
) {
  const ids = new Set<string>();
  let unchanged = true;
  const collect = (id?: string) => {
    if (!id) return;
    const fact = snap.factsById.get(id);
    if (held.has(id) || (fact && isCrisis(fact, snap))) unchanged = false;
    else if (fact) ids.add(id);
  };
  for (const witness of assembled?.witnesses ?? []) collect(witness.id);
  for (const block of assembled?.blocks ?? []) for (const item of block.items) collect(item.factId);
  const value = unchanged && assembled ? {
    ...assembled, witnesses: [...assembled.witnesses],
    blocks: assembled.blocks.map(block => ({ ...block, items: [...block.items] })),
  } : undefined;
  return { ids, value };
}

function authoringConcepts(
  request: AuthoringBasisRequest, explicit: boolean, source: AuthoringSourceQuestionContext | undefined,
  assembledIds: ReadonlySet<string>, parsedTopic: TopicQuery,
) {
  const { snap, heldFactIds } = request;
  const allowed = (fact?: RawFlowFact): fact is RawFlowFact => canUse(fact, snap, heldFactIds) && isConcept(fact);
  const resolve = (ids: readonly string[]) => ids.map(id => snap.factsById.get(id)).filter(allowed);
  if (request.subject) {
    const subject = normalized(request.subject);
    return [...snap.factsById.values()].filter(allowed)
      .filter(fact => normalized(extractDiscipline(fact.data) ?? '') === subject)
      .slice(0, 4);
  }
  if (explicit) {
    const ids = unique([...(request.conceptId ? [request.conceptId] : []), ...(request.conceptIds ?? [])]);
    const concepts = resolve(ids);
    return concepts.length ? concepts : resolve(source?.conceptIds ?? []);
  }
  const assembled = resolve([...assembledIds].sort(compareId));
  const textbook = request.mode === 'full' || request.mode === 'cheatsheet';
  if (assembled.length || !parsedTopic.normalized) return textbook ? assembled.slice(0, textbookConceptLimit) : assembled;
  return [...snap.factsById.values()].filter(allowed)
    .map(fact => ({ fact, score: conceptTopicScore(fact, parsedTopic) }))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || compareId(a.fact.id, b.fact.id))
    .slice(0, textbook ? textbookConceptLimit : 4)
    .map(hit => hit.fact);
}

function authoringMistakes(request: AuthoringBasisRequest, selectedFlows: readonly RecordFlowView[]): AuthoringMistakeRecord[] {
  const { snap, heldFactIds: held } = request;
  const usableAttempts = dedupeBy(selectedFlows.flatMap(item => item.attempts), attempt => `${attempt.attemptId}:${attempt.itemId}`)
    .filter(({ attemptId, paperId }) =>
      canUse(snap.factsById.get(attemptId), snap, held) && canUse(snap.factsById.get(paperId), snap, held));
  const papers = new Map<string, ReturnType<typeof recordFlowAttemptQuestions>>();
  return usableAttempts
    .filter(attempt => attempt.verdict === 'incorrect' || attempt.verdict === 'partial' || Boolean(attempt.errorStage))
    .slice(0, 10)
    .map(attempt => {
      const questions = getOrInit(papers, attempt.paperId, () =>
        recordFlowAttemptQuestions(undefined, snap.factsById.get(attempt.paperId)?.data));
      const question = questions.get(attempt.itemId);
      const id = str(rec(question?.sourceQuestionRef).id);
      const source = id ? snap.factsById.get(id) : undefined;
      const questionId = canUse(source, snap, held) ? id : undefined;
      const questionPrompt = text(question?.prompt, 1200) || (questionId ? questionFields(source).prompt : '');
      const { learnerAnswer } = itemAnswer(snap.factsById.get(attempt.attemptId)!, attempt.itemId, 800);
      const label = attempt.errorStage ? formatErrorStageLabel(attempt.errorStage) : undefined;
      return {
        attemptId: attempt.attemptId, paperId: attempt.paperId, paperTitle: attempt.paperTitle, itemId: attempt.itemId,
        ...(questionId ? { questionId } : {}), ...(questionPrompt ? { questionPrompt } : {}), verdict: attempt.verdict,
        ...(attempt.errorStage && label ? { errorStage: attempt.errorStage, errorStageLabel: label } : {}),
        summary: mistakeSummary(attempt, snap, label),
        ...(learnerAnswer ? { learnerAnswer } : {}), occurredAt: isoOrNull(attempt.occurredAt),
      };
    });
}

function authoringAnchor(request: AuthoringBasisRequest) {
  const { snap, heldFactIds, attemptId, mistakeItemId } = request;
  const mode = request.mode ?? (request.scene === 'today_practice' ? 'concept_gap'
    : request.sourceQuestionId || attemptId ? 'mistake_variant' : 'full');
  const explicitId = str(request.sourceQuestionId);
  const selection = attemptId ? selectAttempt(snap, attemptId, heldFactIds, explicitId, mistakeItemId) : undefined;
  const id = explicitId || selection?.sourceQuestionId;
  const source = id ? sourceContext(snap, id, heldFactIds, selection) : undefined;
  const sourceQuestion = source && mistakeItemId && selection ? { ...source, prompt: selection.prompt } : source;
  const mistake: AuthoringMistakeRecord | undefined = mistakeItemId && selection ? {
    attemptId: selection.attempt.id,
    paperId: str(rec(selection.attempt.data).paperId),
    itemId: selection.itemId,
    questionPrompt: selection.prompt,
    ...(selection.sourceQuestionId ? { questionId: selection.sourceQuestionId } : {}),
    ...(sourceQuestion?.learnerAnswer ? { learnerAnswer: sourceQuestion.learnerAnswer } : {}),
    summary: '学习者选中的错题，请围绕这道题考查的概念与易错步骤补题。',
    occurredAt: isoOrNull(str(rec(selection.attempt.data).submittedAt)),
  } : undefined;
  const explicit = Boolean(request.conceptId || request.conceptIds?.length || explicitId || attemptId || request.subject);
  return { mode, sourceQuestion, explicit, mistake };
}

const forgettingTrend = (retrievability: number | null): AuthoringForgettingTrend =>
  retrievability === null ? 'unknown' : retrievability < 0.55 ? 'urgent' : retrievability < 0.78 ? 'fading' : 'stable';

function authoringProfile(snap: FlowGraphSnapshot, concepts: readonly RawFlowFact[], source?: AuthoringSourceQuestionContext) {
  const conceptIds = concepts.map(fact => fact.id);
  const selectedFlows = conceptIds.map(id => projectRecordFlow(id, snap)).filter(flow => flow !== null);
  const flow = selectedFlows[0] ?? (source ? projectRecordFlow(source.id, snap) : null);
  const witnessFlows = selectedFlows.length || !flow ? selectedFlows : [flow];
  const fact = concepts[0];
  const data = rec(fact?.data);
  const summary = text(data.summary) || text(blockText(fact)) || text(data.body);
  const concept = fact && flow ? {
    id: fact.id, rev: fact.rev, title: flow.identity.title,
    ...(summary ? { summary } : {}), ...(flow.identity.subject ? { subject: flow.identity.subject } : {}),
  } : undefined;
  const mastery = flow?.mastery ?? { level: 'unknown' as const, score: null, retrievability: null, evidenceCount: 0 };
  const profile = { ...mastery, forgettingTrend: forgettingTrend(mastery.retrievability) };
  const relatedConcepts = dedupeBy([
    ...concepts.slice(1).map(({ id, type, data }) => ({ id, title: describeBasisFact(type, data).title ?? id, relation: '联合主题' })),
    ...selectedFlows.flatMap(item => item.graphNeighbors.filter(n => n.kind === 'concept' && !conceptIds.includes(n.id))),
  ], item => item.id).slice(0, textbookConceptLimit);
  return { concept, conceptIds, selectedFlows, witnessFlows, mastery: profile, relatedConcepts };
}

function assessAuthoringBasis(
  mode: ConceptAuthoringMode, hasGoalSkeleton: boolean, basis: Omit<ConceptAuthoringContext, 'mode' | 'hasSufficientBasis' | 'emptyReason'>,
): ConceptAuthoringContext {
  const { concept, sourceQuestion, sourceSnippets, existingTextbookPages, mistakes, stickingPoints, existingQuestionPrompts } = basis;
  const sources = sourceSnippets.length + existingTextbookPages.length + mistakes.length;
  const supported = sources || concept?.summary || stickingPoints.length || existingQuestionPrompts.length || hasGoalSkeleton;
  const emptyReason = mode === 'mistake_variant' && !sourceQuestion?.prompt ? 'source_question_not_found'
    : !concept && !sources ? 'no_matching_concept_or_source' : concept && !supported ? 'no_supporting_materials' : undefined;
  return { mode, hasSufficientBasis: emptyReason === undefined, ...(emptyReason ? { emptyReason } : {}), ...basis };
}

function questionDiscipline(flows: readonly RecordFlowView[], snap: FlowGraphSnapshot, witnesses: readonly string[]) {
  let first: DisciplineContext | undefined;
  for (const { kind, id } of flows.flatMap(flow => flow.provenance)) {
    if (kind !== 'discipline' || !witnesses.includes(id)) continue;
    const raw = rec(snap.factsById.get(id)?.data).discipline_context;
    if (!raw) continue;
    try {
      const context = parseDisciplineContext(raw);
      if (context.calculatorAllowed === false) return context;
      first ??= context;
    } catch { /* Legacy discipline assets may only describe the learning scope. */ }
  }
  return first;
}

function directAuthoringBasis(request: AuthoringBasisRequest): ConceptAuthoringContext {
  const { snap, heldFactIds: held } = request;
  const topic = str(request.subject) || str(request.topic);
  const { mode, sourceQuestion, explicit, mistake } = authoringAnchor(request);
  const assembled = filterAssembled(request.assembledContext, snap, held);
  const parsedTopic = topicQuery(topic);
  const concepts = authoringConcepts(request, explicit, sourceQuestion, assembled.ids, parsedTopic);
  const { concept, conceptIds, selectedFlows, witnessFlows, mastery, relatedConcepts } = authoringProfile(snap, concepts, sourceQuestion);
  const mistakes = authoringMistakes(request, selectedFlows);
  if (mistake) {
    const duplicate = mistakes.findIndex(m => m.attemptId === mistake.attemptId && m.itemId === mistake.itemId);
    if (duplicate >= 0) mistakes.splice(duplicate, 1);
    mistakes.unshift(mistake);
  }
  const causes = (request.misconceptions ?? []).filter(({ fact, value, sources }) =>
    ![fact, ...sources].some(s => held.has(s.ref.id)) && (conceptIds.length ? conceptIds.includes(value.conceptId)
      : assembled.ids.has(fact.ref.id) || topicMatchesText(value.rule, parsedTopic)));
  for (const { value } of causes.slice(0, 4)) {
    const index = mistakes.findIndex(m => value.sourceRefs?.some(r => r.id === m.attemptId && r.itemId === m.itemId));
    if (index < 0) mistakes.push({ summary: value.rule, occurredAt: null });
    else mistakes[index] = { ...mistakes[index]!, summary: value.rule };
  }

  const stickingPoints: AuthoringStickingPoint[] = [
    ...causes.map(({ fact, value }) => ({
      kind: 'misconception' as const, id: fact.ref.id, title: '薄弱错因', excerpt: value.rule, occurredAt: null,
      ...(value.errorStage && { errorStage: value.errorStage, errorStageLabel: formatErrorStageLabel(value.errorStage) }),
    })),
    ...selectedFlows.flatMap(item => item.discussions)
      .filter(item => !held.has(item.turnId) && !snap.feedbackByTurnId.get(item.turnId)?.isCrisis)
      .map(item => ({
        kind: 'discussion' as const, id: item.turnId, title: item.title, excerpt: item.excerpt, occurredAt: isoOrNull(item.occurredAt)
      })),
  ].slice(0, 8);

  const causeIds = new Set(causes.flatMap(({ fact, sources }) => [fact, ...sources].map(s => s.ref.id as string)));
  const relatedIds = new Set([
    ...selectedFlows.flatMap(item => [...item.graphNeighbors, ...item.provenance, ...item.derived])
      .map(item => item.id).filter(id => id !== 'onboarding' && !held.has(id)),
    ...conceptIds, ...(explicit ? [] : assembled.ids), ...causeIds, ...(sourceQuestion ? [sourceQuestion.id] : []),
    ...mistakes.flatMap(m => [m.paperId, m.questionId].filter((id): id is string => Boolean(id))),
  ]);
  const { promptSources, ...materials } = authoringMaterials(request, relatedIds, parsedTopic);
  const goal = request.goalBasis?.id;
  const goalId = goal && !held.has(goal) ? goal : undefined;
  const textbook = mode === 'full' || mode === 'cheatsheet';
  const hasGoalSkeleton = textbook && Boolean(concept) && Boolean(goalId || request.bootstrapSkeleton);
  const references = [
    ...materials.sourceSnippets.map(item => item.id),
    ...mistakes.flatMap(m => [m.attemptId, m.paperId, m.questionId].filter((id): id is string => Boolean(id))),
    ...stickingPoints.map(({ id }) => id.startsWith('error:') ? id.slice(6).split(':')[0] ?? '' : id),
  ];
  const goals = hasGoalSkeleton && goalId ? [goalId] : [];
  const witnesses = unique([
    ...witnessFlows.flatMap(item => agentFlowFromRecord(item, snap)?.witnessFactIds ?? []),
    ...(hasGoalSkeleton ? conceptIds : []), ...goals, ...relatedIds, ...references,
    ...(textbook ? [...promptSources, ...materials.existingTextbookPages.map(item => item.id)] : []),
  ]).filter(id => id !== 'onboarding' && !held.has(id) &&
    ((hasGoalSkeleton && id === goalId) || causeIds.has(id) || canUse(snap.factsById.get(id), snap, held)));

  // 为候选题版留位。仅在超出预算时优先保留所选概念和进入编书上下文的依据。
  const limit = assetBasisLimit - textbookQuestionLimit;
  let witnessFactIds = witnesses;
  if (textbook && witnesses.length > limit) {
    const primary = new Set([
      ...conceptIds, ...goals, ...references, ...promptSources, ...materials.existingTextbookPages.map(item => item.id),
      ...relatedConcepts.map(item => item.id), ...causes.slice(0, 4).map(({ fact }) => fact.ref.id as string),
    ]);
    witnessFactIds = witnesses.toSorted((a, b) => Number(primary.has(b)) - Number(primary.has(a))).slice(0, limit);
  }
  const masteryBasis = concept && snap.masteryBasisByConcept?.get(concept.id);
  const supported = !masteryBasis || masteryBasis.every(id => witnessFactIds.includes(id));
  const discipline = mode === 'concept_gap' || mode === 'mistake_variant'
    ? questionDiscipline(witnessFlows, snap, witnessFactIds) : undefined;
  return assessAuthoringBasis(mode, hasGoalSkeleton, {
    ...(discipline && { discipline_context: discipline }),
    topic: topic || concept?.title || mistake?.questionPrompt?.slice(0, 120) || '', ...(concept ? { concept } : {}), conceptIds,
    mastery: supported ? mastery : {
      level: 'unknown', score: null, retrievability: null, evidenceCount: 0, forgettingTrend: 'unknown',
    },
    relatedConcepts, mistakes, stickingPoints, ...materials, ...(sourceQuestion ? { sourceQuestion } : {}), witnessFactIds,
    ...(assembled.value ? { assembledContext: assembled.value } : {}),
  });
}

function fallbackConceptIds(request: AuthoringBasisRequest): string[] {
  const goalLinked = new Set<string>();
  for (const fact of request.snap.factsById.values()) {
    if (describeBasisFact(fact.type, fact.data).kind !== 'goal' || !canUse(fact, request.snap, request.heldFactIds)) continue;
    for (const edge of request.snap.neighborsById.get(fact.id) ?? []) {
      if (isConcept(request.snap.factsById.get(edge.targetId))) goalLinked.add(edge.targetId);
    }
  }
  const rank = (id: string) => {
    const mastery = request.snap.masteryByConcept?.get(id);
    if (mastery?.level === 'fragile') return 0;
    if (forgettingTrend(mastery?.retrievability ?? null) === 'urgent') return 1;
    if (!mastery || mastery.level === 'unknown' || mastery.evidenceCount === 0) return 2;
    if (goalLinked.has(id)) return 3;
    return mastery.level === 'developing' ? 4 : 5;
  };
  return [...request.snap.factsById.values()]
    .filter(fact => canUse(fact, request.snap, request.heldFactIds) && isConcept(fact))
    .map(({ id }) => ({ id, rank: rank(id), retrieval: request.snap.masteryByConcept?.get(id)?.retrievability ?? 2 }))
    .sort((a, b) => a.rank - b.rank || a.retrieval - b.retrieval || compareId(a.id, b.id))
    .map(fact => fact.id);
}

/** Unified L1-L4 deterministic authoring recall. heldFactIds is mandatory at this public privacy boundary. */
export function buildAuthoringBasis(request: AuthoringBasisRequest): ConceptAuthoringContext {
  const direct = directAuthoringBasis(request);
  const fallbackAllowed = (request.mode === 'concept_gap' || (request.scene === 'today_practice' && request.mode === undefined)) &&
    !request.conceptId && !request.conceptIds?.length && !request.sourceQuestionId && !request.attemptId && !request.subject;
  if (!fallbackAllowed || direct.emptyReason !== 'no_matching_concept_or_source') return direct;
  for (const conceptId of fallbackConceptIds(request).slice(0, 8)) {
    const fallback = directAuthoringBasis({ ...request, conceptId, conceptIds: [conceptId] });
    if (fallback.hasSufficientBasis) return fallback;
  }
  return direct;
}
