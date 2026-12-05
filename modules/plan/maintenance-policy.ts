import {
  projectRecordFlow,
  type FlowGraphSnapshot,
  type RecordFlowMasteryLevel,
} from '@mangekyo/module-learner/facts/record-flow';

export const DEFAULT_MAINTENANCE_MIN_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_MAINTENANCE_IDLE_MAX_COOLDOWN_MS = 24 * 60 * 60_000;
export const DEFAULT_MAINTENANCE_MAX_IDLE_RUNS_PER_DAY = 4;
export const DEFAULT_MAINTENANCE_MAX_CONSECUTIVE_IDLE_RUNS = 2;
export const DEFAULT_MAINTENANCE_MAX_CONCEPTS = 16;
export const DEFAULT_MAINTENANCE_MAX_SIGNALS = 10;
export const MAX_MAINTENANCE_EDGE_PROPOSALS = 3;

export const DEFAULT_MAINTENANCE_CIRCUIT_BREAKER_STRIKES = 3;

export type MaintenanceMasteryLevel = RecordFlowMasteryLevel;
export type MaintenanceSignalKind = 'attempt' | 'misconception' | 'discussion' | 'concept' | 'material';
export type MaintenanceEdgeKind = 'prereq_of' | 'related_to';
export type MaintenanceTrigger = 'new_signal' | 'idle_cruise' | 'empty_textbook_bootstrap';
export type MaintenanceEventTrigger =
  | 'goal_established'
  | 'material_ingested'
  | 'paper_submitted'
  | 'classroom_ended'
  | 'campaign_shifted';

export type MaintenanceConceptUse = {
  readonly id: string;
  readonly rev: number;
  readonly accessEpoch: string;
};

export type MaintenanceConceptInput = {
  readonly id: string;
  readonly rev?: number;
  readonly accessEpoch?: string;
  readonly title: string;
  readonly summary?: string;
  readonly masteryLevel: MaintenanceMasteryLevel;
  readonly attemptCount: number;
  readonly errorStages: readonly string[];
  readonly linkedQuestionCount?: number;
  readonly updatedTick?: string;
};

export type MaintenanceTextbookPageInput = {
  readonly id: string;
  readonly rev?: number;
  readonly accessEpoch?: string;
  readonly title: string;
  readonly excerpt?: string;
  readonly conceptIds: readonly string[];
  readonly updatedTick?: string;
};

export type TextbookMaintenanceTarget = {
  readonly title: string;
  readonly conceptIds: readonly string[];
  readonly sourceIds: readonly string[];
  readonly reason: 'goal' | 'mistakes' | 'material';
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly pageId?: string;
};

export type MaintenanceEdgeInput = {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: string;
};

export type MaintenanceSignalInput = {
  readonly id: string;
  readonly kind: MaintenanceSignalKind;
  readonly title: string;
  readonly excerpt: string;
  readonly tick?: string;
};

export type MaintenanceBuildInput = {
  readonly currentDate: string;
  readonly nowMs: number;
  readonly carePaused?: boolean;
  readonly textbookTarget?: TextbookMaintenanceTarget;
  readonly lastRunAtMs?: number | null;
  readonly lastRunTick?: string | bigint | null;
  readonly latestSignalTick?: string | bigint | null;
  readonly lastTrigger?: MaintenanceTrigger | null;
  readonly lastBasisDigest?: string | null;
  readonly zeroOutputStreak?: number;
  readonly lastFailureCode?: string | null;
  readonly eventTrigger?: MaintenanceEventTrigger | null;
  readonly consecutiveIdleRuns?: number;
  readonly idleRunsToday?: number;
  readonly concepts: readonly MaintenanceConceptInput[];
  readonly edges: readonly MaintenanceEdgeInput[];
  readonly recentSignals: readonly MaintenanceSignalInput[];
  readonly textbookPages?: readonly MaintenanceTextbookPageInput[];
};

export type MaintenanceContextOptions = {
  readonly minIntervalMs?: number;
  readonly idleCooldownMs?: number;
  readonly idleMaxCooldownMs?: number;
  readonly maxIdleRunsPerDay?: number;
  readonly maxConsecutiveIdleRuns?: number;
  readonly maxConcepts?: number;
  readonly maxSignals?: number;
  readonly force?: boolean;
};

export type MaintenanceContextConcept = {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
  readonly masteryLevel: MaintenanceMasteryLevel;
  readonly attemptCount: number;
  readonly errorStages: readonly string[];
  readonly linkedQuestionCount?: number;
};

export type MaintenanceContext = {
  readonly currentDate: string;
  readonly trigger: MaintenanceTrigger;
  readonly basisDigest: string;
  readonly eventTrigger?: MaintenanceEventTrigger;
  readonly textbookTarget?: TextbookMaintenanceTarget;
  readonly concepts: readonly MaintenanceContextConcept[];
  readonly edges: readonly MaintenanceEdgeInput[];
  readonly recentSignals: readonly MaintenanceSignalInput[];
  readonly textbookPages?: readonly { readonly id: string; readonly title: string; readonly excerpt?: string; readonly conceptIds: readonly string[] }[];
};

export type SuggestedTextbookPage = {
  readonly mode: 'full' | 'cheatsheet';
  readonly title: string;
  readonly conceptIds: readonly string[];
  readonly basis: string;
  readonly sourceIds: readonly string[];
};

export type SuggestedMaintenanceEdge = {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: MaintenanceEdgeKind;
  readonly rationale: string;
};

export type SuggestedPrepNote = {
  readonly title: string;
  readonly focusConceptIds: readonly string[];
  readonly summary: string;
  readonly actionSteps: readonly string[];
};

export type MaintenanceProposal = {
  readonly shouldAct: boolean;
  readonly rationale: string;
  readonly suggestedEdges: readonly SuggestedMaintenanceEdge[];
  readonly suggestedPrepNote?: SuggestedPrepNote;
  readonly suggestedTextbookUpdates?: readonly SuggestedTextbookUpdate[];
  readonly suggestedTextbookPages?: readonly SuggestedTextbookPage[];
  readonly suggestedQuestions?: readonly SuggestedMaintenanceQuestion[];
};

