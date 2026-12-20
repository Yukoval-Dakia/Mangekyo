import {
  deletionWatermark,
  factId,
  listTombstonedIds,
  listWorkRows,
  manifestFactInputs,
  parseManifest,
  readActiveMemoryHoldTargets,
  readObjectCatalog,
  revalidateManifest,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import rule from '@mangekyo/module-plan/facts/rule';
import { deriveExamTaper } from '@mangekyo/module-plan/views/exam-taper';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { ulidExact } from '../core/identity.ts';
import { openModelRead } from '../core/outbound-read.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import {
  MAX_CLOSURE_DEPTH,
  MAX_CLOSURE_NODES,
  MAX_REPORT_WITNESSES,
  RESEARCH_PURPOSE,
  isPlainRecord,
  isSafePositiveInt,
  type StructuredWorkerReport,
  type WorkerFactRefWitness,
} from './worker-contracts.ts';

const MAX_BARRIER_RULE_ROWS = 64;

export function toWitnessRef(fact: FactSnapshot): WorkerFactRefWitness {
  return {
    id: fact.ref.id,
    rev: fact.ref.rev,
    epoch: fact.accessEpoch,
    type: fact.type,
  };
}

export function extractEdgeEndpoints(
  value: unknown,
): Readonly<{ fromId?: FactId; toId?: FactId; relation?: string }> {
  if (!isPlainRecord(value)) return {};
  const body = isPlainRecord(value.edge) ? value.edge : value;
  const pickId = (raw: unknown): FactId | undefined => {
    if (typeof raw === 'string') return raw as FactId;
    if (!isPlainRecord(raw)) return undefined;
    const inner = isPlainRecord(raw.sourceUse)
      ? raw.sourceUse
      : isPlainRecord(raw.fact)
        ? raw.fact
        : raw;
    return typeof inner.id === 'string' ? (inner.id as FactId) : undefined;
  };
  const fromId = pickId(body.from_ref ?? body.from);
  const toId = pickId(body.to_ref ?? body.to);
  const relation = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : undefined;
  return {
    ...(fromId ? { fromId } : {}),
    ...(toId ? { toId } : {}),
    ...(relation ? { relation } : {}),
  };
}

export function isTurnOnlyFact(fact: {
  readonly purpose?: readonly string[];
  readonly value?: unknown;
}): boolean {
  if (Array.isArray(fact.purpose)) {
    if (fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'))) return true;
  }
  if (isPlainRecord(fact.value)) {
    const val = fact.value;
    if (
      val.turnOnly === true
      || val.turn_only === true
      || val.ephemeral === true
      || val.privacyProfile === 'turn_only'
    ) {
      return true;
    }
  }
  return false;
}

export function buildResearchMaySend(
  maySend: ExternalSourceRecipient,
  held: ReadonlySet<string>,
): ExternalSourceRecipient {
  return Object.assign(
    (fact: FactSnapshot) =>
      !held.has(fact.ref.id)
      && !isCuriosityIsolated(fact)
      && !isTurnOnlyFact(fact)
      && maySend(fact),
    maySend.recipientId ? { recipientId: maySend.recipientId } : {},
  );
}

export async function openResearchModelRead(
  tx: ReadTransaction,
  maySend: ExternalSourceRecipient,
  preloadedHeld?: ReadonlySet<string>,
) {
  const held = preloadedHeld ?? (await readActiveMemoryHoldTargets(tx));
  const guarded = buildResearchMaySend(maySend, held);
  const { read } = await openModelRead(tx, RESEARCH_PURPOSE, guarded, undefined, held);
  return { read, held, maySend: guarded };
}

export function deepFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  const freeze = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    Object.freeze(node);
    if (Array.isArray(node)) {
      for (const item of node) freeze(item);
      return;
    }
    for (const val of Object.values(node as Record<string, unknown>)) freeze(val);
  };
  freeze(cloned);
  return cloned;
}

export function redactReportForCarePause(report: StructuredWorkerReport): StructuredWorkerReport {
  if (report.status !== 'completed') return report;
  const allRejected = [
    ...new Set([...report.rejectedWitnessIds, ...report.witnesses.map(w => w.id)]),
  ];
  return {
    ...report,
    summary: 'care_paused',
    progressVerified: false,
    witnesses: [],
    verifiedClosureIds: [],
    rejectedWitnessIds: allRejected,
    findings: [],
  };
}

async function boundedExamTaper(tx: ReadTransaction, at: number): Promise<boolean> {
  const rows = await readObjectCatalog(tx, {
    types: [rule.type],
    purpose: 'storage',
    order: 'changed_desc',
    limit: MAX_BARRIER_RULE_ROWS + 1,
  });
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = isoDayAt(new Date(at).toISOString(), timeZone);
  if (!day) return false;
  const parsed = [];
  for (const row of rows.slice(0, MAX_BARRIER_RULE_ROWS)) {
    try {
      parsed.push(rule.schema.parse(row.data));
    } catch {
      continue;
    }
  }
  if (deriveExamTaper(parsed, day)) return true;
  return rows.length > MAX_BARRIER_RULE_ROWS;
}

