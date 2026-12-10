import { projectRecordFlow, type FlowGraphSnapshot, type RecordFlowMasteryLevel } from '@mangekyo/module-learner/views/record-flow';
import { asRecord, cleanBounded, trimmedStr } from './views/validation.ts';

export const DEFAULT_MAINTENANCE_MIN_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS = 30 * 60_000;
const IDLE_MAX_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_IDLE_RUNS_PER_DAY = 4;
const MAX_CONSECUTIVE_IDLE_RUNS = 2;
const MAX_RUNS_PER_DAY = 6;
const FAILURE_BASE_COOLDOWN_MS = 10 * 60_000;
const MAX_CONCEPTS = 16;
const MAX_SIGNALS = 10;
const MAX_EDGE_PROPOSALS = 3;
const CIRCUIT_BREAKER_STRIKES = 3;

export type MaintenanceMasteryLevel = RecordFlowMasteryLevel;
export type MaintenanceSignalKind = 'attempt' | 'misconception' | 'discussion' | 'concept' | 'material';
export type MaintenanceEdgeKind = 'prereq_of' | 'related_to';
export type MaintenanceTrigger = 'new_signal' | 'idle_cruise' | 'empty_textbook_bootstrap';
export type MaintenanceEventTrigger = 'goal_established' | 'material_ingested' | 'paper_submitted' | 'classroom_ended' | 'campaign_shifted';
export type MaintenanceConceptUse = { readonly id: string; readonly rev: number; readonly accessEpoch: string };
export type MaintenanceEdgeInput = { readonly fromId: string; readonly toId: string; readonly kind: string };
export type MaintenanceSignalInput = { readonly id: string; readonly kind: MaintenanceSignalKind; readonly title: string; readonly excerpt: string; readonly tick?: string };
export type MaintenanceContextConcept = {
  readonly id: string; readonly title: string; readonly summary?: string; readonly masteryLevel: MaintenanceMasteryLevel; readonly attemptCount: number;
  readonly errorStages: readonly string[]; readonly linkedQuestionCount?: number;
};
export type MaintenanceConceptInput = MaintenanceContextConcept & { readonly rev?: number; readonly accessEpoch?: string; readonly updatedTick?: string };
export type MaintenanceTextbookPageInput = {
  readonly id: string; readonly rev?: number; readonly accessEpoch?: string; readonly title: string;
  readonly excerpt?: string; readonly conceptIds: readonly string[]; readonly updatedTick?: string;
};
export type TextbookMaintenanceTarget = {
  readonly title: string; readonly conceptIds: readonly string[]; readonly sourceIds: readonly string[]; readonly reason: 'goal' | 'mistakes' | 'material';
  readonly goalId?: string; readonly goalRevision?: number; readonly pageId?: string;
};
export type MaintenanceBuildInput = {
  readonly currentDate: string; readonly nowMs: number; readonly carePaused?: boolean; readonly textbookTarget?: TextbookMaintenanceTarget;
  readonly lastRunAtMs?: number | null; readonly lastRunTick?: string | bigint | null; readonly latestSignalTick?: string | bigint | null;
  readonly lastTrigger?: MaintenanceTrigger | null; readonly lastBasisDigest?: string | null; readonly zeroOutputStreak?: number;
  readonly lastFailureCode?: string | null; readonly eventTrigger?: MaintenanceEventTrigger | null;
  readonly consecutiveIdleRuns?: number; readonly idleRunsToday?: number; readonly runsToday?: number;
  readonly concepts: readonly MaintenanceConceptInput[]; readonly edges: readonly MaintenanceEdgeInput[];
  readonly recentSignals: readonly MaintenanceSignalInput[]; readonly textbookPages?: readonly MaintenanceTextbookPageInput[];
};
export type MaintenanceContextOptions = {
  readonly minIntervalMs?: number; readonly idleCooldownMs?: number; readonly idleMaxCooldownMs?: number;
  readonly maxIdleRunsPerDay?: number; readonly maxConsecutiveIdleRuns?: number; readonly maxRunsPerDay?: number;
  readonly maxConcepts?: number; readonly maxSignals?: number; readonly force?: boolean;
};
export type MaintenanceContext = {
  readonly currentDate: string; readonly trigger: MaintenanceTrigger; readonly basisDigest: string;
  readonly eventTrigger?: MaintenanceEventTrigger; readonly textbookTarget?: TextbookMaintenanceTarget;
  readonly concepts: readonly MaintenanceContextConcept[]; readonly edges: readonly MaintenanceEdgeInput[];
  readonly recentSignals: readonly MaintenanceSignalInput[];
  readonly textbookPages?: readonly Pick<MaintenanceTextbookPageInput, 'id' | 'title' | 'excerpt' | 'conceptIds'>[];
};
export type SuggestedTextbookPage = { readonly mode: 'full' | 'cheatsheet'; readonly title: string; readonly conceptIds: readonly string[]; readonly basis: string; readonly sourceIds: readonly string[] };
export type SuggestedMaintenanceEdge = { readonly fromId: string; readonly toId: string; readonly kind: MaintenanceEdgeKind; readonly rationale: string };
export type SuggestedPrepNote = { readonly title: string; readonly focusConceptIds: readonly string[]; readonly summary: string; readonly actionSteps: readonly string[] };
export type SuggestedTextbookUpdate = { readonly pageId: string; readonly conceptIds?: readonly string[]; readonly changeSummary: string; readonly rationale: string; readonly suggestedAddition?: string };
export type SuggestedMaintenanceQuestion = {
  readonly conceptId: string; readonly prompt: string; readonly answer: string; readonly explanation: string;
  readonly difficulty?: 'foundation' | 'standard' | 'challenge'; readonly errorStage?: string; readonly rationale: string;
};
export type MaintenanceProposal = {
  readonly shouldAct: boolean; readonly rationale: string; readonly suggestedEdges: readonly SuggestedMaintenanceEdge[];
  readonly suggestedPrepNote?: SuggestedPrepNote; readonly suggestedTextbookUpdates?: readonly SuggestedTextbookUpdate[];
  readonly suggestedTextbookPages?: readonly SuggestedTextbookPage[]; readonly suggestedQuestions?: readonly SuggestedMaintenanceQuestion[];
};
export type PlannedKnowledgeEdgeProposal = {
  readonly commandType: 'content.createKnowledgeEdge'; readonly dedupKey: string;
  readonly fromId: string; readonly toId: string; readonly kind: MaintenanceEdgeKind; readonly rationale: string;
  readonly payload: {
    readonly purpose: 'storage' | 'teaching';
    readonly edge: {
      readonly kind: MaintenanceEdgeKind; readonly scope: string;
      readonly from: { readonly kind: 'concept'; readonly sourceUse: MaintenanceConceptUse };
      readonly to: { readonly kind: 'concept'; readonly sourceUse: MaintenanceConceptUse };
      readonly sourceUses: readonly [MaintenanceConceptUse, MaintenanceConceptUse];
    };
  };
};
export type PlannedPrepNote = SuggestedPrepNote & { readonly dedupKey: string; readonly basis: readonly MaintenanceConceptUse[] };
export type PlannedTextbookUpdate = Omit<SuggestedTextbookUpdate, 'conceptIds'> & {
  readonly commandType: 'content.reviseTextbookPage'; readonly dedupKey: string;
  readonly pageUse: MaintenanceConceptUse; readonly basis: readonly MaintenanceConceptUse[];
};
export type PlannedTextbookCreation = { readonly dedupKey: string; readonly mode: 'full' | 'cheatsheet'; readonly title: string; readonly conceptIds: readonly string[]; readonly target: TextbookMaintenanceTarget };
export type PlannedQuestionDraft = SuggestedMaintenanceQuestion & { readonly dedupKey: string; readonly conceptUse: MaintenanceConceptUse };
export type MaintenanceActionPlan = {
  readonly shouldAct: boolean; readonly rationale: string;
  readonly edgeProposals: readonly PlannedKnowledgeEdgeProposal[]; readonly prepNote: PlannedPrepNote | null;
  readonly textbookUpdates: readonly PlannedTextbookUpdate[]; readonly textbookCreations: readonly PlannedTextbookCreation[];
  readonly questionDrafts: readonly PlannedQuestionDraft[]; readonly rejectedCount: number;
};
export type PlanMaintenanceOptions = {
  readonly conceptUses?: ReadonlyMap<string, MaintenanceConceptUse>; readonly purpose?: 'storage' | 'teaching';
  readonly maxEdges?: number; readonly pageUses?: ReadonlyMap<string, MaintenanceConceptUse>;
  readonly maxTextbookUpdates?: number; readonly maxQuestionDrafts?: number;
};
export type TextbookLearningGoal = { id: string; rev: number; text: string };