export type SuggestedTextbookUpdate = {
  readonly pageId: string;
  readonly conceptIds?: readonly string[];
  readonly changeSummary: string;
  readonly rationale: string;
  readonly suggestedAddition?: string;
};

export type SuggestedMaintenanceQuestion = {
  readonly conceptId: string;
  readonly prompt: string;
  readonly answer: string;
  readonly explanation: string;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge';
  readonly errorStage?: string;
  readonly rationale: string;
};

export type PlannedKnowledgeEdgeProposal = {
  readonly commandType: 'content.createKnowledgeEdge';
  readonly dedupKey: string;
  readonly fromId: string;
  readonly toId: string;
  readonly kind: MaintenanceEdgeKind;
  readonly rationale: string;
  readonly payload: {
    readonly purpose: 'storage' | 'teaching';
    readonly edge: {
      readonly kind: MaintenanceEdgeKind;
      readonly scope: string;
      readonly from: { readonly kind: 'concept'; readonly sourceUse: MaintenanceConceptUse };
      readonly to: { readonly kind: 'concept'; readonly sourceUse: MaintenanceConceptUse };
      readonly sourceUses: readonly [MaintenanceConceptUse, MaintenanceConceptUse];
    };
  };
};

export type PlannedPrepNote = {
  readonly dedupKey: string;
  readonly title: string;
  readonly focusConceptIds: readonly string[];
  readonly basis: readonly MaintenanceConceptUse[];
  readonly summary: string;
  readonly actionSteps: readonly string[];
};

export type MaintenanceActionPlan = {
  readonly shouldAct: boolean;
  readonly rationale: string;
  readonly edgeProposals: readonly PlannedKnowledgeEdgeProposal[];
  readonly prepNote: PlannedPrepNote | null;
  readonly textbookUpdates: readonly PlannedTextbookUpdate[];
  readonly textbookCreations: readonly PlannedTextbookCreation[];
  readonly questionDrafts: readonly PlannedQuestionDraft[];
  readonly rejectedCount: number;
};

export type PlanMaintenanceOptions = {
  readonly conceptUses?: ReadonlyMap<string, MaintenanceConceptUse>;
  readonly purpose?: 'storage' | 'teaching';
  readonly maxEdges?: number;
  readonly pageUses?: ReadonlyMap<string, MaintenanceConceptUse>;
  readonly maxTextbookUpdates?: number;
  readonly maxQuestionDrafts?: number;
};

export type PlannedTextbookUpdate = {
  readonly commandType: 'content.reviseTextbookPage';
  readonly dedupKey: string;
  readonly pageId: string;
  readonly pageUse: MaintenanceConceptUse;
  readonly basis: readonly MaintenanceConceptUse[];
  readonly changeSummary: string;
  readonly rationale: string;
  readonly suggestedAddition?: string;
};

export type PlannedTextbookCreation = {
  readonly dedupKey: string;
  readonly mode: 'full' | 'cheatsheet';
  readonly title: string;
  readonly conceptIds: readonly string[];
  readonly target: TextbookMaintenanceTarget;
};

export type PlannedQuestionDraft = {
  readonly dedupKey: string;
  readonly conceptId: string;
  readonly conceptUse: MaintenanceConceptUse;
  readonly prompt: string;
  readonly answer: string;
  readonly explanation: string;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge';
  readonly errorStage?: string;
  readonly rationale: string;
};

const VALID_EDGE_KINDS = new Set<MaintenanceEdgeKind>(['prereq_of', 'related_to']);
const SIGNAL_PRIORITY: Readonly<Record<MaintenanceSignalKind, number>> = {
  misconception: 4,
  attempt: 3,
  discussion: 2,
  concept: 1,
  material: 3,
};

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const noNull = value.replaceAll('\0', '');
  const wellFormed = typeof noNull.toWellFormed === 'function' ? noNull.toWellFormed() : noNull;
  const trimmed = wellFormed.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= maxLength) return trimmed;
  let end = maxLength;
  const code = trimmed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return trimmed.slice(0, end).trimEnd();
}

function toBigIntTick(value: string | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return 0n;
}

