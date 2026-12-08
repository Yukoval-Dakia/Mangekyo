import { createGuidedToolError } from '../../packages/contracts/tool-error.ts';
import { canonicalJsonString } from './commands/canonical.ts';
import type { Actor, CommandHandler } from './commands/contracts.ts';
import { classifyKernelError, readAvailable } from './commands/errors.ts';
import { listActiveFactsByTypes } from './commands/fact-queries.ts';
import { findStoredCommand, insertPendingProposal } from './commands/handle.ts';
import {
  FactReadDeniedError, guardAccess, InvalidReadRequestError, snapshotFactReaders,
  type FactAccessActor, type FactAccessRef,
} from './commands/reads.ts';
import { lockLearner } from './db/learner.ts';
import type { Db, LearnerScope, ReadTransaction } from './db/types.ts';
import type { FactId, LearnerId, Tick } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { CommandReceipt, FactSnapshot, Json, JsonObject } from './declarations/types.ts';
import { assertDeletionWatermark, assertUnburned } from './lifecycle.ts';
import type {
  BusHandleEntry, BusHandleId, BusMutation, BusMutationOutcome, BusQuery, BusReadResult, BusRef,
  BusResolveOptions, BusWitness, PipelineBus, ToolError, ToolErrorCode,
} from './pipeline-contracts.ts';

export { guardAccess } from './commands/reads.ts';

type Project<T> = (snapshot: FactSnapshot) => T | undefined;
type BusActor<T, Preset extends string> = FactAccessActor & {
  readonly actor: Actor; readonly defaultPreset: Preset; readonly presets: ReadonlyMap<Preset, Project<T>>;
};
type StoredHandle = { entry: BusHandleEntry; witness: BusWitness };
type EdgeWitnessRef = FactAccessRef & { readonly rev: number; readonly accessEpoch: Tick };
type EdgeHopSpec = {
  readonly edgeType?: string; readonly kinds?: readonly string[];
  readonly maxHops?: 1 | 2; readonly allows?: (fact: FactSnapshot) => boolean;
};
type VecProbe = { readonly has_tbl: boolean; readonly has_half: boolean; readonly ext: string | null; readonly has_iter: boolean };

const ALLOWED_QUERY_KEYS = new Set(['types', 'limit', 'textQuery', 'vector', 'edgeHop', 'spoilerFilter']);
const RRF_K = 60, DEFAULT_EDGE_TYPE = 'content.knowledgeEdge';
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/, EPOCH_RE = /^(0|[1-9][0-9]{0,18})$/, IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const currentValues = `FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)`;
const currentForPurpose = `f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value'
  AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
  AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE (t.learner_id,t.id,t.kind)=(f.learner_id,f.id,'fact'))`;
const embJoin = `FROM retrieval_embeddings e
  JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(e.learner_id,e.fact_id,e.rev)
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)`;

