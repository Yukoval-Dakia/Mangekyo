import { examScopeTitle } from '@mangekyo/contracts';
import {
  fragmentPreview, fragmentTypes, learningMaterialIds, recentCapture, recentLearningFragments,
} from '@mangekyo/module-content/views/recent-fragment-homing';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  projectRecordFlow,
  type FlowGraphSnapshot, type RawFlowFact, type RecordFlowMasteryLevel, type RecordFlowView,
} from '@mangekyo/module-learner/views/record-flow';
import { asRecord, cleanBounded, trimmedStr } from './validation.ts';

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
  readonly beliefState?: 'observed' | 'prior_belief' | 'unknown';
  readonly independentCount?: number;
  readonly consumedQuestionCount?: number;
  readonly id: string; readonly title: string; readonly summary?: string; readonly masteryLevel: MaintenanceMasteryLevel; readonly attemptCount: number;
  readonly errorStages: readonly string[]; readonly linkedQuestionCount?: number;
};
export type MaintenanceConceptInput = MaintenanceContextConcept & { readonly rev?: number; readonly accessEpoch?: string; readonly updatedTick?: string };
export const MAINTENANCE_SNAPSHOT_BOUNDS = {
  initial: { concepts: 8, edges: 24 },
  reduced: { concepts: 3, edges: 6 },
} as const;
export type MaintenanceTextbookPageInput = {
  readonly id: string; readonly rev?: number; readonly accessEpoch?: string; readonly title: string;
  readonly excerpt?: string; readonly conceptIds: readonly string[]; readonly updatedTick?: string;
  readonly richKinds?: readonly ('formula' | 'table' | 'list' | 'citation' | 'mkx')[];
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
  readonly unattributedQuestionIds?: readonly string[];
  readonly suppressedDedupKeys?: readonly string[];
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
  readonly additionalEdgeKeys?: readonly string[];
  readonly recentSignals: readonly MaintenanceSignalInput[];
  readonly textbookPages?: readonly Pick<MaintenanceTextbookPageInput, 'id' | 'title' | 'excerpt' | 'conceptIds'>[];
  readonly orphanTextbookPages?: readonly Pick<
    MaintenanceTextbookPageInput,
    'id' | 'title' | 'excerpt' | 'conceptIds' | 'richKinds'
  >[];
  readonly unattributedQuestionIds?: readonly string[];
};
export type SuggestedTextbookPage = { readonly mode: 'full' | 'cheatsheet'; readonly title: string; readonly conceptIds: readonly string[]; readonly basis: string; readonly sourceIds: readonly string[] };
export type SuggestedMaintenanceEdge = { readonly fromId: string; readonly toId: string; readonly kind: MaintenanceEdgeKind; readonly rationale: string };
export type SuggestedPrepNote = { readonly title: string; readonly focusConceptIds: readonly string[]; readonly summary: string; readonly actionSteps: readonly string[] };
export type SuggestedTextbookUpdate = { readonly pageId: string; readonly conceptIds?: readonly string[]; readonly changeSummary: string; readonly rationale: string; readonly suggestedAddition?: string };
export type SuggestedMaintenanceQuestion = {
  readonly conceptId: string; readonly prompt: string; readonly answer: string; readonly explanation: string;
  readonly pythonCheck?: string; readonly completeness?: unknown;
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
  readonly forceProposal?: true;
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
  readonly recentQuestionConcepts?: ReadonlySet<string>;
  readonly suppressedKeys?: ReadonlySet<string>;
  readonly maxEdges?: number; readonly pageUses?: ReadonlyMap<string, MaintenanceConceptUse>;
  readonly maxTextbookUpdates?: number; readonly maxQuestionDrafts?: number;
};
export type TextbookLearningGoal = { id: string; rev: number; text: string };

const VALID_EDGE_KINDS = new Set<MaintenanceEdgeKind>(['prereq_of', 'related_to']);
function learningSnapshot(snap: FlowGraphSnapshot, nowMs: number): FlowGraphSnapshot {
  const allowed = learningMaterialIds(snap.factsById.values(), nowMs);
  const factsById = new Map(snap.factsById);
  for (const [id, fact] of factsById) if (fragmentTypes.includes(fact.type) && !allowed.has(id)) factsById.delete(id);
  return { ...snap, factsById };
}
const SIGNAL_PRIORITY: Readonly<Record<MaintenanceSignalKind, number>> = {
  misconception: 4, attempt: 3, material: 3, discussion: 2, concept: 1,
};

const toBigIntTick = (v: string | bigint | null | undefined): bigint =>
  typeof v === 'bigint' ? (v >= 0n ? v : 0n) : typeof v === 'string' && /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : 0n;
function advanceTick(current: bigint, tick: string | bigint | null | undefined) {
  const value = toBigIntTick(tick);
  return value > current ? value : current;
}
const cap = (v: number | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : fallback);
const nonNegInt = (v: number | undefined, fallback = 0) => Math.max(0, Math.floor(Number.isFinite(v) ? v! : fallback));
const isAssetKind = (fact: RawFlowFact | undefined, kind: string) =>
  (fact?.type === 'content.asset' || fact?.type === 'activity.workspaceEntry') && trimmedStr(asRecord(fact.data).kind) === kind;

function maintenanceEdge(data: Record<string, unknown>): MaintenanceEdgeInput | null {
  const endpointId = (end: unknown) => trimmedStr(asRecord(asRecord(end).sourceUse).id);
  const fromId = endpointId(data.from);
  const toId = endpointId(data.to);
  if (!fromId || !toId || fromId === toId) return null;
  return { fromId, toId, kind: trimmedStr(data.kind) || 'related_to' };
}

function dedupeStrings(values: readonly string[], maxItems: number, maxLen: number): string[] {
  const seen = new Set<string>();
  for (const raw of values) {
    const cleaned = cleanBounded(raw, maxLen);
    if (cleaned) seen.add(cleaned);
    if (seen.size >= maxItems) break;
  }
  return [...seen];
}

export type RichBlockKind = 'formula' | 'table' | 'list' | 'citation' | 'mkx';

