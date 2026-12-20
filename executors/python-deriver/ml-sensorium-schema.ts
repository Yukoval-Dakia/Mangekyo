import {
  hasExactKeys, hasKeys, isBoundedNumber, isNonEmptyString, isSafeInt, isUtcTimestamp,
} from './schema-helpers.ts';

export const mlSensoriumMethod = 'faculty/ml-sensorium@1';
export const mlSensoriumDeriver = 'faculty/ml-sensorium@1';

const ENTITY_KINDS = ['concept', 'method', 'archetype', 'misconception', 'question'] as const;
const POLARITIES = ['affirm', 'deny'] as const;
const S1_TARGET_KINDS = ['concept', 'item_type'] as const;
const S1_KINDS = ['degradation', 'false_mastery', 'recovery'] as const;
const S3_TENSION_KINDS = ['polarity_conflict', 'cross_source_divergence'] as const;
const EPOCH_RE = /^(0|[1-9][0-9]*)$/;

export type MlSensoriumEntityKind = (typeof ENTITY_KINDS)[number];
export type MlSensoriumEvent = Readonly<{
  event_id: string;
  fact_id: string;
  fact_rev: number;
  access_epoch: string;
  occurred_at: string;
  concept_ids: readonly string[];
  item_type?: string | null;
  session_key?: string | null;
  correctness: number;
  independence: number;
  latency_residual: number;
  load: number;
  p_hat?: number | null;
}>;
export type MlSensoriumEntityMeta = Readonly<{
  entity_id: string;
  kind: MlSensoriumEntityKind;
  chapter_id?: string | null;
  subject_id?: string | null;
  embedding_model?: string | null;
  vector?: readonly number[] | null;
}>;
export type MlSensoriumGraphEdge = Readonly<{
  from_id: string;
  to_id: string;
  relation: string;
}>;
export type MlSensoriumOrphanPage = Readonly<{
  page_id: string;
  updated_at: string;
  concept_ids: readonly string[];
  embedding_model: string;
  vector: readonly number[];
}>;
export type MlSensoriumMistakeVector = Readonly<{
  event_id: string;
  occurred_at: string;
  severity: number;
  concept_ids: readonly string[];
  embedding_model: string;
  vector: readonly number[];
}>;
export type MlSensoriumSourceFragment = Readonly<{
  item_id: string;
  source_id: string;
  concept_ids: readonly string[];
  embedding_model: string;
  vector: readonly number[];
  polarity?: 'affirm' | 'deny' | null;
  disputed?: boolean;
}>;
export type MlSensoriumConfig = Readonly<{
  top_k_orphans?: number;
  z_threshold?: number;
  conflict_cosine_ceiling?: number;
  merge_cosine_floor?: number;
  graph_edges_truncated?: boolean;
}>;
export type MlSensoriumInput = Readonly<{
  as_of: string;
  events: readonly MlSensoriumEvent[];
  entities: readonly MlSensoriumEntityMeta[];
  graph_edges: readonly MlSensoriumGraphEdge[];
  orphan_pages: readonly MlSensoriumOrphanPage[];
  recent_mistakes: readonly MlSensoriumMistakeVector[];
  source_fragments: readonly MlSensoriumSourceFragment[];
  config?: MlSensoriumConfig;
}>;