async function lexicalCandidateIds(
  tx: ReadTransaction, types: readonly string[], purpose: string, query: string, tokens: readonly string[], limit: number,
): Promise<FactId[]> {
  const lower = query.toLowerCase();
  const excludeSql =
    'AND NOT EXISTS (SELECT 1 FROM retrieval_index ri WHERE ri.learner_id=f.learner_id' +
    ' AND ri.fact_id=f.id AND (ri.invalid_at IS NULL OR ri.invalid_at > now()))';
  const queryJsonb = async (excludeIndexed: boolean, max: number) => (await tx.query<{ id: FactId }>(
    `SELECT f.id ${currentValues} CROSS JOIN LATERAL (
       SELECT MAX(CASE WHEN strpos(t.value,$4)>0 THEN 2 ELSE 1 END) AS score
       FROM jsonb_path_query(r.data,'strict $.** ? (@.type() == "string")') val
       CROSS JOIN LATERAL (VALUES (lower(val #>> '{}'))) t(value)
       WHERE strpos(t.value,$4)>0 OR EXISTS (SELECT 1 FROM unnest($5::text[]) token WHERE strpos(t.value,token)>0)
     ) match WHERE ${currentForPurpose} AND f.type=ANY($2::text[]) AND match.score IS NOT NULL
       ${excludeIndexed ? excludeSql : ''}
     ORDER BY match.score DESC,f.id LIMIT $6`,
    [tx.learner, types, purpose, lower, tokens, max],
  )).rows.map(row => row.id);
  const { rows: [idx] } = await tx.query<{ present: boolean }>(`SELECT to_regclass('retrieval_index') IS NOT NULL AS present`);
  if (!idx?.present) return queryJsonb(false, limit);
  const tsQuery = [...new Set(tokens.map(t => t.replace(/[^\p{L}\p{N}]+/gu, '')).filter(Boolean))].map(t => `${t}:*`).join(' | ');
  const queryIndex = async (useTsv: boolean) => (await tx.query<{ id: FactId }>(
    `SELECT i.fact_id AS id FROM retrieval_index i
     JOIN facts f ON (f.learner_id,f.id)=(i.learner_id,i.fact_id)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE i.learner_id=$1 AND i.fact_type=ANY($2::text[]) AND (i.invalid_at IS NULL OR i.invalid_at > now())
       AND ${currentForPurpose} AND ${useTsv
         ? "i.search_tsv @@ to_tsquery('simple',$6)"
         : '(strpos(lower(i.alias_text),$4)>0 OR EXISTS (SELECT 1 FROM unnest($6::text[]) tok WHERE strpos(lower(i.alias_text),tok)>0))'}
     ORDER BY (CASE WHEN strpos(lower(i.alias_text),$4)>0 THEN 2 ELSE 1 END) DESC, i.fact_id LIMIT $5`,
    [tx.learner, types, purpose, lower, limit, useTsv ? tsQuery : tokens],
  )).rows.map(row => row.id);
  let ids = await queryIndex(Boolean(tsQuery));
  if (!ids.length && tsQuery) ids = await queryIndex(false);
  return ids.length >= limit ? ids : [...ids, ...await queryJsonb(true, limit - ids.length)];
}

async function semanticCandidates(
  tx: ReadTransaction, types: readonly string[], purpose: string, vector: readonly number[], limit: number,
): Promise<Map<FactId, number>> {
  const scores = new Map<FactId, number>();
  const addScore = (id: FactId, s: number) => {
    if (s > 0 && s > (scores.get(id) ?? 0)) scores.set(id, s);
  };
  const { rows: [probe] } = await tx.query<VecProbe>(
    `SELECT to_regclass('retrieval_embeddings') IS NOT NULL AS has_tbl,
       EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('retrieval_embeddings')
         AND attname='vec_half' AND NOT attisdropped) AS has_half,
       (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' LIMIT 1) AS ext,
       EXISTS (SELECT 1 FROM pg_settings WHERE name='hnsw.iterative_scan') AS has_iter`,
  ).catch(() => ({ rows: [] as VecProbe[] }));
  if (probe?.has_tbl && probe.has_half && probe.ext && IDENT_RE.test(probe.ext) && vector.length === 512) {
    if (probe.has_iter) await tx.query('SET LOCAL hnsw.iterative_scan = relaxed_order').catch(() => {});
    const op = `e.vec_half OPERATOR(${probe.ext}.<=>) $4::${probe.ext}.halfvec(512)`;
    const { rows } = await tx.query<{ id: FactId; score: number }>(
      `SELECT e.fact_id AS id, GREATEST(0::real, (1 - (${op}))::real) AS score ${embJoin}
       WHERE e.learner_id=$1 AND f.type=ANY($2::text[]) AND e.vec_half IS NOT NULL AND ${currentForPurpose}
       ORDER BY ${op} ASC LIMIT $5`,
      [tx.learner, types, purpose, `[${vector.join(',')}]`, limit],
    );
    for (const r of rows) addScore(r.id, r.score);
  } else if (probe?.has_tbl) {
    const { rows } = await tx.query<{ id: FactId; vec: number[] }>(
      `SELECT e.fact_id AS id, e.vec ${embJoin}
       WHERE e.learner_id=$1 AND f.type=ANY($2::text[]) AND e.dim=$4 AND ${currentForPurpose}
       ORDER BY f.changed_tick DESC, e.fact_id LIMIT $5`,
      [tx.learner, types, purpose, vector.length, Math.min(256, Math.max(limit * 4, 64))],
    );
    for (const r of rows) addScore(r.id, cosineSimilarity(vector, r.vec));
  }
  if (scores.size < limit) {
    const excl = probe?.has_tbl
      ? 'AND NOT EXISTS (SELECT 1 FROM retrieval_embeddings re WHERE (re.learner_id,re.fact_id,re.rev)=(f.learner_id,f.id,f.current_rev))'
      : '';
    const { rows } = await tx.query<{ id: FactId; score: number }>(
      `SELECT f.id, (sim.dot/sqrt(sim.norm*sim.query_norm))::real AS score ${currentValues}
       CROSS JOIN LATERAL (VALUES (CASE WHEN jsonb_typeof(r.data->'embedding')='array' THEN r.data->'embedding'
         WHEN jsonb_typeof(r.data#>'{embedding,vector}')='array' THEN r.data#>'{embedding,vector}'
         WHEN jsonb_typeof(r.data#>'{entity,embedding}')='array' THEN r.data#>'{entity,embedding}' ELSE '[]'::jsonb END)) e(vec)
       CROSS JOIN LATERAL (
         SELECT count(*) AS dim,sum(k.x*q.val) AS dot,sum(k.x*k.x) AS norm,sum(q.val*q.val) AS query_norm
         FROM jsonb_array_elements(e.vec) WITH ORDINALITY a(val,i) JOIN unnest($4::numeric[]) WITH ORDINALITY q(val,i) USING (i)
         CROSS JOIN LATERAL (VALUES (CASE WHEN jsonb_typeof(a.val)='number' THEN (a.val #>> '{}')::numeric END)) k(x)
         WHERE k.x IS NOT NULL
       ) sim
       WHERE ${currentForPurpose} AND f.type=ANY($2::text[]) AND jsonb_array_length(e.vec)=cardinality($4::numeric[])
         ${excl} AND sim.dim=cardinality($4::numeric[]) AND sim.dot>0
       ORDER BY sim.dot/sqrt(sim.norm*sim.query_norm) DESC,f.id LIMIT $5`,
      [tx.learner, types, purpose, vector, limit - scores.size],
    );
    for (const r of rows) if (!scores.has(r.id)) addScore(r.id, r.score);
  }
  return scores;
}

