import type { AssembledLearnerContext } from '@mangekyo/kernel';
import {
  describeBasisFact,
  projectAgentRecordFlow,
  projectRecordFlow,
  recordFlowAttemptQuestions,
  type FlowGraphSnapshot,
  type RawFlowFact,
  type RecordFlowAttempt,
  type RecordFlowMasteryLevel,
} from './views/record-flow.ts';
import { arr, formatErrorStageLabel, rec, str } from './views/mastery.ts';

export type ConceptAuthoringMode = 'full' | 'cheatsheet' | 'concept_gap' | 'mistake_variant';
export type ConceptAuthoringQuery = {
  readonly topic?: string;
  readonly conceptId?: string;
  readonly sourceQuestionId?: string;
  readonly attemptId?: string;
  readonly mode?: ConceptAuthoringMode;
};
export type AuthoringBasisSnippet = {
  readonly id: string;
  readonly rev: number;
  readonly kind: 'material' | 'external' | 'textbook' | 'note' | 'paper' | 'question';
  readonly title: string;
  readonly excerpt: string;
  readonly originLabel?: string;
};
export type AuthoringMistakeRecord = {
  readonly attemptId: string;
  readonly paperId: string;
  readonly paperTitle: string;
  readonly itemId: string;
  readonly questionId?: string;
  readonly questionPrompt?: string;
  readonly verdict: string;
  readonly errorStage?: string;
  readonly errorStageLabel?: string;
  readonly summary: string;
  readonly learnerAnswer?: string;
  readonly occurredAt: string | null;
};
export type AuthoringStickingPoint = {
  readonly kind: 'misconception' | 'discussion';
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly errorStage?: string;
  readonly errorStageLabel?: string;
  readonly occurredAt: string | null;
};
export type AuthoringSourceQuestionContext = {
  readonly id: string;
  readonly rev: number;
  readonly prompt: string;
  readonly answer?: string;
  readonly explanation?: string;
  readonly conceptIds: readonly string[];
  readonly attemptId?: string;
  readonly itemId?: string;
  readonly learnerAnswer?: string;
  readonly verdict?: string;
  readonly errorStage?: string;
  readonly errorStageLabel?: string;
  readonly mistakeSummary?: string;
};
export type AuthoringForgettingTrend = 'stable' | 'fading' | 'urgent' | 'unknown';
export type ConceptAuthoringOptions = {
  readonly heldFactIds?: ReadonlySet<string>;
  readonly assembledContext?: AssembledLearnerContext;
  readonly goalBasis?: { readonly id: string; readonly title: string; readonly text?: string };
  readonly bootstrapSkeleton?: boolean;
};
export type ConceptAuthoringContext = {
  readonly mode: ConceptAuthoringMode;
  readonly hasSufficientBasis: boolean;
  readonly emptyReason?: 'no_matching_concept_or_source' | 'source_question_not_found' | 'no_supporting_materials';
  readonly topic: string;
  readonly concept?: {
    readonly id: string;
    readonly rev: number;
    readonly title: string;
    readonly summary?: string;
    readonly subject?: string;
  };
  readonly mastery: {
    readonly level: RecordFlowMasteryLevel;
    readonly score: number | null;
    readonly retrievability: number | null;
    readonly evidenceCount: number;
    readonly forgettingTrend: AuthoringForgettingTrend;
  };
  readonly relatedConcepts: readonly { readonly id: string; readonly title: string; readonly relation: string }[];
  readonly mistakes: readonly AuthoringMistakeRecord[];
  readonly stickingPoints: readonly AuthoringStickingPoint[];
  readonly sourceSnippets: readonly AuthoringBasisSnippet[];
  readonly existingTextbookPages: readonly {
    readonly id: string;
    readonly rev: number;
    readonly title: string;
    readonly excerpt?: string;
  }[];
  readonly existingQuestionPrompts: readonly string[];
  readonly sourceQuestion?: AuthoringSourceQuestionContext;
  readonly witnessFactIds: readonly string[];
  readonly assembledContext?: AssembledLearnerContext;
};

