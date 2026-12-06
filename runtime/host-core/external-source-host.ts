import type { ConnectorRegistry, ConnectorRoot } from '@mangekyo/executor-connectors';
import type { ExternalSourceReadHostOutcome, ExternalSourceReadInput } from '../../executors/teaching/external-source-read-tool.ts';
import type { WorkFailureCause } from '../../executors/temporal/src/work-failure.ts';
import { sealCandidate, submitCandidate } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { manifestFactInputs } from '../../kernel/src/derivations/revalidate.ts';
import {
  cancelPendingWork, classifyKernelError, commandId, createAuthorizedFactReader, createCommandReadContext,
  createExternalSourceReadFence, createExternalSourceReadPlan, EXTERNAL_SOURCE_DENIAL_LABEL,
  externalSourceDenialOwner, externalSourceResourceKey, ExternalSourceTemporaryError, ExternalSourceUncheckedError,
  ExternalSourceUnconfirmedError, factId, FactNotFoundError, FactReadDeniedError, invalidateDerivationTree,
  isExternalSourceUnconfirmed, isFactUnavailable, LifecycleError, listExternalSourceDenials, listFactsStatus,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type DerivationId, type ExternalSourceAuthority,
  type ExternalSourceBasis, type ExternalSourceCheck, type ExternalSourceGuard, type ExternalSourcePlannedResource,
  type ExternalSourceRecipient, type ExternalSourceResourceAuthority, type ExternalSourceVerifyOptions,
  type FactChange, type FactId, type FactReadOptions, type FactSnapshot, type Json, type JsonObject,
  type LearnerId, type Manifest, type ReadTransaction, type Revision, type Tick,
} from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { blockRoutedWork, cancelWork, readReadyWork, requestCatalogedWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { reconcileRoutedWork } from '../../kernel/src/work/route-recovery.ts';
import {
  changedExternalBlockWork, consumeExternalBlockLink, externalBlockDeriver, externalBlockLinkRequest, externalBlockSlot,
  externalBlockWorkKey, gatherExternalBlock, parseExternalBlockWorkKey, planExternalBlockRecovery, settleExternalBlock,
} from '../../modules/capture/external-block-work.ts';
import {
  ExternalBlockUnavailable, externalBlockRetirementMatchesSlot, openCurrentExternalBlock,
  parseExternalBlockSlotKey, planExternalBlockRetirements, reconstructExternalFactPair,
  type ExternalFactTransitionRow,
} from '../../modules/capture/external-blocks.ts';
import {
  buildExternalInvalidationTarget, buildExternalPresets, checkExternalPresetGrant, externalLearningReader,
  externalRecordPurpose, externalSelectionFromSnapshot, externalSelectionType, filterInvalidatedExternalTargets,
  grantExternalSelectionCommand, planExternalSelectionInvalidation, readExternalSelectionRecord,
  revokeExternalSelectionCommand, selectionChange, selectionGrant, type ExternalInvalidationSourceRow,
  type ExternalReadOptions, type ExternalSelection,
} from '../../modules/capture/external-selection.ts';
import {
  ExternalSelectionUnavailable, ExternalSourceChanged, ExternalSourceUnavailable, externalRefreshHasChanges,
  externalRevisionDiff, externalSourceTarget, openSelectedExternalSource, prepareExternalIngest,
  prepareExternalRefreshInput, prepareExternalRevision, refreshExternalSourceCommand, revokeExternalSourceCommand,
  setExternalPurposeCommand, UnchangedExternalSourceError, externalResourceObservationType,
} from '../../modules/capture/external-source.ts';
import { externalSelectionId } from '../../modules/capture/external-values.ts';
import { clientRequest, RequestError, submittedWatermark } from '../../modules/capture/request.ts';
import { captureSourceCommand, captureSourceType, isExternalSourceData, sourceEnvelope } from '../../modules/capture/source.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { createDefaultConnectorRegistry } from './connectors.ts';
import { registerExternalSourceGuardProvider, type ExternalSourceGuardPort } from './context.ts';
import { externalSourceRecipient } from './endpoint-kit.ts';
import { modelRecipientKey, purposeReader, slotType as teachingSlotType, stableId, storageRead, studioHost, studioLearner } from './identity.ts';
import { externalTeachingRecipients } from './settings.ts';
import { listExternalSourceRevisions } from './studio-reads.ts';

export interface ResolvedExternalResource {
  readonly connectorId: string;
  readonly selectionId: string;
  readonly selectionEpoch: string;
  readonly root: ConnectorRoot;
  readonly resourceId: string;
  readonly remote?: string;
  readonly watermark: string;
  readonly legacyDenialOwnerIds?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface ExternalSourceGuardDeps {
  readonly db: Db;
  readonly registry: ConnectorRegistry;
  readonly isExternalFact?: (fact: FactSnapshot) => boolean;
  readonly resolveResource: (tx: ReadTransaction, fact: FactSnapshot) => Promise<ResolvedExternalResource | undefined>;
  readonly authorizeLocal?: (
    tx: ReadTransaction,
    fact: FactSnapshot,
    resolved: ResolvedExternalResource,
    options: ExternalSourceVerifyOptions,
  ) => Promise<boolean>;
  readonly defaultLearner?: LearnerId;
}

export interface ExternalSourceHost {
  readonly guard: ExternalSourceGuard;
  readonly registry: ConnectorRegistry;
  settings(connectorId: string, hostHeader?: string): Promise<Record<string, unknown>>;
  mutate?(connectorId: string, action: string, input: Record<string, unknown>, id?: string): Promise<unknown>;
  read?(connectorId: string, id: string, view: string | null, send: (data: unknown) => void): Promise<void>;
  verifyResource?(connectorId: string, input: Record<string, unknown>): Promise<unknown>;
  clearConnectorLocal?(connectorId: string, mode: string): Promise<void>;
  readTool?(
    input: ExternalSourceReadInput,
    step: number,
    access: { purpose: string; recipientId: string; maySend: (fact: FactSnapshot) => boolean },
    authorize: (tx: ReadTransaction) => Promise<void>,
  ): Promise<ExternalSourceReadHostOutcome>;
}

type Access = { purpose: string; recipientId: string; maySend: (fact: FactSnapshot) => boolean };
type PlannedExternal = ExternalSourcePlannedResource & ResolvedExternalResource;

let defaultRegistryCache: ConnectorRegistry | undefined;
function defaultRegistry(): ConnectorRegistry {
  if (!defaultRegistryCache) defaultRegistryCache = createDefaultConnectorRegistry();
  return defaultRegistryCache;
}

const stale = () => new RequestError(409, '选源或原件版本已变更，请刷新后重试。');
const isExternalFact = (fact: FactSnapshot) => fact.type === captureSourceType && isExternalSourceData(fact.value);

function sourceConnectorIds(registry: ConnectorRegistry, connectorId?: string): string[] {
  const ids = new Set<string>();
  if (connectorId) ids.add(connectorId);
  for (const c of registry.list()) {
    if (c.descriptor.kind === 'source') ids.add(c.descriptor.id);
  }
  return [...ids];
}

function denialOwners(selectionId: string, since: string, epoch: string, connectorIds: readonly string[]): string[] {
  const owners = new Set<string>();
  const start = Number(since), end = Number(epoch);
  for (let gen = Math.min(start, end); gen <= Math.max(start, end); gen++) {
    const g = String(gen);
    owners.add(externalSourceDenialOwner(selectionId, g));
    for (const cid of connectorIds) {
      owners.add(stableId(`${cid}-access-denial`, selectionId, g));
    }
  }
  return [...owners];
}

async function selectionRecordAt(
  tx: ReadTransaction,
  id: string,
  connectorId?: string,
  registry: ConnectorRegistry = defaultRegistry(),
) {
  const read = storageRead(tx);
  const direct = await readExternalSelectionRecord(read, tx.learner, id, connectorId);
  if (direct) return direct;
  for (const cid of sourceConnectorIds(registry, connectorId)) {
    const found = await readExternalSelectionRecord(read, tx.learner, id, cid);
    if (found) return found;
  }
  return null;
}

const selectionAt = async (tx: ReadTransaction, id: string, connectorId?: string, registry: ConnectorRegistry = defaultRegistry()) =>
  (await selectionRecordAt(tx, id, connectorId, registry))?.selection ?? null;

async function checkDenials(
  tx: ReadTransaction,
  selectionId: string,
  epoch: string,
  resourceId?: string,
  since = epoch,
  connectorId?: string,
  registry: ConnectorRegistry = defaultRegistry(),
) {
  const owners = denialOwners(selectionId, since, epoch, sourceConnectorIds(registry, connectorId));
  const steps = await listExternalSourceDenials(tx, owners);
  if (steps.has('root') || (resourceId && steps.has(resourceId))) {
    throw new RequestError(403, '外部来源已撤回访问权限，请重新确认选源。');
  }
}

function selectedAccess(tx: ReadTransaction, access: Access, requireCurrentSelection = false, registry: ConnectorRegistry = defaultRegistry()) {
  return {
    learner: tx.learner,
    purpose: access.purpose,
    recipientId: access.recipientId,
    selectionRead: storageRead(tx),
    sourceRead: createAuthorizedFactReader(tx, access.purpose, access.maySend),
    async checkSelection(selection: ExternalSelection, source: ReturnType<typeof sourceEnvelope>) {
      if (requireCurrentSelection && selection.selectionEpoch !== source.sourceSelectionEpoch) {
        throw new ExternalSelectionUnavailable();
      }
      const cid = resolveConnectorId(source, selection, registry);
      await checkDenials(tx, selection.id, selection.selectionEpoch, source.externalId, source.sourceSelectionEpoch, cid, registry);
    },
  };
}

export const readStudioExternalSource = (
  tx: ReadTransaction,
  sourceId: FactId,
  options: ExternalReadOptions,
  access: Access,
  registry: ConnectorRegistry = defaultRegistry(),
) => openSelectedExternalSource(selectedAccess(tx, access, false, registry), sourceId, options);

function resolveConnectorId(source: ReturnType<typeof sourceEnvelope>, selection: ExternalSelection | null, registry: ConnectorRegistry): string {
  const candidate = source.connectorId ?? selection?.connectorId;
  if (candidate && registry.get(candidate)) return candidate;
  const first = registry.list().find(c => c.descriptor.kind === 'source');
  return candidate ?? first?.descriptor.id ?? 'external';
}

function mapAuthorityError(status?: ExternalSourceAuthority): Error {
  if (status === undefined) return new ExternalSourceUncheckedError();
  if (status === 'withdrawn') return new FactReadDeniedError('recipient', '外部来源访问权限已撤回。');
  if (status === 'temporary-failure') return new ExternalSourceTemporaryError('外部来源暂时不可用，请稍后重试。');
  return new ExternalSourceUnconfirmedError('未能确认外部来源授权，请稍后重试。');
}

export function createKernelExternalSourceGuard(deps: ExternalSourceGuardDeps): ExternalSourceGuard {
  const checkExternal = deps.isExternalFact ?? isExternalFact;
  const defaultLearner = deps.defaultLearner ?? studioLearner;

  async function persistDenial(learner: LearnerId, resolved: ResolvedExternalResource, stepKey: string): Promise<void> {
    const host = studioHost(deps.db, { learner });
    await host.lockedTx(async tx => {
      const ownerId = externalSourceDenialOwner(resolved.selectionId, resolved.selectionEpoch);
      await recordLocalRead(
        host.boundDb(tx),
        {
          learner,
          ownerKind: 'session',
          ownerId,
          stepKey,
          label: EXTERNAL_SOURCE_DENIAL_LABEL,
          input: { connectorId: resolved.connectorId, selectionId: resolved.selectionId },
        },
        async () => 'denied',
        async () => {},
      );
    });
  }

  async function verifyRemoteResource(
    resolved: ResolvedExternalResource,
    learner: LearnerId,
    signal?: AbortSignal,
    rememberDenial = true,
  ): Promise<ExternalSourceAuthority> {
    const connector = deps.registry.get(resolved.connectorId);
    if (!connector?.confirmResourceAccess) return 'unconfirmed';
    const host = studioHost(deps.db, { learner });
    const expectedGrant = resolved.remote === 'mcp' ? connector.activeGrantId?.('mcp') : undefined;
    if (resolved.remote === 'mcp' && !expectedGrant) return 'unconfirmed';
    const authorize = async () => {
      if (expectedGrant && connector.activeGrantId?.('mcp') !== expectedGrant) {
        throw new RequestError(503, '外部连接凭据已变更。');
      }
      await host.snapshot(async tx => {
        if (resolved.watermark) await assertDeletionWatermark(tx, resolved.watermark);
        const sel = await selectionAt(tx, resolved.selectionId, resolved.connectorId, deps.registry);
        if (!sel?.active || sel.selectionEpoch !== resolved.selectionEpoch) throw stale();
        await checkDenials(tx, resolved.selectionId, resolved.selectionEpoch, resolved.resourceId, resolved.selectionEpoch, resolved.connectorId, deps.registry);
      });
    };
    try {
      if (!connector.confirmResourceAccess) throw new RequestError(501, '该连接器不支持远程核验。');
      const outcome = await connector.confirmResourceAccess({
        ...(resolved.remote ? { remote: resolved.remote } : {}),
        root: resolved.root,
        resourceId: resolved.resourceId,
        authorize,
        ...(signal ? { signal } : {}),
      });
      if (outcome === 'selection-withdrawn' || outcome === 'withdrawn') {
        if (rememberDenial) {
          await persistDenial(learner, resolved, outcome === 'selection-withdrawn' ? 'root' : resolved.resourceId).catch(() => {});
        }
        return 'withdrawn';
      }
      return outcome;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RequestError) return error.status === 403 ? 'withdrawn' : 'unconfirmed';
      if (error instanceof LifecycleError) return 'unconfirmed';
      return 'unconfirmed';
    }
  }

  return {
    isExternalSource: checkExternal,

    async verifyFact(tx, fact, options) {
      if (!checkExternal(fact)) return fact;
      const resolved = await deps.resolveResource(tx, fact);
      if (!resolved) throw new FactReadDeniedError('recipient', '外部来源或选源对当前接收人已不可用。');
      const owners = [...new Set([externalSourceDenialOwner(resolved.selectionId, resolved.selectionEpoch), ...(resolved.legacyDenialOwnerIds ?? [])])];
      const denials = await listExternalSourceDenials(tx, owners);
      if (denials.has('root') || denials.has(resolved.resourceId)) {
        throw new FactReadDeniedError('recipient', '外部来源访问权限已撤回。');
      }
      if (deps.authorizeLocal) {
        const ok = await deps.authorizeLocal(tx, fact, resolved, options);
        if (!ok) throw new FactReadDeniedError('recipient', '外部来源或选源对当前接收人已不可用。');
      }
      if (options.check && (!options.remoteOnly || deps.registry.hasActiveRemote())) {
        await options.check(fact);
      }
      return fact;
    },

    readScope(learner, options = {}) {
      const host = studioHost(deps.db, { learner });
      const readOnly = options.readOnly ?? false;
      const lockedReadOnly = readOnly
        ? <T>(project: (tx: ReadTransaction) => Promise<T>) =>
            host.snapshot(project, { lockLearner: true }).catch(e =>
              Promise.reject(e instanceof Error && 'code' in e && e.code === '40001' ? new RequestError(503, '课堂依据正在更新，请重试。') : e))
        : undefined;
      const planner = createExternalSourceReadPlan<PlannedExternal>(
        (item, signal) => verifyRemoteResource(item, learner, signal, !readOnly),
        mapAuthorityError,
        options.signal,
      );
      const describe = async (tx: ReadTransaction, fact: FactSnapshot): Promise<PlannedExternal | undefined> => {
        if (!checkExternal(fact)) return undefined;
        const resolved = await deps.resolveResource(tx, fact);
        if (!resolved) return undefined;
        return {
          ...resolved,
          key: externalSourceResourceKey(resolved),
          witness: `${fact.ref.id}:${fact.ref.rev}:${fact.accessEpoch}`,
          selectionKey: `${resolved.connectorId}:${resolved.selectionId}:${resolved.selectionEpoch}`,
        };
      };
      return createExternalSourceReadFence(planner, describe, {
        snapshot: host.snapshot,
        locked: host.lockedTx,
        ...(lockedReadOnly ? { lockedReadOnly } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async sendBasis(tx, witnesses, recipient, check, readPurpose = 'teaching') {
      const reader = readPurpose === 'teaching' ? purposeReader(tx, recipient) : createAuthorizedFactReader(tx, readPurpose, recipient);
      const resources: ExternalSourceResourceAuthority[] = [];
      let unconfirmed: ExternalSourceUnconfirmedError | undefined;
      for (const witness of witnesses) {
        if (witness.type !== captureSourceType) continue;
        const fact = await reader.reopen({
          id: factId(witness.id),
          rev: witness.rev,
          accessEpoch: witness.epoch as FactSnapshot['accessEpoch'],
          type: witness.type,
          mode: 'pinned',
        });
        if (!checkExternal(fact)) continue;
        await this.verifyFact(tx, fact, { purpose: readPurpose, recipient, mode: 'pinned' });
        const resolved = await deps.resolveResource(tx, fact);
        if (!resolved) continue;
        if (!check) {
          resources.push({
            connectorId: resolved.connectorId,
            selectionId: resolved.selectionId,
            selectionEpoch: resolved.selectionEpoch,
            resourceId: resolved.resourceId,
            watermark: resolved.watermark,
            metadata: { root: { kind: resolved.root.kind, id: resolved.root.id }, ...(resolved.remote ? { remote: resolved.remote } : {}) },
          });
        } else {
          try { await check(fact); }
          catch (error) {
            if (isExternalSourceUnconfirmed(error)) unconfirmed = error as ExternalSourceUnconfirmedError;
            else throw error;
          }
        }
      }
      if (unconfirmed) throw unconfirmed;
      return resources;
    },

    async confirmDispatch(resources, learner = defaultLearner) {
      const unique = new Map(resources.map(r => [externalSourceResourceKey(r), r]));
      const host = studioHost(deps.db, { learner });
      const currentWatermark = await host.snapshot(tx => deletionWatermark(tx));
      for (const item of unique.values()) {
        if (item.watermark && item.watermark !== currentWatermark) {
          throw new ExternalSourceUnconfirmedError('删除水位已更新，需重新核验外部来源。');
        }
        const root = item.metadata?.root as ConnectorRoot | undefined;
        if (!root) throw new ExternalSourceUnconfirmedError('缺少外部来源根元数据，无法核验。');
        const remote = typeof item.metadata?.remote === 'string' ? item.metadata.remote : undefined;
        const outcome = await verifyRemoteResource({ ...item, root, ...(remote ? { remote } : {}) }, learner, undefined, true);
        if (outcome !== 'authorized') throw mapAuthorityError(outcome);
      }
    },

    hasRemote() {
      return deps.registry.hasActiveRemote();
    },
  };
}

export async function checkStudioExternalFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  purpose: string,
  recipient: ExternalSourceRecipient | 'learner',
  reopen?: (fact: FactSnapshot) => Promise<FactSnapshot>,
) {
  if (!isExternalFact(fact)) return;
  if (reopen) return reopen(fact);
  try {
    return await readStudioExternalSource(
      tx,
      fact.ref.id,
      { mode: 'pinned', rev: fact.ref.rev },
      recipient === 'learner'
        ? { purpose, recipientId: tx.learner, maySend: () => true }
        : { purpose, recipientId: recipient.recipientId ?? '', maySend: recipient },
    );
  } catch {
    throw new FactReadDeniedError('recipient', '外部来源或选源对当前接收人已不可用。');
  }
}

export function hasRemoteExternalSource(registry: ConnectorRegistry = defaultRegistry()): boolean {
  return registry.hasActiveRemote();
}

export async function verifyExternalSourceFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  use: string,
  check?: ExternalSourceCheck,
  remoteOnly = false,
  recipient: ExternalSourceRecipient | 'learner' = 'learner',
  registry: ConnectorRegistry = defaultRegistry(),
) {
  if (!isExternalFact(fact)) return fact;
  const authorized = await checkStudioExternalFact(tx, fact, use, recipient);
  if (authorized && check && (!remoteOnly || registry.hasActiveRemote())) await check(authorized);
  return authorized ?? fact;
}

export function createExternalSourceReader<
  Base extends ReturnType<typeof createAuthorizedFactReader> = ReturnType<typeof createAuthorizedFactReader>,
>(
  tx: ReadTransaction,
  options: {
    purpose: string;
    recipient?: ExternalSourceRecipient | 'learner';
    check?: ExternalSourceCheck;
    remoteOnly?: boolean;
    base?: Base;
    track?: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
    registry?: ConnectorRegistry;
  },
) {
  const { purpose: use, recipient = 'learner', check, remoteOnly = false, track, registry } = options;
  const reader = options.base ?? createAuthorizedFactReader(tx, use, recipient === 'learner' ? () => true : recipient);
  const gate = async (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
    await verifyExternalSourceFact(tx, fact, use, check, remoteOnly, recipient, registry);
    track?.(fact, mode);
    return fact;
  };
  return {
    ...createCommandReadContext(tx, use),
    ...(reader as Base),
    fact: async <Value = Json>(id: FactId, opts: FactReadOptions) => gate(await reader.fact(id, opts), opts.mode) as Promise<FactSnapshot<Value>>,
    reopen: async (witness: Parameters<typeof reader.reopen>[0]) => gate(await reader.reopen(witness), witness.mode),
  };
}

export async function savedExternalSourceWitnesses(tx: ReadTransaction, inputs: Manifest['inputs']): Promise<ExternalSourceBasis[]> {
  const facts = await manifestFactInputs(tx, inputs);
  if (!facts.length) return [];
  const { rows } = await listExternalSourceRevisions(tx, captureSourceType, facts.map(i => i.id));
  const ids = new Set(rows.map(r => `${r.id}:${r.rev}`));
  return facts
    .filter(f => ids.has(`${f.id}:${f.rev}`))
    .map(f => ({ id: f.id, rev: f.rev, epoch: f.accessEpoch, type: captureSourceType }));
}

export function createStudioExternalSourceGuard(db: Db, registry: ConnectorRegistry = defaultRegistry()): ExternalSourceGuard & ExternalSourceGuardPort {
  const kernelGuard = createKernelExternalSourceGuard({
    db,
    registry,
    isExternalFact,
    async resolveResource(tx, fact) {
      const source = sourceEnvelope(fact.value);
      if (!isExternalSourceData(source) || !source.sourceSelectionId || !source.externalId) return undefined;
      const selection = await selectionAt(tx, source.sourceSelectionId, source.connectorId, registry);
      if (!selection) return undefined;
      const connectorId = resolveConnectorId(source, selection, registry);
      const since = source.sourceSelectionEpoch ?? selection.selectionEpoch;
      const legacyDenialOwnerIds = denialOwners(selection.id, since, selection.selectionEpoch, sourceConnectorIds(registry, connectorId));
      return {
        connectorId,
        selectionId: selection.id,
        selectionEpoch: selection.selectionEpoch,
        root: selection.root,
        resourceId: source.externalId,
        legacyDenialOwnerIds,
        ...(selection.remote ? { remote: selection.remote } : {}),
        watermark: await deletionWatermark(tx),
      };
    },
    async authorizeLocal(tx, fact, _resolved, options) {
      try {
        await readStudioExternalSource(
          tx,
          fact.ref.id,
          { mode: 'pinned', rev: fact.ref.rev },
          options.recipient === 'learner'
            ? { purpose: options.purpose, recipientId: tx.learner, maySend: () => true }
            : { purpose: options.purpose, recipientId: options.recipient.recipientId ?? '', maySend: options.recipient },
          registry,
        );
        return true;
      } catch {
        return false;
      }
    },
  });

  return {
    ...kernelGuard,
    recipientOf: externalSourceRecipient,
    checkFact: checkStudioExternalFact,
    verifyFact: ((...args: unknown[]) => {
      if (typeof args[2] === 'string') {
        const [tx, fact, use, check, remoteOnly, recipient] = args as [
          ReadTransaction, FactSnapshot, string, ExternalSourceCheck | undefined, boolean | undefined, ExternalSourceRecipient | 'learner' | undefined,
        ];
        return verifyExternalSourceFact(tx, fact, use, check, remoteOnly, recipient, registry);
      }
      const [tx, fact, options] = args as [ReadTransaction, FactSnapshot, ExternalSourceVerifyOptions];
      return kernelGuard.verifyFact(tx, fact, options);
    }) as ExternalSourceGuard['verifyFact'] & ExternalSourceGuardPort['verifyFact'],
    isUnconfirmedError: isExternalSourceUnconfirmed,
    isTemporaryFailure: error => error instanceof ExternalSourceTemporaryError,
    isUncheckedError: error => error instanceof ExternalSourceUncheckedError,
  };
}

export const externalSourceReadScope = (db: Db, learner: LearnerId, options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal }) =>
  createStudioExternalSourceGuard(db).readScope(learner, options);

export const confirmExternalSourceRead = <T>(
  db: Db,
  learner: LearnerId,
  read: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>,
  publish?: (tx: DbTransaction, check: ExternalSourceCheck) => Promise<T>,
) => {
  const scope = externalSourceReadScope(db, learner);
  return publish ? scope.read(read, publish) : scope.read(read);
};

export const confirmExternalSourceDispatch = (db: Db, resources: readonly ExternalSourceResourceAuthority[], learner: LearnerId = studioLearner) =>
  createStudioExternalSourceGuard(db).confirmDispatch(resources, learner);

export async function externalSourceSendBasis(
  tx: ReadTransaction,
  witnesses: Iterable<ExternalSourceBasis>,
  recipient: ExternalSourceRecipient,
  check?: ExternalSourceCheck,
  readPurpose = 'teaching',
) {
  const resources: ExternalSourceResourceAuthority[] = [];
  let unconfirmed: ExternalSourceUnconfirmedError | undefined;
  const registry = defaultRegistry();
  for (const witness of witnesses) {
    if (witness.type !== captureSourceType) continue;
    const reader = readPurpose === 'teaching' ? purposeReader(tx, recipient) : createAuthorizedFactReader(tx, readPurpose, recipient);
    const fact = await reader.reopen({
      id: factId(witness.id),
      rev: witness.rev,
      accessEpoch: witness.epoch as FactSnapshot['accessEpoch'],
      type: witness.type,
      mode: 'pinned',
    });
    if (!(await checkStudioExternalFact(tx, fact, readPurpose, recipient))) continue;
    if (!check) {
      const source = sourceEnvelope(fact.value);
      const selection = await selectionAt(tx, source.sourceSelectionId!);
      if (!selection) continue;
      resources.push({
        connectorId: resolveConnectorId(source, selection, registry),
        selectionId: selection.id,
        selectionEpoch: selection.selectionEpoch,
        resourceId: source.externalId!,
        watermark: await deletionWatermark(tx),
        metadata: { root: selection.root, ...(selection.remote ? { remote: selection.remote } : {}) },
      });
    } else {
      try { await check(fact); }
      catch (error) {
        if (isExternalSourceUnconfirmed(error)) unconfirmed = error as ExternalSourceUnconfirmedError;
        else throw error;
      }
    }
  }
  if (unconfirmed) throw unconfirmed;
  return resources;
}

registerExternalSourceGuardProvider({
  forDb: db => createStudioExternalSourceGuard(db),
  sendBasis: externalSourceSendBasis,
  recipientOf: externalSourceRecipient,
  checkFact: checkStudioExternalFact,
  verifyFact: verifyExternalSourceFact,
  isUnconfirmedError: isExternalSourceUnconfirmed,
  isTemporaryFailure: error => error instanceof ExternalSourceTemporaryError,
  isUncheckedError: error => error instanceof ExternalSourceUncheckedError,
});

// --- Change Retirement & Background External Block Work ---

const liveDerivationSql = `NOT d.is_shadow AND d.invalidated_tick IS NULL AND (d.lifecycle='candidate' OR (d.lifecycle IN ('effective','superseded') AND d.effective_tick IS NOT NULL))`;
const turnJoinSql = (alias: string) => `LEFT JOIN facts tf ON tf.learner_id=${alias}.learner_id AND tf.id=${alias}.slot_key AND ${alias}.slot_type=$4 AND tf.type='activity.studyTurn'
  LEFT JOIN fact_revs tr ON (tr.learner_id,tr.fact_id,tr.rev)=(tf.learner_id,tf.id,tf.current_rev)`;

const turnModelRecipient = (data: unknown) => {
  if (!data || typeof data !== 'object') return undefined;
  const turn = data as Record<string, unknown>;
  return typeof turn.providerId === 'string' && typeof turn.baseUrl === 'string' && typeof turn.protocol === 'string' &&
    typeof turn.model === 'string' && typeof turn.workspaceRevision === 'string'
    ? modelRecipientKey(turn.providerId, turn.baseUrl, turn.protocol, turn.model, turn.workspaceRevision) : undefined;
};

async function readFactTransition(tx: ReadTransaction, change: FactChange) {
  if (change.ref.rev <= 1) return null;
  const { rows } = await tx.query<ExternalFactTransitionRow>(
    `SELECT f.type, f.access_epoch::text AS "accessEpoch", r.rev, r.kind, r.purpose, r.data
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.learner_id=$1 AND f.id=$2 AND r.rev IN ($3,$4) ORDER BY r.rev`,
    [tx.learner, change.ref.id, change.ref.rev - 1, change.ref.rev],
  );
  return reconstructExternalFactPair(tx.learner, change.ref.id, change.kind, rows);
}

export async function retireExternalChanges(tx: DbTransaction, tick: Tick, changes: readonly FactChange[]) {
  type LiveRow = { id: string; slotType: string; slotKey: string; scopeKeys?: unknown; slotScopeKeys?: unknown; manifest?: unknown; turnData?: unknown };
  const toTarget = (row: LiveRow) => buildExternalInvalidationTarget(row, {
    blockSlotType: externalBlockSlot,
    blockSourceId: row.slotType === externalBlockSlot ? parseExternalBlockSlotKey(row.slotKey)?.id : undefined,
    fallbackRecipientId: row.slotType === teachingSlotType ? turnModelRecipient(row.turnData) : undefined,
  });
  for (const change of changes) {
    if ((change.factType === externalSelectionType || change.factType.endsWith('Selection')) && change.kind === 'correct') {
      const pair = await readFactTransition(tx, change);
      if (!pair) continue;
      const invalidation = planExternalSelectionInvalidation(externalSelectionFromSnapshot(pair.previous), externalSelectionFromSnapshot(pair.current));
      if (!invalidation.retracted.length) continue;
      const { rows: sourceRows } = await tx.query<ExternalInvalidationSourceRow>(
        `SELECT f.id, r.data->>'sourceSelectionId' AS "sourceSelectionId", r.data->>'sourceSelectionEpoch' AS "sourceSelectionEpoch", r.data->>'externalId' AS "externalId"
         FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
         WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND (r.data ? 'sourceSelectionId' OR r.data ? 'connectorId') AND r.data->>'sourceSelectionId'=$3`,
        [tx.learner, captureSourceType, invalidation.selectionId],
      );
      if (!sourceRows.length) continue;
      const sourceIds = sourceRows.map(r => r.id);
      const { rows: derivs } = await tx.query<LiveRow>(
        `SELECT d.id, d.slot_type AS "slotType", d.slot_key AS "slotKey", d.scope_keys AS "scopeKeys", s.scope_keys AS "slotScopeKeys", d.manifest, tr.data AS "turnData"
         FROM derivations d LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(d.learner_id,d.slot_type,d.slot_key) ${turnJoinSql('d')}
         WHERE d.learner_id=$1 AND ${liveDerivationSql}
           AND ((CASE WHEN d.slot_type=$3 THEN (d.slot_key::jsonb)->>'id' END)=ANY($2::text[])
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(d.manifest->'inputs') entry WHERE entry->>'kind'='fact' AND entry->>'id'=ANY($2::text[])))`,
        [tx.learner, sourceIds, externalBlockSlot, teachingSlotType],
      );
      const invalidDerivIds = filterInvalidatedExternalTargets(invalidation, sourceRows, derivs.map(toTarget)).map(h => h.id as DerivationId);
      if (invalidDerivIds.length) await invalidateDerivationTree(tx, tick, invalidDerivIds, 'external-selection-invalidated');
      const { rows: pending } = await tx.query<LiveRow>(
        `SELECT w.id, w.slot_type AS "slotType", w.slot_key AS "slotKey", s.scope_keys AS "scopeKeys", w.gather_manifest AS manifest, tr.data AS "turnData"
         FROM work w JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(w.learner_id,w.slot_type,w.slot_key) ${turnJoinSql('w')}
         WHERE w.learner_id=$1 AND (w.state IN ('ready','waiting') OR (w.slot_type=$3 AND w.state='blocked'))
           AND ((CASE WHEN w.slot_type=$3 THEN (w.slot_key::jsonb)->>'id' END)=ANY($2::text[])
             OR (w.gather_manifest IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_array_elements(w.gather_manifest->'inputs') entry WHERE entry->>'kind'='fact' AND entry->>'id'=ANY($2::text[]))))`,
        [tx.learner, sourceIds, externalBlockSlot, teachingSlotType],
      );
      const cancelRows = filterInvalidatedExternalTargets(invalidation, sourceRows, pending.map(toTarget));
      if (cancelRows.length) await cancelPendingWork(tx, tick, cancelRows, 'external-selection-invalidated', { includeBlockedSlotTypes: [externalBlockSlot] });
    } else if (change.factType === captureSourceType && (change.kind === 'revise' || change.kind === 'set_purpose' || change.kind === 'retract')) {
      const pair = await readFactTransition(tx, change);
      if (!pair) continue;
      const { retire } = planExternalBlockRetirements(pair.previous, pair.current);
      if (!retire.length) continue;
      const { rows: derivs } = await tx.query<{ id: string; slotKey: string; manifest: unknown }>(
        `SELECT d.id, d.slot_key AS "slotKey", d.manifest FROM derivations d
         WHERE d.learner_id=$1 AND d.slot_type=$2 AND ${liveDerivationSql} AND (CASE WHEN d.slot_type=$2 THEN (d.slot_key::jsonb)->>'id' END)=$3`,
        [tx.learner, externalBlockSlot, change.ref.id],
      );
      const retiredDerivIds = derivs
        .filter(row => externalBlockRetirementMatchesSlot(retire, row.slotKey, externalRecordPurpose(row.manifest)))
        .map(row => row.id as DerivationId);
      if (retiredDerivIds.length) await invalidateDerivationTree(tx, tick, retiredDerivIds, 'external-block-retired');
      const { rows: pending } = await tx.query<{ id: string; slotType: string; slotKey: string; scopeKeys: unknown; manifest: unknown }>(
        `SELECT w.id, w.slot_type AS "slotType", w.slot_key AS "slotKey", s.scope_keys AS "scopeKeys", w.gather_manifest AS manifest
         FROM work w JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(w.learner_id,w.slot_type,w.slot_key)
         WHERE w.learner_id=$1 AND w.slot_type=$2 AND w.state IN ('ready','waiting','blocked') AND (CASE WHEN w.slot_type=$2 THEN (w.slot_key::jsonb)->>'id' END)=$3`,
        [tx.learner, externalBlockSlot, change.ref.id],
      );
      const retiredPending = pending.filter(row => externalBlockRetirementMatchesSlot(retire, row.slotKey, externalRecordPurpose(row.manifest, row.scopeKeys)));
      if (retiredPending.length) await cancelPendingWork(tx, tick, retiredPending, 'external-block-retired', { includeBlockedSlotTypes: [externalBlockSlot] });
    }
  }
}

const blockPolicy = { slot: { type: externalBlockSlot }, deriver: externalBlockDeriver, purpose: externalLearningReader.purpose };
const blockRecovery = { slotType: externalBlockSlot, deriver: externalBlockDeriver, code: 'external-remote-unconfirmed', migrateDefaultLane: true };
const blockScopeKeys = JSON.stringify({ purpose: blockPolicy.purpose, recipientId: externalLearningReader.id });
const blockWithdrawn = (e: unknown) =>
  !isExternalSourceUnconfirmed(e) &&
  (e instanceof ExternalBlockUnavailable || e instanceof ExternalSelectionUnavailable || isFactUnavailable(e) || (e instanceof RequestError && e.status === 403));

function createExternalHooks(afterFactsChanged?: CommandHooks['onFactsChanged']) {
  return createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await retireExternalChanges(tx, tick, changes);
      for await (const basis of changedExternalBlockWork(storageRead(tx), blockPolicy.purpose, changes)) {
        await requestCatalogedWork(tx, tick, { slotType: externalBlockSlot, slotKey: externalBlockWorkKey(basis), deriver: externalBlockDeriver }, blockScopeKeys, { pendingState: 'routed_pending' });
      }
      await afterFactsChanged?.(tx, tick, changes);
    },
  });
}