async function candidateFactIds(
  tx: ReadTransaction, types: readonly string[], purpose: string,
  query: string, tokens: readonly string[], vector: readonly number[] | undefined, limit: number,
) {
  const lexical = query ? lexicalCandidateIds(tx, types, purpose, query, tokens, limit) : undefined;
  const semantic = vector?.length && vector.every(Number.isFinite)
    ? semanticCandidates(tx, types, purpose, vector, limit) : undefined;
  const [lexIds, semScores] = await Promise.all([lexical, semantic]);
  return { ids: [...(lexIds ?? []), ...(semScores ? semScores.keys() : [])], semScores: semScores ?? new Map<FactId, number>() };
}

async function incidentEdgeIds(tx: ReadTransaction, type: string, purpose: string, frontier: readonly FactId[], kinds: readonly string[]) {
  const { rows } = await tx.query<{ id: FactId }>(
    `SELECT f.id ${currentValues}
     CROSS JOIN LATERAL (VALUES (CASE WHEN jsonb_typeof(r.data->'edge')='object' THEN r.data->'edge' ELSE r.data END)) e(data)
     CROSS JOIN LATERAL (VALUES (e.data ?| ARRAY['from_ref','to_ref'])) shape(unified)
     CROSS JOIN LATERAL (VALUES (CASE WHEN shape.unified THEN e.data->'from_ref' ELSE e.data->'from' END,
                                CASE WHEN shape.unified THEN e.data->'to_ref' ELSE e.data->'to' END)) p(a,b)
     WHERE ${currentForPurpose} AND f.type=$2
       AND (cardinality($5::text[])=0 OR e.data->>'kind'=ANY($5::text[]))
       AND (COALESCE(p.a#>>'{sourceUse,id}',p.a->>'id',p.a#>>'{}')=ANY($4::text[])
         OR COALESCE(p.b#>>'{sourceUse,id}',p.b->>'id',p.b#>>'{}')=ANY($4::text[]))
     ORDER BY f.id LIMIT $6`,
    [tx.learner, type, purpose, frontier, kinds, Math.min(800, Math.max(64, frontier.length * 16))],
  );
  return rows.map(row => row.id);
}

