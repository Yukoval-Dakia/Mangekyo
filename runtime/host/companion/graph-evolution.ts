import {
  buildGraphEvolutionToolSpecs, graphToolFailure, type GraphToolResult,
} from '@mangekyo/teaching/graph-tools';
import type { WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  assertUnburned, canonicalJsonString, commandId, createPropagationHooks, derivationId, factId, FactReadDeniedError,
  invalidateDerivationTree, isFactUnavailable, isRecord, LifecycleError, listFactsStatus, manifestFactInputs,
  parseManifest, readAvailable, readEffectiveDerivation, readEdgeDirectory, readFactRevHistory, readFactsWithRevs,
  readLearnerClock, readSlotDerivations, revalidateManifest, stableId, storeSettledValue, type CommandHooks, type Db,
  type DbTransaction, type FactId, type FactSnapshot, type Json, type Manifest, type ManifestInput,
  type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  isSourceFactId, parseLearningReference, sourceReference, type SourceRefV1,
} from '@mangekyo/module-activity/views/source-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import {
  AssetBasisError, assetType, checkQuestionTeachingSources, checkSharedMaterialProvenance, checkTextbookBasis,
  parseAsset, questionAsset, textbookPageFrom, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import {
  conceptLivingDeriver, conceptLivingKey, conceptLivingSlotType, evolveGraphCommand, livingSlotTargetKinds,
  projectConceptLivingSlot, projectTextbookLivingSlot, textbookLivingDeriver, textbookLivingKey,
  textbookLivingSlotType, type ConceptLivingSlotValue, type LivingSlotTargetKind, type TextbookLivingSlotValue,
} from '@mangekyo/module-content/views/graph-evolution';
import {
  assertNoCanonicalSelfLoop, isPrerequisiteDagEdgeKind, KnowledgeEdgeBasisError, KnowledgeEdgeCycleError,
  knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim, parseKnowledgeEdge, verifyKnowledgeEdge,
  type KnowledgeEdge, type KnowledgeSourceUse,
} from '@mangekyo/module-content/views/knowledge-edge';
import { normalizeKnowledgeName, openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import {
  ContentDomainError, key as parseBlockKey, opt, revision as parseRevision, sourceUseOf, text, tick,
} from '@mangekyo/module-content/views/parse';
import {
  openQuestionMetaDraft, questionKey, questionMetaDeriver, questionMetaType,
} from '@mangekyo/module-content/views/question-state';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  assertHostPrerequisiteDag, handleUnifiedProposalDecision, isGraphTargetsRefused,
} from '../core/decisions.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import {
  purpose, purposeReader, storageRead, studioHost, studioLearner, studioModule, toWitness,
} from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { propose_revision } from '../core/propose-revision.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import {
  L1_REVERSIBLE_EDGE_KINDS, openRelationReview, openWorkspaceRelation, type OpenedRelationSource,
} from '../knowledge/organizer-relations.ts';
import { canAcceptQuestionChange } from '../knowledge/question-meta-review.ts';
import {
  readKnowledgeGraph, readKnowledgeSources, type GraphQuery, type SourceAccess, type WorkspaceSourceRecipient,
} from '../knowledge/source-read.ts';

export { L1_REVERSIBLE_EDGE_KINDS };

const LIVING_EDGE_PAGE_LIMIT = 64;
const LIVING_SLOT_TARGET_LIMIT = 8;
const EDGE_HISTORY_ID_LIMIT = 32;
const EDGE_HISTORY_ROW_LIMIT = 256;
const ownerAccess: SourceAccess = { recipient: 'learner' };

export type GraphEvolutionScope = Readonly<{
  turn: string;
  maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  opened?: ReadonlyMap<string, OpenedRelationSource>;
  modelBasis?: () => readonly WorkspaceWitness[];
  track?: (witness: WorkspaceWitness) => void;
  saved?: (key: string, receipt: WorkspaceWriteReceipt) => void;
  carePause?: { readonly paused: (tx: ReadTransaction) => Promise<boolean> };
  allowDirectReversibleCreate?: boolean;
  afterFactsChanged?: CommandHooks['onFactsChanged'];
}>;

export type LivingSlotTarget = Readonly<{ kind: LivingSlotTargetKind; id: FactId }>;

export type LivingSlotRefreshItem = Readonly<{
  targetId: FactId;
  kind: LivingSlotTargetKind;
  slotType: string;
  slotKey: string;
  derivationId: string;
  sticky: boolean;
  truncated: boolean;
  excludedCount: number;
}>;

export type LivingSlotSkippedItem = Readonly<{
  targetId: FactId;
  kind: LivingSlotTargetKind;
  reason: 'care_paused' | 'held' | 'access_revoked' | 'curiosity_isolated' | 'turn_only' | 'basis_stale' | 'not_found';
}>;

export type LivingSlotRefreshReceipt = Readonly<{
  status: 'refreshed' | 'partial' | 'skipped';
  reason?: 'care_paused' | 'turn_only';
  refreshed: readonly LivingSlotRefreshItem[];
  skipped: readonly LivingSlotSkippedItem[];
  touchedFacts: 0;
  preservedOriginalsAndSticky: true;
  truncated: boolean;
}>;

const isTurnOnlyFact = (fact: { readonly value: unknown; readonly purpose: readonly string[] }) =>
  (isRecord(fact.value) && fact.value.turnOnly === true) ||
  fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));

async function isScopeTurnOnly(tx: ReadTransaction, turn: string): Promise<boolean> {
  if (!isSourceFactId(turn)) return false;
  const turnFact = await readAvailable(() => readOwnStudyTurn(tx, turn));
  return Boolean(turnFact && isTurnOnlyFact(turnFact));
}

function extractRefId(raw: unknown): { id: FactId; rev?: number; blockId?: string } | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096) return undefined;
  const parsed = parseLearningReference(raw);
  if (!parsed) return undefined;
  if (typeof parsed === 'string') return isSourceFactId(parsed) ? { id: factId(parsed) } : undefined;
  const blockId = parsed.anchor.kind === 'block' ? parsed.anchor.blockId : undefined;
  return { id: factId(parsed.fact.id), rev: parsed.fact.rev, ...(blockId ? { blockId } : {}) };
}

function mergeEndpointBlock(
  refBlock: string | undefined, explicit: unknown, field: 'fromBlockId' | 'toBlockId',
): { ok: true; value: string | undefined } | { ok: false; message: string; field: string } {
  if (explicit === undefined) return { ok: true, value: refBlock };
  let parsed: string;
  try {
    parsed = parseBlockKey(explicit);
  } catch {
    return { ok: false, field, message: '块级锚点标识无效。' };
  }
  if (refBlock !== undefined && refBlock !== parsed) {
    return { ok: false, field, message: '块级锚点与引用中的块标识不一致。' };
  }
  return { ok: true, value: parsed };
}

async function readTeachingFact(
  tx: ReadTransaction,
  id: FactId,
  maySend: WorkspaceSourceRecipient,
  held: ReadonlySet<string>,
): Promise<
  | { ok: true; fact: FactSnapshot }
  | { ok: false; reason: 'held' | 'access_revoked' | 'curiosity_isolated' | 'turn_only' | 'not_found' }