async function scanForegroundActiveBounded(tx: ReadTransaction): Promise<boolean> {
  const states = ['pending', 'ready', 'waiting'] as const;
  const feedback = await listWorkRows(tx, {
    states,
    slotTypes: ['activity.teachingFeedback', 'activity.studyFeedback'],
    limit: 1,
  });
  if (feedback.length > 0) return true;
  const activity = await listWorkRows(tx, {
    states,
    deriverPrefix: 'activity/',
    limit: 1,
  });
  return activity.length > 0;
}

export async function boundedBackgroundBlock(
  tx: ReadTransaction,
  at: number,
  checkTaper = true,
): Promise<string | undefined> {
  if ((await readCarePauseStatus(tx, at)).active) return 'care_paused';
  if (await scanForegroundActiveBounded(tx)) return 'yielded_to_foreground';
  if ((await currentResearchSettings(tx))?.enabled === false) return 'research_disabled';
  if (checkTaper && (await boundedExamTaper(tx, at))) return 'exam_taper';
  return undefined;
}

type DependencyRef = Readonly<{
  id: FactId;
  rev?: number;
  epoch?: Tick;
}>;

const STRICT_REF_FIELDS = [
  'basis',
  'sourceUses',
  'sourceRefs',
  'sourceRef',
  'from',
  'to',
  'from_ref',
  'to_ref',
  'edgeRef',
  'turnRef',
  'checkRef',
  'verification',
] as const;

const FLEX_REF_FIELDS = [
  'source',
  'sources',
  'references',
  'refs',
  'parentId',
  'attachmentRef',
  'originRef',
] as const;

function parseDependencyRef(
  raw: unknown,
  strict: boolean,
): { readonly ok: true; readonly ref?: DependencyRef } | { readonly ok: false } {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw === 'string') {
    if (ulidExact.test(raw)) {
      try {
        return { ok: true, ref: { id: factId(raw) } };
      } catch {
        return { ok: false };
      }
    }
    return strict ? { ok: false } : { ok: true };
  }
  if (!isPlainRecord(raw)) return strict ? { ok: false } : { ok: true };
  const nested = isPlainRecord(raw.sourceUse)
    ? raw.sourceUse
    : isPlainRecord(raw.fact)
      ? raw.fact
      : isPlainRecord(raw.ref)
        ? raw.ref
        : raw;
  const rawId = nested.id;
  if (typeof rawId !== 'string') return strict ? { ok: false } : { ok: true };
  if (!ulidExact.test(rawId)) return { ok: false };
  let id: FactId;
  try {
    id = factId(rawId);
  } catch {
    return { ok: false };
  }
  let rev: number | undefined;
  if (nested.rev !== undefined) {
    if (!isSafePositiveInt(nested.rev)) return { ok: false };
    rev = nested.rev;
  }
  let epoch: Tick | undefined;
  const rawEpoch = nested.accessEpoch ?? nested.epoch;
  if (rawEpoch !== undefined) {
    const strEpoch = typeof rawEpoch === 'number' ? String(rawEpoch) : rawEpoch;
    if (typeof strEpoch !== 'string' || !/^(0|[1-9][0-9]{0,17})$/.test(strEpoch)) {
      return { ok: false };
    }
    epoch = strEpoch as Tick;
  }
  return {
    ok: true,
    ref: {
      id,
      ...(rev !== undefined ? { rev } : {}),
      ...(epoch !== undefined ? { epoch } : {}),
    },
  };
}

export function extractDirectDependencies(
  value: unknown,
): { readonly ok: true; readonly deps: readonly DependencyRef[] } | { readonly ok: false } {
  if (!isPlainRecord(value)) return { ok: true, deps: [] };
  const deps: DependencyRef[] = [];
  const collectItem = (item: unknown, strict: boolean): boolean => {
    const parsed = parseDependencyRef(item, strict);
    if (!parsed.ok) return false;
    if (parsed.ref) deps.push(parsed.ref);
    return true;
  };
  const collectField = (container: Record<string, unknown>, field: string, strict: boolean): boolean => {
    const raw = container[field];
    if (raw === undefined || raw === null) return true;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!collectItem(item, strict)) return false;
      }
      return true;
    }
    return collectItem(raw, strict);
  };
  const containers: Record<string, unknown>[] = [value];
  if (isPlainRecord(value.edge)) containers.push(value.edge);
  for (const container of containers) {
    for (const field of STRICT_REF_FIELDS) {
      if (!collectField(container, field, true)) return { ok: false };
    }
    for (const field of FLEX_REF_FIELDS) {
      if (!collectField(container, field, false)) return { ok: false };
    }
    if (Array.isArray(container.blocks)) {
      for (const block of container.blocks) {
        if (!isPlainRecord(block) || !isPlainRecord(block.body)) continue;
        const body = block.body;
        if (body.kind === 'reference') {
          if (!collectItem(body.target, true)) return { ok: false };
        } else if (body.kind === 'sharedMaterial') {
          if (body.materialId !== undefined && !collectItem(body.materialId, true)) return { ok: false };
          if (body.target !== undefined && !collectItem(body.target, false)) return { ok: false };
        }
      }
    }
  }
  return { ok: true, deps };
}

