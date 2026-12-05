import type { Actor, CommandHandler } from './commands/contracts.ts';
import { classifyKernelError, isFactUnavailable } from './commands/errors.ts';
import { listActiveFactsByTypes } from './commands/fact-queries.ts';
import {
  FactNotFoundError,
  FactReadDeniedError,
  guardAccess,
  InvalidReadRequestError,
  snapshotFactReaders,
  type FactAccessActor,
  type FactAccessRef,
} from './commands/reads.ts';
import type { Db, LearnerScope, ReadTransaction } from './db/types.ts';
import type { FactId, LearnerId, Tick } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { CommandReceipt, FactSnapshot, JsonObject } from './declarations/types.ts';
import type {
  BusEdgeHopFilter,
  BusHandleEntry,
  BusHandleId,
  BusMutation,
  BusMutationOutcome,
  BusQuery,
  BusReadResult,
  BusRef,
  BusResolveOptions,
  BusWitness,
  PipelineBus,
  ToolError,
  ToolErrorCode,
} from './pipeline-contracts.ts';

export { guardAccess } from './commands/reads.ts';

type Project<T> = (snapshot: FactSnapshot) => T | undefined;
type BusActor<T, Preset extends string> = FactAccessActor & {
  readonly actor: Actor;
  readonly defaultPreset: Preset;
  readonly presets: ReadonlyMap<Preset, Project<T>>;
};

const ALLOWED_QUERY_KEYS = new Set(['types', 'limit', 'textQuery', 'vector', 'edgeHop', 'spoilerFilter']);
const RRF_K = 60;
const DEFAULT_EDGE_TYPE = 'content.knowledgeEdge';
type StoredHandle = { entry: BusHandleEntry; witness: BusWitness };

const currentValues = `FROM facts f
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)`;
const currentForPurpose = `f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value'
  AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
  AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE (t.learner_id,t.id,t.kind)=(f.learner_id,f.id,'fact'))`;

async function candidateFactIds(tx: ReadTransaction, types: readonly string[], purpose: string,
  query: string, tokens: readonly string[], vector: readonly number[] | undefined, limit: number,
) {
  const lexical = query ? tx.query<{ id: FactId }>(
    `SELECT f.id ${currentValues}
     CROSS JOIN LATERAL (
       SELECT MAX(CASE WHEN strpos(t.value,$4)>0 THEN 2 ELSE 1 END) AS score
       FROM jsonb_path_query(r.data,'strict $.** ? (@.type() == "string")') val
       CROSS JOIN LATERAL (VALUES (lower(val #>> '{}'))) t(value)
       WHERE strpos(t.value,$4)>0 OR EXISTS (SELECT 1 FROM unnest($5::text[]) token WHERE strpos(t.value,token)>0)
     ) match
     WHERE ${currentForPurpose} AND f.type=ANY($2::text[]) AND match.score IS NOT NULL
     ORDER BY match.score DESC,f.id LIMIT $6`,
    [tx.learner, types, purpose, query.toLowerCase(), tokens, limit],
  ) : undefined;
  const semantic = vector?.length && vector.every(Number.isFinite) ? tx.query<{ id: FactId }>(
    `SELECT f.id ${currentValues}
     CROSS JOIN LATERAL (
       VALUES (CASE WHEN jsonb_typeof(r.data->'embedding')='array' THEN r.data->'embedding'
         WHEN jsonb_typeof(r.data#>'{entity,embedding}')='array' THEN r.data#>'{entity,embedding}' ELSE '[]'::jsonb END)
     ) e(vec)
     CROSS JOIN LATERAL (
       SELECT count(*) AS dim,sum(k.x*q.val) AS dot,sum(k.x*k.x) AS norm,sum(q.val*q.val) AS query_norm
       FROM jsonb_array_elements(e.vec) WITH ORDINALITY a(val,i)
       JOIN unnest($4::numeric[]) WITH ORDINALITY q(val,i) USING (i)
       CROSS JOIN LATERAL (VALUES (CASE WHEN jsonb_typeof(a.val)='number' THEN (a.val #>> '{}')::numeric END)) k(x)
       WHERE k.x IS NOT NULL
     ) sim
     WHERE ${currentForPurpose} AND f.type=ANY($2::text[]) AND jsonb_array_length(e.vec)=cardinality($4::numeric[])
       AND sim.dim=cardinality($4::numeric[]) AND sim.dot>0
     ORDER BY sim.dot/sqrt(sim.norm*sim.query_norm) DESC,f.id LIMIT $5`,
    [tx.learner, types, purpose, vector, limit],
  ) : undefined;
  const picks = await Promise.all([lexical, semantic]);
  return picks.flatMap(result => result?.rows.map(row => row.id) ?? []);
}