export const createToolError = (
  code: ToolErrorCode, message: string, next: { readonly tool: string; readonly args: JsonObject }, candidates: readonly string[] = [],
): ToolError => createGuidedToolError(code, message, next, candidates);

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!, bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  return normA > 0 && normB > 0 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

export function rrfFuse(rankedLists: readonly (readonly string[])[], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) list.forEach((id, idx) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + idx + 1)));
  return scores;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const asVector = (v: unknown): readonly number[] | undefined => Array.isArray(v) && v.every(n => typeof n === 'number' && Number.isFinite(n)) ? v : undefined;
const asFactId = (v: unknown): FactId | undefined => typeof v === 'string' && ULID_RE.test(v) ? v as FactId : undefined;
const extractEmbedding = (v: unknown) => {
  const rec = asRecord(v);
  return rec
    ? asVector(rec.embedding) ?? asVector(asRecord(rec.embedding)?.vector) ?? asVector(asRecord(rec.entity)?.embedding)
    : undefined;
};

function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (!normalized) return [];
  const grams = new Set<string>(normalized.split(/[\s,.;:!?()[\]{}"'`/\\|+-]+/).filter(Boolean));
  const compact = normalized.replace(/\s+/g, '');
  for (let i = 0; i <= compact.length - 2; i += 1) grams.add(compact.slice(i, i + 2));
  return [...grams].slice(0, 48);
}

function lexicalOverlapScore(text: string, rawQuery: string, tokens: readonly string[]): number {
  const lower = text.toLowerCase();
  const base = rawQuery.trim() && lower.includes(rawQuery.toLowerCase().trim()) ? 2 : 0;
  return tokens.length ? base + tokens.filter(token => lower.includes(token)).length / tokens.length : base;
}

function readEdgeWitness(value: unknown): EdgeWitnessRef | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const { rev, mode = 'pinned', learner, type, accessEpoch: rawEpoch } = record;
  const id = asFactId(record.id);
  const accessEpoch = typeof rawEpoch === 'number' && Number.isSafeInteger(rawEpoch) && rawEpoch >= 0 ? String(rawEpoch) : rawEpoch;
  if (!id || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1 || rev > 2_147_483_647 ||
      typeof accessEpoch !== 'string' || !EPOCH_RE.test(accessEpoch) || (mode !== 'pinned' && mode !== 'following') ||
      (learner !== undefined && typeof learner !== 'string') || (type !== undefined && typeof type !== 'string')) return undefined;
  return {
    id, rev, accessEpoch: accessEpoch as Tick, mode,
    ...(learner === undefined ? {} : { learner: learner as LearnerId }), ...(type === undefined ? {} : { type }),
  };
}

function readEdgeEndpoint(value: unknown): { id: FactId; witness?: EdgeWitnessRef } | undefined {
  const record = asRecord(value);
  if (record && ['sourceUse', 'rev', 'accessEpoch', 'mode'].some(key => key in record)) {
    const witness = readEdgeWitness('sourceUse' in record ? record.sourceUse : record);
    return witness ? { id: witness.id, witness } : undefined;
  }
  const id = asFactId(record ? record.id : value);
  return id ? { id } : undefined;
}

function readTraversalEdge(snapshot: FactSnapshot) {
  const record = asRecord(snapshot.value);
  const edge = asRecord(record?.edge) ?? record;
  if (!edge || typeof edge.kind !== 'string') return undefined;
  const unified = 'from_ref' in edge || 'to_ref' in edge;
  const from = readEdgeEndpoint(unified ? edge.from_ref : edge.from);
  const to = readEdgeEndpoint(unified ? edge.to_ref : edge.to);
  if (!from || !to) return undefined;
  const witnesses: EdgeWitnessRef[] = [];
  for (const key of ['sourceUses', 'basis'] as const) {
    if (!(key in edge)) continue;
    if (!Array.isArray(edge[key])) return undefined;
    const parsed = edge[key].map(readEdgeWitness);
    if (parsed.some(w => !w)) return undefined;
    witnesses.push(...(parsed as EdgeWitnessRef[]));
  }
  if (snapshot.type === DEFAULT_EDGE_TYPE && !witnesses.length) return undefined;
  if ('verification' in edge) {
    const verification = readEdgeWitness(edge.verification);
    if (!verification) return undefined;
    witnesses.push(verification);
  }
  if (from.witness) witnesses.push(from.witness);
  if (to.witness) witnesses.push(to.witness);
  return { fromId: from.id, toId: to.id, kind: edge.kind, witnesses };
}

async function traverseAuthorizedEdges<T, Preset extends string>(
  tx: ReadTransaction, actor: BusActor<T, Preset>, seedIds: readonly FactId[], options: EdgeHopSpec,
): Promise<{ neighborIds: FactId[]; edgeWitnesses: BusWitness[] }> {
  if (!seedIds.length) return { neighborIds: [], edgeWitnesses: [] };
  const edgeType = options.edgeType ?? DEFAULT_EDGE_TYPE;
  const maxHops = options.maxHops ?? 1;
  const allowedKinds = options.kinds?.length ? new Set(options.kinds) : undefined;
  const reader = snapshotFactReaders(tx)(actor.purpose, fact => actor.maySend(fact) === true && (options.allows?.(fact) ?? true));
  const allowed = new Map<FactId, boolean>();
  const canTraverse = async (id: FactId) => {
    const cached = allowed.get(id);
    if (cached !== undefined) return cached;
    const permit = (await readAvailable(() => reader.fact(id, { mode: 'following' }))) !== undefined;
    allowed.set(id, permit);
    return permit;
  };
  const visited = new Set<FactId>();
  for (const seed of seedIds) if (await canTraverse(seed)) visited.add(seed);
  let frontier = new Set(visited);
  const usedWitnesses = new Map<string, BusWitness>();
  const discovered: FactId[] = [];
  for (let hop = 0; hop < maxHops && frontier.size > 0; hop += 1) {
    const nextFrontier = new Set<FactId>();
    const ids = await incidentEdgeIds(tx, edgeType, actor.purpose, [...frontier], options.kinds ?? []);
    await reader.preloadFollowing(ids);
    for (const id of ids) {
      await readAvailable(async () => {
        const snapshot = await reader.fact(id, { mode: 'following' });
        const edge = readTraversalEdge(snapshot);
        if (!edge || (allowedKinds && !allowedKinds.has(edge.kind))) return;
        const candidate = frontier.has(edge.fromId) ? edge.toId : frontier.has(edge.toId) ? edge.fromId : undefined;
        if (!candidate || !(await canTraverse(candidate))) return;
        const witnesses: BusWitness[] = [{ ...snapshot.ref, type: snapshot.type, accessEpoch: snapshot.accessEpoch, mode: 'following' }];
        for (const ref of edge.witnesses) {
          const { ref: opened, type, accessEpoch } = await reader.reopen(ref);
          witnesses.push({ ...opened, type, accessEpoch, mode: ref.mode });
        }
        for (const w of witnesses) usedWitnesses.set(`${w.id}:${w.rev}:${w.accessEpoch}:${w.mode}`, w);
        if (!visited.has(candidate)) {
          visited.add(candidate);
          nextFrontier.add(candidate);
          discovered.push(candidate);
        }
      });
    }
    frontier = nextFrontier;
  }
  return { neighborIds: discovered, edgeWitnesses: [...usedWitnesses.values()] };
}

export function classifyMutationToolError(error: unknown, fallbackNext: { readonly tool: string; readonly args: JsonObject }): ToolError {
  const { kind, reason } = classifyKernelError(error);
  if (kind === 'denied' && reason === 'changed') return createToolError('basis_stale', '引用的版本或代次已变化，请重新读取。', fallbackNext);
  if (kind === 'not_found') return createToolError('not_found', '找不到目标事实或关联引用。', fallbackNext, []);
  if (kind === 'revision_conflict' || kind === 'already_exists') return createToolError('version_conflict', '目标版本已更新，请读取最新版本后重试。', fallbackNext);
  if (kind === 'retracted' || kind === 'denied') return createToolError('access_revoked', '目标记录已撤回或未授权当前用途。', fallbackNext);
  return createToolError('invalid_args', error instanceof Error ? error.message : '写入参数未通过校验。', fallbackNext);
}

const hopOptions = (
  spec: { readonly edgeType?: string; readonly kinds?: readonly string[]; readonly hops?: 1 | 2; readonly maxHops?: 1 | 2 },
  allows?: EdgeHopSpec['allows'],
): EdgeHopSpec => ({
  ...(spec.edgeType && { edgeType: spec.edgeType }), ...(spec.kinds && { kinds: spec.kinds }),
  ...((spec.maxHops ?? spec.hops) && { maxHops: spec.maxHops ?? spec.hops }), ...(allows && { allows }),
});

function readScope<T, Preset extends string>(tx: ReadTransaction, actor: BusActor<T, Preset>, handleStore: Map<BusHandleId, StoredHandle>) {
  const projection = (preset: Preset) => {
    const project = actor.presets.get(preset);
    if (!project) throw new InvalidReadRequestError('Unknown read preset');
    return project;
  };
  const projectFact = (snapshot: FactSnapshot, mode: BusRef['mode'], project: Project<T>, spoilerFilter?: BusQuery['spoilerFilter']) => {
    if (spoilerFilter && !spoilerFilter(snapshot)) throw new FactReadDeniedError('recipient', 'Fact filtered by spoiler guard');
    const item = project(snapshot);
    if (item === undefined) throw new FactReadDeniedError('recipient', 'Fact is unavailable in this preset');
    return { item, witness: { ...snapshot.ref, type: snapshot.type, accessEpoch: snapshot.accessEpoch, mode } as BusWitness, snapshot };
  };
  const open = async (ref: BusRef, project: Project<T>, spoilerFilter?: BusQuery['spoilerFilter']) =>
    projectFact(await guardAccess(tx, ref, actor), ref.mode, project, spoilerFilter);

  async function resolve(refs: readonly BusRef[], preset: Preset, options?: BusResolveOptions): Promise<BusReadResult<T>> {
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 8) throw new InvalidReadRequestError('Resolve requires one to eight references');
    const project = projection(preset);
    const items: T[] = [], witnesses: BusWitness[] = [], openedIds: FactId[] = [];
    const handles: Record<BusHandleId, Omit<BusHandleEntry, 'content'>> = {};
    for (const ref of refs) {
      const opened = await open(ref, project);
      let item: T = opened.item;
      if (options?.overlay && asRecord(item)) {
        const liveOverlay = await options.overlay(opened.snapshot);
        if (liveOverlay) {
          const stickyPart = asRecord(opened.snapshot.value)?.stickyOverrides as JsonObject | undefined;
          item = { ...(item as Record<string, unknown>), overlay: { ...liveOverlay, ...stickyPart } } as T;
        }
      }
      witnesses.push(opened.witness);
      openedIds.push(opened.snapshot.ref.id);
      if (options?.materializeThresholdBytes !== undefined) {
        const serialized = JSON.stringify(item);
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (bytes > options.materializeThresholdBytes) {
          const handleId = `@res_${stableId('bus-handle', opened.snapshot.ref.id, String(opened.snapshot.ref.rev), opened.witness.accessEpoch, opened.witness.mode, preset, serialized).slice(0, 16)}` as BusHandleId;
          const stub = { handle: handleId, id: opened.snapshot.ref.id, rev: opened.snapshot.ref.rev, type: opened.snapshot.type, bytes, preview: serialized.slice(0, 240) };
          handleStore.set(handleId, { entry: { ...stub, content: serialized }, witness: opened.witness });
          handles[handleId] = stub;
          continue;
        }
      }
      items.push(item);
    }
    let expandedWitnesses: BusWitness[] | undefined;
    if (options?.expandEdges) {
      const hopped = await traverseAuthorizedEdges(tx, actor, openedIds, hopOptions(options.expandEdges));
      expandedWitnesses = [...hopped.edgeWitnesses];
      for (const neighborId of hopped.neighborIds.slice(0, 16)) {
        const neighbor = await readAvailable(() => open({ id: neighborId, mode: 'following' }, project));
        if (neighbor) expandedWitnesses.push(neighbor.witness);
      }
    }
    return { items, witnesses, ...(expandedWitnesses ? { expandedWitnesses } : {}), ...(Object.keys(handles).length ? { handles } : {}) };
  }

  async function query(filter: BusQuery): Promise<BusReadResult<T>> {
    if (!filter || typeof filter !== 'object' || Object.keys(filter).some(key => !ALLOWED_QUERY_KEYS.has(key)) ||
        !Array.isArray(filter.types) || !filter.types.every(type => typeof type === 'string' && type.length > 0)) {
      throw new InvalidReadRequestError('Query requires a fact type filter');
    }
    const limit = filter.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new InvalidReadRequestError('Query limit must be between one and 100');
    const project = projection(actor.defaultPreset);
    const candidateLimit = Math.min(800, Math.max(64, limit * 8));
    const reader = snapshotFactReaders(tx)(actor.purpose, fact => actor.maySend(fact));
    const text = filter.textQuery?.trim() ?? '';
    if (!text && !filter.vector?.length && !filter.edgeHop) {
      const items: T[] = [], witnesses: BusWitness[] = [];
      const { rows } = await listActiveFactsByTypes(tx, { types: filter.types, purpose: actor.purpose, limit: candidateLimit });
      await reader.preloadFollowing(rows.map(row => row.id));
      for (const { id } of rows) {
        const projected = await readAvailable(async () => projectFact(await reader.fact(id, { mode: 'following' }), 'following', project, filter.spoilerFilter));
        if (!projected) continue;
        items.push(projected.item);
        witnesses.push(projected.witness);
        if (items.length === limit) break;
      }
      return { items, witnesses };
    }
    const hopped = filter.edgeHop ? await traverseAuthorizedEdges(tx, actor, filter.edgeHop.fromIds, hopOptions(filter.edgeHop, filter.spoilerFilter)) : undefined;
    const neighborIds = new Set(hopped?.neighborIds);
    const tokens = tokenizeQuery(text);
    const lexical: { id: FactId; score: number }[] = [], semantic: typeof lexical = [];
    const candidates = new Map<FactId, { item: T; witness: BusWitness }>();
    const candidateRes = await candidateFactIds(tx, filter.types, actor.purpose, text, tokens, filter.vector, candidateLimit);
    const ids = new Set([...candidateRes.ids, ...(hopped?.neighborIds.slice(0, candidateLimit) ?? [])]);
    await reader.preloadFollowing([...ids]);
    for (const id of ids) {
      await readAvailable(async () => {
        const snapshot = await reader.fact(id, { mode: 'following' });
        if (!filter.types.includes(snapshot.type)) return;
        const { item, witness } = projectFact(snapshot, 'following', project, filter.spoilerFilter);
        const textScore = text ? lexicalOverlapScore(JSON.stringify(item), text, tokens) : 0;
        const embedding = filter.vector?.length ? extractEmbedding(snapshot.value) : undefined;
        const vectorScore = filter.vector
          ? (embedding ? cosineSimilarity(filter.vector, embedding) : (candidateRes.semScores.get(id) ?? 0))
          : 0;
        if (textScore > 0) lexical.push({ id, score: textScore });
        if (vectorScore > 0) semantic.push({ id, score: vectorScore });
        if (textScore > 0 || vectorScore > 0 || neighborIds.has(id)) candidates.set(id, { item, witness });
      });
    }
    const ranked = (scores: typeof lexical) => scores.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).map(entry => entry.id);
    const orderedIds = [...rrfFuse([ranked(lexical), ranked(semantic), (hopped?.neighborIds ?? []).filter(id => candidates.has(id))]).entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit).map(([id]) => id as FactId);
    const entries = orderedIds.map(id => candidates.get(id)).filter((e): e is { item: T; witness: BusWitness } => Boolean(e));
    return { items: entries.map(e => e.item), witnesses: entries.map(e => e.witness), ...(hopped?.edgeWitnesses.length ? { expandedWitnesses: hopped.edgeWitnesses } : {}) };
  }
  return { query, resolve };
}