export type VerifyWitnessClosureOptions = Readonly<{
  expectedDeletionWatermark?: string;
  nowMs?: number;
  maxDepth?: number;
  maxNodes?: number;
}>;

export type WitnessClosureResult = Readonly<{
  verified: readonly WorkerFactRefWitness[];
  rejected: readonly FactId[];
  closureIds: readonly FactId[];
  deletionWatermark: string;
  blockedReason?: string;
  failureReason?: 'revoked' | 'memory_held' | 'erased' | 'closure_invalid';
}>;

export async function verifyWitnessClosure(
  tx: ReadTransaction,
  scopeFactIds: readonly FactId[],
  witnesses: readonly WorkerFactRefWitness[],
  maySend: ExternalSourceRecipient,
  options: VerifyWitnessClosureOptions = {},
): Promise<WitnessClosureResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxDepth = Math.min(MAX_CLOSURE_DEPTH, Math.max(1, options.maxDepth ?? MAX_CLOSURE_DEPTH));
  const maxNodes = Math.min(MAX_CLOSURE_NODES, Math.max(1, options.maxNodes ?? MAX_CLOSURE_NODES));
  const currentWatermark = await deletionWatermark(tx);
  const uniqueIds = (list: readonly WorkerFactRefWitness[]): FactId[] => {
    const out: FactId[] = [];
    for (const w of list) {
      if (w && typeof w.id === 'string' && !out.includes(w.id)) out.push(w.id);
    }
    return out;
  };
  if ((await readCarePauseStatus(tx, nowMs)).active) {
    return {
      verified: [],
      rejected: uniqueIds(witnesses),
      closureIds: [],
      deletionWatermark: currentWatermark,
      blockedReason: 'care_paused',
    };
  }
  if (
    options.expectedDeletionWatermark !== undefined
    && currentWatermark !== options.expectedDeletionWatermark
  ) {
    return {
      verified: [],
      rejected: uniqueIds(witnesses),
      closureIds: [],
      deletionWatermark: currentWatermark,
      failureReason: 'erased',
    };
  }

  const scopeSet = new Set<string>(scopeFactIds);
  const { read, held } = await openResearchModelRead(tx, maySend);
  const verified: WorkerFactRefWitness[] = [];
  const rejected: FactId[] = [];
  const allClosureIds = new Set<FactId>();
  const seenRoots = new Set<string>();
  let failureReason: WitnessClosureResult['failureReason'];

  const boundedWitnesses = witnesses.slice(0, MAX_REPORT_WITNESSES);
  if (witnesses.length > MAX_REPORT_WITNESSES) {
    for (const extra of witnesses.slice(MAX_REPORT_WITNESSES)) {
      if (extra && typeof extra.id === 'string' && !rejected.includes(extra.id)) {
        rejected.push(extra.id);
      }
    }
    failureReason ??= 'closure_invalid';
  }

  for (const witness of boundedWitnesses) {
    if (
      !witness
      || typeof witness.id !== 'string'
      || !isSafePositiveInt(witness.rev)
      || typeof witness.epoch !== 'string'
      || typeof witness.type !== 'string'
    ) {
      failureReason ??= 'closure_invalid';
      continue;
    }
    const key = `${witness.id}:${witness.rev}:${witness.epoch}:${witness.type}`;
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    if (!scopeSet.has(witness.id)) {
      rejected.push(witness.id);
      failureReason ??= 'revoked';
      continue;
    }
    const visited = new Map<FactId, FactSnapshot>();
    const activePath = new Set<FactId>();
    let witnessFailure: WitnessClosureResult['failureReason'];

    const expandNode = async (
      nodeId: FactId,
      expected: Readonly<{ rev?: number; epoch?: Tick; type?: string }>,
      depth: number,
    ): Promise<boolean> => {
      if (activePath.has(nodeId) || depth > maxDepth) {
        witnessFailure = 'closure_invalid';
        return false;
      }
      if (!visited.has(nodeId) && visited.size >= maxNodes) {
        witnessFailure = 'closure_invalid';
        return false;
      }
      if (held.has(nodeId)) {
        witnessFailure = 'memory_held';
        return false;
      }
      const tombstoned = await listTombstonedIds(tx, 'fact', [nodeId]);
      if (tombstoned.has(nodeId)) {
        witnessFailure = 'erased';
        return false;
      }
      let fact = visited.get(nodeId);
      if (!fact) {
        try {
          fact = await read.fact(nodeId, { mode: 'following' });
        } catch {
          witnessFailure = 'revoked';
          return false;
        }
      }
      if (
        (expected.rev !== undefined && fact.ref.rev !== expected.rev)
        || (expected.epoch !== undefined && fact.accessEpoch !== expected.epoch)
        || (expected.type !== undefined && fact.type !== expected.type)
      ) {
        witnessFailure = 'revoked';
        return false;
      }
      if (visited.has(nodeId)) return true;

      visited.set(nodeId, fact);
      activePath.add(nodeId);
      try {
        const direct = extractDirectDependencies(fact.value);
        if (!direct.ok) {
          witnessFailure = 'closure_invalid';
          return false;
        }
        const children: DependencyRef[] = [...direct.deps];
        if (isPlainRecord(fact.value) && isPlainRecord(fact.value.manifest)) {
          let manifest;
          try {
            manifest = parseManifest(fact.value.manifest);
          } catch {
            witnessFailure = 'closure_invalid';
            return false;
          }
          const verdict = await revalidateManifest(tx, manifest, RESEARCH_PURPOSE);
          if (verdict.kind !== 'valid') {
            witnessFailure = 'revoked';
            return false;
          }
          const inputs = await manifestFactInputs(tx, manifest.inputs);
          for (const inp of inputs) {
            children.push({ id: inp.id, rev: inp.rev, epoch: inp.accessEpoch });
          }
        }
        for (const child of children) {
          const ok = await expandNode(
            child.id,
            {
              ...(child.rev !== undefined ? { rev: child.rev } : {}),
              ...(child.epoch !== undefined ? { epoch: child.epoch } : {}),
            },
            depth + 1,
          );
          if (!ok) return false;
        }
        return true;
      } finally {
        activePath.delete(nodeId);
      }
    };

    const ok = await expandNode(
      witness.id,
      { rev: witness.rev, epoch: witness.epoch, type: witness.type },
      0,
    );
    if (!ok) {
      rejected.push(witness.id);
      failureReason ??= witnessFailure ?? 'revoked';
      continue;
    }
    verified.push(witness);
    for (const id of visited.keys()) allClosureIds.add(id);
  }

  return {
    verified,
    rejected,
    closureIds: [...allClosureIds],
    deletionWatermark: currentWatermark,
    ...(failureReason ? { failureReason } : {}),
  };
}