async function incidentEdgeIds(tx: ReadTransaction, type: string, purpose: string,
  frontier: readonly FactId[], kinds: readonly string[],
) {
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

function trimToolMessage(message: string): string {
  const clean = message.trim() || '请求未能完成。';
  return [...clean.toWellFormed()].slice(0, 60).join('');
}

export function createToolError(
  code: ToolErrorCode,
  message: string,
  next: { readonly tool: string; readonly args: JsonObject },
  candidates: readonly string[] = [],
): ToolError {
  const base = { ok: false as const, message: trimToolMessage(message), next };
  return code === 'not_found'
    ? { ...base, code, candidates: candidates.slice(0, 8) }
    : { ...base, code };
}

export function mergeStickyOverlay(
  overlay: JsonObject | undefined,
  stickyOverrides: JsonObject | undefined,
): JsonObject {
  if (!overlay && !stickyOverrides) return {};
  if (!overlay) return { ...stickyOverrides };
  if (!stickyOverrides) return { ...overlay };
  return { ...overlay, ...stickyOverrides };
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function rrfFuse(rankedLists: readonly (readonly string[])[], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    for (let index = 0; index < list.length; index += 1) {
      const id = list[index]!;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    }
  }
  return scores;
}

function extractEmbedding(value: unknown): readonly number[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const direct = record.embedding;
  if (Array.isArray(direct) && direct.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return direct as readonly number[];
  }
  const entity = record.entity as Record<string, unknown> | undefined;
  if (entity && Array.isArray(entity.embedding) && entity.embedding.every(n => typeof n === 'number' && Number.isFinite(n))) {
    return entity.embedding as readonly number[];
  }
  return undefined;
}

function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (!normalized) return [];
  const words = normalized.split(/[\s,.;:!?()[\]{}"'`/\\|+-]+/).filter(Boolean);
  const grams = new Set<string>(words);
  const compact = normalized.replace(/\s+/g, '');
  for (let i = 0; i <= compact.length - 2; i += 1) {
    grams.add(compact.slice(i, i + 2));
  }
  return [...grams].slice(0, 48);
}

function lexicalOverlapScore(text: string, rawQuery: string, tokens: readonly string[]): number {
  const lower = text.toLowerCase();
  const needle = rawQuery.toLowerCase().trim();
  let score = needle && lower.includes(needle) ? 2 : 0;
  if (!tokens.length) return score;
  let hits = 0;
  for (const token of tokens) {
    if (lower.includes(token)) hits += 1;
  }
  score += hits / tokens.length;
  return score;
}

type EdgeWitnessRef = FactAccessRef & { readonly rev: number; readonly accessEpoch: Tick };

function edgeRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function edgeFactId(value: unknown): FactId | undefined {
  if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) return undefined;
  return value as FactId;
}

function readEdgeWitness(value: unknown): EdgeWitnessRef | undefined {
  const record = edgeRecord(value);
  if (!record) return undefined;
  const { rev, mode = 'pinned', learner, type } = record;
  const id = edgeFactId(record.id);
  const epoch = record.accessEpoch;
  const accessEpoch = typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 ? String(epoch) : epoch;
  if (!id || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1 || rev > 2_147_483_647 ||
      typeof accessEpoch !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(accessEpoch) ||
      (mode !== 'pinned' && mode !== 'following') ||
      (learner !== undefined && typeof learner !== 'string') ||
      (type !== undefined && typeof type !== 'string')) return undefined;
  return {
    id, rev, accessEpoch: accessEpoch as Tick, mode,
    ...(learner === undefined ? {} : { learner: learner as LearnerId }),
    ...(type === undefined ? {} : { type }),
  };
}

function readEdgeEndpoint(value: unknown): { id: FactId; witness?: EdgeWitnessRef } | undefined {
  const record = edgeRecord(value);
  if (record && ['sourceUse', 'rev', 'accessEpoch', 'mode'].some(key => key in record)) {
    const witness = readEdgeWitness('sourceUse' in record ? record.sourceUse : record);
    return witness ? { id: witness.id, witness } : undefined;
  }
  const id = edgeFactId(record ? record.id : value);
  return id ? { id } : undefined;
}

function readTraversalEdge(snapshot: FactSnapshot) {
  const record = edgeRecord(snapshot.value);
  const edge = edgeRecord(record?.edge) ?? record;
  if (!edge || typeof edge.kind !== 'string') return undefined;
  const unified = 'from_ref' in edge || 'to_ref' in edge;
  const from = readEdgeEndpoint(unified ? edge.from_ref : edge.from);
  const to = readEdgeEndpoint(unified ? edge.to_ref : edge.to);
  if (!from || !to) return undefined;

  const witnesses: EdgeWitnessRef[] = [];
  for (const key of ['sourceUses', 'basis']) {
    if (!(key in edge)) continue;
    const sources = edge[key];
    if (!Array.isArray(sources)) return undefined;
    for (const source of sources) {
      const witness = readEdgeWitness(source);
      if (!witness) return undefined;
      witnesses.push(witness);
    }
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
  tx: ReadTransaction,
  actor: BusActor<T, Preset>,
  seedIds: readonly FactId[],
  options: { edgeType?: string; kinds?: readonly string[]; maxHops?: 1 | 2; allows?: (fact: FactSnapshot) => boolean },
): Promise<{ neighborIds: FactId[]; edgeWitnesses: BusWitness[] }> {
  if (!seedIds.length) return { neighborIds: [], edgeWitnesses: [] };
  const edgeType = options.edgeType ?? DEFAULT_EDGE_TYPE;
  const maxHops = options.maxHops ?? 1;
  const allowedKinds = options.kinds?.length ? new Set(options.kinds) : undefined;
  const reader = snapshotFactReaders(tx)(actor.purpose,
    fact => actor.maySend(fact) === true && (options.allows?.(fact) ?? true));
  const allowed = new Map<FactId, boolean>();
  async function canTraverse(id: FactId) {
    const cached = allowed.get(id);
    if (cached !== undefined) return cached;
    let permit: boolean;
    try {
      await reader.fact(id, { mode: 'following' });
      permit = true;
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      permit = false;
    }
    allowed.set(id, permit);
    return permit;
  }
  const visited = new Set<FactId>();
  for (const seed of seedIds) {
    if (await canTraverse(seed)) visited.add(seed);
  }
  let frontier = new Set(visited);
  const usedWitnesses = new Map<string, BusWitness>();
  const discovered: FactId[] = [];
  for (let hop = 0; hop < maxHops && frontier.size > 0; hop += 1) {
    const nextFrontier = new Set<FactId>();
    const ids = await incidentEdgeIds(tx, edgeType, actor.purpose, [...frontier], options.kinds ?? []);
    await reader.preloadFollowing(ids);
    for (const id of ids) {
      try {
        const snapshot = await reader.fact(id, { mode: 'following' });
        const edge = readTraversalEdge(snapshot);
        if (!edge || (allowedKinds && !allowedKinds.has(edge.kind))) continue;
        const candidate = frontier.has(edge.fromId) ? edge.toId : frontier.has(edge.toId) ? edge.fromId : undefined;
        if (!candidate || !(await canTraverse(candidate))) continue;
        const witnesses: BusWitness[] = [{ ...snapshot.ref, type: snapshot.type, accessEpoch: snapshot.accessEpoch, mode: 'following' }];
        for (const ref of edge.witnesses) {
          const { ref: opened, type, accessEpoch } = await reader.reopen(ref);
          witnesses.push({ ...opened, type, accessEpoch, mode: ref.mode });
        }
        for (const witness of witnesses) {
          usedWitnesses.set(`${witness.id}:${witness.rev}:${witness.accessEpoch}:${witness.mode}`, witness);
        }
        if (!visited.has(candidate)) {
          visited.add(candidate);
          nextFrontier.add(candidate);
          discovered.push(candidate);
        }
      } catch (error) {
        if (!isFactUnavailable(error)) throw error;
      }
    }
    frontier = nextFrontier;
  }
  return { neighborIds: discovered, edgeWitnesses: [...usedWitnesses.values()] };
}

export function classifyMutationToolError(
  error: unknown,
  fallbackNext: { readonly tool: string; readonly args: JsonObject },
): ToolError {
  if (error instanceof FactNotFoundError) {
    return createToolError('not_found', '找不到目标事实或关联引用。', fallbackNext, []);
  }
  if (error instanceof FactReadDeniedError) {
    const code: ToolErrorCode = error.reason === 'changed' ? 'basis_stale' : 'access_revoked';
    const msg = error.reason === 'changed' ? '引用的版本或代次已变化，请重新读取。' : '目标记录已撤回或未授权当前用途。';
    return createToolError(code, msg, fallbackNext);
  }
  const classified = classifyKernelError(error);
  if (classified.kind === 'revision_conflict' || classified.kind === 'already_exists') {
    return createToolError('version_conflict', '目标版本已更新，请读取最新版本后重试。', fallbackNext);
  }
  if (classified.kind === 'not_found') {
    return createToolError('not_found', '找不到目标记录。', fallbackNext, []);
  }
  if (classified.kind === 'retracted' || classified.kind === 'denied') {
    return createToolError('access_revoked', '目标记录已撤回或无访问权限。', fallbackNext);
  }
  return createToolError('invalid_args', error instanceof Error ? error.message : '写入参数未通过校验。', fallbackNext);
}

function readScope<T, Preset extends string>(
  tx: ReadTransaction,
  actor: BusActor<T, Preset>,
  handleStore: Map<BusHandleId, StoredHandle>,
) {
  function projection(preset: Preset) {
    const project = actor.presets.get(preset);
    if (!project) throw new InvalidReadRequestError('Unknown read preset');
    return project;
  }

  function projectFact(snapshot: FactSnapshot, mode: BusRef['mode'], project: Project<T>, spoilerFilter?: BusQuery['spoilerFilter']) {
    if (spoilerFilter && !spoilerFilter(snapshot)) {
      throw new FactReadDeniedError('recipient', 'Fact filtered by spoiler guard');
    }
    const item = project(snapshot);
    if (item === undefined) throw new FactReadDeniedError('recipient', 'Fact is unavailable in this preset');
    const witness: BusWitness = {
      ...snapshot.ref,
      type: snapshot.type,
      accessEpoch: snapshot.accessEpoch,
      mode,
    };
    return { item, witness, snapshot };
  }

  async function open(ref: BusRef, project: Project<T>, spoilerFilter?: BusQuery['spoilerFilter']) {
    return projectFact(await guardAccess(tx, ref, actor), ref.mode, project, spoilerFilter);
  }

  async function resolve(
    refs: readonly BusRef[],
    preset: Preset,
    options?: BusResolveOptions,
  ): Promise<BusReadResult<T>> {
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 8) {
      throw new InvalidReadRequestError('Resolve requires one to eight references');
    }
    const project = projection(preset);
    const items: T[] = [];
    const witnesses: BusWitness[] = [];
    const handles: Record<BusHandleId, Omit<BusHandleEntry, 'content'>> = {};
    const openedIds: FactId[] = [];
    for (const ref of refs) {
      const opened = await open(ref, project);
      let item: T = opened.item;
      if (options?.overlay && item && typeof item === 'object' && !Array.isArray(item)) {
        const liveOverlay = await options.overlay(opened.snapshot);
        if (liveOverlay) {
          const stickyPart = (opened.snapshot.value && typeof opened.snapshot.value === 'object' && !Array.isArray(opened.snapshot.value))
            ? ((opened.snapshot.value as Record<string, unknown>).stickyOverrides as JsonObject | undefined)
            : undefined;
          item = { ...(item as Record<string, unknown>), overlay: mergeStickyOverlay(liveOverlay, stickyPart) } as T;
        }
      }
      witnesses.push(opened.witness);
      openedIds.push(opened.snapshot.ref.id);
      if (options?.materializeThresholdBytes !== undefined) {
        const serialized = JSON.stringify(item);
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (bytes > options.materializeThresholdBytes) {
          const handleId = `@res_${stableId('bus-handle', opened.snapshot.ref.id, String(opened.snapshot.ref.rev), opened.witness.accessEpoch, opened.witness.mode, preset, serialized).slice(0, 16)}` as BusHandleId;
          const entry: BusHandleEntry = {
            handle: handleId,
            id: opened.snapshot.ref.id,
            rev: opened.snapshot.ref.rev,
            type: opened.snapshot.type,
            bytes,
            preview: serialized.slice(0, 240),
            content: serialized,
          };
          handleStore.set(handleId, { entry, witness: opened.witness });
          const { content: _content, ...stub } = entry;
          handles[handleId] = stub;
          continue;
        }
      }
      items.push(item);
    }
    let expandedWitnesses: BusWitness[] | undefined;
    if (options?.expandEdges) {
      const hopped = await traverseAuthorizedEdges(tx, actor, openedIds, {
        ...(options.expandEdges.edgeType ? { edgeType: options.expandEdges.edgeType } : {}),
        ...(options.expandEdges.kinds ? { kinds: options.expandEdges.kinds } : {}),
        ...(options.expandEdges.hops ? { maxHops: options.expandEdges.hops } : {}),
      });
      expandedWitnesses = [...hopped.edgeWitnesses];
      for (const neighborId of hopped.neighborIds.slice(0, 16)) {
        try {
          const neighbor = await open({ id: neighborId, mode: 'following' }, project);
          expandedWitnesses.push(neighbor.witness);
        } catch (error) {
          if (!(error instanceof FactNotFoundError || error instanceof FactReadDeniedError)) throw error;
        }
      }
    }
    return {
      items,
      witnesses,
      ...(expandedWitnesses ? { expandedWitnesses } : {}),
      ...(Object.keys(handles).length > 0 ? { handles } : {}),
    };
  }

  async function query(filter: BusQuery): Promise<BusReadResult<T>> {
    if (
      !filter ||
      typeof filter !== 'object' ||
      Object.keys(filter).some(key => !ALLOWED_QUERY_KEYS.has(key)) ||
      !Array.isArray(filter.types) ||
      !filter.types.every(type => typeof type === 'string' && type.length > 0)
    ) {
      throw new InvalidReadRequestError('Query requires a fact type filter');
    }
    const limit = filter.limit === undefined ? 20 : filter.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidReadRequestError('Query limit must be between one and 100');
    }
    const project = projection(actor.defaultPreset);
    const candidateLimit = Math.min(800, Math.max(64, limit * 8));
    const hasHybrid = Boolean(filter.textQuery?.trim() || filter.vector?.length || filter.edgeHop);
    const reader = snapshotFactReaders(tx)(actor.purpose, fact => actor.maySend(fact));
    if (!hasHybrid) {
      const items: T[] = [];
      const witnesses: BusWitness[] = [];
      const { rows } = await listActiveFactsByTypes(tx, { types: filter.types, purpose: actor.purpose, limit: candidateLimit });
      await reader.preloadFollowing(rows.map(row => row.id));
      for (const { id } of rows) {
        try {
          const { item, witness } = projectFact(await reader.fact(id, { mode: 'following' }), 'following', project, filter.spoilerFilter);
          items.push(item);
          witnesses.push(witness);
          if (items.length === limit) break;
        } catch (error) {
          if (!isFactUnavailable(error)) throw error;
        }
      }
      return { items, witnesses };
    }

    const hopSpec: BusEdgeHopFilter | undefined = filter.edgeHop;
    const hopped = hopSpec
      ? await traverseAuthorizedEdges(tx, actor, hopSpec.fromIds, {
        ...(hopSpec.edgeType ? { edgeType: hopSpec.edgeType } : {}),
        ...(hopSpec.kinds ? { kinds: hopSpec.kinds } : {}),
        ...(hopSpec.maxHops ? { maxHops: hopSpec.maxHops } : {}),
        ...(filter.spoilerFilter ? { allows: filter.spoilerFilter } : {}),
      })
      : undefined;
    const neighborIds = new Set(hopped?.neighborIds);
    const text = filter.textQuery?.trim() ?? '';
    const tokens = tokenizeQuery(text);
    const vector = filter.vector;
    const lexical: { id: FactId; score: number }[] = [];
    const semantic: typeof lexical = [];
    const candidates = new Map<FactId, { item: T; witness: BusWitness }>();
    const ids = new Set([
      ...await candidateFactIds(tx, filter.types, actor.purpose, text, tokens, vector, candidateLimit),
      ...(hopped?.neighborIds.slice(0, candidateLimit) ?? []),
    ]);
    await reader.preloadFollowing([...ids]);
    for (const id of ids) {
      try {
        const snapshot = await reader.fact(id, { mode: 'following' });
        if (!filter.types.includes(snapshot.type)) continue;
        const { item, witness } = projectFact(snapshot, 'following', project, filter.spoilerFilter);
        const textScore = text ? lexicalOverlapScore(JSON.stringify(item), text, tokens) : 0;
        const embedding = vector?.length ? extractEmbedding(snapshot.value) : undefined;
        const vectorScore = vector && embedding ? cosineSimilarity(vector, embedding) : 0;
        if (textScore > 0) lexical.push({ id, score: textScore });
        if (vectorScore > 0) semantic.push({ id, score: vectorScore });
        if (textScore > 0 || vectorScore > 0 || neighborIds.has(id)) candidates.set(id, { item, witness });
      } catch (error) {
        if (!isFactUnavailable(error)) throw error;
      }
    }

    const ranked = (scores: typeof lexical) => scores
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).map(entry => entry.id);
    const fused = rrfFuse([ranked(lexical), ranked(semantic), (hopped?.neighborIds ?? []).filter(id => candidates.has(id))]);
    const orderedIds = [...fused.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([id]) => id as FactId);

    const items: T[] = [];
    const witnesses: BusWitness[] = [];
    for (const id of orderedIds) {
      const entry = candidates.get(id);
      if (!entry) continue;
      items.push(entry.item);
      witnesses.push(entry.witness);
    }
    return {
      items,
      witnesses,
      ...(hopped?.edgeWitnesses.length ? { expandedWitnesses: hopped.edgeWitnesses } : {}),
    };
  }

  return { query, resolve };
}