export type S1Changepoint = Readonly<{
  target_kind: 'concept' | 'item_type';
  target_id: string;
  kind: 'degradation' | 'false_mastery' | 'recovery';
  changepoint_prob: number;
  uncertainty_interval: readonly [number, number];
  cusum_stat: number;
  pre_correctness: number;
  post_correctness: number;
  pre_independence: number;
  post_independence: number;
  pre_latency_residual: number;
  post_latency_residual: number;
  sample_count: number;
  evidence_event_ids: readonly string[];
}>;
export type S1Result = Readonly<{
  status: 'observed' | 'unknown';
  reason?: string;
  uncertainty_interval: readonly [number, number];
  analyzed_series: number;
  changepoints: readonly S1Changepoint[];
}>;
export type S2CoerrorCluster = Readonly<{
  cluster_id: string;
  entity_ids: readonly string[];
  pmi_score: number;
  z_score: number;
  nmf_cohesion: number;
  cross_chapter: boolean;
  cross_subject: boolean;
  basket_count: number;
  evidence_event_ids: readonly string[];
}>;
export type S2Result = Readonly<{
  status: 'observed' | 'insufficient_data';
  reason?: string;
  truncated?: boolean;
  basket_count: number;
  clusters: readonly S2CoerrorCluster[];
}>;
export type S3OrphanGravityHit = Readonly<{
  page_id: string;
  gravity_score: number;
  max_cosine: number;
  matched_mistake_ids: readonly string[];
  updated_at: string;
}>;
export type S3ConflictPair = Readonly<{
  left_id: string;
  right_id: string;
  left_source_id: string;
  right_source_id: string;
  shared_concept_ids: readonly string[];
  cosine: number;
  tension_score: number;
  tension_kind: 'polarity_conflict' | 'cross_source_divergence';
}>;
export type S3MergeCandidate = Readonly<{
  left_id: string;
  right_id: string;
  kind: MlSensoriumEntityKind;
  cosine: number;
  already_linked: boolean;
}>;
export type S3Result = Readonly<{
  status: 'observed' | 'unknown';
  reason?: string;
  truncated?: boolean;
  orphan_gravity: readonly S3OrphanGravityHit[];
  conflict_pairs: readonly S3ConflictPair[];
  merge_candidates: readonly S3MergeCandidate[];
}>;
export type MlSensoriumResult = Readonly<{
  method_version: typeof mlSensoriumMethod;
  as_of: string;
  event_count: number;
  s1_changepoint: S1Result;
  s2_coerror: S2Result;
  s3_vector_radar: S3Result;
}>;

const MAX_S1_CHANGEPOINTS = 24;
const MAX_S2_CLUSTERS = 16;
const MAX_S3_CONFLICTS = 12;
const MAX_S3_MERGES = 12;
const MIN_Z_THRESHOLD = 3;

const isChoice = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value);

function isStringArray(value: unknown, maxLen: number): value is readonly string[] {
  return Array.isArray(value) && value.length <= maxLen && value.every(isNonEmptyString);
}

function isUniqueStringArray(value: unknown, maxLen: number): value is readonly string[] {
  return isStringArray(value, maxLen) && new Set(value).size === value.length;
}

function isVector(value: unknown): value is readonly number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4096) return false;
  let nonZero = false;
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return false;
    if (item !== 0) nonZero = true;
  }
  return nonZero;
}

function isInterval(value: unknown): value is readonly [number, number] {
  return Array.isArray(value) && value.length === 2
    && isBoundedNumber(value[0], 0, 1) && isBoundedNumber(value[1], value[0], 1);
}

function isEvent(value: unknown, tsCache: Map<string, boolean>): value is MlSensoriumEvent {
  if (!hasKeys(
    value,
    [
      'event_id', 'fact_id', 'fact_rev', 'access_epoch', 'occurred_at',
      'concept_ids', 'correctness', 'independence', 'latency_residual', 'load',
    ],
    ['item_type', 'session_key', 'p_hat'],
  )) return false;
  return isNonEmptyString(value.event_id) && isNonEmptyString(value.fact_id)
    && isSafeInt(value.fact_rev, 1)
    && typeof value.access_epoch === 'string' && EPOCH_RE.test(value.access_epoch)
    && isUtcTimestamp(value.occurred_at, tsCache)
    && isStringArray(value.concept_ids, 64)
    && isBoundedNumber(value.correctness, 0, 1)
    && isBoundedNumber(value.independence, 0, 1)
    && isBoundedNumber(value.latency_residual, -10, 10)
    && isBoundedNumber(value.load, 0, 1)
    && (value.item_type === undefined || value.item_type === null || isNonEmptyString(value.item_type))
    && (value.session_key === undefined || value.session_key === null || isNonEmptyString(value.session_key))
    && (value.p_hat === undefined || value.p_hat === null || isBoundedNumber(value.p_hat, 0, 1));
}