/** Expand live transitive closure IDs for dispatch-time barrier tracking (bounded, non-throwing). */
export async function discoverScopeClosureBaseline(
  tx: ReadTransaction,
  rootIds: readonly FactId[],
  maySend: ExternalSourceRecipient,
  held: ReadonlySet<string>,
): Promise<Readonly<{
  closureIds: readonly FactId[];
  baseline: ReadonlyMap<string, Readonly<{ rev: number; epoch: Tick }>>;
  unheldAtStart: ReadonlySet<string>;
}>> {
  const { read } = await openResearchModelRead(tx, maySend, held);
  const closureIds = new Set<FactId>();
  const baseline = new Map<string, Readonly<{ rev: number; epoch: Tick }>>();
  const unheldAtStart = new Set<string>();
  const visited = new Set<string>();

  const walk = async (id: FactId, depth: number): Promise<void> => {
    closureIds.add(id);
    if (!held.has(id)) unheldAtStart.add(id);
    if (visited.has(id) || depth > MAX_CLOSURE_DEPTH || visited.size >= MAX_CLOSURE_NODES) return;
    visited.add(id);
    let fact: FactSnapshot;
    try {
      fact = await read.fact(id, { mode: 'following' });
    } catch {
      return;
    }
    baseline.set(id, { rev: fact.ref.rev, epoch: fact.accessEpoch });
    const direct = extractDirectDependencies(fact.value);
    const nextIds: FactId[] = direct.ok ? direct.deps.map(d => d.id) : [];
    if (isPlainRecord(fact.value) && isPlainRecord(fact.value.manifest)) {
      try {
        const manifest = parseManifest(fact.value.manifest);
        const inputs = await manifestFactInputs(tx, manifest.inputs);
        for (const inp of inputs) nextIds.push(inp.id);
      } catch {
        // Malformed manifest fails closed at verifyWitnessClosure time.
      }
    }
    for (const childId of nextIds) await walk(childId, depth + 1);
  };

  for (const id of rootIds) await walk(id, 0);
  return { closureIds: [...closureIds], baseline, unheldAtStart };
}