export function extractRichBlockKinds(data: unknown): readonly RichBlockKind[] {
  const obj = asRecord(data);
  const kinds = new Set<RichBlockKind>();
  for (const raw of Array.isArray(obj.blocks) ? obj.blocks : []) {
    const body = asRecord(asRecord(raw).body);
    const kind = trimmedStr(body.kind);
    if (kind === 'formula' || cleanBounded(body.latex, 40)) kinds.add('formula');
    if (kind === 'table' || Array.isArray(body.rows)) kinds.add('table');
    if (kind === 'list' || Array.isArray(body.items)) kinds.add('list');
    if (
      kind === 'citation' || kind === 'quote' ||
      cleanBounded(body.quote, 40) || cleanBounded(body.citation, 40) ||
      asRecord(body.source).fact !== undefined || asRecord(body.target).fact !== undefined
    ) kinds.add('citation');
    if (kind === 'mkx' || cleanBounded(body.fallback, 40)) kinds.add('mkx');
  }
  return [...kinds];
}

function extractTextExcerpt(data: unknown, firstOnly = false): string | undefined {
  const obj = asRecord(data);
  const direct = firstOnly
    ? cleanBounded(obj.summary, 600)
    : cleanBounded(obj.summary, 600) || cleanBounded(obj.excerpt, 600) || cleanBounded(obj.text, 600);
  if (direct) return direct;
  const parts: string[] = [];
  for (const raw of Array.isArray(obj.blocks) ? obj.blocks : []) {
    const body = asRecord(asRecord(raw).body);
    const rows = !firstOnly && Array.isArray(body.rows)
      ? body.rows.map(r => (Array.isArray(r) ? r.map(c => cleanBounded(c, 120)).join(' ｜ ') : '')).join('；')
      : '';
    const items = !firstOnly && Array.isArray(body.items)
      ? body.items.map(i => cleanBounded(typeof i === 'string' ? i : asRecord(i).text, 160)).filter(Boolean).join('；')
      : '';
    const quote = !firstOnly
      ? cleanBounded(body.quote, 300) || cleanBounded(body.citation, 300) || cleanBounded(body.fallback, 300)
      : '';
    const part = cleanBounded(body.text, 600) ||
      (!firstOnly ? cleanBounded(body.latex, 600) || rows || items || quote : '');
    if (part) {
      if (firstOnly) return part;
      parts.push(part);
    }
  }
  return cleanBounded(parts.join('；'), 600) || undefined;
}

