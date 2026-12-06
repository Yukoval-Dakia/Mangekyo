import { crisisScopeFromSnap, formatErrorStageLabel, recordFlowAttemptQuestions, type FlowGraphSnapshot, type RawFlowFact } from '@mangekyo/module-learner/views/record-flow';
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

type NormalizedStage = 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
type HelpLevel = NonNullable<MetacognitiveObservation['helpLevel']>;
type Evidence = {
  readonly id: string;
  readonly attemptId: string;
  readonly itemId: string;
  readonly sessionId: string;
  readonly verdict: MetacognitiveObservation['verdict'];
  readonly errorStage?: NormalizedStage;
  readonly confidence?: MetacognitiveObservation['confidence'];
  readonly helpLevel: HelpLevel;
  readonly questionId?: string;
  readonly paperId?: string;
  readonly conceptId?: string;
  readonly conceptTitle?: string;
  readonly subject?: string;
  readonly promptExcerpt?: string;
  readonly occurredAt: string | null;
};

const STAGE_META: Readonly<Record<NormalizedStage, { readonly label: string; readonly hint: string }>> = {
  reading: {
    label: '跨科共性：审题时容易跳过限制条件',
    hint: '开卷前轻提醒：动笔前先圈出题干中的隐含限制词与单位条件，避免跳读丢条件。',
  },
  modeling: {
    label: '跨科共性：概念与建模容易错位',
    hint: '开卷前轻提醒：先写出已知量、未知量与适用模型，再开始代入或推演。',
  },
  strategy: {
    label: '跨科共性：解题策略容易卡在选择路径',
    hint: '开卷前轻提醒：先列出可行路径并说明选择依据，避免在第一条思路上反复打转。',
  },
  execution: {
    label: '跨科共性：计算与执行容易出现细节偏差',
    hint: '开卷前轻提醒：算完每一步都回看符号、单位与数量级，再继续下一步。',
  },
  expression: {
    label: '跨科共性：表达规范容易丢分',
    hint: '开卷前轻提醒：最后用题目要求的对象、单位和结论句检查答案是否完整。',
  },
};
const STAGES = Object.keys(STAGE_META) as NormalizedStage[];

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const clip = (value: string, max: number): string => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

function normalizedStage(value: unknown): NormalizedStage | undefined {
  const s = trimmedStr(value).toLowerCase();
  if (s === 'reading' || s === 'comprehension') return 'reading';
  return s in STAGE_META ? (s as NormalizedStage) : undefined;
}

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
  if (!occurredAt || !asOfAt) return false;
  const occurredMs = Date.parse(occurredAt);
  const asOfMs = Date.parse(asOfAt);
  return Number.isFinite(occurredMs) && Number.isFinite(asOfMs) && occurredMs > asOfMs;
}

function isCrisisEvidence(snap: FlowGraphSnapshot, ids: readonly string[]): boolean {
  const scope = crisisScopeFromSnap(snap);
  return ids.some(id => Boolean(id) && (Boolean(snap.feedbackByTurnId.get(id)?.isCrisis) || scope.turnIds.has(id) || scope.sessionIds.has(id)));
}

const normalizeSubject = (value: string | undefined): string | undefined => value?.normalize('NFKC').trim().toLowerCase() || undefined;
const factKind = (fact: RawFlowFact | undefined): string => trimmedStr(asRecord(fact?.data).kind).toLowerCase();
const subjectOf = (data: Record<string, unknown>): string | undefined =>
  trimmedStr(data.subject) || trimmedStr(data.discipline) || trimmedStr(data.topic) || trimmedStr(asRecord(data.scope).subject) || undefined;

function extractConceptContext(fact: RawFlowFact | undefined): { conceptId?: string; conceptTitle?: string; subject?: string } | null {
  const kind = factKind(fact);
  if (!fact || (kind !== 'concept' && kind !== 'method' && kind !== 'archetype')) return null;
  const data = asRecord(fact.data);
  const rawTitle = trimmedStr(data.title) || trimmedStr(data.canonicalName) || trimmedStr(data.name) || trimmedStr(data.text) || trimmedStr(data.prompt);
  const subject = subjectOf(data);
  return {
    conceptId: fact.id,
    ...(rawTitle ? { conceptTitle: clip(rawTitle, 96) } : {}),
    ...(subject ? { subject } : {}),
  };
}