type HostScope = LearnerScope & { readonly db: Db };

export function createBusScope<T, Preset extends string>(
  tx: ReadTransaction,
  actor: BusActor<T, Preset>,
): Pick<PipelineBus<T, Preset>, 'query' | 'resolve' | 'openHandle'>;
export function createBusScope<T, Preset extends string>(
  host: HostScope,
  actor: BusActor<T, Preset>,
  handle: CommandHandler,
): PipelineBus<T, Preset>;
export function createBusScope<T, Preset extends string>(
  host: ReadTransaction | HostScope,
  actor: BusActor<T, Preset>,
  handle?: CommandHandler,
): Pick<PipelineBus<T, Preset>, 'query' | 'resolve' | 'openHandle'> | PipelineBus<T, Preset> {
  const handleStore = new Map<BusHandleId, StoredHandle>();
  async function openHandle(tx: ReadTransaction, handleId: BusHandleId) {
    const stored = handleStore.get(handleId);
    if (!stored) return undefined;
    try {
      await guardAccess(tx, stored.witness, actor);
      return stored.entry;
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      handleStore.delete(handleId);
      return undefined;
    }
  }
  if (!('db' in host)) {
    const reader = readScope(host, actor, handleStore);
    return { ...reader, openHandle: (handleId: BusHandleId) => openHandle(host, handleId) };
  }
  if (!handle) throw new Error('A writable bus requires the host command handler');
  const { db, learner } = host;
  const scope = { learner };
  const mutate = ({ id, type, input, deletionWatermark }: BusMutation) =>
    handle({
      learner,
      actor: actor.actor,
      purpose: actor.purpose,
      id,
      type,
      input,
      ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
    });

  async function mutateSafe(
    command: BusMutation,
    fallbackNext: { readonly tool: string; readonly args: JsonObject } = {
      tool: 'open_learning',
      args: command.targetId ? { refs: [command.targetId] } : {},
    },
  ): Promise<BusMutationOutcome<CommandReceipt>> {
    const tier = command.autonomyTier ?? (actor.actor === 'learner' ? 1 : 2);
    if (tier >= 3 && actor.actor !== 'learner') {
      return {
        ok: true,
        autonomy: 'red',
        confirmationRequired: true,
        warnings: ['高影响变更需学习者显式确认后执行。'],
      };
    }
    try {
      const targetId = command.targetId;
      if (targetId !== undefined) {
        const target = await db.snapshot(scope, tx => guardAccess(tx, { id: targetId, mode: 'following' }, actor));
        if (command.expectedRev !== undefined && target.ref.rev !== command.expectedRev) {
          return createToolError('version_conflict', 'expected_rev 与当前版本不一致，请先读取最新版本。', fallbackNext);
        }
      }
      const receipt = await mutate(command);
      if (receipt.state === 'proposed') {
        return {
          ok: true,
          autonomy: 'yellow',
          receipt,
          proposalId: receipt.proposals[0] ?? receipt.commandId,
        };
      }
      if (receipt.state === 'rejected') {
        return createToolError('invalid_args', '变更被策略拒绝。', fallbackNext);
      }
      return {
        ok: true,
        autonomy: 'green',
        receipt,
        undoToken: receipt.commandId,
      };
    } catch (error) {
      return classifyMutationToolError(error, fallbackNext);
    }
  }

  return {
    query: (filter: BusQuery) => db.snapshot(scope, tx => readScope(tx, actor, handleStore).query(filter)),
    resolve: (refs: readonly BusRef[], preset: Preset, options?: BusResolveOptions) =>
      db.snapshot(scope, tx => readScope(tx, actor, handleStore).resolve(refs, preset, options)),
    mutate,
    mutateSafe,
    openHandle: (handleId: BusHandleId) => db.snapshot(scope, tx => openHandle(tx, handleId)),
  };
}
