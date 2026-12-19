import {
  isRecord, listLiveFactRows, manifestFactInputs, parseManifest, queryRetrievalEmbeddings,
  queryRetrievalIndexText, readRetrievalStalenessState, revalidateManifest,
} from '@mangekyo/kernel';
import { normalizeVector } from './embedding-client.ts';
import {
  coldPoolPunctureThreshold, cosineSimilarity, dice, MIN_SEMANTIC_SIMILARITY, ngrams, rankRetrieval,
  reranker, type RankingCandidate, type Tier,
} from './ranking.ts';
import { deriveCognitivePprWeights, recallGraph, type GraphPorts } from './retrieval-graph.ts';
import {
  asReadTx, detectPgVector,
  type ConclusionTier, type Point, type RetrievalChannel, type RetrievalTransaction, type StalenessWatermark, type Witness,
} from './types.ts';

export type IndexCandidate = {
  causeId?: string;
  id: string; rev: number; epoch: string; type: string; tier: Tier; concepts: string[]; terms: string; tags: string[];
  occurredAt: Date | string; lastUsedAt?: Date | string | null; validUntil: Date | string | null;
  floor: number; hits: number; misses: number; streak: number; basis: string[]; lexical: number;
  recentRank: number | null; examId: string | null; vec?: number[] | null; cosine?: number | null;
  conclusionTier?: ConclusionTier | null; sourceIds?: string[] | null; sourceMaxTick?: string | null;
  cognitiveState?: string | null; exposureKind?: string | null; procedureKind?: string | null; stale?: boolean;
};

export type RetrievedPoint = { point: Point; witnesses: readonly Witness[]; pedagogy: number; cluster?: string };

type Candidate = RankingCandidate & {
  point: Point;
  witnesses: readonly Witness[];
  expiresAt?: string;
};

const names = new Set(['content.asset', 'content.knowledgeName', 'activity.workspaceEntry']);
const consolidatedTypes = new Set(['companion.memoryAssertion', 'companion.mistakeCrystal', 'learner.misconception']);
// Only names are aliases. Two questions or pages about the same concept remain distinct results.
// Several misconception groups may cite the same attempt. Only their local ranking keys differ.
const rowKey = (row: IndexCandidate) => row.causeId ?? row.id;
const candidateId = (row: IndexCandidate) => row.type === 'content.knowledgeName' ? row.concepts[0] ?? row.id : rowKey(row);

export type RetrievalPorts = GraphPorts & {
  readonly openCandidate: (row: IndexCandidate) => Promise<RetrievedPoint | undefined>;
  readonly loadExtraCandidates?: (concepts: readonly string[]) => Promise<readonly IndexCandidate[]>;
  readonly embedding?: { model: string; vector: readonly number[] };
  readonly now?: Date;
  readonly held: ReadonlySet<string>;
  /** Automatic teaching context needs topical support. Recency alone is useful for history only. */
  readonly requireRelevance?: boolean;
};

export function recallTextMatch(query: string) {
  const normal = (text: string) => text.normalize('NFKC').toLowerCase().trim();
  const needle = normal(query);
  const terms = ngrams(needle);
  return (value: string) => {
    const text = normal(value);
    if (!terms.size || !text || text.length < 2) return false;
    if (needle.length >= 2 && (text.includes(needle) || needle.includes(text))) return true;
    const grams = ngrams(text);
    // A single common bigram in two long passages is not evidence of a shared topic.
    const shared = [...terms].filter(token => token.length > 1 && grams.has(token));
    return shared.length >= 2 && (shared.length >= 3 || dice(terms, grams) >= reranker.overlap);
  };
}

export function queryTerms(query: string) {
  const words = query.normalize('NFKC').toLowerCase().match(/[a-z0-9_]+/gu) ?? [];
  return [...new Set([...words, ...[...ngrams(query)].filter(token => /\p{Script=Han}/u.test(token))])].slice(0, 128);
}