> {
  if (held.has(id)) return { ok: false, reason: 'held' };
  const [status] = await listFactsStatus(tx, [id]);
  if (!status || status.retractedRev !== null) return { ok: false, reason: 'not_found' };
  let fact: FactSnapshot;
  try {
    fact = await purposeReader(tx, maySend).fact(id, { mode: 'following' });
  } catch (error) {
    if (isFactUnavailable(error)) return { ok: false, reason: 'access_revoked' };
    throw error;
  }
  if (isTurnOnlyFact(fact)) return { ok: false, reason: 'turn_only' };
  if (isCuriosityIsolated(fact)) return { ok: false, reason: 'curiosity_isolated' };
  return { ok: true, fact };
}

async function openFallbackMap(
  db: Db, scope: GraphEvolutionScope, args: Record<string, unknown>,
): Promise<ReadonlyMap<string, OpenedRelationSource>> {
  if (scope.opened) return scope.opened;
  const candidateRefs: unknown[] = [args.from, args.to, args.verification];
  if (Array.isArray(args.sources)) candidateRefs.push(...args.sources);
  const refs = candidateRefs.map(extractRefId).filter((v): v is NonNullable<typeof v> => Boolean(v));
  const map = new Map<string, OpenedRelationSource>();
  if (!refs.length) return map;
  await studioHost(db).snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    for (const item of refs) {
      const opened = await readTeachingFact(tx, item.id, scope.maySend, held);
      if (!opened.ok) continue;
      if (item.rev !== undefined && opened.fact.ref.rev !== item.rev) continue;
      const anchor = item.blockId ? { kind: 'block' as const, blockId: item.blockId } : { kind: 'whole' as const };
      const ref: SourceRefV1 = sourceReference(opened.fact, anchor);
      const witness = toWitness(opened.fact, 'pinned');
      map.set(`${opened.fact.ref.id}:${opened.fact.ref.rev}`, { ref, witness });
      scope.track?.(witness);
    }
  });
  return map;
}

export async function executeSaveEdge(
  db: Db,
  scope: GraphEvolutionScope,
  args: Record<string, unknown>,
  step: number,
): Promise<GraphToolResult> {
  const opened = await openFallbackMap(db, scope, args);
  const run = openWorkspaceRelation({
    db,
    turn: scope.turn,
    opened,
    maySend: scope.maySend,
    authorize: scope.authorize,
    ...(scope.modelBasis ? { modelBasis: scope.modelBasis } : {}),
    ...(scope.allowDirectReversibleCreate ? { allowDirectReversibleCreate: true } : {}),
    ...(scope.afterFactsChanged ? { afterFactsChanged: scope.afterFactsChanged } : {}),
    saved: (key, receipt) => { scope.saved?.(key, receipt); },
  });
  const result = await run(args, step);
  if ('ok' in result && result.ok === true) return { ok: true, data: result };
  return result as GraphToolResult;
}