export function extractMaintenanceInputFromFlow(
  snap: FlowGraphSnapshot,
  meta: Pick<MaintenanceBuildInput, 'currentDate' | 'nowMs' | 'carePaused' | 'lastRunAtMs' | 'lastRunTick'> & {
    readonly accessEpochs?: ReadonlyMap<string, string>;
    readonly questionInventory?: ReadonlyMap<string, { linkedQuestionCount: number; consumedQuestionCount: number }>;
    readonly misconceptionStages?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly misconceptionTick?: string;
  },
): MaintenanceBuildInput {
  snap = learningSnapshot(snap, meta.nowMs);
  const concepts: MaintenanceConceptInput[] = [];
  const edges: MaintenanceEdgeInput[] = [];
  const recentSignals: MaintenanceSignalInput[] = [];
  const textbookPages: MaintenanceTextbookPageInput[] = [];
  let maxTick = toBigIntTick(meta.misconceptionTick);

  function revisionOf({ id, rev }: RawFlowFact) {
    const accessEpoch = meta.accessEpochs?.get(id);
    return { id, rev, ...(accessEpoch ? { accessEpoch } : {}) };
  }

  function addTextSignal({ id, createdTick: tick }: RawFlowFact, kind: MaintenanceSignalKind, title: string, excerpt: string) {
    if (title && excerpt) recentSignals.push({ id, kind, title, excerpt, tick });
  }

  function textbookPage(fact: RawFlowFact, title: string): MaintenanceTextbookPageInput {
    const conceptIds = new Set<string>();
    for (const link of snap.neighborsById.get(fact.id) ?? []) {
      if (link.relation !== 'explains' || link.direction !== 'out' || !link.edgeFactId ||
          !snap.factsById.has(link.edgeFactId)) continue;
      const target = snap.factsById.get(link.targetId);
      if (target && isAssetKind(target, 'concept')) conceptIds.add(target.id);
    }
    const excerpt = extractTextExcerpt(fact.data);
    const richKinds = extractRichBlockKinds(fact.data);
    return {
      ...revisionOf(fact), title, ...(excerpt ? { excerpt } : {}),
      ...(richKinds.length ? { richKinds } : {}),
      conceptIds: [...conceptIds], updatedTick: fact.createdTick,
    };
  }

  function collectConcept(fact: RawFlowFact, flow: RecordFlowView) {
    const { title } = flow.identity;
    const summary = extractTextExcerpt(fact.data, true) ?? cleanBounded(asRecord(fact.data).body, 600);
    const stages = [...flow.misconceptions, ...flow.attempts].map(item => item.errorStage ?? '');
    const stock = meta.questionInventory?.get(fact.id);
    const signals = [
      ...flow.attempts.map(a => a.attemptId), ...flow.misconceptions.map(m => m.id), ...flow.discussions.map(d => d.turnId),
    ];
    let updated = toBigIntTick(fact.createdTick);
    for (const id of signals) updated = advanceTick(updated, snap.factsById.get(id)?.createdTick);
    concepts.push({
      ...revisionOf(fact), title, ...(summary ? { summary } : {}),
      masteryLevel: flow.mastery.level, attemptCount: flow.attempts.length,
      beliefState: flow.mastery.beliefState ?? 'unknown',
      ...(flow.mastery.independentCount !== undefined ? { independentCount: flow.mastery.independentCount } : {}),
      errorStages: dedupeStrings([...(meta.misconceptionStages?.get(fact.id) ?? []), ...stages], 8, 48),
      linkedQuestionCount: stock?.linkedQuestionCount ?? 0, consumedQuestionCount: stock?.consumedQuestionCount ?? 0,
      updatedTick: updated.toString(),
    });
    if (flow.graphNeighbors.length === 0) {
      const excerpt = summary ? `孤立概念：${summary}` : '尚未建立知识关系边的孤立概念';
      recentSignals.push({ id: fact.id, kind: 'concept', title, excerpt, tick: updated.toString() });
    }
  }

  function attemptSignal(id: string, tick: string, data: Record<string, unknown>): MaintenanceSignalInput {
    const paperId = trimmedStr(data.paperId);
    const paper = paperId ? snap.factsById.get(paperId) : undefined;
    const title = cleanBounded(asRecord(paper?.data).title, 80) || '练习卷';
    const wrongCount = (Array.isArray(data.feedback) ? data.feedback : []).filter(item => {
      const row = asRecord(item);
      const itemId = trimmedStr(row.questionId) || trimmedStr(row.itemId);
      const result = (itemId ? trimmedStr(snap.assessmentsByKey.get(`${id}:${itemId}`)?.verdict) : '') || trimmedStr(row.result);
      return result === 'incorrect' || result === 'partial';
    }).length;
    const excerpt = wrongCount > 0 ? `近期提交作答，发现 ${wrongCount} 道待复盘/错题` : '近期提交作答记录';
    return { id, kind: 'attempt', title, excerpt, tick };
  }

  for (const fact of snap.factsById.values()) {
    const { id, createdTick: tick } = fact;
    const data = asRecord(fact.data);
    if (fragmentTypes.includes(fact.type)) {
      if (fact.type === 'activity.intakeDocument') continue;
      const preview = fragmentPreview(data);
      const excerpt = extractTextExcerpt(data) ?? cleanBounded(preview.text, 240);
      addTextSignal(fact, 'material', cleanBounded(preview.title, 120), excerpt);
    } else if (fact.type === 'content.knowledgeEdge') {
      const edge = maintenanceEdge(data);
      if (edge) edges.push(edge);
      continue;
    } else if (fact.type === 'content.textbookPage') {
      if (snap.feedbackByTurnId.get(id)?.isCrisis || data.archived) continue;
      const title = cleanBounded(data.title, 160);
      if (title) textbookPages.push(textbookPage(fact, title));
    } else if (isAssetKind(fact, 'concept')) {
      const flow = projectRecordFlow(id, snap);
      if (!flow) continue;
      collectConcept(fact, flow);
    } else if (fact.type === 'activity.workbookAttempt') {
      recentSignals.push(attemptSignal(id, tick, data));
    } else if (fact.type === 'companion.memoryAssertion') {
      addTextSignal(fact, 'misconception', '错因断言', cleanBounded(data.text, 200));
    } else if (fact.type === 'activity.studyTurn') {
      const fb = snap.feedbackByTurnId.get(id);
      if (fb?.isCrisis) continue;
      const answer = cleanBounded(data.answer, 160);
      addTextSignal(fact, 'discussion', answer || '同伴对话', cleanBounded(fb?.message || answer, 200));
    } else if (fact.type !== 'activity.studyGoal') continue;
    maxTick = advanceTick(maxTick, tick);
  }

  return {
    currentDate: meta.currentDate, nowMs: meta.nowMs,
    ...(meta.carePaused !== undefined ? { carePaused: meta.carePaused } : {}),
    ...(meta.lastRunAtMs !== undefined ? { lastRunAtMs: meta.lastRunAtMs } : {}),
    ...(meta.lastRunTick !== undefined ? { lastRunTick: meta.lastRunTick } : {}),
    latestSignalTick: maxTick.toString(), concepts, edges, recentSignals, textbookPages,
  };
}

export function textbookMaintenanceTopics(input: MaintenanceBuildInput, _goal?: TextbookLearningGoal) {
  const rank = (c: MaintenanceConceptInput) => Number(c.masteryLevel === 'unknown' || c.masteryLevel === 'fragile');
  return [...input.concepts].sort(
    (l, r) =>
      rank(r) - rank(l) || compareTick(l.updatedTick, r.updatedTick) || r.errorStages.length - l.errorStages.length ||
      l.attemptCount - r.attemptCount || (r.linkedQuestionCount ?? 0) - (l.linkedQuestionCount ?? 0) || l.id.localeCompare(r.id),
  );
}

function textbookDiscipline(snap: FlowGraphSnapshot, id: string) {
  const data = asRecord(snap.factsById.get(id)?.data);
  const links = [...(snap.upstreamById.get(id) ?? []), ...(snap.neighborsById.get(id) ?? [])];
  const disciplines = new Set(links.map(link => link.targetId).filter(key => isAssetKind(snap.factsById.get(key), 'discipline')));
  if (disciplines.size > 1) return null;
  const key = [...disciplines][0] || trimmedStr(data.disciplineId);
  const node = snap.factsById.get(key);
  const title = isAssetKind(node, 'discipline') ? trimmedStr(asRecord(node?.data).title) : '';
  const label = title || extractDiscipline(data) || key;
  return { key, subject: examScopeTitle(label).toLowerCase() };
}

function bootstrapScope(snap: FlowGraphSnapshot, first: string, concepts: readonly MaintenanceConceptInput[], sources: string[]) {
  const scope = textbookDiscipline(snap, first);
  const matches = (id: string, source: boolean) => {
    const other = textbookDiscipline(snap, id);
    if (!other || !scope) return false;
    // 直接关联的错题、材料常无学科标注。若有明确标注，仍须与主概念一致。
    if (source && !other.subject) return true;
    // 两个确定的学科节点不能仅凭同名合并。无学科标注的旧概念仍可彼此配对。
    return scope.key && other.key ? scope.key === other.key : scope.subject === other.subject;
  };
  const peer = concepts.find(({ id }) => id !== first && matches(id, false));
  return {
    conceptIds: peer ? [first, peer.id] : [first],
    sourceIds: [...new Set(sources)].filter(id => matches(id, true)).slice(0, 6),
  };
}