/** Filter out workbookAttempt rows whose incorrect items have all been formally corrected. */
async function filterCorrectedAttempts(tx: RetrievalTransaction, rows: readonly IndexCandidate[]): Promise<IndexCandidate[]> {
  const attemptIds = [...new Set(rows.filter(r => r.type === 'activity.workbookAttempt').map(r => r.id))];
  if (!attemptIds.length) return [...rows];
  const attemptSet = new Set(attemptIds);
  const [correctionRows, attemptRows] = await Promise.all([
    listLiveFactRows(asReadTx(tx), { types: ['activity.workbookCorrection'], purpose: 'teaching' }),
    listLiveFactRows(asReadTx(tx), { types: ['activity.workbookAttempt'], purpose: 'teaching' }),
  ]);
  const corrected = new Set<string>();
  for (const row of correctionRows) {
    if (!isRecord(row.data) || !isRecord(row.data.attempt)) continue;
    const aId = row.data.attempt.id, rev = row.data.attempt.rev;
    const epoch = row.data.accessEpoch, itemId = row.data.itemId;
    if (typeof aId === 'string' && attemptSet.has(aId) && (typeof rev === 'number' || typeof rev === 'string')
        && typeof epoch === 'string' && typeof itemId === 'string') {
      corrected.add(`${aId}\0${String(rev)}\0${epoch}\0${itemId}`);
    }
  }
  const keep = new Set<string>();
  for (const row of attemptRows) {
    if (!attemptSet.has(row.id) || !isRecord(row.data) || !Array.isArray(row.data.feedback)) continue;
    const hasUnresolved = row.data.feedback.some(item => {
      if (!isRecord(item) || (item.result !== 'incorrect' && item.result !== 'partial')) return false;
      const qid = typeof item.questionId === 'string' ? item.questionId : null;
      return qid === null || !corrected.has(`${row.id}\0${row.currentRev}\0${row.accessEpoch}\0${qid}`);
    });
    if (hasUnresolved) keep.add(row.id);
  }
  return rows.filter(r => r.type !== 'activity.workbookAttempt' || keep.has(r.id));
}

/** Lane S: Single-pass Native PG18 Filtered HNSW (halfvec(512)) + Cold-Pool Relative Marginal Puncture. */
async function querySemanticLane(
  tx: RetrievalTransaction,
  now: Date,
  held: readonly string[],
  embedding: RetrievalPorts['embedding'] | undefined,
  pgvec: { schema: string | null; hasIterativeScan: boolean },
): Promise<{ rows: IndexCandidate[]; hnswUsed: boolean }> {
  // A8-17: normalizeVector rejects zero/non-finite vectors — cosine distance over a zero vector is
  // NaN and would silently corrupt HNSW order and the cold-pool puncture threshold.
  const vec = embedding ? normalizeVector(embedding.vector) : undefined;
  if (!embedding || !vec) return { rows: [], hnswUsed: false };
  const { rows, hnswUsed } = await queryRetrievalEmbeddings(asReadTx(tx), {
    now, held, model: embedding.model, vector: vec, pgvec, hnswLimit: 56, fallbackLimit: 96,
  });
  const scored = hnswUsed
    ? rows
    : rows.map(row => ({ ...row, cosine: row.vec ? Math.max(0, cosineSimilarity(vec, row.vec)) : 0 }));
  const active = scored.filter(r => r.tier !== 'cold');
  if (!hnswUsed) active.sort((a, b) => (b.cosine ?? 0) - (a.cosine ?? 0));
  const threshold = coldPoolPunctureThreshold(active.map(r => r.cosine ?? 0));
  const cold = scored.filter(r => r.tier === 'cold' && (r.cosine ?? 0) >= threshold);
  return { rows: [...active, ...cold].sort((a, b) => (b.cosine ?? 0) - (a.cosine ?? 0)).slice(0, 48), hnswUsed };
}

/** Lane B: Native GIN tsvector retrieval (uses retrieval_search_gin index; bounded trgm fallback only on 0 hits). */
async function queryLexicalLane(
  tx: RetrievalTransaction,
  query: string,
  now: Date,
  held: readonly string[],
): Promise<IndexCandidate[]> {
  const tokens = queryTerms(query).join(' | ');
  if (!tokens) return [];
  const readTx = asReadTx(tx);
  const rows = await queryRetrievalIndexText(readTx, { mode: 'lexical', now, held, tsQuery: tokens, rawQuery: query, limit: 32 });
  if (rows.length > 0) return [...rows];
  return [...await queryRetrievalIndexText(readTx, { mode: 'trgm', now, held, rawQuery: query, limit: 16 })];
}