function isEntity(value: unknown): value is MlSensoriumEntityMeta {
  if (!hasKeys(
    value,
    ['entity_id', 'kind'],
    ['chapter_id', 'subject_id', 'embedding_model', 'vector'],
  )) return false;
  return isNonEmptyString(value.entity_id) && isChoice(value.kind, ENTITY_KINDS)
    && (value.chapter_id === undefined || value.chapter_id === null || isNonEmptyString(value.chapter_id))
    && (value.subject_id === undefined || value.subject_id === null || isNonEmptyString(value.subject_id))
    && (value.embedding_model === undefined || value.embedding_model === null
      || isNonEmptyString(value.embedding_model))
    && (value.vector === undefined || value.vector === null || isVector(value.vector));
}

function isConfig(value: unknown): value is MlSensoriumConfig {
  if (!hasKeys(
    value,
    [],
    ['top_k_orphans', 'z_threshold', 'conflict_cosine_ceiling', 'merge_cosine_floor', 'graph_edges_truncated'],
  )) {
    return false;
  }
  return (value.top_k_orphans === undefined || isSafeInt(value.top_k_orphans, 1, 32))
    && (value.z_threshold === undefined || isBoundedNumber(value.z_threshold, MIN_Z_THRESHOLD, 10))
    && (value.conflict_cosine_ceiling === undefined || isBoundedNumber(value.conflict_cosine_ceiling, 0.1, 0.9))
    && (value.merge_cosine_floor === undefined || isBoundedNumber(value.merge_cosine_floor, 0.7, 0.99))
    && (value.graph_edges_truncated === undefined || typeof value.graph_edges_truncated === 'boolean');
}

export function isMlSensoriumInput(value: unknown): value is MlSensoriumInput {
  if (!hasKeys(
    value,
    ['as_of', 'events', 'entities', 'graph_edges', 'orphan_pages', 'recent_mistakes', 'source_fragments'],
    ['config'],
  )) return false;
  const tsCache = new Map<string, boolean>();
  if (!isUtcTimestamp(value.as_of, tsCache)) return false;
  if (!Array.isArray(value.events) || value.events.length > 50_000) return false;
  if (!value.events.every(ev => isEvent(ev, tsCache))) return false;
  if (!Array.isArray(value.entities) || value.entities.length > 4096 || !value.entities.every(isEntity)) return false;
  if (!Array.isArray(value.graph_edges) || value.graph_edges.length > 20_000) return false;
  if (!value.graph_edges.every(e =>
    hasExactKeys(e, ['from_id', 'to_id', 'relation'])
    && isNonEmptyString(e.from_id) && isNonEmptyString(e.to_id) && isNonEmptyString(e.relation))) return false;
  if (!Array.isArray(value.orphan_pages) || value.orphan_pages.length > 2048) return false;
  if (!value.orphan_pages.every(p =>
    hasExactKeys(p, ['page_id', 'updated_at', 'concept_ids', 'embedding_model', 'vector'])
    && isNonEmptyString(p.page_id) && isUtcTimestamp(p.updated_at, tsCache)
    && isStringArray(p.concept_ids, 64) && isNonEmptyString(p.embedding_model) && isVector(p.vector))) return false;
  if (!Array.isArray(value.recent_mistakes) || value.recent_mistakes.length > 4096) return false;
  if (!value.recent_mistakes.every(m =>
    hasExactKeys(m, ['event_id', 'occurred_at', 'severity', 'concept_ids', 'embedding_model', 'vector'])
    && isNonEmptyString(m.event_id) && isUtcTimestamp(m.occurred_at, tsCache)
    && isBoundedNumber(m.severity, 0, 1) && m.severity > 0
    && isStringArray(m.concept_ids, 64) && isNonEmptyString(m.embedding_model) && isVector(m.vector))) return false;
  if (!Array.isArray(value.source_fragments) || value.source_fragments.length > 2048) return false;
  if (!value.source_fragments.every(f =>
    hasKeys(f, ['item_id', 'source_id', 'concept_ids', 'embedding_model', 'vector'], ['polarity', 'disputed'])
    && isNonEmptyString(f.item_id) && isNonEmptyString(f.source_id)
    && isStringArray(f.concept_ids, 64) && isNonEmptyString(f.embedding_model) && isVector(f.vector)
    && (f.polarity === undefined || f.polarity === null || isChoice(f.polarity, POLARITIES))
    && (f.disputed === undefined || typeof f.disputed === 'boolean'))) return false;
  return value.config === undefined || isConfig(value.config);
}

