import { misconceptionWitnesses, readMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import { factId, readAvailable, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { isOwnWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { permitsRecallFact } from './companion-recall.ts';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { openClaimScope, parseStoredClaim } from './claim-evidence.ts';
import { memoAsync } from '@mangekyo/module-activity/views/validation';
import { trySync } from '../core/read-support.ts';
import { memoryAssertion, memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { MAX_POINT_REFS, type KeypointCandidate } from '@mangekyo/module-companion/views/memory-keypoints';
import { matchesMemoryAssertionScope } from '@mangekyo/module-companion/views/memory-slice';
import { CRYSTAL_RULE_CHARS, mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import {
  retrieveStudyContext, type GatewayWitness, type HardStudyPoint, type RankedPoint, type RetrievalInput
} from '@mangekyo/module-companion/views/study-context';
import { extractedUnderstanding, isExtractedUnderstanding, type ActivityCitation } from '@mangekyo/module-companion/views/understanding';
import { compressKeypointText, dedupeWitnesses, isUlidToken } from '@mangekyo/module-companion/views/recall-budget';
import { checkStudioExternalFact } from '../core/external-source-host.ts';
import { purpose, purposeReader, toWitness } from '../core/identity.ts';
import { openKnowledgeEdge, resolveSource, scopedKnowledgeEdges, type WorkspaceSourceRecipient } from './source-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { openUnderstandingCitations } from './understanding-read.ts';
import { openHypothesisObject } from './current-learning-object.ts';
import type { ContextRead } from './learner-context.ts';

type RetrievalAccessOverride = {
  readonly reader: { fact(id: ReturnType<typeof factId>, mode: { mode: 'following' }): Promise<FactSnapshot> };
  readonly checkRecipient: (fact: FactSnapshot) => Promise<unknown>;
  readonly openEdge: (id: string) => Promise<readonly GatewayWitness[] | undefined>;
  readonly openCitations: (refs: readonly ActivityCitation[]) => Promise<readonly { basis: readonly GatewayWitness[] }[]>;
  readonly openObject: (data: ReturnType<typeof extractedUnderstanding>) => Promise<readonly GatewayWitness[] | undefined>;
  readonly openSource: (id: string, track: (fact: FactSnapshot) => void) => Promise<unknown>;
};

type IndexCandidate = { causeId?: string; id: string; rev: number; epoch: string; type: string;
  concepts: readonly string[]; basis: readonly string[]; examId: string | null };
type SoftPoint = KeypointCandidate & { lane: 'soft'; topic: 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context' };
type SoftSignal = Pick<SoftPoint, 'topic' | 'text' | 'state' | 'why'> & { pedagogy: number; cluster?: string | undefined };
type Driver = (
  tx: ReadTransaction, input: RetrievalInput, ports: Awaited<ReturnType<typeof openStudioRetrieval>>,
) => Promise<{ packet?: RecallPacket; items: readonly RankedPoint[]; graph: { nodeCount: number; edgeCount: number; capped: boolean } }>;

const witness = (fact: FactSnapshot): GatewayWitness => toWitness(fact, 'following');
const CONCEPTS = new Set(['concept', 'method', 'archetype']);
const AUTHORS = new Set(['observation', 'state']);
const record = (fact: FactSnapshot) => fact.value as Record<string, unknown>;
const short = (value: unknown, cap: number) => (typeof value === 'string' ? compressKeypointText(value, cap).text : '');
function conceptInfo(fact: FactSnapshot) {
  const data = record(fact);
  const concept = (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') &&
    typeof data.kind === 'string' && CONCEPTS.has(data.kind);
  if (concept && typeof data.merged_into === 'string') return;
  return { concept, label: concept ? short(data.title, 24) : undefined };
}

function resolveAccess(tx: ReadTransaction,
  recipient: WorkspaceSourceRecipient | 'learner' | RetrievalAccessOverride, context?: ContextRead): RetrievalAccessOverride {
  if (recipient !== 'learner' && typeof recipient !== 'function') return recipient;
  const fn: WorkspaceSourceRecipient = recipient === 'learner' ? () => true : recipient;
  const access = recipient === 'learner' ? { recipient: 'learner' as const } : {
    recipient: 'workspace' as const, maySend: recipient, ...(context && { held: context.held }),
  };
  // C5 preloads concept heads. Reuse the rows, while keeping recipient and source checks on every open.
  const shared = recipient !== 'learner' ? context?.readers(purpose, fn) : undefined;
  const edge = context ? scopedKnowledgeEdges(tx, access, context.readers) : (id: string) => openKnowledgeEdge(tx, id, access);
  return {
    reader: shared ?? purposeReader(tx, fn),
    checkRecipient: fact => checkStudioExternalFact(tx, fact, purpose, recipient),
    openEdge: async id => (await edge(id))?.opened.map(([fact, mode]) => toWitness(fact, mode)),
    openCitations: refs => openUnderstandingCitations(tx, refs, purpose, fn),
    openObject: data => openHypothesisObject(tx, data, fn),
    openSource: (id, track) => resolveSource(tx, id, { ...access, track }, 'following', shared),
  };
}

async function openUnderstanding(value: unknown, access: RetrievalAccessOverride, now: Date, basis: GatewayWitness[]) {
  const assertion = trySync(() => extractedUnderstanding(value));
  if (!assertion || assertion.belief?.forgotten || !AUTHORS.has(assertion.kind)) return;
  if (assertion.ttl && Date.parse(assertion.ttl) <= now.getTime()) return;
  const citations = await access.openCitations(assertion.evidence_refs);
  if (!citations.length || citations.length !== assertion.evidence_refs.length) return;
  const scope = await access.openObject(assertion);
  if (!scope) return;
  basis.push(...scope, ...citations.flatMap(item => item.basis));
  return assertion;
}

async function openActivitySignal(
  fact: FactSnapshot, access: RetrievalAccessOverride, basis: GatewayWitness[],
): Promise<SoftSignal | undefined> {
  const data = record(fact);
  const mark = fact.type === 'learner.studyMark';
  const source = mark ? data.materialId ?? data.paperId : data.paperId;
  const head = mark ? short(data.head, 35) : '';
  if (mark && (data.withdrawn === true || !head)) return;
  if (typeof source !== 'string' || !await access.openSource(source, value => basis.push(witness(value)))) return;
  if (mark) return {
    topic: 'context', state: 'context', text: `最近标过「${head}」`, why: '学习者在原题或阅读中主动标注。', pedagogy: 0.65,
  };
  if (!Array.isArray(data.feedback) || !data.feedback.some(row =>
    row && typeof row === 'object' && ['incorrect', 'partial'].includes(row.result))) return;
  return {
    topic: 'attempt', state: 'observed', text: '这次提交判出了失分题，可安排针对性检查', why: '依据有权限的正式判分。', pedagogy: 0.8,
  };
}

function softPoint(fact: FactSnapshot, basis: GatewayWitness[], held: ReadonlySet<string>, signal?: SoftSignal) {
  if (!signal?.text || basis.some(ref => held.has(ref.id))) return;
  const { topic, text, state, why, pedagogy, cluster } = signal;
  const unique = dedupeWitnesses(basis, true);
  const factRef = { id: fact.ref.id, rev: fact.ref.rev };
  const point: SoftPoint = {
    lane: 'soft', topic, text, state, why, priority: 0, truncated: false,
    sourceRefs: [factRef, ...unique.slice(1, MAX_POINT_REFS).map(({ id, rev }) => ({ id, rev }))],
    factRef,
  };
  return { point, witnesses: unique, pedagogy, ...(cluster ? { cluster } : {}) };
}

export async function openStudioRetrieval(
  tx: ReadTransaction, anchors: readonly string[], recipient: WorkspaceSourceRecipient | 'learner' | RetrievalAccessOverride,
  now = new Date(), heldTargets?: ReadonlySet<string>, scene?: 'workspace_search', ownTurn?: string,
  causes?: LearnerMisconceptions, context?: ContextRead,
) {
  if (context && context.tx !== tx) throw new Error('召回依据不属于本次读取。');
  const access = resolveAccess(tx, recipient, context);
  const held = heldTargets ?? await listMemoryHolds(tx);
  const open = memoAsync(async (id: string) => {
    if (!isUlidToken(id) || held.has(id)) return;
    return readAvailable(async () => {
      const fact = await access.reader.fact(factId(id), { mode: 'following' });
      await access.checkRecipient(fact);
      return fact;
    });
  });
  const openNode = memoAsync(async (id: string) => {
    const fact = await open(id);
    if (!fact) return;
    const info = conceptInfo(fact);
    if (!info) return;
    const { concept, label } = info;
    const witnesses = [witness(fact)];
    if (concept && !await access.openSource(id, basis => witnesses.push(witness(basis)))) return;
    if (witnesses.some(ref => held.has(ref.id))) return;
    return { id, concept, witnesses, ...(label ? { label } : {}) };
  });
  async function openMatching(ref: Pick<GatewayWitness, 'id' | 'type' | 'rev' | 'epoch'>) {
    const fact = await open(ref.id);
    return fact?.type === ref.type && fact.ref.rev === ref.rev && fact.accessEpoch === ref.epoch ? fact : undefined;
  }
  async function openEdge(id: string) {
    const basis = await access.openEdge(id);
    if (!basis?.length || !basis.some(ref => ref.id === id)) return;
    for (const ref of basis) if (!await openMatching(ref)) return;
    return basis;
  }
  async function openAssertion(fact: FactSnapshot, basis: GatewayWitness[], cluster?: string): Promise<SoftSignal | undefined> {
    const misconception = {
      state: 'tentative', why: '有授权作答作为依据，仍待复核。', cluster, topic: 'misconception', pedagogy: 1,
    } as const;
    if (isExtractedUnderstanding(fact.value)) {
      const current = await openUnderstanding(fact.value, access, now, basis);
      if (!current) return;
      const signal = { ...misconception, text: short(current.text, 60) };
      return { ...signal, topic: 'mastery', pedagogy: 0.7 };
    }
    const assertion = trySync(() => memoryAssertion(fact.value));
    if (!assertion || !matchesMemoryAssertionScope(assertion, now.toISOString(), undefined, anchors)) return;
    if (!assertion.evidence.every(item =>
      basis.some(ref => ref.id === item.id && ref.rev === item.rev && ref.epoch === item.accessEpoch))) return;
    return { ...misconception, text: short(assertion.text, 60) };
  }
  const allCauses = memoAsync(async () => {
    const canRead = recipient === 'learner' && causes ? causes : typeof recipient === 'function' ? recipient : () => true;
    return (await readMisconceptions(tx, canRead, undefined, context ? { context } : {})).items;
  });
  async function loadExtraCandidates() {
    const items = await allCauses();
    const out = [];
    for (const item of items) {
      const { fact, value, sources } = item;
      if (fact.type !== 'learner.misconception' || held.has(fact.ref.id) || held.has(value.id) || held.has(value.conceptId) ||
          sources.some(s => held.has(s.ref.id)) || (ownTurn && sources.some(s => s.ref.id === ownTurn))) continue;
      let latestMs = 0;
      for (const s of sources) {
        const raw = record(s).submittedAt ?? record(s).occurredAt ?? record(s).declaredAt;
        const ts = typeof raw === 'string' ? Date.parse(raw) : NaN;
        if (Number.isFinite(ts) && ts > latestMs) latestMs = ts;
      }
      const witnesses = misconceptionWitnesses(item);
      const root = witnesses[0];
      if (!root) continue;
      out.push({
        causeId: value.id, id: root.ref.id, rev: root.ref.rev, epoch: root.accessEpoch, type: root.type, tier: 'warm' as const,
        concepts: [value.conceptId], terms: value.rule, tags: value.errorStage ? [value.errorStage] : [],
        occurredAt: latestMs > 0 ? new Date(latestMs) : now, validUntil: null, floor: 0.45,
        hits: 0, misses: 0, streak: 0, basis: witnesses.map(s => s.ref.id), lexical: 0,
        recentRank: null, examId: null, conclusionTier: 'deductive' as const,
      });
    }
    return out;
  }
  async function openCause(fact: FactSnapshot, basis: GatewayWitness[]): Promise<SoftSignal | undefined> {
    const raw = record(fact);
    const concept = String(raw.conceptId ?? (raw.scope as { object?: string })?.object ?? '');
    if (held.has(concept)) return;
    const item = (await allCauses()).find(m => m.fact.ref.id === fact.ref.id);
    if (!item || held.has(item.value.id) || (ownTurn && item.sources.some(s => s.ref.id === ownTurn))) return;
    for (const s of misconceptionWitnesses(item)) {
      if (!await openMatching(witness(s))) return;
      basis.push(witness(s));
    }
    const { value } = item;
    return {
      topic: 'misconception', text: short(value.rule, CRYSTAL_RULE_CHARS), state: value.status === 'suspected' ? 'tentative' : 'observed',
      why: '依据已授权的学习记录。', pedagogy: 0.98, cluster: value.conceptId,
    };
  }
  async function openSignal(fact: FactSnapshot, basis: GatewayWitness[], concept?: string): Promise<SoftSignal | undefined> {
    if (fact.type === claimType && isOwnWordsClaim(fact.value)) {
      const claim = parseStoredClaim(fact.value);
      if (claim?.version !== 1 || claim.scope.kind !== 'object' || !claim.text) return;
      if (!claim.scope.basis.some(ref => anchors.includes(ref.id))) return;
      const scope = await openClaimScope(claim, open);
      if (!scope?.length || !await access.openSource(fact.ref.id, source => basis.push(witness(source)))) return;
      basis.push(...scope.map(witness));
      return {
        topic: 'context', state: 'explicit', text: claim.text, cluster: claim.scope.object,
        why: '学习者在这道题留下的口诀。', pedagogy: 0.9,
      };
    }
    if (fact.type === 'activity.interactiveCheck') {
      const data = record(fact);
      if (typeof data.turnId !== 'string' || data.outcome === 'skipped' || (ownTurn && data.turnId === ownTurn)) return;
      const turn = await open(data.turnId);
      if (!turn || turn.type !== 'activity.studyTurn' || record(turn).turnOnly) return;
      if (typeof data.sessionId === 'string' && held.has(data.sessionId)) return;
      basis.push(witness(turn));
      if (!Array.isArray(data.conceptIds)) return;
      for (const id of data.conceptIds) {
        const node = await openNode(id);
        if (!node?.concept) return;
        basis.push(...node.witnesses);
      }
      return {
        topic: 'context', state: 'context', text: short(data.promptSummary, 160),
        why: '来自即时追问，可结合当时的回答复盘。', pedagogy: 0.4,
      };
    }
    if (fact.type === mistakeCrystalType || fact.type === 'learner.misconception' ||
        (fact.type === memoryAssertionType && record(fact).kind === 'misconception')) return openCause(fact, basis);
    if (fact.type === memoryAssertionType) return openAssertion(fact, basis, concept);
    if (['learner.studyMark', 'activity.workbookAttempt'].includes(fact.type)) return openActivitySignal(fact, access, basis);
    if (scene === 'workspace_search') {
      const data = record(fact);
      const searchable = ['activity.textMaterial', 'activity.intakeDocument', 'content.textbookPage'].includes(fact.type)
        || (fact.type === 'content.asset' && data.kind === 'question')
        || (fact.type === 'activity.workspaceEntry' && data.kind === 'page');
      if (searchable) {
        if (!await access.openSource(fact.ref.id, source => basis.push(witness(source)))) return;
        return {
          topic: 'context', state: 'context', text: short(data.title, 60), why: '与检索内容相关的学习记录。', pedagogy: 0.4,
        };
      }
    }
    if (!['content.asset', 'activity.workspaceEntry', 'content.knowledgeName'].includes(fact.type)) return;
    const id = fact.type === 'content.knowledgeName' ? concept : fact.ref.id;
    const node = id && await openNode(id);
    if (!node || !node.concept || !node.label || !basis.some(ref => ref.id === id)) return;
    const { label, witnesses } = node;
    basis.push(...witnesses);
    return {
      topic: 'context', state: 'context', text: `相关知识点：${label}`, why: '和本轮主题或知识关系相关。', pedagogy: 0.4,
    };
  }
  async function openCandidate(row: IndexCandidate) {
    const cause = row.causeId
      ? (await allCauses()).find(m => m.value.id === row.causeId && m.value.conceptId === row.concepts[0])
      : undefined;
    const root = cause && misconceptionWitnesses(cause)[0];
    if (row.causeId && (!root || root.ref.id !== row.id || root.type !== row.type ||
        root.ref.rev !== row.rev || root.accessEpoch !== row.epoch)) return;
    const fact = await openMatching(row);
    if (!fact) return;
    const basis = [witness(fact)];
    if (row.examId) {
      const exam = await open(row.examId);
      if (exam?.type !== 'plan.rule') return;
      basis.push(witness(exam));
    }
    for (const id of row.basis) {
      if (id === row.id) continue;
      const source = await open(id);
      if (!source) return;
      basis.push(witness(source));
    }
    const signal = await openSignal(cause?.fact ?? fact, basis, row.concepts[0]);
    return softPoint(fact, basis, held, signal);
  }

  return { held, now, openNode, openEdge, openCandidate, loadExtraCandidates, allCauses };
}

export function recallBasisCheck(
  context: ContextRead, held: ReadonlySet<string>, maySend: (fact: FactSnapshot) => boolean,
  recipientCheck: (fact: FactSnapshot) => boolean | Promise<boolean>,
) {
  const reader = context.readers(purpose, () => true);
  return async (refs: readonly GatewayWitness[]) => {
    // 只复用快照中的行。按顺序逐一复核见证和接收方，避免同时排入整段历史。
    let allowed = true;
    for (const ref of refs) {
      if (held.has(ref.id)) {
        allowed = false;
        continue;
      }
      const fact = await readAvailable(() => reader.reopen({ ...workspaceInput(ref), type: ref.type }));
      if (!fact || !permitsRecallFact(fact) || !maySend(fact) || !await recipientCheck(fact)) allowed = false;
    }
    return allowed;
  };
}

export async function retrieveStudioContext(
  tx: ReadTransaction, input: RetrievalInput & {
    requireRelevance?: boolean;
    acceptsBasis?: (refs: readonly GatewayWitness[]) => Promise<boolean>;
  },
  recipient: WorkspaceSourceRecipient | 'learner' | RetrievalAccessOverride, driver: Driver,
  hard?: readonly HardStudyPoint[], now = new Date(), heldTargets?: ReadonlySet<string>, ownTurn?: string,
  causes?: LearnerMisconceptions, context?: ContextRead,
) {
  const retrieval = await openStudioRetrieval(tx, input.anchors, recipient, now, heldTargets, undefined, ownTurn, causes, context);
  // Check before graph expansion and ranking. Dropping a refused source only at rendering
  // would still let its neighbors change the lesson and consume the context budget.
  const { acceptsBasis } = input;
  const ports: typeof retrieval & { requireRelevance: boolean } = {
    ...retrieval, requireRelevance: input.requireRelevance === true,
    ...(acceptsBasis && {
      async openNode(id) {
        const node = await retrieval.openNode(id);
        return node && await acceptsBasis(node.witnesses) ? node : undefined;
      },
      async openEdge(id) {
        const edge = await retrieval.openEdge(id);
        return edge && await acceptsBasis(edge) ? edge : undefined;
      },
      async openCandidate(row) {
        const candidate = await retrieval.openCandidate(row);
        return candidate && await acceptsBasis(candidate.witnesses) ? candidate : undefined;
      },
    }),
  };
  let packet: RecallPacket | undefined;
  let graph = { nodeCount: 0, edgeCount: 0, capped: false };
  const result = await retrieveStudyContext(
    tx, input,
    async (inner, request) => {
      const recalled = await driver(inner, request, ports);
      packet = recalled.packet;
      graph = recalled.graph;
      return recalled.items;
    },
    ports.held, hard,
  );
  return { ...result, graph, packet, allCauses: ports.allCauses, openNode: ports.openNode };
}

export function retrievalContentOrder(
  candidates: readonly { id: string; topic: string; evidence: readonly string[]; open: { id: string } | null }[],
  result: Awaited<ReturnType<typeof retrieveStudioContext>>,
) {
  const signals = result.keypoints.filter(p => ['misconception', 'mastery', 'attempt'].includes(p.topic) || p.why.startsWith('学习者在'));
  const refs = new Set(signals.flatMap(p => p.sourceRefs.map(ref => ref.id)));
  return candidates.filter(c => refs.has(c.id) || (c.open && refs.has(c.open.id)) || c.evidence.some(ref => refs.has(ref)) ||
    signals.some(p => c.topic.length >= 2 && p.text.includes(c.topic))).map(c => c.id);
}