/** Lane G helper: Index-backed UNION (PK + GIN retrieval_concepts_gin) for PPR-expanded graph nodes. */
async function queryGraphNodesLane(
  tx: RetrievalTransaction,
  nodeIds: readonly string[],
  now: Date,
  held: readonly string[],
): Promise<IndexCandidate[]> {
  if (!nodeIds.length) return [];
  return [...await queryRetrievalIndexText(asReadTx(tx), { mode: 'graph', now, held, nodeIds, limit: 32 })];
}

type RawCognitionSlot = { readonly value: unknown; readonly manifest: unknown };

/** Staleness-Aware Read Guard: O(1) learner clock fast-path + exact raw-fact fallback + effective cognition@6.1 slots. */
async function checkStalenessAndRawFallback(
  tx: RetrievalTransaction,
  now: Date,
  held: readonly string[],
  scopeConcepts: readonly string[],
): Promise<{
  watermark: StalenessWatermark; staleFallbackUsed: boolean;
  rawRows: IndexCandidate[]; cognitionSlots: readonly RawCognitionSlot[];
}> {
  const readTx = asReadTx(tx);
  const { learnerClock, consolidatedTick, cognitionSlots } = await readRetrievalStalenessState(readTx);
  const scopeKey = scopeConcepts.length ? `concepts:${scopeConcepts.slice(0, 3).join(',')}` : 'learner_scope';
  // Fast-path: when learner clock has not advanced past consolidatedTick, zero raw facts can be unconsolidated.
  if (BigInt(consolidatedTick) === 0n || BigInt(learnerClock) <= BigInt(consolidatedTick)) {
    return {
      watermark: { scopeKey, consolidatedTick, latestRawTick: consolidatedTick, stale: false },
      staleFallbackUsed: false, rawRows: [], cognitionSlots,
    };
  }

  const rawRows = await queryRetrievalIndexText(readTx, {
    mode: 'raw_fallback', now, held, afterTick: consolidatedTick, limit: 8,
  });
  const heldSet = new Set(held);
  const recentRaw = await listLiveFactRows(readTx, {
    types: ['activity.workbookAttempt', 'activity.studyTurn', 'content.asset'],
    purpose: 'teaching',
    order: 'changed_desc',
    limit: heldSet.size + 1,
  });
  const newestRaw = recentRaw.find(r => !heldSet.has(r.id) && BigInt(r.changedTick) > BigInt(consolidatedTick));
  const latestRawTick = newestRaw ? newestRaw.changedTick : consolidatedTick;
  const stale = BigInt(latestRawTick) > BigInt(consolidatedTick);
  return {
    watermark: { scopeKey, consolidatedTick, latestRawTick, stale },
    staleFallbackUsed: stale, rawRows: [...rawRows], cognitionSlots,
  };
}

async function resolveCognitiveWeights(
  tx: RetrievalTransaction,
  slots: readonly RawCognitionSlot[],
  ports: RetrievalPorts,
): Promise<ReadonlyMap<string, number> | undefined> {
  const { held, cognitiveWeights: overrides } = ports;
  const authorized: unknown[] = [];
  const readTx = asReadTx(tx);
  for (const row of slots) {
    try {
      const m = parseManifest(row.manifest);
      const verdict = await revalidateManifest(readTx, m, 'teaching');
      if (verdict.kind !== 'valid') continue;
      const inputs = await manifestFactInputs(readTx, m.inputs);
      if (inputs.some(bi => held.has(bi.id))) continue;
      if (ports.requireRelevance) {
        const readable = await Promise.all(inputs.map(async input => {
          const node = await ports.openNode(input.id);
          return node?.witnesses.some(w => w.id === input.id && w.rev === input.rev && w.epoch === input.accessEpoch);
        }));
        if (!readable.length || !readable.every(Boolean)) continue;
      }
      authorized.push(row.value);
    } catch { /* fail-closed on malformed manifests */ }
  }
  const weights = deriveCognitivePprWeights(authorized, overrides);
  for (const id of held) weights.delete(id);
  return weights.size ? weights : undefined;
}

function graphCandidate(clue: {
  id: string; point: Point; witnesses: readonly Witness[]; concepts: readonly string[]; pprScore?: number
}, now: number): Candidate {
  return {
    id: clue.id, summary: clue.point.text, concepts: clue.concepts, tier: 'hot', occurredAt: now,
    importanceFloor: reranker.graphPrior.floor, pedagogicalValue: reranker.graphPrior.pedagogy,
    hits: 0, misses: 0, missStreak: 0, point: clue.point, witnesses: clue.witnesses,
    ...(clue.pprScore !== undefined ? { pprScore: clue.pprScore } : {}),
  };
}