function isS1Changepoint(
  value: unknown,
  eventIds: ReadonlySet<string>,
  conceptIds: ReadonlySet<string>,
  itemTypes: ReadonlySet<string>,
): value is S1Changepoint {
  if (!hasExactKeys(value, [
    'target_kind', 'target_id', 'kind', 'changepoint_prob', 'uncertainty_interval',
    'cusum_stat', 'pre_correctness', 'post_correctness', 'pre_independence',
    'post_independence', 'pre_latency_residual', 'post_latency_residual',
    'sample_count', 'evidence_event_ids',
  ])) return false;
  if (!isChoice(value.target_kind, S1_TARGET_KINDS) || !isNonEmptyString(value.target_id)) return false;
  const targetOk = value.target_kind === 'concept'
    ? conceptIds.has(value.target_id)
    : itemTypes.has(value.target_id);
  return targetOk
    && isChoice(value.kind, S1_KINDS)
    && isBoundedNumber(value.changepoint_prob, 0, 1) && isInterval(value.uncertainty_interval)
    && isBoundedNumber(value.cusum_stat, 0, 1000)
    && isBoundedNumber(value.pre_correctness, 0, 1) && isBoundedNumber(value.post_correctness, 0, 1)
    && isBoundedNumber(value.pre_independence, 0, 1) && isBoundedNumber(value.post_independence, 0, 1)
    && isBoundedNumber(value.pre_latency_residual, -10, 10)
    && isBoundedNumber(value.post_latency_residual, -10, 10)
    && isSafeInt(value.sample_count, 1)
    && isUniqueStringArray(value.evidence_event_ids, 16) && value.evidence_event_ids.length > 0
    && value.evidence_event_ids.every(id => eventIds.has(id));
}

function isS2Cluster(
  value: unknown,
  eventIds: ReadonlySet<string>,
  conceptIds: ReadonlySet<string>,
  minZThreshold: number,
): value is S2CoerrorCluster {
  if (!hasExactKeys(value, [
    'cluster_id', 'entity_ids', 'pmi_score', 'z_score', 'nmf_cohesion',
    'cross_chapter', 'cross_subject', 'basket_count', 'evidence_event_ids',
  ])) return false;
  if (!isNonEmptyString(value.cluster_id)) return false;
  if (!isUniqueStringArray(value.entity_ids, 32) || value.entity_ids.length < 2) return false;
  if (!value.entity_ids.every(id => conceptIds.has(id))) return false;
  const expectedId = `coerr:${value.entity_ids[0]}:${value.entity_ids[value.entity_ids.length - 1]}`;
  if (value.cluster_id !== expectedId) return false;
  return isBoundedNumber(value.pmi_score, 0, 100)
    && isBoundedNumber(value.z_score, minZThreshold, 10_000)
    && isBoundedNumber(value.nmf_cohesion, 0, 1)
    && typeof value.cross_chapter === 'boolean' && typeof value.cross_subject === 'boolean'
    && isSafeInt(value.basket_count, 2)
    && isUniqueStringArray(value.evidence_event_ids, 16) && value.evidence_event_ids.length > 0
    && value.evidence_event_ids.every(id => eventIds.has(id));
}

