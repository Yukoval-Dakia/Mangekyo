import {
  canonicalErrorStage, ERROR_STAGE_META, ERROR_STAGE_ORDER, formatErrorStageLabel, type ErrorStage,
} from '@mangekyo/module-learner/views/mastery';
import {
  crisisScopeFromSnap, recordFlowAttemptQuestions, type FlowGraphSnapshot, type RawFlowFact,
} from '@mangekyo/module-learner/views/record-flow';
import { disciplineLookup } from './exam-taper.ts';
import { asRecord, trimmedStr } from './validation.ts';

export type MetacognitiveObservation = {
  readonly id: string;
  readonly attemptId?: string;
  readonly itemId?: string;
  readonly paperId?: string;
  readonly questionId?: string;
  readonly conceptId?: string;
  readonly conceptTitle?: string;
  readonly subject?: string;
  readonly sessionId?: string;
  readonly verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly errorStage?: string;
  readonly confidence?: 'high' | 'medium' | 'low' | number;
  readonly helpLevel?: 'independent' | 'hinted' | 'hint_l1' | 'hint_l2' | 'solution_seen' | 'unknown';
  readonly promptExcerpt?: string;
  readonly occurredAt?: string | null;
};

export type MetacognitivePatternInput = {
  readonly snap: FlowGraphSnapshot;
  readonly grantOnlyRevisions?: ReadonlySet<string>;
  readonly observations?: readonly MetacognitiveObservation[];
  readonly asOfAt?: string;
};

export type MetacognitiveHabit = {
  readonly id: string;
  readonly patternKey: string;
  readonly label: string;
  readonly errorStage: string;
  readonly errorStageLabel: string;
  readonly subjects: readonly string[];
  readonly crossSubject: boolean;
  readonly conceptIds: readonly string[];
  readonly sessionCount: number;
  readonly evidenceCount: number;
  readonly preStartHint: string;
  readonly evidenceIds: readonly string[];
  readonly confidenceNote: string;
};

export type MasteryIllusionAlert = {
  readonly id: string;
  readonly conceptId?: string;
  readonly conceptTitle?: string;
  readonly questionId?: string;
  readonly attemptId: string;
  readonly itemId: string;
  readonly paperId?: string;
  readonly subject?: string;
  readonly errorStage?: string;
  readonly errorStageLabel?: string;
  readonly confidenceLevel: 'high';
  readonly promptExcerpt?: string;
  readonly counterexampleTarget: string;
  readonly recommendedAction: 'author_mistake_variant' | 'discriminator_probe';
  readonly evidenceIds: readonly string[];
};

export type MetacognitivePatternView = {
  readonly metacognitiveHabits: readonly MetacognitiveHabit[];
  readonly masteryIllusionAlerts: readonly MasteryIllusionAlert[];
  readonly suppressedSingletonsCount: number;
};

type HelpLevel = NonNullable<MetacognitiveObservation['helpLevel']>;
type Evidence = MetacognitiveObservation & {
  readonly attemptId: string;
  readonly itemId: string;
  readonly conceptIds?: readonly string[];
  readonly errorStage?: ErrorStage;
  readonly helpLevel: HelpLevel;
  readonly occurredAt: string | null;
};

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const clip = (value: string, max: number): string => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

function parseVerdict(value: unknown): MetacognitiveObservation['verdict'] {
  const v = trimmedStr(value).toLowerCase();
  return v === 'correct' || v === 'incorrect' || v === 'partial' ? v : 'unknown';
}