function positiveFallbackScore(row: IndexCandidate, queryGrams: ReadonlySet<string>, anchorIds: ReadonlySet<string>) {
  if (typeof row.cosine === 'number' && row.cosine > 0) return row.cosine;
  const related = row.concepts.some(id => anchorIds.has(id)) || row.basis.some(id => anchorIds.has(id));
  const labelOverlap = row.tags.length ? Math.max(...row.tags.map(tag => dice(queryGrams, ngrams(tag)))) : 0;
  const { graph, lexical } = reranker.weights;
  const overlap = Math.max(labelOverlap, dice(queryGrams, ngrams(row.terms)));
  return (graph * Number(related) + lexical * overlap) / (graph + lexical);
}

export async function recallStudyCandidates(
  tx: RetrievalTransaction,
  input: { query: string; anchors: readonly string[] },
  ports: RetrievalPorts,
) {
  const heldArr = [...ports.held];
  const pgvec = await detectPgVector(tx);
  const now = ports.now ?? (pgvec.dbNow ? new Date(pgvec.dbNow.getTime() + 1) : new Date(Date.now() + 10));

  // Run Lane S (Filtered HNSW), Lane B (BM25/trgm), Lane T (Temporal Window), and Staleness Check in parallel.
  const [semanticRes, lexicalRaw, temporalRaw, staleness, extraCandidates] = await Promise.all([
    querySemanticLane(tx, now, heldArr, ports.embedding, pgvec),
    queryLexicalLane(tx, input.query, now, heldArr),
    queryRetrievalIndexText(asReadTx(tx), { mode: 'temporal', now, held: heldArr }),
    checkStalenessAndRawFallback(tx, now, heldArr, input.anchors),
    ports.loadExtraCandidates ? ports.loadExtraCandidates(input.anchors) : Promise.resolve([]),
  ]);

  const dedupeRows = (base: readonly IndexCandidate[], extra: readonly IndexCandidate[]) => {
    if (!extra.length) return [...base];
    const seen = new Set(base.map(rowKey));
    return [...base, ...extra.filter(r => !seen.has(rowKey(r)))];
  };
  const qTerms = queryTerms(input.query);
  const qGrams = ngrams(input.query);
  const extraLexical = input.query.trim()
    ? extraCandidates
        .map(row => {
          const text = row.terms.normalize('NFKC').toLowerCase();
          const token = qTerms.some(t => text.includes(t)) ? reranker.tokenMatch : 0;
          const score = Math.max(dice(qGrams, ngrams(row.terms)), token);
          return { row: { ...row, lexical: score }, score };
        })
        .filter(entry => entry.score >= reranker.lexicalFloor)
        .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id))
        .map(entry => entry.row)
    : [];

  const focused = ports.requireRelevance && Boolean(input.query.trim() || input.anchors.length);
  const matches = recallTextMatch(input.query);
  const anchors = new Set(input.anchors);
  const related = (row: IndexCandidate) => !focused || anchors.has(row.id) || row.concepts.some(id => anchors.has(id))
    || row.basis.some(id => anchors.has(id)) || matches(row.terms);
  const [semanticRows, lexicalRows, temporalRows, freshRawRows] = await Promise.all([
    filterCorrectedAttempts(tx, semanticRes.rows.filter(row => related(row) || (row.cosine ?? 0) >= MIN_SEMANTIC_SIMILARITY)),
    filterCorrectedAttempts(tx, lexicalRaw.filter(related)),
    filterCorrectedAttempts(tx, temporalRaw),
    filterCorrectedAttempts(tx, staleness.rawRows),
  ]);

  const markStale = (row: IndexCandidate): IndexCandidate => {
    if (!staleness.watermark.stale || (!row.causeId && !consolidatedTypes.has(row.type))) return row;
    const rowTick = BigInt(row.sourceMaxTick ?? '0');
    return rowTick < BigInt(staleness.watermark.latestRawTick) ? { ...row, stale: true } : row;
  };

  // Hydration is shared across lanes. Bind scores to the same revision and authorization epoch.
  const version = (r: IndexCandidate) => JSON.stringify([rowKey(r), r.id, r.type, r.rev, r.epoch]);
  const vectors = new Map(semanticRows.map(r => [version(r), r.cosine ?? 0]));
  const lexical = new Map([...extraLexical, ...lexicalRows].map(r => [version(r), r.lexical]));
  const opened = new Map<string, Candidate | null>();
  const hydrate = async (rawRow: IndexCandidate, pprScore?: number) => {
    const row = markStale(rawRow);
    if ([row.id, ...row.basis, ...(row.sourceIds ?? [])].some(id => ports.held.has(id))) return;
    const cached = opened.get(rowKey(row));
    if (cached !== undefined) {
      if (cached && pprScore !== undefined && (cached.pprScore ?? 0) < pprScore) {
        return { ...cached, pprScore };
      }
      return cached ?? undefined;
    }
    const view = await ports.openCandidate(row);
    const direct = view?.witnesses.some(w =>
      w.id === row.id && w.type === row.type && w.rev === row.rev && w.epoch === row.epoch);
    const memoryType = (row.causeId || row.type === 'companion.memoryAssertion' || row.type === 'learner.misconception') &&
      view?.point.topic === 'misconception' ? 'misconception' : row.type;
    const candidate: Candidate | undefined = view && !view.witnesses.some(ref => ports.held.has(ref.id)) ? {
      id: candidateId(row), summary: view.point.text, concepts: row.concepts, memoryType, tier: row.tier,
      point: {
        ...view.point, ...(row.conclusionTier ? { conclusionTier: row.conclusionTier } : {}), ...(row.stale ? { stale: true } : {}),
      },
      witnesses: view.witnesses, occurredAt: new Date(row.occurredAt).getTime(),
      ...(row.lastUsedAt ? { lastUsedAt: new Date(row.lastUsedAt).getTime() } : {}),
      semantic: direct ? vectors.get(version(row)) ?? 0 : 0,
      lexical: Math.max(dice(qGrams, ngrams(view.point.text)), direct ? lexical.get(version(row)) ?? 0 : 0),
      importanceFloor: row.floor, pedagogicalValue: Math.min(1, view.pedagogy + (row.examId ? reranker.examBonus : 0)),
      hits: row.hits, misses: row.misses, missStreak: row.streak,
      ...(row.conclusionTier ? { conclusionTier: row.conclusionTier } : {}), ...(row.stale ? { stale: true } : {}),
      ...(pprScore !== undefined ? { pprScore } : {}), ...(view.cluster ? { cluster: view.cluster } : {}),
      ...(row.validUntil ? { expiresAt: new Date(row.validUntil).toISOString() } : {}),
    } : undefined;
    opened.set(rowKey(row), candidate ?? null);
    return candidate;
  };

  const openList = async (ranked: readonly IndexCandidate[], limit: number, pprScores?: ReadonlyMap<string, number>) => {
    const result: Candidate[] = [];
    const seen = new Set<string>();
    for (const row of ranked) {
      const id = candidateId(row);
      if (seen.has(id)) continue;
      const pprScore = pprScores
        ? Math.max(pprScores.get(row.id) ?? 0, ...row.concepts.map(c => pprScores.get(c) ?? 0))
        : undefined;
      const candidate = await hydrate(row, pprScore);
      if (candidate) {
        seen.add(id);
        result.push(candidate);
      }
      if (result.length >= limit) break;
    }
    return result;
  };

  // Lane B (R2): Lexical
  const r2 = await openList(dedupeRows(lexicalRows, extraLexical.filter(related)), 10);

  // Lane G (R1): Strictly Row-Stochastic 15-Step Cognitive PPR
  // An index hit cannot seed the graph until its source has passed the same
  // recipient and lifecycle checks as a visible candidate. Hydration is memoized.
  const semanticSeeds = await openList(semanticRows, 4);
  const seeds = new Set(
    input.anchors.length
      ? input.anchors
      : [...new Set([...r2, ...semanticSeeds].flatMap(c => c.concepts))].slice(0, 4),
  );
  const cognitiveWeights = seeds.size ? await resolveCognitiveWeights(tx, staleness.cognitionSlots, ports) : undefined;
  const graph = await recallGraph(tx, [...seeds].slice(0, input.anchors.length ? 12 : 4), {
    ...ports, ...(cognitiveWeights ? { cognitiveWeights } : {}),
  });
  const graphIds = new Set(graph.nodeIds);
  const explained = new Set(graph.clues.flatMap(clue => clue.concepts));
  const hasUnexplainedSignal = (row: IndexCandidate) =>
    Boolean(input.query) || !row.concepts.some(id => explained.has(id)) || !names.has(row.type);

  const extraGraph = extraCandidates.filter(
    row => row.concepts.some(id => graphIds.has(id)) || row.basis.some(id => graphIds.has(id)),
  );
  const graphRows = dedupeRows(
    await filterCorrectedAttempts(tx, await queryGraphNodesLane(tx, [...graphIds], now, heldArr)),
    extraGraph,
  );
  const sortedGraphRows = graphRows
    .filter(hasUnexplainedSignal)
    .sort((a, b) => {
      const sa = Math.max(graph.ppr.scores.get(a.id) ?? 0, ...a.concepts.map(c => graph.ppr.scores.get(c) ?? 0));
      const sb = Math.max(graph.ppr.scores.get(b.id) ?? 0, ...b.concepts.map(c => graph.ppr.scores.get(c) ?? 0));
      return sb - sa || a.id.localeCompare(b.id);
    });
  const r1 = [
    ...graph.clues.map(clue => graphCandidate(clue, now.getTime())),
    ...await openList(sortedGraphRows, 12, graph.ppr.scores),
  ];

  // Lane S (R3): Semantic Filtered HNSW (or ngram fallback when no embedding was provided)
  let r3Candidates: IndexCandidate[];
  if (semanticSeeds.length > 0) {
    r3Candidates = semanticRows.filter(hasUnexplainedSignal);
  } else {
    const grams = ngrams(input.query);
    const pool = [...new Map([...lexicalRows, ...extraLexical, ...graphRows, ...temporalRows, ...extraCandidates]
      .map(r => [rowKey(r), r])).values()];
    r3Candidates = pool
      .filter(hasUnexplainedSignal)
      .filter(row => related(row) || row.concepts.some(id => graphIds.has(id)))
      .map(row => ({ row, score: positiveFallbackScore(row, grams, graphIds) }))
      .filter(entry => entry.score >= reranker.lexicalFloor)
      .sort((a, b) => b.score - a.score || b.row.lexical - a.row.lexical || a.row.id.localeCompare(b.row.id))
      .map(entry => entry.row);
  }
  const r3 = await openList(r3Candidates.slice(0, 48), 10);
  // R3 also includes lexical fallback. Its hydrated candidate may have been cached by R1/R2.
  const vectorMatches = r3.flatMap(candidate => {
    const { factRef: ref } = candidate.point;
    if (!ref || opened.get(ref.id) !== candidate) return [];
    const row = semanticRows.find(r => r.id === ref.id && r.rev === ref.rev);
    if (!row || row.cosine == null || !Number.isFinite(row.cosine) || row.cosine <= 0) return [];
    return candidate.witnesses.filter(w => w.id === row.id && w.rev === row.rev && w.epoch === row.epoch && w.type === row.type);
  });

  // Lane T (R4): Stratified Temporal Window + Staleness-Aware Fresh Raw Facts
  const r4 = await openList(dedupeRows([...freshRawRows, ...temporalRows], extraCandidates).filter(related), 10);

  const lanes: Record<RetrievalChannel, Candidate[]> = { R1: r1, R2: r2, R3: r3, R4: r4 };
  const ranked = rankRetrieval(lanes, !!input.anchors.length, now.getTime(), 12, {
    singleConceptFocus: new Set(input.anchors).size === 1,
  });

  return {
    graph: graph.graph,
    ppr: { steps: graph.ppr.steps, damping: graph.ppr.damping, massSum: graph.ppr.massSum, maxRowSumError: graph.ppr.maxRowSumError },
    hnswUsed: semanticRes.hnswUsed,
    vectorMatches,
    staleFallbackUsed: staleness.staleFallbackUsed,
    watermark: [staleness.watermark] as readonly StalenessWatermark[],
    items: ranked.map(({ candidate, channels }) => ({
      point: candidate.point, witnesses: candidate.witnesses, concepts: candidate.concepts, channels,
      ...(candidate.conclusionTier ? { conclusionTier: candidate.conclusionTier } : {}),
      ...(candidate.stale ? { stale: true } : {}),
      ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
    })),
  };
}