export async function executeEvolveGraph(
  db: Db,
  scope: GraphEvolutionScope,
  args: Record<string, unknown>,
  step: number,
): Promise<GraphToolResult> {
  const action = args.action;
  const retry = { tool: 'evolve_graph', args: {} };
  if (action !== 'merge' && action !== 'split' && action !== 'update_edge' && action !== 'withdraw_edge') {
    return graphToolFailure('invalid_args', 'action 须为 merge、split、update_edge 或 withdraw_edge。', retry, 'action');
  }
  const host = studioHost(db, { actor: 'companion' });
  const wsAccess: SourceAccess = { recipient: 'workspace', maySend: scope.maySend };
  const cmdKey = commandId(stableId('evolve-graph-command', scope.turn, String(step), action));

  try {
    let commandInput: Json;
    let targetId: FactId;
    let targetRev: number;
    let receiptTitle: string;
    const tracked: WorkspaceWitness[] = [];

    const prepare = async (tx: ReadTransaction) => {
      await scope.authorize(tx);
      const carePauseId = factId(stableId('care-pause', studioLearner));
      const paused = scope.carePause
        ? await scope.carePause.paused(tx)
        : (await readCarePause(storageRead(tx), carePauseId)).active;
      if (paused) {
        throw new RequestError(403, '关怀暂停期间暂不提议图谱演进。', 'access_revoked');
      }
      if (await isScopeTurnOnly(tx, scope.turn)) {
        throw new RequestError(403, '仅本轮对话不支持持久化图谱演进。', 'access_revoked');
      }
      const held = await listMemoryHolds(tx);
      const read = purposeReader(tx, scope.maySend);

      const loadVerified = async (id: FactId, expectedRev?: number, expectedEpoch?: string) => {
        const res = await readTeachingFact(tx, id, scope.maySend, held);
        if (!res.ok) {
          if (res.reason === 'held' || res.reason === 'curiosity_isolated' || res.reason === 'turn_only') {
            throw new KnowledgeEdgeBasisError('目标或来源已暂缓或受隔离保护。');
          }
          if (res.reason === 'not_found') throw new RequestError(404, '找不到目标或来源。', 'not_found');
          throw new RequestError(403, '目标或来源未获准教学用途。', 'access_revoked');
        }
        if (expectedRev !== undefined && res.fact.ref.rev !== expectedRev) {
          throw new RequestError(409, '目标修订已变化，请重新打开。', 'version_conflict');
        }
        if (expectedEpoch !== undefined && res.fact.accessEpoch !== expectedEpoch) {
          throw new RequestError(409, '目标授权代次已变化，请重新打开。', 'version_conflict');
        }
        tracked.push(toWitness(res.fact, 'pinned'));
        return res.fact;
      };

      if (action === 'merge') {
        if (!isSourceFactId(args.id) || !isSourceFactId(args.into)) {
          throw new RequestError(400, 'merge 需要有效的源实体 id 与目标实体 into。', 'invalid_args');
        }
        if (args.id === args.into) {
          throw new RequestError(400, '规范实体不能合并到自身。', 'invalid_args');
        }
        const expectedRev = parseRevision(args.expectedRev);
        const intoRev = parseRevision(args.targetRev);
        const [fromId, intoId] = [factId(args.id), factId(args.into)];
        if (await isGraphTargetsRefused(tx, [fromId, intoId])) {
          throw new RequestError(403, '学习者已拒绝该概念范围的图谱变更。', 'access_revoked');
        }
        const [source, dest] = await Promise.all([
          loadVerified(fromId, expectedRev),
          loadVerified(intoId, intoRev),
        ]);
        const [srcEntity, dstEntity] = await Promise.all([
          openKnowledgeEntity(read, source.ref.id),
          openKnowledgeEntity(read, dest.ref.id),
        ]);
        if (srcEntity.redirects.length || dstEntity.redirects.length) {
          throw new RequestError(409, '待合并实体已是重定向状态，请重新打开规范实体。', 'version_conflict');
        }
        if (srcEntity.entity.kind !== dstEntity.entity.kind) {
          throw new RequestError(400, '仅支持合并同类规范实体。', 'invalid_args');
        }
        targetId = fromId;
        targetRev = expectedRev;
        receiptTitle = '合并概念提议';
        commandInput = { action: 'merge', id: fromId, expectedRev, into: intoId, targetRev: intoRev };
        return;
      }

      if (action === 'split') {
        if (!isSourceFactId(args.id)) {
          throw new RequestError(400, 'split 需要有效的源实体 id。', 'invalid_args');
        }
        const expectedRev = parseRevision(args.expectedRev);
        const reason = text(args.reason, '拆分依据').trim();
        if (reason.length > 1000) throw new RequestError(400, '拆分依据过长。', 'invalid_args');
        const rawChildren = Array.isArray(args.children) ? args.children : [];
        if (rawChildren.length < 2 || rawChildren.length > 16) {
          throw new RequestError(400, '拆分需要 2–16 个子概念。', 'invalid_args');
        }
        const parentId = factId(args.id);
        const parentFact = await loadVerified(parentId, expectedRev);
        const parentOpened = await openKnowledgeEntity(read, parentFact.ref.id);
        if (parentOpened.redirects.length || parentOpened.snapshot.ref.rev !== expectedRev) {
          throw new RequestError(409, '原概念版本或状态已变化。', 'version_conflict');
        }
        const parentUse = sourceUseOf(parentFact);
        const childIdByName = new Map<string, FactId>();
        const involvedIds = new Set<string>([parentId]);
        const childrenPayload = [];
        for (const [idx, raw] of rawChildren.entries()) {
          if (!isRecord(raw)) throw new RequestError(400, '子概念定义必须是对象。', 'invalid_args');
          const canonicalName = text(raw.canonicalName, '子概念名称').trim();
          const aliases = Array.isArray(raw.aliases)
            ? raw.aliases.map(a => text(a, '别名').trim()) : [];
          const summary = raw.summary === undefined ? undefined : text(raw.summary, '摘要').trim();
          const childSources: KnowledgeSourceUse[] = [parentUse];
          if (Array.isArray(raw.sources)) {
            for (const srcRef of raw.sources) {
              const parsedRef = extractRefId(srcRef);
              if (!parsedRef) throw new RequestError(400, '子概念来源引用无效。', 'invalid_args');
              const srcFact = await loadVerified(parsedRef.id, parsedRef.rev);
              involvedIds.add(srcFact.ref.id);
              childSources.push(sourceUseOf(srcFact));
            }
          }
          const childId = factId(
            stableId('evolve-split-child', scope.turn, String(step), parentId, String(idx), canonicalName),
          );
          childIdByName.set(normalizeKnowledgeName(canonicalName), childId);
          childrenPayload.push({
            id: childId,
            entity: { kind: parentOpened.entity.kind, canonicalName, aliases, merged_into: null },
            resolution: {
              decision: 'no-match' as const,
              reason,
              candidates: [],
              sourceUses: [...new Map(childSources.map(u => [knowledgeUseKey(u), u])).values()],
            },
            ...(summary ? { summary } : {}),
          });
        }
        const reattachmentsPayload = [];
        if (Array.isArray(args.reattachments)) {
          for (const raw of args.reattachments) {
            if (!isRecord(raw) || !isSourceFactId(raw.edgeId)) {
              throw new RequestError(400, '重挂关系参数无效。', 'invalid_args');
            }
            const edgeRev = parseRevision(raw.edgeRev);
            const edgeEpoch = opt(raw.edgeAccessEpoch, tick);
            const edgeFact = await loadVerified(factId(raw.edgeId), edgeRev, edgeEpoch);
            if (edgeFact.type !== knowledgeEdgeType) {
              throw new RequestError(400, '重挂目标不是知识边。', 'invalid_args');
            }
            involvedIds.add(edgeFact.ref.id);
            const childName = text(raw.childName, '目标子概念').trim();
            const childId = childIdByName.get(normalizeKnowledgeName(childName));
            if (!childId) throw new RequestError(400, '重挂目标子概念不在本次拆分清单内。', 'invalid_args');
            const evList = Array.isArray(raw.evidence) ? raw.evidence : [];
            if (!evList.length || evList.length > 8) {
              throw new RequestError(400, '每条重挂关系需要 1–8 项细分依据。', 'invalid_args');
            }
            const evidenceUses: KnowledgeSourceUse[] = [];
            for (const evRef of evList) {
              const parsedEv = extractRefId(evRef);
              if (!parsedEv) throw new RequestError(400, '细分依据引用无效。', 'invalid_args');
              const evFact = await loadVerified(parsedEv.id, parsedEv.rev);
              involvedIds.add(evFact.ref.id);
              evidenceUses.push(sourceUseOf(evFact));
            }
            reattachmentsPayload.push({
              edge: sourceUseOf(edgeFact),
              childId,
              evidence: [...new Map(evidenceUses.map(u => [knowledgeUseKey(u), u])).values()],
            });
          }
        }
        if (await isGraphTargetsRefused(tx, [...involvedIds])) {
          throw new RequestError(403, '学习者已拒绝该概念范围的图谱变更。', 'access_revoked');
        }
        targetId = parentId;
        targetRev = expectedRev;
        receiptTitle = '拆分概念提议';
        commandInput = {
          action: 'split',
          id: parentId,
          expectedRev,
          purpose,
          reason,
          children: childrenPayload,
          reattachments: reattachmentsPayload,
        } as unknown as Json;
        return;
      }

      if (!isSourceFactId(args.edgeId)) {
        throw new RequestError(400, `${action} 需要有效的 edgeId。`, 'invalid_args');
      }
      const edgeId = factId(args.edgeId);
      const expectedRev = parseRevision(args.expectedRev);
      const expectedAccessEpoch = opt(args.expectedAccessEpoch, tick);
      const reason = text(args.reason, action === 'update_edge' ? '改边依据' : '撤边依据').trim();
      if (reason.length > 500) throw new RequestError(400, '理由过长。', 'invalid_args');
      const existingFact = await loadVerified(edgeId, expectedRev, expectedAccessEpoch);
      if (existingFact.type !== knowledgeEdgeType) {
        throw new RequestError(400, '目标不是知识边。', 'invalid_args');
      }
      const existingEdge = parseKnowledgeEdge(existingFact.value);
      const existingUses = [
        ...existingEdge.sourceUses,
        ...(existingEdge.verification ? [existingEdge.verification] : []),
      ];
      const existingIds = [...new Set([edgeId, ...existingUses.map(u => u.id)])];
      if (existingIds.some(id => held.has(id))) {
        throw new KnowledgeEdgeBasisError('知识边端点、来源或核验证明已暂缓。');
      }
      for (const use of existingUses) {
        await loadVerified(use.id, use.rev, use.accessEpoch);
      }
      await readKnowledgeSources(tx, existingEdge, wsAccess);
      await readKnowledgeSources(tx, existingEdge, ownerAccess);

      if (action === 'withdraw_edge') {
        if (await isGraphTargetsRefused(tx, existingIds)) {
          throw new RequestError(403, '学习者已拒绝该图谱范围的变更。', 'access_revoked');
        }
        targetId = edgeId;
        targetRev = expectedRev;
        receiptTitle = '撤回知识边提议';
        commandInput = {
          action: 'withdraw_edge',
          id: edgeId,
          expectedRev,
          ...(expectedAccessEpoch !== undefined ? { expectedAccessEpoch } : {}),
          reason,
        };
        return;
      }

      const fromRef = extractRefId(args.from);
      const toRef = extractRefId(args.to);
      if (!fromRef || !toRef) {
        throw new RequestError(400, 'update_edge 需要有效的 from 与 to 引用。', 'invalid_args');
      }
      const fromBlock = mergeEndpointBlock(fromRef.blockId, args.fromBlockId, 'fromBlockId');
      if (!fromBlock.ok) throw new RequestError(400, fromBlock.message, 'invalid_args');
      const toBlock = mergeEndpointBlock(toRef.blockId, args.toBlockId, 'toBlockId');
      if (!toBlock.ok) throw new RequestError(400, toBlock.message, 'invalid_args');
      const [fromFact, toFact] = await Promise.all([
        loadVerified(fromRef.id, fromRef.rev),
        loadVerified(toRef.id, toRef.rev),
      ]);
      const uses: KnowledgeSourceUse[] = [sourceUseOf(fromFact), sourceUseOf(toFact)];
      if (Array.isArray(args.sources)) {
        if (args.sources.length > 6) throw new RequestError(400, '补充来源不能超过 6 个。', 'invalid_args');
        for (const rawSrc of args.sources) {
          const parsedSrc = extractRefId(rawSrc);
          if (!parsedSrc) throw new RequestError(400, '补充来源引用无效。', 'invalid_args');
          const srcFact = await loadVerified(parsedSrc.id, parsedSrc.rev);
          uses.push(sourceUseOf(srcFact));
        }
      }
      const newEdge = parseEdgeClaim({
        kind: args.kind,
        from: {
          kind: knowledgeEndpointKind(fromFact),
          sourceUse: sourceUseOf(fromFact),
          ...(fromBlock.value !== undefined ? { blockId: fromBlock.value } : {}),
        },
        to: {
          kind: knowledgeEndpointKind(toFact),
          sourceUse: sourceUseOf(toFact),
          ...(toBlock.value !== undefined ? { blockId: toBlock.value } : {}),
        },
        sourceUses: [...new Map(uses.map(u => [knowledgeUseKey(u), u])).values()],
        scope: args.scope,
        ...(args.variant !== undefined ? { variant: args.variant } : {}),
        ...(args.motifBridge !== undefined ? { motifBridge: args.motifBridge } : {}),
      });
      const allIds = [...new Set([...existingIds, ...newEdge.sourceUses.map(u => u.id)])];
      if (await isGraphTargetsRefused(tx, allIds)) {
        throw new RequestError(403, '学习者已拒绝该图谱范围的变更。', 'access_revoked');
      }
      await readKnowledgeSources(tx, newEdge, wsAccess);
      await readKnowledgeSources(tx, newEdge, ownerAccess);
      await assertNoCanonicalSelfLoop({ learner: tx.learner, read }, newEdge);
      const existingPrereqs = isPrerequisiteDagEdgeKind(newEdge.kind)
        ? await assertHostPrerequisiteDag(tx, {
            kind: newEdge.kind,
            fromId: fromFact.ref.id,
            toId: toFact.ref.id,
            excludeEdgeId: edgeId,
          })
        : undefined;
      targetId = edgeId;
      targetRev = expectedRev;
      receiptTitle = '修改知识边提议';
      commandInput = {
        action: 'update_edge',
        id: edgeId,
        expectedRev,
        ...(expectedAccessEpoch !== undefined ? { expectedAccessEpoch } : {}),
        purpose,
        edge: newEdge,
        reason,
        ...(existingPrereqs?.length ? { existingPrerequisiteEdgeIds: existingPrereqs } : {}),
      } as unknown as Json;
    };

    await host.snapshot(prepare);
    for (const witness of tracked) scope.track?.(witness);

    const handle = host.boundHandler([await studioModule('content')], {
      ...createStudioCommandHooks({
        async afterFactsChanged(tx, writeTick, changes) {
          await scope.authorize(tx);
          await scope.afterFactsChanged?.(tx, writeTick, changes);
        },
      }),
      beforeProposal: prepare,
    });
    const result = await propose_revision(handle, {
      actor: 'companion',
      purpose,
      id: cmdKey,
      type: evolveGraphCommand,
      input: commandInput!,
    }, { review: true });
    if (result.autonomy === 'green') {
      throw new RequestError(409, '图谱演进必须经黄灯 L2 待审确认。', 'proposal_required');
    }
    scope.saved?.(cmdKey, {
      id: targetId!,
      rev: targetRev!,
      title: receiptTitle!,
      relation: { status: 'proposed', proposalId: result.proposal_id },
    });
    return {
      ok: true,
      data: {
        status: 'proposed' as const,
        autonomy: 'yellow' as const,
        action,
        targetId: targetId!,
        expectedRev: targetRev!,
        proposalId: result.proposal_id,
      },
    };
  } catch (error) {
    if (error instanceof RequestError) {
      const code = error.responseCode === 'version_conflict' ? 'version_conflict'
        : error.responseCode === 'not_found' ? 'not_found'
          : error.responseCode === 'access_revoked' ? 'access_revoked'
            : 'invalid_args';
      return graphToolFailure(code, error.message, retry);
    }
    if (error instanceof KnowledgeEdgeCycleError) {
      return graphToolFailure('invalid_args', error.message, retry, 'to');
    }
    if (error instanceof KnowledgeEdgeBasisError || error instanceof AssetBasisError ||
        (error instanceof FactReadDeniedError && error.reason === 'changed')) {
      return graphToolFailure('basis_stale', error.message || '图谱演进依据已变化或暂缓。', retry);
    }
    if (isFactUnavailable(error)) {
      return graphToolFailure('access_revoked', '图谱演进目标或来源不可读。', retry);
    }
    if (error instanceof Error && error.name === 'ContentDomainError') {
      return graphToolFailure('invalid_args', error.message, retry);
    }
    throw error;
  }
}