export function chooseTextbookMaintenanceTarget(
  snap: FlowGraphSnapshot,
  input: MaintenanceBuildInput,
  empty: boolean,
  goal?: TextbookLearningGoal,
  stickyIds: ReadonlySet<string> = new Set(),
): TextbookMaintenanceTarget | undefined {
  snap = learningSnapshot(snap, input.nowMs);
  const recent = recentLearningFragments(snap.factsById, input.nowMs);
  const bySource = new Map<string, typeof recent[number]>();
  for (const fragment of recent) {
    bySource.set(fragment.item.id, fragment);
    if (fragment.documentId) bySource.set(fragment.documentId, fragment);
  }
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
    const associated = new Set((flow?.provenance ?? []).map(i => i.id));
    for (const link of snap.neighborsById.get(concept.id) ?? []) associated.add(link.targetId);
    const pages = input.textbookPages?.filter(p => p.conceptIds.includes(concept.id)) ?? [];
    const draft = pages.find(p => !stickyIds.has(p.id) && asRecord(snap.factsById.get(p.id)?.data).sticky !== true);
    const absorbed = new Set(pages.flatMap(page => {
      const basis = asRecord(snap.factsById.get(page.id)?.data).basis;
      return Array.isArray(basis) ? basis.map(ref => asRecord(ref).id) : [];
    }));
    const discipline = extractDiscipline(snap.factsById.get(concept.id)?.data);
    const freshIds = new Set<string>(), older: string[] = [];
    for (const id of associated) {
      const fact = snap.factsById.get(id);
      if (!fact || !fragmentTypes.includes(fact.type) || absorbed.has(id)) continue;
      const fragment = bySource.get(id);
      if (fragment) {
        if (absorbed.has(fragment.item.id) || (fragment.documentId && absorbed.has(fragment.documentId))) continue;
        if (discipline && fragment.discipline && discipline !== fragment.discipline) continue;
        freshIds.add(fragment.item.id);
      } else if (fact.type !== 'activity.intakeDocument' && !recentCapture(fact.data, input.nowMs)) older.push(id);
    }
    const fresh = [...freshIds];
    // 自留页不接收归巢修订。没有新碎片时，保留原有的黄灯待审提议流程。
    const pageId = draft?.id ?? (fresh.length ? undefined : pages[0]?.id);
    const materials = [...fresh, ...older];
    const independentCount = new Set([...wrongAttempts.map(a => `paper:${a.paperId}`), ...materials]).size;
    return { concept, mistakes, materials, fresh, independentCount, pageId, protectedOnly: pages.length > 0 && !pageId };
  });
  if (empty && goal && concepts[0]) {
    const first = conceptSources[0]!;
    if (concepts[1] || first.independentCount >= 2) {
      return {
        title: first.concept.title,
        ...bootstrapScope(snap, first.concept.id, concepts, [...first.fresh, ...first.mistakes, ...first.materials]),
        goalId: goal.id, goalRevision: goal.rev, reason: 'goal',
      };
    }
  }
  for (const reason of ['mistakes', 'material'] as const) {
    for (const { concept, mistakes, materials, fresh, pageId, protectedOnly } of conceptSources) {
      if (protectedOnly) continue;
      const evidence = reason === 'mistakes' ? mistakes : materials;
      if (!evidence.some(isNew) && !(reason === 'material' && pageId && fresh.length)) continue;
      return {
        title: concept.title, conceptIds: [concept.id], sourceIds: [...new Set([...fresh, ...evidence])].slice(0, 6), reason,
        ...(goal ? { goalId: goal.id, goalRevision: goal.rev } : {}),
        ...(pageId ? { pageId } : {}),
      };
    }
  }
  return undefined;
}

type BasisInput = Pick<MaintenanceBuildInput, 'textbookTarget' | 'concepts' | 'textbookPages' | 'latestSignalTick' | 'recentSignals'>;
function maintenanceBasis(input: BasisInput) {
  const goalPart = input.textbookTarget?.goalId ? `${input.textbookTarget.goalId}@${input.textbookTarget.goalRevision ?? 0}` : 'none';
  const partOf = (list: readonly { readonly id: string; readonly rev?: number }[]) =>
    list
      .map(x => `${cleanBounded(x.id, 128)}@${x.rev ?? 0}`)
      .filter(p => !p.startsWith('@'))
      .sort()
      .join(',');
  let signalTick = 0n;
  let untimed = false;
  for (const { tick } of input.recentSignals) {
    if (tick === undefined) untimed = true;
    else signalTick = advanceTick(signalTick, tick);
  }
  const maxTick = advanceTick(signalTick, input.latestSignalTick);
  const observations = input.concepts
    .filter(c => c.beliefState && c.beliefState !== 'unknown')
    .map(c => [c.id, c.beliefState, c.masteryLevel, c.independentCount ?? null])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
  const canonical = `g:${goalPart}|c:${partOf(input.concepts)}|p:${partOf(input.textbookPages ?? [])}|t:${maxTick}`
    + (observations.length ? `|o:${JSON.stringify(observations)}` : '');
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  const basisDigest = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return { basisDigest, maxTick, signalTick, untimed };
}

export function computeMaintenanceBasisDigest(input: BasisInput): string {
  return maintenanceBasis(input).basisDigest;
}

type CircuitInput = BasisInput & Pick<MaintenanceBuildInput, 'lastBasisDigest' | 'zeroOutputStreak'>;
const tripped = (input: CircuitInput) => nonNegInt(input.zeroOutputStreak) >= CIRCUIT_BREAKER_STRIKES;

export function isMaintenanceCircuitOpen(input: CircuitInput): boolean {
  return tripped(input) && Boolean(input.lastBasisDigest) && computeMaintenanceBasisDigest(input) === input.lastBasisDigest;
}

const needsReview = (c: MaintenanceContextConcept) => c.masteryLevel === 'fragile' || c.errorStages.length > 0;
const edgeKey = ({ fromId, toId, kind }: MaintenanceEdgeInput) => kind === 'related_to' && fromId > toId
  ? `${toId}\0${fromId}\0${kind}` : `${fromId}\0${toId}\0${kind}`;