type AttemptSelection = {
  readonly attempt: RawFlowFact;
  readonly itemId: string;
  readonly prompt: string;
  readonly sourceQuestionId: string;
};
const SNIPPET_KINDS = new Set<AuthoringBasisSnippet['kind']>(['material', 'external', 'textbook', 'note', 'paper', 'question']);
const ORIGIN_LABELS: Readonly<Record<string, string>> = {
  material: '原件',
  external: '外部来源',
  textbook: '教材',
  note: '笔记',
  paper: '试卷',
  question: '题库',
};
const ANSWER_LABEL = /^(?:参考答案|标准答案|答案)\s*[：:]\s*(.*)$/;
const RUBRIC_LABEL = /^(?:评分要点|评分标准|解析|解题思路|要点|说明)\s*[：:]\s*(.*)$/;

const text = (value: unknown, max = 600) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';
const isCrisis = (fact: RawFlowFact, snap: FlowGraphSnapshot) =>
  fact.type === 'activity.studyTurn' && Boolean(snap.feedbackByTurnId.get(fact.id)?.isCrisis);
const isoOrNull = (value: string | null) => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
};
const blockText = (fact?: Pick<RawFlowFact, 'data'>) =>
  arr(rec(fact?.data).blocks)
    .map(block => {
      const body = rec(rec(block).body);
      return (
        text(body.text) ||
        text(body.latex) ||
        arr(body.rows)
          .map(row =>
            arr(row)
              .map(cell => text(cell, 160))
              .join(' ｜ '),
          )
          .join('\n')
      );
    })
    .filter(Boolean)
    .join('\n');

function solutionBlocks(data: Record<string, unknown>, promptBlockId: string) {
  const answerParts: string[] = [];
  const rubricParts: string[] = [];
  for (const rawBlock of arr(data.blocks)) {
    const block = rec(rawBlock);
    const blockId = str(block.id);
    if (blockId && blockId === promptBlockId) continue;
    const raw = str(rec(block.body).text) || str(rec(block.body).latex);
    if (!raw) continue;
    let section: 'answer' | 'rubric' | null = null;
    const blockAnswers: string[] = [];
    const blockRubrics: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      const ans = ANSWER_LABEL.exec(trimmed);
      if (ans) {
        section = 'answer';
        if (ans[1]?.trim()) blockAnswers.push(ans[1].trim());
        continue;
      }
      const rub = RUBRIC_LABEL.exec(trimmed);
      if (rub) {
        section = 'rubric';
        if (rub[1]?.trim()) blockRubrics.push(rub[1].trim());
        continue;
      }
      if (section === 'answer' && trimmed) blockAnswers.push(trimmed);
      else if (section === 'rubric' && trimmed) blockRubrics.push(trimmed);
    }
    if (blockAnswers.length || blockRubrics.length) {
      if (blockAnswers.length) answerParts.push(blockAnswers.join('\n'));
      if (blockRubrics.length) rubricParts.push(blockRubrics.join('\n'));
    } else if (blockId === 'answer' || blockId === 'solution') answerParts.push(raw);
    else rubricParts.push(raw);
  }
  return { answer: answerParts.join('\n').trim().slice(0, 4000), explanation: rubricParts.join('\n').trim().slice(0, 8000) };
}

function questionFields(fact?: Pick<RawFlowFact, 'data'>) {
  const data = rec(fact?.data);
  const promptBlockId = str(data.promptBlockId);
  const promptBlock = arr(data.blocks).find(block => str(rec(block).id) === promptBlockId);
  const fromBlocks = solutionBlocks(data, promptBlockId);
  return {
    prompt: text(data.prompt, 2400) || text(rec(rec(promptBlock).body).text, 2400),
    answer: text(data.answer, 1600) || text(data.expected, 1600) || text(fromBlocks.answer, 1600),
    explanation:
      text(data.explanation, 1600) ||
      text(data.rubric, 1600) ||
      text(rec(data.assessment_contract).explanation, 1600) ||
      text(fromBlocks.explanation, 1600),
  };
}

function excerptOf(fact: RawFlowFact): string {
  const data = rec(fact.data);
  const paperPrompts =
    fact.type === 'activity.workbookPaper'
      ? arr(data.questions)
          .map(q => text(rec(q).prompt, 240))
          .filter(Boolean)
          .join('；')
      : '';
  return (
    text(data.summary) ||
    text(data.excerpt) ||
    text(data.text) ||
    questionFields(fact).prompt ||
    text(blockText(fact)) ||
    text(data.answer) ||
    text(paperPrompts)
  );
}

