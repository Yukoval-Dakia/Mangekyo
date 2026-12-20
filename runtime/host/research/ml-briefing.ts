import {
  isRecord, LifecycleError, listFactsStatus, listLiveFactRows, listTombstonedIds, manifestFactInputs,
  parseManifest, proveAuthDisjoint, readAuthChangedTick, readEdgeDirectory, readLearnerClock,
  readObjectCatalog, readSlotDerivations, revalidateManifest,
  type Db, type FactId, type LiveFactRow, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  centroidEmbedding, DEFAULT_CONFLICT_COSINE_CEILING, DEFAULT_NEAR_DUPLICATE_COSINE_FLOOR,
  extractFactEmbedding, type NormalizedEmbedding,
} from '@mangekyo/executor-memory-engine/vector-geometry';
import {
  createPythonDeriverHost, mlSensoriumDeriver, type MlSensoriumConfig, type MlSensoriumEntityKind,
  type MlSensoriumEntityMeta, type MlSensoriumEvent, type MlSensoriumGraphEdge,
  type MlSensoriumInput, type MlSensoriumMistakeVector, type MlSensoriumOrphanPage,
  type MlSensoriumResult, type MlSensoriumSourceFragment, type PythonDeriverHost,
} from '@mangekyo/python-deriver';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { forecastType } from '@mangekyo/module-learner/views/retention';
import { studioHost, ulidExact } from '../core/identity.ts';
import { purposeAllows } from '../core/read-support.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';

const ALLOWED_PURPOSES = [researchPurpose, 'teaching'] as const;
const RESTRICTED_MARKERS = [
  'save_only', 'save-only', 'turn_only', 'turn-only',
  'ephemeral_24h', 'ephemeral-24h', 'private', 'curiosity',
] as const;
const HELP_EXPOSED_KINDS = ['opened', 'displayed', 'used', 'assisted-completion', 'follow-up'] as const;
const ENTITY_KINDS = ['concept', 'method', 'archetype', 'misconception', 'question'] as const;
const DEFAULT_ATTEMPT_LIMIT = 256;
const DEFAULT_ASSET_LIMIT = 256;
const DEFAULT_EDGE_LIMIT = 1024;

export type BriefingPurpose = (typeof ALLOWED_PURPOSES)[number];
export type BriefingWitnessRef = Readonly<{
  id: FactId;
  rev: number;
  accessEpoch: Tick;
  type: string;
}>;
export type FacultyMlBriefingAuth = Readonly<{
  purpose: BriefingPurpose;
  authChangedTick: Tick;
  learnerClock: Tick;
  asOf: string;
  witnessRefs: readonly BriefingWitnessRef[];
  derivationIds: readonly string[];
}>;
export type FacultyMlBriefing = Readonly<{
  version: 'faculty-ml-briefing@1';
  authorization: FacultyMlBriefingAuth;
  sensorium: MlSensoriumResult;
  meta: Readonly<{ zeroLlmTokens: true; durationMs: number }>;
}>;
export type FacultyMlBriefingFreshness =
  | Readonly<{ valid: true; currentAuthChangedTick: Tick }>
  | Readonly<{
      valid: false;
      reason: 'memory_hold_added' | 'auth_barrier_stale' | 'witness_unavailable' | 'derivation_stale';
      currentAuthChangedTick: Tick;
      invalidatedIds: readonly string[];
    }>;
export type FacultyMlBriefingOptions = Readonly<{
  purpose?: string;
  asOf?: string;
  python?: Pick<PythonDeriverHost, 'derive'>;
  embeddings?: ReadonlyMap<string, NormalizedEmbedding>;
  config?: MlSensoriumConfig;
  maxAttempts?: number;
  maxAssets?: number;
  /** Test/observability hook invoked after compute and before the synchronous revocation check. */
  beforeVerify?: (briefing: FacultyMlBriefing) => Promise<void> | void;
}>;

type GatheredBriefing = Readonly<{
  authorization: FacultyMlBriefingAuth;
  input: MlSensoriumInput;
}>;

function assertAllowedPurpose(raw: string | undefined): BriefingPurpose {
  const chosen = raw ?? researchPurpose;
  if ((ALLOWED_PURPOSES as readonly string[]).includes(chosen)) return chosen as BriefingPurpose;
  throw new LifecycleError(403, 'ML 简报仅允许在已授权教研或教学用途内运行。', 'ml_briefing_purpose_denied');
}

function isRestrictedMarker(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return (RESTRICTED_MARKERS as readonly string[]).includes(norm)
    || norm.startsWith('turn_only:') || norm.startsWith('turn-only:');
}

