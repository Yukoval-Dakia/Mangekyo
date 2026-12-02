import { factId, readAvailable, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import type { GatewayWitness } from './memory-gateway-host.ts';
import { compressKeypointText, listMemoryHolds, type KeypointCandidate } from './memory-keypoints.ts';
import { isExtractedUnderstanding, extractedUnderstanding, type ActivityCitation } from './understanding.ts';
import { memoryAssertion, memoryAssertionType } from './memory-assertion.ts';
import { matchesMemoryAssertionScope } from './memory-slice.ts';
import { CRYSTAL_MIN_SOURCES, CRYSTAL_RULE_CHARS, mistakeCrystal, mistakeCrystalType } from './mistake-crystal-def.ts';
import { retrieveStudyContext, type RankedPoint, type RetrievalInput, type RetrieveStudyContextPorts } from './study-context.ts';

export type StudioRetrievalPorts = {
  readonly reader: { fact(id: ReturnType<typeof factId>, mode: { mode: 'following' }): Promise<FactSnapshot> };
  readonly checkRecipient: (fact: FactSnapshot) => Promise<unknown>;
  readonly openEdge: (id: string) => Promise<readonly GatewayWitness[] | undefined>;
  readonly openCitations: (refs: readonly ActivityCitation[]) => Promise<readonly { basis: readonly GatewayWitness[] }[]>;
  readonly openObject: (data: ReturnType<typeof extractedUnderstanding>) => Promise<readonly GatewayWitness[] | undefined>;
  readonly openSource: (id: string, track: (fact: FactSnapshot) => void) => Promise<unknown>;
};

type IndexCandidate = { id: string; rev: number; epoch: string; type: string; concepts: readonly string[]; basis: readonly string[]; examId: string | null };
type GraphNode = { id: string; concept: boolean; label?: string; witnesses: readonly GatewayWitness[] };
type SoftPoint = KeypointCandidate & { lane: 'soft'; topic: 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context' };
type Driver = (tx: ReadTransaction, input: RetrievalInput, ports: {
  readonly now: Date;
  readonly held: ReadonlySet<string>;
  readonly openNode: (id: string) => Promise<GraphNode | undefined>;
  readonly openEdge: StudioRetrievalPorts['openEdge'];
  readonly openCandidate: (row: IndexCandidate) => Promise<{ point: SoftPoint; witnesses: readonly GatewayWitness[]; pedagogy: number; cluster?: string } | undefined>;
}) => Promise<{ items: readonly RankedPoint[]; graph: { nodeCount: number; edgeCount: number; capped: boolean } }>;

const witness = (fact: FactSnapshot): GatewayWitness =>
  ({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type, mode: 'following' });
const concepts = new Set(['concept', 'method', 'archetype']);
const authors = new Set(['observation', 'misconception', 'state']);
const record = (fact: FactSnapshot) => fact.value as Record<string, unknown>;
const short = (value: unknown, cap: number) =>
  typeof value === 'string' ? compressKeypointText(value, cap).text : '';
const isConcept = (fact: FactSnapshot, data = record(fact)) =>
  (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') && typeof data.kind === 'string' && concepts.has(data.kind);

export async function retrieveStudioContext(tx: ReadTransaction, input: RetrievalInput, ports: StudioRetrievalPorts, driver: Driver,
  hard?: RetrieveStudyContextPorts['hard'], now = new Date(), heldTargets?: ReadonlySet<string>) {
  const held = heldTargets ?? await listMemoryHolds(tx);
  const reads = new Map<string, Promise<FactSnapshot | undefined>>();
  const open = (id: string) => {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) || held.has(id)) return Promise.resolve(undefined);
    let read = reads.get(id);
    if (!read) {
      read = readAvailable(async () => {
        const fact = await ports.reader.fact(factId(id), { mode: 'following' });
        await ports.checkRecipient(fact);
        return fact;
      });
      reads.set(id, read);
    }
    return read;
  };
  const nodes = new Map<string, Promise<GraphNode | undefined>>();
  const openNode = (id: string) => {
    const existing = nodes.get(id);
    if (existing) return existing;
    const pending = loadNode(id);
    nodes.set(id, pending);
    return pending;
  };
  async function loadNode(id: string): Promise<GraphNode | undefined> {
    const fact = await open(id);
    if (!fact) return;
    const data = record(fact);
    const concept = isConcept(fact, data);
    if (concept && typeof data.merged_into === 'string') return;
    const label = concept ? short(data.title, 24) : undefined;
    const witnesses = [witness(fact)];
    if (concept && !await ports.openSource(id, basis => witnesses.push(witness(basis)))) return;
    return { id, concept, witnesses, ...(label ? { label } : {}) };
  }
  async function openEdge(id: string) {
    const basis = await ports.openEdge(id);
    if (!basis?.length || !basis.some(ref => ref.id === id)) return;
    for (const ref of basis) {
      const fact = await open(ref.id);
      if (!fact || fact.type !== ref.type || fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.epoch) return;
    }
    return basis;
  }
  async function openCandidate(row: IndexCandidate) {
    const fact = await open(row.id);
    if (!fact || fact.ref.rev !== row.rev || fact.accessEpoch !== row.epoch || fact.type !== row.type) return;
    const data = record(fact);
    const basis = [witness(fact)];
    if (row.examId) {
      const exam = await open(row.examId);
      if (!exam || exam.type !== 'plan.rule') return;
      basis.push(witness(exam));
    }
    for (const id of row.basis) {
      if (id === row.id) continue;
      const source = await open(id);
      if (!source) return;
      basis.push(witness(source));
    }
    let text = '', why = '', pedagogy = 0.4;
    let topic: SoftPoint['topic'] = 'context', state = 'context';
    let cluster: string | undefined;
    if (fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry' || fact.type === 'content.knowledgeName') {
      const id = fact.type === 'content.knowledgeName' ? row.concepts[0] : fact.ref.id;
      const entity = id && await open(id);
      if (!entity || !isConcept(entity) || typeof record(entity).merged_into === 'string') return;
      const label = short(record(entity).title, 24);
      if (!label || !basis.some(ref => ref.id === entity.ref.id)) return;
      text = `相关知识点：${label}`;
      why = '和本轮主题或知识关系相关。';
    } else if (fact.type === 'learner.studyMark') {
      const source = data.materialId ?? data.paperId;
      const head = short(data.head, 35);
      if (data.withdrawn === true || typeof source !== 'string' || !head ||
          !await ports.openSource(source, value => basis.push(witness(value)))) return;
      text = `最近标过「${head}」`;
      why = '学习者在原题或阅读中主动标注。';
      pedagogy = 0.65;
    } else if (fact.type === memoryAssertionType) {
      if (isExtractedUnderstanding(fact.value)) {
        const assertion = extractedUnderstanding(fact.value);
        if (assertion.belief?.forgotten || !authors.has(assertion.kind) || (assertion.ttl && Date.parse(assertion.ttl) <= now.getTime())) return;
        const citations = await ports.openCitations(assertion.evidence_refs);
        const scope = citations.length === assertion.evidence_refs.length && citations.length ? await ports.openObject(assertion) : undefined;
        if (!scope) return;
        basis.push(...scope, ...citations.flatMap(item => item.basis));
        text = short(assertion.text, 60);
        topic = assertion.kind === 'misconception' ? 'misconception' : 'mastery';
      } else {
        const assertion = memoryAssertion(fact.value);
        if (!matchesMemoryAssertionScope(assertion, now.toISOString(), undefined, input.anchors)) return;
        if (!assertion.evidence.every(item => basis.some(ref => ref.id === item.id && ref.rev === item.rev && ref.epoch === item.accessEpoch))) return;
        text = short(assertion.text, 60);
        topic = 'misconception';
      }
      state = 'tentative';
      why = '有授权作答作为依据，仍待复核。';
      pedagogy = topic === 'misconception' ? 1 : 0.7;
      cluster = row.concepts[0];
    } else if (fact.type === mistakeCrystalType) {
      let crystal: ReturnType<typeof mistakeCrystal>;
      try { crystal = mistakeCrystal(fact.value); } catch { return; }
      if (crystal.withdrawn || held.has(crystal.conceptId) || crystal.sourceRefs.length < CRYSTAL_MIN_SOURCES) return;
      let valid = 0;
      for (const ref of crystal.sourceRefs) {
        const source = await open(ref.id);
        if (!source || source.ref.rev !== ref.rev || source.accessEpoch !== ref.accessEpoch) return;
        const fb = record(source).feedback;
        if (!Array.isArray(fb) || !fb.some(item => item && typeof item === 'object' &&
            item.questionId === ref.itemId && ['incorrect', 'partial'].includes(String(item.result)))) return;
        basis.push(witness(source));
        valid += 1;
      }
      if (valid < CRYSTAL_MIN_SOURCES) return;
      text = short(crystal.rule, CRYSTAL_RULE_CHARS);
      why = '由至少三次已授权失分作答凝练出的稳定错因规律。';
      pedagogy = 0.98;
      topic = 'misconception';
      state = 'observed';
      cluster = crystal.conceptId;
    } else if (fact.type === 'activity.workbookAttempt') {
      if (typeof data.paperId !== 'string' || !await ports.openSource(data.paperId, value => basis.push(witness(value)))) return;
      if (!Array.isArray(data.feedback) || !data.feedback.some(row => row && typeof row === 'object' && ['incorrect', 'partial'].includes(row.result))) return;
      text = '这次提交判出了失分题，可安排针对性检查';
      why = '依据有权限的正式判分。';
      pedagogy = 0.8;
      topic = 'attempt';
      state = 'observed';
    }
    if (!text || basis.some(ref => held.has(ref.id))) return;
    const unique = [...new Map(basis.map(ref => [`${ref.id}:${ref.rev}:${ref.epoch}`, ref])).values()];
    const factRef = { id: fact.ref.id, rev: fact.ref.rev };
    const point: SoftPoint = { lane: 'soft', topic, text, state, why, priority: 0, truncated: false,
      sourceRefs: [factRef, ...unique.slice(1, 3).map(({ id, rev }) => ({ id, rev }))], factRef };
    return { point, witnesses: unique, pedagogy, ...(cluster ? { cluster } : {}) };
  }
  let graph = { nodeCount: 0, edgeCount: 0, capped: false };
  const result = await retrieveStudyContext(tx, input, { held, ...(hard ? { hard } : {}),
    async recall(inner, request) {
      const recalled = await driver(inner, request, { held, now, openNode, openEdge, openCandidate });
      graph = recalled.graph;
      return recalled.items;
    },
  });
  return { ...result, graph };
}

export function retrievalContentOrder(candidates: readonly { id: string; topic: string; evidence: readonly string[]; open: { id: string } | null }[],
  result: Awaited<ReturnType<typeof retrieveStudioContext>>) {
  const signals = result.keypoints.filter(point => ['misconception', 'mastery', 'attempt'].includes(point.topic) || point.why.startsWith('学习者在'));
  const refs = new Set(signals.flatMap(point => point.sourceRefs.map(ref => ref.id)));
  return candidates.filter(candidate => refs.has(candidate.id) || (candidate.open && refs.has(candidate.open.id)) || candidate.evidence.some(ref => refs.has(ref)) ||
    signals.some(point => candidate.topic.length >= 2 && point.text.includes(candidate.topic))).map(candidate => candidate.id);
}