function parseConfidence(value: unknown): MetacognitiveObservation['confidence'] | undefined {
  if (value === 'high' || value === 'medium' || value === 'low') return value;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function parseHelpLevel(value: unknown): HelpLevel {
  const level = trimmedStr(value);
  return level === 'independent' || level === 'hinted' || level === 'hint_l1' || level === 'hint_l2' || level === 'solution_seen'
    ? level : 'unknown';
}

const isHighConfidence = (value: MetacognitiveObservation['confidence'] | undefined): boolean =>
  value === 'high' || (typeof value === 'number' && Number.isFinite(value) && value >= 0.75 && value <= 1);

const occurrenceAt = (data: Record<string, unknown>): string | null =>
  trimmedStr(data.submittedAt) || trimmedStr(data.occurredAt) || trimmedStr(data.recordedAt) || trimmedStr(data.createdAt) || null;

function isFuture(occurredAt: string | null, asOfAt: string | undefined): boolean {
  return Boolean(occurredAt && asOfAt && Date.parse(occurredAt) > Date.parse(asOfAt));
}

function isCrisisEvidence(snap: FlowGraphSnapshot, ids: readonly string[]): boolean {
  const scope = crisisScopeFromSnap(snap);
  return ids.some(id => Boolean(id) && (Boolean(snap.feedbackByTurnId.get(id)?.isCrisis) || scope.turnIds.has(id) || scope.sessionIds.has(id)));
}

const unknownSubjects = new Set(['unknown', '未分类', '未知', '未知学科', '未指定']);
function normalizeSubject(value: unknown) {
  const subject = trimmedStr(value).normalize('NFKC').toLowerCase();
  return subject && !unknownSubjects.has(subject) ? subject : undefined;
}
const factKind = (fact: RawFlowFact | undefined): string => trimmedStr(asRecord(fact?.data).kind).toLowerCase();
function conceptContext(snap: FlowGraphSnapshot, ids: string[], directIds: string[], lookup: ReturnType<typeof disciplineLookup>) {
  const candidates = new Set(directIds);
  if (!candidates.size) {
    for (const id of ids) {
      candidates.add(id);
      for (const edge of snap.neighborsById.get(id) ?? []) candidates.add(edge.targetId);
    }
  }
  const conceptIds = new Set(directIds);
  const subjects = new Set<string>();
  let conceptId: string | undefined, conceptTitle: string | undefined;
  for (const id of candidates) {
    const fact = snap.factsById.get(id);
    if (!fact || !['concept', 'method', 'archetype'].includes(factKind(fact))) continue;
    conceptIds.add(id);
    if (!conceptId) {
      const data = asRecord(fact.data);
      conceptId = id;
      const title = trimmedStr(data.title) || trimmedStr(data.canonicalName) || trimmedStr(data.name);
      conceptTitle = clip(title || trimmedStr(data.text) || trimmedStr(data.prompt), 96);
    }
    const subject = normalizeSubject(lookup.subject(id));
    if (subject) subjects.add(subject);
  }
  return { conceptId, conceptIds: [...conceptIds], conceptTitle, subject: subjects.size === 1 ? [...subjects][0] : undefined };
}

function evidenceFromObservation(obs: MetacognitiveObservation, snap: FlowGraphSnapshot, asOfAt: string | undefined): Evidence | undefined {
  const id = trimmedStr(obs.id);
  if (!id || isFuture(obs.occurredAt ?? null, asOfAt) || isCrisisEvidence(snap, [id, trimmedStr(obs.attemptId), trimmedStr(obs.sessionId)])) return undefined;
  const attemptId = trimmedStr(obs.attemptId) || id;
  const itemId = trimmedStr(obs.itemId) || trimmedStr(obs.questionId) || id;
  const stage = canonicalErrorStage(obs.errorStage);
  const conf = parseConfidence(obs.confidence);
  const subject = normalizeSubject(obs.subject);
  const questionId = trimmedStr(obs.questionId);
  const paperId = trimmedStr(obs.paperId);
  const conceptId = trimmedStr(obs.conceptId);
  const conceptTitle = trimmedStr(obs.conceptTitle);
  const promptExcerpt = trimmedStr(obs.promptExcerpt);
  return {
    id, attemptId, itemId, sessionId: trimmedStr(obs.sessionId), verdict: obs.verdict,
    helpLevel: parseHelpLevel(obs.helpLevel), occurredAt: obs.occurredAt ?? null,
    ...(stage ? { errorStage: stage } : {}),
    ...(conf !== undefined ? { confidence: conf } : {}),
    ...(questionId ? { questionId } : {}),
    ...(paperId ? { paperId } : {}),
    ...(conceptId ? { conceptId } : {}),
    ...(conceptTitle ? { conceptTitle: clip(conceptTitle, 96) } : {}),
    ...(subject ? { subject: clip(subject, 64) } : {}),
    ...(promptExcerpt ? { promptExcerpt: clip(promptExcerpt, 240) } : {}),
  };
}

// 只认直接绑定的讨论，旧版本须核实中间仅变更用途。同一份作答在多个会话里被翻看，不能据此推断发生了多次失误。
function linkedSession({ snap, grantOnlyRevisions }: MetacognitivePatternInput, attempt: RawFlowFact) {
  const sessions = new Set<string>();
  for (const turn of snap.turnsByRef.get(attempt.id) ?? []) {
    const data = asRecord(turn.data), target = asRecord(data.currentObject);
    const sessionId = trimmedStr(data.sessionId);
    if (!sessionId || target.kind !== 'attempt' || target.id !== attempt.id) continue;
    if (target.rev === attempt.rev || grantOnlyRevisions?.has(`${attempt.id}:${target.rev}`)) sessions.add(sessionId);
  }
  return sessions.size === 1 ? [...sessions][0] : undefined;
}

function evidenceFromAttempt(
  attempt: RawFlowFact, assessedItems: readonly string[], input: MetacognitivePatternInput, lookup: ReturnType<typeof disciplineLookup>,
): Evidence[] {
  const { snap, asOfAt } = input;
  const data = asRecord(attempt.data);
  const sessionId = trimmedStr(data.sessionId) || linkedSession(input, attempt) || '';
  const occurredAt = occurrenceAt(data);
  const turnId = trimmedStr(data.turnId) || trimmedStr(data.studyTurnId);
  if (isFuture(occurredAt, asOfAt) || isCrisisEvidence(snap, [attempt.id, sessionId, turnId])) return [];
  const paperId = trimmedStr(data.paperId);
  const paperData = asRecord(paperId ? snap.factsById.get(paperId)?.data : undefined);
  const questions = recordFlowAttemptQuestions(data, paperData);

  function questionDetails(itemId: string, witnessIds: readonly string[]) {
    const question = questions.get(itemId) ?? {};
    const sourceQuestionId = trimmedStr(asRecord(question.sourceQuestionRef).id) || trimmedStr(question.questionId);
    const questionFact = snap.factsById.get(sourceQuestionId || itemId);
    const questionData = factKind(questionFact) === 'question' ? asRecord(questionFact?.data) : {};
    const directIds = [
      trimmedStr(question.conceptId), trimmedStr(question.knowledgeNodeId), trimmedStr(asRecord(question.concept).id),
      ...asList(question.conceptIds).map(trimmedStr), ...witnessIds,
    ].filter(Boolean);
    const context = conceptContext(snap, [sourceQuestionId, itemId].filter(Boolean), directIds, lookup);
    const concepts = context.conceptIds;
    if (concepts.some(cid => snap.suppressedConceptIds?.has(cid))) return null;
    const subject = context.subject;
    const questionId = sourceQuestionId || (factKind(questionFact) === 'question' ? itemId : undefined);
    const prompt = trimmedStr(question.prompt) || trimmedStr(question.text) ||
      trimmedStr(questionData.prompt) || trimmedStr(questionData.text);
    return {
      ...(questionId ? { questionId } : {}),
      ...(paperId ? { paperId } : {}),
      conceptIds: concepts,
      ...(context.conceptId ? { conceptId: context.conceptId } : {}),
      ...(context.conceptTitle ? { conceptTitle: context.conceptTitle } : {}),
      ...(subject ? { subject: clip(subject, 64) } : {}),
      ...(prompt ? { promptExcerpt: clip(prompt, 240) } : {}),
    };
  }

  const focusIds = data.focusIds;
  const selected = (id: string) => !Array.isArray(focusIds) || focusIds.includes(id);
  const rows = new Map<string, Record<string, unknown>>();
  for (const raw of asList(data.feedback)) {
    const row = asRecord(raw);
    const itemId = trimmedStr(row.questionId) || trimmedStr(row.itemId);
    if (itemId && selected(itemId)) rows.set(itemId, row);
  }
  for (const itemId of assessedItems) if (selected(itemId) && !rows.has(itemId)) rows.set(itemId, {});
  const confidences = asRecord(data.confidences);
  const helpLevels = asRecord(data.helpLevels);
  return [...rows].flatMap(([itemId, row]): Evidence[] => {
    const witness = snap.workbookEvidence?.get(`${attempt.id}:${attempt.rev}:${itemId}`);
    const details = questionDetails(itemId, [...(witness?.concepts ?? [])]);
    if (!details) return [];
    const id = `${attempt.id}:${itemId}`;
    const assessment = asRecord(snap.assessmentsByKey.get(id));
    const stage = canonicalErrorStage(assessment.errorStage) ??
      (assessment.hasFormalOutcomes ? null : canonicalErrorStage(row.errorStage) ?? canonicalErrorStage(data.errorStage));
    const confidence = parseConfidence(row.confidence) ?? parseConfidence(confidences[itemId]) ??
      parseConfidence(data.confidence) ?? parseConfidence(assessment.confidence);
    const help = witness?.helpLevel ?? assessment.helpLevel ?? row.helpLevel ?? row.help_level
      ?? helpLevels[itemId] ?? data.helpLevel ?? data.help_level;
    return [{
      id, attemptId: attempt.id, itemId, sessionId, occurredAt,
      verdict: parseVerdict(assessment.verdict ?? (assessment.hasFormalOutcomes ? undefined : row.verdict ?? row.result)),
      helpLevel: parseHelpLevel(help),
      ...(stage ? { errorStage: stage } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...details,
    }];
  });
}

function collectEvidence(input: MetacognitivePatternInput) {
  const attempts = [...input.snap.factsById.values()].filter(f =>
    f.type === 'activity.workbookAttempt' || f.type === 'activity.retentionPosttestSubmission');
  const assessedItems = new Map<string, string[]>(attempts.map(f => [f.id, []]));
  for (const key of input.snap.assessmentsByKey.keys()) {
    // 一次索引所有判定，保留作答或题项标识含冒号时的前缀匹配。
    for (let i = key.indexOf(':'); i >= 0; i = key.indexOf(':', i + 1)) {
      assessedItems.get(key.slice(0, i))?.push(key.slice(i + 1));
    }
  }
  const byKey = new Map<string, Evidence>();
  const lookup = disciplineLookup(input.snap);
  for (const fact of attempts) {
    for (const ev of evidenceFromAttempt(fact, assessedItems.get(fact.id) ?? [], input, lookup)) byKey.set(ev.id, ev);
  }
  for (const obs of input.observations ?? []) {
    const ev = evidenceFromObservation(obs, input.snap, input.asOfAt);
    if (ev) byKey.set(`${ev.attemptId}:${ev.itemId}`, ev);
  }
  return [...byKey.values()].sort((a, b) =>
    (b.occurredAt ?? '').localeCompare(a.occurredAt ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// 旧误区按「概念:作答:题位」暂缓。即使概念关联已变化，仍按原作答题位排除，保留题位里的冒号。
export function suppressedAttemptItems(snap: FlowGraphSnapshot) {
  const items = new Set<string>();
  for (const key of snap.suppressedErrorKeys ?? []) {
    const [prefix, id, item] = key.split(':', 3);
    const type = id && snap.factsById.get(id)?.type;
    const scoped = prefix && item !== undefined && (snap.suppressedConceptIds?.has(prefix)
      || type === 'activity.workbookAttempt' || type === 'activity.retentionPosttestSubmission');
    items.add(scoped ? key.slice(prefix.length + 1) : key);
  }
  return items;
}

export function projectMetacognitivePatterns(input: MetacognitivePatternInput): MetacognitivePatternView {
  const hidden = suppressedAttemptItems(input.snap);
  const failures = collectEvidence(input).filter(ev =>
    ev.helpLevel === 'independent' && (ev.verdict === 'incorrect' || ev.verdict === 'partial')
    && !hidden.has(`${ev.attemptId}:${ev.itemId}`) && !(ev.conceptId && input.snap.suppressedConceptIds?.has(ev.conceptId)));
  const groups = Map.groupBy(failures.filter(ev => ev.sessionId), ev => ev.errorStage);

  const metacognitiveHabits: MetacognitiveHabit[] = [];
  let suppressedSingletonsCount = 0;
  for (const stage of ERROR_STAGE_ORDER) {
    const group = groups.get(stage);
    if (!group) continue;
    const subjects = [...new Set(group.map(item => item.subject).filter((v): v is string => Boolean(v)))].sort();
    const sessions = new Set(group.map(item => item.sessionId)).size;
    const crossSubject = subjects.length >= 2 && sessions >= 2;
    if (crossSubject || sessions >= 3) {
      const errorStageLabel = formatErrorStageLabel(stage);
      const scope = crossSubject ? `跨 ${subjects.length} 门学科，` : '';
      const submissions = new Set(group.map(item => item.attemptId)).size;
      metacognitiveHabits.push({
        id: `metacognitive-habit:${stage}`, patternKey: `error-stage:${stage}`,
        label: crossSubject ? `跨科共性 · ${errorStageLabel}` : errorStageLabel,
        errorStage: stage, errorStageLabel, subjects, crossSubject,
        conceptIds: [...new Set(group.flatMap(item => item.conceptIds ?? (item.conceptId ? [item.conceptId] : [])))],
        sessionCount: sessions, evidenceCount: group.length, preStartHint: ERROR_STAGE_META[stage].hint,
        evidenceIds: [...new Set(group.map(item => item.id))].sort(),
        confidenceNote: `${scope}${sessions} 个会话关联了 ${submissions} 份独立作答，在这一环节共失分 ${group.length} 次。`,
      });
    } else suppressedSingletonsCount += 1;
  }

  const masteryIllusionAlerts = failures
    .filter(ev => ev.itemId && ev.verdict === 'incorrect' && isHighConfidence(ev.confidence))
    .slice(0, 10)
    .map(masteryIllusionAlert);
  return { metacognitiveHabits, masteryIllusionAlerts, suppressedSingletonsCount };
}

function masteryIllusionAlert(ev: Evidence): MasteryIllusionAlert {
  const errorStageLabel = ev.errorStage ? formatErrorStageLabel(ev.errorStage) : '当前失分环节';
  const conceptTarget = ev.conceptTitle ? `“${ev.conceptTitle}”` : '该题对应的知识点';
  return {
    id: `mastery-illusion:${ev.attemptId}:${ev.itemId}`, attemptId: ev.attemptId, itemId: ev.itemId, confidenceLevel: 'high',
    ...(ev.conceptId ? { conceptId: ev.conceptId } : {}),
    ...(ev.conceptTitle ? { conceptTitle: ev.conceptTitle } : {}),
    ...(ev.questionId ? { questionId: ev.questionId } : {}),
    ...(ev.paperId ? { paperId: ev.paperId } : {}),
    ...(ev.subject ? { subject: ev.subject } : {}),
    ...(ev.errorStage ? { errorStage: ev.errorStage, errorStageLabel } : {}),
    ...(ev.promptExcerpt ? { promptExcerpt: ev.promptExcerpt } : {}),
    counterexampleTarget: `围绕${conceptTarget}设计一道${errorStageLabel}的最小反例或条件辨别题，检验相邻条件变化时能否保持判断。`,
    recommendedAction: ev.questionId ? 'author_mistake_variant' : 'discriminator_probe',
    evidenceIds: [ev.id],
  };
}