export function isAuthorizedBriefingFact(
  row: Pick<LiveFactRow, 'id' | 'type' | 'purpose' | 'data'>,
  purpose: BriefingPurpose,
  held: ReadonlySet<string>,
): boolean {
  if (held.has(row.id) || !purposeAllows(row.purpose, purpose)) return false;
  if (row.purpose.some(isRestrictedMarker)) return false;
  if (isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) return false;
  if (!isRecord(row.data)) return true;
  const d = row.data;
  if (d.turnOnly === true || d.turn_only === true || d.archived === true) return false;
  if (d.withdrawn === true || d.withdrawn === 'true') return false;
  if (d.purposePreset !== undefined && d.purposePreset !== 'learning') return false;
  if (d.privacyPreset !== undefined && d.privacyPreset !== 'learning') return false;
  if (d.privacyProfile !== undefined && d.privacyProfile !== 'standard') return false;
  if (d.privacyScope !== undefined && d.privacyScope !== 'standard') return false;
  for (const field of [d.retention, d.d06Tier, d.privacy, d.purpose]) {
    if (Array.isArray(field) ? field.some(isRestrictedMarker) : isRestrictedMarker(field)) return false;
  }
  return true;
}

const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const asRecord = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);

const asArray = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

function extractRefId(raw: unknown): string | undefined {
  if (typeof raw === 'string' && ulidExact.test(raw)) return raw;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const nested = asRecord(rec.sourceUse) ?? asRecord(rec.fact) ?? rec;
  return typeof nested.id === 'string' && ulidExact.test(nested.id) ? nested.id : undefined;
}

function collectBasisIds(data: unknown): string[] {
  const d = asRecord(data);
  if (!d) return [];
  const ids: string[] = [];
  for (const field of ['basis', 'sourceUses', 'evidence', 'evidence_refs']) {
    for (const item of asArray(d[field])) {
      const id = extractRefId(item) ?? extractRefId(asRecord(item)?.source);
      if (id) ids.push(id);
    }
  }
  for (const key of ['source', 'sourceId', 'materialId', 'originId', 'parentPageId', 'mergedInto', 'merged_into']) {
    const id = extractRefId(d[key]);
    if (id) ids.push(id);
  }
  return ids;
}

function collectRowDependencyIds(row: LiveFactRow): string[] {
  const ids = collectBasisIds(row.data);
  const d = asRecord(row.data);
  if (!d) return ids;
  if (row.type === workbookAttemptType) {
    const paperId = extractRefId(d.paperId);
    if (paperId) ids.push(paperId);
    const paper = asRecord(d.paper);
    const matId = extractRefId(paper?.materialId);
    if (matId) ids.push(matId);
    for (const rawQ of asArray(paper?.questions)) {
      const q = asRecord(rawQ);
      const srcQ = extractRefId(q?.sourceQuestionRef);
      if (srcQ) ids.push(srcQ);
      for (const cid of asArray(q?.conceptIds)) {
        const s = nonEmptyStr(cid);
        if (s && ulidExact.test(s)) ids.push(s);
      }
      for (const sm of asArray(q?.sharedMaterials)) {
        const sid = extractRefId(asRecord(sm)?.source) ?? extractRefId(sm);
        if (sid) ids.push(sid);
      }
    }
  } else if (row.type === interactiveCheckType) {
    const turnId = extractRefId(d.turnId);
    if (turnId) ids.push(turnId);
    for (const cid of asArray(d.conceptIds)) {
      const s = nonEmptyStr(cid);
      if (s && ulidExact.test(s)) ids.push(s);
    }
  } else if (row.type === misconceptionType) {
    const cid = extractRefId(d.conceptId);
    if (cid) ids.push(cid);
  } else if (row.type === textbookPageType || row.type === assetType || row.type === materialType) {
    for (const cid of asArray(d.conceptIds)) {
      const s = nonEmptyStr(cid);
      if (s && ulidExact.test(s)) ids.push(s);
    }
  }
  return ids;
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
  fromId: string; toId: string; relation: string; sourceIds: readonly string[];
} | undefined {
  const raw = asRecord(row.data);
  const body = asRecord(raw?.edge) ?? raw;
  if (!body) return undefined;
  const fromId = extractRefId(body.from_ref ?? body.from);
  const toId = extractRefId(body.to_ref ?? body.to);
  const relation = nonEmptyStr(body.kind);
  if (!fromId || !toId || !relation) return undefined;
  const sourceIds = asArray(body.sourceUses).map(extractRefId).filter((v): v is string => Boolean(v));
  return { fromId, toId, relation, sourceIds };
}