function selectAttempt(snap: FlowGraphSnapshot, attemptId: string, wantedSourceQuestionId?: string): AttemptSelection | undefined {
  const attempt = snap.factsById.get(attemptId);
  if (!attempt || attempt.type !== 'activity.workbookAttempt') return undefined;
  const data = rec(attempt.data);
  const paper = snap.factsById.get(str(data.paperId));
  const questionsById = recordFlowAttemptQuestions(data, paper?.data);
  const rows = arr(data.feedback).map(rec);
  const isWrong = (r: Record<string, unknown>) =>
    ['incorrect', 'partial'].includes(snap.assessmentsByKey.get(`${attemptId}:${str(r.questionId)}`)?.verdict ?? str(r.result));
  const sourceOf = (r: Record<string, unknown>) => str(rec(questionsById.get(str(r.questionId))?.sourceQuestionRef).id);
  const row =
    (wantedSourceQuestionId
      ? (rows.find(c => sourceOf(c) === wantedSourceQuestionId && isWrong(c)) ?? rows.find(c => sourceOf(c) === wantedSourceQuestionId))
      : undefined) ??
    rows.find(isWrong) ??
    rows[0];
  const itemId = str(row?.questionId) || [...questionsById.keys()][0] || '';
  const question = questionsById.get(itemId) ?? [...questionsById.values()][0];
  const sourceQuestionId = str(rec(question?.sourceQuestionRef).id);
  if (!sourceQuestionId || !snap.factsById.has(sourceQuestionId)) return undefined;
  return { attempt, itemId: itemId || str(row?.questionId), prompt: text(question?.prompt, 2400), sourceQuestionId };
}

function sourceContext(
  snap: FlowGraphSnapshot,
  questionId: string,
  selection?: AttemptSelection,
): AuthoringSourceQuestionContext | undefined {
  const fact = snap.factsById.get(questionId);
  if (!fact || describeBasisFact(fact.type, fact.data).kind !== 'question') return undefined;
  const fields = questionFields(fact);
  const prompt = fields.prompt || selection?.prompt || '';
  if (!prompt) return { id: fact.id, rev: fact.rev, prompt: '', conceptIds: [] };
  const conceptIds = [
    ...new Set(
      (snap.neighborsById.get(fact.id) ?? [])
        .filter(edge => {
          const target = snap.factsById.get(edge.targetId);
          return target && describeBasisFact(target.type, target.data).kind === 'concept';
        })
        .map(edge => edge.targetId),
    ),
  ];
  const base = {
    id: fact.id,
    rev: fact.rev,
    prompt,
    conceptIds,
    ...(fields.answer ? { answer: fields.answer } : {}),
    ...(fields.explanation ? { explanation: fields.explanation } : {}),
  };
  if (!selection) return base;
  const attempt = selection.attempt;
  const row = arr(rec(attempt.data).feedback)
    .map(rec)
    .find(item => str(item.questionId) === selection.itemId);
  const assessment = snap.assessmentsByKey.get(`${attempt.id}:${selection.itemId}`);
  const verdict = assessment?.verdict || str(row?.result) || undefined;
  const errorStage = assessment?.errorStage || str(row?.errorStage) || undefined;
  const learnerAnswer = text(row?.answer, 1600) || text(rec(rec(attempt.data).answers)[selection.itemId], 1600);
  const misconception = (snap.assertionsByRef.get(attempt.id) ?? [])
    .flatMap(a =>
      arr(rec(a.data).evidence)
        .map(rec)
        .filter(ev => str(ev.id) === attempt.id && str(ev.itemId) === selection.itemId)
        .map(() => text(rec(a.data).text)),
    )
    .find(Boolean);
  const mistakeSummary =
    misconception ||
    (errorStage
      ? `${formatErrorStageLabel(errorStage)}：作答需要针对该环节复盘。`
      : verdict === 'incorrect' || verdict === 'partial'
        ? '本次作答未完全正确，需对照原题与作答复盘。'
        : undefined);
  return {
    ...base,
    attemptId: attempt.id,
    ...(selection.itemId ? { itemId: selection.itemId } : {}),
    ...(learnerAnswer ? { learnerAnswer } : {}),
    ...(verdict ? { verdict } : {}),
    ...(errorStage ? { errorStage, errorStageLabel: formatErrorStageLabel(errorStage) } : {}),
    ...(mistakeSummary ? { mistakeSummary } : {}),
  };
}