function conceptContext(snap: FlowGraphSnapshot, ids: readonly string[], directIds: readonly string[]): { conceptId?: string; conceptTitle?: string; subject?: string } {
  for (const id of [...directIds, ...ids]) {
    if (!id) continue;
    const hit = extractConceptContext(snap.factsById.get(id));
    if (hit) return hit;
  }
  for (const id of ids) {
    for (const edge of snap.neighborsById.get(id) ?? []) {
      const hit = extractConceptContext(snap.factsById.get(edge.targetId));
      if (hit) return hit;
    }
  }
  return {};
}

function evidenceFromObservation(obs: MetacognitiveObservation, snap: FlowGraphSnapshot, asOfAt: string | undefined): Evidence | undefined {
  const id = trimmedStr(obs.id);
  if (!id || isFuture(obs.occurredAt ?? null, asOfAt) || isCrisisEvidence(snap, [id, trimmedStr(obs.attemptId), trimmedStr(obs.sessionId)])) return undefined;
  const attemptId = trimmedStr(obs.attemptId) || id;
  const itemId = trimmedStr(obs.itemId) || trimmedStr(obs.questionId) || id;
  const stage = normalizedStage(obs.errorStage);
  const conf = parseConfidence(obs.confidence);
  const subject = normalizeSubject(trimmedStr(obs.subject));
  const questionId = trimmedStr(obs.questionId);
  const paperId = trimmedStr(obs.paperId);
  const conceptId = trimmedStr(obs.conceptId);
  const conceptTitle = trimmedStr(obs.conceptTitle);
  const promptExcerpt = trimmedStr(obs.promptExcerpt);
  return {
    id, attemptId, itemId, sessionId: trimmedStr(obs.sessionId) || attemptId, verdict: obs.verdict,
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

function evidenceFromAttempt(attempt: RawFlowFact, snap: FlowGraphSnapshot, asOfAt: string | undefined): Evidence[] {
  const data = asRecord(attempt.data);
  const sessionId = trimmedStr(data.sessionId) || attempt.id;
  const occurredAt = occurrenceAt(data);
  if (isFuture(occurredAt, asOfAt) || isCrisisEvidence(snap, [attempt.id, sessionId, trimmedStr(data.turnId) || trimmedStr(data.studyTurnId)])) return [];
  const paperId = trimmedStr(data.paperId);
  const paperData = asRecord(paperId ? snap.factsById.get(paperId)?.data : undefined);
  const paperSubject = subjectOf(asRecord(data.paper)) || subjectOf(paperData);
  const questions = recordFlowAttemptQuestions(data, paperData);
  const rows = new Map<string, Record<string, unknown>>();
  const itemIds = new Set<string>();
  for (const raw of asList(data.feedback)) {
    const row = asRecord(raw);
    const itemId = trimmedStr(row.questionId) || trimmedStr(row.itemId);
    if (!itemId) continue;
    rows.set(itemId, row);
    itemIds.add(itemId);
  }
  const prefix = `${attempt.id}:`;
  for (const key of snap.assessmentsByKey.keys()) {
    if (key.startsWith(prefix)) itemIds.add(key.slice(prefix.length));
  }
  const confidences = asRecord(data.confidences);
  const helpLevels = asRecord(data.helpLevels);
  const out: Evidence[] = [];
  for (const itemId of itemIds) {
    const row = rows.get(itemId) ?? {};
    const assessment = asRecord(snap.assessmentsByKey.get(`${attempt.id}:${itemId}`));
    const question = questions.get(itemId) ?? {};
    const sourceQuestionId = trimmedStr(asRecord(question.sourceQuestionRef).id) || trimmedStr(question.questionId);
    const questionFact = snap.factsById.get(sourceQuestionId || itemId);
    const questionData = asRecord(questionFact?.data);
    const directIds = [
      trimmedStr(question.conceptId), trimmedStr(question.knowledgeNodeId), trimmedStr(asRecord(question.concept).id),
      ...asList(question.conceptIds).map(trimmedStr),
    ].filter(Boolean);
    const context = conceptContext(snap, [sourceQuestionId, itemId].filter(Boolean), directIds);
    const subject = normalizeSubject(paperSubject || subjectOf(questionData) || context.subject);
    const stage = normalizedStage(assessment.errorStage) ??
      (assessment.hasFormalOutcomes ? undefined : normalizedStage(row.errorStage) ?? normalizedStage(data.errorStage));
    const conf = parseConfidence(row.confidence) ?? parseConfidence(confidences[itemId]) ?? parseConfidence(data.confidence) ?? parseConfidence(assessment.confidence);
    const questionId = sourceQuestionId || (factKind(questionFact) === 'question' ? itemId : undefined);
    const prompt = trimmedStr(question.prompt) || trimmedStr(question.text) || trimmedStr(questionData.prompt) || trimmedStr(questionData.text);
    out.push({
      id: `${attempt.id}:${itemId}`, attemptId: attempt.id, itemId, sessionId, occurredAt,
      verdict: parseVerdict(assessment.verdict ?? (assessment.hasFormalOutcomes ? undefined : row.verdict ?? row.result)),
      helpLevel: parseHelpLevel(assessment.helpLevel ?? row.helpLevel ?? row.help_level ?? helpLevels[itemId] ?? data.helpLevel ?? data.help_level),
      ...(stage ? { errorStage: stage } : {}),
      ...(conf !== undefined ? { confidence: conf } : {}),
      ...(questionId ? { questionId } : {}),
      ...(paperId ? { paperId } : {}),
      ...(context.conceptId ? { conceptId: context.conceptId } : {}),
      ...(context.conceptTitle ? { conceptTitle: context.conceptTitle } : {}),
      ...(subject ? { subject: clip(subject, 64) } : {}),
      ...(prompt ? { promptExcerpt: clip(prompt, 240) } : {}),
    });
  }
  return out;
}

export function projectMetacognitivePatterns(input: MetacognitivePatternInput): MetacognitivePatternView {
  const byKey = new Map<string, Evidence>();
  for (const fact of input.snap.factsById.values()) {
    if (fact.type !== 'activity.workbookAttempt') continue;
    for (const ev of evidenceFromAttempt(fact, input.snap, input.asOfAt)) byKey.set(`${ev.attemptId}:${ev.itemId}`, ev);
  }
  for (const obs of input.observations ?? []) {
    const ev = evidenceFromObservation(obs, input.snap, input.asOfAt);
    if (ev) byKey.set(`${ev.attemptId}:${ev.itemId}`, ev);
  }
  const evidence = [...byKey.values()];

  const groups = new Map<NormalizedStage, Evidence[]>();
  for (const item of evidence) {
    if ((item.verdict !== 'incorrect' && item.verdict !== 'partial') || !item.errorStage || item.helpLevel !== 'independent') continue;
    const list = groups.get(item.errorStage) ?? [];
    list.push(item);
    groups.set(item.errorStage, list);
  }

  const metacognitiveHabits: MetacognitiveHabit[] = [];
  let suppressedSingletonsCount = 0;
  for (const stage of STAGES) {
    const group = groups.get(stage);
    if (!group) continue;
    const subjects = [...new Set(group.map(item => item.subject).filter((v): v is string => Boolean(v)))].sort();
    const sessions = new Set(group.map(item => item.sessionId)).size;
    if ((subjects.length >= 2 && sessions >= 2) || sessions >= 3) {
      metacognitiveHabits.push({
        id: `metacognitive-habit:${stage}`, patternKey: `error-stage:${stage}`,
        label: STAGE_META[stage].label, errorStage: stage, errorStageLabel: formatErrorStageLabel(stage),
        subjects, sessionCount: sessions, evidenceCount: group.length, preStartHint: STAGE_META[stage].hint,
        evidenceIds: [...new Set(group.map(item => item.id))].sort(),
        confidenceNote: subjects.length >= 2
          ? `跨 ${subjects.length} 门学科、${sessions} 次独立作答证实`
          : subjects.length === 1 ? `在 1 门学科、${sessions} 次独立作答中重复出现` : `${sessions} 次独立作答证实`,
      });
    } else suppressedSingletonsCount += 1;
  }

  const masteryIllusionAlerts: MasteryIllusionAlert[] = [];
  const seenAlerts = new Set<string>();
  const ordered = [...evidence].sort((a, b) =>
    (b.occurredAt ?? '').localeCompare(a.occurredAt ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const ev of ordered) {
    if (!ev.itemId || ev.verdict !== 'incorrect' || !isHighConfidence(ev.confidence) || ev.helpLevel !== 'independent') continue;
    const id = `mastery-illusion:${ev.attemptId}:${ev.itemId}`;
    if (seenAlerts.has(id)) continue;
    seenAlerts.add(id);
    const errorStageLabel = ev.errorStage ? formatErrorStageLabel(ev.errorStage) : '当前失分环节';
    const conceptTarget = ev.conceptTitle ? `“${ev.conceptTitle}”` : '该题对应的知识点';
    masteryIllusionAlerts.push({
      id, attemptId: ev.attemptId, itemId: ev.itemId, confidenceLevel: 'high',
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
    });
    if (masteryIllusionAlerts.length >= 10) break;
  }
  return { metacognitiveHabits, masteryIllusionAlerts, suppressedSingletonsCount };
}