function toUtcIso(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) {
    return new Date(Date.parse(raw)).toISOString();
  }
  return fallback;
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

/** Gather strictly authorized, Kagami-bounded inputs for the 0-token ML sensorium. */
export async function gatherFacultyMlBriefingInput(
  tx: ReadTransaction,
  options: FacultyMlBriefingOptions = {},
): Promise<GatheredBriefing> {
  const purpose = assertAllowedPurpose(options.purpose);
  const asOf = toUtcIso(options.asOf, new Date().toISOString());
  const maxAttempts = Math.max(1, Math.min(1024, Math.floor(options.maxAttempts ?? DEFAULT_ATTEMPT_LIMIT)));
  const maxAssets = Math.max(1, Math.min(1024, Math.floor(options.maxAssets ?? DEFAULT_ASSET_LIMIT)));

  const [authChangedTick, learnerClock, held, attemptRows, helpRows, assetRows, derivationRows] =
    await Promise.all([
      readAuthChangedTick(tx),
      readLearnerClock(tx),
      listMemoryHolds(tx),
      readObjectCatalog(tx, {
        types: [workbookAttemptType, interactiveCheckType],
        purpose, excludeHeld: true, order: 'created_desc', limit: maxAttempts,
      }),
      readObjectCatalog(tx, {
        types: [helpExposureType],
        purpose, excludeHeld: true, order: 'created_desc', limit: 256,
      }),
      readObjectCatalog(tx, {
        types: [assetType, textbookPageType, misconceptionType, materialType],
        purpose, excludeHeld: true, order: 'changed_desc', limit: maxAssets,
      }),
      readSlotDerivations(tx, {
        slotTypes: [forecastType, 'learner.cognition'],
        lifecycles: ['effective'], currentOnly: true, onlyLive: true,
        order: 'effective_desc', limit: 64,
      }),
    ]);

  const authorizedFacts = new Map<string, LiveFactRow>();
  for (const row of [...attemptRows, ...helpRows, ...assetRows]) {
    if (isAuthorizedBriefingFact(row, purpose, held)) authorizedFacts.set(row.id, row);
  }

  // Verify transitive dependencies in one bounded batch so held/storage/revoked parents never leak.
  const depSet = new Set<string>();
  for (const row of authorizedFacts.values()) {
    for (const depId of collectRowDependencyIds(row)) depSet.add(depId);
  }
  const missingDeps = [...depSet].filter(id => !authorizedFacts.has(id));
  const [depTombstoned, depStatuses, depLive] = missingDeps.length
    ? await Promise.all([
        listTombstonedIds(tx, 'fact', missingDeps),
        listFactsStatus(tx, missingDeps),
        batchReadLiveByIds(tx, missingDeps, purpose),
      ])
    : [new Set<string>(), [], []];

  const existingDepIds = new Set<string>(depStatuses.map(s => s.id as string));
  for (const row of depLive) {
    if (isAuthorizedBriefingFact(row, purpose, held)) authorizedFacts.set(row.id, row);
  }
  const isBlockedId = (id: string): boolean =>
    held.has(id) || depTombstoned.has(id) || (existingDepIds.has(id) && !authorizedFacts.has(id));

  // Read authorized edges via Kagami edge directory and enforce endpoint/sourceUses closure.
  const anchors = [...authorizedFacts.keys()];
  const edgeRows = anchors.length
    ? await readEdgeDirectory(tx, {
        anchors, direction: 'both', state: 'explicit', purpose, limit: DEFAULT_EDGE_LIMIT,
      })
    : [];
  const edgeDeps = new Set<string>();
  const parsedEdges: Array<{ row: LiveFactRow; edge: NonNullable<ReturnType<typeof parseEdgeRow>> }> = [];
  for (const row of edgeRows) {
    if (!isAuthorizedBriefingFact(row, purpose, held)) continue;
    const edge = parseEdgeRow(row);
    if (!edge) continue;
    parsedEdges.push({ row, edge });
    for (const id of [edge.fromId, edge.toId, ...edge.sourceIds]) {
      if (!authorizedFacts.has(id)) edgeDeps.add(id);
    }
  }
  if (edgeDeps.size) {
    const extraIds = [...edgeDeps];
    const [extraTomb, extraStatus, extraLive] = await Promise.all([
      listTombstonedIds(tx, 'fact', extraIds),
      listFactsStatus(tx, extraIds),
      batchReadLiveByIds(tx, extraIds, purpose),
    ]);
    for (const id of extraTomb) depTombstoned.add(id);
    for (const s of extraStatus) existingDepIds.add(s.id as string);
    for (const row of extraLive) {
      if (isAuthorizedBriefingFact(row, purpose, held)) authorizedFacts.set(row.id, row);
    }
  }

  const graphEdges: MlSensoriumGraphEdge[] = [];
  const connectedNodes = new Set<string>();
  const conceptChapterByEdge = new Map<string, string>();
  const linkedConceptsByNode = new Map<string, Set<string>>();
  const witnessMap = new Map<string, BriefingWitnessRef>();
  const recordWitness = (row: LiveFactRow) => {
    if (!witnessMap.has(row.id)) {
      witnessMap.set(row.id, {
        id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch, type: row.type,
      });
    }
  };
  const recordAuthorizedIds = (ids: readonly string[]) => {
    for (const id of ids) {
      const dep = authorizedFacts.get(id);
      if (dep) recordWitness(dep);
    }
  };
  const isConceptRow = (row: LiveFactRow | undefined): boolean =>
    Boolean(row && row.type === assetType && asRecord(row.data)?.kind === 'concept');

  for (const { row, edge } of parsedEdges) {
    const endpointsOk = authorizedFacts.has(edge.fromId) && authorizedFacts.has(edge.toId);
    const sourcesOk = !edge.sourceIds.some(isBlockedId);
    if (!endpointsOk || !sourcesOk) continue;
    graphEdges.push({ from_id: edge.fromId, to_id: edge.toId, relation: edge.relation });
    connectedNodes.add(edge.fromId);
    connectedNodes.add(edge.toId);
    if (edge.relation === 'maps_to_chapter') conceptChapterByEdge.set(edge.fromId, edge.toId);
    if (isConceptRow(authorizedFacts.get(edge.toId))) {
      const set = linkedConceptsByNode.get(edge.fromId) ?? new Set<string>();
      set.add(edge.toId);
      linkedConceptsByNode.set(edge.fromId, set);
    }
    if (isConceptRow(authorizedFacts.get(edge.fromId))) {
      const set = linkedConceptsByNode.get(edge.toId) ?? new Set<string>();
      set.add(edge.fromId);
      linkedConceptsByNode.set(edge.toId, set);
    }
    recordWitness(row);
    recordWitness(authorizedFacts.get(edge.fromId)!);
    recordWitness(authorizedFacts.get(edge.toId)!);
    recordAuthorizedIds(edge.sourceIds);
  }

  // Revalidate cognition/forecast derivations and extract p_hat only from authorized, non-held manifests.
  const predByConceptItem = new Map<string, number>();
  const predByConcept = new Map<string, number>();
  const derivationIds: string[] = [];
  for (const deriv of derivationRows) {
    let manifest;
    try { manifest = parseManifest(deriv.manifest); } catch { continue; }
    if ((await revalidateManifest(tx, manifest, purpose)).kind !== 'valid') continue;
    const inputs = await manifestFactInputs(tx, manifest.inputs);
    if (inputs.some(inp => held.has(inp.id) || depTombstoned.has(inp.id))) continue;
    const missingInputIds = inputs.map(i => i.id).filter(id => !authorizedFacts.has(id));
    if (missingInputIds.length) {
      for (const row of await batchReadLiveByIds(tx, missingInputIds, purpose)) {
        if (isAuthorizedBriefingFact(row, purpose, held)) authorizedFacts.set(row.id, row);
      }
    }
    const allInputsValid = inputs.every(inp => {
      const live = authorizedFacts.get(inp.id);
      return live !== undefined && live.currentRev === inp.rev && live.accessEpoch === inp.accessEpoch;
    });
    if (!allInputsValid) continue;
    const val = asRecord(asRecord(deriv.value)?.value ?? deriv.value);
    if (!val) continue;
    let used = false;
    if (deriv.slotType === forecastType) {
      const est = asRecord(val.estimate);
      const prob = typeof est?.probability === 'number' && Number.isFinite(est.probability)
        ? Math.max(0, Math.min(1, est.probability)) : undefined;
      const target = asRecord(asRecord(val.input)?.target);
      const kcId = nonEmptyStr(asRecord(target?.dimensions)?.kcId ?? val.conceptId);
      const itemId = nonEmptyStr(target?.itemId);
      if (prob !== undefined && kcId && !isBlockedId(kcId)) {
        if (itemId && !predByConceptItem.has(`${kcId}:${itemId}`)) {
          predByConceptItem.set(`${kcId}:${itemId}`, prob);
        }
        if (!predByConcept.has(kcId)) predByConcept.set(kcId, prob);
        used = true;
      }
    } else if (deriv.slotType === 'learner.cognition') {
      for (const rawB of asArray(val.beliefs_v2)) {
        const b = asRecord(rawB);
        const kcId = nonEmptyStr(b?.kc_id);
        const prob = typeof b?.probability === 'number' && Number.isFinite(b.probability)
          ? Math.max(0, Math.min(1, b.probability)) : undefined;
        if (b?.state === 'observed' && kcId && prob !== undefined && !isBlockedId(kcId)) {
          if (!predByConcept.has(kcId)) predByConcept.set(kcId, prob);
          used = true;
        }
      }
    }
    if (used) {
      derivationIds.push(deriv.id);
      for (const inp of inputs) {
        const live = authorizedFacts.get(inp.id);
        if (live) recordWitness(live);
      }
    }
  }

  // Index authorized help exposures so S1 accurately tracks independent vs assisted turns.
  const exposedItems = new Set<string>();
  for (const row of helpRows) {
    if (!authorizedFacts.has(row.id)) continue;
    const d = asRecord(row.data);
    const kind = nonEmptyStr(d?.kind);
    if (!kind || !(HELP_EXPOSED_KINDS as readonly string[]).includes(kind)) continue;
    const target = asRecord(d?.mount) ?? asRecord(d?.target) ?? asRecord(asRecord(d?.answer)?.target);
    const actId = extractRefId(target?.activityId);
    const itemId = nonEmptyStr(asRecord(target?.item)?.itemId);
    const subId = extractRefId(asRecord(d?.answer)?.submission);
    if ((actId && isBlockedId(actId)) || (subId && isBlockedId(subId))) continue;
    if (actId && itemId) exposedItems.add(`${actId}:${itemId}`);
    if (subId && itemId) exposedItems.add(`${subId}:${itemId}`);
    recordWitness(row);
  }

  // Index authorized entity metadata and normalized embeddings across all loaded facts.
  const entities: MlSensoriumEntityMeta[] = [];
  const entityVectors = new Map<string, NormalizedEmbedding>();
  const orphanPages: MlSensoriumOrphanPage[] = [];
  const sourceFragments: MlSensoriumSourceFragment[] = [];

  for (const row of authorizedFacts.values()) {
    const basisIds = collectBasisIds(row.data);
    if (basisIds.some(isBlockedId)) continue;
    const d = asRecord(row.data);
    if (!d || d.mergedInto != null || d.merged_into != null) continue;
    const emb = normalizeEmbeddingOpt(row, options.embeddings);
    if (row.type === assetType) {
      const kind = nonEmptyStr(d.kind);
      if (kind && (ENTITY_KINDS as readonly string[]).includes(kind)) {
        const chapterId = nonEmptyStr(d.chapterId) ?? conceptChapterByEdge.get(row.id) ?? null;
        const subjectId = nonEmptyStr(d.subjectId) ?? nonEmptyStr(d.discipline) ?? null;
        if (emb) entityVectors.set(row.id, emb);
        entities.push({
          entity_id: row.id,
          kind: kind as MlSensoriumEntityKind,
          ...(chapterId ? { chapter_id: chapterId } : {}),
          ...(subjectId ? { subject_id: subjectId } : {}),
          ...(emb ? { embedding_model: emb.model, vector: emb.vector } : {}),
        });
        recordWitness(row);
        recordAuthorizedIds(basisIds);
      }
    } else if (row.type === misconceptionType) {
      const cid = extractRefId(d.conceptId);
      if (cid && isBlockedId(cid)) continue;
      if (emb) entityVectors.set(row.id, emb);
      entities.push({
        entity_id: row.id,
        kind: 'misconception',
        ...(emb ? { embedding_model: emb.model, vector: emb.vector } : {}),
      });
      recordWitness(row);
      recordAuthorizedIds(basisIds);
      if (cid) recordAuthorizedIds([cid]);
    }
  }

  // Project authorized orphan textbook pages and cross-source fragments.
  for (const row of authorizedFacts.values()) {
    const basisIds = collectBasisIds(row.data);
    if (basisIds.some(isBlockedId)) continue;
    const d = asRecord(row.data);
    if (!d || d.mergedInto != null || d.merged_into != null) continue;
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
    if (isTextbook && !connectedNodes.has(row.id) && fallbackEmb) {
      orphanPages.push({
        page_id: row.id,
        updated_at: toUtcIso(d.updatedAt, asOf),
        concept_ids: inlineConceptIds,
        embedding_model: fallbackEmb.model,
        vector: fallbackEmb.vector,
      });
      recordWitness(row);
      recordAuthorizedIds(basisIds);
      recordAuthorizedIds(inlineConceptIds);
    }
    const isFragmentHost = isTextbook || row.type === materialType
      || (row.type === assetType && d.kind === 'capture');
    if (isFragmentHost && conceptIds.length > 0 && fallbackEmb) {
      const sourceId = nonEmptyStr(d.sourceId) ?? nonEmptyStr(d.materialId)
        ?? nonEmptyStr(d.originId) ?? row.id;
      if (!isBlockedId(sourceId)) {
        const polarity = d.polarity === 'affirm' || d.polarity === 'deny' ? d.polarity : undefined;
        sourceFragments.push({
          item_id: row.id,
          source_id: sourceId,
          concept_ids: conceptIds,
          embedding_model: fallbackEmb.model,
          vector: fallbackEmb.vector,
          ...(polarity ? { polarity } : {}),
          ...(d.disputed === true ? { disputed: true } : {}),
        });
        recordWitness(row);
        recordAuthorizedIds(basisIds);
        recordAuthorizedIds(conceptIds);
        recordAuthorizedIds([sourceId]);
      }
    }
  }

  // Project authorized S1/S2 events and S3 recent mistake vectors.
  const events: MlSensoriumEvent[] = [];
  const recentMistakes: MlSensoriumMistakeVector[] = [];

  for (const row of attemptRows) {
    if (!authorizedFacts.has(row.id)) continue;
    if (collectBasisIds(row.data).some(isBlockedId)) continue;
    const d = asRecord(row.data);
    if (!d) continue;

    if (row.type === workbookAttemptType) {
      const paperId = extractRefId(d.paperId);
      if (paperId && isBlockedId(paperId)) continue;
      const paper = asRecord(d.paper);
      const matId = extractRefId(paper?.materialId);
      if (matId && isBlockedId(matId)) continue;
      const occurredAt = toUtcIso(d.submittedAt, asOf);
      const questions = asArray(paper?.questions).map(asRecord).filter((q): q is Record<string, unknown> => Boolean(q));
      const feedbackMap = new Map<string, Record<string, unknown>>();
      for (const rawFb of asArray(d.feedback)) {
        const fb = asRecord(rawFb);
        const qid = nonEmptyStr(fb?.questionId);
        if (qid) feedbackMap.set(qid, fb!);
      }
      const pacingItems = asArray(asRecord(d.pacing)?.items)
        .map(asRecord)
        .filter((x): x is Record<string, unknown> => Boolean(x));
      const pacingByQ = new Map<string, number>();
      for (const p of pacingItems) {
        const qid = nonEmptyStr(p.questionId);
        if (qid && typeof p.effectiveDurationMs === 'number' && Number.isFinite(p.effectiveDurationMs)) {
          pacingByQ.set(qid, p.effectiveDurationMs);
        }
      }
      const medianMs = median([...pacingByQ.values()].filter(v => v > 0));
      const sessionKey = nonEmptyStr(d.sessionKey) ?? row.id;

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
        const rawConceptIds = asArray(q.conceptIds).map(nonEmptyStr).filter((v): v is string => Boolean(v));
        const conceptIds = rawConceptIds.filter(id => !isBlockedId(id));
        if (rawConceptIds.length > 0 && conceptIds.length === 0) continue;
        const fb = feedbackMap.get(qid);
        const correctness = extractCorrectness(fb?.result);
        if (correctness === undefined) continue;
        const exposed = exposedItems.has(`${row.id}:${qid}`)
          || Boolean(paperId && exposedItems.has(`${paperId}:${qid}`))
          || fb?.independent === false || d.independent === false
          || (typeof fb?.helpLevel === 'string' && fb.helpLevel !== 'independent')
          || (typeof d.helpLevel === 'string' && d.helpLevel !== 'independent');
        const independence = typeof fb?.independence === 'number' && Number.isFinite(fb.independence)
          ? Math.max(0, Math.min(1, fb.independence))
          : exposed ? 0 : 1;
        const expectedMs = typeof q.estimatedDurationMs === 'number' && q.estimatedDurationMs > 0
          ? q.estimatedDurationMs : medianMs;
        const latencyResidual = typeof fb?.latencyResidual === 'number' && Number.isFinite(fb.latencyResidual)
          ? Math.max(-10, Math.min(10, fb.latencyResidual))
          : computeLatencyResidual(pacingByQ.get(qid), expectedMs);
        const load = typeof fb?.load === 'number' && Number.isFinite(fb.load)
          ? Math.max(0, Math.min(1, fb.load))
          : Math.max(0, Math.min(1, (idx + 1) / Math.max(1, questions.length)));
        const explicitPhat = typeof fb?.pHat === 'number' && Number.isFinite(fb.pHat)
          ? Math.max(0, Math.min(1, fb.pHat)) : undefined;
        let pHat: number | null = explicitPhat ?? null;
        if (pHat === null) {
          for (const cid of conceptIds) {
            const hit = predByConceptItem.get(`${cid}:${qid}`) ?? predByConcept.get(cid);
            if (hit !== undefined) { pHat = hit; break; }
          }
        }
        const eventId = `${row.id}:${qid}`;
        const itemType = nonEmptyStr(q.itemType) ?? nonEmptyStr(q.kind) ?? null;
        events.push({
          event_id: eventId,
          fact_id: row.id,
          fact_rev: row.currentRev,
          access_epoch: row.accessEpoch,
          occurred_at: occurredAt,
          concept_ids: conceptIds,
          item_type: itemType,
          session_key: sessionKey,
          correctness,
          independence,
          latency_residual: latencyResidual,
          load,
          p_hat: pHat,
        });
        contributed = true;
        recordAuthorizedIds(conceptIds);
        if (srcQId) recordAuthorizedIds([srcQId]);
        if (correctness < 1) {
          const qEmb = (srcQId ? entityVectors.get(srcQId) : undefined)
            ?? extractFactEmbedding(q)
            ?? centroidEmbedding(
              conceptIds.map(id => entityVectors.get(id)).filter((v): v is NormalizedEmbedding => Boolean(v)),
            );
          if (qEmb) {
            recentMistakes.push({
              event_id: eventId,
              occurred_at: occurredAt,
              severity: Math.max(0.1, Math.min(1, 1 - correctness)),
              concept_ids: conceptIds,
              embedding_model: qEmb.model,
              vector: qEmb.vector,
            });
          }
        }
      }
      if (contributed) {
        recordWitness(row);
        recordAuthorizedIds(collectBasisIds(row.data));
        if (paperId && authorizedFacts.has(paperId)) recordWitness(authorizedFacts.get(paperId)!);
        if (matId && authorizedFacts.has(matId)) recordWitness(authorizedFacts.get(matId)!);
      }
    } else if (row.type === interactiveCheckType) {
      const turnId = extractRefId(d.turnId);
      if (turnId && isBlockedId(turnId)) continue;
      if (d.evidenceTier === 'self_report') continue;
      const correctness = extractCorrectness(d.outcome);
      if (correctness === undefined) continue;
      const rawConcepts = asArray(d.conceptIds).map(nonEmptyStr).filter((v): v is string => Boolean(v));
      const conceptIds = rawConcepts.filter(id => !isBlockedId(id));
      if (rawConcepts.length > 0 && conceptIds.length === 0) continue;
      const occurredAt = toUtcIso(d.occurredAt, asOf);
      let pHat: number | null = null;
      for (const cid of conceptIds) {
        const hit = predByConcept.get(cid);
        if (hit !== undefined) { pHat = hit; break; }
      }
      events.push({
        event_id: row.id,
        fact_id: row.id,
        fact_rev: row.currentRev,
        access_epoch: row.accessEpoch,
        occurred_at: occurredAt,
        concept_ids: conceptIds,
        item_type: nonEmptyStr(d.intent) ?? 'interactive_check',
        session_key: turnId ?? row.id,
        correctness,
        independence: d.evidenceTier === 'independent_witnessed' ? 1 : 0,
        latency_residual: 0,
        load: 0.35,
        p_hat: pHat,
      });
      recordWitness(row);
      recordAuthorizedIds(collectBasisIds(row.data));
      recordAuthorizedIds(conceptIds);
      if (turnId && authorizedFacts.has(turnId)) recordWitness(authorizedFacts.get(turnId)!);
    }
  }

  const witnessRefs = [...witnessMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const input: MlSensoriumInput = {
    as_of: asOf,
    events,
    entities,
    graph_edges: graphEdges,
    orphan_pages: orphanPages,
    recent_mistakes: recentMistakes,
    source_fragments: sourceFragments,
    config: {
      conflict_cosine_ceiling: DEFAULT_CONFLICT_COSINE_CEILING,
      merge_cosine_floor: DEFAULT_NEAR_DUPLICATE_COSINE_FLOOR,
      ...options.config,
    },
  };
  return {
    authorization: {
      purpose,
      authChangedTick,
      learnerClock,
      asOf,
      witnessRefs,
      derivationIds: [...new Set(derivationIds)].sort(),
    },
    input,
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
  const { purpose, authChangedTick, witnessRefs, derivationIds } = briefing.authorization;
  assertAllowedPurpose(purpose);
  const [currentAuthChangedTick, held] = await Promise.all([
    readAuthChangedTick(tx),
    listMemoryHolds(tx),
  ]);
  const witnessIds = witnessRefs.map(w => w.id);
  const heldHits = witnessIds.filter(id => held.has(id));
  if (heldHits.length > 0) {
    return {
      valid: false, reason: 'memory_hold_added', currentAuthChangedTick, invalidatedIds: heldHits,
    };
  }
  if (BigInt(currentAuthChangedTick) !== BigInt(authChangedTick) && witnessIds.length > 0) {
    const proof = await proveAuthDisjoint(tx, authChangedTick, witnessIds);
    if (!proof.disjoint) {
      return {
        valid: false,
        reason: 'auth_barrier_stale',
        currentAuthChangedTick: proof.authChangedTick,
        invalidatedIds: proof.facts,
      };
    }
  }
  if (witnessIds.length > 0) {
    const liveRows = await batchReadLiveByIds(tx, witnessIds, purpose);
    const liveById = new Map(liveRows.map(r => [r.id as string, r]));
    const staleWitnesses: string[] = [];
    for (const ref of witnessRefs) {
      const live = liveById.get(ref.id);
      if (!live || live.currentRev !== ref.rev || live.accessEpoch !== ref.accessEpoch
        || !isAuthorizedBriefingFact(live, purpose, held)) {
        staleWitnesses.push(ref.id);
      }
    }
    if (staleWitnesses.length > 0) {
      return {
        valid: false,
        reason: 'witness_unavailable',
        currentAuthChangedTick,
        invalidatedIds: staleWitnesses,
      };
    }
  }
  for (const derivId of derivationIds) {
    const [row] = await readSlotDerivations(tx, {
      id: derivId, lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
    });
    if (!row) {
      return {
        valid: false, reason: 'derivation_stale', currentAuthChangedTick, invalidatedIds: [derivId],
      };
    }
    let manifest;
    try { manifest = parseManifest(row.manifest); } catch {
      return {
        valid: false, reason: 'derivation_stale', currentAuthChangedTick, invalidatedIds: [derivId],
      };
    }
    if ((await revalidateManifest(tx, manifest, purpose)).kind !== 'valid') {
      return {
        valid: false, reason: 'derivation_stale', currentAuthChangedTick, invalidatedIds: [derivId],
      };
    }
    const inputs = await manifestFactInputs(tx, manifest.inputs);
    if (inputs.some(inp => held.has(inp.id))) {
      return {
        valid: false, reason: 'memory_hold_added', currentAuthChangedTick, invalidatedIds: [derivId],
      };
    }
  }
  return { valid: true, currentAuthChangedTick };
}

/** Single-snapshot read-only briefing computation (never mutates facts or beliefs). */
export async function computeFacultyMlBriefing(
  tx: ReadTransaction,
  options: FacultyMlBriefingOptions = {},
): Promise<FacultyMlBriefing> {
  const gathered = await gatherFacultyMlBriefingInput(tx, options);
  const { result, durationMs } = await runSensorium(gathered.input, options.python);
  return {
    version: 'faculty-ml-briefing@1',
    authorization: gathered.authorization,
    sensorium: result,
    meta: { zeroLlmTokens: true, durationMs },
  };
}

/**
 * Two-phase briefing builder with synchronous revocation barrier:
 * 1) Gather authorized Kagami inputs in a snapshot,
 * 2) Compute 0-token Python sensorium out of DB lock,
 * 3) Verify freshness against auth_changed_tick & memoryHolds; on revocation/hold,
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
    const { result, durationMs } = await runSensorium(gathered.input, options.python);
    const candidate: FacultyMlBriefing = {
      version: 'faculty-ml-briefing@1',
      authorization: gathered.authorization,
      sensorium: result,
      meta: { zeroLlmTokens: true, durationMs },
    };
    if (attempt === 0 && options.beforeVerify) await options.beforeVerify(candidate);
    const freshness = await host.snapshot(tx => verifyFacultyMlBriefingFreshness(tx, candidate));
    if (freshness.valid) return candidate;
  }
  throw new LifecycleError(409, '授权状态已变化，请重新计算 ML 简报。', 'auth_barrier_stale');
}
