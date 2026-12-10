// memory.recall@1 — the single retrieval facade contract (ADR-0024 D1/D2).
// Zero-dependency: cross-package types plus pure validation/canonicalization (no kernel, Node, or module imports).

import type { ConclusionTier, ContextWitness } from './learner-context.ts';
import type { FactId } from './primitives.ts';

export const RECALL_CONTRACT_VERSION = 'recall@1' as const;
export type RecallVersion = typeof RECALL_CONTRACT_VERSION;

export const RECALL_SCENES = [
  'companion_turn',
  'classroom_prep',
  'classroom_adjust',
  'today_plan',
  'workspace_search',
  'dedup',
  'dialectic',
] as const;
export type RecallScene = (typeof RECALL_SCENES)[number];

export const RECALL_REGIONS = [
  'keypoints',
  'goal',
  'scheduled_tasks',
  'learner_model',
  'experience',
  'claims',
  'preferences',
  'memory',
  'verified_playbooks',
  'course_knowledge',
  'current_answer',
  'todo',
  'inventory',
  'chronicle',
] as const;
export type RecallRegion = (typeof RECALL_REGIONS)[number];

// Existing instruction families of the local embedding server; R2 turns this into the profile registry.
export const EMBEDDING_PROFILE_NAMES = ['tutoring', 'dedup', 'dialectic'] as const;
export type EmbeddingProfileName = (typeof EMBEDDING_PROFILE_NAMES)[number];
export type RecallRecipient = 'learner' | 'workspace';

export const RECALL_BUDGET_MIN_BYTES = 1024;
export const RECALL_BUDGET_MAX_BYTES = 16_384;
export const RECALL_BUDGET_MAX_TOKENS = 1_000_000;
export const RECALL_ANCHOR_LIMIT = 64;
export const RECALL_QUERY_MAX_CHARS = 4096;

export type RecallBudget = {
  readonly bytes: number;
  readonly tokens: number;
};

export type RecallRequest = {
  readonly scene: RecallScene;
  readonly query: string;
  readonly anchors: readonly FactId[];
  readonly budget: RecallBudget;
  readonly recipient: RecallRecipient;
  readonly profile: EmbeddingProfileName;
};

export type RecallSourceRef = { readonly id: string; readonly rev: number };
export type RecallWitness = ContextWitness;
export type RecallChannel = 'R1' | 'R2' | 'R3' | 'R4' | 'hard';
export type RecallCandidateTopic = 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
export type RecallItemTopic = 'goal' | 'preference' | 'refusal' | RecallCandidateTopic;

export type RecallCandidatePoint = {
  readonly lane: 'soft';
  readonly topic: RecallCandidateTopic;
  readonly text: string;
  readonly state: string;
  readonly why: string;
  readonly sourceRefs: readonly RecallSourceRef[];
  readonly factRef?: RecallSourceRef;
  readonly conclusionTier?: ConclusionTier;
  readonly stale?: boolean;
  readonly priority: number;
  readonly truncated: boolean;
};

/** Lane-level scored candidate produced before the single budget packs it into a region. */
export type RecallCandidate = {
  readonly point: RecallCandidatePoint;
  readonly witnesses: readonly RecallWitness[];
  readonly concepts: readonly string[];
  readonly channels: readonly RecallChannel[];
  readonly conclusionTier?: ConclusionTier;
  readonly stale?: boolean;
  readonly expiresAt?: string;
};

/** Item admitted into a region after budget allocation. */
export type RecallItem = {
  readonly factRef?: RecallSourceRef;
  readonly text: string;
  readonly topic: RecallItemTopic;
  readonly state: string;
  readonly why: string;
  readonly channels: readonly RecallChannel[];
  readonly concepts: readonly string[];
  readonly witnesses: readonly RecallWitness[];
  readonly conclusionTier?: ConclusionTier;
  readonly stale?: boolean;
  readonly expiresAt?: string;
};

export type RecallRegions = Partial<Record<RecallRegion, readonly RecallItem[]>>;

export type RecallDegradationCause = 'embedding_unconfigured' | 'embedding_timeout' | 'embedding_dim_mismatch' | 'embedding_empty_vector';

export type RecallDegradation = {
  readonly cause: RecallDegradationCause;
  readonly scene: RecallScene;
  readonly profile: EmbeddingProfileName;
  readonly detail?: string;
};

export type RecallOmissionCause = 'budget' | 'held' | 'revoked' | 'expired' | 'basis_stale' | 'superseded_by_crystal' | 'unknown';

export type RecallOmission = {
  readonly region: RecallRegion;
  readonly cause: RecallOmissionCause;
  readonly count: number;
  readonly reason?: string;
};

export type RecallEmbeddingMeta = { readonly model: string; readonly dimensions: number };

export type RecallEmbeddingTrace = {
  readonly status: 'used' | 'degraded' | 'skipped';
  readonly profile: EmbeddingProfileName;
  readonly model?: string;
  readonly dim?: number;
};