async function invalidateSlot(
  tx: DbTransaction, slotType: string, slotKey: string, deriver: string, reason: string,
) {
  const live = await readSlotDerivations(tx, {
    slotTypes: [slotType],
    slotKeys: [slotKey],
    derivers: [deriver],
    lifecycles: ['effective', 'superseded'],
    onlyLive: true,
    limit: 16,
  });
  if (live.length) {
    await tx.withLearnerWrite(writeTick =>
      invalidateDerivationTree(tx, writeTick, [...new Set(live.map(r => derivationId(r.id)))], reason));
  }
}

type FactWitnessEntry = Readonly<{ fact: FactSnapshot; mode: 'pinned' | 'following' }>;

function createTrackingReader(
  base: ReturnType<typeof purposeReader>,
  held: ReadonlySet<string>,
) {
  const collected: FactWitnessEntry[] = [];
  const checkClean = (snap: FactSnapshot) => {
    if (isTurnOnlyFact(snap) || isCuriosityIsolated(snap)) {
      throw new AssetBasisError('活槽依据受隔离保护。', 'basis_stale');
    }
  };
  const read: ReturnType<typeof purposeReader> = {
    ...base,
    async fact(id, options) {
      if (held.has(id)) throw new AssetBasisError('活槽依据已暂缓。', 'basis_stale');
      const snap = await base.fact(id, options);
      checkClean(snap);
      collected.push({ fact: snap, mode: options.mode });
      return snap;
    },
    async reopen(ref) {
      if (held.has(ref.id)) throw new AssetBasisError('活槽依据已暂缓。', 'basis_stale');
      const snap = await base.reopen(ref);
      checkClean(snap);
      collected.push({ fact: snap, mode: ref.mode });
      return snap;
    },
  };
  return { read, collected };
}