/** Pure, bounded authoring basis assembled only from authorized flow facts. */
export function buildConceptAuthoringContext(
  query: ConceptAuthoringQuery,
  snap: FlowGraphSnapshot,
  options?: ConceptAuthoringOptions,
): ConceptAuthoringContext {
  const held = options?.heldFactIds;
  const topic = str(query.topic);
  const mode = query.mode ?? (query.sourceQuestionId || query.attemptId ? 'mistake_variant' : 'full');
  const explicitQuestionId = str(query.sourceQuestionId);
  const attemptSel = query.attemptId ? selectAttempt(snap, query.attemptId, explicitQuestionId || undefined) : undefined;
  const selection = attemptSel && (!explicitQuestionId || explicitQuestionId === attemptSel.sourceQuestionId) ? attemptSel : undefined;
  const requestedQuestionId = explicitQuestionId || selection?.sourceQuestionId || '';
  const sourceQuestion = requestedQuestionId ? sourceContext(snap, requestedQuestionId, selection) : undefined;
  const requestedConcept = str(query.conceptId) ? snap.factsById.get(str(query.conceptId)) : undefined;
  const explicitConcept =
    requestedConcept && describeBasisFact(requestedConcept.type, requestedConcept.data).kind === 'concept' ? requestedConcept : undefined;
  const topicNeedle = topic.normalize('NFKC').toLocaleLowerCase();
  const topicConcept =
    !explicitConcept && topicNeedle
      ? [...snap.factsById.values()]
          .filter(
            f =>
              describeBasisFact(f.type, f.data).kind === 'concept' &&
              `${str(rec(f.data).title)} ${str(rec(f.data).canonicalName)} ${str(rec(f.data).summary)} ${blockText(f)}`
                .normalize('NFKC')
                .toLocaleLowerCase()
                .includes(topicNeedle),
          )
          .sort((a, b) => {
            const exact = (f: RawFlowFact) =>
              [str(rec(f.data).title), str(rec(f.data).canonicalName)].some(n => n.normalize('NFKC').toLocaleLowerCase() === topicNeedle)
                ? 0
                : 1;
            return exact(a) - exact(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
          })[0]
      : undefined;
  const conceptFact =
    explicitConcept ??
    topicConcept ??
    (!explicitConcept && sourceQuestion ? snap.factsById.get(sourceQuestion.conceptIds[0] ?? '') : undefined);
  const flow = conceptFact ? projectRecordFlow(conceptFact.id, snap) : sourceQuestion ? projectRecordFlow(sourceQuestion.id, snap) : null;
  const conceptData = rec(conceptFact?.data);
  const summary = text(conceptData.summary) || text(blockText(conceptFact)) || text(conceptData.body);
  const concept =
    conceptFact && flow
      ? {
          id: conceptFact.id,
          rev: conceptFact.rev,
          title: flow.identity.title,
          ...(summary ? { summary } : {}),
          ...(flow.identity.subject ? { subject: flow.identity.subject } : {}),
        }
      : undefined;
  const mastery = flow?.mastery ?? { level: 'unknown' as const, score: null, retrievability: null, evidenceCount: 0 };
  const forgettingTrend: AuthoringForgettingTrend =
    mastery.retrievability === null
      ? 'unknown'
      : mastery.retrievability < 0.55
        ? 'urgent'
        : mastery.retrievability < 0.78
          ? 'fading'
          : 'stable';
  const relatedConcepts = (flow?.graphNeighbors ?? [])
    .filter(i => i.kind === 'concept')
    .slice(0, 10)
    .map(({ id, title, relation }) => ({ id, title, relation }));

  const questionByItem = new Map<string, { id: string; prompt: string }>();
  for (const a of flow?.attempts ?? []) {
    for (const raw of arr(rec(snap.factsById.get(a.paperId)?.data).questions)) {
      const item = rec(raw);
      questionByItem.set(`${a.attemptId}:${str(item.id)}`, { id: str(rec(item.sourceQuestionRef).id), prompt: text(item.prompt, 1200) });
    }
  }
  const answerOf = (a: RecordFlowAttempt) => {
    const f = snap.factsById.get(a.attemptId);
    const r = arr(rec(f?.data).feedback)
      .map(rec)
      .find(item => str(item.questionId) === a.itemId);
    return text(r?.answer, 800) || text(rec(rec(f?.data).answers)[a.itemId], 800);
  };
  const mistakes: AuthoringMistakeRecord[] = (flow?.attempts ?? [])
    .filter(a => a.verdict === 'incorrect' || a.verdict === 'partial' || Boolean(a.errorStage))
    .slice(0, 10)
    .map(a => {
      const q = questionByItem.get(`${a.attemptId}:${a.itemId}`);
      const questionId = q?.id || undefined;
      const questionPrompt = q?.prompt || (questionId ? questionFields(snap.factsById.get(questionId)).prompt : '') || undefined;
      const assertion = (snap.assertionsByRef.get(a.attemptId) ?? []).find(f =>
        arr(rec(f.data).evidence).some(raw => str(rec(raw).itemId) === a.itemId),
      );
      const learnerAnswer = answerOf(a);
      return {
        attemptId: a.attemptId,
        paperId: a.paperId,
        paperTitle: a.paperTitle,
        itemId: a.itemId,
        ...(questionId ? { questionId } : {}),
        ...(questionPrompt ? { questionPrompt } : {}),
        verdict: a.verdict,
        ...(a.errorStage ? { errorStage: a.errorStage, errorStageLabel: formatErrorStageLabel(a.errorStage) } : {}),
        summary:
          text(rec(assertion?.data).text) ||
          `${a.paperTitle}（题 ${a.itemId}）${a.errorStage ? `出现${formatErrorStageLabel(a.errorStage)}阶段错因` : '作答未完全正确，需要复盘'}`,
        ...(learnerAnswer ? { learnerAnswer } : {}),
        occurredAt: isoOrNull(a.occurredAt),
      };
    });

  const stickingPoints: AuthoringStickingPoint[] = [
    ...(flow?.misconceptions ?? [])
      .filter(i => !held?.has(i.id))
      .map(i => {
        const label = i.errorStage ? formatErrorStageLabel(i.errorStage) : undefined;
        return {
          kind: 'misconception' as const,
          id: i.id,
          title: label ? `${label}错因` : '薄弱错因',
          excerpt: i.summary,
          ...(i.errorStage && label ? { errorStage: i.errorStage, errorStageLabel: label } : {}),
          occurredAt: isoOrNull(snap.factsById.get(i.id)?.createdTick ?? null),
        };
      }),
    ...(flow?.discussions ?? [])
      .filter(i => !held?.has(i.turnId) && !snap.feedbackByTurnId.get(i.turnId)?.isCrisis)
      .map(i => ({ kind: 'discussion' as const, id: i.turnId, title: i.title, excerpt: i.excerpt, occurredAt: isoOrNull(i.occurredAt) })),
  ].slice(0, 8);

  const relatedIds = new Set<string>([
    ...[...(flow?.graphNeighbors ?? []), ...(flow?.provenance ?? []), ...(flow?.derived ?? [])]
      .map(i => i.id)
      .filter(id => id !== 'onboarding' && !held?.has(id)),
    ...(sourceQuestion ? [sourceQuestion.id] : []),
    ...mistakes.flatMap(m => (m.questionId ? [m.paperId, m.questionId] : [m.paperId])),
  ]);
  const candidates = [...snap.factsById.values()].filter(
    f =>
      !held?.has(f.id) &&
      !isCrisis(f, snap) &&
      (relatedIds.has(f.id) ||
        Boolean(
          topicNeedle &&
            `${describeBasisFact(f.type, f.data).title ?? ''} ${excerptOf(f)} ${text(rec(f.data).subject)}`
              .toLocaleLowerCase()
              .includes(topicNeedle),
        )),
  );
  const sourceSnippets = candidates
    .flatMap(f => {
      const meta = describeBasisFact(f.type, f.data);
      const excerpt = excerptOf(f);
      if (!meta.kind || !SNIPPET_KINDS.has(meta.kind as AuthoringBasisSnippet['kind']) || !excerpt) return [];
      return [
        {
          id: f.id,
          rev: f.rev,
          kind: meta.kind as AuthoringBasisSnippet['kind'],
          title: meta.title ?? f.id,
          excerpt,
          ...(ORIGIN_LABELS[meta.kind] ? { originLabel: ORIGIN_LABELS[meta.kind] } : {}),
        },
      ];
    })
    .slice(0, 10);
  const existingTextbookPages = candidates
    .filter(f => f.type === 'content.textbookPage')
    .slice(0, 6)
    .map(f => ({
      id: f.id,
      rev: f.rev,
      title: describeBasisFact(f.type, f.data).title ?? f.id,
      ...(excerptOf(f) ? { excerpt: excerptOf(f) } : {}),
    }));
  const existingQuestionPrompts: string[] = [];
  const pushPrompt = (p: string) => {
    if (p && !existingQuestionPrompts.includes(p)) existingQuestionPrompts.push(p);
  };
  for (const f of candidates) {
    if (describeBasisFact(f.type, f.data).kind === 'question') pushPrompt(questionFields(f).prompt);
    if (f.type === 'activity.workbookPaper') for (const raw of arr(rec(f.data).questions)) pushPrompt(text(rec(raw).prompt, 1200));
    if (existingQuestionPrompts.length >= 12) break;
  }

  const goalBasisId = options?.goalBasis?.id && !held?.has(options.goalBasis.id) ? options.goalBasis.id : undefined;
  const hasGoalSkeletonBasis =
    (mode === 'full' || mode === 'cheatsheet') && Boolean(concept) && Boolean(options?.goalBasis || options?.bootstrapSkeleton);
  const baseWitnesses = conceptFact
    ? (projectAgentRecordFlow(conceptFact.id, snap)?.witnessFactIds ?? [])
    : sourceQuestion
      ? (projectAgentRecordFlow(sourceQuestion.id, snap)?.witnessFactIds ?? [])
      : [];
  const witnessFactIds = [
    ...new Set([
      ...baseWitnesses,
      ...(hasGoalSkeletonBasis && conceptFact ? [conceptFact.id] : []),
      ...(hasGoalSkeletonBasis && goalBasisId ? [goalBasisId] : []),
      ...relatedIds,
      ...mistakes.flatMap(m => [m.attemptId, m.paperId]),
      ...stickingPoints.map(s => (s.id.startsWith('error:') ? (s.id.slice(6).split(':')[0] ?? '') : s.id)),
    ]),
  ].filter(id => {
    if (id === 'onboarding' || held?.has(id)) return false;
    if (hasGoalSkeletonBasis && goalBasisId && id === goalBasisId) return true;
    const f = snap.factsById.get(id);
    return Boolean(f && !isCrisis(f, snap));
  });

  const hasBasisMaterial = Boolean(
    summary ||
      sourceSnippets.length ||
      mistakes.length ||
      stickingPoints.length ||
      existingTextbookPages.length ||
      existingQuestionPrompts.length ||
      hasGoalSkeletonBasis,
  );
  const emptyReason =
    mode === 'mistake_variant' && !sourceQuestion?.prompt
      ? 'source_question_not_found'
      : !concept && !sourceSnippets.length && !existingTextbookPages.length && !mistakes.length
        ? 'no_matching_concept_or_source'
        : concept && !hasBasisMaterial
          ? 'no_supporting_materials'
          : undefined;
  return {
    mode,
    hasSufficientBasis: emptyReason === undefined,
    ...(emptyReason ? { emptyReason } : {}),
    topic: concept?.title ?? topic,
    ...(concept ? { concept } : {}),
    mastery: { ...mastery, forgettingTrend },
    relatedConcepts,
    mistakes,
    stickingPoints,
    sourceSnippets,
    existingTextbookPages,
    existingQuestionPrompts: existingQuestionPrompts.slice(0, 12),
    ...(sourceQuestion ? { sourceQuestion } : {}),
    witnessFactIds,
    ...(options?.assembledContext ? { assembledContext: options.assembledContext } : {}),
  };
}