export function isMlSensoriumResult(
  value: unknown,
  input: MlSensoriumInput,
): value is MlSensoriumResult {
  if (!hasExactKeys(value, [
    'method_version', 'as_of', 'event_count', 's1_changepoint', 's2_coerror', 's3_vector_radar',
  ])) return false;
  if (value.method_version !== mlSensoriumMethod || value.as_of !== input.as_of) return false;
  const asOfMs = Date.parse(input.as_of);
  if (!Number.isFinite(asOfMs)) return false;

  const eventIds = new Set<string>();
  const conceptIds = new Set<string>();
  const itemTypes = new Set<string>();
  let eligibleEventCount = 0;
  for (const ev of input.events) {
    const evMs = Date.parse(ev.occurred_at);
    if (!Number.isFinite(evMs) || evMs > asOfMs) continue;
    eligibleEventCount += 1;
    eventIds.add(ev.event_id);
    for (const cid of ev.concept_ids) conceptIds.add(cid);
    if (typeof ev.item_type === 'string' && ev.item_type.trim()) itemTypes.add(ev.item_type);
  }
  if (value.event_count !== eligibleEventCount) return false;

  const pageIds = new Set<string>();
  for (const p of input.orphan_pages) {
    const pMs = Date.parse(p.updated_at);
    if (Number.isFinite(pMs) && pMs <= asOfMs) pageIds.add(p.page_id);
  }
  const mistakeIds = new Set<string>();
  for (const m of input.recent_mistakes) {
    const mMs = Date.parse(m.occurred_at);
    if (Number.isFinite(mMs) && mMs <= asOfMs) mistakeIds.add(m.event_id);
  }
  const fragmentById = new Map(
    input.source_fragments.map(f => [
      f.item_id,
      { sourceId: f.source_id, conceptIds: new Set(f.concept_ids) },
    ] as const),
  );
  const entityKindById = new Map(input.entities.map(ent => [ent.entity_id, ent.kind] as const));
  const minZThreshold = Math.max(MIN_Z_THRESHOLD, input.config?.z_threshold ?? MIN_Z_THRESHOLD);
  const maxOrphans = Math.min(32, input.config?.top_k_orphans ?? 5);
  const edgesTruncated = input.config?.graph_edges_truncated === true;

  const s1 = value.s1_changepoint;
  if (!hasKeys(s1, ['status', 'uncertainty_interval', 'analyzed_series', 'changepoints'], ['reason'])) {
    return false;
  }
  if (!isChoice(s1.status, ['observed', 'unknown'] as const) || !isInterval(s1.uncertainty_interval)) return false;
  if (!isSafeInt(s1.analyzed_series, 0) || !Array.isArray(s1.changepoints)) return false;
  if (s1.changepoints.length > MAX_S1_CHANGEPOINTS) return false;
  if (s1.reason !== undefined && !isNonEmptyString(s1.reason)) return false;
  if (s1.status === 'unknown' && s1.changepoints.length > 0) return false;
  if (!s1.changepoints.every(cp => isS1Changepoint(cp, eventIds, conceptIds, itemTypes))) return false;

  const s2 = value.s2_coerror;
  if (!hasKeys(s2, ['status', 'basket_count', 'clusters'], ['reason', 'truncated'])) return false;
  if (!isChoice(s2.status, ['observed', 'insufficient_data'] as const)) return false;
  if (!isSafeInt(s2.basket_count, 0) || !Array.isArray(s2.clusters)) return false;
  if (s2.clusters.length > MAX_S2_CLUSTERS) return false;
  if (s2.reason !== undefined && !isNonEmptyString(s2.reason)) return false;
  if (s2.truncated !== undefined && typeof s2.truncated !== 'boolean') return false;
  if (s2.status === 'insufficient_data' && s2.clusters.length > 0) return false;
  if (edgesTruncated && (s2.clusters.length > 0 || s2.truncated !== true)) return false;
  if (!s2.clusters.every(cl => isS2Cluster(cl, eventIds, conceptIds, minZThreshold))) return false;

  const s3 = value.s3_vector_radar;
  if (!hasKeys(s3, ['status', 'orphan_gravity', 'conflict_pairs', 'merge_candidates'], ['reason', 'truncated'])) {
    return false;
  }
  if (!isChoice(s3.status, ['observed', 'unknown'] as const)) return false;
  if (s3.reason !== undefined && !isNonEmptyString(s3.reason)) return false;
  if (s3.truncated !== undefined && typeof s3.truncated !== 'boolean') return false;
  if (!Array.isArray(s3.orphan_gravity) || !Array.isArray(s3.conflict_pairs)
    || !Array.isArray(s3.merge_candidates)) return false;
  if (s3.orphan_gravity.length > maxOrphans || s3.conflict_pairs.length > MAX_S3_CONFLICTS
    || s3.merge_candidates.length > MAX_S3_MERGES) return false;
  if (s3.status === 'unknown' && (s3.orphan_gravity.length || s3.conflict_pairs.length || s3.merge_candidates.length)) {
    return false;
  }
  if (edgesTruncated && (s3.orphan_gravity.length > 0 || s3.truncated !== true)) {
    return false;
  }
  const okOrphans = s3.orphan_gravity.every(h =>
    hasExactKeys(h, ['page_id', 'gravity_score', 'max_cosine', 'matched_mistake_ids', 'updated_at'])
    && typeof h.page_id === 'string' && pageIds.has(h.page_id)
    && isBoundedNumber(h.gravity_score, 0, 1) && isBoundedNumber(h.max_cosine, 0, 1)
    && isUniqueStringArray(h.matched_mistake_ids, 16) && h.matched_mistake_ids.length > 0
    && h.matched_mistake_ids.every(id => mistakeIds.has(id))
    && isUtcTimestamp(h.updated_at));
  const okConflicts = s3.conflict_pairs.every(c => {
    if (!hasExactKeys(c, [
      'left_id', 'right_id', 'left_source_id', 'right_source_id',
      'shared_concept_ids', 'cosine', 'tension_score', 'tension_kind',
    ])) return false;
    if (typeof c.left_id !== 'string' || typeof c.right_id !== 'string' || c.left_id === c.right_id) return false;
    const leftFrag = fragmentById.get(c.left_id);
    const rightFrag = fragmentById.get(c.right_id);
    if (!leftFrag || !rightFrag) return false;
    if (leftFrag.sourceId !== c.left_source_id || rightFrag.sourceId !== c.right_source_id) return false;
    if (c.left_source_id === c.right_source_id) return false;
    if (!isUniqueStringArray(c.shared_concept_ids, 64) || c.shared_concept_ids.length === 0) return false;
    if (!c.shared_concept_ids.every(cid => leftFrag.conceptIds.has(cid) && rightFrag.conceptIds.has(cid))) {
      return false;
    }
    return isBoundedNumber(c.cosine, -1, 1) && isBoundedNumber(c.tension_score, 0, 1)
      && isChoice(c.tension_kind, S3_TENSION_KINDS);
  });
  const okMerges = s3.merge_candidates.every(m =>
    hasExactKeys(m, ['left_id', 'right_id', 'kind', 'cosine', 'already_linked'])
    && typeof m.left_id === 'string' && typeof m.right_id === 'string' && m.left_id !== m.right_id
    && isChoice(m.kind, ENTITY_KINDS)
    && entityKindById.get(m.left_id) === m.kind && entityKindById.get(m.right_id) === m.kind
    && isBoundedNumber(m.cosine, -1, 1)
    && typeof m.already_linked === 'boolean'
    && (!edgesTruncated || m.already_linked === true));
  return okOrphans && okConflicts && okMerges;
}