/** Numeric caps degrade to their fallback on NaN/Infinity rather than silently dropping every limit. */
function cap(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function dedupeStrings(values: readonly string[], maxItems: number, maxLen: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const cleaned = cleanText(raw, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractConceptSummary(data: unknown): string | undefined {
  const obj = rec(data);
  const direct = cleanText(obj.summary, 600);
  if (direct) return direct;
  if (Array.isArray(obj.blocks)) {
    for (const block of obj.blocks) {
      const b = rec(block);
      const body = rec(b.body);
      const text = cleanText(body.text, 600);
      if (text) return text;
    }
  }
  return undefined;
}

function extractFlowExcerpt(data: unknown): string | undefined {
  const obj = rec(data);
  const direct = cleanText(obj.summary, 600) || cleanText(obj.excerpt, 600) || cleanText(obj.text, 600);
  if (direct) return direct;
  const parts: string[] = [];
  for (const raw of Array.isArray(obj.blocks) ? obj.blocks : []) {
    const body = rec(rec(raw).body);
    const part = cleanText(body.text, 600) || cleanText(body.latex, 600) ||
      (Array.isArray(body.rows) ? body.rows.map(row => Array.isArray(row) ? row.map(cell => cleanText(cell, 120)).join(' ｜ ') : '').join('；') : '');
    if (part) parts.push(part);
  }
  return cleanText(parts.join('；'), 600) || undefined;
}

/**
 * Zero-glue adapter from `FlowGraphSnapshot` (`modules/learner/record-flow.ts`)
 * into `MaintenanceBuildInput` so background maintenance runners need no ad-hoc glue.
 */
export function extractMaintenanceInputFromFlow(
  snap: FlowGraphSnapshot,
  meta: {
    readonly currentDate: string;
    readonly nowMs: number;
    readonly carePaused?: boolean;
    readonly lastRunAtMs?: number | null;
    readonly lastRunTick?: string | bigint | null;
    readonly accessEpochs?: ReadonlyMap<string, string>;
  },
): MaintenanceBuildInput {
  const concepts: MaintenanceConceptInput[] = [];
  const edges: MaintenanceEdgeInput[] = [];
  const recentSignals: MaintenanceSignalInput[] = [];
  const textbookPages: MaintenanceTextbookPageInput[] = [];
  let maxTick = 0n;

  const trackTick = (rawTick: string | undefined) => {
    const t = toBigIntTick(rawTick);
    if (t > maxTick) maxTick = t;
  };

  for (const fact of snap.factsById.values()) {
    const data = rec(fact.data);
    if (fact.type === 'activity.studyGoal') {
      trackTick(fact.createdTick);
      continue;
    }
    if (['capture.source', 'activity.textMaterial', 'activity.intakeDocument'].includes(fact.type)) {
      trackTick(fact.createdTick);
      const title = cleanText(data.title, 120);
      const excerpt = extractFlowExcerpt(data) ?? cleanText(rec(data.extraction).text, 240);
      if (title && excerpt) recentSignals.push({ id: fact.id, kind: 'material', title, excerpt, tick: fact.createdTick });
      continue;
    }
    if (fact.type === 'content.knowledgeEdge') {
      const fromId = str(rec(rec(data.from).sourceUse).id);
      const toId = str(rec(rec(data.to).sourceUse).id);
      const kind = str(data.kind) || 'related_to';
      if (fromId && toId && fromId !== toId) {
        edges.push({ fromId, toId, kind });
      }
      continue;
    }

    if (fact.type === 'content.textbookPage') {
      if (snap.feedbackByTurnId.get(fact.id)?.isCrisis || data.archived) continue;
      trackTick(fact.createdTick);
      const conceptIds = new Set<string>();
      for (const edge of snap.neighborsById.get(fact.id) ?? []) {
        const target = snap.factsById.get(edge.targetId);
        if (target && (target.type === 'content.asset' || target.type === 'activity.workspaceEntry') && str(rec(target.data).kind) === 'concept') conceptIds.add(target.id);
      }
      for (const link of snap.upstreamById.get(fact.id) ?? []) {
        const target = snap.factsById.get(link.targetId);
        if (target && (target.type === 'content.asset' || target.type === 'activity.workspaceEntry') && str(rec(target.data).kind) === 'concept') conceptIds.add(target.id);
      }
      const title = cleanText(data.title, 160);
      if (title) textbookPages.push({
        id: fact.id,
        rev: fact.rev,
        ...(meta.accessEpochs?.get(fact.id) ? { accessEpoch: meta.accessEpochs.get(fact.id)! } : {}),
        title,
        ...(extractFlowExcerpt(fact.data) ? { excerpt: extractFlowExcerpt(fact.data)! } : {}),
        conceptIds: [...conceptIds],
        updatedTick: fact.createdTick,
      });
      continue;
    }

    if (
      (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') &&
      str(data.kind) === 'concept'
    ) {
      const flow = projectRecordFlow(fact.id, snap);
      if (!flow) continue;
      trackTick(fact.createdTick);
      const summary = extractConceptSummary(fact.data) ?? cleanText(data.body, 600);
      const errorStages = dedupeStrings(
        [
          ...flow.misconceptions.map((m) => m.errorStage ?? '').filter(Boolean),
          ...flow.attempts.map((a) => a.errorStage ?? '').filter(Boolean),
        ],
        8,
        48,
      );
      const accessEpoch = meta.accessEpochs?.get(fact.id);
      concepts.push({
        id: fact.id,
        rev: fact.rev,
        ...(accessEpoch ? { accessEpoch } : {}),
        title: flow.identity.title,
        ...(summary ? { summary } : {}),
        masteryLevel: flow.mastery.level,
        attemptCount: flow.attempts.length,
        errorStages,
        linkedQuestionCount: (snap.neighborsById.get(fact.id) ?? []).filter(edge => {
          const target = snap.factsById.get(edge.targetId);
          return target && (target.type === 'content.asset' || target.type === 'activity.workspaceEntry') && str(rec(target.data).kind) === 'question';
        }).length,
        updatedTick: fact.createdTick,
      });
      if (flow.graphNeighbors.length === 0) {
        recentSignals.push({
          id: fact.id,
          kind: 'concept',
          title: flow.identity.title,
          excerpt: summary ? `孤立概念：${summary}` : '尚未建立知识关系边的孤立概念',
          tick: fact.createdTick,
        });
      }
      continue;
    }

    if (fact.type === 'activity.workbookAttempt') {
      trackTick(fact.createdTick);
      const paperId = str(data.paperId);
      const paper = paperId ? snap.factsById.get(paperId) : undefined;
      const paperTitle = paper ? cleanText(rec(paper.data).title, 80) || '练习卷' : '练习卷';
      const feedback = Array.isArray(data.feedback) ? data.feedback : [];
      const wrongCount = feedback.filter((item) => {
        const itemId = str(rec(item).questionId) || str(rec(item).itemId);
        // Formal/rubric assessments are the authoritative verdict channel for wrong answers.
        const assessed = itemId ? str(snap.assessmentsByKey.get(`${fact.id}:${itemId}`)?.verdict) : '';
        const result = assessed || str(rec(item).result);
        return result === 'incorrect' || result === 'partial';
      }).length;
      recentSignals.push({
        id: fact.id,
        kind: 'attempt',
        title: paperTitle,
        excerpt: wrongCount > 0 ? `近期提交作答，发现 ${wrongCount} 道待复盘/错题` : '近期提交作答记录',
        tick: fact.createdTick,
      });
      continue;
    }

    if (fact.type === 'companion.memoryAssertion') {
      trackTick(fact.createdTick);
      const text = cleanText(data.text, 200);
      if (text) {
        recentSignals.push({
          id: fact.id,
          kind: 'misconception',
          title: '错因断言',
          excerpt: text,
          tick: fact.createdTick,
        });
      }
      continue;
    }

    if (fact.type === 'activity.studyTurn') {
      const fb = snap.feedbackByTurnId.get(fact.id);
      if (fb?.isCrisis) continue;
      trackTick(fact.createdTick);
      const answer = cleanText(data.answer, 160);
      const excerpt = cleanText(fb?.message || answer, 200);
      if (excerpt) {
        recentSignals.push({
          id: fact.id,
          kind: 'discussion',
          title: answer || '同伴对话',
          excerpt,
          tick: fact.createdTick,
        });
      }
    }
  }

  return {
    currentDate: meta.currentDate,
    nowMs: meta.nowMs,
    ...(meta.carePaused !== undefined ? { carePaused: meta.carePaused } : {}),
    ...(meta.lastRunAtMs !== undefined ? { lastRunAtMs: meta.lastRunAtMs } : {}),
    ...(meta.lastRunTick !== undefined ? { lastRunTick: meta.lastRunTick } : {}),
    latestSignalTick: maxTick.toString(),
    concepts,
    edges,
    recentSignals,
    textbookPages,
  };
}

export type TextbookLearningGoal = { id: string; rev: number; text: string };

export function textbookMaintenanceTopics(input: MaintenanceBuildInput, goal?: TextbookLearningGoal) {
  const goalText = goal?.text.toLocaleLowerCase();
  const relevantToGoal = (title: string) => Number(Boolean(goalText?.includes(title.toLocaleLowerCase())));
  const rank = (concept: MaintenanceConceptInput) => Number(concept.masteryLevel === 'unknown' || concept.masteryLevel === 'fragile');
  const concepts = [...input.concepts].sort((left, right) =>
    relevantToGoal(right.title) - relevantToGoal(left.title) || rank(right) - rank(left) ||
    right.errorStages.length - left.errorStages.length || left.attemptCount - right.attemptCount ||
    (right.linkedQuestionCount ?? 0) - (left.linkedQuestionCount ?? 0) || left.id.localeCompare(right.id));
  return concepts;
}

export function chooseTextbookMaintenanceTarget(snap: FlowGraphSnapshot, input: MaintenanceBuildInput, empty: boolean, goal?: TextbookLearningGoal) {
  const concepts = textbookMaintenanceTopics(input, goal);
  const cutoff = toBigIntTick(input.lastRunTick);
  const isNew = (id: string) => toBigIntTick(snap.factsById.get(id)?.createdTick) > cutoff;
  const conceptSources = concepts.map(concept => {
    const flow = projectRecordFlow(concept.id, snap);
    const wrongAttempts = (flow?.attempts ?? []).filter(attempt =>
      snap.factsById.has(attempt.attemptId) && (attempt.verdict === 'incorrect' || attempt.verdict === 'partial' || attempt.errorStage));
    const mistakes = [...new Set([...wrongAttempts.map(attempt => attempt.attemptId),
      ...(flow?.misconceptions ?? []).map(item => item.id).filter(id => snap.factsById.has(id))])];
    const associated = new Set([...(flow?.provenance ?? []), ...(flow?.graphNeighbors ?? [])].map(item => item.id));
    const materials = [...snap.factsById.values()].filter(fact =>
      ['capture.source', 'activity.textMaterial', 'activity.intakeDocument'].includes(fact.type) &&
      (associated.has(fact.id) || str(rec(fact.data).title).toLocaleLowerCase().includes(concept.title.toLocaleLowerCase()))).map(fact => fact.id);
    const pageId = input.textbookPages?.find(page => page.conceptIds.includes(concept.id))?.id;
    const independentCount = new Set([...wrongAttempts.map(attempt => `paper:${attempt.paperId}`), ...materials]).size;
    return { concept, mistakes, materials, independentCount, ...(pageId ? { pageId } : {}) };
  });
  if (empty && goal && concepts[0]) {
    const first = conceptSources[0]!;
    const sources = [...first.mistakes, ...first.materials];
    const independent = [...new Set(sources)];
    if (concepts[1] || first.independentCount >= 2) return {
      title: first.concept.title, conceptIds: concepts.slice(0, 2).map(concept => concept.id),
      sourceIds: independent.slice(0, 6), goalId: goal.id, goalRevision: goal.rev, reason: 'goal',
    } satisfies TextbookMaintenanceTarget;
  }
  for (const reason of ['mistakes', 'material'] as const) {
    for (const { concept, mistakes, materials, pageId } of conceptSources) {
      const evidence = reason === 'mistakes' ? mistakes : materials;
      if (!evidence.some(isNew)) continue;
      return {
        title: concept.title, conceptIds: [concept.id], sourceIds: evidence.slice(0, 6), reason,
        ...(goal ? { goalId: goal.id, goalRevision: goal.rev } : {}), ...(pageId ? { pageId } : {}),
      } satisfies TextbookMaintenanceTarget;
    }
  }
  return undefined;
}

/** Deterministic basis digest over goal, concepts, textbook pages, and latest signal tick. */
export function computeMaintenanceBasisDigest(input: Pick<
  MaintenanceBuildInput,
  'textbookTarget' | 'concepts' | 'textbookPages' | 'latestSignalTick' | 'recentSignals'
>): string {
  const goalPart = input.textbookTarget?.goalId
    ? `${input.textbookTarget.goalId}@${input.textbookTarget.goalRevision ?? 0}`
    : 'none';
  const conceptPart = [...input.concepts]
    .map(c => `${cleanText(c.id, 128)}@${c.rev ?? 0}`)
    .filter(part => !part.startsWith('@'))
    .sort()
    .join(',');
  const pagePart = [...(input.textbookPages ?? [])]
    .map(p => `${cleanText(p.id, 128)}@${p.rev ?? 0}`)
    .filter(part => !part.startsWith('@'))
    .sort()
    .join(',');
  let maxTick = toBigIntTick(input.latestSignalTick);
  for (const signal of input.recentSignals) {
    const t = toBigIntTick(signal.tick);
    if (t > maxTick) maxTick = t;
  }
  const canonical = `g:${goalPart}|c:${conceptPart}|p:${pagePart}|t:${maxTick.toString()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function isMaintenanceCircuitOpen(
  input: Pick<MaintenanceBuildInput, 'textbookTarget' | 'concepts' | 'textbookPages' | 'latestSignalTick' | 'recentSignals' | 'lastBasisDigest' | 'zeroOutputStreak'>,
): boolean {
  const streak = Math.max(0, Math.floor(Number.isFinite(input.zeroOutputStreak) ? input.zeroOutputStreak! : 0));
  if (streak < DEFAULT_MAINTENANCE_CIRCUIT_BREAKER_STRIKES || !input.lastBasisDigest) return false;
  return computeMaintenanceBasisDigest(input) === input.lastBasisDigest;
}

/**
 * Decide whether idle autonomous knowledge maintenance should trigger and assemble
 * a bounded, deterministic context for `proposeKnowledgeMaintenanceWithAgent`.
 * Returns `null` when paused, uninitialized, cooled down, or no actionable backlog exists.
 */
export function buildMaintenanceContext(
  input: MaintenanceBuildInput,
  options: MaintenanceContextOptions = {},
): MaintenanceContext | null {
  if (input.carePaused === true) return null;

  // Normalize & dedupe concepts by id.
  const conceptMap = new Map<string, MaintenanceConceptInput>();
  for (const raw of input.concepts) {
    const id = cleanText(raw.id, 128);
    const title = cleanText(raw.title, 160);
    if (!id || !title || conceptMap.has(id)) continue;
    const summary = cleanText(raw.summary, 600);
    conceptMap.set(id, {
      ...raw,
      id,
      title,
      ...(summary ? { summary } : {}),
      attemptCount: Math.max(0, Math.floor(Number.isFinite(raw.attemptCount) ? raw.attemptCount : 0)),
      errorStages: dedupeStrings(raw.errorStages ?? [], 8, 48),
    });
  }
  const allConcepts = [...conceptMap.values()];
  if (allConcepts.length === 0) return null;

  // Degree count across valid concepts (undirected for isolation check).
  const degree = new Map<string, number>();
  const validEdges: MaintenanceEdgeInput[] = [];
  const seenEdgeSigs = new Set<string>();
  for (const raw of input.edges) {
    const fromId = cleanText(raw.fromId, 128);
    const toId = cleanText(raw.toId, 128);
    const kind = cleanText(raw.kind, 64);
    if (!fromId || !toId || fromId === toId || !kind) continue;
    if (!conceptMap.has(fromId) || !conceptMap.has(toId)) continue;
    const sig = `${fromId}\0${toId}\0${kind}`;
    if (seenEdgeSigs.has(sig)) continue;
    seenEdgeSigs.add(sig);
    validEdges.push({ fromId, toId, kind });
    degree.set(fromId, (degree.get(fromId) ?? 0) + 1);
    degree.set(toId, (degree.get(toId) ?? 0) + 1);
  }

  let isolatedCount = 0;
  let weakOrErrorCount = 0;
  let missingQuestionCount = 0;
  for (const concept of allConcepts) {
    if ((degree.get(concept.id) ?? 0) === 0) isolatedCount += 1;
    if (concept.masteryLevel === 'fragile' || concept.errorStages.length > 0) weakOrErrorCount += 1;
    if (concept.linkedQuestionCount === 0 && (concept.masteryLevel === 'fragile' || concept.errorStages.length > 0)) missingQuestionCount += 1;
  }

  const normalizedPages = (input.textbookPages ?? []).map(page => ({
    id: cleanText(page.id, 128),
    title: cleanText(page.title, 160),
    excerpt: cleanText(page.excerpt, 600),
    conceptIds: dedupeStrings(page.conceptIds ?? [], 24, 128).filter(id => conceptMap.has(id)),
    updatedTick: page.updatedTick,
  })).filter(page => page.id && page.title && page.conceptIds.length > 0);
  const minIntervalMs = cap(options.minIntervalMs, DEFAULT_MAINTENANCE_MIN_INTERVAL_MS);
  const rawIdleCooldownMs = cap(options.idleCooldownMs, DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS);
  const baseIdleCooldownMs = options.force
    ? Math.max(minIntervalMs, rawIdleCooldownMs)
    : Math.max(DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS, minIntervalMs, rawIdleCooldownMs);
  const idleMaxCooldownMs = Math.max(baseIdleCooldownMs, cap(options.idleMaxCooldownMs, DEFAULT_MAINTENANCE_IDLE_MAX_COOLDOWN_MS));
  const consecutiveIdle = Math.max(0, Math.floor(
    Number.isFinite(input.consecutiveIdleRuns) ? input.consecutiveIdleRuns! : (input.lastTrigger === 'idle_cruise' ? 1 : 0),
  ));
  const idleRunsToday = Math.max(0, Math.floor(Number.isFinite(input.idleRunsToday) ? input.idleRunsToday! : 0));
  const maxIdleRunsPerDay = Math.max(1, Math.floor(cap(options.maxIdleRunsPerDay, DEFAULT_MAINTENANCE_MAX_IDLE_RUNS_PER_DAY)));
  const maxConsecutiveIdle = Math.max(1, Math.floor(cap(options.maxConsecutiveIdleRuns, DEFAULT_MAINTENANCE_MAX_CONSECUTIVE_IDLE_RUNS)));
  const idleCooldownMs = Math.min(idleMaxCooldownMs, baseIdleCooldownMs * (2 ** Math.min(consecutiveIdle, 6)));
  const elapsedMs =
    input.lastRunAtMs === undefined || input.lastRunAtMs === null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, input.nowMs - input.lastRunAtMs);

  const lastRunTick = toBigIntTick(input.lastRunTick);
  let latestSignalTick = toBigIntTick(input.latestSignalTick);
  for (const signal of input.recentSignals) {
    const t = toBigIntTick(signal.tick);
    if (t > latestSignalTick) latestSignalTick = t;
  }
  const hasNewHighSignal =
    latestSignalTick > lastRunTick &&
    (input.recentSignals.some((s) => s.tick === undefined || toBigIntTick(s.tick) > lastRunTick) ||
      normalizedPages.some(page => page.updatedTick === undefined || toBigIntTick(page.updatedTick) > lastRunTick) ||
      isolatedCount > 0 ||
      weakOrErrorCount > 0);
  // Linked pages alone are never a backlog: a stable graph must not burn tokens every idle cooldown.
  const hasMaintenanceBacklog = isolatedCount >= 2 || weakOrErrorCount >= 1 || missingQuestionCount > 0;
  const idleAllowed = idleRunsToday < maxIdleRunsPerDay && consecutiveIdle < maxConsecutiveIdle;

  const basisDigest = computeMaintenanceBasisDigest(input);
  const zeroOutputStreak = Math.max(0, Math.floor(Number.isFinite(input.zeroOutputStreak) ? input.zeroOutputStreak! : 0));
  const sameBasis = Boolean(input.lastBasisDigest) && basisDigest === input.lastBasisDigest;
  if (!options.force && sameBasis && zeroOutputStreak >= DEFAULT_MAINTENANCE_CIRCUIT_BREAKER_STRIKES) {
    return null;
  }
  const effectiveMinIntervalMs =
    !options.force && sameBasis && zeroOutputStreak > 0
      ? minIntervalMs * (2 ** Math.min(zeroOutputStreak, DEFAULT_MAINTENANCE_CIRCUIT_BREAKER_STRIKES - 1))
      : minIntervalMs;
  const immediateGoalBootstrap =
    input.eventTrigger === 'goal_established' &&
    input.textbookTarget?.reason === 'goal' &&
    !(sameBasis && zeroOutputStreak > 0);
  const immediateEventSignal =
    Boolean(input.eventTrigger) &&
    !sameBasis &&
    (hasNewHighSignal || Boolean(input.textbookTarget));

  let trigger: MaintenanceTrigger | null = null;
  if (input.textbookTarget?.reason === 'goal' && (immediateGoalBootstrap || elapsedMs >= effectiveMinIntervalMs)) {
    trigger = 'empty_textbook_bootstrap';
  } else if ((hasNewHighSignal || input.textbookTarget) && (immediateEventSignal || elapsedMs >= effectiveMinIntervalMs)) {
    trigger = 'new_signal';
  } else if (elapsedMs >= idleCooldownMs && hasMaintenanceBacklog && idleAllowed) {
    trigger = 'idle_cruise';
  }
  // Operator-forced runs bypass the backlog gate only; the idle cruise above stays conservative.
  if (!trigger && options.force === true) trigger = 'idle_cruise';
  if (!trigger) return null;

  const maxConcepts = Math.max(1, Math.min(32, cap(options.maxConcepts, DEFAULT_MAINTENANCE_MAX_CONCEPTS)));
  const maxSignals = Math.max(1, Math.min(20, cap(options.maxSignals, DEFAULT_MAINTENANCE_MAX_SIGNALS)));

  // Deterministic ranking: errorStages > fragile > isolated > missing summary > recent attempts > tick > id.
  const rankedConcepts = [...allConcepts].sort((a, b) => {
    const priorities = input.textbookTarget?.conceptIds;
    const targeted = Number(Boolean(priorities?.includes(b.id))) - Number(Boolean(priorities?.includes(a.id)));
    if (targeted) return targeted;
    const errDiff = (b.errorStages.length > 0 ? 1 : 0) - (a.errorStages.length > 0 ? 1 : 0);
    if (errDiff !== 0) return errDiff;
    const errCountDiff = b.errorStages.length - a.errorStages.length;
    if (errCountDiff !== 0) return errCountDiff;
    const fragileDiff = (b.masteryLevel === 'fragile' ? 1 : 0) - (a.masteryLevel === 'fragile' ? 1 : 0);
    if (fragileDiff !== 0) return fragileDiff;
    const isoDiff = ((degree.get(b.id) ?? 0) === 0 ? 1 : 0) - ((degree.get(a.id) ?? 0) === 0 ? 1 : 0);
    if (isoDiff !== 0) return isoDiff;
    const sumDiff = (!b.summary ? 1 : 0) - (!a.summary ? 1 : 0);
    if (sumDiff !== 0) return sumDiff;
    const attemptDiff = b.attemptCount - a.attemptCount;
    if (attemptDiff !== 0) return attemptDiff;
    const tickA = toBigIntTick(a.updatedTick);
    const tickB = toBigIntTick(b.updatedTick);
    if (tickB !== tickA) return tickB > tickA ? 1 : -1;
    return a.id.localeCompare(b.id);
  });

  const selectedConcepts: MaintenanceContextConcept[] = rankedConcepts.slice(0, maxConcepts).map((c) => ({
    id: c.id,
    title: c.title,
    ...(c.summary ? { summary: c.summary } : {}),
    masteryLevel: c.masteryLevel,
    attemptCount: c.attemptCount,
    errorStages: c.errorStages,
    ...(c.linkedQuestionCount !== undefined ? { linkedQuestionCount: Math.max(0, Math.floor(c.linkedQuestionCount)) } : {}),
  }));
  const selectedIds = new Set(selectedConcepts.map((c) => c.id));

  const selectedEdges = validEdges
    .filter((e) => selectedIds.has(e.fromId) && selectedIds.has(e.toId))
    .sort((a, b) => a.fromId.localeCompare(b.fromId) || a.toId.localeCompare(b.toId) || a.kind.localeCompare(b.kind))
    .slice(0, 64);

  const seenSignals = new Set<string>();
  const normalizedSignals: MaintenanceSignalInput[] = [];
  for (const raw of input.recentSignals) {
    const id = cleanText(raw.id, 128);
    const title = cleanText(raw.title, 120);
    const excerpt = cleanText(raw.excerpt, 240);
    if (!id || (!title && !excerpt) || seenSignals.has(`${raw.kind}:${id}`)) continue;
    seenSignals.add(`${raw.kind}:${id}`);
    normalizedSignals.push({
      id,
      kind: raw.kind,
      title: title || excerpt.slice(0, 48),
      excerpt: excerpt || title,
      ...(raw.tick ? { tick: raw.tick } : {}),
    });
  }
  const selectedSignals = normalizedSignals
    .sort((a, b) => {
      const targetSources = input.textbookTarget?.sourceIds;
      const needed = Number(Boolean(targetSources?.includes(b.id))) - Number(Boolean(targetSources?.includes(a.id)));
      if (needed) return needed;
      const tickA = toBigIntTick(a.tick);
      const tickB = toBigIntTick(b.tick);
      if (tickB !== tickA) return tickB > tickA ? 1 : -1;
      const prioDiff = (SIGNAL_PRIORITY[b.kind] ?? 0) - (SIGNAL_PRIORITY[a.kind] ?? 0);
      if (prioDiff !== 0) return prioDiff;
      return a.id.localeCompare(b.id);
    })
    .slice(0, maxSignals)
    .map(({ id, kind, title, excerpt }) => ({ id, kind, title, excerpt }));

  return {
    currentDate: cleanText(input.currentDate, 32) || '1970-01-01',
    trigger,
    basisDigest,
    ...(input.eventTrigger ? { eventTrigger: input.eventTrigger } : {}),
    ...(input.textbookTarget ? { textbookTarget: input.textbookTarget } : {}),
    concepts: selectedConcepts,
    edges: selectedEdges,
    recentSignals: selectedSignals,
    ...(normalizedPages.length > 0 ? { textbookPages: normalizedPages.slice(0, 12).map(({ id, title, excerpt, conceptIds }) => ({ id, title, ...(excerpt ? { excerpt } : {}), conceptIds })) } : {}),
  };
}

/**
 * Translate a maintenance agent proposal into bounded, anti-hallucination, traceable
 * kernel command plans:
 * - Drops any ID not present in `context.concepts`
 * - Drops self-loops and duplicate edges already in `context.edges`
 * - Caps edge proposals at <= 3 using standard `content.createKnowledgeEdge` payloads
 * - Produces <= 1 traceable, idempotent prepNote with verified `focusConceptIds` basis
 */
export function planMaintenanceActions(
  proposal: MaintenanceProposal,
  context: MaintenanceContext,
  options: PlanMaintenanceOptions = {},
): MaintenanceActionPlan {
  const rationale = cleanText(proposal.rationale, 500);
  const bootstrapFallbackTarget =
    context.trigger === 'empty_textbook_bootstrap' &&
    context.textbookTarget &&
    !context.textbookTarget.pageId &&
    context.textbookTarget.conceptIds.length > 0
      ? context.textbookTarget
      : undefined;
  if (!proposal.shouldAct && !bootstrapFallbackTarget) {
    return {
      shouldAct: false,
      rationale,
      edgeProposals: [],
      prepNote: null,
      textbookUpdates: [],
      textbookCreations: [],
      questionDrafts: [],
      rejectedCount: 0,
    };
  }

  const validConceptIds = new Set(context.concepts.map((c) => c.id));
  const existingEdgeSigs = new Set(context.edges.map((e) => `${e.fromId}\0${e.toId}\0${e.kind}`));
  const purpose = options.purpose ?? 'teaching';
  const maxEdges = Math.max(0, Math.min(MAX_MAINTENANCE_EDGE_PROPOSALS, cap(options.maxEdges, MAX_MAINTENANCE_EDGE_PROPOSALS)));
  const useOf = (id: string): MaintenanceConceptUse =>
    options.conceptUses?.get(id) ?? { id, rev: 1, accessEpoch: '0' };

  let rejectedCount = 0;

  // 1. Validate & cap knowledge edge proposals (<= 3).
  const edgeProposals: PlannedKnowledgeEdgeProposal[] = [];
  const plannedEdgeSigs = new Set<string>();
  for (const raw of proposal.suggestedEdges ?? []) {
    const fromId = cleanText(raw.fromId, 128);
    const toId = cleanText(raw.toId, 128);
    const kind = raw.kind;
    if (
      !fromId ||
      !toId ||
      fromId === toId ||
      !validConceptIds.has(fromId) ||
      !validConceptIds.has(toId) ||
      !VALID_EDGE_KINDS.has(kind)
    ) {
      rejectedCount += 1;
      continue;
    }
    const sig = `${fromId}\0${toId}\0${kind}`;
    if (existingEdgeSigs.has(sig) || plannedEdgeSigs.has(sig)) {
      rejectedCount += 1;
      continue;
    }
    if (edgeProposals.length >= maxEdges) {
      rejectedCount += 1;
      continue;
    }
    plannedEdgeSigs.add(sig);
    const fromUse = useOf(fromId);
    const toUse = useOf(toId);
    const edgeRationale = cleanText(raw.rationale, 320) || '后台知识图谱巡航建议关系';
    edgeProposals.push({
      commandType: 'content.createKnowledgeEdge',
      dedupKey: `maintenance-edge:${fromId}:${toId}:${kind}`,
      fromId,
      toId,
      kind,
      rationale: edgeRationale,
      payload: {
        purpose,
        edge: {
          kind,
          scope: edgeRationale,
          from: { kind: 'concept', sourceUse: fromUse },
          to: { kind: 'concept', sourceUse: toUse },
          sourceUses: [fromUse, toUse],
        },
      },
    });
  }

  // 2. Validate <= 1 traceable, idempotent prepNote with verified focusConceptIds basis.
  let prepNote: PlannedPrepNote | null = null;
  if (proposal.suggestedPrepNote) {
    const rawNote = proposal.suggestedPrepNote;
    const validFocus: string[] = [];
    const seenFocus = new Set<string>();
    for (const rawId of rawNote.focusConceptIds ?? []) {
      const id = cleanText(rawId, 128);
      if (!id || !validConceptIds.has(id)) {
        rejectedCount += 1;
        continue;
      }
      if (seenFocus.has(id)) continue;
      seenFocus.add(id);
      validFocus.push(id);
      if (validFocus.length >= 6) break;
    }
    const title = cleanText(rawNote.title, 120);
    const summary = cleanText(rawNote.summary, 600);
    const actionSteps = dedupeStrings(rawNote.actionSteps ?? [], 6, 200);
    if (validFocus.length > 0 && title && summary) {
      const sortedFocus = [...validFocus].sort((a, b) => a.localeCompare(b));
      prepNote = {
        dedupKey: `maintenance-prep:${context.currentDate}:${sortedFocus.join(',')}`,
        title,
        focusConceptIds: sortedFocus,
        basis: sortedFocus.map(useOf),
        summary,
        actionSteps,
      };
    } else {
      rejectedCount += 1;
    }
  }

  // 3. Bound textbook revisions to known pages and verified concept/page uses.
  const textbookUpdates: PlannedTextbookUpdate[] = [];
  const seenPageIds = new Set<string>();
  const validPages = new Map((context.textbookPages ?? []).map(page => [page.id, page]));
  const maxTextbookUpdates = Math.max(0, Math.min(1, Math.floor(cap(options.maxTextbookUpdates, 1))));
  const pageUseOf = (id: string): MaintenanceConceptUse => options.pageUses?.get(id) ?? options.conceptUses?.get(id) ?? { id, rev: 1, accessEpoch: '0' };
  for (const raw of proposal.suggestedTextbookUpdates ?? []) {
    const pageId = cleanText(raw.pageId, 128);
    const changeSummary = cleanText(raw.changeSummary, 600);
    if (!validPages.has(pageId) || !changeSummary || seenPageIds.has(pageId) || textbookUpdates.length >= maxTextbookUpdates) {
      rejectedCount += 1;
      continue;
    }
    const basisIds = dedupeStrings(raw.conceptIds ?? [], 8, 128).filter(id => validConceptIds.has(id));
    // Without explicit basis ids, fall back to the page's own verified concept links.
    const pageConceptBasis = basisIds.length > 0 ? basisIds
      : (validPages.get(pageId)?.conceptIds ?? []).filter(id => validConceptIds.has(id)).slice(0, 8);
    const pageUse = pageUseOf(pageId);
    const basis = pageConceptBasis.length > 0 ? pageConceptBasis.map(useOf) : [pageUse];
    const suggestedAddition = cleanText(raw.suggestedAddition, 4000);
    // A textbook revision must carry non-empty additive content; blank proposals are rejected.
    if (!suggestedAddition) {
      rejectedCount += 1;
      continue;
    }
    seenPageIds.add(pageId);
    textbookUpdates.push({
      commandType: 'content.reviseTextbookPage',
      dedupKey: `maintenance-textbook:${context.currentDate}:${pageId}`,
      pageId,
      pageUse,
      basis,
      changeSummary,
      rationale: cleanText(raw.rationale, 500) || '依据已获准教材页与概念证据补充维护',
      suggestedAddition,
    });
  }

  const textbookCreations: PlannedTextbookCreation[] = [];
  const target = context.textbookTarget;
  if (target && !target.pageId) {
    for (const raw of proposal.suggestedTextbookPages ?? []) {
      if (textbookCreations.length >= 1) {
        rejectedCount += 1;
        continue;
      }
      const title = cleanText(raw.title, 240);
      const mode = raw.mode;
      const conceptIds = [...new Set((raw.conceptIds ?? []).map(id => cleanText(id, 128)).filter(Boolean))].sort();
      const basisText = cleanText(raw.basis, 500);
      const validConceptSubset =
        conceptIds.length >= 1 && conceptIds.every(id => target.conceptIds.includes(id));
      const validSourceSubset = (raw.sourceIds ?? []).every(id => target.sourceIds.includes(id));
      if (!title || (mode !== 'full' && mode !== 'cheatsheet') || !basisText || !validConceptSubset || !validSourceSubset) {
        rejectedCount += 1;
        continue;
      }
      const proposedSet = new Set(conceptIds);
      const orderedConceptIds = target.conceptIds.filter(id => proposedSet.has(id));
      textbookCreations.push({
        dedupKey: `${target.goalId ?? 'no-goal'}:${conceptIds.join(',')}:${mode}`,
        mode,
        title: target.title,
        conceptIds: orderedConceptIds,
        target,
      });
    }
    if (textbookCreations.length === 0 && bootstrapFallbackTarget) {
      const fallbackConcepts = [...new Set(bootstrapFallbackTarget.conceptIds)].sort();
      textbookCreations.push({
        dedupKey: `${bootstrapFallbackTarget.goalId ?? 'no-goal'}:${fallbackConcepts.join(',')}:full`,
        mode: 'full',
        title: bootstrapFallbackTarget.title,
        conceptIds: bootstrapFallbackTarget.conceptIds,
        target: bootstrapFallbackTarget,
      });
    }
  } else if ((proposal.suggestedTextbookPages ?? []).length) {
    rejectedCount += proposal.suggestedTextbookPages!.length;
  }

  // 4. Accept only grounded drafts for weak, erroneous, or question-less concepts.
  const questionDrafts: PlannedQuestionDraft[] = [];
  const seenQuestions = new Set<string>();
  const conceptById = new Map(context.concepts.map(concept => [concept.id, concept]));
  const maxQuestionDrafts = Math.max(0, Math.min(2, Math.floor(cap(options.maxQuestionDrafts, 2))));
  const validDifficulties = new Set(['foundation', 'standard', 'challenge']);
  for (const raw of proposal.suggestedQuestions ?? []) {
    const conceptId = cleanText(raw.conceptId, 128);
    const concept = conceptById.get(conceptId);
    const prompt = cleanText(raw.prompt, 2400);
    const answer = cleanText(raw.answer, 1600);
    const explanation = cleanText(raw.explanation, 2400);
    const normalizedPrompt = prompt.toLocaleLowerCase();
    const signature = `${conceptId}\0${normalizedPrompt}`;
    // Unknown question inventory is not zero inventory: only an explicit zero count or real
    // weakness evidence justifies auto-drafting supplementary questions.
    const eligible = concept && (concept.errorStages.length > 0 || concept.masteryLevel === 'fragile' || concept.linkedQuestionCount === 0);
    if (!eligible || !prompt || !answer || !explanation || (raw.difficulty !== undefined && !validDifficulties.has(raw.difficulty)) || seenQuestions.has(signature) || questionDrafts.length >= maxQuestionDrafts) {
      rejectedCount += 1;
      continue;
    }
    seenQuestions.add(signature);
    // Deterministic collision-resistant slug: prompts sharing a 48-char prefix still get distinct dedup keys.
    let hash = 0;
    for (const char of normalizedPrompt) hash = (hash * 31 + char.codePointAt(0)!) % 16777619;
    const slugBase = normalizedPrompt.slice(0, 48).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'question';
    const slug = `${slugBase}-${hash.toString(36)}`;
    const errorStage = cleanText(raw.errorStage, 64);
    questionDrafts.push({
      dedupKey: `maintenance-question:${context.currentDate}:${conceptId}:${slug}`,
      conceptId,
      conceptUse: useOf(conceptId),
      prompt,
      answer,
      explanation,
      ...(raw.difficulty ? { difficulty: raw.difficulty } : {}),
      ...(errorStage ? { errorStage } : {}),
      rationale: cleanText(raw.rationale, 500) || '依据概念掌握与题目库存生成的维护练习',
    });
  }

  const hasActions = edgeProposals.length > 0 || prepNote !== null || textbookUpdates.length > 0 || textbookCreations.length > 0 || questionDrafts.length > 0;
  return {
    shouldAct: hasActions,
    rationale,
    edgeProposals,
    prepNote,
    textbookUpdates,
    textbookCreations,
    questionDrafts,
    rejectedCount,
  };
}
