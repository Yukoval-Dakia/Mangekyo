import {
  isRecord, LifecycleError, listLiveFactRows, listTombstonedIds, manifestFactInputs,
  parseManifest, proveAuthDisjoint, readAuthChangedTick, readEdgeDirectory, readLearnerClock,
  readObjectCatalog, readSlotDerivations, revalidateManifest,
  type Db, type FactId, type LiveFactRow, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  centroidEmbedding, DEFAULT_CONFLICT_COSINE_CEILING, DEFAULT_NEAR_DUPLICATE_COSINE_FLOOR,
  extractFactEmbedding, type NormalizedEmbedding,
} from '@mangekyo/executor-memory-engine/vector-geometry';
import {
  createPythonDeriverHost, mlSensoriumDeriver, mlSensoriumMethod, type MlSensoriumConfig,
  type MlSensoriumEntityKind, type MlSensoriumEntityMeta, type MlSensoriumEvent,
  type MlSensoriumGraphEdge, type MlSensoriumInput, type MlSensoriumMistakeVector,
  type MlSensoriumOrphanPage, type MlSensoriumResult, type MlSensoriumSourceFragment,
  type PythonDeriverHost,
} from '@mangekyo/python-deriver';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { workbookAttemptType, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { studioHost, ulidExact } from '../core/identity.ts';
import { purposeAllows } from '../core/read-support.ts';
import { isRecallCarePaused } from '../knowledge/companion-recall.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

const ALLOWED_PURPOSES = [researchPurpose, 'teaching'] as const;
const RESTRICTED_MARKERS = [
  'save_only', 'save-only', 'turn_only', 'turn-only',
  'ephemeral_24h', 'ephemeral-24h', 'private', 'curiosity', 'restricted',
] as const;
const RESTRICTED_STATUSES = [
  'withdrawn', 'retracted', 'revoked', 'deleted', 'archived', 'held', 'expired',
] as const;
const RESTRICTED_FACT_TYPES = ['companion.carePause', 'companion.memoryHold'] as const;
const DENY_BOOL_KEYS = [
  'turnOnly', 'turn_only', 'withdrawn', 'retracted', 'revoked', 'deleted', 'erased',
  'tombstoned', 'held', 'ephemeral', 'private', 'sensitive', 'restricted', 'crisis',
  'isCrisis', 'is_crisis', 'blindDrop', 'blind_drop', 'excludeFromRecall', 'exclude_from_recall',
] as const;
const HELP_EXPOSED_KINDS = ['opened', 'displayed', 'used', 'assisted-completion', 'follow-up'] as const;
const ENTITY_KINDS = ['concept', 'method', 'archetype', 'misconception', 'question'] as const;
const EPOCH_RE = /^(0|[1-9][0-9]*)$/;
const DEFAULT_ATTEMPT_LIMIT = 256;
const DEFAULT_HELP_LIMIT = 256;
const DEFAULT_ASSET_LIMIT = 256;
const DEFAULT_EDGE_LIMIT = 1024;
const DEFAULT_DERIVATION_LIMIT = 64;
const MAX_CLOSURE_DEPTH = 8;
const MAX_CLOSURE_NODES = 2048;

export type BriefingPurpose = (typeof ALLOWED_PURPOSES)[number];
export type BriefingWitnessRef = Readonly<{
  id: FactId; rev: number; accessEpoch: Tick; type: string; mergedInto?: FactId;
}>;
export type FacultyMlBriefingAuth = Readonly<{
  purpose: BriefingPurpose; authChangedTick: Tick; learnerClock: Tick; asOf: string;
  witnessRefs: readonly BriefingWitnessRef[]; derivationIds: readonly string[];
}>;
export type FacultyMlBriefing = Readonly<{
  version: 'faculty-ml-briefing@1'; authorization: FacultyMlBriefingAuth;
  sensorium: MlSensoriumResult;
  meta: Readonly<{ zeroLlmTokens: true; durationMs: number; truncated: boolean; carePaused?: boolean }>;
}>;
export type FacultyMlBriefingFreshness =
  | Readonly<{ valid: true; currentAuthChangedTick: Tick }>
  | Readonly<{
      valid: false;
      reason:
        | 'memory_hold_added' | 'auth_barrier_stale' | 'witness_unavailable'
        | 'derivation_stale' | 'care_pause_active';
      currentAuthChangedTick: Tick; invalidatedIds: readonly string[];
    }>;
export type FacultyMlBriefingOptions = Readonly<{
  purpose?: string; asOf?: string; python?: Pick<PythonDeriverHost, 'derive'>;
  embeddings?: ReadonlyMap<string, NormalizedEmbedding>; config?: MlSensoriumConfig;
  maxAttempts?: number; maxAssets?: number; maxEdges?: number;
  /** Test/observability hook invoked after compute and before the synchronous revocation check. */
  beforeVerify?: (briefing: FacultyMlBriefing) => Promise<void> | void;
}>;

type GatheredBriefing = Readonly<{
  authorization: FacultyMlBriefingAuth; input: MlSensoriumInput; truncated: boolean; carePaused: boolean;
}>;
type DependencyInfo = Readonly<{ deps: readonly string[]; mergedFrom: readonly string[]; hasInvalidRef: boolean }>;
type ClosureState = {
  readonly liveById: Map<string, LiveFactRow>;
  readonly mergedTargetById: Map<string, string>;
  readonly blocked: Set<string>;
  readonly provenanceBlocked: Set<string>;
  readonly depsById: Map<string, readonly string[]>;
  readonly mergedFromById: Map<string, readonly string[]>;
  readonly visitedIds: Set<string>;
  budgetExceeded: boolean;
};

function assertAllowedPurpose(raw: string | undefined): BriefingPurpose {
  const chosen = raw ?? researchPurpose;
  if ((ALLOWED_PURPOSES as readonly string[]).includes(chosen)) return chosen as BriefingPurpose;
  throw new LifecycleError(403, 'ML 简报仅允许在已授权教研或教学用途内运行。', 'ml_briefing_purpose_denied');
}

const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const asRecord = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);

const asArray = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

const clampedNum = (v: unknown, lo: number, hi: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined;

const sliceLimit = <T>(rows: readonly T[], limit: number) => ({
  rows: rows.length > limit ? rows.slice(0, limit) : rows,
  truncated: rows.length > limit,
});

function findPrediction(
  conceptIds: readonly string[],
  predByConcept: ReadonlyMap<string, number>,
  predByConceptItem?: ReadonlyMap<string, number>,
  qid?: string,
): number | null {
  for (const cid of conceptIds) {
    const hit = (qid && predByConceptItem ? predByConceptItem.get(`${cid}:${qid}`) : undefined)
      ?? predByConcept.get(cid);
    if (hit !== undefined) return hit;
  }
  return null;
}

function addToSetMap<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.add(value);
  else map.set(key, new Set([value]));
}

function pushToListMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function readPacingByQuestion(d: Record<string, unknown>): Map<string, number> {
  const pacingByQ = new Map<string, number>();
  for (const rawP of asArray(asRecord(d.pacing)?.items)) {
    const p = asRecord(rawP);
    const qid = nonEmptyStr(p?.questionId);
    if (qid && typeof p?.effectiveDurationMs === 'number' && Number.isFinite(p.effectiveDurationMs)) {
      pacingByQ.set(qid, p.effectiveDurationMs);
    }
  }
  return pacingByQ;
}

type DerivPrediction = Readonly<{ kcId: string; itemId?: string; prob: number }>;