export async function executeExternalBlockWork(db: Db, ref: WorkRef, terminal: boolean, cause?: WorkFailureCause) {
  const host = studioHost(db);
  const blockAccess = (tx: ReadTransaction) => selectedAccess(tx, { purpose: externalLearningReader.purpose, recipientId: externalLearningReader.id, maySend: () => true }, true);
  const exhaust = (bound: Db, remote: boolean) =>
    blockRoutedWork(bound, ref, remote ? blockRecovery.code : 'external-execution-exhausted', remote ? '暂时无法确认外部来源。' : '外部块处理重试已耗尽。');
  await externalSourceReadScope(db, studioLearner).publishAfterChecks(async (tx, check) => {
    const work = await readReadyWork(tx, ref);
    if (!work || work.slotType !== externalBlockSlot || work.deriver !== externalBlockDeriver) return;
    try {
      await openCurrentExternalBlock(blockAccess(tx), parseExternalBlockWorkKey(work.slotKey), check);
      return work;
    } catch (error) {
      const bound = host.boundDb(tx);
      if (blockWithdrawn(error)) await cancelWork(bound, ref);
      else if (terminal && isExternalSourceUnconfirmed(error)) await exhaust(bound, cause === 'remote-unavailable' && error instanceof ExternalSourceTemporaryError);
      else throw error;
      return;
    }
  }, async (tx, work) => {
    if (!work) return;
    const bound = host.boundDb(tx);
    if (terminal) { await exhaust(bound, cause === 'remote-unavailable'); return; }
    const input = await gatherSnapshot(bound, { learner: tx.learner, purpose: blockPolicy.purpose }, ctx => gatherExternalBlock(ctx, work.slotKey));
    const sealed = await sealCandidate(bound, ref, blockPolicy, input);
    if (sealed.kind === 'sealed') {
      const slice = sealed.plan.data as Awaited<ReturnType<typeof gatherExternalBlock>>['data'];
      try {
        const req = externalBlockLinkRequest(slice.basis);
        const links = await consumeExternalBlockLink(req, blockAccess(tx), async ({ text }) => {
          const needle = text.normalize('NFKC').toLowerCase();
          const { rows } = await tx.query<{ id: string; rev: number; access_epoch: string; title: string | null; canonical: string | null }>(
            `SELECT f.id, f.current_rev AS rev, f.access_epoch::text AS access_epoch,
                    r.data->>'title' AS title, r.data->>'canonicalName' AS canonical
             FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
             WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL
               AND f.purpose && ARRAY['teaching','background-research','all'] AND r.data->>'kind'='concept'
             ORDER BY f.created_tick DESC LIMIT 128`,
            [tx.learner],
          );
          const matched: { target: { id: FactId; rev: Revision; accessEpoch: Tick }; confidence: number }[] = [];
          for (const row of rows) {
            const label = (row.canonical || row.title || '').normalize('NFKC').trim().toLowerCase();
            if (label.length >= 2 && needle.includes(label)) {
              matched.push({ target: { id: factId(row.id), rev: row.rev as Revision, accessEpoch: row.access_epoch as Tick }, confidence: 0.78 });
              if (matched.length >= 16) break;
            }
          }
          return matched;
        });
        const settled = settleExternalBlock(slice, [{ request: req, state: 'done', result: links as unknown as Json }]);
        const outcome = settled.kind === 'value'
          ? { kind: 'value' as const, value: settled.value as unknown as Json }
          : { kind: 'failed' as const, reason: settled.reason };
        await submitCandidate(bound, ref, blockPolicy, sealed.id, outcome, createExternalHooks());
      } catch (error) {
        const reason = error instanceof Error ? error.message : '外部块解析失败。';
        await submitCandidate(bound, ref, blockPolicy, sealed.id, { kind: 'failed', reason }, createExternalHooks());
      }
    }
  });
}

