import { cosineSimilarity, dice, ngrams, rankRetrieval, type RankingCandidate, type Tier } from './ranking.ts';
import { recallGraph, type GraphPorts } from './retrieval-graph.ts';
import type { Point, RetrievalChannel, RetrievalTransaction, Witness } from './types.ts';

type IndexCandidate = {
  id: string; rev: number; epoch: string; type: string; tier: Tier;
  concepts: string[]; terms: string; tags: string[]; occurredAt: Date | string; lastUsedAt?: Date | string | null; validUntil: Date | string | null;
  floor: number; hits: number; misses: number; streak: number; basis: string[];
  lexical: number; recentRank: number | null; examId: string | null; vec?: number[] | null;
};
export type RetrievedPoint = {
  point: Point;
  witnesses: readonly Witness[];
  pedagogy: number;
  cluster?: string;
};
type Candidate = RankingCandidate & {
  point: Point;
  witnesses: readonly Witness[];
  expiresAt?: string;
};

const names = new Set(['content.asset', 'content.knowledgeName', 'activity.workspaceEntry']);
const candidateId = (row: IndexCandidate) => (names.has(row.type) ? row.concepts[0] : undefined) ?? row.id;

export type RetrievalPorts = GraphPorts & {
  readonly openCandidate: (row: IndexCandidate) => Promise<RetrievedPoint | undefined>;
  readonly embedding?: { model: string; vector: readonly number[] };
  readonly now?: Date;
  readonly held: ReadonlySet<string>;
};

export function queryTerms(query: string) {
  const words = query.normalize('NFKC').toLowerCase().match(/[a-z0-9_]+/gu) ?? [];
  return [...new Set([...words, ...[...ngrams(query)].filter(token => /\p{Script=Han}/u.test(token))])].slice(0, 128);
}

function positiveScore(row: IndexCandidate, queryGrams: ReadonlySet<string>, anchorIds: ReadonlySet<string>, vector?: readonly number[]) {
  if (vector && row.vec) return Math.max(0, cosineSimilarity(vector, row.vec));
  const related = row.concepts.some(id => anchorIds.has(id)) || row.basis.some(id => anchorIds.has(id));
  const labelOverlap = row.tags.length ? Math.max(...row.tags.map(tag => dice(queryGrams, ngrams(tag)))) : 0;
  return Math.min(1, 0.55 * Number(related) + 0.45 * dice(queryGrams, ngrams(row.terms)) + 0.15 * labelOverlap);
}