async function verifyBasisClean(
  tx: ReadTransaction,
  basis: readonly { readonly id: FactId }[] | undefined,
  held: ReadonlySet<string>,
  maySend: WorkspaceSourceRecipient,
): Promise<{ readonly ok: true; readonly entries: readonly FactWitnessEntry[] } | { readonly ok: false }> {
  if (!basis?.length) return { ok: true, entries: [] };
  const entries: FactWitnessEntry[] = [];
  for (const item of basis) {
    const checked = await readTeachingFact(tx, item.id, maySend, held);
    if (!checked.ok) return { ok: false };
    entries.push({ fact: checked.fact, mode: 'following' });
  }
  return { ok: true, entries };
}

async function collectMaterialWitnesses(
  tx: ReadTransaction,
  entries: readonly FactWitnessEntry[],
  maySend: WorkspaceSourceRecipient,
  held: ReadonlySet<string>,
): Promise<readonly FactWitnessEntry[]> {
  const seen = new Set<string>();
  const out: FactWitnessEntry[] = [];
  for (const { fact } of entries) {
    if (fact.type !== 'activity.intakeDocument' && fact.type !== 'activity.workbookPaper') continue;
    const matId = isRecord(fact.value) ? fact.value.materialId : undefined;
    if (!isSourceFactId(matId) || seen.has(matId)) continue;
    seen.add(matId);
    const checked = await readTeachingFact(tx, factId(matId), maySend, held);
    if (!checked.ok) throw new AssetBasisError('原卷材料不可用。', 'basis_stale');
    out.push({ fact: checked.fact, mode: 'following' });
  }
  return out;
}

const isLivingBasisError = (error: unknown) =>
  isFactUnavailable(error) ||
  error instanceof AssetBasisError ||
  error instanceof ContentDomainError ||
  error instanceof KnowledgeEdgeBasisError;

async function collectVerifiedEdgesForLivingSlot(
  tx: ReadTransaction,
  anchorId: FactId,
  relations: readonly string[] | undefined,
  held: ReadonlySet<string>,
  maySend: WorkspaceSourceRecipient,
) {
  const dirRows = await readEdgeDirectory(tx, {
    anchors: [anchorId],
    direction: 'both',
    ...(relations ? { relations } : {}),
    state: 'explicit',
    purpose,
    order: 'id',
    limit: LIVING_EDGE_PAGE_LIMIT + 1,
  });
  const truncated = dirRows.length > LIVING_EDGE_PAGE_LIMIT;
  const rows = truncated ? dirRows.slice(0, LIVING_EDGE_PAGE_LIMIT) : dirRows;
  const reader = purposeReader(tx, maySend);
  const edges: {
    id: FactId; fact: FactSnapshot; edge: KnowledgeEdge; tracked: readonly FactWitnessEntry[];
  }[] = [];
  let excludedCount = 0;

  for (const row of rows) {
    const openedEdge = await readTeachingFact(tx, row.id, maySend, held);
    if (!openedEdge.ok || openedEdge.fact.type !== knowledgeEdgeType) {
      excludedCount += 1;
      continue;
    }
    let parsed: KnowledgeEdge;
    try {
      parsed = parseKnowledgeEdge(openedEdge.fact.value);
    } catch {
      excludedCount += 1;
      continue;
    }
    const edgeUses = [...parsed.sourceUses, ...(parsed.verification ? [parsed.verification] : [])];
    if (edgeUses.some(u => held.has(u.id))) {
      excludedCount += 1;
      continue;
    }
    const liveEntries: FactWitnessEntry[] = [];
    let sourcesOk = true;
    for (const use of edgeUses) {
      const live = await readTeachingFact(tx, use.id, maySend, held);
      if (!live.ok || live.fact.ref.rev !== use.rev || live.fact.accessEpoch !== use.accessEpoch) {
        sourcesOk = false;
        break;
      }
      liveEntries.push({ fact: live.fact, mode: 'following' });
    }
    if (!sourcesOk) {
      excludedCount += 1;
      continue;
    }
    const edgeTracker = createTrackingReader(reader, held);
    try {
      await verifyKnowledgeEdge({ learner: tx.learner, read: edgeTracker.read }, parsed);
      const extraMats = await collectMaterialWitnesses(tx, [...liveEntries, ...edgeTracker.collected], maySend, held);
      edges.push({
        id: row.id,
        fact: openedEdge.fact,
        edge: parsed,
        tracked: [...liveEntries, ...edgeTracker.collected, ...extraMats],
      });
    } catch (error) {
      if (isLivingBasisError(error)) {
        excludedCount += 1;
        continue;
      }
      throw error;
    }
  }
  return { edges, excludedCount, truncated };
}

function dedupeWitnessEntries(entries: readonly FactWitnessEntry[]): readonly FactWitnessEntry[] {
  const seen = new Map<string, FactWitnessEntry>();
  for (const entry of entries) {
    const key = `${entry.fact.ref.id}:${entry.fact.ref.rev}:${entry.fact.accessEpoch}`;
    const existing = seen.get(key);
    if (!existing || (existing.mode === 'pinned' && entry.mode === 'following')) {
      seen.set(key, entry);
    }
  }
  return [...seen.values()];
}

function buildManifestInputs(entries: readonly FactWitnessEntry[]): ManifestInput[] {
  return dedupeWitnessEntries(entries).map(({ fact, mode }) => ({
    kind: 'fact',
    id: fact.ref.id,
    rev: fact.ref.rev,
    accessEpoch: fact.accessEpoch,
    mode,
  }));
}