type HostScope = LearnerScope & { readonly db: Db };

export function createBusScope<T, Preset extends string>(tx: ReadTransaction, actor: BusActor<T, Preset>): Pick<PipelineBus<T, Preset>, 'query' | 'resolve' | 'openHandle'>;
export function createBusScope<T, Preset extends string>(host: HostScope, actor: BusActor<T, Preset>, handle: CommandHandler): PipelineBus<T, Preset>;
export function createBusScope<T, Preset extends string>(
  host: ReadTransaction | HostScope, actor: BusActor<T, Preset>, handle?: CommandHandler,
): Pick<PipelineBus<T, Preset>, 'query' | 'resolve' | 'openHandle'> | PipelineBus<T, Preset> {
  const handleStore = new Map<BusHandleId, StoredHandle>();
  async function openHandle(tx: ReadTransaction, handleId: BusHandleId) {
    const stored = handleStore.get(handleId);
    if (!stored) return undefined;
    if (await readAvailable(() => guardAccess(tx, stored.witness, actor))) return stored.entry;
    handleStore.delete(handleId);
    return undefined;
  }
  if (!('db' in host)) return { ...readScope(host, actor, handleStore), openHandle: (handleId: BusHandleId) => openHandle(host, handleId) };
  if (!handle) throw new Error('A writable bus requires the host command handler');
  const { db, learner } = host;
  const scope = { learner };
  const mutate = ({ id, type, input, deletionWatermark }: BusMutation) => handle({
    learner, actor: actor.actor, purpose: actor.purpose, id, type, input,
    ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
  });
  async function mutateSafe(
    command: BusMutation,
    fallbackNext: { readonly tool: string; readonly args: JsonObject } = { tool: 'open_learning', args: command.targetId ? { refs: [command.targetId] } : {} },
  ): Promise<BusMutationOutcome<CommandReceipt>> {
    const isRed = (command.autonomyTier ?? (actor.actor === 'learner' ? 1 : 2)) >= 3 && actor.actor !== 'learner';
    try {
      if (command.targetId !== undefined) {
        const target = await db.snapshot(scope, tx => guardAccess(tx, { id: command.targetId!, mode: 'following' }, actor));
        if (command.expectedRev !== undefined && target.ref.rev !== command.expectedRev) {
          return createToolError('version_conflict', 'expected_rev 与当前版本不一致，请先读取最新版本。', fallbackNext);
        }
      }
      if (isRed) {
        const envelope = canonicalJsonString({ actor: actor.actor, purpose: actor.purpose, input: command.input });
        const receipt = await db.tx(scope, async tx => {
          await lockLearner(tx, learner);
          if (command.deletionWatermark !== undefined) await assertDeletionWatermark(tx, command.deletionWatermark);
          await assertUnburned(tx, 'command', [command.id]);
          const existing = await findStoredCommand(tx, learner, command.id);
          if (existing) {
            if (existing.type !== command.type || canonicalJsonString(existing.input as Json) !== envelope) {
              throw new Error('Command id already exists with a different payload');
            }
            return existing.receipt as CommandReceipt;
          }
          return insertPendingProposal(tx, {
            learner, actor: actor.actor, purpose: actor.purpose, id: command.id, type: command.type, input: command.input,
          });
        });
        return {
          ok: true, autonomy: 'red', confirmationRequired: true, receipt,
          proposalId: receipt.proposals[0] ?? receipt.commandId, warnings: ['高影响变更需学习者显式确认后执行。'],
        };
      }
      const receipt = await mutate(command);
      if (receipt.state === 'proposed') return { ok: true, autonomy: 'yellow', receipt, proposalId: receipt.proposals[0] ?? receipt.commandId };
      if (receipt.state === 'rejected') return createToolError('invalid_args', '变更被策略拒绝。', fallbackNext);
      return { ok: true, autonomy: 'green', receipt, undoToken: receipt.commandId };
    } catch (error) {
      return classifyMutationToolError(error, fallbackNext);
    }
  }
  return {
    query: (filter: BusQuery) => db.snapshot(scope, tx => readScope(tx, actor, handleStore).query(filter)),
    resolve: (refs: readonly BusRef[], preset: Preset, options?: BusResolveOptions) => db.snapshot(scope, tx => readScope(tx, actor, handleStore).resolve(refs, preset, options)),
    mutate, mutateSafe,
    openHandle: (handleId: BusHandleId) => db.snapshot(scope, tx => openHandle(tx, handleId)),
  };
}
