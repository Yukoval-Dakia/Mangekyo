import { isRecord, pickString, readArray, readNumber } from '../shared/safe-values.ts';
import { interferenceReader } from '../shared/interference.ts';
import type { ContrastPairView, MotifCardView, ShellStripView } from './MotifContrastWidgets.tsx';
import type {
  ConceptEvolutionCompression, EvolutionRef, EvolutionStep, HomedFragment,
  ConceptResource, KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphPendingProposal, KnowledgeGraphResponse, MasteryStatus,
} from './types.ts';

const refs = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const MASTERY_MAP: Readonly<Record<string, MasteryStatus>> = {
  steady: 'steady', solid: 'steady', fading: 'fading', due: 'fading', fragile: 'fragile', weak: 'fragile', unknown: 'unknown',
};

function resources(raw: unknown) {
  const items = readArray<ConceptResource>(raw, item => {
    if (!isRecord(item)) return null;
    const id = pickString(item, 'id');
    const title = pickString(item, 'title', 'name');
    if (!id || !title) return null;
    return { id, title, factType: pickString(item, 'factType'), paperId: pickString(item, 'paperId') };
  });
  return [...new Map(items.map(item => [item.id, item])).values()];
}

const readableLabel = (label: string) => label.replace(/[0-9A-HJKMNP-TV-Z]{26}/gu, '学习记录');

function evolutionRef(value: unknown): EvolutionRef | null {
  if (!isRecord(value)) return null;
  const { kind } = value;
  const id = pickString(value, 'id');
  const title = pickString(value, 'title');
  if (!id || !title || (kind !== 'source' && kind !== 'question' && kind !== 'mistake' && kind !== 'textbook')) return null;
  const ref: EvolutionRef = { kind, id, title: readableLabel(title) };
  for (const key of ['blockId', 'paperId', 'factType'] as const) {
    const field = pickString(value, key);
    if (field) ref[key] = field;
  }
  const rev = readNumber(value.rev);
  if (rev && Number.isSafeInteger(rev) && rev > 0) ref.rev = rev;
  return ref;
}

function evolution(raw: unknown): ConceptEvolutionCompression {
  if (!isRecord(raw) || raw.mode !== 'compressed' || !isRecord(raw.idea)) return { mode: 'compact' };
  const target = evolutionRef(raw.idea.target);
  const canEditInPlace = raw.idea.canEditInPlace === true && target?.kind === 'textbook' && !!target.rev && !!target.blockId;
  const steps = readArray<EvolutionStep>(raw.steps, row => {
    if (!isRecord(row)) return null;
    const { kind } = row;
    const text = pickString(row, 'text');
    const refs = readArray(row.refs, evolutionRef);
    if (!text || !refs.length || (kind !== 'milestone' && kind !== 'scope' && kind !== 'notation')) return null;
    const month = pickString(row, 'month') ?? '';
    return { kind, text: readableLabel(text), refs, month: /^\d{4}-\d{2}$/.test(month) ? month : '' };
  });
  const idea = pickString(raw.idea, 'text')?.split(/(?<=[。！？!?])|(?<=\.)\s+|[\r\n]/u)[0];
  return {
    mode: 'compressed', steps: steps.slice(0, 3),
    idea: { text: idea ? readableLabel(idea) : null, canEditInPlace, ...(target ? { target } : {}) },
    active: readArray(raw.active, evolutionRef), settled: readArray(raw.settled, evolutionRef),
  };
}

function homedFragments(raw: unknown) {
  if (!isRecord(raw)) return;
  const rows = readArray<HomedFragment>(raw.items, value => {
    if (!isRecord(value)) return null;
    const id = pickString(value, 'id');
    const title = pickString(value, 'title');
    const capturedAt = pickString(value, 'capturedAt');
    const factType = pickString(value, 'factType');
    if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !title || !capturedAt || !Number.isFinite(Date.parse(capturedAt))) return null;
    if (!factType || !['activity.textMaterial', 'activity.intakeDocument', 'capture.source'].includes(factType)) return null;
    return {
      id, title: title.slice(0, 120), capturedAt, factType, kind: pickString(value, 'kind')?.slice(0, 12) ?? '材料',
      excerpt: pickString(value, 'excerpt')?.slice(0, 240) ?? '', href: '/materials/saved/' + encodeURIComponent(id),
    };
  });
  const items = [...new Map(rows.map(row => [row.id, row])).values()];
  items.sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  return items.length >= 2 ? { items } : undefined;
}

function normalizeNode(raw: unknown, interference: ReturnType<typeof interferenceReader>): KnowledgeGraphNode | null {
  if (!isRecord(raw)) return null;
  const id = pickString(raw, 'id');
  if (!id) return null;
  const recentHomedFragments = homedFragments(raw.recentHomedFragments);
  const mastery = isRecord(raw.mastery) ? raw.mastery : {};
  const status = MASTERY_MAP[pickString(mastery, 'status') ?? ''] ?? 'unknown';
  const observed = status !== 'unknown' && (mastery.beliefState === undefined || mastery.beliefState === 'observed');
  const paper = isRecord(mastery.recentPaperReview) ? mastery.recentPaperReview : null;
  return {
    id,
    rev: readNumber(raw.rev) ?? 0,
    title: pickString(raw, 'title', 'name') ?? '未命名概念',
    kind: 'concept', evolution: evolution(raw.evolution),
    ...(recentHomedFragments && { recentHomedFragments }),
    mastery: {
      status,
      ...(observed && mastery.crammingRisk === true ? { crammingRisk: true } : {}),
      ...(status !== 'unknown' ? interference(id, mastery) : {}),
      retrievability: typeof mastery.retrievability === 'number' ? mastery.retrievability : null,
      independentCount: readNumber(mastery.independentCount) ?? 0,
      basisRefs: refs(mastery.basisRefs ?? mastery.sourceRefs),
      ...(paper?.independence === 'unknown' ? {
        recentPaperReview: {
          correct: readNumber(paper.correct) ?? 0,
          incorrect: readNumber(paper.incorrect) ?? 0,
          basisRefs: refs(paper.basisRefs),
        },
      } : {}),
    },
    discipline: pickString(raw, 'discipline', 'subject') ?? '未分类',
    questions: resources(raw.questions),
    textbooks: resources(raw.textbooks ?? raw.chapters),
    sources: resources(raw.sources),
    mistakes: resources(raw.mistakes),
  };
}