function admitEdge<K extends string>(
  raw: MaintenanceEdgeInput, kind: K, concepts: ReadonlyMap<string, MaintenanceContextConcept>, seen: Set<string>,
) {
  const fromId = cleanBounded(raw.fromId, 128), toId = cleanBounded(raw.toId, 128);
  if (!kind || !fromId || !toId || fromId === toId || !concepts.has(fromId) || !concepts.has(toId)) return null;
  const edge = { fromId, toId, kind };
  const key = edgeKey(edge);
  if (seen.has(key)) return null;
  seen.add(key);
  return edge;
}

function maintenanceGraph(input: MaintenanceBuildInput) {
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
  const connected = new Set<string>();
  const validEdges: MaintenanceEdgeInput[] = [];
  const seenEdges = new Set<string>();
  for (const raw of input.edges) {
    const edge = admitEdge(raw, cleanBounded(raw.kind, 64), conceptMap, seenEdges);
    if (!edge) continue;
    validEdges.push(edge);
    connected.add(edge.fromId).add(edge.toId);
  }
  const allPages = (input.textbookPages ?? [])
    .map(p => ({
      id: cleanBounded(p.id, 128),
      title: cleanBounded(p.title, 160),
      excerpt: cleanBounded(p.excerpt, 600),
      conceptIds: dedupeStrings(p.conceptIds ?? [], 24, 128).filter(id => conceptMap.has(id)),
      ...(p.richKinds?.length ? { richKinds: p.richKinds } : {}),
      updatedTick: p.updatedTick,
    }))
    .filter(p => p.id && p.title);
  const normalizedPages = allPages.filter(p => p.conceptIds.length > 0);
  const orphanPages = allPages.filter(p => p.conceptIds.length === 0);
  return { conceptMap, allConcepts: [...conceptMap.values()], connected, validEdges, normalizedPages, orphanPages };
}

const runLimit = (value: number | undefined, fallback: number) => Math.max(1, nonNegInt(value, fallback));

function maintenanceWindows(input: MaintenanceBuildInput, options: MaintenanceContextOptions, sameBasis: boolean) {
  const minIntervalMs = cap(options.minIntervalMs, DEFAULT_MAINTENANCE_MIN_INTERVAL_MS);
  const rawIdle = cap(options.idleCooldownMs, DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS);
  const baseIdle = options.force
    ? Math.max(minIntervalMs, rawIdle)
    : Math.max(DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS, minIntervalMs, rawIdle);
  const maxIdle = Math.max(baseIdle, cap(options.idleMaxCooldownMs, IDLE_MAX_COOLDOWN_MS));
  const consecutiveIdle = nonNegInt(input.consecutiveIdleRuns, input.lastTrigger === 'idle_cruise' ? 1 : 0);
  const idleCooldownMs = Math.min(maxIdle, baseIdle * 2 ** Math.min(consecutiveIdle, 6));
  const elapsedMs = input.lastRunAtMs == null ? Number.POSITIVE_INFINITY : Math.max(0, input.nowMs - input.lastRunAtMs);
  const streak = !options.force && sameBasis ? nonNegInt(input.zeroOutputStreak) : 0;
  const failureCooldown = !options.force && sameBasis && input.lastFailureCode
    ? Math.min(maxIdle, FAILURE_BASE_COOLDOWN_MS * 2 ** Math.min(Math.max(0, streak - 1), 5))
    : 0;
  const interval = minIntervalMs * 2 ** Math.min(streak, CIRCUIT_BREAKER_STRIKES - 1);
  return {
    ready: elapsedMs >= Math.max(interval, failureCooldown),
    idleReady: elapsedMs >= Math.max(idleCooldownMs, failureCooldown) &&
      nonNegInt(input.idleRunsToday) < runLimit(options.maxIdleRunsPerDay, MAX_IDLE_RUNS_PER_DAY) &&
      consecutiveIdle < runLimit(options.maxConsecutiveIdleRuns, MAX_CONSECUTIVE_IDLE_RUNS),
  };
}

function maintenanceTrigger(
  input: MaintenanceBuildInput, options: MaintenanceContextOptions,
  { allConcepts, connected, normalizedPages, orphanPages }: ReturnType<typeof maintenanceGraph>,
  { basisDigest, maxTick, signalTick, untimed }: ReturnType<typeof maintenanceBasis>,
): MaintenanceTrigger | null {
  const sameBasis = basisDigest === input.lastBasisDigest;
  if (!options.force && sameBasis && tripped(input)) return null;
  const { ready, idleReady } = maintenanceWindows(input, options, sameBasis);
  const bootstrap = input.eventTrigger === 'goal_established' &&
    !(sameBasis && (nonNegInt(input.zeroOutputStreak) > 0 || input.lastFailureCode));
  if (input.textbookTarget?.reason === 'goal' && (bootstrap || ready)) return 'empty_textbook_bootstrap';

  const isolated = allConcepts.length - connected.size;
  const weak = allConcepts.some(needsReview);
  const hasOrphans = orphanPages.length > 0 || (input.unattributedQuestionIds?.length ?? 0) > 0;
  const last = toBigIntTick(input.lastRunTick);
  const newSignal = maxTick > last && (
    isolated > 0 || weak || hasOrphans || untimed || signalTick > last ||
    normalizedPages.some(p => p.updatedTick === undefined || toBigIntTick(p.updatedTick) > last) ||
    orphanPages.some(p => p.updatedTick === undefined || toBigIntTick(p.updatedTick) > last)
  );
  if ((newSignal || (input.textbookTarget && !sameBasis)) && (ready || (input.eventTrigger && !sameBasis))) return 'new_signal';
  return (idleReady && (isolated >= 2 || weak || hasOrphans)) || options.force === true ? 'idle_cruise' : null;
}

function compareTick(a: string | undefined, b: string | undefined) {
  const diff = toBigIntTick(b) - toBigIntTick(a);
  return diff > 0n ? 1 : diff < 0n ? -1 : 0;
}