export type RecallReceipt = {
  readonly version: RecallVersion;
  readonly digest: string;
  readonly embedding: RecallEmbeddingTrace;
};

export type RecallPacket = {
  readonly regions: RecallRegions;
  readonly degraded: readonly RecallDegradation[];
  readonly omissions: readonly RecallOmission[];
  readonly receipt: RecallReceipt;
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isMember = <Value extends string>(catalog: readonly Value[], value: unknown): value is Value =>
  typeof value === 'string' && (catalog as readonly string[]).includes(value);

export function isRecallScene(value: unknown): value is RecallScene {
  return isMember(RECALL_SCENES, value);
}

export function isRecallRegion(value: unknown): value is RecallRegion {
  return isMember(RECALL_REGIONS, value);
}

export function isEmbeddingProfileName(value: unknown): value is EmbeddingProfileName {
  return isMember(EMBEDDING_PROFILE_NAMES, value);
}

/** Runtime boundary for host/tool callers: rejects anything the frozen request shape cannot represent. */
export function parseRecallRequest(value: unknown): RecallRequest {
  if (!isRecord(value)) throw new Error('记忆检索请求须为对象。');
  if (!isRecallScene(value.scene)) throw new Error('记忆检索场景无效。');
  if (typeof value.query !== 'string' || [...value.query].length > RECALL_QUERY_MAX_CHARS) {
    throw new Error(`记忆检索查询须为不超过 ${RECALL_QUERY_MAX_CHARS} 字符的字符串。`);
  }
  if (
    !Array.isArray(value.anchors) ||
    value.anchors.length > RECALL_ANCHOR_LIMIT ||
    !value.anchors.every(anchor => typeof anchor === 'string' && anchor.length > 0)
  ) {
    throw new Error(`记忆检索锚点须为不超过 ${RECALL_ANCHOR_LIMIT} 个非空事实 ID。`);
  }
  if (!isRecord(value.budget)) throw new Error('记忆检索预算须为对象。');
  const { bytes, tokens } = value.budget;
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < RECALL_BUDGET_MIN_BYTES || bytes > RECALL_BUDGET_MAX_BYTES) {
    throw new Error(`记忆检索字节预算须为 ${RECALL_BUDGET_MIN_BYTES}–${RECALL_BUDGET_MAX_BYTES} 的整数。`);
  }
  if (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 1 || tokens > RECALL_BUDGET_MAX_TOKENS) {
    throw new Error(`记忆检索 token 预算须为 1–${RECALL_BUDGET_MAX_TOKENS} 的整数。`);
  }
  if (value.recipient !== 'learner' && value.recipient !== 'workspace') throw new Error('记忆检索收件方无效。');
  if (!isEmbeddingProfileName(value.profile)) throw new Error('记忆检索 embedding profile 无效。');
  return {
    scene: value.scene,
    query: value.query,
    anchors: [...value.anchors] as FactId[],
    budget: { bytes, tokens },
    recipient: value.recipient,
    profile: value.profile,
  };
}

/**
 * Canonicalizes lane candidates plus embedding metadata into the frozen packet shape.
 * Pure: the caller supplies the digest function, so contracts stay zero-dependency.
 */
export function toRecallPacket(
  request: RecallRequest,
  candidates: readonly RecallCandidate[],
  embedding: RecallEmbeddingMeta | undefined,
  digest: (text: string) => string,
): RecallPacket {
  const cause: RecallDegradationCause | undefined = embedding
    ? embedding.dimensions > 0
      ? undefined
      : 'embedding_empty_vector'
    : request.query.trim()
      ? 'embedding_unconfigured'
      : undefined;
  const trace: RecallEmbeddingTrace = cause
    ? { status: 'degraded', profile: request.profile }
    : embedding
      ? { status: 'used', profile: request.profile, model: embedding.model, dim: embedding.dimensions }
      : { status: 'skipped', profile: request.profile };
  const degraded: readonly RecallDegradation[] = cause ? [{ cause, scene: request.scene, profile: request.profile }] : [];
  const items = candidates.map(({ point, witnesses, concepts, channels, conclusionTier, stale, expiresAt }): RecallItem => {
    const tier = conclusionTier ?? point.conclusionTier;
    const isStale = stale === true || point.stale === true;
    return {
      ...(point.factRef ? { factRef: point.factRef } : {}),
      text: point.text,
      topic: point.topic,
      state: point.state,
      why: point.why,
      channels,
      concepts,
      witnesses,
      ...(tier ? { conclusionTier: tier } : {}),
      ...(isStale ? { stale: true } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
  const regions: RecallRegions = items.length ? { keypoints: items } : {};
  const omissions: readonly RecallOmission[] = [];
  const payload = { version: RECALL_CONTRACT_VERSION, regions, degraded, omissions, embedding: trace };
  return {
    regions,
    degraded,
    omissions,
    receipt: { version: RECALL_CONTRACT_VERSION, digest: digest(JSON.stringify(payload)), embedding: trace },
  };
}