export async function executeRefreshLivingSlots(
  db: Db,
  scope: GraphEvolutionScope,
  args: Record<string, unknown>,
  _step: number,
): Promise<GraphToolResult<LivingSlotRefreshReceipt>> {
  const retry = { tool: 'refresh_living_slots', args: {} };
  const rawTargets = Array.isArray(args.targets) ? args.targets : [];
  if (!rawTargets.length || rawTargets.length > LIVING_SLOT_TARGET_LIMIT) {
    return graphToolFailure('invalid_args', 'targets 须为 1–8 个待刷新活槽目标。', retry, 'targets');
  }
  const targets: LivingSlotTarget[] = [];
  const seenTargets = new Set<string>();
  for (const raw of rawTargets) {
    if (!isRecord(raw) || !isSourceFactId(raw.id) ||
        !(livingSlotTargetKinds as readonly string[]).includes(String(raw.kind))) {
      return graphToolFailure('invalid_args', '每个活槽目标须包含合法 kind 与 ULID id。', retry, 'targets');
    }
    const target: LivingSlotTarget = { kind: raw.kind as LivingSlotTargetKind, id: factId(raw.id) };
    const k = `${target.kind}:${target.id}`;
    if (!seenTargets.has(k)) {
      seenTargets.add(k);
      targets.push(target);
    }
  }

  const host = studioHost(db, { actor: 'companion' });
  const carePauseId = factId(stableId('care-pause', studioLearner));
  const hooks = createPropagationHooks([]);
  const trackedWitnesses: WorkspaceWitness[] = [];

  const receipt = await host.lockedTx(async tx => {
    await scope.authorize(tx);
    const paused = scope.carePause
      ? await scope.carePause.paused(tx)
      : (await readCarePause(storageRead(tx), carePauseId)).active;
    if (paused) {
      return {
        status: 'skipped' as const,
        reason: 'care_paused' as const,
        refreshed: [],
        skipped: targets.map(t => ({ targetId: t.id, kind: t.kind, reason: 'care_paused' as const })),
        touchedFacts: 0 as const,
        preservedOriginalsAndSticky: true as const,
        truncated: false,
      };
    }
    if (await isScopeTurnOnly(tx, scope.turn)) {
      return {
        status: 'skipped' as const,
        reason: 'turn_only' as const,
        refreshed: [],
        skipped: targets.map(t => ({ targetId: t.id, kind: t.kind, reason: 'turn_only' as const })),
        touchedFacts: 0 as const,
        preservedOriginalsAndSticky: true as const,
        truncated: false,
      };
    }

    const held = await listMemoryHolds(tx);
    const reader = purposeReader(tx, scope.maySend);
    const refreshed: LivingSlotRefreshItem[] = [];
    const skipped: LivingSlotSkippedItem[] = [];
    let anyTruncated = false;

    const settle = async (
      slotType: string, slotKey: string, deriver: string, value: Json, entries: readonly FactWitnessEntry[],
    ) => {
      const deduped = dedupeWitnessEntries(entries);
      const gatherTick = await readLearnerClock(tx);
      const manifest = parseManifest({
        version: 1,
        learner: tx.learner,
        purpose,
        gatherTick,
        inputs: buildManifestInputs(deduped),
      });
      const existing = await readEffectiveDerivation(tx, { slotType, slotKey, requireCurrent: true });
      const wrappedValue = { kind: 'value', value };
      const basisKey = stableId(deriver, slotType, slotKey, JSON.stringify(manifest.inputs), JSON.stringify(value));
      let settledId = existing ? derivationId(existing.id) : derivationId(stableId(basisKey, gatherTick));
      const existingInputs = existing && isRecord(existing.manifest) ? existing.manifest.inputs : undefined;
      const unchanged = existing != null &&
        canonicalJsonString(existing.value) === canonicalJsonString(wrappedValue) &&
        canonicalJsonString(existingInputs) === canonicalJsonString(manifest.inputs);
      if (!unchanged) {
        await tx.withLearnerWrite(async writeTick => {
          settledId = derivationId(stableId(basisKey, writeTick));
          await storeSettledValue(tx, writeTick, {
            kind: 'publish',
            previous: existing ? derivationId(existing.id) : null,
            slotType,
            key: slotKey,
            id: settledId,
            deriver,
            scope: { basis: basisKey, ...(scope.turn ? { turnId: scope.turn } : {}) },
            manifest,
            value: wrappedValue,
          }, hooks);
        });
      }
      for (const entry of deduped) trackedWitnesses.push(toWitness(entry.fact, entry.mode));
      return settledId;
    };

    const failTarget = async (
      target: LivingSlotTarget,
      reason: LivingSlotSkippedItem['reason'],
      slotType: string,
      slotKey: string,
      deriver: string,
    ) => {
      await invalidateSlot(tx, slotType, slotKey, deriver, `living-slot-${reason}`);
      skipped.push({ targetId: target.id, kind: target.kind, reason });
    };

    for (const target of targets) {
      const opened = await readTeachingFact(tx, target.id, scope.maySend, held);
      if (!opened.ok) {
        const [statusRow] = target.kind === 'concept' ? [] : await listFactsStatus(tx, [target.id]);
        const rev = statusRow?.currentRev ?? 1;
        const slotMeta = target.kind === 'concept'
          ? { type: conceptLivingSlotType, key: conceptLivingKey({ id: target.id }), deriver: conceptLivingDeriver }
          : target.kind === 'textbook_page'
            ? {
                type: textbookLivingSlotType,
                key: textbookLivingKey({ id: target.id, rev }),
                deriver: textbookLivingDeriver,
              }
            : { type: questionMetaType, key: questionKey({ id: target.id, rev }), deriver: questionMetaDeriver };
        await failTarget(target, opened.reason, slotMeta.type, slotMeta.key, slotMeta.deriver);
        continue;
      }
      const { fact } = opened;
      const [metaRow] = await readFactsWithRevs(tx, {
        ids: [target.id], purpose, includeAnyLearnerRev: true,
      });
      const sticky = Boolean(metaRow?.sticky);
      const anyLearnerRev = Boolean(metaRow?.anyLearnerRev);

      if (target.kind === 'concept') {
        const slotKey = conceptLivingKey({ id: target.id });
        if (fact.type !== assetType) {
          await failTarget(target, 'not_found', conceptLivingSlotType, slotKey, conceptLivingDeriver);
          continue;
        }
        const targetTracker = createTrackingReader(reader, held);
        let asset;
        let basisWitnesses: FactWitnessEntry[] = [];
        try {
          asset = parseAsset(fact.value);
          if ((asset.kind !== 'concept' && asset.kind !== 'method' && asset.kind !== 'archetype') ||
              asset.merged_into !== null) {
            await failTarget(target, 'basis_stale', conceptLivingSlotType, slotKey, conceptLivingDeriver);
            continue;
          }
          await checkTextbookBasis(targetTracker.read, asset.basis ?? []);
          if (asset.basis?.length) await checkSharedMaterialProvenance(targetTracker.read, asset.basis);
          const clean = await verifyBasisClean(tx, asset.basis, held, scope.maySend);
          if (!clean.ok) {
            await failTarget(target, 'basis_stale', conceptLivingSlotType, slotKey, conceptLivingDeriver);
            continue;
          }
          const extraMats = await collectMaterialWitnesses(tx, targetTracker.collected, scope.maySend, held);
          basisWitnesses = [...targetTracker.collected, ...clean.entries, ...extraMats];
        } catch (error) {
          if (isLivingBasisError(error)) {
            await failTarget(target, 'basis_stale', conceptLivingSlotType, slotKey, conceptLivingDeriver);
            continue;
          }
          throw error;
        }
        const collected = await collectVerifiedEdgesForLivingSlot(tx, target.id, undefined, held, scope.maySend);
        anyTruncated ||= collected.truncated;
        const value: ConceptLivingSlotValue = projectConceptLivingSlot({
          conceptId: target.id,
          conceptRev: fact.ref.rev,
          entityKind: asset.kind,
          sticky,
          edges: collected.edges.map(({ id, edge }) => ({ id, edge })),
          excludedCount: collected.excludedCount,
          truncated: collected.truncated,
        });
        const allFacts: FactWitnessEntry[] = [
          { fact, mode: 'following' },
          ...basisWitnesses,
          ...collected.edges.flatMap(e => [{ fact: e.fact, mode: 'following' as const }, ...e.tracked]),
        ];
        const derivId = await settle(
          conceptLivingSlotType, slotKey, conceptLivingDeriver, value as unknown as Json, allFacts,
        );
        refreshed.push({
          targetId: target.id, kind: target.kind, slotType: conceptLivingSlotType, slotKey,
          derivationId: derivId, sticky, truncated: collected.truncated, excludedCount: collected.excludedCount,
        });
        continue;
      }

      if (target.kind === 'textbook_page') {
        const slotKey = textbookLivingKey({ id: target.id, rev: fact.ref.rev });
        if (fact.type !== textbookPageType) {
          await failTarget(target, 'not_found', textbookLivingSlotType, slotKey, textbookLivingDeriver);
          continue;
        }
        const targetTracker = createTrackingReader(reader, held);
        let page;
        let basisWitnesses: FactWitnessEntry[] = [];
        try {
          page = textbookPageFrom(fact);
          if (page.archived) {
            await failTarget(target, 'basis_stale', textbookLivingSlotType, slotKey, textbookLivingDeriver);
            continue;
          }
          await checkTextbookBasis(targetTracker.read, page.basis ?? []);
          if (page.basis?.length) await checkSharedMaterialProvenance(targetTracker.read, page.basis);
          const clean = await verifyBasisClean(tx, page.basis, held, scope.maySend);
          if (!clean.ok) {
            await failTarget(target, 'basis_stale', textbookLivingSlotType, slotKey, textbookLivingDeriver);
            continue;
          }
          const extraMats = await collectMaterialWitnesses(tx, targetTracker.collected, scope.maySend, held);
          basisWitnesses = [...targetTracker.collected, ...clean.entries, ...extraMats];
        } catch (error) {
          if (isLivingBasisError(error)) {
            await failTarget(target, 'basis_stale', textbookLivingSlotType, slotKey, textbookLivingDeriver);
            continue;
          }
          throw error;
        }
        const collected = await collectVerifiedEdgesForLivingSlot(
          tx, target.id, ['explains', 'maps_to_chapter'], held, scope.maySend,
        );
        anyTruncated ||= collected.truncated;
        const value: TextbookLivingSlotValue = projectTextbookLivingSlot({
          pageId: target.id,
          pageRev: fact.ref.rev,
          sticky,
          learnerAuthored: anyLearnerRev,
          blockIds: new Set(page.blocks.map(b => b.id)),
          edges: collected.edges.map(({ id, edge }) => ({ id, edge })),
          excludedCount: collected.excludedCount,
          truncated: collected.truncated,
        });
        const allFacts: FactWitnessEntry[] = [
          { fact, mode: 'following' },
          ...basisWitnesses,
          ...collected.edges.flatMap(e => [{ fact: e.fact, mode: 'following' as const }, ...e.tracked]),
        ];
        const derivId = await settle(
          textbookLivingSlotType, slotKey, textbookLivingDeriver, value as unknown as Json, allFacts,
        );
        refreshed.push({
          targetId: target.id, kind: target.kind, slotType: textbookLivingSlotType, slotKey,
          derivationId: derivId, sticky, truncated: collected.truncated, excludedCount: collected.excludedCount,
        });
        continue;
      }

      const slotKey = questionKey({ id: target.id, rev: fact.ref.rev });
      if (fact.type !== assetType) {
        await failTarget(target, 'not_found', questionMetaType, slotKey, questionMetaDeriver);
        continue;
      }
      const targetTracker = createTrackingReader(reader, held);
      let qAsset;
      let draftSnapshot: FactSnapshot;
      let draft;
      let basisWitnesses: FactWitnessEntry[] = [];
      try {
        qAsset = questionAsset(fact.value);
        await checkQuestionTeachingSources(targetTracker.read, qAsset);
        const qClean = await verifyBasisClean(tx, qAsset.basis, held, scope.maySend);
        if (!qClean.ok) {
          await failTarget(target, 'basis_stale', questionMetaType, slotKey, questionMetaDeriver);
          continue;
        }
        const openedDraft = await openQuestionMetaDraft(targetTracker.read, fact.ref);
        draftSnapshot = openedDraft.snapshot;
        draft = openedDraft.draft;
        if (draft.basis.length) await checkSharedMaterialProvenance(targetTracker.read, draft.basis);
        const dClean = await verifyBasisClean(tx, draft.basis, held, scope.maySend);
        if (held.has(draftSnapshot.ref.id) || isTurnOnlyFact(draftSnapshot) ||
            isCuriosityIsolated(draftSnapshot) || !dClean.ok) {
          await failTarget(target, 'basis_stale', questionMetaType, slotKey, questionMetaDeriver);
          continue;
        }
        const extraMats = await collectMaterialWitnesses(tx, targetTracker.collected, scope.maySend, held);
        basisWitnesses = [...targetTracker.collected, ...qClean.entries, ...dClean.entries, ...extraMats];
      } catch (error) {
        if (isLivingBasisError(error)) {
          await failTarget(target, 'basis_stale', questionMetaType, slotKey, questionMetaDeriver);
          continue;
        }
        throw error;
      }
      const collected = await collectVerifiedEdgesForLivingSlot(
        tx, target.id, ['targets_concept', 'variant_of', 'instance_of'], held, scope.maySend,
      );
      anyTruncated ||= collected.truncated;
      const linkedConceptIds = [...new Set(
        collected.edges
          .filter(e => e.edge.kind === 'targets_concept' && e.edge.from.sourceUse.id === target.id)
          .map(e => e.edge.to.sourceUse.id),
      )].sort();
      const confirmed = draft.append_metadata ?? { tags: [], solutions: [] };
      const verification = draft.sticky ? 'learner-reviewed' : 'unverified';
      const value = {
        sticky: draft.sticky,
        basis: draft.basis,
        gardening: { status: 'skipped', reason: '已刷新题目可重算活槽，原答与 sticky 草稿原样保留。' },
        tags: confirmed.tags.map(tag => ({ ...tag, verification })),
        solutions: confirmed.solutions.map(sol => ({ ...sol, verification })),
        ...(confirmed.hint_ladder && draft.sticky
          ? { hint_ladder: { ...confirmed.hint_ladder, verification } } : {}),
        proposals: { tags: [], solutions: [] },
        linkedConceptIds,
        excludedCount: collected.excludedCount,
        truncated: collected.truncated,
      };
      const allFacts: FactWitnessEntry[] = [
        { fact, mode: 'following' },
        { fact: draftSnapshot, mode: 'following' },
        ...basisWitnesses,
        ...collected.edges.flatMap(e => [{ fact: e.fact, mode: 'following' as const }, ...e.tracked]),
      ];
      const derivId = await settle(
        questionMetaType, slotKey, questionMetaDeriver, value as unknown as Json, allFacts,
      );
      refreshed.push({
        targetId: target.id, kind: target.kind, slotType: questionMetaType, slotKey,
        derivationId: derivId, sticky: draft.sticky, truncated: collected.truncated,
        excludedCount: collected.excludedCount,
      });
    }

    const status = refreshed.length === 0 ? 'skipped' as const
      : skipped.length === 0 ? 'refreshed' as const : 'partial' as const;
    return {
      status,
      refreshed,
      skipped,
      touchedFacts: 0 as const,
      preservedOriginalsAndSticky: true as const,
      truncated: anyTruncated,
    };
  });

  for (const w of trackedWitnesses) scope.track?.(w);
  return { ok: true, data: receipt };
}