function selectConcepts(
  { allConcepts, conceptMap, validEdges }: ReturnType<typeof maintenanceGraph>, input: MaintenanceBuildInput, maxConcepts: number,
) {
  const selected = new Set<MaintenanceConceptInput>();
  const include = (id: string) => {
    const concept = conceptMap.get(id);
    if (concept && selected.size < maxConcepts) selected.add(concept);
  };
  const round = Math.max(nonNegInt(input.runsToday), nonNegInt(input.consecutiveIdleRuns), nonNegInt(input.zeroOutputStreak));
  const last = toBigIntTick(input.lastRunTick);
  const activity = new Map(allConcepts.map(c => [c.id, toBigIntTick(c.updatedTick)]));
  for (const signal of input.recentSignals) {
    if (signal.kind === 'concept' && activity.has(signal.id))
      activity.set(signal.id, advanceTick(activity.get(signal.id)!, signal.tick));
  }
  const fresh = allConcepts.sort((a, b) => {
    const diff = activity.get(b.id)! - activity.get(a.id)!;
    return diff === 0n ? a.id.localeCompare(b.id) : diff > 0n ? 1 : -1;
  });
  const recent = new Set(fresh.filter(c => activity.get(c.id)! > last).map(c => c.id));
  const weak = fresh.filter(needsReview);
  const edges = validEdges.sort((a, b) =>
    Number(recent.has(b.fromId) || recent.has(b.toId)) - Number(recent.has(a.fromId) || recent.has(a.toId)) ||
    edgeKey(a).localeCompare(edgeKey(b)));
  // 技能还会缩至 8 或 3 席。把第一对连通端点放在前缀内，定向备课仍优先于通用窗口。
  for (const id of input.textbookTarget?.conceptIds ?? []) include(id);
  if (maxConcepts !== 2 && fresh[0] && recent.has(fresh[0].id)) include(fresh[0].id);
  const pairs = Math.max(1, Math.floor(maxConcepts / 4));
  for (let i = 0; i < Math.min(pairs, edges.length); i++) {
    const edge = edges[(round * pairs + i) % edges.length]!;
    if (selected.size + Number(!selected.has(conceptMap.get(edge.fromId)!)) +
        Number(!selected.has(conceptMap.get(edge.toId)!)) > maxConcepts) continue;
    include(edge.fromId);
    include(edge.toId);
    if (i === 0) {
      if (weak.length) include(weak[round % weak.length]!.id);
      include(fresh[round % fresh.length]!.id);
    }
  }
  for (let i = 0; i < fresh.length && selected.size < maxConcepts; i++) {
    if (i < weak.length) include(weak[(round + i) % weak.length]!.id);
    include(fresh[(round + i) % fresh.length]!.id);
  }
  return [...selected]
    .map(c => ({
      id: c.id, title: c.title, ...(c.summary ? { summary: c.summary } : {}),
      masteryLevel: c.masteryLevel, attemptCount: c.attemptCount, errorStages: c.errorStages,
      ...(c.beliefState && { beliefState: c.beliefState }),
      ...(c.independentCount !== undefined && { independentCount: c.independentCount }),
      ...(c.consumedQuestionCount !== undefined && { consumedQuestionCount: c.consumedQuestionCount }),
      ...(c.linkedQuestionCount !== undefined ? { linkedQuestionCount: Math.max(0, Math.floor(c.linkedQuestionCount)) } : {}),
    }));
}