async function candidatePool(tx: RetrievalTransaction, query: string, now: Date, held: readonly string[], embedding?: RetrievalPorts['embedding']) {
  const { rows } = await tx.query<IndexCandidate>(
    `WITH query AS (SELECT CASE WHEN $2='' THEN NULL ELSE to_tsquery('simple',$2) END AS terms),
      corrections AS (
        SELECT r.data#>>'{attempt,id}' AS attempt_id,r.data#>>'{attempt,rev}' AS rev,
          r.data->>'accessEpoch' AS epoch,r.data->>'itemId' AS item_id
        FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.workbookCorrection' AND f.retracted_rev IS NULL
          AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all']
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
      ), eligible AS MATERIALIZED (
        SELECT i.*, f.access_epoch, f.changed_tick
        FROM retrieval_index i
        JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
        WHERE i.learner_id=$1 AND i.tier<>'cold' AND i.valid_at<=$3
          AND (i.invalid_at IS NULL OR i.invalid_at>$3) AND (i.valid_until IS NULL OR i.valid_until>$3)
          AND NOT (i.fact_id=ANY($4::text[]) OR i.basis_ids && $4::text[])
          AND f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all']
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=i.learner_id AND t.kind='fact' AND t.id=i.fact_id)
          AND (i.fact_type<>'activity.workbookAttempt' OR EXISTS (
            SELECT 1 FROM jsonb_path_query(r.data,'$.feedback[*] ? (@.result == "incorrect" || @.result == "partial")') item
            WHERE NOT EXISTS (SELECT 1 FROM corrections c WHERE c.attempt_id=i.fact_id AND c.rev=i.rev::text
              AND c.epoch=f.access_epoch::text AND c.item_id=item->>'questionId')))
      ), exam_scope AS MATERIALIZED (
        SELECT f.id,lower(topic) AS topic FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.data->'scope')='array' THEN r.data->'scope' ELSE '[]'::jsonb END) topic
        WHERE f.learner_id=$1 AND f.type='plan.rule' AND f.retracted_rev IS NULL AND r.data->>'kind'='exam'
          AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all'] AND NOT f.id=ANY($4::text[])
          AND r.data->>'date' BETWEEN to_char($3::date,'YYYY-MM-DD') AND to_char($3::date+14,'YYYY-MM-DD')
          AND length(topic)>=2
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
        ORDER BY r.data->>'date',f.id,topic LIMIT 24
      ), recent AS (
        SELECT i.fact_id, exams.id AS exam_id,
          row_number() OVER (ORDER BY (exams.id IS NOT NULL) DESC,i.occurred_at DESC,i.recorded_tick DESC,i.fact_id)::int AS rank
        FROM eligible i LEFT JOIN LATERAL (
          SELECT e.id FROM exam_scope e WHERE position(e.topic IN lower(i.alias_text))>0 LIMIT 1
        ) exams ON true
        WHERE exams.id IS NOT NULL OR (i.occurred_at >= $3::timestamptz - interval '14 days'
          AND i.fact_type IN ('companion.memoryAssertion','companion.mistakeCrystal','learner.studyMark','activity.workbookAttempt'))
        ORDER BY rank LIMIT 24
      ), lexical_hits AS (
        SELECT i.fact_id, (CASE WHEN i.search_tsv@@q.terms THEN ts_rank_cd(i.search_tsv,q.terms,1) ELSE 0 END +
          retrieval_trgm($5,i.alias_text) * 0.4)::real AS score
        FROM retrieval_index i CROSS JOIN query q
        WHERE i.learner_id=$1 AND q.terms IS NOT NULL AND (i.search_tsv@@q.terms OR retrieval_trgm_match($5,i.alias_text))
      ), lexical AS MATERIALIZED (
        SELECT l.fact_id,l.score FROM lexical_hits l JOIN eligible i USING (fact_id)
        ORDER BY l.score DESC,l.fact_id LIMIT 48
      ), lexical_model AS MATERIALIZED (
        SELECT e.model,e.dim FROM lexical l JOIN retrieval_embeddings e ON e.learner_id=$1 AND e.fact_id=l.fact_id
        WHERE $6::text IS NULL ORDER BY l.score DESC,e.fact_id,e.model LIMIT 1
      )
      SELECT i.fact_id AS id,i.rev,i.fact_type AS type,i.access_epoch::text AS epoch,i.concept_ids AS concepts,
        CASE WHEN i.tier='hot' AND i.occurred_at<$3::timestamptz-interval '14 days' THEN 'warm' ELSE i.tier END AS tier,
        i.alias_text AS terms,i.tag_terms AS tags,i.basis_ids AS basis,i.occurred_at AS "occurredAt",i.last_used_at AS "lastUsedAt",i.valid_until AS "validUntil",
        i.importance_floor AS floor,i.utilization_hits AS hits,i.utilization_misses AS misses,i.miss_streak AS streak,
        COALESCE(l.score,0) AS lexical,r.rank AS "recentRank",r.exam_id AS "examId",e.vec
      FROM eligible i LEFT JOIN recent r USING (fact_id) LEFT JOIN lexical l USING (fact_id)
      LEFT JOIN lexical_model m ON true LEFT JOIN retrieval_embeddings e
        ON (e.learner_id,e.fact_id,e.rev)=(i.learner_id,i.fact_id,i.rev) AND e.model=COALESCE($6,m.model) AND e.dim=COALESCE($7,m.dim)
      ORDER BY (l.fact_id IS NOT NULL) DESC,(r.fact_id IS NOT NULL) DESC,i.occurred_at DESC,i.recorded_tick DESC,i.fact_id LIMIT 2000`,
    [tx.learner, queryTerms(query).join(' | '), now, held, query, embedding?.model ?? null, embedding?.vector.length ?? null],
  );
  return rows;
}

function graphCandidate(clue: Awaited<ReturnType<typeof recallGraph>>['clues'][number], now: number): Candidate {
  return { id: clue.id, summary: clue.point.text, concepts: clue.concepts, tier: 'hot', occurredAt: now, importanceFloor: 0.35,
    hits: 0, misses: 0, missStreak: 0, pedagogicalValue: 0.72, point: clue.point, witnesses: clue.witnesses };
}