export async function decideGraphEvolutionProposal(
  db: Db,
  proposalId: string,
  action: 'accept' | 'reject',
  body: Record<string, unknown> = {},
) {
  const content = await studioModule('content');
  const relationReview = openRelationReview(db, content);
  return handleUnifiedProposalDecision(
    db,
    {
      canAcceptQuestionChange,
      relationReview,
      textbook: {
        async proposal() {
          throw new RequestError(400, '请使用教材提议审批入口。');
        },
      },
    },
    proposalId,
    action,
    body,
  );
}

export async function undoEdgeWrite(db: Db, edgeId: string, undoToken: string) {
  const content = await studioModule('content');
  return openRelationReview(db, content).undo(edgeId, { undo_token: undoToken });
}

export async function readGraphAdjacency(
  db: Db,
  query: GraphQuery,
  options: {
    readonly maySend?: WorkspaceSourceRecipient;
    readonly edgeHistoryIds?: readonly FactId[];
    readonly historyLimit?: number;
  } = {},
) {
  const maySend = options.maySend ?? (() => true);
  const rowLimit = Math.max(1, Math.min(EDGE_HISTORY_ROW_LIMIT, Math.floor(
    options.historyLimit ?? EDGE_HISTORY_ROW_LIMIT,
  )));
  return studioHost(db).snapshot(async tx => {
    const graph = await readKnowledgeGraph(
      tx,
      query,
      { recipient: 'workspace', maySend },
      (source, fact, hop) => ({
        id: fact.ref.id,
        rev: fact.ref.rev,
        type: fact.type,
        kind: source.kind,
        title: source.title,
        hop,
      }),
    );
    const uniqueHistoryIds = [...new Set(options.edgeHistoryIds ?? [])];
    let historyTruncated = uniqueHistoryIds.length > EDGE_HISTORY_ID_LIMIT;
    const boundedIds = uniqueHistoryIds.slice(0, EDGE_HISTORY_ID_LIMIT);
    const rawHistory = boundedIds.length
      ? await readFactRevHistory(tx, { factIds: boundedIds, order: 'rev_asc', limit: rowLimit + 1 })
      : [];
    if (rawHistory.length > rowLimit) historyTruncated = true;
    const history = rawHistory.length > rowLimit ? rawHistory.slice(0, rowLimit) : rawHistory;
    const truncated = Boolean(graph?.truncated) || historyTruncated;
    return { graph, history, truncated };
  });
}