const VALID_EDGE_KINDS = new Set<MaintenanceEdgeKind>(['prereq_of', 'related_to']);
const MATERIAL_TYPES = new Set(['capture.source', 'activity.textMaterial', 'activity.intakeDocument']);
const SIGNAL_PRIORITY: Readonly<Record<MaintenanceSignalKind, number>> = {
  misconception: 4, attempt: 3, material: 3, discussion: 2, concept: 1,
};

const toBigIntTick = (v: string | bigint | null | undefined): bigint =>
  typeof v === 'bigint' ? (v >= 0n ? v : 0n) : typeof v === 'string' && /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : 0n;
const maxTickOf = (...values: readonly (string | bigint | null | undefined)[]): bigint => {
  let out = 0n;
  for (const v of values) { const t = toBigIntTick(v); if (t > out) out = t; }
  return out;
};
const cap = (v: number | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : fallback);
const nonNegInt = (v: number | undefined, fallback = 0) => Math.max(0, Math.floor(Number.isFinite(v) ? v! : fallback));
const isAssetKind = (fact: { type: string; data: unknown } | undefined, kind: string) =>
  Boolean(
    fact && (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') && trimmedStr(asRecord(fact.data).kind) === kind,
  );

function dedupeStrings(values: readonly string[], maxItems: number, maxLen: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const cleaned = cleanBounded(raw, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractTextExcerpt(data: unknown, firstOnly = false): string | undefined {
  const obj = asRecord(data);
  const direct = firstOnly ? cleanBounded(obj.summary, 600) : cleanBounded(obj.summary, 600) || cleanBounded(obj.excerpt, 600) || cleanBounded(obj.text, 600);
  if (direct) return direct;
  const parts: string[] = [];
  for (const raw of Array.isArray(obj.blocks) ? obj.blocks : []) {
    const body = asRecord(asRecord(raw).body);
    const rows = !firstOnly && Array.isArray(body.rows) ? body.rows.map(r => (Array.isArray(r) ? r.map(c => cleanBounded(c, 120)).join(' ｜ ') : '')).join('；') : '';
    const part = cleanBounded(body.text, 600) || (!firstOnly ? cleanBounded(body.latex, 600) || rows : '');
    if (part) {
      if (firstOnly) return part;
      parts.push(part);
    }
  }
  return cleanBounded(parts.join('；'), 600) || undefined;
}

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
  const trackTick = (rawTick: string | undefined) => { const t = toBigIntTick(rawTick); if (t > maxTick) maxTick = t; };
  const epochOf = (id: string) => meta.accessEpochs?.get(id);

  for (const fact of snap.factsById.values()) {
    const data = asRecord(fact.data);
    if (fact.type === 'activity.studyGoal') {
      trackTick(fact.createdTick);
    } else if (MATERIAL_TYPES.has(fact.type)) {
      trackTick(fact.createdTick);
      const title = cleanBounded(data.title, 120);
      const excerpt = extractTextExcerpt(data) ?? cleanBounded(asRecord(data.extraction).text, 240);
      if (title && excerpt) recentSignals.push({ id: fact.id, kind: 'material', title, excerpt, tick: fact.createdTick });
    } else if (fact.type === 'content.knowledgeEdge') {
      const fromId = trimmedStr(asRecord(asRecord(data.from).sourceUse).id);
      const toId = trimmedStr(asRecord(asRecord(data.to).sourceUse).id);
      if (fromId && toId && fromId !== toId) edges.push({ fromId, toId, kind: trimmedStr(data.kind) || 'related_to' });
    } else if (fact.type === 'content.textbookPage') {
      if (snap.feedbackByTurnId.get(fact.id)?.isCrisis || data.archived) continue;
      trackTick(fact.createdTick);
      const conceptIds = new Set<string>();
      for (const link of [...(snap.neighborsById.get(fact.id) ?? []), ...(snap.upstreamById.get(fact.id) ?? [])]) {
        const target = snap.factsById.get(link.targetId);
        if (isAssetKind(target, 'concept')) conceptIds.add(target!.id);
      }
      const title = cleanBounded(data.title, 160);
      const excerpt = extractTextExcerpt(fact.data);
      const pageEpoch = epochOf(fact.id);
      if (title)
        textbookPages.push({
          id: fact.id, rev: fact.rev, ...(pageEpoch ? { accessEpoch: pageEpoch } : {}), title,
          ...(excerpt ? { excerpt } : {}), conceptIds: [...conceptIds], updatedTick: fact.createdTick,
        });
    } else if (isAssetKind(fact, 'concept')) {
      const flow = projectRecordFlow(fact.id, snap);
      if (!flow) continue;
      trackTick(fact.createdTick);
      const summary = extractTextExcerpt(fact.data, true) ?? cleanBounded(data.body, 600);
      const errorStages = dedupeStrings(
        [...flow.misconceptions.map(m => m.errorStage ?? ''), ...flow.attempts.map(a => a.errorStage ?? '')].filter(Boolean),
        8,
        48,
      );
      const linkedQuestionCount = (snap.neighborsById.get(fact.id) ?? []).filter(e =>
        isAssetKind(snap.factsById.get(e.targetId), 'question'),
      ).length;
      const conceptEpoch = epochOf(fact.id);
      concepts.push({
        id: fact.id, rev: fact.rev, ...(conceptEpoch ? { accessEpoch: conceptEpoch } : {}), title: flow.identity.title,
        ...(summary ? { summary } : {}), masteryLevel: flow.mastery.level, attemptCount: flow.attempts.length,
        errorStages, linkedQuestionCount, updatedTick: fact.createdTick,
      });
      if (flow.graphNeighbors.length === 0) {
        recentSignals.push({
          id: fact.id, kind: 'concept', title: flow.identity.title,
          excerpt: summary ? `孤立概念：${summary}` : '尚未建立知识关系边的孤立概念', tick: fact.createdTick,
        });
      }
    } else if (fact.type === 'activity.workbookAttempt') {
      trackTick(fact.createdTick);
      const paper = trimmedStr(data.paperId) ? snap.factsById.get(trimmedStr(data.paperId)) : undefined;
      const paperTitle = (paper && cleanBounded(asRecord(paper.data).title, 80)) || '练习卷';
      const wrongCount = (Array.isArray(data.feedback) ? data.feedback : []).filter(item => {
        const row = asRecord(item);
        const itemId = trimmedStr(row.questionId) || trimmedStr(row.itemId);
        const result = (itemId ? trimmedStr(snap.assessmentsByKey.get(`${fact.id}:${itemId}`)?.verdict) : '') || trimmedStr(row.result);
        return result === 'incorrect' || result === 'partial';
      }).length;
      recentSignals.push({
        id: fact.id, kind: 'attempt', title: paperTitle,
        excerpt: wrongCount > 0 ? `近期提交作答，发现 ${wrongCount} 道待复盘/错题` : '近期提交作答记录', tick: fact.createdTick,
      });
    } else if (fact.type === 'companion.memoryAssertion') {
      trackTick(fact.createdTick);
      const text = cleanBounded(data.text, 200);
      if (text) recentSignals.push({ id: fact.id, kind: 'misconception', title: '错因断言', excerpt: text, tick: fact.createdTick });
    } else if (fact.type === 'activity.studyTurn') {
      const fb = snap.feedbackByTurnId.get(fact.id);
      if (fb?.isCrisis) continue;
      trackTick(fact.createdTick);
      const answer = cleanBounded(data.answer, 160);
      const excerpt = cleanBounded(fb?.message || answer, 200);
      if (excerpt) recentSignals.push({ id: fact.id, kind: 'discussion', title: answer || '同伴对话', excerpt, tick: fact.createdTick });
    }
  }

  return {
    currentDate: meta.currentDate, nowMs: meta.nowMs,
    ...(meta.carePaused !== undefined ? { carePaused: meta.carePaused } : {}),
    ...(meta.lastRunAtMs !== undefined ? { lastRunAtMs: meta.lastRunAtMs } : {}),
    ...(meta.lastRunTick !== undefined ? { lastRunTick: meta.lastRunTick } : {}),
    latestSignalTick: maxTick.toString(), concepts, edges, recentSignals, textbookPages,
  };
}

export function textbookMaintenanceTopics(input: MaintenanceBuildInput, goal?: TextbookLearningGoal) {
  const goalText = goal?.text.toLocaleLowerCase();
  const rel = (t: string) => Number(Boolean(goalText?.includes(t.toLocaleLowerCase())));
  const rank = (c: MaintenanceConceptInput) => Number(c.masteryLevel === 'unknown' || c.masteryLevel === 'fragile');
  return [...input.concepts].sort(
    (l, r) =>
      rel(r.title) - rel(l.title) || rank(r) - rank(l) || r.errorStages.length - l.errorStages.length ||
      l.attemptCount - r.attemptCount || (r.linkedQuestionCount ?? 0) - (l.linkedQuestionCount ?? 0) || l.id.localeCompare(r.id),
  );
}

export function chooseTextbookMaintenanceTarget(
  snap: FlowGraphSnapshot,
  input: MaintenanceBuildInput,
  empty: boolean,
  goal?: TextbookLearningGoal,
): TextbookMaintenanceTarget | undefined {
  const concepts = textbookMaintenanceTopics(input, goal);
  const cutoff = toBigIntTick(input.lastRunTick);
  const isNew = (id: string) => toBigIntTick(snap.factsById.get(id)?.createdTick) > cutoff;
  const conceptSources = concepts.map(concept => {
    const flow = projectRecordFlow(concept.id, snap);
    const wrongAttempts = (flow?.attempts ?? []).filter(
      a => snap.factsById.has(a.attemptId) && (a.verdict === 'incorrect' || a.verdict === 'partial' || a.errorStage),
    );
    const mistakes = [
      ...new Set([
        ...wrongAttempts.map(a => a.attemptId),
        ...(flow?.misconceptions ?? []).map(m => m.id).filter(id => snap.factsById.has(id)),
      ]),
    ];
    const associated = new Set([...(flow?.provenance ?? []), ...(flow?.graphNeighbors ?? [])].map(i => i.id));
    const lowerTitle = concept.title.toLocaleLowerCase();
    const materials = [...snap.factsById.values()]
      .filter(
        f =>
          MATERIAL_TYPES.has(f.type) &&
          (associated.has(f.id) || trimmedStr(asRecord(f.data).title).toLocaleLowerCase().includes(lowerTitle)),
      )
      .map(f => f.id);
    const pageId = input.textbookPages?.find(p => p.conceptIds.includes(concept.id))?.id;
    const independentCount = new Set([...wrongAttempts.map(a => `paper:${a.paperId}`), ...materials]).size;
    return { concept, mistakes, materials, independentCount, ...(pageId ? { pageId } : {}) };
  });
  if (empty && goal && concepts[0]) {
    const first = conceptSources[0]!;
    if (concepts[1] || first.independentCount >= 2) {
      return {
        title: first.concept.title, conceptIds: concepts.slice(0, 2).map(c => c.id),
        sourceIds: [...new Set([...first.mistakes, ...first.materials])].slice(0, 6),
        goalId: goal.id, goalRevision: goal.rev, reason: 'goal',
      };
    }
  }
  for (const reason of ['mistakes', 'material'] as const) {
    for (const { concept, mistakes, materials, pageId } of conceptSources) {
      const evidence = reason === 'mistakes' ? mistakes : materials;
      if (!evidence.some(isNew)) continue;
      return {
        title: concept.title, conceptIds: [concept.id], sourceIds: evidence.slice(0, 6), reason,
        ...(goal ? { goalId: goal.id, goalRevision: goal.rev } : {}),
        ...(pageId ? { pageId } : {}),
      };
    }
  }
  return undefined;
}

export function computeMaintenanceBasisDigest(
  input: Pick<MaintenanceBuildInput, 'textbookTarget' | 'concepts' | 'textbookPages' | 'latestSignalTick' | 'recentSignals'>,
): string {
  const goalPart = input.textbookTarget?.goalId ? `${input.textbookTarget.goalId}@${input.textbookTarget.goalRevision ?? 0}` : 'none';
  const partOf = (list: readonly { readonly id: string; readonly rev?: number }[]) =>
    list
      .map(x => `${cleanBounded(x.id, 128)}@${x.rev ?? 0}`)
      .filter(p => !p.startsWith('@'))
      .sort()
      .join(',');
  const maxTick = maxTickOf(input.latestSignalTick, ...input.recentSignals.map(s => s.tick));
  const canonical = `g:${goalPart}|c:${partOf(input.concepts)}|p:${partOf(input.textbookPages ?? [])}|t:${maxTick}`;
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function isMaintenanceCircuitOpen(
  input: Pick<
    MaintenanceBuildInput,
    'textbookTarget' | 'concepts' | 'textbookPages' | 'latestSignalTick' | 'recentSignals' | 'lastBasisDigest' | 'zeroOutputStreak'
  >,
): boolean {
  return (
    nonNegInt(input.zeroOutputStreak) >= CIRCUIT_BREAKER_STRIKES &&
    Boolean(input.lastBasisDigest) &&
    computeMaintenanceBasisDigest(input) === input.lastBasisDigest
  );
}

export function buildMaintenanceContext(input: MaintenanceBuildInput, options: MaintenanceContextOptions = {}): MaintenanceContext | null {
  if (input.carePaused === true) return null;
  const conceptMap = new Map<string, MaintenanceConceptInput>();
  for (const raw of input.concepts) {
    const id = cleanBounded(raw.id, 128);
    const title = cleanBounded(raw.title, 160);
    if (!id || !title || conceptMap.has(id)) continue;
    const summary = cleanBounded(raw.summary, 600);
    conceptMap.set(id, {
      ...raw,
      id,
      title,
      ...(summary ? { summary } : {}),
      attemptCount: nonNegInt(raw.attemptCount),
      errorStages: dedupeStrings(raw.errorStages ?? [], 8, 48),
    });
  }
  const allConcepts = [...conceptMap.values()];
  if (!allConcepts.length) return null;
  const degree = new Map<string, number>();
  const validEdges: MaintenanceEdgeInput[] = [];
  const seenEdges = new Set<string>();
  for (const raw of input.edges) {
    const fromId = cleanBounded(raw.fromId, 128), toId = cleanBounded(raw.toId, 128), kind = cleanBounded(raw.kind, 64);
    const sig = `${fromId}\0${toId}\0${kind}`;
    if (!fromId || !toId || fromId === toId || !kind || !conceptMap.has(fromId) || !conceptMap.has(toId) || seenEdges.has(sig)) continue;
    seenEdges.add(sig);
    validEdges.push({ fromId, toId, kind });
    degree.set(fromId, (degree.get(fromId) ?? 0) + 1);
    degree.set(toId, (degree.get(toId) ?? 0) + 1);
  }

  let isolatedCount = 0, weakOrErrorCount = 0, missingQuestionCount = 0;
  for (const c of allConcepts) {
    if ((degree.get(c.id) ?? 0) === 0) isolatedCount += 1;
    const weak = c.masteryLevel === 'fragile' || c.errorStages.length > 0;
    if (weak) weakOrErrorCount += 1;
    if (c.linkedQuestionCount === 0 && weak) missingQuestionCount += 1;
  }

  const normalizedPages = (input.textbookPages ?? [])
    .map(p => ({
      id: cleanBounded(p.id, 128),
      title: cleanBounded(p.title, 160),
      excerpt: cleanBounded(p.excerpt, 600),
      conceptIds: dedupeStrings(p.conceptIds ?? [], 24, 128).filter(id => conceptMap.has(id)),
      updatedTick: p.updatedTick,
    }))
    .filter(p => p.id && p.title && p.conceptIds.length > 0);

  const minIntervalMs = cap(options.minIntervalMs, DEFAULT_MAINTENANCE_MIN_INTERVAL_MS);
  const rawIdle = cap(options.idleCooldownMs, DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS);
  const baseIdle = options.force
    ? Math.max(minIntervalMs, rawIdle)
    : Math.max(DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS, minIntervalMs, rawIdle);
  const maxIdle = Math.max(baseIdle, cap(options.idleMaxCooldownMs, IDLE_MAX_COOLDOWN_MS));
  const consecutiveIdle = nonNegInt(input.consecutiveIdleRuns, input.lastTrigger === 'idle_cruise' ? 1 : 0);
  const idleCooldownMs = Math.min(maxIdle, baseIdle * 2 ** Math.min(consecutiveIdle, 6));
  const elapsedMs = input.lastRunAtMs == null ? Number.POSITIVE_INFINITY : Math.max(0, input.nowMs - input.lastRunAtMs);

  const lastRunTick = toBigIntTick(input.lastRunTick);
  const latestSignalTick = maxTickOf(input.latestSignalTick, ...input.recentSignals.map(s => s.tick));
  const hasNewHighSignal =
    latestSignalTick > lastRunTick &&
    (input.recentSignals.some(s => s.tick === undefined || toBigIntTick(s.tick) > lastRunTick) ||
      normalizedPages.some(p => p.updatedTick === undefined || toBigIntTick(p.updatedTick) > lastRunTick) ||
      isolatedCount > 0 ||
      weakOrErrorCount > 0);
  const hasBacklog = isolatedCount >= 2 || weakOrErrorCount >= 1 || missingQuestionCount > 0;
  const idleAllowed =
    nonNegInt(input.idleRunsToday) < Math.max(1, Math.floor(cap(options.maxIdleRunsPerDay, MAX_IDLE_RUNS_PER_DAY))) &&
    consecutiveIdle < Math.max(1, Math.floor(cap(options.maxConsecutiveIdleRuns, MAX_CONSECUTIVE_IDLE_RUNS)));

  const basisDigest = computeMaintenanceBasisDigest(input);
  const zeroStreak = nonNegInt(input.zeroOutputStreak);
  const sameBasis = Boolean(input.lastBasisDigest) && basisDigest === input.lastBasisDigest;
  const maxRunsPerDay = Math.max(1, Math.floor(cap(options.maxRunsPerDay, MAX_RUNS_PER_DAY)));
  if (!options.force && nonNegInt(input.runsToday) >= maxRunsPerDay) return null;
  if (!options.force && sameBasis && zeroStreak >= CIRCUIT_BREAKER_STRIKES) return null;

  const hasSameBasisFailure = !options.force && sameBasis && Boolean(input.lastFailureCode);
  const failureCooldownMs = hasSameBasisFailure
    ? Math.min(maxIdle, FAILURE_BASE_COOLDOWN_MS * 2 ** Math.min(Math.max(0, zeroStreak - 1), 5))
    : 0;
  const effectiveMinInterval = Math.max(
    !options.force && sameBasis && zeroStreak > 0 ? minIntervalMs * 2 ** Math.min(zeroStreak, CIRCUIT_BREAKER_STRIKES - 1) : minIntervalMs,
    failureCooldownMs,
  );
  const immediateBootstrap =
    input.eventTrigger === 'goal_established' &&
    input.textbookTarget?.reason === 'goal' &&
    !(sameBasis && (zeroStreak > 0 || Boolean(input.lastFailureCode)));
  const immediateEvent = Boolean(input.eventTrigger) && !sameBasis && (hasNewHighSignal || Boolean(input.textbookTarget));

  let trigger: MaintenanceTrigger | null = null;
  if (input.textbookTarget?.reason === 'goal' && (immediateBootstrap || elapsedMs >= effectiveMinInterval))
    trigger = 'empty_textbook_bootstrap';
  else if ((hasNewHighSignal || (input.textbookTarget && !sameBasis)) && (immediateEvent || elapsedMs >= effectiveMinInterval))
    trigger = 'new_signal';
  else if (elapsedMs >= Math.max(idleCooldownMs, failureCooldownMs) && hasBacklog && idleAllowed) trigger = 'idle_cruise';
  if (!trigger && options.force === true) trigger = 'idle_cruise';
  if (!trigger) return null;

  const maxConcepts = Math.max(1, Math.min(32, cap(options.maxConcepts, MAX_CONCEPTS)));
  const maxSignals = Math.max(1, Math.min(20, cap(options.maxSignals, MAX_SIGNALS)));
  const compareBigInt = (a: string | undefined, b: string | undefined) => {
    const diff = toBigIntTick(b) - toBigIntTick(a);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  };
  const targetConcepts = input.textbookTarget?.conceptIds;
  const selectedConcepts: MaintenanceContextConcept[] = [...allConcepts]
    .sort(
      (a, b) =>
        Number(Boolean(targetConcepts?.includes(b.id))) - Number(Boolean(targetConcepts?.includes(a.id))) ||
        Number(b.errorStages.length > 0) - Number(a.errorStages.length > 0) ||
        b.errorStages.length - a.errorStages.length ||
        Number(b.masteryLevel === 'fragile') - Number(a.masteryLevel === 'fragile') ||
        Number((degree.get(b.id) ?? 0) === 0) - Number((degree.get(a.id) ?? 0) === 0) ||
        Number(!b.summary) - Number(!a.summary) ||
        b.attemptCount - a.attemptCount ||
        compareBigInt(a.updatedTick, b.updatedTick) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, maxConcepts)
    .map(c => ({
      id: c.id, title: c.title, ...(c.summary ? { summary: c.summary } : {}),
      masteryLevel: c.masteryLevel, attemptCount: c.attemptCount, errorStages: c.errorStages,
      ...(c.linkedQuestionCount !== undefined ? { linkedQuestionCount: Math.max(0, Math.floor(c.linkedQuestionCount)) } : {}),
    }));
  const selectedIds = new Set(selectedConcepts.map(c => c.id));
  const selectedEdges = validEdges
    .filter(e => selectedIds.has(e.fromId) && selectedIds.has(e.toId))
    .sort((a, b) => a.fromId.localeCompare(b.fromId) || a.toId.localeCompare(b.toId) || a.kind.localeCompare(b.kind))
    .slice(0, 64);

  const seenSig = new Set<string>();
  const normSignals: MaintenanceSignalInput[] = [];
  for (const raw of input.recentSignals) {
    const id = cleanBounded(raw.id, 128), title = cleanBounded(raw.title, 120), excerpt = cleanBounded(raw.excerpt, 240);
    if (!id || (!title && !excerpt) || seenSig.has(`${raw.kind}:${id}`)) continue;
    seenSig.add(`${raw.kind}:${id}`);
    normSignals.push({ id, kind: raw.kind, title: title || excerpt.slice(0, 48), excerpt: excerpt || title, ...(raw.tick ? { tick: raw.tick } : {}) });
  }
  const targetSources = input.textbookTarget?.sourceIds;
  const selectedSignals = normSignals
    .sort(
      (a, b) =>
        Number(Boolean(targetSources?.includes(b.id))) - Number(Boolean(targetSources?.includes(a.id))) ||
        compareBigInt(a.tick, b.tick) ||
        (SIGNAL_PRIORITY[b.kind] ?? 0) - (SIGNAL_PRIORITY[a.kind] ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, maxSignals)
    .map(({ id, kind, title, excerpt }) => ({ id, kind, title, excerpt }));

  return {
    currentDate: cleanBounded(input.currentDate, 32) || '1970-01-01',
    trigger, basisDigest,
    ...(input.eventTrigger ? { eventTrigger: input.eventTrigger } : {}),
    ...(input.textbookTarget ? { textbookTarget: input.textbookTarget } : {}),
    concepts: selectedConcepts, edges: selectedEdges, recentSignals: selectedSignals,
    ...(normalizedPages.length > 0
      ? { textbookPages: normalizedPages.slice(0, 12).map(({ id, title, excerpt, conceptIds }) => ({ id, title, ...(excerpt ? { excerpt } : {}), conceptIds })) }
      : {}),
  };
}

export function planMaintenanceActions(
  proposal: MaintenanceProposal,
  context: MaintenanceContext,
  options: PlanMaintenanceOptions = {},
): MaintenanceActionPlan {
  const rationale = cleanBounded(proposal.rationale, 500);
  const bootstrapTarget =
    context.trigger === 'empty_textbook_bootstrap' &&
    context.textbookTarget &&
    !context.textbookTarget.pageId &&
    context.textbookTarget.conceptIds.length > 0
      ? context.textbookTarget
      : undefined;
  if (!proposal.shouldAct && !bootstrapTarget) {
    return {
      shouldAct: false, rationale, edgeProposals: [], prepNote: null,
      textbookUpdates: [], textbookCreations: [], questionDrafts: [], rejectedCount: 0,
    };
  }

  const conceptById = new Map(context.concepts.map(c => [c.id, c]));
  const existingEdges = new Set(context.edges.map(e => `${e.fromId}\0${e.toId}\0${e.kind}`));
  const purpose = options.purpose ?? 'teaching';
  const maxEdges = Math.min(MAX_EDGE_PROPOSALS, cap(options.maxEdges, MAX_EDGE_PROPOSALS));
  const useOf = (id: string): MaintenanceConceptUse => options.conceptUses?.get(id) ?? { id, rev: 1, accessEpoch: '0' };
  let rejectedCount = 0;

  const edgeProposals: PlannedKnowledgeEdgeProposal[] = [];
  const plannedEdges = new Set<string>();
  for (const raw of proposal.suggestedEdges ?? []) {
    const fromId = cleanBounded(raw.fromId, 128), toId = cleanBounded(raw.toId, 128), kind = raw.kind;
    const sig = `${fromId}\0${toId}\0${kind}`;
    if (!fromId || !toId || fromId === toId || !conceptById.has(fromId) || !conceptById.has(toId)
      || !VALID_EDGE_KINDS.has(kind) || existingEdges.has(sig) || plannedEdges.has(sig) || edgeProposals.length >= maxEdges) {
      rejectedCount += 1;
      continue;
    }
    plannedEdges.add(sig);
    const fromUse = useOf(fromId), toUse = useOf(toId);
    const edgeRationale = cleanBounded(raw.rationale, 320) || '后台知识图谱巡航建议关系';
    edgeProposals.push({
      commandType: 'content.createKnowledgeEdge', dedupKey: `maintenance-edge:${fromId}:${toId}:${kind}`,
      fromId, toId, kind, rationale: edgeRationale,
      payload: {
        purpose,
        edge: {
          kind, scope: edgeRationale,
          from: { kind: 'concept', sourceUse: fromUse }, to: { kind: 'concept', sourceUse: toUse },
          sourceUses: [fromUse, toUse],
        },
      },
    });
  }

  let prepNote: PlannedPrepNote | null = null;
  if (proposal.suggestedPrepNote) {
    const rawNote = proposal.suggestedPrepNote;
    const validFocus: string[] = [];
    const seenFocus = new Set<string>();
    for (const rawId of rawNote.focusConceptIds ?? []) {
      const id = cleanBounded(rawId, 128);
      if (!id || !conceptById.has(id)) { rejectedCount += 1; continue; }
      if (!seenFocus.has(id) && validFocus.length < 6) { seenFocus.add(id); validFocus.push(id); }
    }
    const title = cleanBounded(rawNote.title, 120), summary = cleanBounded(rawNote.summary, 600);
    if (validFocus.length > 0 && title && summary) {
      const sortedFocus = [...validFocus].sort((a, b) => a.localeCompare(b));
      prepNote = {
        dedupKey: `maintenance-prep:${context.currentDate}:${sortedFocus.join(',')}`, title,
        focusConceptIds: sortedFocus, basis: sortedFocus.map(useOf), summary,
        actionSteps: dedupeStrings(rawNote.actionSteps ?? [], 6, 200),
      };
    } else rejectedCount += 1;
  }

  const textbookUpdates: PlannedTextbookUpdate[] = [];
  const seenPages = new Set<string>();
  const validPages = new Map((context.textbookPages ?? []).map(p => [p.id, p]));
  const maxUpdates = Math.min(1, Math.floor(cap(options.maxTextbookUpdates, 1)));
  const pageUseOf = (id: string) => options.pageUses?.get(id) ?? useOf(id);
  for (const raw of proposal.suggestedTextbookUpdates ?? []) {
    const pageId = cleanBounded(raw.pageId, 128), changeSummary = cleanBounded(raw.changeSummary, 600);
    const suggestedAddition = cleanBounded(raw.suggestedAddition, 4000);
    if (!validPages.has(pageId) || !changeSummary || !suggestedAddition || seenPages.has(pageId) || textbookUpdates.length >= maxUpdates) {
      rejectedCount += 1;
      continue;
    }
    const explicitBasis = dedupeStrings(raw.conceptIds ?? [], 8, 128).filter(id => conceptById.has(id));
    const conceptBasis = explicitBasis.length > 0
      ? explicitBasis
      : (validPages.get(pageId)?.conceptIds ?? []).filter(id => conceptById.has(id)).slice(0, 8);
    const pageUse = pageUseOf(pageId);
    seenPages.add(pageId);
    textbookUpdates.push({
      commandType: 'content.reviseTextbookPage', dedupKey: `maintenance-textbook:${context.currentDate}:${pageId}`,
      pageId, pageUse, basis: conceptBasis.length > 0 ? conceptBasis.map(useOf) : [pageUse],
      changeSummary, rationale: cleanBounded(raw.rationale, 500) || '依据已获准教材页与概念证据补充维护', suggestedAddition,
    });
  }

  const textbookCreations: PlannedTextbookCreation[] = [];
  const target = context.textbookTarget;
  if (target && !target.pageId) {
    for (const raw of proposal.suggestedTextbookPages ?? []) {
      const title = cleanBounded(raw.title, 240), basisText = cleanBounded(raw.basis, 500);
      const conceptIds = [...new Set((raw.conceptIds ?? []).map(id => cleanBounded(id, 128)).filter(Boolean))].sort();
      const validSubset = conceptIds.length >= 1 && conceptIds.every(id => target.conceptIds.includes(id))
        && (raw.sourceIds ?? []).every(id => target.sourceIds.includes(id));
      if (textbookCreations.length >= 1 || !title || (raw.mode !== 'full' && raw.mode !== 'cheatsheet') || !basisText || !validSubset) {
        rejectedCount += 1;
        continue;
      }
      const proposedSet = new Set(conceptIds);
      textbookCreations.push({
        dedupKey: `${target.goalId ?? 'no-goal'}:${conceptIds.join(',')}:${raw.mode}`, mode: raw.mode,
        title: target.title, conceptIds: target.conceptIds.filter(id => proposedSet.has(id)), target,
      });
    }
    if (!textbookCreations.length && bootstrapTarget) {
      const fallbackIds = [...new Set(bootstrapTarget.conceptIds)].sort();
      textbookCreations.push({
        dedupKey: `${bootstrapTarget.goalId ?? 'no-goal'}:${fallbackIds.join(',')}:full`, mode: 'full',
        title: bootstrapTarget.title, conceptIds: bootstrapTarget.conceptIds, target: bootstrapTarget,
      });
    }
  } else rejectedCount += (proposal.suggestedTextbookPages ?? []).length;

  const questionDrafts: PlannedQuestionDraft[] = [];
  const seenQuestions = new Set<string>();
  const maxDrafts = Math.min(2, Math.floor(cap(options.maxQuestionDrafts, 2)));
  const validDiffs = new Set(['foundation', 'standard', 'challenge']);
  for (const raw of proposal.suggestedQuestions ?? []) {
    const conceptId = cleanBounded(raw.conceptId, 128), concept = conceptById.get(conceptId);
    const prompt = cleanBounded(raw.prompt, 2400), answer = cleanBounded(raw.answer, 1600), explanation = cleanBounded(raw.explanation, 2400);
    const normalized = prompt.toLocaleLowerCase();
    const sig = `${conceptId}\0${normalized}`;
    const eligible = concept && (concept.errorStages.length > 0 || concept.masteryLevel === 'fragile' || concept.linkedQuestionCount === 0);
    if (!eligible || !prompt || !answer || !explanation || (raw.difficulty !== undefined && !validDiffs.has(raw.difficulty))
      || seenQuestions.has(sig) || questionDrafts.length >= maxDrafts) {
      rejectedCount += 1;
      continue;
    }
    seenQuestions.add(sig);
    let hash = 0;
    for (const ch of normalized) hash = (hash * 31 + ch.codePointAt(0)!) % 16777619;
    const slug = `${normalized.slice(0, 48).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'question'}-${hash.toString(36)}`;
    const errorStage = cleanBounded(raw.errorStage, 64);
    questionDrafts.push({
      dedupKey: `maintenance-question:${context.currentDate}:${conceptId}:${slug}`,
      conceptId, conceptUse: useOf(conceptId), prompt, answer, explanation,
      ...(raw.difficulty ? { difficulty: raw.difficulty } : {}), ...(errorStage ? { errorStage } : {}),
      rationale: cleanBounded(raw.rationale, 500) || '依据概念掌握与题目库存生成的维护练习',
    });
  }

  const shouldAct = edgeProposals.length > 0 || prepNote !== null || textbookUpdates.length > 0 || textbookCreations.length > 0 || questionDrafts.length > 0;
  return { shouldAct, rationale, edgeProposals, prepNote, textbookUpdates, textbookCreations, questionDrafts, rejectedCount };
}

export const YELLOW_PROPOSAL_TTL_MS = 14 * 86_400_000;
export const YELLOW_EXPANDED_LIMIT = 1;
export type YellowProposalInput = {
  readonly id: string; readonly title?: string; readonly priority?: number;
  readonly createdAtMs?: number | null; readonly kind?: string;
};
export type YellowProposalGuardState = {
  readonly nowMs: number; readonly suppressDiffs?: boolean; readonly campaignPhase?: string; readonly carePaused?: boolean;
};
export type YellowProposalBudget<T extends YellowProposalInput = YellowProposalInput> = {
  readonly expanded: readonly T[]; readonly dots: readonly T[]; readonly expired: readonly T[]; readonly suppressed: boolean;
};
const yellowAgeMs = (createdAtMs: number | null | undefined, nowMs: number): number => {
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs < 0) return 0;
  return Math.max(0, nowMs - createdAtMs);
};
export function budgetYellowProposals<T extends YellowProposalInput>(
  proposals: readonly T[],
  guardState: YellowProposalGuardState,
): YellowProposalBudget<T> {
  const silent = guardState.suppressDiffs === true || guardState.carePaused === true || guardState.campaignPhase === 'shield';
  if (silent) return { expanded: [], dots: [], expired: [], suppressed: true };
  const nowMs = Number.isFinite(guardState.nowMs) ? guardState.nowMs : 0;
  const fresh: T[] = [];
  const expired: T[] = [];
  for (const proposal of proposals) {
    if (!proposal || !proposal.id) continue;
    if (yellowAgeMs(proposal.createdAtMs, nowMs) > YELLOW_PROPOSAL_TTL_MS) expired.push(proposal);
    else fresh.push(proposal);
  }
  const ranked = [...fresh].sort(
    (a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) ||
      yellowAgeMs(a.createdAtMs, nowMs) - yellowAgeMs(b.createdAtMs, nowMs) ||
      a.id.localeCompare(b.id),
  );
  return {
    expanded: ranked.slice(0, YELLOW_EXPANDED_LIMIT),
    dots: ranked.slice(YELLOW_EXPANDED_LIMIT),
    expired,
    suppressed: false,
  };
}