export async function recallStudyCandidates(tx: RetrievalTransaction, input: { query: string; anchors: readonly string[]; maxSoft?: number }, ports: RetrievalPorts) {
  const now = ports.now ?? new Date();
  const rows = await candidatePool(tx, input.query, now, [...ports.held], ports.embedding);
  const opened = new Map<string, Candidate | null>();
  const hydrate = async (row: IndexCandidate) => {
    const cached = opened.get(row.id);
    if (cached !== undefined) return cached ?? undefined;
    const view = await ports.openCandidate(row);
    const memoryType = row.type === 'companion.memoryAssertion' && view?.point.topic === 'misconception' ? 'misconception' : row.type;
    const candidate: Candidate | undefined = view && !view.witnesses.some(ref => ports.held.has(ref.id)) ? {
      id: candidateId(row), summary: view.point.text, concepts: row.concepts, memoryType, tier: row.tier, point: view.point, witnesses: view.witnesses,
      occurredAt: new Date(row.occurredAt).getTime(),
      ...(row.lastUsedAt ? { lastUsedAt: new Date(row.lastUsedAt).getTime() } : {}),
      importanceFloor: row.floor, pedagogicalValue: Math.min(1, view.pedagogy + (row.examId ? 0.15 : 0)),
      hits: row.hits, misses: row.misses, missStreak: row.streak,
      ...(view.cluster ? { cluster: view.cluster } : {}),
      ...(row.validUntil ? { expiresAt: new Date(row.validUntil).toISOString() } : {}),
    } : undefined;
    opened.set(row.id, candidate ?? null);
    return candidate;
  };
  const open = async (ranked: readonly IndexCandidate[], limit: number) => {
    const result: Candidate[] = [];
    const seen = new Set<string>();
    for (const row of ranked) {
      const id = candidateId(row);
      if (seen.has(id)) continue;
      const candidate = await hydrate(row);
      if (candidate) {
        seen.add(id);
        result.push(candidate);
      }
      if (result.length >= limit) break;
    }
    return result;
  };
  const r2 = await open(rows.filter(row => row.lexical > 0).sort((left, right) => right.lexical - left.lexical), 10);
  const authorizedLexical = new Set(r2.map(candidate => candidate.id));
  const vector = ports.embedding?.vector ?? rows.find(row => row.vec?.length && authorizedLexical.has(candidateId(row)))?.vec ?? undefined;
  const seeds = new Set(input.anchors.length ? input.anchors : [...new Set(r2.flatMap(candidate => candidate.concepts))].slice(0, 3));
  const graph = await recallGraph(tx, [...seeds].slice(0, input.anchors.length ? 12 : 3), ports);
  const graphIds = new Set([...seeds, ...graph.nodeIds]);
  const explained = new Set(graph.clues.flatMap(clue => clue.concepts));
  const hasUnexplainedSignal = (row: IndexCandidate) => Boolean(input.query) || !row.concepts.some(id => explained.has(id)) ||
    !names.has(row.type);
  const r1 = [...graph.clues.map(clue => graphCandidate(clue, now.getTime())),
    ...await open(rows.filter(row => hasUnexplainedSignal(row) && (graphIds.has(row.id) || row.concepts.some(id => graphIds.has(id)))), 12)];
  const grams = ngrams(input.query);
  const r3Raw = rows.filter(hasUnexplainedSignal).map(row => ({ row, score: positiveScore(row, grams, graphIds, vector) }))
    .filter(result => result.score >= 0.07)
    .sort((left, right) => right.score - left.score || right.row.lexical - left.row.lexical || left.row.id.localeCompare(right.row.id));
  const r3 = await open(r3Raw.slice(0, 48).map(result => result.row), 10);
  const r4 = await open(rows.filter(row => row.recentRank !== null).sort((left, right) => left.recentRank! - right.recentRank!), 10);
  const lanes: Record<RetrievalChannel, Candidate[]> = { R1: r1, R2: r2, R3: r3, R4: r4 };
  return {
    graph: graph.graph,
    items: rankRetrieval(lanes, !!input.anchors.length, now.getTime(), input.maxSoft, {
      singleConceptFocus: new Set(input.anchors).size === 1,
    }).map(({ candidate, channels }) => ({
      point: candidate.point, witnesses: candidate.witnesses, concepts: candidate.concepts, channels,
      ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
    })),
  };
}