function extractDerivationPredictions(slotType: string, val: Record<string, unknown>): DerivPrediction[] {
  const out: DerivPrediction[] = [];
  if (slotType === forecastType) {
    const est = asRecord(val.estimate);
    const prob = typeof est?.probability === 'number' && Number.isFinite(est.probability)
      ? Math.max(0, Math.min(1, est.probability)) : undefined;
    const target = asRecord(asRecord(val.input)?.target);
    const kcId = nonEmptyStr(asRecord(target?.dimensions)?.kcId ?? val.conceptId);
    const itemId = nonEmptyStr(target?.itemId);
    if (prob !== undefined && kcId) out.push({ kcId, prob, ...(itemId ? { itemId } : {}) });
  } else if (slotType === 'learner.cognition') {
    for (const rawB of asArray(val.beliefs_v2)) {
      const b = asRecord(rawB);
      const kcId = nonEmptyStr(b?.kc_id);
      const prob = typeof b?.probability === 'number' && Number.isFinite(b.probability)
        ? Math.max(0, Math.min(1, b.probability)) : undefined;
      if (b?.state === 'observed' && kcId && prob !== undefined) out.push({ kcId, prob });
    }
  }
  return out;
}

function isRestrictedMarker(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return (RESTRICTED_MARKERS as readonly string[]).includes(norm)
    || norm.startsWith('turn_only:') || norm.startsWith('turn-only:');
}

function isExpiredBoundary(value: unknown, nowMs: number): boolean {
  if (value === undefined || value === null) return false;
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return !Number.isFinite(ms) || ms <= nowMs;
}

function hasNonEmptyCarePause(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function hasRestrictedMetadataRecord(d: Record<string, unknown>, nowMs: number): boolean {
  for (const key of DENY_BOOL_KEYS) {
    if (d[key] === true || (key === 'withdrawn' && d[key] === 'true')) return true;
  }
  if (d.recallable === false || d.allowRecall === false || d.allow_recall === false) return true;
  if (hasNonEmptyCarePause(d.carePause) || hasNonEmptyCarePause(d.care_pause)) return true;
  if (typeof d.status === 'string'
    && (RESTRICTED_STATUSES as readonly string[]).includes(d.status.trim().toLowerCase())) {
    return true;
  }
  for (const key of ['purposePreset', 'purpose_preset', 'privacyPreset', 'privacy_preset'] as const) {
    if (d[key] !== undefined && d[key] !== 'learning') return true;
  }
  for (const key of ['privacyProfile', 'privacy_profile', 'privacyScope', 'privacy_scope'] as const) {
    if (d[key] !== undefined && d[key] !== 'standard') return true;
  }
  for (const field of [d.retention, d.retentionPolicy, d.retention_policy, d.d06Tier, d.privacy, d.purpose]) {
    if (Array.isArray(field) ? field.some(isRestrictedMarker) : isRestrictedMarker(field)) return true;
  }
  const scope = asRecord(d.scope);
  for (const bound of [
    d.expiresAt, d.expires_at, d.valid_until, d.validUntil, d.ttl, scope?.validUntil, scope?.valid_until,
  ]) {
    if (isExpiredBoundary(bound, nowMs)) return true;
  }
  return false;
}

function isMergedOrArchivedData(data: unknown): boolean {
  const d = asRecord(data);
  return Boolean(d && (d.archived === true || d.mergedInto != null || d.merged_into != null));
}

function isPrivacyAuthorizedRow(
  row: Pick<LiveFactRow, 'id' | 'type' | 'purpose' | 'data'>,
  purpose: BriefingPurpose,
  held: ReadonlySet<string>,
  nowMs: number,
): boolean {
  if (held.has(row.id) || !purposeAllows(row.purpose, purpose)) return false;
  if ((RESTRICTED_FACT_TYPES as readonly string[]).includes(row.type)) return false;
  if (row.purpose.some(isRestrictedMarker)) return false;
  if (isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) return false;
  const d = asRecord(row.data);
  if (!d) return true;
  if (row.type === misconceptionType && d.origin === 'activity.studyTurn'
    && !asArray(d.turnUses).includes(purpose)) return false;
  if (hasRestrictedMetadataRecord(d, nowMs)) return false;
  for (const nested of [d.governance, d.metadata, d.meta, d.classification]) {
    const rec = asRecord(nested);
    if (rec && hasRestrictedMetadataRecord(rec, nowMs)) return false;
  }
  return true;
}

export function isAuthorizedBriefingFact(
  row: Pick<LiveFactRow, 'id' | 'type' | 'purpose' | 'data'>,
  purpose: BriefingPurpose,
  held: ReadonlySet<string>,
  nowMs = Date.now(),
): boolean {
  return isPrivacyAuthorizedRow(row, purpose, held, nowMs) && !isMergedOrArchivedData(row.data);
}

function extractRefId(raw: unknown): string | undefined {
  if (typeof raw === 'string' && ulidExact.test(raw)) return raw;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  for (const cand of [rec.id, rec.originalId, rec.kcId, rec.pageId]) {
    if (typeof cand === 'string' && ulidExact.test(cand)) return cand;
  }
  for (const key of ['sourceUse', 'fact', 'ref', 'source', 'target', 'issuance', 'submission'] as const) {
    const nested = asRecord(rec[key]);
    if (!nested) continue;
    for (const cand of [nested.id, nested.originalId, nested.kcId]) {
      if (typeof cand === 'string' && ulidExact.test(cand)) return cand;
    }
    const deep = asRecord(nested.fact) ?? asRecord(nested.ref);
    if (deep && typeof deep.id === 'string' && ulidExact.test(deep.id)) return deep.id;
  }
  return undefined;
}

function pushRef(out: string[], raw: unknown, strict = false): boolean {
  if (raw === undefined || raw === null) return true;
  const id = extractRefId(raw);
  if (id) {
    out.push(id);
    return true;
  }
  if (!strict) return true;
  if (typeof raw === 'string') return raw.trim().length === 0;
  const rec = asRecord(raw);
  if (rec && (rec.id !== undefined || rec.originalId !== undefined || rec.kcId !== undefined)) return false;
  return true;
}

function collectRowDependencyInfo(row: LiveFactRow): DependencyInfo {
  const deps: string[] = [];
  const mergedFrom: string[] = [];
  let hasInvalidRef = false;
  const d = asRecord(row.data);
  if (!d) return { deps, mergedFrom, hasInvalidRef };

  const addRef = (raw: unknown, strict = true, target = deps) => {
    if (!pushRef(target, raw, strict)) hasInvalidRef = true;
  };
  const addList = (raw: unknown, target = deps) => {
    for (const item of asArray(raw)) addRef(item, true, target);
  };
  const addRelease = (raw: unknown) => {
    const rel = asRecord(raw);
    if (!rel) return;
    addRef(rel.releaseRef);
    for (const rawItem of asArray(rel.items)) {
      const item = asRecord(rawItem);
      if (!item) continue;
      addRef(item.promptRef);
      addRef(item.workRef);
      for (const rawCrit of asArray(item.criteria)) {
        const crit = asRecord(rawCrit);
        if (!crit) continue;
        addRef(asRecord(crit.source)?.ref);
        for (const rawLink of asArray(crit.kcLinks)) addRef(asRecord(rawLink)?.kcId);
      }
    }
  };
  const addPaper = (paper: Record<string, unknown>) => {
    addRef(paper.materialId);
    addRelease(paper.assessmentRelease);
    for (const rawQ of asArray(paper.questions)) {
      const q = asRecord(rawQ);
      if (!q) continue;
      addRef(q.sourceQuestionRef);
      addList(q.conceptIds);
      for (const sm of asArray(q.sharedMaterials)) addRef(asRecord(sm)?.source ?? sm);
      addList(q.intakeBasis);
      addList(q.sourceBasis);
    }
  };
  const addHelpTarget = (raw: unknown) => {
    const target = asRecord(raw);
    if (!target) return;
    addRef(target.activityId);
    addRef(target.issuance);
  };

  for (const field of [
    'basis', 'sourceUses', 'sourceRefs', 'sources', 'evidence',
    'evidence_refs', 'links', 'controlledBasis',
  ] as const) addList(d[field]);
  for (const key of [
    'source', 'sourceId', 'materialId', 'originId', 'parentPageId', 'patternId',
    'conceptId', 'paperId', 'turnId', 'attemptId', 'targetSubmissionId', 'supersedes', 'verification',
  ] as const) addRef(d[key], key !== 'source' && key !== 'sourceId' && key !== 'originId');
  addList(d.mergedFrom, mergedFrom);
  addList(d.merged_from, mergedFrom);
  for (const rawMove of asArray(d.movedBlocks)) addRef(asRecord(rawMove)?.pageId);
  for (const rawDec of asArray(d.reflectionDecisions)) {
    const dec = asRecord(rawDec);
    if (!dec) continue;
    addRef(dec.sourceId);
    addRef(dec.conceptId);
  }
  for (const rawBlock of asArray(d.blocks)) {
    const body = asRecord(asRecord(rawBlock)?.body);
    if (!body) continue;
    if (body.kind === 'image' || body.kind === 'sharedMaterial' || body.kind === 'reference') {
      const refId = extractRefId(body.kind === 'reference' ? body.target : body.source);
      if (refId) deps.push(refId);
      else hasInvalidRef = true;
    } else if (body.kind === 'related') {
      for (const entry of asArray(body.allOf)) {
        const condId = typeof entry === 'string' ? entry : asRecord(entry)?.id;
        if (typeof condId === 'string' && ulidExact.test(condId)) deps.push(condId);
      }
    }
  }
  addRelease(d.assessmentRelease);

  if (row.type === workbookAttemptType) {
    const paper = asRecord(d.paper);
    if (paper) addPaper(paper);
    const attachments = asRecord(d.questionAttachments);
    if (attachments) for (const list of Object.values(attachments)) addList(list);
  } else if (row.type === workbookPaperType) {
    addPaper(d);
  } else if (row.type === interactiveCheckType) {
    addRef(d.questionRef);
    addRef(d.sourceQuestionRef);
    addList(d.conceptIds);
  } else if (row.type === helpExposureType) {
    addHelpTarget(d.mount);
    addHelpTarget(d.target);
    const ans = asRecord(d.answer);
    if (ans) {
      addRef(ans.submission);
      addHelpTarget(ans.target);
    }
    for (const key of ['content', 'display', 'operation', 'use'] as const) addRef(d[key]);
  } else if (row.type === textbookPageType || row.type === assetType || row.type === materialType) {
    addList(d.conceptIds);
  } else if (row.type === 'content.knowledgeEdge') {
    const edge = parseEdgeRow(row);
    if (!edge) hasInvalidRef = true;
    else {
      deps.push(edge.fromId, edge.toId, ...edge.sourceIds);
      if (edge.verificationId) deps.push(edge.verificationId);
    }
  } else if (row.type === misconceptionType) {
    addRef(d.source);
  } else if (row.type === 'activity.studyTurn') {
    addRef(asRecord(d.currentObject)?.id);
  }

  return {
    deps: [...new Set(deps)].filter(id => id !== row.id),
    mergedFrom: [...new Set(mergedFrom)].filter(id => id !== row.id),
    hasInvalidRef,
  };
}

async function batchReadLiveByIds(
  tx: ReadTransaction,
  ids: readonly string[],
  purpose: BriefingPurpose,
): Promise<LiveFactRow[]> {
  if (!ids.length) return [];
  const out: LiveFactRow[] = [];
  for (let i = 0; i < ids.length; i += 256) {
    const batch = ids.slice(i, i + 256) as FactId[];
    const rows = await listLiveFactRows(tx, { ids: batch, purpose });
    out.push(...rows);
  }
  return out;
}

function parseEdgeRow(row: LiveFactRow): {
  fromId: string; toId: string; relation: string; sourceIds: readonly string[]; verificationId?: string;
} | undefined {
  const raw = asRecord(row.data);
  const body = asRecord(raw?.edge) ?? raw;
  if (!body) return undefined;
  const fromId = extractRefId(body.from_ref ?? body.from);
  const toId = extractRefId(body.to_ref ?? body.to);
  const relation = nonEmptyStr(body.kind);
  if (!fromId || !toId || !relation) return undefined;
  const sourceIds = asArray(body.sourceUses).map(extractRefId).filter((v): v is string => Boolean(v));
  const verificationId = extractRefId(body.verification);
  return { fromId, toId, relation, sourceIds, ...(verificationId ? { verificationId } : {}) };
}

function createClosureState(): ClosureState {
  return {
    liveById: new Map(),
    mergedTargetById: new Map(),
    blocked: new Set(),
    provenanceBlocked: new Set(),
    depsById: new Map(),
    mergedFromById: new Map(),
    visitedIds: new Set(),
    budgetExceeded: false,
  };
}

function markBlocked(closure: ClosureState, id: string): void {
  closure.visitedIds.add(id);
  closure.blocked.add(id);
  closure.provenanceBlocked.add(id);
}

function registerClosureRow(
  closure: ClosureState,
  row: LiveFactRow,
  purpose: BriefingPurpose,
  held: ReadonlySet<string>,
  nowMs: number,
  frontier: Set<string>,
): void {
  if (!isPrivacyAuthorizedRow(row, purpose, held, nowMs)) {
    markBlocked(closure, row.id);
    return;
  }
  closure.visitedIds.add(row.id);
  closure.liveById.set(row.id, row);
  if (isMergedOrArchivedData(row.data)) {
    closure.blocked.add(row.id);
    const d = asRecord(row.data);
    const target = extractRefId(d?.mergedInto) ?? extractRefId(d?.merged_into);
    if (target) closure.mergedTargetById.set(row.id, target);
  }
  const info = collectRowDependencyInfo(row);
  if (info.hasInvalidRef) markBlocked(closure, row.id);
  closure.depsById.set(row.id, info.deps);
  closure.mergedFromById.set(row.id, info.mergedFrom);
  for (const depId of [...info.deps, ...info.mergedFrom]) {
    if (!closure.visitedIds.has(depId)) frontier.add(depId);
  }
}

function propagateClosureBlocked(closure: ClosureState): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of closure.liveById.keys()) {
      const deps = closure.depsById.get(id) ?? [];
      const mfrom = closure.mergedFromById.get(id) ?? [];
      const badDep = deps.some(depId => closure.blocked.has(depId) || !closure.liveById.has(depId));
      const badMergedFrom = mfrom.some(mfId => {
        if (closure.provenanceBlocked.has(mfId) || !closure.liveById.has(mfId)) return true;
        if (closure.blocked.has(mfId) && closure.mergedTargetById.get(mfId) !== id) return true;
        return false;
      });
      if ((badDep || badMergedFrom) && (!closure.provenanceBlocked.has(id) || !closure.blocked.has(id))) {
        closure.provenanceBlocked.add(id);
        closure.blocked.add(id);
        changed = true;
      }
    }
  }
}