function selectSignals(input: MaintenanceBuildInput, maxSignals: number) {
  const seenSig = new Set<string>();
  const normSignals: MaintenanceSignalInput[] = [];
  for (const raw of input.recentSignals) {
    const id = cleanBounded(raw.id, 128), title = cleanBounded(raw.title, 120), excerpt = cleanBounded(raw.excerpt, 240);
    const key = `${raw.kind}:${id}`;
    if (!id || (!title && !excerpt) || seenSig.has(key)) continue;
    seenSig.add(key);
    normSignals.push({
      id, kind: raw.kind, title: title || excerpt.slice(0, 48), excerpt: excerpt || title, ...(raw.tick ? { tick: raw.tick } : {}),
    });
  }
  const preferred = new Set(input.textbookTarget?.sourceIds);
  return normSignals
    .sort(
      (a, b) =>
        Number(preferred.has(b.id)) - Number(preferred.has(a.id)) ||
        compareTick(a.tick, b.tick) ||
        (SIGNAL_PRIORITY[b.kind] ?? 0) - (SIGNAL_PRIORITY[a.kind] ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, maxSignals)
    .map(({ id, kind, title, excerpt }) => ({ id, kind, title, excerpt }));
}

export function buildMaintenanceContext(input: MaintenanceBuildInput, options: MaintenanceContextOptions = {}): MaintenanceContext | null {
  if (input.carePaused === true) return null;
  if (!options.force && nonNegInt(input.runsToday) >= runLimit(options.maxRunsPerDay, MAX_RUNS_PER_DAY)) return null;
  const graph = maintenanceGraph(input);
  if (!graph.allConcepts.length) return null;
  const basis = maintenanceBasis(input);
  const trigger = maintenanceTrigger(input, options, graph, basis);
  if (!trigger) return null;

  const { validEdges, normalizedPages, orphanPages } = graph;
  const maxConcepts = Math.max(1, Math.min(32, nonNegInt(options.maxConcepts, MAX_CONCEPTS)));
  const maxSignals = Math.max(1, Math.min(20, cap(options.maxSignals, MAX_SIGNALS)));
  const bootstrap = trigger === 'empty_textbook_bootstrap' ? input.textbookTarget : undefined;
  const selectedConcepts = selectConcepts(graph, input, maxConcepts)
    .filter(c => !bootstrap || bootstrap.conceptIds.includes(c.id));
  const selectedIds = new Set(selectedConcepts.map(c => c.id));
  const rank = new Map(selectedConcepts.map((c, i) => [c.id, i]));
  const priority = (e: MaintenanceEdgeInput) => Math.max(rank.get(e.fromId)!, rank.get(e.toId)!);
  const existing = validEdges.filter(e => selectedIds.has(e.fromId) && selectedIds.has(e.toId))
    .sort((a, b) => priority(a) - priority(b));
  const selectedEdges = existing.slice(0, 64);
  const targetPage = input.textbookTarget?.pageId;
  const pageRank = (p: typeof normalizedPages[number]) => Math.min(...p.conceptIds.map(id => rank.get(id) ?? maxConcepts));
  const ordered = normalizedPages.sort((a, b) => Number(b.id === targetPage) - Number(a.id === targetPage) ||
    pageRank(a) - pageRank(b) || compareTick(a.updatedTick, b.updatedTick));
  const textbookPages = ordered.slice(0, 12).map(({ id, title, excerpt, conceptIds }) => ({
    id, title, ...(excerpt ? { excerpt } : {}), conceptIds,
  }));
  const orphanTextbookPages = orphanPages.sort((a, b) => compareTick(a.updatedTick, b.updatedTick))
    .slice(0, 8).map(({ id, title, excerpt, conceptIds, richKinds }) => ({
    id, title, ...(excerpt ? { excerpt } : {}), conceptIds, ...(richKinds?.length ? { richKinds } : {}),
  }));
  const unattributedQuestionIds = dedupeStrings(input.unattributedQuestionIds ?? [], 16, 128);
  return {
    currentDate: cleanBounded(input.currentDate, 32) || '1970-01-01',
    trigger, basisDigest: basis.basisDigest,
    ...(input.eventTrigger ? { eventTrigger: input.eventTrigger } : {}),
    ...(input.textbookTarget ? { textbookTarget: input.textbookTarget } : {}),
    concepts: selectedConcepts, edges: selectedEdges,
    ...(existing.length > 64 && { additionalEdgeKeys: existing.slice(64).map(edgeKey) }),
    recentSignals: selectSignals(input, maxSignals).filter(s => !bootstrap || bootstrap.sourceIds.includes(s.id)),
    ...(textbookPages.length ? { textbookPages } : {}),
    ...(orphanTextbookPages.length ? { orphanTextbookPages } : {}),
    ...(unattributedQuestionIds.length ? { unattributedQuestionIds } : {}),
  };
}

function textbookCreation(
  target: TextbookMaintenanceTarget, mode: SuggestedTextbookPage['mode'], conceptIds = target.conceptIds,
): PlannedTextbookCreation {
  const key = [...new Set(conceptIds)].sort().join(',');
  return { dedupKey: `${target.goalId ?? 'no-goal'}:${key}:${mode}`, mode, title: target.title, conceptIds, target };
}

// 最多六题。已有库存时，至少消费过一道，且不能积压两道未做题。
function needsQuestion(c: MaintenanceContextConcept, recent?: ReadonlySet<string>) {
  if (recent?.has(c.id)) return false;
  const count = c.linkedQuestionCount ?? 0;
  const used = c.consumedQuestionCount ?? 0;
  if (count >= 6 || (count > 0 && (!used || count - used >= 2))) return false;
  return needsReview(c) || c.linkedQuestionCount === 0;
}

export function planMaintenanceActions(
  proposal: MaintenanceProposal,
  context: MaintenanceContext,
  options: PlanMaintenanceOptions = {},
): MaintenanceActionPlan {
  const rationale = cleanBounded(proposal.rationale, 500);
  const target = context.textbookTarget?.pageId ? undefined : context.textbookTarget;
  const bootstrap = target && context.trigger === 'empty_textbook_bootstrap' && target.conceptIds.length > 0;
  const explicit = proposal.shouldAct || bootstrap ? proposal : undefined;

  const conceptById = new Map(context.concepts.map(c => [c.id, c]));
  const useOf = (id: string): MaintenanceConceptUse => options.conceptUses?.get(id) ?? { id, rev: 1, accessEpoch: '0' };
  let rejectedCount = 0;

  function collect<T, R>(items: readonly T[] | undefined, budget: number, plan: (raw: T) => R | null): R[] {
    const accepted: R[] = [];
    for (const raw of items ?? []) {
      if (accepted.length >= budget) break;
      const action = plan(raw);
      if (action !== null) accepted.push(action);
    }
    rejectedCount += (items?.length ?? 0) - accepted.length;
    return accepted;
  }

  const seenEdges = new Set([...context.edges.map(edgeKey), ...(context.additionalEdgeKeys ?? [])]);
  const suppressed = options.suppressedKeys;
  const maxEdges = Math.min(MAX_EDGE_PROPOSALS, cap(options.maxEdges, MAX_EDGE_PROPOSALS));
  const edgeProposals = collect(explicit?.suggestedEdges, maxEdges, (raw): PlannedKnowledgeEdgeProposal | null => {
    if (!VALID_EDGE_KINDS.has(raw.kind)) return null;
    const edge = admitEdge(raw, raw.kind, conceptById, seenEdges);
    if (!edge) return null;
    const { fromId, toId, kind } = edge;
    const dedupKey = `maintenance-edge:${fromId}:${toId}:${kind}`;
    if (suppressed?.has(dedupKey)) return null;
    const fromUse = useOf(fromId), toUse = useOf(toId);
    const edgeRationale = cleanBounded(raw.rationale, 320) || '后台知识图谱巡航建议关系';
    return {
      commandType: 'content.createKnowledgeEdge', dedupKey,
      fromId, toId, kind, rationale: edgeRationale,
      payload: {
        purpose: options.purpose ?? 'teaching',
        edge: {
          kind, scope: edgeRationale,
          from: { kind: 'concept', sourceUse: fromUse }, to: { kind: 'concept', sourceUse: toUse },
          sourceUses: [fromUse, toUse],
        },
      },
    };
  });

  function planNote(raw: SuggestedPrepNote): PlannedPrepNote | null {
    const focus = new Set<string>();
    for (const value of raw.focusConceptIds ?? []) {
      const id = cleanBounded(value, 128);
      if (!id || !conceptById.has(id)) rejectedCount += 1;
      else if (focus.size < 6) focus.add(id);
    }
    const title = cleanBounded(raw.title, 120), summary = cleanBounded(raw.summary, 600);
    if (!focus.size || !title || !summary) return null;
    const sortedFocus = [...focus].sort((a, b) => a.localeCompare(b));
    return {
      dedupKey: `maintenance-prep:${context.currentDate}:${sortedFocus.join(',')}`, title,
      focusConceptIds: sortedFocus, basis: sortedFocus.map(useOf), summary,
      actionSteps: dedupeStrings(raw.actionSteps ?? [], 6, 200),
    };
  }
  const prepNote = explicit?.suggestedPrepNote ? planNote(explicit.suggestedPrepNote) : null;
  if (explicit?.suggestedPrepNote && !prepNote) rejectedCount += 1;

  const validPages = new Map([
    ...(context.textbookPages ?? []),
    ...(context.orphanTextbookPages ?? []),
  ].map(p => [p.id, p]));
  const maxUpdates = Math.min(1, nonNegInt(options.maxTextbookUpdates, 1));
  function planUpdate(raw: SuggestedTextbookUpdate): PlannedTextbookUpdate | null {
    const pageId = cleanBounded(raw.pageId, 128), changeSummary = cleanBounded(raw.changeSummary, 600);
    const suggestedAddition = cleanBounded(raw.suggestedAddition, 4000);
    const page = validPages.get(pageId);
    if (!page || !changeSummary) return null;
    const pageUse = options.pageUses?.get(pageId) ?? useOf(pageId);
    const dedupKey = `maintenance-textbook:${context.currentDate}:${pageId}`;
    const revKey = `textbook-update:${pageId}@${pageUse.rev}`;
    if (suppressed?.has(dedupKey) || suppressed?.has(revKey)) return null;
    const reason = cleanBounded(raw.rationale, 500) || rationale;
    const explicitBasis = dedupeStrings(raw.conceptIds ?? [], 8, 128).filter(id => conceptById.has(id));
    const conceptBasis = explicitBasis.length
      ? explicitBasis
      : (page.conceptIds ?? []).filter(id => conceptById.has(id)).slice(0, 8);
    return {
      commandType: 'content.reviseTextbookPage', dedupKey,
      pageId, pageUse, basis: conceptBasis.length > 0 ? conceptBasis.map(useOf) : [pageUse],
      changeSummary, rationale: reason || '依据已获准教材页与概念证据补充维护',
      suggestedAddition: suggestedAddition || [changeSummary, reason].filter(Boolean).join(' '),
      ...(!suggestedAddition && { forceProposal: true }),
    };
  }
  const complete = (raw: SuggestedTextbookUpdate) => Number(Boolean(cleanBounded(raw.suggestedAddition, 4000)));
  const updates = explicit?.suggestedTextbookUpdates?.toSorted((a, b) => complete(b) - complete(a));
  const textbookUpdates = collect(updates, maxUpdates, planUpdate);

  const textbookCreations = collect(explicit?.suggestedTextbookPages, 1, raw => {
    if (!target || (raw.mode !== 'full' && raw.mode !== 'cheatsheet')) return null;
    if (!cleanBounded(raw.title, 240) || !cleanBounded(raw.basis, 500)) return null;
    const ids = new Set((raw.conceptIds ?? []).map(id => cleanBounded(id, 128)).filter(Boolean));
    if (!ids.size || ![...ids].every(id => target.conceptIds.includes(id))) return null;
    if (!(raw.sourceIds ?? []).every(id => target.sourceIds.includes(id))) return null;
    return textbookCreation(target, raw.mode, target.conceptIds.filter(id => ids.has(id)));
  });
  if (!textbookCreations.length && bootstrap) textbookCreations.push(textbookCreation(target, 'full'));

  const seenQuestions = new Set<string>();
  const maxDrafts = Math.min(2, nonNegInt(options.maxQuestionDrafts, 2));
  const validDiffs = new Set(['foundation', 'standard', 'challenge']);
  const questionDrafts = collect(explicit?.suggestedQuestions, maxDrafts, raw => {
    const conceptId = cleanBounded(raw.conceptId, 128), concept = conceptById.get(conceptId);
    if (!concept || !needsQuestion(concept, options.recentQuestionConcepts)) return null;
    if (raw.difficulty !== undefined && !validDiffs.has(raw.difficulty)) return null;
    const prompt = cleanBounded(raw.prompt, 2400), answer = cleanBounded(raw.answer, 1600);
    const explanation = cleanBounded(raw.explanation, 2400);
    const normalized = prompt.toLocaleLowerCase();
    if (!prompt || !answer || !explanation || seenQuestions.has(conceptId)) return null;
    seenQuestions.add(conceptId);
    let hash = 0;
    for (const ch of normalized) hash = (hash * 31 + ch.codePointAt(0)!) % 16777619;
    const slug = `${normalized.slice(0, 48).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'question'}-${hash.toString(36)}`;
    const errorStage = cleanBounded(raw.errorStage, 64);
    return {
      // 仅保存的库存不进入教学快照。同一授权期内，消费量未变就复用同一命令。
      dedupKey: options.purpose === 'storage'
        ? `maintenance-stock:${conceptId}:${useOf(conceptId).accessEpoch}:${concept.consumedQuestionCount ?? 0}`
        : `maintenance-question:${context.currentDate}:${conceptId}:${slug}`,
      conceptId, conceptUse: useOf(conceptId), prompt, answer, explanation,
      ...(raw.pythonCheck ? { pythonCheck: raw.pythonCheck } : {}),
      ...(raw.completeness !== undefined ? { completeness: raw.completeness } : {}),
      ...(raw.difficulty ? { difficulty: raw.difficulty } : {}), ...(errorStage ? { errorStage } : {}),
      rationale: cleanBounded(raw.rationale, 500) || '依据概念掌握与题目库存生成的维护练习',
    };
  });

  const actions = [edgeProposals, textbookUpdates, textbookCreations, questionDrafts];
  const shouldAct = !!prepNote || actions.some(list => list.length > 0);
  return {
    shouldAct, rationale, edgeProposals, prepNote, textbookUpdates, textbookCreations,
    questionDrafts, rejectedCount,
  };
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