function normalizeEdge(raw: unknown): KnowledgeGraphEdge | null {
  if (!isRecord(raw)) return null;
  const id = pickString(raw, 'id');
  const from = pickString(raw, 'fromId', 'from');
  const to = pickString(raw, 'toId', 'to');
  if (!id || !from || !to) return null;
  return {
    id, rev: readNumber(raw.rev) ?? 0, kind: pickString(raw, 'kind') ?? 'related_to',
    from, to, status: raw.verified === true || raw.status === 'verified' ? 'verified' : 'accepted', basisRefs: refs(raw.basisRefs ?? raw.sourceRefs),
  };
}

function normalizeProposal(raw: unknown): KnowledgeGraphPendingProposal | null {
  if (!isRecord(raw)) return null;
  if (raw.commandType !== 'content.evolveGraph' && raw.commandType !== 'content.mergeKnowledgeEntity') return null;
  const id = pickString(raw, 'proposalId', 'id');
  if (!id) return null;
  return {
    id,
    kind: pickString(raw, 'edgeKind', 'kind', 'commandType') ?? 'related_to',
    from: pickString(raw, 'fromId', 'from') ?? '',
    to: pickString(raw, 'toId', 'to') ?? '',
    summary: pickString(raw, 'summary') ?? '',
    basisRefs: refs(raw.basisRefs ?? raw.sourceRefs),
  };
}

export function normalizeKnowledgeGraphResponse(raw: unknown): KnowledgeGraphResponse {
  const source = isRecord(raw) ? raw : {};
  const interference = interferenceReader(source);
  const nodes = readArray(source.nodes, entry => normalizeNode(entry, interference));
  const nodeIds = new Set(nodes.map(node => node.id));
  return {
    asOf: pickString(source, 'asOf') ?? new Date().toISOString(),
    nodes,
    edges: readArray(source.edges, normalizeEdge).filter(e => nodeIds.has(e.from) && nodeIds.has(e.to)),
    pendingProposals: readArray(source.pendingProposals, normalizeProposal).filter(
      p => !p.from || !p.to || nodeIds.has(p.from) || nodeIds.has(p.to),
    ),
  };
}

export type GraphHubKind = 'concept' | 'archetype' | 'method';
export type GraphMeta = {
  entityKind?: GraphHubKind;
  visualRole?: 'active' | 'strategic_blank';
  shellStrip?: ShellStripView | null;
};
export type DecayCount = { count: number | null; unknown: number | null; day?: string };
const nonnegativeInt = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
const decayCount = (row: unknown): DecayCount => ({
  count: isRecord(row) ? nonnegativeInt(row.crossingBeforeTargetCount) : null,
  unknown: isRecord(row) ? nonnegativeInt(row.unknownCount) : null,
  ...(isRecord(row) && typeof row.day === 'string' ? { day: row.day } : {}),
});
export type GraphExtras = {
  target: DecayCount;
  daily: readonly DecayCount[];
  motifs: readonly MotifCardView[];
  pairs: readonly ContrastPairView[];
  fireCount: number;
  calmShield: boolean;
  shieldNotice: string | null;
  targetDate: string | undefined;
  meta: ReadonlyMap<string, GraphMeta>;
};
export function readGraphExtras(raw: unknown): GraphExtras {
  const r = isRecord(raw) ? raw : {};
  const meta = new Map<string, GraphMeta>();
  if (Array.isArray(r.nodes)) {
    for (const n of r.nodes) {
      if (isRecord(n) && typeof n.id === 'string') meta.set(n.id, n as GraphMeta);
    }
  }
  const timeline = isRecord(r.examDecay) && r.examDecay.methodVersion === 'plan/exam-decay-timeline@2' ? r.examDecay : null;
  const source = timeline?.source === 'exam' ? '考试日结束' : timeline?.source === 'manual' ? '手动预览'
    : timeline?.source === 'default' ? '默认 14 天后' : '目标日';
  const date = typeof timeline?.targetDay === 'string' ? timeline.targetDay :
    typeof r.examTargetDate === 'string' ? r.examTargetDate.slice(0, 10) : undefined;
  return {
    target: decayCount(timeline),
    daily: Array.isArray(timeline?.daily) ? timeline.daily.slice(0, 31).map(decayCount) : [],
    motifs: Array.isArray(r.crossDomainMotifs) ? (r.crossDomainMotifs as readonly MotifCardView[]) : [],
    pairs: Array.isArray(r.contrastPairs) ? (r.contrastPairs as readonly ContrastPairView[]) : [],
    fireCount: new Set(readArray(r.fireEdges, edge =>
      isRecord(edge) && typeof edge.prereqConceptId === 'string' && meta.has(edge.prereqConceptId) &&
      typeof edge.higherConceptId === 'string' && meta.has(edge.higherConceptId) ? edge.prereqConceptId : null,
    )).size,
    calmShield: Boolean(r.calmShieldActive),
    shieldNotice: typeof r.calmShieldNotice === 'string' ? r.calmShieldNotice : null,
    targetDate: date ? `${source} · ${date}` : undefined,
    meta,
  };
}