async function expandClosure(
  tx: ReadTransaction,
  closure: ClosureState,
  seedRows: readonly LiveFactRow[],
  extraSeedIds: readonly string[],
  purpose: BriefingPurpose,
  held: ReadonlySet<string>,
  nowMs: number,
): Promise<void> {
  let frontier = new Set<string>();
  for (const row of seedRows) {
    if (!closure.visitedIds.has(row.id)) {
      registerClosureRow(closure, row, purpose, held, nowMs, frontier);
    }
  }
  for (const id of extraSeedIds) {
    if (ulidExact.test(id) && !closure.visitedIds.has(id)) frontier.add(id);
  }

  for (let depth = 0; depth < MAX_CLOSURE_DEPTH && frontier.size > 0; depth += 1) {
    const batchIds: string[] = [];
    for (const id of frontier) {
      if (closure.visitedIds.has(id)) continue;
      if (held.has(id)) markBlocked(closure, id);
      else batchIds.push(id);
    }
    if (!batchIds.length) {
      frontier.clear();
      break;
    }
    if (closure.visitedIds.size + batchIds.length > MAX_CLOSURE_NODES) {
      closure.budgetExceeded = true;
      for (const id of batchIds) markBlocked(closure, id);
      frontier.clear();
      break;
    }

    const [tombstoned, liveRows] = await Promise.all([
      listTombstonedIds(tx, 'fact', batchIds),
      batchReadLiveByIds(tx, batchIds, purpose),
    ]);
    const liveMap = new Map(liveRows.map(r => [r.id as string, r]));
    const nextFrontier = new Set<string>();
    for (const id of batchIds) {
      const row = liveMap.get(id);
      if (!row || tombstoned.has(id)) markBlocked(closure, id);
      else registerClosureRow(closure, row, purpose, held, nowMs, nextFrontier);
    }
    frontier = nextFrontier;
  }

  const unresolvedFrontier = [...frontier].filter(id => !closure.visitedIds.has(id));
  if (unresolvedFrontier.length > 0) {
    closure.budgetExceeded = true;
    for (const id of unresolvedFrontier) markBlocked(closure, id);
  }
  propagateClosureBlocked(closure);
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function toUtcIso(raw: unknown, fallback: string): string {
  const ms = parseTimestampMs(raw);
  return ms !== undefined ? new Date(ms).toISOString() : fallback;
}

function isFutureFactData(d: Record<string, unknown>, asOfMs: number): boolean {
  for (const key of ['updatedAt', 'submittedAt', 'occurredAt', 'savedAt', 'createdAt'] as const) {
    const raw = d[key];
    if (raw === undefined || raw === null) continue;
    const ms = parseTimestampMs(raw);
    if (ms === undefined || ms > asOfMs) return true;
  }
  return false;
}

function normalizeEmbeddingOpt(
  row: LiveFactRow,
  authorizedExternal?: ReadonlyMap<string, NormalizedEmbedding>,
): NormalizedEmbedding | undefined {
  const inline = extractFactEmbedding(row.data);
  if (inline) return inline;
  const ext = authorizedExternal?.get(row.id);
  return ext ? extractFactEmbedding({ embedding: ext }) : undefined;
}

function extractCorrectness(result: unknown): number | undefined {
  if (result === 'correct') return 1;
  if (result === 'partial') return 0.5;
  if (result === 'incorrect') return 0;
  return undefined;
}

function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeLatencyResidual(actualMs: number | undefined, baselineMs: number): number {
  if (actualMs === undefined || !Number.isFinite(actualMs) || actualMs < 0 || baselineMs <= 0) return 0;
  const ratio = Math.log((actualMs + 1000) / (baselineMs + 1000));
  return Math.max(-5, Math.min(5, Number(ratio.toFixed(6))));
}

function pausedSensoriumResult(asOf: string): MlSensoriumResult {
  return {
    method_version: mlSensoriumMethod,
    as_of: asOf,
    event_count: 0,
    s1_changepoint: {
      status: 'unknown', reason: 'care_pause_active',
      uncertainty_interval: [0, 1], analyzed_series: 0, changepoints: [],
    },
    s2_coerror: {
      status: 'insufficient_data', reason: 'care_pause_active', truncated: false,
      basket_count: 0, clusters: [],
    },
    s3_vector_radar: {
      status: 'unknown', reason: 'care_pause_active', truncated: false,
      orphan_gravity: [], conflict_pairs: [], merge_candidates: [],
    },
  };
}

function buildSensoriumConfig(config?: MlSensoriumConfig, edgesTruncated = false): MlSensoriumConfig {
  return {
    conflict_cosine_ceiling: DEFAULT_CONFLICT_COSINE_CEILING,
    merge_cosine_floor: DEFAULT_NEAR_DUPLICATE_COSINE_FLOOR,
    ...config,
    ...(edgesTruncated ? { graph_edges_truncated: true } : {}),
  };
}

function emptySensoriumInput(asOf: string, config?: MlSensoriumConfig): MlSensoriumInput {
  return {
    as_of: asOf, events: [], entities: [], graph_edges: [],
    orphan_pages: [], recent_mistakes: [], source_fragments: [],
    config: buildSensoriumConfig(config),
  };
}

function hasNonEmptySensoriumOutput(s: MlSensoriumResult): boolean {
  return s.event_count > 0
    || s.s1_changepoint.analyzed_series > 0
    || s.s1_changepoint.changepoints.length > 0
    || s.s2_coerror.basket_count > 0
    || s.s2_coerror.clusters.length > 0
    || s.s3_vector_radar.orphan_gravity.length > 0
    || s.s3_vector_radar.conflict_pairs.length > 0
    || s.s3_vector_radar.merge_candidates.length > 0;
}

function extractEventFactId(raw: string): string {
  const colon = raw.indexOf(':');
  const head = colon > 0 ? raw.slice(0, colon) : raw;
  return ulidExact.test(head) ? head : raw;
}

function collectSensoriumReferencedUlids(s: MlSensoriumResult): string[] {
  const ulidCandidates = [
    ...s.s1_changepoint.changepoints.filter(cp => cp.target_kind === 'concept').map(cp => cp.target_id),
    ...s.s2_coerror.clusters.flatMap(cl => cl.entity_ids),
    ...s.s3_vector_radar.orphan_gravity.map(h => h.page_id),
    ...s.s3_vector_radar.conflict_pairs.flatMap(c => [
      c.left_id, c.right_id, c.left_source_id, c.right_source_id, ...c.shared_concept_ids,
    ]),
    ...s.s3_vector_radar.merge_candidates.flatMap(m => [m.left_id, m.right_id]),
  ].filter(v => ulidExact.test(v));
  const eventFactIds = [
    ...s.s1_changepoint.changepoints.flatMap(cp => cp.evidence_event_ids),
    ...s.s2_coerror.clusters.flatMap(cl => cl.evidence_event_ids),
    ...s.s3_vector_radar.orphan_gravity.flatMap(h => h.matched_mistake_ids),
  ].map(extractEventFactId);
  return [...new Set([...ulidCandidates, ...eventFactIds])];
}

/** Gather strictly authorized, Kagami-bounded inputs for the 0-token ML sensorium. */
export async function gatherFacultyMlBriefingInput(
  tx: ReadTransaction,
  options: FacultyMlBriefingOptions = {},
): Promise<GatheredBriefing> {
  const purpose = assertAllowedPurpose(options.purpose);
  const asOf = toUtcIso(options.asOf, new Date().toISOString());
  const asOfMs = Date.parse(asOf);
  const maxAttempts = Math.max(1, Math.min(1024, Math.floor(options.maxAttempts ?? DEFAULT_ATTEMPT_LIMIT)));
  const maxAssets = Math.max(1, Math.min(1024, Math.floor(options.maxAssets ?? DEFAULT_ASSET_LIMIT)));
  const maxEdges = Math.max(1, Math.min(4096, Math.floor(options.maxEdges ?? DEFAULT_EDGE_LIMIT)));

  const [authChangedTick, learnerClock, carePaused] = await Promise.all([
    readAuthChangedTick(tx),
    readLearnerClock(tx),
    isRecallCarePaused(tx, asOfMs),
  ]);
  if (carePaused) {
    return {
      authorization: { purpose, authChangedTick, learnerClock, asOf, witnessRefs: [], derivationIds: [] },
      input: emptySensoriumInput(asOf, options.config),
      truncated: false,
      carePaused: true,
    };
  }

  const [held, attemptRowsRaw, helpRowsRaw, assetRowsRaw, derivationRowsRaw] = await Promise.all([
    listMemoryHolds(tx),
    readObjectCatalog(tx, {
      types: [workbookAttemptType, interactiveCheckType],
      purpose, excludeHeld: true, order: 'created_desc', limit: maxAttempts + 1,
    }),
    readObjectCatalog(tx, {
      types: [helpExposureType],
      purpose, excludeHeld: true, order: 'created_desc', limit: DEFAULT_HELP_LIMIT + 1,
    }),
    readObjectCatalog(tx, {
      types: [assetType, textbookPageType, misconceptionType, materialType],
      purpose, excludeHeld: true, order: 'changed_desc', limit: maxAssets + 1,
    }),
    readSlotDerivations(tx, {
      slotTypes: [forecastType, 'learner.cognition'],
      lifecycles: ['effective'], currentOnly: true, onlyLive: true,
      order: 'effective_desc', limit: DEFAULT_DERIVATION_LIMIT + 1,
    }),
  ]);

  const { rows: attemptRows, truncated: attemptsTruncated } = sliceLimit(attemptRowsRaw, maxAttempts);
  const { rows: helpRows, truncated: helpTruncated } = sliceLimit(helpRowsRaw, DEFAULT_HELP_LIMIT);
  const { rows: assetRows, truncated: assetsTruncated } = sliceLimit(assetRowsRaw, maxAssets);
  const { rows: derivationRows, truncated: derivationsTruncated } = sliceLimit(
    derivationRowsRaw, DEFAULT_DERIVATION_LIMIT,
  );

  const closure = createClosureState();
  await expandClosure(tx, closure, [...attemptRows, ...helpRows, ...assetRows], [], purpose, held, asOfMs);
  const isBlockedId = (id: string): boolean =>
    held.has(id) || closure.blocked.has(id) || !closure.liveById.has(id);

  // Read authorized edges via Kagami edge directory (limit + 1 to detect saturation).
  const anchors = [...closure.liveById.keys()].filter(id => !closure.blocked.has(id));
  const edgeRowsRaw = anchors.length
    ? await readEdgeDirectory(tx, {
        anchors, direction: 'both', state: 'explicit', purpose, limit: maxEdges + 1,
      })
    : [];
  const { rows: edgeRows, truncated: edgesTruncated } = sliceLimit(edgeRowsRaw, maxEdges);

  // Validate derivation manifests and gather all derivation input & concept IDs for transitive closure.
  type CheckedDeriv = Readonly<{
    id: string;
    predictions: readonly DerivPrediction[];
    inputs: readonly { readonly id: FactId; readonly rev: number; readonly accessEpoch: Tick }[];
  }>;
  const checkedDerivs: CheckedDeriv[] = [];
  const derivExtraIds: string[] = [];
  for (const deriv of derivationRows) {
    let manifest;
    try { manifest = parseManifest(deriv.manifest); } catch { continue; }
    if ((await revalidateManifest(tx, manifest, purpose)).kind !== 'valid') continue;
    const inputs = await manifestFactInputs(tx, manifest.inputs);
    if (inputs.some(inp => held.has(inp.id))) continue;
    const val = asRecord(asRecord(deriv.value)?.value ?? deriv.value);
    if (!val) continue;
    const predictions = extractDerivationPredictions(deriv.slotType, val);
    if (!predictions.length) continue;
    for (const inp of inputs) derivExtraIds.push(inp.id);
    for (const pred of predictions) if (ulidExact.test(pred.kcId)) derivExtraIds.push(pred.kcId);
    checkedDerivs.push({ id: deriv.id, predictions, inputs });
  }

  // Expand edges and derivation inputs/concepts in the same fail-closed transitive closure.
  if (edgeRows.length || derivExtraIds.length) {
    await expandClosure(tx, closure, edgeRows, derivExtraIds, purpose, held, asOfMs);
  }

  const authorizedFacts = new Map<string, LiveFactRow>();
  for (const [id, row] of closure.liveById) {
    if (!closure.blocked.has(id)) authorizedFacts.set(id, row);
  }

  const witnessMap = new Map<string, BriefingWitnessRef>();
  const recordWitnessClosure = (rootId: string) => {
    const queue: Array<{ readonly id: string; readonly mergedInto?: FactId }> = [{ id: rootId }];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const { id, mergedInto } = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const row = closure.liveById.get(id);
      if (!row || closure.provenanceBlocked.has(id)) continue;
      if (closure.blocked.has(id) && (!mergedInto || closure.mergedTargetById.get(id) !== mergedInto)) continue;
      if (!witnessMap.has(id)) {
        witnessMap.set(id, {
          id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch, type: row.type,
          ...(mergedInto ? { mergedInto } : {}),
        });
      }
      for (const depId of closure.depsById.get(id) ?? []) {
        if (!seen.has(depId)) queue.push({ id: depId });
      }
      for (const mfId of closure.mergedFromById.get(id) ?? []) {
        if (!seen.has(mfId)) queue.push({ id: mfId, mergedInto: row.id });
      }
    }
  };

  const isConceptRow = (row: LiveFactRow | undefined): boolean =>
    Boolean(row && row.type === assetType && asRecord(row.data)?.kind === 'concept');

  const graphEdges: MlSensoriumGraphEdge[] = [];
  const connectedNodes = new Set<string>();
  const conceptChapterByEdge = new Map<string, string>();
  const linkedConceptsByNode = new Map<string, Set<string>>();
  const edgePolaritiesByNode = new Map<string, Set<'affirm' | 'deny'>>();
  const disputedNodes = new Set<string>();

  for (const row of edgeRows) {
    if (isBlockedId(row.id)) continue;
    const edge = parseEdgeRow(row);
    if (!edge || isBlockedId(edge.fromId) || isBlockedId(edge.toId)) continue;
    if (edge.sourceIds.some(isBlockedId)) continue;
    if (edge.verificationId && isBlockedId(edge.verificationId)) continue;
    graphEdges.push({ from_id: edge.fromId, to_id: edge.toId, relation: edge.relation });
    connectedNodes.add(edge.fromId);
    connectedNodes.add(edge.toId);
    if (edge.relation === 'maps_to_chapter') conceptChapterByEdge.set(edge.fromId, edge.toId);
    const fromConcept = isConceptRow(authorizedFacts.get(edge.fromId));
    const toConcept = isConceptRow(authorizedFacts.get(edge.toId));
    if (toConcept) addToSetMap(linkedConceptsByNode, edge.fromId, edge.toId);
    if (fromConcept) addToSetMap(linkedConceptsByNode, edge.toId, edge.fromId);
    if (edge.relation === 'supports') {
      addToSetMap(edgePolaritiesByNode, edge.fromId, 'affirm');
    } else if (edge.relation === 'contradicts') {
      addToSetMap(edgePolaritiesByNode, edge.fromId, 'deny');
      if (!fromConcept && !toConcept) {
        disputedNodes.add(edge.fromId);
        disputedNodes.add(edge.toId);
      }
    }
    recordWitnessClosure(row.id);
  }

  // Extract p_hat only from authorized derivations whose full input & concept closure is clean.
  const predByConceptItem = new Map<string, number>();
  const predByConcept = new Map<string, number>();
  const derivationIds: string[] = [];
  for (const deriv of checkedDerivs) {
    const allInputsValid = deriv.inputs.every(inp => {
      if (isBlockedId(inp.id)) return false;
      const live = authorizedFacts.get(inp.id);
      return live !== undefined && live.currentRev === inp.rev && live.accessEpoch === inp.accessEpoch;
    });
    if (!allInputsValid) continue;
    const usedConcepts: string[] = [];
    for (const { kcId, itemId, prob } of deriv.predictions) {
      if (isBlockedId(kcId)) continue;
      if (itemId && !predByConceptItem.has(`${kcId}:${itemId}`)) predByConceptItem.set(`${kcId}:${itemId}`, prob);
      if (!predByConcept.has(kcId)) predByConcept.set(kcId, prob);
      usedConcepts.push(kcId);
    }
    if (usedConcepts.length > 0) {
      derivationIds.push(deriv.id);
      for (const inp of deriv.inputs) recordWitnessClosure(inp.id);
      for (const kcId of usedConcepts) recordWitnessClosure(kcId);
    }
  }

  // Index authorized help exposures (activity-level tick-bounded + submission-level exact).
  const exposedBySubmission = new Map<string, LiveFactRow[]>();
  const exposedByActivity = new Map<string, Array<{ readonly row: LiveFactRow; readonly createdTick: bigint }>>();
  const bindAct = (target: Record<string, unknown> | undefined, itemIds: readonly string[], row: LiveFactRow) => {
    const actId = extractRefId(target?.activityId);
    const issId = extractRefId(target?.issuance);
    const actEntry = { row, createdTick: BigInt(row.createdTick) };
    for (const itemId of itemIds) {
      if (actId && !isBlockedId(actId)) pushToListMap(exposedByActivity, `${actId}:${itemId}`, actEntry);
      if (issId && issId !== actId && !isBlockedId(issId)) {
        pushToListMap(exposedByActivity, `${issId}:${itemId}`, actEntry);
      }
    }
  };
  for (const row of helpRows) {
    if (isBlockedId(row.id)) continue;
    const d = asRecord(row.data);
    const kind = nonEmptyStr(d?.kind);
    if (!kind || !(HELP_EXPOSED_KINDS as readonly string[]).includes(kind)) continue;
    if (kind === 'assisted-completion' || kind === 'follow-up') {
      const ans = asRecord(d?.answer);
      const subId = extractRefId(ans?.submission);
      const itemId = nonEmptyStr(asRecord(asRecord(ans?.target)?.item)?.itemId);
      if (subId && itemId && !isBlockedId(subId)) pushToListMap(exposedBySubmission, `${subId}:${itemId}`, row);
    } else if (kind === 'used') {
      const opId = extractRefId(d?.operation);
      const target = asRecord(d?.target);
      const itemId = nonEmptyStr(asRecord(target?.item)?.itemId);
      if (opId && itemId && !isBlockedId(opId)) pushToListMap(exposedBySubmission, `${opId}:${itemId}`, row);
      if (itemId) bindAct(target, [itemId], row);
    } else {
      const mount = asRecord(d?.mount);
      const itemIds = [
        nonEmptyStr(asRecord(mount?.item)?.itemId),
        ...asArray(d?.alsoAppliesTo).map(entry => nonEmptyStr(asRecord(entry)?.itemId)),
      ].filter((id): id is string => id !== undefined);
      bindAct(mount, itemIds, row);
    }
  }

  // Index authorized entity metadata and normalized embeddings across all clean facts.
  const entities: MlSensoriumEntityMeta[] = [];
  const entityVectors = new Map<string, NormalizedEmbedding>();
  const orphanPages: MlSensoriumOrphanPage[] = [];
  const sourceFragments: MlSensoriumSourceFragment[] = [];

  for (const row of authorizedFacts.values()) {
    const d = asRecord(row.data);
    if (!d || isFutureFactData(d, asOfMs)) continue;
    const emb = normalizeEmbeddingOpt(row, options.embeddings);
    if (row.type === assetType) {
      const kind = nonEmptyStr(d.kind);
      if (kind && (ENTITY_KINDS as readonly string[]).includes(kind)) {
        const chapterId = nonEmptyStr(d.chapterId) ?? conceptChapterByEdge.get(row.id) ?? null;
        const subjectId = nonEmptyStr(d.subjectId) ?? nonEmptyStr(d.discipline) ?? null;
        if (emb) entityVectors.set(row.id, emb);
        entities.push({
          entity_id: row.id, kind: kind as MlSensoriumEntityKind,
          ...(chapterId ? { chapter_id: chapterId } : {}),
          ...(subjectId ? { subject_id: subjectId } : {}),
          ...(emb ? { embedding_model: emb.model, vector: emb.vector } : {}),
        });
        recordWitnessClosure(row.id);
      }
    } else if (row.type === misconceptionType) {
      const cid = extractRefId(d.conceptId);
      if (cid && isBlockedId(cid)) continue;
      if (emb) entityVectors.set(row.id, emb);
      entities.push({
        entity_id: row.id, kind: 'misconception',
        ...(emb ? { embedding_model: emb.model, vector: emb.vector } : {}),
      });
      recordWitnessClosure(row.id);
    }
  }

  // Project authorized orphan textbook pages (skipped conservatively if edges were truncated) and fragments.
  for (const row of authorizedFacts.values()) {
    const d = asRecord(row.data);
    if (!d || isFutureFactData(d, asOfMs)) continue;
    const inlineConceptIds = asArray(d.conceptIds)
      .map(nonEmptyStr)
      .filter((id): id is string => id !== undefined && !isBlockedId(id));
    const edgeConceptIds = [...(linkedConceptsByNode.get(row.id) ?? [])].filter(id => !isBlockedId(id));
    const conceptIds = [...new Set([...inlineConceptIds, ...edgeConceptIds])];
    const directEmb = normalizeEmbeddingOpt(row, options.embeddings);
    const fallbackEmb = directEmb ?? centroidEmbedding(
      conceptIds.map(id => entityVectors.get(id)).filter((v): v is NormalizedEmbedding => Boolean(v)),
    );
    const isTextbook = row.type === textbookPageType || (row.type === assetType && d.kind === 'textbook');
    if (isTextbook && !edgesTruncated && !connectedNodes.has(row.id) && fallbackEmb) {
      orphanPages.push({
        page_id: row.id, updated_at: toUtcIso(d.updatedAt ?? d.savedAt ?? d.createdAt, asOf),
        concept_ids: inlineConceptIds, embedding_model: fallbackEmb.model, vector: fallbackEmb.vector,
      });
      recordWitnessClosure(row.id);
    }
    const isFragmentHost = isTextbook || row.type === materialType
      || (row.type === assetType && d.kind === 'capture');
    if (isFragmentHost && conceptIds.length > 0 && fallbackEmb) {
      const basisSourceId = asArray(d.basis).map(extractRefId).find((id): id is string => id !== undefined);
      const sourceId = nonEmptyStr(d.sourceId) ?? nonEmptyStr(d.materialId)
        ?? nonEmptyStr(d.originId) ?? basisSourceId ?? row.id;
      if (!ulidExact.test(sourceId) || !isBlockedId(sourceId)) {
        const edgePols = edgePolaritiesByNode.get(row.id);
        const derivedPol = edgePols && edgePols.size === 1 ? [...edgePols][0] : undefined;
        const polarity = d.polarity === 'affirm' || d.polarity === 'deny' ? d.polarity : derivedPol;
        const disputed = d.disputed === true
          || disputedNodes.has(row.id)
          || (edgePols !== undefined && edgePols.size > 1);
        sourceFragments.push({
          item_id: row.id, source_id: sourceId, concept_ids: conceptIds,
          embedding_model: fallbackEmb.model, vector: fallbackEmb.vector,
          ...(polarity ? { polarity } : {}), ...(disputed ? { disputed: true } : {}),
        });
        recordWitnessClosure(row.id);
        for (const cid of conceptIds) recordWitnessClosure(cid);
        if (ulidExact.test(sourceId)) recordWitnessClosure(sourceId);
      }
    }
  }

  // Precompute real pacing duration baselines across authorized attempts (no non-schema fields needed).
  const conceptDurations = new Map<string, number[]>();
  const allDurations: number[] = [];
  for (const row of attemptRows) {
    if (row.type !== workbookAttemptType || isBlockedId(row.id)) continue;
    const d = asRecord(row.data);
    const subMs = d ? parseTimestampMs(d.submittedAt) : undefined;
    if (!d || subMs === undefined || subMs > asOfMs) continue;
    const pacingByQ = readPacingByQuestion(d);
    for (const rawQ of asArray(asRecord(d.paper)?.questions)) {
      const q = asRecord(rawQ);
      const qid = nonEmptyStr(q?.id);
      const ms = qid ? pacingByQ.get(qid) : undefined;
      if (ms === undefined || ms <= 0) continue;
      allDurations.push(ms);
      for (const cid of asArray(q?.conceptIds)) {
        const s = nonEmptyStr(cid);
        if (s && !isBlockedId(s)) pushToListMap(conceptDurations, s, ms);
      }
    }
  }
  const globalMedianMs = median(allDurations);

  // Project authorized S1/S2 events and S3 recent mistake vectors with strict as_of cutoff.
  const events: MlSensoriumEvent[] = [];
  const recentMistakes: MlSensoriumMistakeVector[] = [];
  const cleanConceptIds = (raw: unknown): string[] | undefined => {
    const ids = asArray(raw).map(nonEmptyStr).filter((v): v is string => Boolean(v));
    const clean = ids.filter(id => ulidExact.test(id) && !isBlockedId(id));
    return ids.length > 0 && clean.length !== ids.length ? undefined : clean;
  };

  for (const row of attemptRows) {
    if (isBlockedId(row.id)) continue;
    const d = asRecord(row.data);
    if (!d) continue;

    if (row.type === workbookAttemptType) {
      const submittedMs = parseTimestampMs(d.submittedAt);
      if (submittedMs === undefined || submittedMs > asOfMs) continue;
      const occurredAt = new Date(submittedMs).toISOString();
      const paperId = extractRefId(d.paperId);
      if (paperId && isBlockedId(paperId)) continue;
      const paper = asRecord(d.paper);
      const matId = extractRefId(paper?.materialId);
      if (matId && isBlockedId(matId)) continue;
      const questions = asArray(paper?.questions).map(asRecord).filter((q): q is Record<string, unknown> => Boolean(q));
      const feedbackMap = new Map<string, Record<string, unknown>>();
      for (const rawFb of asArray(d.feedback)) {
        const fb = asRecord(rawFb);
        const qid = nonEmptyStr(fb?.questionId);
        if (qid) feedbackMap.set(qid, fb!);
      }
      const pacingByQ = readPacingByQuestion(d);
      const attemptMedianMs = median([...pacingByQ.values()].filter(v => v > 0));
      const sessionKey = nonEmptyStr(d.sessionKey) ?? row.id;
      const attemptTick = BigInt(row.createdTick);

      let contributed = false;
      for (let idx = 0; idx < questions.length; idx += 1) {
        const q = questions[idx]!;
        const qid = nonEmptyStr(q.id);
        if (!qid) continue;
        const srcQId = extractRefId(q.sourceQuestionRef);
        if (srcQId && isBlockedId(srcQId)) continue;
        const sharedBlocked = asArray(q.sharedMaterials).some(sm => {
          const sid = extractRefId(asRecord(sm)?.source) ?? extractRefId(sm);
          return Boolean(sid && isBlockedId(sid));
        });
        if (sharedBlocked) continue;
        const conceptIds = cleanConceptIds(q.conceptIds);
        if (!conceptIds) continue;
        const fb = feedbackMap.get(qid);
        const correctness = extractCorrectness(fb?.result);
        if (correctness === undefined) continue;

        const subHelps = exposedBySubmission.get(`${row.id}:${qid}`) ?? [];
        const actHelps = (paperId ? exposedByActivity.get(`${paperId}:${qid}`) ?? [] : [])
          .filter(h => h.createdTick <= attemptTick)
          .map(h => h.row);
        const matchedHelps = [...subHelps, ...actHelps];
        const exposed = matchedHelps.length > 0
          || (typeof fb?.helpLevel === 'string' && fb.helpLevel !== 'independent')
          || (typeof d.helpLevel === 'string' && d.helpLevel !== 'independent');
        const independence = clampedNum(fb?.independence, 0, 1) ?? (exposed ? 0 : 1);
        const conceptDurSamples = conceptIds.flatMap(cid => conceptDurations.get(cid) ?? []);
        const expectedMs = typeof q.estimatedDurationMs === 'number' && q.estimatedDurationMs > 0
          ? q.estimatedDurationMs
          : conceptDurSamples.length >= 2 ? median(conceptDurSamples)
            : pacingByQ.size >= 2 ? attemptMedianMs : globalMedianMs;
        const latencyResidual = clampedNum(fb?.latencyResidual, -10, 10)
          ?? computeLatencyResidual(pacingByQ.get(qid), expectedMs);
        const load = clampedNum(fb?.load, 0, 1)
          ?? Math.max(0, Math.min(1, (idx + 1) / Math.max(1, questions.length)));
        const pHat = clampedNum(fb?.pHat, 0, 1)
          ?? findPrediction(conceptIds, predByConcept, predByConceptItem, qid);
        const eventId = `${row.id}:${qid}`;
        events.push({
          event_id: eventId, fact_id: row.id, fact_rev: row.currentRev, access_epoch: row.accessEpoch,
          occurred_at: occurredAt, concept_ids: conceptIds,
          item_type: nonEmptyStr(q.itemType) ?? nonEmptyStr(q.kind) ?? null,
          session_key: sessionKey, correctness, independence,
          latency_residual: latencyResidual, load, p_hat: pHat,
        });
        contributed = true;
        for (const h of matchedHelps) recordWitnessClosure(h.id);
        for (const cid of conceptIds) recordWitnessClosure(cid);
        if (srcQId) recordWitnessClosure(srcQId);
        if (correctness < 1) {
          const srcExt = srcQId ? options.embeddings?.get(srcQId) : undefined;
          const qEmb = (srcQId ? entityVectors.get(srcQId)
            ?? (srcExt ? extractFactEmbedding({ embedding: srcExt }) : undefined) : undefined)
            ?? extractFactEmbedding(q)
            ?? centroidEmbedding(
              conceptIds.map(id => entityVectors.get(id)).filter((v): v is NormalizedEmbedding => Boolean(v)),
            );
          if (qEmb) {
            recentMistakes.push({
              event_id: eventId, occurred_at: occurredAt,
              severity: Math.max(0.1, Math.min(1, 1 - correctness)),
              concept_ids: conceptIds, embedding_model: qEmb.model, vector: qEmb.vector,
            });
          }
        }
      }
      if (contributed) recordWitnessClosure(row.id);
    } else if (row.type === interactiveCheckType) {
      const occurredMs = parseTimestampMs(d.occurredAt);
      if (occurredMs === undefined || occurredMs > asOfMs) continue;
      const turnId = extractRefId(d.turnId);
      if (turnId && isBlockedId(turnId)) continue;
      if (d.evidenceTier === 'self_report') continue;
      const correctness = extractCorrectness(d.outcome);
      if (correctness === undefined) continue;
      const conceptIds = cleanConceptIds(d.conceptIds);
      if (!conceptIds) continue;
      events.push({
        event_id: row.id, fact_id: row.id, fact_rev: row.currentRev, access_epoch: row.accessEpoch,
        occurred_at: new Date(occurredMs).toISOString(), concept_ids: conceptIds,
        item_type: nonEmptyStr(d.intent) ?? 'interactive_check',
        session_key: turnId ?? row.id, correctness,
        independence: d.evidenceTier === 'independent_witnessed' ? 1 : 0,
        latency_residual: 0, load: 0.35, p_hat: findPrediction(conceptIds, predByConcept),
      });
      recordWitnessClosure(row.id);
    }
  }

  const witnessRefs = [...witnessMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const truncated = attemptsTruncated || helpTruncated || assetsTruncated
    || derivationsTruncated || edgesTruncated || closure.budgetExceeded;
  const input: MlSensoriumInput = {
    as_of: asOf, events, entities, graph_edges: graphEdges,
    orphan_pages: orphanPages, recent_mistakes: recentMistakes, source_fragments: sourceFragments,
    config: buildSensoriumConfig(options.config, edgesTruncated),
  };
  return {
    authorization: {
      purpose, authChangedTick, learnerClock, asOf, witnessRefs,
      derivationIds: [...new Set(derivationIds)].sort(),
    },
    input, truncated, carePaused: false,
  };
}

async function runSensorium(
  input: MlSensoriumInput,
  python?: Pick<PythonDeriverHost, 'derive'>,
): Promise<{ readonly result: MlSensoriumResult; readonly durationMs: number }> {
  const startedAt = Date.now();
  const owned = python ? undefined : createPythonDeriverHost();
  try {
    const derived = await (python ?? owned!).derive(mlSensoriumDeriver, input);
    if (derived.kind !== 'ok') {
      throw new Error(`ML sensorium derivation failed: ${derived.reason}`);
    }
    if (derived.outcome.kind !== 'value') {
      throw new Error(`ML sensorium derivation failed: ${derived.outcome.reason}`);
    }
    return {
      result: derived.outcome.value as MlSensoriumResult,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    if (owned) await owned.close();
  }
}

/** Verify synchronously whether a prior FacultyMlBriefing is still valid under current Kagami auth & holds. */
export async function verifyFacultyMlBriefingFreshness(
  tx: ReadTransaction,
  briefing: FacultyMlBriefing,
): Promise<FacultyMlBriefingFreshness> {
  const { purpose, authChangedTick, asOf, witnessRefs, derivationIds } = briefing.authorization;
  assertAllowedPurpose(purpose);
  const asOfMs = parseTimestampMs(asOf);
  const [currentAuthChangedTick, held, carePaused] = await Promise.all([
    readAuthChangedTick(tx),
    listMemoryHolds(tx),
    isRecallCarePaused(tx, asOfMs ?? Date.now()),
  ]);
  const witnessIds = witnessRefs.map(w => w.id);
  const hasOutput = hasNonEmptySensoriumOutput(briefing.sensorium);
  const fail = (
    reason: Extract<FacultyMlBriefingFreshness, { valid: false }>['reason'],
    invalidatedIds: readonly string[],
    tick = currentAuthChangedTick,
  ): FacultyMlBriefingFreshness => ({ valid: false, reason, currentAuthChangedTick: tick, invalidatedIds });

  if (asOfMs === undefined || !EPOCH_RE.test(authChangedTick)) return fail('auth_barrier_stale', witnessIds);
  if (carePaused && (!briefing.meta.carePaused || witnessIds.length > 0 || derivationIds.length > 0 || hasOutput)) {
    return fail('care_pause_active', witnessIds);
  }
  if (witnessIds.length === 0 && (derivationIds.length > 0 || hasOutput)) {
    return fail('auth_barrier_stale', [...derivationIds]);
  }
  const witnessIdSet = new Set<string>();
  for (const ref of witnessRefs) {
    if (!ulidExact.test(ref.id) || !Number.isSafeInteger(ref.rev) || ref.rev < 1
      || !EPOCH_RE.test(ref.accessEpoch) || witnessIdSet.has(ref.id)) {
      return fail('witness_unavailable', [ref.id]);
    }
    witnessIdSet.add(ref.id);
  }
  const missingOutputWitnesses = collectSensoriumReferencedUlids(briefing.sensorium)
    .filter(id => !witnessIdSet.has(id));
  if (missingOutputWitnesses.length > 0) return fail('witness_unavailable', missingOutputWitnesses);

  // Expand full transitive dependency closure of all witnesses in this verification snapshot.
  const closure = createClosureState();
  if (witnessIds.length > 0) await expandClosure(tx, closure, [], witnessIds, purpose, held, asOfMs);
  const allCheckedIds = [...new Set<string>([...witnessIds, ...closure.visitedIds])];
  const heldHits = allCheckedIds.filter(id => held.has(id));
  if (heldHits.length > 0) return fail('memory_hold_added', heldHits);

  const curTick = BigInt(currentAuthChangedTick);
  const snapTick = BigInt(authChangedTick);
  if (snapTick > curTick) return fail('auth_barrier_stale', witnessIds);
  if (curTick !== snapTick) {
    if (allCheckedIds.length === 0) return fail('auth_barrier_stale', []);
    const proof = await proveAuthDisjoint(tx, authChangedTick, allCheckedIds);
    if (!proof.disjoint) return fail('auth_barrier_stale', proof.facts, proof.authChangedTick);
  }

  if (witnessRefs.length > 0) {
    const staleWitnesses: string[] = [];
    for (const ref of witnessRefs) {
      const live = closure.liveById.get(ref.id);
      if (!live || live.currentRev !== ref.rev || live.accessEpoch !== ref.accessEpoch
        || closure.provenanceBlocked.has(ref.id)) {
        staleWitnesses.push(ref.id);
        continue;
      }
      if (ref.mergedInto !== undefined) {
        if (!witnessIdSet.has(ref.mergedInto) || closure.mergedTargetById.get(ref.id) !== ref.mergedInto) {
          staleWitnesses.push(ref.id);
        }
      } else if (closure.blocked.has(ref.id)) {
        staleWitnesses.push(ref.id);
      }
    }
    if (staleWitnesses.length > 0 || closure.budgetExceeded) {
      return fail('witness_unavailable', staleWitnesses.length > 0 ? staleWitnesses : witnessIds);
    }
  }

  for (const derivId of derivationIds) {
    const [row] = await readSlotDerivations(tx, {
      id: derivId, lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
    });
    if (!row) return fail('derivation_stale', [derivId]);
    let manifest;
    try { manifest = parseManifest(row.manifest); } catch { return fail('derivation_stale', [derivId]); }
    if ((await revalidateManifest(tx, manifest, purpose)).kind !== 'valid') return fail('derivation_stale', [derivId]);
    const inputs = await manifestFactInputs(tx, manifest.inputs);
    if (inputs.some(inp => held.has(inp.id))) return fail('memory_hold_added', [derivId]);
    const missingIds = inputs.map(i => i.id).filter(id => !closure.visitedIds.has(id));
    if (missingIds.length > 0) {
      const priorVisited = new Set(closure.visitedIds);
      await expandClosure(tx, closure, [], missingIds, purpose, held, asOfMs);
      const addedIds = [...closure.visitedIds].filter(id => !priorVisited.has(id));
      const derivHeld = addedIds.filter(id => held.has(id));
      if (derivHeld.length > 0) return fail('memory_hold_added', derivHeld);
      if (curTick !== snapTick && addedIds.length > 0) {
        const proof = await proveAuthDisjoint(tx, authChangedTick, addedIds);
        if (!proof.disjoint) return fail('auth_barrier_stale', proof.facts, proof.authChangedTick);
      }
    }
    const inputsOk = inputs.every(inp => {
      if (closure.blocked.has(inp.id)) return false;
      const live = closure.liveById.get(inp.id);
      return live !== undefined && live.currentRev === inp.rev && live.accessEpoch === inp.accessEpoch;
    });
    if (!inputsOk) return fail('derivation_stale', [derivId]);
  }
  return { valid: true, currentAuthChangedTick };
}

function assembleBriefing(
  gathered: GatheredBriefing,
  result: MlSensoriumResult,
  durationMs: number,
): FacultyMlBriefing {
  const truncated = gathered.truncated
    || result.s2_coerror.truncated === true
    || result.s3_vector_radar.truncated === true;
  return {
    version: 'faculty-ml-briefing@1',
    authorization: gathered.authorization,
    sensorium: result,
    meta: {
      zeroLlmTokens: true,
      durationMs,
      truncated,
      ...(gathered.carePaused ? { carePaused: true } : {}),
    },
  };
}

async function runGatheredBriefing(
  gathered: GatheredBriefing,
  python?: Pick<PythonDeriverHost, 'derive'>,
): Promise<FacultyMlBriefing> {
  if (gathered.carePaused) return assembleBriefing(gathered, pausedSensoriumResult(gathered.authorization.asOf), 0);
  const { result, durationMs } = await runSensorium(gathered.input, python);
  return assembleBriefing(gathered, result, durationMs);
}

/** Single-snapshot read-only briefing computation (never mutates facts or beliefs). */
export async function computeFacultyMlBriefing(
  tx: ReadTransaction,
  options: FacultyMlBriefingOptions = {},
): Promise<FacultyMlBriefing> {
  return runGatheredBriefing(await gatherFacultyMlBriefingInput(tx, options), options.python);
}

/**
 * Two-phase briefing builder with synchronous revocation barrier:
 * 1) Gather authorized Kagami inputs in a snapshot (blocked immediately under active carePause),
 * 2) Compute 0-token Python sensorium out of DB lock,
 * 3) Verify freshness against auth_changed_tick, memoryHolds & transitive closure; on revocation/hold,
 *    discard stale scores and recompute once against the fresh authorized state.
 */
export async function buildFacultyMlBriefing(
  db: Db,
  options: FacultyMlBriefingOptions = {},
): Promise<FacultyMlBriefing> {
  assertAllowedPurpose(options.purpose);
  const host = studioHost(db);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const gathered = await host.snapshot(tx => gatherFacultyMlBriefingInput(tx, options));
    const built = await runGatheredBriefing(gathered, options.python);
    if (attempt === 0 && options.beforeVerify) await options.beforeVerify(built);
    const freshness = await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, built));
    if (freshness.valid) return built;
  }
  throw new LifecycleError(409, '授权状态已变化，请重新计算 ML 简报。', 'auth_barrier_stale');
}