// --- Full Generic Studio ExternalSourceHost ---

export function createExternalSourceHost(deps: ExternalSourceGuardDeps & Partial<Omit<ExternalSourceHost, 'guard' | 'registry'>>): ExternalSourceHost {
  const guard = createKernelExternalSourceGuard(deps);
  return {
    guard,
    registry: deps.registry,
    async settings(connectorId: string, hostHeader?: string) {
      if (deps.settings) return deps.settings(connectorId, hostHeader);
      const connector = deps.registry.require(connectorId);
      const status = await connector.getAuthStatus(hostHeader);
      return { descriptor: connector.descriptor, status };
    },
    ...(deps.mutate ? { mutate: deps.mutate } : {}),
    ...(deps.read ? { read: deps.read } : {}),
    ...(deps.verifyResource ? { verifyResource: deps.verifyResource } : {}),
    ...(deps.clearConnectorLocal ? { clearConnectorLocal: deps.clearConnectorLocal } : {}),
    ...(deps.readTool ? { readTool: deps.readTool } : {}),
  };
}

export function openStudioExternalSourceHost(
  db: Db,
  captureModule: LoadedModule,
  options: { readonly registry?: ConnectorRegistry; readonly afterFactsChanged?: CommandHooks['onFactsChanged'] } = {},
): ExternalSourceHost {
  const registry = options.registry ?? defaultRegistry();
  const guard = createStudioExternalSourceGuard(db, registry);
  const host = studioHost(db);
  const hooks = createExternalHooks(options.afterFactsChanged);
  const ownerAccess: Access = { purpose: 'storage', recipientId: studioLearner, maySend: () => true };
  const availablePresets = async () => buildExternalPresets(await externalTeachingRecipients());
  const parseSettings = <T>(run: () => T) => {
    try { return run(); }
    catch (error) { throw new RequestError(400, error instanceof Error ? error.message : '外部选源配置无效。'); }
  };

  const externalSelectionDecl = captureModule.facts.get(externalSelectionType);
  const selectionFacts = new Map(captureModule.facts);
  if (externalSelectionDecl) {
    for (const cid of sourceConnectorIds(registry)) {
      const legacyType = `capture.${cid}Selection`;
      if (!selectionFacts.has(legacyType)) selectionFacts.set(legacyType, externalSelectionDecl);
    }
  }
  const hostCaptureModule: LoadedModule =
    selectionFacts.size === captureModule.facts.size ? captureModule : { ...captureModule, facts: selectionFacts };
  const moduleForSelectionType = (factType?: string): LoadedModule => {
    if (!factType || selectionFacts.has(factType) || !externalSelectionDecl || !/^capture\.[a-z0-9_-]+Selection$/i.test(factType)) {
      return hostCaptureModule;
    }
    const facts = new Map(selectionFacts);
    facts.set(factType, externalSelectionDecl);
    return { ...hostCaptureModule, facts };
  };

  const runCmd = (
    tx: DbTransaction,
    input: { type: string; id: CommandId; input: Json; actor?: 'learner' | 'companion' },
    watermark: string,
    legacySelectionType?: string,
  ) =>
    host.boundHandler([moduleForSelectionType(legacySelectionType)], hooks, tx)({ purpose: 'storage', ...input, deletionWatermark: watermark });

  const openFollowing = (tx: ReadTransaction, id: FactId, access: Access) =>
    readStudioExternalSource(tx, id, { mode: 'following' }, access);

  async function live(tx: ReadTransaction, selectionId: string, epoch: string, watermark: string, resourceId?: string, connectorId?: string) {
    await assertDeletionWatermark(tx, watermark);
    const selection = await selectionAt(tx, selectionId, connectorId, registry);
    if (!selection?.active || selection.selectionEpoch !== epoch) throw stale();
    await checkDenials(tx, selectionId, epoch, resourceId, epoch, connectorId ?? selection.connectorId, registry);
    return selection;
  }

  async function migrateLegacySelectionType(_tx: DbTransaction, _rowId: FactId, _factType: string) {
    // facts.type is immutable; legacy capture.<connectorId>Selection rows stay intact and are handled via read/command compatibility.
  }

  async function externalSourcesFor(tx: ReadTransaction, selection: ExternalSelection, allGenerations = false) {
    const { rows } = await tx.query<{ id: string; rev: number; pageId: string; lastEditedTime: string }>(
      `WITH current AS (
        SELECT f.id,f.type,r.rev,r.data FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
        WHERE f.learner_id=$1 AND f.type IN ($2,$6) AND f.retracted_rev IS NULL)
       SELECT s.id,s.rev,s.data->>'externalId' AS "pageId",greatest(s.data->>'occurredAt',m.data->>'lastEditedTime') AS "lastEditedTime"
       FROM current s LEFT JOIN current m ON m.type=$6 AND m.data->>'sourceId'=s.id AND m.data->>'selectionEpoch'=s.data->>'sourceSelectionEpoch'
       WHERE s.type=$2 AND s.data->>'sourceSelectionId'=$3 AND ($5 OR s.data->>'sourceSelectionEpoch'=$4)
         AND (s.data ? 'sourceSelectionId' OR s.data ? 'connectorId')
       ORDER BY "lastEditedTime" DESC,"pageId" DESC`,
      [tx.learner, captureSourceType, selection.id, selection.selectionEpoch, allGenerations, externalResourceObservationType],
    );
    return rows;
  }

  async function recordReceipt(tx: DbTransaction, requestId: string, input: Json, run: () => Promise<string>, authorize: () => Promise<void>) {
    return recordLocalRead(host.boundDb(tx), { learner: studioLearner, ownerKind: 'session', ownerId: stableId('external-source-requests'), stepKey: requestId, label: 'external-source-request', input }, run, authorize);
  }

  async function sync(connectorId: string, requestId: string, selectionId: string, epoch: string, watermark: string) {
    const connector = registry.require(connectorId);
    const { selection, existing, cursor } = await host.snapshot(async tx => {
      const sel = await live(tx, selectionId, epoch, watermark);
      if (sel.remote === 'mcp') throw new RequestError(400, 'MCP 模式仅支持按页核实。');
      const rows = await externalSourcesFor(tx, sel);
      const latest = rows[0] ? { resourceId: rows[0].pageId, lastEditedTime: rows[0].lastEditedTime } : undefined;
      return { selection: sel, existing: new Map(rows.map(r => [r.pageId, factId(r.id)])), cursor: latest };
    });
    if (!connector.fetchSelectionResources) throw new RequestError(501, '该连接器不支持来源同步。');
    const fetched = await connector.fetchSelectionResources({
      ...(selection.remote ? { remote: selection.remote } : {}),
      root: selection.root,
      ...(cursor ? { since: cursor } : {}),
      authorize: () => host.snapshot(tx => live(tx, selectionId, epoch, watermark)),
    });
    const now = new Date().toISOString();
    const prepared = await Promise.all(fetched.map(item => prepareExternalIngest(selection, item, now, connectorId)));
    const blockAccess = (tx: ReadTransaction) => selectedAccess(tx, { purpose: externalLearningReader.purpose, recipientId: externalLearningReader.id, maySend: () => true }, true);
    return host.lockedTx(async tx => {
      await live(tx, selectionId, epoch, watermark);
      const refs: { id: string; rev: number }[] = [];
      for (const item of prepared) {
        const fact = existing.has(item.envelope.externalId) ? await openFollowing(tx, item.id, ownerAccess).catch(() => null) : null;
        if (!fact) {
          const saved = await runCmd(tx, { type: captureSourceCommand, id: commandId(stableId('external-sync-row', requestId, item.id)), input: item as unknown as Json }, watermark);
          refs.push({ id: item.id, rev: saved.wrote[0]?.rev ?? 1 });
          continue;
        }
        const refresh = await prepareExternalRefreshInput(
          { id: item.id, expectedRev: fact.ref.rev, accessEpoch: fact.accessEpoch, selectionId },
          sourceEnvelope(fact.value),
          item.envelope,
        );
        const saved = await runCmd(tx, { type: refreshExternalSourceCommand, id: commandId(stableId('external-sync-row', requestId, item.id)), input: refresh as unknown as Json }, watermark)
          .catch(e => Promise.reject(e instanceof Error && e.message.includes('已过时') ? stale() : e));
        refs.push({ id: item.id, rev: saved.wrote.find(r => r.id === item.id)?.rev ?? fact.ref.rev });
      }
      await reconcileRoutedWork(tx, blockRecovery, planExternalBlockRecovery(blockAccess(tx), new Set(refs.map(r => factId(r.id))), blockWithdrawn));
      return { selectionId, epoch, sources: refs };
    });
  }

  return {
    guard,
    registry,

    async settings(connectorId, hostHeader) {
      const connector = registry.require(connectorId);
      const authStatus = await connector.getAuthStatus(hostHeader);
      const presets = await availablePresets();
      const snapshot = await host.snapshot(async tx => {
        const wm = await deletionWatermark(tx);
        const { rows } = await tx.query<{ id: string }>(
          `SELECT id FROM facts WHERE learner_id=$1 AND (type=$2 OR type LIKE 'capture.%Selection') AND retracted_rev IS NULL ORDER BY changed_tick DESC`,
          [tx.learner, externalSelectionType],
        );
        const selections = [];
        for (const row of rows) {
          const snap = await storageRead(tx).fact(factId(row.id), { mode: 'following' }).catch(() => null);
          if (!snap) continue;
          const sel = externalSelectionFromSnapshot(snap);
          if (sel.connectorId && sel.connectorId !== connectorId) continue;
          const visibleSources: { id: string; rev: number; accessEpoch: string; purpose: string[]; pageId: string; lastEditedTime: string }[] = [];
          if (sel.active) {
            const sources = await externalSourcesFor(tx, sel);
            for (const s of sources) {
              const fact = await openFollowing(tx, factId(s.id), ownerAccess).catch(() => null);
              if (!fact) continue;
              visibleSources.push({
                id: fact.ref.id,
                rev: fact.ref.rev,
                accessEpoch: fact.accessEpoch,
                purpose: [...fact.purpose],
                pageId: s.pageId,
                lastEditedTime: s.lastEditedTime,
              });
            }
          }
          selections.push({
            selectionId: sel.id,
            epoch: sel.selectionEpoch,
            active: sel.active,
            label: sel.root.id,
            root: sel.root,
            preset: sel.preset,
            recipients: sel.recipients,
            remote: sel.remote ?? 'rest',
            sources: visibleSources,
          });
        }
        return { watermark: wm, deletionWatermark: wm, selections };
      });
      const connected = connector.hasActiveRemote();
      return {
        descriptor: connector.descriptor,
        connected,
        configured: connected,
        presets,
        ...snapshot,
        ...(typeof authStatus === 'object' && authStatus ? authStatus : { status: authStatus }),
      };
    },

    async mutate(connectorId, action, raw, sourceId) {
      const connector = registry.require(connectorId);
      const requestId = clientRequest(raw.requestId);
      if (raw.deletionWatermark === undefined) throw new RequestError(400, '需要设备原始删除水位。');
      const watermark = submittedWatermark(raw);
      const { requestId: _r, deletionWatermark: _w, ...fields } = raw;

      if ((action === 'purpose' || action === 'retract') && sourceId) {
        const { expectedRev, accessEpoch, preset, ...selectionFields } = fields;
        const isPurpose = action === 'purpose';
        const { selectionId, expectedEpoch, recipient } = parseSettings(() => selectionChange(selectionFields));
        if (recipient || (isPurpose ? preset !== 'storage' : preset !== undefined)) {
          throw new RequestError(400, isPurpose ? '此操作只将该原件收窄为本人存储。' : '此操作仅撤回单个原件。');
        }
        const target = parseSettings(() => externalSourceTarget({ id: sourceId, selectionId, expectedRev, accessEpoch }));
        return host.lockedTx(async tx => {
          const read = () => openFollowing(tx, target.id, ownerAccess);
          const saved = await recordReceipt(tx, requestId, { action, target, expectedEpoch, watermark }, async () => {
            const fact = await read();
            if (sourceEnvelope(fact.value).sourceSelectionId !== selectionId || fact.ref.rev !== expectedRev || fact.accessEpoch !== accessEpoch) throw stale();
            const receipt = await runCmd(tx, {
              type: isPurpose ? setExternalPurposeCommand : revokeExternalSourceCommand,
              id: commandId(stableId(isPurpose ? 'external-purpose' : 'external-retract', requestId)),
              input: (isPurpose ? { ...target, preset: 'storage' } : target) as Json,
            }, watermark);
            return String(receipt.wrote[0]?.rev ?? expectedRev);
          }, async () => { await live(tx, selectionId, expectedEpoch, watermark); });
          if (!isPurpose) {
            const [row] = await listFactsStatus(tx, [target.id]);
            if (!row || String(row.retractedRev) !== saved) throw stale();
            return { id: sourceId, rev: row.retractedRev, accessEpoch: row.accessEpoch, retracted: true };
          }
          const fact = await read();
          if (String(fact.ref.rev) !== saved || fact.purpose.length !== 1 || fact.purpose[0] !== 'storage') throw stale();
          return { id: sourceId, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, purpose: fact.purpose };
        });
      }

      const withConnector = action === 'grant' || action === 'revoke' ? { ...fields, connectorId } : fields;
      const change = parseSettings(() => (action === 'grant' ? selectionGrant(withConnector) : selectionChange(withConnector)));
      const { selectionId, expectedEpoch } = change;
      if (action === 'sync') {
        if ('recipient' in change) throw new RequestError(400, '同步仅接受选源标识与代次。');
        return sync(connectorId, requestId, selectionId, expectedEpoch, watermark);
      }
      if (action !== 'revoke' && action !== 'grant') throw new RequestError(400, '无效的选源操作。');
      const type = action === 'grant' ? grantExternalSelectionCommand : revokeExternalSelectionCommand;
      return host.lockedTx(async tx => {
        const epoch = await recordReceipt(tx, requestId, { action, fields: withConnector as Json, watermark }, async () => {
          if ('settings' in change) {
            if (change.settings.remote === 'mcp' && !connector.activeGrantId?.('mcp')) throw new RequestError(409, 'MCP 连接已失效。');
            const bad = checkExternalPresetGrant(await availablePresets(), change.settings);
            if (bad) throw new RequestError(bad.status, bad.message);
          }
          const found = await selectionRecordAt(tx, selectionId, connectorId, registry);
          const current = found?.selection ?? null;
          if ((current?.selectionEpoch ?? '0') !== expectedEpoch) throw stale();
          if (!current && action === 'revoke') throw new RequestError(404, '没有该选源。');
          if (found) await migrateLegacySelectionType(tx, found.id, found.type);
          const cmdInput = found ? { ...withConnector, selectionFactId: found.id } : withConnector;
          const saved = await runCmd(
            tx,
            { type, id: commandId(stableId('external-choice', requestId)), input: cmdInput as Json },
            watermark,
            found?.type,
          );
          return String(saved.wrote[0]?.rev ?? expectedEpoch);
        }, () => assertDeletionWatermark(tx, watermark));
        const next = await selectionAt(tx, selectionId, connectorId, registry);
        if (next?.selectionEpoch !== epoch) throw stale();
        return { selectionId, epoch, active: next.active };
      });
    },

    async read(connectorId, id, view, send) {
      if (view !== null && view !== 'learning' && view !== 'blocks' && view !== 'summary') {
        throw new RequestError(400, '无效的外部来源视图。');
      }
      const sourceId = factId(id);
      const access = view === 'learning' || view === 'blocks' || view === 'summary'
        ? { purpose: externalLearningReader.purpose, recipientId: externalLearningReader.id, maySend: () => true }
        : ownerAccess;
      let data: unknown;
      try {
        data = await guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
          const fact = await openFollowing(tx, sourceId, access);
          await check(fact);
          const source = sourceEnvelope(fact.value);
          return {
            id: fact.ref.id,
            rev: fact.ref.rev,
            accessEpoch: fact.accessEpoch,
            connectorId: source.connectorId ?? connectorId,
            title: source.unit.title,
            blocks: source.unit.blocks.map(b => ({ id: b.id, parentId: b.parentId, text: b.body.status === 'known' ? b.body.text : '' })),
          };
        });
      } catch (error) {
        if (error instanceof RequestError) throw error;
        const { kind } = classifyKernelError(error);
        if (kind === 'not_found' || error instanceof FactNotFoundError) throw new RequestError(404, '找不到该外部来源。');
        if (kind === 'denied' || error instanceof FactReadDeniedError || error instanceof ExternalSelectionUnavailable) {
          throw new RequestError(403, '该外部来源当前不可读取。');
        }
        if (error instanceof ExternalSourceTemporaryError || isExternalSourceUnconfirmed(error)) {
          throw new RequestError(503, error instanceof Error ? error.message : '未能确认外部来源授权。');
        }
        if (error instanceof LifecycleError) throw new RequestError(error.status, error.message);
        throw error;
      }
      send(data);
    },

    async verifyResource(connectorId, input) {
      const connector = registry.require(connectorId);
      const selectionId = parseSettings(() => externalSelectionId(input.selectionId));
      const expectedEpoch = typeof input.expectedEpoch === 'string' ? input.expectedEpoch : '';
      const watermark = submittedWatermark(input);
      const selection = await host.snapshot(tx => live(tx, selectionId, expectedEpoch, watermark, undefined, connectorId));
      if (!connector.confirmResourceAccess) throw new RequestError(501, '该连接器不支持远程核验。');
      const outcome = await connector.confirmResourceAccess({
        ...(selection.remote ? { remote: selection.remote } : {}),
        root: selection.root,
        resourceId: selection.root.id,
        authorize: () => host.snapshot(tx => live(tx, selectionId, expectedEpoch, watermark, undefined, connectorId)),
      });
      if (outcome === 'withdrawn' || outcome === 'selection-withdrawn') throw new RequestError(403, '外部来源已撤回访问权限。');
      if (outcome !== 'authorized') throw new RequestError(503, '暂时无法核实外部来源。');
      return { ok: true, verified: true, selectionId, epoch: selection.selectionEpoch, resourceId: selection.root.id };
    },

    async clearConnectorLocal(connectorId, mode) {
      await host.lockedTx(async tx => {
        const wm = await deletionWatermark(tx);
        const { rows } = await tx.query<{ id: string; type: string }>(
          `SELECT id, type FROM facts WHERE learner_id=$1 AND (type=$2 OR type LIKE 'capture.%Selection') AND retracted_rev IS NULL`,
          [tx.learner, externalSelectionType],
        );
        for (const row of rows) {
          const snap = await storageRead(tx).fact(factId(row.id), { mode: 'following' }).catch(() => null);
          if (!snap) continue;
          const sel = externalSelectionFromSnapshot(snap);
          if (!sel.active) continue;
          if (sel.connectorId && sel.connectorId !== connectorId) continue;
          if (mode === 'mcp' ? sel.remote !== 'mcp' : sel.remote === 'mcp') continue;
          await migrateLegacySelectionType(tx, factId(row.id), row.type);
          await runCmd(
            tx,
            {
              type: revokeExternalSelectionCommand,
              id: commandId(stableId('external-disconnect', connectorId, sel.id, sel.selectionEpoch)),
              input: { selectionId: sel.id, expectedEpoch: sel.selectionEpoch, connectorId, selectionFactId: row.id },
            },
            wm,
            row.type,
          );
        }
      });
    },

    async readTool(input, step, access, authorize): Promise<ExternalSourceReadHostOutcome> {
      const sourceId = factId(input.sourceId);
      const open = (tx: ReadTransaction) => readStudioExternalSource(tx, sourceId, { mode: 'following' }, access);
      const emit = (fact: FactSnapshot, status: 'refreshed' | 'unchanged', diff: { readonly added: readonly string[]; readonly removed: readonly string[]; readonly edited: readonly string[]; readonly moved: readonly string[] } = { added: [], removed: [], edited: [], moved: [] }) => {
        const source = sourceEnvelope(fact.value);
        const wanted = input.blockIds ? new Set(input.blockIds) : undefined;
        const blocks = source.unit.blocks
          .filter(b => !wanted || wanted.has(b.id))
          .map(b => ({ id: b.id, parentId: b.parentId, text: b.body.status === 'known' ? b.body.text : '' }));
        return { sourceId: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, title: source.unit.title, status, diff, blocks };
      };
      const scope = guard.readScope(studioLearner);
      let lastFact: FactSnapshot | undefined;
      try {
        const { fact, selection, watermark } = await scope.read(async (tx, check) => {
          await authorize(tx);
          const found = await open(tx);
          await check(found);
          lastFact = found;
          const src = sourceEnvelope(found.value);
          const sel = (await selectionAt(tx, src.sourceSelectionId!))!;
          return { fact: found, selection: sel, watermark: await deletionWatermark(tx) };
        });
        if (!input.refresh) return { ok: true, data: emit(fact, 'refreshed') };
        const previous = sourceEnvelope(fact.value);
        const connectorId = resolveConnectorId(previous, selection, registry);
        const connector = registry.require(connectorId);
        if (!connector.fetchSelectionResources) return { ok: false, kind: 'unconfirmed', message: '该连接器不支持来源刷新。' };
        const [fetched] = await connector.fetchSelectionResources({
          ...(selection.remote ? { remote: selection.remote } : {}),
          root: selection.root,
          ...(previous.externalId ? { resourceId: previous.externalId } : {}),
          authorize: () => host.snapshot(tx => live(tx, selection.id, selection.selectionEpoch, watermark, previous.externalId)),
        });
        if (!fetched) return { ok: false, kind: 'not_found', message: '未找到获准的外部来源。' };
        const received = await prepareExternalRevision(selection, fetched, new Date().toISOString(), connectorId);
        if (!externalRefreshHasChanges(previous, received)) {
          const snap = emit(fact, 'unchanged');
          return { ok: false, kind: 'unchanged', snapshot: { sourceId: snap.sourceId, rev: snap.rev, accessEpoch: snap.accessEpoch, title: snap.title, blocks: snap.blocks } };
        }
        const refresh = await prepareExternalRefreshInput(
          { id: input.sourceId, expectedRev: fact.ref.rev, accessEpoch: fact.accessEpoch, selectionId: selection.id },
          previous,
          received,
        );
        const ensureSame = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
          await authorize(tx);
          const current = await open(tx);
          await check(current);
          lastFact = current;
          if (current.ref.rev !== fact.ref.rev || current.accessEpoch !== fact.accessEpoch) throw stale();
          return current;
        };
        const data = await scope.read(ensureSame, async (tx, check) => {
          await ensureSame(tx, check);
          await runCmd(tx, { actor: 'companion', type: refreshExternalSourceCommand, id: commandId(stableId('external-read-refresh', input.sourceId, String(step), String(fact.ref.rev))), input: refresh as unknown as Json }, watermark);
          const saved = await open(tx);
          lastFact = saved;
          return emit(saved, 'refreshed', externalRevisionDiff(previous, sourceEnvelope(saved.value)));
        });
        return { ok: true, data };
      } catch (error) {
        const message = error instanceof Error ? { message: error.message } : {};
        const { kind } = classifyKernelError(error);
        if (error instanceof UnchangedExternalSourceError && lastFact) {
          const snap = emit(lastFact, 'unchanged');
          return { ok: false, kind: 'unchanged', snapshot: { sourceId: snap.sourceId, rev: snap.rev, accessEpoch: snap.accessEpoch, title: snap.title, blocks: snap.blocks } };
        }
        if (error instanceof RequestError) return { ok: false, kind: error.status === 403 ? 'withdrawn' : 'unconfirmed', ...message };
        if (kind === 'not_found' || error instanceof FactNotFoundError) return { ok: false, kind: 'not_found', ...message };
        if (kind === 'denied' || error instanceof FactReadDeniedError || error instanceof ExternalSelectionUnavailable) return { ok: false, kind: 'denied', ...message };
        if (error instanceof ExternalSourceChanged || error instanceof ExternalSourceUnavailable) return { ok: false, kind: 'stale', ...message };
        if (error instanceof LifecycleError) return { ok: false, kind: 'stale_watermark', ...message };
        return { ok: false, kind: 'unconfirmed', ...message };
      }
    },
  };
}