export async function readLivingSlot(
  db: Db,
  target: LivingSlotTarget & { readonly rev?: Revision },
  options: { readonly maySend?: WorkspaceSourceRecipient } = {},
) {
  const maySend = options.maySend ?? (() => true);
  return studioHost(db).snapshot(async tx => {
    const slotType = target.kind === 'concept' ? conceptLivingSlotType
      : target.kind === 'textbook_page' ? textbookLivingSlotType : questionMetaType;
    let rev = target.rev;
    if (rev === undefined && target.kind !== 'concept') {
      const [statusRow] = await listFactsStatus(tx, [target.id]);
      if (!statusRow || statusRow.retractedRev !== null) return null;
      rev = parseRevision(statusRow.currentRev);
    }
    const slotKey = target.kind === 'concept'
      ? conceptLivingKey({ id: target.id })
      : target.kind === 'textbook_page'
        ? textbookLivingKey({ id: target.id, rev: rev ?? 1 })
        : questionKey({ id: target.id, rev: rev ?? 1 });
    const row = await readEffectiveDerivation(tx, { slotType, slotKey, requireCurrent: true });
    if (!row) return null;
    let manifest: Manifest;
    try {
      manifest = parseManifest(row.manifest);
    } catch {
      return null;
    }
    if (manifest.purpose !== purpose) return null;
    const verdict = await revalidateManifest(tx, manifest, purpose);
    if (verdict.kind !== 'valid' || verdict.freshness !== 'current') return null;
    const manifestFacts = await manifestFactInputs(tx, manifest.inputs);
    if (!manifestFacts.some(f => f.id === target.id)) return null;
    const allIds = [...new Set<FactId>([target.id, ...manifestFacts.map(f => f.id)])];
    try {
      await assertUnburned(tx, 'fact', allIds);
    } catch (error) {
      if (error instanceof LifecycleError) return null;
      throw error;
    }
    const held = await listMemoryHolds(tx);
    if (allIds.some(id => held.has(id))) return null;
    if (await isGraphTargetsRefused(tx, allIds)) return null;
    const reader = purposeReader(tx, maySend);
    for (const id of allIds) {
      const checked = await readTeachingFact(tx, id, maySend, held);
      if (!checked.ok) return null;
    }
    for (const input of manifestFacts) {
      if (input.mode !== 'pinned') continue;
      try {
        const pinned = await reader.fact(input.id, {
          mode: 'pinned', rev: parseRevision(input.rev), requirePurpose: purpose,
        });
        if (isTurnOnlyFact(pinned) || isCuriosityIsolated(pinned)) return null;
      } catch (error) {
        if (isFactUnavailable(error)) return null;
        throw error;
      }
    }
    const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    if (parsed == null) return null;
    return {
      id: row.id,
      slotType,
      slotKey,
      value: isRecord(parsed) && parsed.kind === 'value' ? parsed.value : parsed,
    };
  });
}

export function openGraphEvolutionTools(
  db: Db,
  scope: GraphEvolutionScope,
) {
  return buildGraphEvolutionToolSpecs({
    evolveGraph: (args, step) => executeEvolveGraph(db, scope, args, step),
    refreshLivingSlots: (args, step) => executeRefreshLivingSlots(db, scope, args, step),
  });
}
