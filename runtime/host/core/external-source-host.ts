import {
  createConnectorRegistry, createCredentialVault, registerBuiltinConnectors,
  type ConnectorRegistry, type ConnectorRoot, type CredentialVault, type SourceConnector,
} from '@mangekyo/executor-connectors';
import type { ExternalSourceReadHostOutcome, ExternalSourceReadInput } from '@mangekyo/teaching/external-source-read-tool';
import type { WorkFailureCause } from '@mangekyo/temporal/work-failure';
import {
  assertDeletionWatermark, deletionWatermark, gatherSnapshot, sealCandidate, submitCandidate,
} from '@mangekyo/kernel/host-api';
import { manifestFactInputs } from '@mangekyo/kernel';
import {
  cancelPendingWork, classifyKernelError, commandId, createAuthorizedFactReader, createCommandReadContext,
  createExternalSourceReadFence, createExternalSourceReadPlan, EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner,
  externalSourceResourceKey, ExternalSourceTemporaryError, ExternalSourceUncheckedError, ExternalSourceUnconfirmedError,
  factId, FactNotFoundError, FactReadDeniedError, invalidateDerivationTree, isExternalSourceUnconfirmed, isFactUnavailable,
  LifecycleError, listExternalSourceDenials, listFactIds, listFactsStatus, listLiveFactRows, listWorkRows,
  readCurrentFactValues, readFactRevHistory, readFactsWithRevs, readSlotDerivations,
  type CommandHooks, type Db, type DbTransaction, type DerivationId, type ExternalSourceAuthority,
  type ExternalSourceBasis, type ExternalSourceCheck, type ExternalSourceGuard, type ExternalSourcePlannedResource,
  type ExternalSourceRecipient, type ExternalSourceResourceAuthority, type ExternalSourceVerifyOptions, type FactChange,
  type FactId, type FactReadOptions, type FactSnapshot, type Json, type LearnerId, type Manifest, type ReadTransaction,
  type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { recordLocalRead } from '@mangekyo/kernel/host-api';
import { blockRoutedWork, cancelWork, readReadyWork, requestCatalogedWork, type WorkRef } from '@mangekyo/kernel/host-api';
import { reconcileRoutedWork } from '@mangekyo/kernel/host-api';
import {
  changedExternalBlockWork, consumeExternalBlockLink, externalBlockDeriver, externalBlockLinkRequest, externalBlockSlot,
  externalBlockWorkKey, gatherExternalBlock, parseExternalBlockWorkKey, planExternalBlockRecovery, settleExternalBlock,
} from '@mangekyo/module-capture/views/external-block-work';
import {
  ExternalBlockUnavailable, externalBlockRetirementMatchesSlot, openCurrentExternalBlock, parseExternalBlockSlotKey,
  planExternalBlockRetirements, reconstructExternalFactPair, type ExternalFactTransitionRow,
} from '@mangekyo/module-capture/views/external-blocks';
import {
  buildExternalInvalidationTarget, buildExternalPresets, checkExternalPresetGrant, externalLearningReader,
  externalRecordPurpose, externalSelectionFromSnapshot, externalSelectionType, filterInvalidatedExternalTargets,
  grantExternalSelectionCommand, planExternalSelectionInvalidation, readExternalSelectionRecord,
  revokeExternalSelectionCommand, selectionChange, selectionGrant, type ExternalReadOptions, type ExternalSelection,
} from '@mangekyo/module-capture/views/external-selection';
import {
  ExternalSelectionUnavailable, ExternalSourceChanged, ExternalSourceUnavailable, externalRefreshHasChanges,
  externalResourceObservationType, externalRevisionDiff, externalSourceTarget, openSelectedExternalSource,
  prepareExternalIngest, prepareExternalRefreshInput, prepareExternalRevision, refreshExternalSourceCommand,
  revokeExternalSourceCommand, setExternalPurposeCommand, UnchangedExternalSourceError,
} from '@mangekyo/module-capture/views/external-source';
import { externalSelectionId } from '@mangekyo/module-capture/views/external-values';
import { captureSourceCommand, captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { clientRequest, RequestError, submittedWatermark } from '@mangekyo/module-capture/views/request';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { ExternalSourceGuardPort } from './context.ts';
import { recipientId as makeRecipientId } from '@mangekyo/kernel/host-api';
import {
  modelRecipientKey, parseRequest, purposeReader, slotType as teachingSlotType,
  stableId, storageRead, studioHost, studioLearner,
} from './identity.ts';
import { externalTeachingRecipients } from './settings.ts';
import { listExternalSourceRevisions } from '@mangekyo/module-capture/views/external-source-revisions';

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
type ResolvedResource = {
  readonly connectorId: string; readonly selectionId: string; readonly selectionEpoch: string;
  readonly root: ConnectorRoot; readonly resourceId: string; readonly remote?: string; readonly watermark: string;
};

export function createDefaultConnectorRegistry(vault: CredentialVault = createCredentialVault()): ConnectorRegistry {
  const registry = createConnectorRegistry();
  registerBuiltinConnectors(registry, vault);
  return registry;
}

export const externalSourceRecipient = (id?: string, maySend: (fact: FactSnapshot) => boolean = () => true): ExternalSourceRecipient =>
  id ? Object.assign(maySend, { recipientId: makeRecipientId(id) }) : maySend;

let defaultRegistryCache: ConnectorRegistry | undefined;
const defaultRegistry = (): ConnectorRegistry => (defaultRegistryCache ??= createDefaultConnectorRegistry());
const stale = () => new RequestError(409, '选源或原件版本已变更，请刷新后重试。');
const isExternalFact = (fact: FactSnapshot) => fact.type === captureSourceType && isExternalSourceData(fact.value);
const learningAccess: Access = { purpose: externalLearningReader.purpose, recipientId: externalLearningReader.id, maySend: () => true };
const accessFor = (tx: ReadTransaction, purpose: string, recipient: ExternalSourceRecipient | 'learner'): Access =>
  recipient === 'learner'
    ? { purpose, recipientId: tx.learner, maySend: () => true }
    : { purpose, recipientId: recipient.recipientId ?? '', maySend: recipient };
const sourceConnectorIds = (registry: ConnectorRegistry, connectorId?: string) => [
  ...new Set([
    ...(connectorId ? [connectorId] : []),
    ...registry.list().filter(c => c.descriptor.kind === 'source').map(c => c.descriptor.id),
  ]),
];
const selectionFactTypes = (registry: ConnectorRegistry, connectorId?: string) => [
  externalSelectionType,
  ...sourceConnectorIds(registry, connectorId).map(cid => `capture.${cid}Selection`),
];
const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);
const cmpDesc = (a: string, b: string) => (b < a ? -1 : b > a ? 1 : 0);
const mapBlocks = (source: ReturnType<typeof sourceEnvelope>, wanted?: Set<string>) =>
  source.unit.blocks
    .filter(b => !wanted || wanted.has(b.id))
    .map(b => ({ id: b.id, parentId: b.parentId, text: b.body.status === 'known' ? b.body.text : '' }));
const formatSourceBlocks = (fact: FactSnapshot, wanted?: Set<string>) => {
  const source = sourceEnvelope(fact.value);
  return {
    source,
    rev: fact.ref.rev,
    accessEpoch: fact.accessEpoch,
    title: source.unit.title,
    blocks: mapBlocks(source, wanted),
  };
};

function denialOwners(selectionId: string, since: string, epoch: string, connectorIds: readonly string[]): string[] {
  const owners = new Set<string>();
  const [lo, hi] = [Number(since), Number(epoch)];
  for (let gen = Math.min(lo, hi); gen <= Math.max(lo, hi); gen++) {
    const g = String(gen);
    owners.add(externalSourceDenialOwner(selectionId, g));
    for (const cid of connectorIds) owners.add(stableId(`${cid}-access-denial`, selectionId, g));
  }
  return [...owners];
}

const selectionRecordAt = (tx: ReadTransaction, id: string, connectorId?: string, registry = defaultRegistry()) =>
  readExternalSelectionRecord(storageRead(tx), tx.learner, id, sourceConnectorIds(registry, connectorId));
const selectionAt = async (tx: ReadTransaction, id: string, connectorId?: string, registry = defaultRegistry()) =>
  (await selectionRecordAt(tx, id, connectorId, registry))?.selection ?? null;

async function checkDenials(
  tx: ReadTransaction,
  selectionId: string,
  epoch: string,
  resourceId?: string,
  since = epoch,
  connectorId?: string,
  registry = defaultRegistry(),
) {
  const steps = await listExternalSourceDenials(tx, denialOwners(selectionId, since, epoch, sourceConnectorIds(registry, connectorId)));
  if (steps.has('root') || (resourceId && steps.has(resourceId))) throw new RequestError(403, '外部来源已撤回访问权限，请重新确认选源。');
}

const resolveConnectorId = (
  source: ReturnType<typeof sourceEnvelope>,
  selection: ExternalSelection | null,
  registry: ConnectorRegistry,
): string => {
  const candidate = source.connectorId ?? selection?.connectorId;
  return (
    (candidate && registry.get(candidate) ? candidate : undefined) ??
    candidate ??
    registry.list().find(c => c.descriptor.kind === 'source')?.descriptor.id ??
    'external'
  );
};

const selectedAccess = (tx: ReadTransaction, access: Access, requireCurrent = false, registry = defaultRegistry()) => ({
  learner: tx.learner,
  purpose: access.purpose,
  recipientId: access.recipientId,
  selectionRead: storageRead(tx),
  sourceRead: createAuthorizedFactReader(tx, access.purpose, access.maySend),
  async checkSelection(selection: ExternalSelection, source: ReturnType<typeof sourceEnvelope>) {
    if (requireCurrent && selection.selectionEpoch !== source.sourceSelectionEpoch) throw new ExternalSelectionUnavailable();
    await checkDenials(
      tx, selection.id, selection.selectionEpoch, source.externalId,
      source.sourceSelectionEpoch, resolveConnectorId(source, selection, registry), registry,
    );
  },
});

export const readStudioExternalSource = (
  tx: ReadTransaction,
  sourceId: FactId,
  options: ExternalReadOptions,
  access: Access,
  registry = defaultRegistry(),
) => openSelectedExternalSource(selectedAccess(tx, access, false, registry), sourceId, options);

async function resolveExternalResource(
  tx: ReadTransaction,
  fact: FactSnapshot,
  registry: ConnectorRegistry,
): Promise<ResolvedResource | undefined> {
  if (!isExternalFact(fact)) return undefined;
  const source = sourceEnvelope(fact.value);
  if (!source.sourceSelectionId || !source.externalId) return undefined;
  const selection = await selectionAt(tx, source.sourceSelectionId, source.connectorId, registry);
  if (!selection) return undefined;
  return {
    connectorId: resolveConnectorId(source, selection, registry),
    selectionId: selection.id,
    selectionEpoch: selection.selectionEpoch,
    root: selection.root,
    resourceId: source.externalId,
    ...(selection.remote ? { remote: selection.remote } : {}),
    watermark: await deletionWatermark(tx),
  };
}

const mapAuthorityError = (status?: ExternalSourceAuthority): Error =>
  status === undefined
    ? new ExternalSourceUncheckedError()
    : status === 'withdrawn'
      ? new FactReadDeniedError('recipient', '外部来源访问权限已撤回。')
      : status === 'temporary-failure'
        ? new ExternalSourceTemporaryError('外部来源暂时不可用，请稍后重试。')
        : new ExternalSourceUnconfirmedError('未能确认外部来源授权，请稍后重试。');

async function assertLiveSelection(
  tx: ReadTransaction,
  selectionId: string,
  epoch: string,
  watermark: string | undefined,
  resourceId: string | undefined,
  connectorId: string | undefined,
  registry: ConnectorRegistry,
) {
  if (watermark) await assertDeletionWatermark(tx, watermark);
  const selection = await selectionAt(tx, selectionId, connectorId, registry);
  if (!selection?.active || selection.selectionEpoch !== epoch) throw stale();
  await checkDenials(tx, selectionId, epoch, resourceId, epoch, connectorId ?? selection.connectorId, registry);
  return selection;
}

function classifyAccessError(error: unknown) {
  const { kind } = classifyKernelError(error);
  if (kind === 'not_found' || error instanceof FactNotFoundError) return 'not_found' as const;
  if (kind === 'denied' || error instanceof FactReadDeniedError || error instanceof ExternalSelectionUnavailable) return 'denied' as const;
  if (error instanceof ExternalSourceChanged || error instanceof ExternalSourceUnavailable) return 'stale' as const;
  if (error instanceof ExternalSourceTemporaryError || isExternalSourceUnconfirmed(error)) return 'unconfirmed' as const;
  if (error instanceof LifecycleError) return 'stale_watermark' as const;
  return null;
}

const confirmConnectorAccess = (
  connector: SourceConnector,
  root: ConnectorRoot,
  resourceId: string,
  remote: string | undefined,
  authorize: () => Promise<unknown>,
  signal?: AbortSignal,
) =>
  connector.confirmResourceAccess!({
    ...(remote ? { remote } : {}), root, resourceId,
    authorize: async () => void (await authorize()),
    ...(signal ? { signal } : {}),
  });

export async function checkStudioExternalFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  purpose: string,
  recipient: ExternalSourceRecipient | 'learner',
  reopen?: (fact: FactSnapshot) => Promise<FactSnapshot>,
  registry = defaultRegistry(),
) {
  if (!isExternalFact(fact)) return;
  if (reopen) return reopen(fact);
  try {
    return await readStudioExternalSource(
      tx, fact.ref.id, { mode: 'pinned', rev: fact.ref.rev }, accessFor(tx, purpose, recipient), registry,
    );
  } catch {
    throw new FactReadDeniedError('recipient', '外部来源或选源对当前接收人已不可用。');
  }
}

export const hasRemoteExternalSource = (registry = defaultRegistry()): boolean => registry.hasActiveRemote();

export async function verifyExternalSourceFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  use: string,
  check?: ExternalSourceCheck,
  remoteOnly = false,
  recipient: ExternalSourceRecipient | 'learner' = 'learner',
  registry = defaultRegistry(),
) {
  if (!isExternalFact(fact)) return fact;
  const authorized = await checkStudioExternalFact(tx, fact, use, recipient, undefined, registry);
  if (authorized && check && (!remoteOnly || registry.hasActiveRemote())) await check(authorized);
  return authorized ?? fact;
}

export function createExternalSourceReader<
  Base extends ReturnType<typeof createAuthorizedFactReader> = ReturnType<typeof createAuthorizedFactReader>,
>(
  tx: ReadTransaction,
  {
    purpose: use, recipient = 'learner', check, remoteOnly = false, base, track, registry,
  }: {
    purpose: string; recipient?: ExternalSourceRecipient | 'learner'; check?: ExternalSourceCheck;
    remoteOnly?: boolean; base?: Base; track?: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
    registry?: ConnectorRegistry;
  },
) {
  const reader = base ?? createAuthorizedFactReader(tx, use, recipient === 'learner' ? () => true : recipient);
  const gate = async (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
    await verifyExternalSourceFact(tx, fact, use, check, remoteOnly, recipient, registry);
    track?.(fact, mode);
    return fact;
  };
  return {
    ...createCommandReadContext(tx, use),
    ...(reader as Base),
    fact: async <Value = Json>(id: FactId, opts: FactReadOptions) =>
      gate(await reader.fact(id, opts), opts.mode) as Promise<FactSnapshot<Value>>,
    reopen: async (witness: Parameters<typeof reader.reopen>[0]) => gate(await reader.reopen(witness), witness.mode),
  };
}

export async function savedExternalSourceWitnesses(tx: ReadTransaction, inputs: Manifest['inputs']): Promise<ExternalSourceBasis[]> {
  const facts = await manifestFactInputs(tx, inputs);
  if (!facts.length) return [];
  const ids = new Set((await listExternalSourceRevisions(tx, captureSourceType, facts.map(i => i.id))).rows.map(r => `${r.id}:${r.rev}`));
  return facts.filter(f => ids.has(`${f.id}:${f.rev}`)).map(f => ({ id: f.id, rev: f.rev, epoch: f.accessEpoch, type: captureSourceType }));
}

export async function externalSourceSendBasis(
  tx: ReadTransaction,
  witnesses: Iterable<ExternalSourceBasis>,
  recipient: ExternalSourceRecipient,
  check?: ExternalSourceCheck,
  readPurpose = 'teaching',
  registry = defaultRegistry(),
): Promise<ExternalSourceResourceAuthority[]> {
  const reader = readPurpose === 'teaching' ? purposeReader(tx, recipient) : createAuthorizedFactReader(tx, readPurpose, recipient);
  const resources: ExternalSourceResourceAuthority[] = [];
  let unconfirmed: ExternalSourceUnconfirmedError | undefined;
  for (const witness of witnesses) {
    if (witness.type !== captureSourceType) continue;
    const fact = await reader.reopen({
      id: factId(witness.id), rev: witness.rev, accessEpoch: witness.epoch as FactSnapshot['accessEpoch'],
      type: witness.type, mode: 'pinned',
    });
    if (!(await checkStudioExternalFact(tx, fact, readPurpose, recipient, undefined, registry))) continue;
    if (!check) {
      const r = await resolveExternalResource(tx, fact, registry);
      if (r) {
        resources.push({
          connectorId: r.connectorId, selectionId: r.selectionId, selectionEpoch: r.selectionEpoch,
          resourceId: r.resourceId, watermark: r.watermark,
          metadata: { root: { kind: r.root.kind, id: r.root.id }, ...(r.remote ? { remote: r.remote } : {}) },
        });
      }
    } else {
      try {
        await check(fact);
      } catch (error) {
        if (isExternalSourceUnconfirmed(error)) unconfirmed = error as ExternalSourceUnconfirmedError;
        else throw error;
      }
    }
  }
  if (unconfirmed) throw unconfirmed;
  return resources;
}

const errorPredicates = {
  isUnconfirmedError: isExternalSourceUnconfirmed,
  isTemporaryFailure: (error: unknown) => error instanceof ExternalSourceTemporaryError,
  isUncheckedError: (error: unknown) => error instanceof ExternalSourceUncheckedError,
};

export function createStudioExternalSourceGuard(db: Db, registry = defaultRegistry()): ExternalSourceGuard & ExternalSourceGuardPort {
  async function verifyRemoteResource(
    resolved: ResolvedResource,
    learner: LearnerId,
    signal?: AbortSignal,
    rememberDenial = true,
  ): Promise<ExternalSourceAuthority> {
    const connector = registry.get(resolved.connectorId);
    const expectedGrant = resolved.remote === 'mcp' ? connector?.activeGrantId?.('mcp') : undefined;
    if (!connector?.confirmResourceAccess || (resolved.remote === 'mcp' && !expectedGrant)) return 'unconfirmed';
    const host = studioHost(db, { learner });
    const authorize = async () => {
      if (expectedGrant && connector.activeGrantId?.('mcp') !== expectedGrant) throw new RequestError(503, '外部连接凭据已变更。');
      await host.snapshot(tx =>
        assertLiveSelection(
          tx, resolved.selectionId, resolved.selectionEpoch, resolved.watermark, resolved.resourceId, resolved.connectorId, registry,
        ),
      );
    };
    try {
      const outcome = await confirmConnectorAccess(connector, resolved.root, resolved.resourceId, resolved.remote, authorize, signal);
      if (outcome !== 'selection-withdrawn' && outcome !== 'withdrawn') return outcome;
      if (rememberDenial) {
        await host
          .lockedTx(tx =>
            recordLocalRead(
              host.boundDb(tx),
              {
                learner, ownerKind: 'session', ownerId: externalSourceDenialOwner(resolved.selectionId, resolved.selectionEpoch),
                stepKey: outcome === 'selection-withdrawn' ? 'root' : resolved.resourceId,
                label: EXTERNAL_SOURCE_DENIAL_LABEL,
                input: { connectorId: resolved.connectorId, selectionId: resolved.selectionId },
              },
              async () => 'denied',
              async () => {},
            ),
          )
          .catch(() => {});
      }
      return 'withdrawn';
    } catch (error) {
      signal?.throwIfAborted();
      return error instanceof RequestError && error.status === 403 ? 'withdrawn' : 'unconfirmed';
    }
  }
  return {
    ...errorPredicates,
    isExternalSource: isExternalFact,
    recipientOf: externalSourceRecipient,
    hasRemote: () => registry.hasActiveRemote(),
    checkFact: (tx, fact, purpose, recipient, reopen) => checkStudioExternalFact(tx, fact, purpose, recipient, reopen, registry),
    verifyFact: ((
      tx: ReadTransaction, fact: FactSnapshot, arg: string | ExternalSourceVerifyOptions,
      check?: ExternalSourceCheck, remoteOnly?: boolean, recipient?: ExternalSourceRecipient | 'learner',
    ) =>
      typeof arg === 'string'
        ? verifyExternalSourceFact(tx, fact, arg, check, remoteOnly, recipient, registry)
        : verifyExternalSourceFact(tx, fact, arg.purpose, arg.check, arg.remoteOnly, arg.recipient, registry)
    ) as ExternalSourceGuard['verifyFact'] & ExternalSourceGuardPort['verifyFact'],
    readScope(learner, options = {}) {
      const host = studioHost(db, { learner });
      const readOnly = options.readOnly ?? false;
      const lockedReadOnly = readOnly
        ? <T>(project: (tx: ReadTransaction) => Promise<T>) =>
            host.snapshot(project, { lockLearner: true }).catch(e =>
              Promise.reject(
                e instanceof Error && 'code' in e && e.code === '40001' ? new RequestError(503, '课堂依据正在更新，请重试。') : e,
              ),
            )
        : undefined;
      const planner = createExternalSourceReadPlan<ExternalSourcePlannedResource & ResolvedResource>(
        (item, signal) => verifyRemoteResource(item, learner, signal, !readOnly),
        mapAuthorityError,
        options.signal,
      );
      const describe = async (tx: ReadTransaction, fact: FactSnapshot) => {
        const r = await resolveExternalResource(tx, fact, registry);
        return r && {
          ...r, key: externalSourceResourceKey(r),
          witness: `${fact.ref.id}:${fact.ref.rev}:${fact.accessEpoch}`,
          selectionKey: `${r.connectorId}:${r.selectionId}:${r.selectionEpoch}`,
        };
      };
      return createExternalSourceReadFence(planner, describe, {
        snapshot: host.snapshot, locked: host.lockedTx,
        ...(lockedReadOnly ? { lockedReadOnly } : {}), ...(options.signal ? { signal: options.signal } : {}),
      });
    },
    sendBasis: (tx, witnesses, recipient, check, readPurpose = 'teaching') =>
      externalSourceSendBasis(tx, witnesses, recipient, check, readPurpose, registry),
    async confirmDispatch(resources, learner = studioLearner) {
      const currentWatermark = await studioHost(db, { learner }).snapshot(deletionWatermark);
      for (const item of new Map(resources.map(r => [externalSourceResourceKey(r), r])).values()) {
        if (item.watermark && item.watermark !== currentWatermark)
          throw new ExternalSourceUnconfirmedError('删除水位已更新，需重新核验外部来源。');
        const root = item.metadata?.root as ConnectorRoot | undefined;
        if (!root) throw new ExternalSourceUnconfirmedError('缺少外部来源根元数据，无法核验。');
        const remote = typeof item.metadata?.remote === 'string' ? item.metadata.remote : undefined;
        const outcome = await verifyRemoteResource({ ...item, root, ...(remote ? { remote } : {}) }, learner);
        if (outcome !== 'authorized') throw mapAuthorityError(outcome);
      }
    },
  };
}

export const externalSourceReadScope = (
  db: Db, learner: LearnerId, options?: { readonly readOnly?: boolean; readonly signal?: AbortSignal },
) => createStudioExternalSourceGuard(db).readScope(learner, options);
export const confirmExternalSourceRead = <T>(
  db: Db, learner: LearnerId,
  read: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<T>,
  publish?: (tx: DbTransaction, check: ExternalSourceCheck) => Promise<T>,
) => (publish ? externalSourceReadScope(db, learner).read(read, publish) : externalSourceReadScope(db, learner).read(read));
export const confirmExternalSourceDispatch = (
  db: Db, resources: readonly ExternalSourceResourceAuthority[], learner: LearnerId = studioLearner,
) => createStudioExternalSourceGuard(db).confirmDispatch(resources, learner);

const isLiveDerivation = (d: { lifecycle: string; effectiveTick: Tick | null }) =>
  d.lifecycle === 'candidate' || ((d.lifecycle === 'effective' || d.lifecycle === 'superseded') && d.effectiveTick !== null);
const jsonSlotId = (slotKey: string): string | undefined => {
  try {
    const id = (JSON.parse(slotKey) as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
};
const manifestUsesAnySource = (manifest: unknown, sourceIds: ReadonlySet<string>) => {
  const inputs = (manifest as { inputs?: unknown } | null)?.inputs;
  return Array.isArray(inputs) && inputs.some(e => {
    const item = e && typeof e === 'object' ? (e as { kind?: unknown; id?: unknown }) : null;
    return item?.kind === 'fact' && typeof item.id === 'string' && sourceIds.has(item.id);
  });
};
const turnModelRecipient = (data: unknown) => {
  const t = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  return t && typeof t.providerId === 'string' && typeof t.baseUrl === 'string' && typeof t.protocol === 'string' &&
    typeof t.model === 'string' && typeof t.workspaceRevision === 'string'
    ? modelRecipientKey(t.providerId, t.baseUrl, t.protocol, t.model, t.workspaceRevision) : undefined;
};
const loadLiveDerivsAndWork = (tx: ReadTransaction, slotTypes?: readonly string[]) =>
  Promise.all([
    readSlotDerivations(tx, { ...(slotTypes ? { slotTypes } : {}), lifecycles: ['candidate', 'effective', 'superseded'], onlyLive: true }),
    listWorkRows(tx, { ...(slotTypes ? { slotTypes } : {}), states: ['ready', 'waiting', 'blocked'] }),
  ]);

async function readFactTransition(tx: ReadTransaction, change: FactChange) {
  if (change.ref.rev <= 1) return null;
  const rows: ExternalFactTransitionRow[] = (
    await readFactRevHistory(tx, { factIds: [change.ref.id], revs: [change.ref.rev - 1, change.ref.rev], order: 'rev_asc' })
  ).map(r => ({
    type: r.factType, accessEpoch: r.accessEpoch, rev: r.rev, kind: r.kind, purpose: [...r.purpose], data: r.data as Json,
  }));
  return reconstructExternalFactPair(tx.learner, change.ref.id, change.kind, rows);
}

async function retireTargets(
  tx: DbTransaction, tick: Tick, derivIds: DerivationId[], pending: Parameters<typeof cancelPendingWork>[2], reason: string,
) {
  if (derivIds.length) await invalidateDerivationTree(tx, tick, derivIds, reason);
  if (pending.length) await cancelPendingWork(tx, tick, pending, reason, { includeBlockedSlotTypes: [externalBlockSlot] });
}

async function retireExternalChanges(tx: DbTransaction, tick: Tick, changes: readonly FactChange[]) {
  type LiveRow = {
    id: string; slotType: string; slotKey: string; scopeKeys?: unknown; slotScopeKeys?: unknown; manifest?: unknown; turnData?: unknown;
  };
  const toWorkRow = (w: { id: string; slotType: string; slotKey: string; slotScopeKeys: unknown; gatherManifest: unknown }) => ({
    id: w.id, slotType: w.slotType, slotKey: w.slotKey, scopeKeys: w.slotScopeKeys, manifest: w.gatherManifest,
  });
  const toTarget = (row: LiveRow) =>
    buildExternalInvalidationTarget(row, {
      blockSlotType: externalBlockSlot,
      blockSourceId: row.slotType === externalBlockSlot ? parseExternalBlockSlotKey(row.slotKey)?.id : undefined,
      fallbackRecipientId: row.slotType === teachingSlotType ? turnModelRecipient(row.turnData) : undefined,
    });
  for (const change of changes) {
    const isSel = (change.factType === externalSelectionType || change.factType.endsWith('Selection')) && change.kind === 'correct';
    const isSrc = change.factType === captureSourceType &&
      (change.kind === 'revise' || change.kind === 'set_purpose' || change.kind === 'retract');
    if (!isSel && !isSrc) continue;
    const pair = await readFactTransition(tx, change);
    if (!pair) continue;
    if (isSel) {
      const inv = planExternalSelectionInvalidation(
        externalSelectionFromSnapshot(pair.previous), externalSelectionFromSnapshot(pair.current),
      );
      if (!inv.retracted.length) continue;
      const sourceIds = await listFactIds(tx, { types: [captureSourceType], jsonField: ['sourceSelectionId', inv.selectionId] });
      if (!sourceIds.length) continue;
      const sourceIdSet = new Set<string>(sourceIds);
      const sourceRows = (await readCurrentFactValues(tx, sourceIds)).map(({ id, value }) => {
        const d = (value ?? {}) as Record<string, unknown>;
        return {
          id, sourceSelectionId: strOrNull(d.sourceSelectionId),
          sourceSelectionEpoch: strOrNull(d.sourceSelectionEpoch), externalId: strOrNull(d.externalId),
        };
      });
      const [allDerivs, allWork] = await loadLiveDerivsAndWork(tx);
      const matchesSource = (slotType: string, slotKey: string, manifest: unknown) =>
        (slotType === externalBlockSlot && sourceIdSet.has(jsonSlotId(slotKey) ?? '')) || manifestUsesAnySource(manifest, sourceIdSet);
      const hitDerivs = allDerivs.filter(d => isLiveDerivation(d) && matchesSource(d.slotType, d.slotKey, d.manifest));
      const hitWork = allWork.filter(
        w => (w.state !== 'blocked' || w.slotType === externalBlockSlot) && matchesSource(w.slotType, w.slotKey, w.gatherManifest),
      );
      const turnIds = [...new Set([
        ...hitDerivs.filter(d => d.slotType === teachingSlotType).map(d => d.slotKey),
        ...hitWork.filter(w => w.slotType === teachingSlotType).map(w => w.slotKey),
      ])];
      const turnData = new Map(
        (turnIds.length
          ? await readFactsWithRevs(tx, { types: ['activity.studyTurn'], ids: turnIds, includeRetracted: true, includeTombstoned: true })
          : []
        ).map(r => [r.id as string, r.data]),
      );
      const attachTurn = (row: LiveRow): LiveRow =>
        row.slotType === teachingSlotType ? { ...row, turnData: turnData.get(row.slotKey) } : row;
      const derivs = hitDerivs.map(d => attachTurn({
        id: d.id, slotType: d.slotType, slotKey: d.slotKey, scopeKeys: d.scopeKeys, slotScopeKeys: d.slotScopeKeys, manifest: d.manifest,
      }));
      const pending = hitWork.map(w => attachTurn(toWorkRow(w)));
      await retireTargets(
        tx, tick,
        filterInvalidatedExternalTargets(inv, sourceRows, derivs.map(toTarget)).map(h => h.id as DerivationId),
        filterInvalidatedExternalTargets(inv, sourceRows, pending.map(toTarget)),
        'external-selection-invalidated',
      );
    } else {
      const { retire } = planExternalBlockRetirements(pair.previous, pair.current);
      if (!retire.length) continue;
      const [allDerivs, allWork] = await loadLiveDerivsAndWork(tx, [externalBlockSlot]);
      const derivs = allDerivs.filter(d => isLiveDerivation(d) && jsonSlotId(d.slotKey) === change.ref.id);
      const pending = allWork.filter(w => jsonSlotId(w.slotKey) === change.ref.id).map(toWorkRow);
      await retireTargets(
        tx, tick,
        derivs
          .filter(r => externalBlockRetirementMatchesSlot(retire, r.slotKey, externalRecordPurpose(r.manifest)))
          .map(r => r.id as DerivationId),
        pending.filter(r => externalBlockRetirementMatchesSlot(retire, r.slotKey, externalRecordPurpose(r.manifest, r.scopeKeys))),
        'external-block-retired',
      );
    }
  }
}

const blockPolicy = { slot: { type: externalBlockSlot }, deriver: externalBlockDeriver, purpose: externalLearningReader.purpose };
const blockRecovery = {
  slotType: externalBlockSlot, deriver: externalBlockDeriver, code: 'external-remote-unconfirmed', migrateDefaultLane: true,
};
const blockScopeKeys = JSON.stringify({ purpose: blockPolicy.purpose, recipientId: externalLearningReader.id });
const blockWithdrawn = (e: unknown) =>
  !isExternalSourceUnconfirmed(e) &&
  (e instanceof ExternalBlockUnavailable ||
    e instanceof ExternalSelectionUnavailable ||
    isFactUnavailable(e) ||
    (e instanceof RequestError && e.status === 403));

const createExternalHooks = (afterFactsChanged?: CommandHooks['onFactsChanged']) =>
  createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await retireExternalChanges(tx, tick, changes);
      for await (const basis of changedExternalBlockWork(storageRead(tx), blockPolicy.purpose, changes)) {
        await requestCatalogedWork(
          tx, tick,
          { slotType: externalBlockSlot, slotKey: externalBlockWorkKey(basis), deriver: externalBlockDeriver },
          blockScopeKeys, { pendingState: 'routed_pending' },
        );
      }
      await afterFactsChanged?.(tx, tick, changes);
    },
  });

export async function executeExternalBlockWork(db: Db, ref: WorkRef, terminal: boolean, cause?: WorkFailureCause) {
  const host = studioHost(db);
  const blockAccess = (tx: ReadTransaction) => selectedAccess(tx, learningAccess, true);
  const exhaust = (bound: Db, remote: boolean) =>
    blockRoutedWork(
      bound, ref,
      remote ? blockRecovery.code : 'external-execution-exhausted',
      remote ? '暂时无法确认外部来源。' : '外部块处理重试已耗尽。',
    );
  await externalSourceReadScope(db, studioLearner).publishAfterChecks(
    async (tx, check) => {
      const work = await readReadyWork(tx, ref);
      if (!work || work.slotType !== externalBlockSlot || work.deriver !== externalBlockDeriver) return;
      try {
        await openCurrentExternalBlock(blockAccess(tx), parseExternalBlockWorkKey(work.slotKey), check);
        return work;
      } catch (error) {
        const bound = host.boundDb(tx);
        if (blockWithdrawn(error)) await cancelWork(bound, ref);
        else if (terminal && isExternalSourceUnconfirmed(error))
          await exhaust(bound, cause === 'remote-unavailable' && error instanceof ExternalSourceTemporaryError);
        else throw error;
        return;
      }
    },
    async (tx, work) => {
      if (!work) return;
      const bound = host.boundDb(tx);
      if (terminal) {
        await exhaust(bound, cause === 'remote-unavailable');
        return;
      }
      const sealed = await sealCandidate(
        bound, ref, blockPolicy,
        await gatherSnapshot(bound, { learner: tx.learner, purpose: blockPolicy.purpose }, ctx => gatherExternalBlock(ctx, work.slotKey)),
      );
      if (sealed.kind !== 'sealed') return;
      const slice = sealed.plan.data as Awaited<ReturnType<typeof gatherExternalBlock>>['data'];
      let outcome: { kind: 'value'; value: Json } | { kind: 'failed'; reason: string };
      try {
        const req = externalBlockLinkRequest(slice.basis);
        const links = await consumeExternalBlockLink(req, blockAccess(tx), async ({ text }) => {
          const needle = text.normalize('NFKC').toLowerCase();
          const rows = (
            await listLiveFactRows(tx, { types: ['content.asset'], purposes: ['teaching', 'background-research'], order: 'created_desc' })
          )
            .filter(r => (r.data as { kind?: unknown } | null)?.kind === 'concept')
            .slice(0, 128);
          return rows
            .filter(r => {
              const d = r.data as { canonicalName?: string; title?: string } | null;
              const label = (d?.canonicalName || d?.title || '').normalize('NFKC').trim().toLowerCase();
              return label.length >= 2 && needle.includes(label);
            })
            .slice(0, 16)
            .map(r => ({ target: { id: r.id, rev: r.currentRev as Revision, accessEpoch: r.accessEpoch }, confidence: 0.78 }));
        });
        const settled = settleExternalBlock(slice, [{ request: req, state: 'done', result: links as unknown as Json }]);
        outcome = settled.kind === 'value'
          ? { kind: 'value', value: settled.value as unknown as Json }
          : { kind: 'failed', reason: settled.reason };
      } catch (error) {
        outcome = { kind: 'failed', reason: error instanceof Error ? error.message : '外部块解析失败。' };
      }
      await submitCandidate(bound, ref, blockPolicy, sealed.id, outcome, createExternalHooks());
    },
  );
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
  const parseSettings = <T>(run: () => T) => parseRequest(run, '外部选源配置无效。');

  const selDecl = captureModule.facts.get(externalSelectionType);
  const baseFacts = new Map(captureModule.facts);
  if (selDecl) for (const cid of sourceConnectorIds(registry)) baseFacts.set(`capture.${cid}Selection`, selDecl);
  const hostCaptureModule: LoadedModule =
    baseFacts.size === captureModule.facts.size ? captureModule : { ...captureModule, facts: baseFacts };
  const moduleFor = (factType?: string): LoadedModule =>
    !factType || baseFacts.has(factType) || !selDecl || !/^capture\.[a-z0-9_-]+Selection$/i.test(factType)
      ? hostCaptureModule
      : { ...hostCaptureModule, facts: new Map(baseFacts).set(factType, selDecl) };

  const runCmd = (
    tx: DbTransaction,
    type: string,
    idParts: readonly string[],
    input: unknown,
    watermark: string,
    opts?: { actor?: 'learner' | 'companion'; legacyType?: string },
  ) =>
    host.boundHandler([moduleFor(opts?.legacyType)], hooks, tx)({
      purpose: 'storage', ...(opts?.actor ? { actor: opts.actor } : {}),
      type, id: commandId(stableId(...idParts)), input: input as Json, deletionWatermark: watermark,
    });
  const openFollowing = (tx: ReadTransaction, id: FactId, access: Access) =>
    readStudioExternalSource(tx, id, { mode: 'following' }, access, registry);
  const live = (tx: ReadTransaction, selectionId: string, epoch: string, watermark: string, resourceId?: string, connectorId?: string) =>
    assertLiveSelection(tx, selectionId, epoch, watermark, resourceId, connectorId, registry);
  const fetchFromConnector = (
    connector: SourceConnector,
    selection: ExternalSelection,
    extra: { since?: { resourceId: string; lastEditedTime: string }; resourceId?: string },
    authorize: () => Promise<unknown>,
  ) =>
    connector.fetchSelectionResources!({
      ...(selection.remote ? { remote: selection.remote } : {}), root: selection.root, ...extra, authorize,
    });

  async function listConnectorSelections(tx: ReadTransaction, connectorId: string) {
    const result: { id: FactId; type: string; selection: ExternalSelection }[] = [];
    for (const id of await listFactIds(tx, { types: selectionFactTypes(registry, connectorId), order: 'changed_desc' })) {
      const snap = await storageRead(tx).fact(id, { mode: 'following' }).catch(() => null);
      if (!snap) continue;
      const selection = externalSelectionFromSnapshot(snap);
      if (!selection.connectorId || selection.connectorId === connectorId) result.push({ id, type: snap.type, selection });
    }
    return result;
  }

  async function indexExternalSources(tx: ReadTransaction) {
    const rows = await listLiveFactRows(tx, { types: [captureSourceType, externalResourceObservationType] });
    const observed = new Map<string, string>();
    const sources = new Map<string, { id: FactId; rev: number; pageId: string; occurredAt: string }[]>();
    for (const { type, id, data, currentRev } of rows) {
      const d = data as Record<string, unknown> | null;
      if (type === externalResourceObservationType) {
        if (typeof d?.sourceId !== 'string' || typeof d.selectionEpoch !== 'string' || typeof d.lastEditedTime !== 'string') continue;
        const key = JSON.stringify([d.sourceId, d.selectionEpoch]);
        if (d.lastEditedTime > (observed.get(key) ?? '')) observed.set(key, d.lastEditedTime);
      } else if (type === captureSourceType && typeof d?.sourceSelectionId === 'string' && typeof d.sourceSelectionEpoch === 'string') {
        const key = JSON.stringify([d.sourceSelectionId, d.sourceSelectionEpoch]);
        const group = sources.get(key) ?? [];
        group.push({ id, rev: currentRev, pageId: strOrNull(d.externalId) ?? '', occurredAt: strOrNull(d.occurredAt) ?? '' });
        sources.set(key, group);
      }
    }
    return ({ id, selectionEpoch }: ExternalSelection) => (sources.get(JSON.stringify([id, selectionEpoch])) ?? [])
      .map(({ occurredAt, ...row }) => {
        const last = observed.get(JSON.stringify([row.id, selectionEpoch])) ?? '';
        return { ...row, lastEditedTime: last > occurredAt ? last : occurredAt };
      })
      .sort((a, b) => cmpDesc(a.lastEditedTime, b.lastEditedTime) || cmpDesc(a.pageId, b.pageId));
  }

  const recordReceipt = (tx: DbTransaction, requestId: string, input: Json, run: () => Promise<string>, authorize: () => Promise<void>) =>
    recordLocalRead(
      host.boundDb(tx),
      {
        learner: studioLearner, ownerKind: 'session', ownerId: stableId('external-source-requests'),
        stepKey: requestId, label: 'external-source-request', input,
      },
      run,
      authorize,
    );

  async function sync(connectorId: string, requestId: string, selectionId: string, epoch: string, watermark: string) {
    const connector = registry.require(connectorId);
    const { selection, existing, cursor } = await host.snapshot(async tx => {
      const sel = await live(tx, selectionId, epoch, watermark);
      if (sel.remote === 'mcp') throw new RequestError(400, 'MCP 模式仅支持按页核实。');
      const rows = (await indexExternalSources(tx))(sel);
      return {
        selection: sel,
        existing: new Map(rows.map(r => [r.pageId, factId(r.id)])),
        cursor: rows[0] ? { resourceId: rows[0].pageId, lastEditedTime: rows[0].lastEditedTime } : undefined,
      };
    });
    if (!connector.fetchSelectionResources) throw new RequestError(501, '该连接器不支持来源同步。');
    const fetched = await fetchFromConnector(connector, selection, cursor ? { since: cursor } : {}, () =>
      host.snapshot(tx => live(tx, selectionId, epoch, watermark)),
    );
    const now = new Date().toISOString();
    const prepared = await Promise.all(fetched.map(item => prepareExternalIngest(selection, item, now, connectorId)));
    return host.lockedTx(async tx => {
      await live(tx, selectionId, epoch, watermark);
      const refs: { id: string; rev: number }[] = [];
      for (const item of prepared) {
        const fact = existing.has(item.envelope.externalId) ? await openFollowing(tx, item.id, ownerAccess).catch(() => null) : null;
        const idParts = ['external-sync-row', requestId, item.id];
        if (!fact) {
          const saved = await runCmd(tx, captureSourceCommand, idParts, item, watermark);
          refs.push({ id: item.id, rev: saved.wrote[0]?.rev ?? 1 });
          continue;
        }
        const refresh = await prepareExternalRefreshInput(
          { id: item.id, expectedRev: fact.ref.rev, accessEpoch: fact.accessEpoch, selectionId },
          sourceEnvelope(fact.value),
          item.envelope,
        );
        const saved = await runCmd(tx, refreshExternalSourceCommand, idParts, refresh, watermark).catch(e =>
          Promise.reject(e instanceof Error && e.message.includes('已过时') ? stale() : e),
        );
        refs.push({ id: item.id, rev: saved.wrote.find(r => r.id === item.id)?.rev ?? fact.ref.rev });
      }
      await reconcileRoutedWork(
        tx, blockRecovery,
        planExternalBlockRecovery(selectedAccess(tx, learningAccess, true, registry), new Set(refs.map(r => factId(r.id))), blockWithdrawn),
      );
      return { selectionId, epoch, sources: refs };
    });
  }

  return {
    guard,
    registry,
    async settings(connectorId, hostHeader) {
      const connector = registry.require(connectorId);
      const [authStatus, presets, snapshot] = await Promise.all([
        connector.getAuthStatus(hostHeader),
        availablePresets(),
        host.snapshot(async tx => {
          const wm = await deletionWatermark(tx);
          const records = await listConnectorSelections(tx, connectorId);
          const sourcesFor = records.some(row => row.selection.active) ? await indexExternalSources(tx) : () => [];
          const selections = await Promise.all(
            records.map(async ({ selection: sel }) => {
              const rows = sel.active ? sourcesFor(sel) : [];
              const sources = (
                await Promise.all(
                  rows.map(async s => {
                    const f = await openFollowing(tx, factId(s.id), ownerAccess).catch(() => null);
                    return f && {
                      id: f.ref.id, rev: f.ref.rev, accessEpoch: f.accessEpoch, purpose: [...f.purpose],
                      pageId: s.pageId, lastEditedTime: s.lastEditedTime,
                    };
                  }),
                )
              ).filter((x): x is NonNullable<typeof x> => Boolean(x));
              return {
                selectionId: sel.id, epoch: sel.selectionEpoch, active: sel.active, label: sel.root.id,
                root: sel.root, preset: sel.preset, recipients: sel.recipients, remote: sel.remote ?? 'rest', sources,
              };
            }),
          );
          return { watermark: wm, deletionWatermark: wm, selections };
        }),
      ]);
      const connected = connector.hasActiveRemote();
      return {
        descriptor: connector.descriptor, connected, configured: connected, presets, ...snapshot,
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
        if (recipient || (isPurpose ? preset !== 'storage' : preset !== undefined))
          throw new RequestError(400, isPurpose ? '此操作只将该原件收窄为本人存储。' : '此操作仅撤回单个原件。');
        const target = parseSettings(() => externalSourceTarget({ id: sourceId, selectionId, expectedRev, accessEpoch }));
        return host.lockedTx(async tx => {
          const saved = await recordReceipt(
            tx, requestId, { action, target, expectedEpoch, watermark },
            async () => {
              const fact = await openFollowing(tx, target.id, ownerAccess);
              if (
                sourceEnvelope(fact.value).sourceSelectionId !== selectionId ||
                fact.ref.rev !== expectedRev || fact.accessEpoch !== accessEpoch
              )
                throw stale();
              const r = await runCmd(
                tx,
                isPurpose ? setExternalPurposeCommand : revokeExternalSourceCommand,
                [isPurpose ? 'external-purpose' : 'external-retract', requestId],
                isPurpose ? { ...target, preset: 'storage' } : target,
                watermark,
              );
              return String(r.wrote[0]?.rev ?? expectedRev);
            },
            async () => void (await live(tx, selectionId, expectedEpoch, watermark)),
          );
          if (!isPurpose) {
            const [row] = await listFactsStatus(tx, [target.id]);
            if (!row || String(row.retractedRev) !== saved) throw stale();
            return { id: sourceId, rev: row.retractedRev, accessEpoch: row.accessEpoch, retracted: true };
          }
          const fact = await openFollowing(tx, target.id, ownerAccess);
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
        const epoch = await recordReceipt(
          tx, requestId, { action, fields: withConnector as Json, watermark },
          async () => {
            if ('settings' in change) {
              if (change.settings.remote === 'mcp' && !connector.activeGrantId?.('mcp')) throw new RequestError(409, 'MCP 连接已失效。');
              const bad = checkExternalPresetGrant(await availablePresets(), change.settings);
              if (bad) throw new RequestError(bad.status, bad.message);
            }
            const found = await selectionRecordAt(tx, selectionId, connectorId, registry);
            if ((found?.selection.selectionEpoch ?? '0') !== expectedEpoch) throw stale();
            if (!found && action === 'revoke') throw new RequestError(404, '没有该选源。');
            const saved = await runCmd(
              tx, type, ['external-choice', requestId],
              found ? { ...withConnector, selectionFactId: found.id } : withConnector,
              watermark, { ...(found ? { legacyType: found.type } : {}) },
            );
            return String(saved.wrote[0]?.rev ?? expectedEpoch);
          },
          () => assertDeletionWatermark(tx, watermark),
        );
        const next = await selectionAt(tx, selectionId, connectorId, registry);
        if (next?.selectionEpoch !== epoch) throw stale();
        return { selectionId, epoch, active: next.active };
      });
    },
    async read(connectorId, id, view, send) {
      if (view !== null && view !== 'learning' && view !== 'blocks' && view !== 'summary')
        throw new RequestError(400, '无效的外部来源视图。');
      try {
        send(
          await guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
            const fact = await openFollowing(tx, factId(id), view === null ? ownerAccess : learningAccess);
            await check(fact);
            const { source, rev, accessEpoch, title, blocks } = formatSourceBlocks(fact);
            return { id: fact.ref.id, rev, accessEpoch, connectorId: source.connectorId ?? connectorId, title, blocks };
          }),
        );
      } catch (error) {
        if (error instanceof RequestError) throw error;
        if (error instanceof LifecycleError) throw new RequestError(error.status, error.message);
        const hit = classifyAccessError(error);
        if (hit === 'not_found') throw new RequestError(404, '找不到该外部来源。');
        if (hit === 'denied') throw new RequestError(403, '该外部来源当前不可读取。');
        if (hit === 'unconfirmed') throw new RequestError(503, error instanceof Error ? error.message : '未能确认外部来源授权。');
        throw error;
      }
    },
    async verifyResource(connectorId, input) {
      const connector = registry.require(connectorId);
      const selectionId = parseSettings(() => externalSelectionId(input.selectionId));
      const expectedEpoch = typeof input.expectedEpoch === 'string' ? input.expectedEpoch : '';
      const watermark = submittedWatermark(input);
      const authorize = () => host.snapshot(tx => live(tx, selectionId, expectedEpoch, watermark, undefined, connectorId));
      const selection = await authorize();
      if (!connector.confirmResourceAccess) throw new RequestError(501, '该连接器不支持远程核验。');
      const outcome = await confirmConnectorAccess(connector, selection.root, selection.root.id, selection.remote, authorize);
      if (outcome === 'withdrawn' || outcome === 'selection-withdrawn') throw new RequestError(403, '外部来源已撤回访问权限。');
      if (outcome !== 'authorized') throw new RequestError(503, '暂时无法核实外部来源。');
      return { ok: true, verified: true, selectionId, epoch: selection.selectionEpoch, resourceId: selection.root.id };
    },
    async clearConnectorLocal(connectorId, mode) {
      await host.lockedTx(async tx => {
        const wm = await deletionWatermark(tx);
        for (const { id, type, selection: sel } of await listConnectorSelections(tx, connectorId)) {
          if (!sel.active || (mode === 'mcp' ? sel.remote !== 'mcp' : sel.remote === 'mcp')) continue;
          await runCmd(
            tx, revokeExternalSelectionCommand, ['external-disconnect', connectorId, sel.id, sel.selectionEpoch],
            { selectionId: sel.id, expectedEpoch: sel.selectionEpoch, connectorId, selectionFactId: id },
            wm, { legacyType: type },
          );
        }
      });
    },
    async readTool(input, step, access, authorize): Promise<ExternalSourceReadHostOutcome> {
      const sourceId = factId(input.sourceId);
      const open = (tx: ReadTransaction) => openFollowing(tx, sourceId, access);
      const wanted = input.blockIds ? new Set(input.blockIds) : undefined;
      const snapshotOf = (fact: FactSnapshot) => {
        const { source: _s, ...rest } = formatSourceBlocks(fact, wanted);
        return { sourceId: fact.ref.id, ...rest };
      };
      const emit = (
        fact: FactSnapshot,
        status: 'refreshed' | 'unchanged',
        diff: ReturnType<typeof externalRevisionDiff> = { added: [], removed: [], edited: [], moved: [] },
      ) => ({ ...snapshotOf(fact), status, diff });
      const scope = guard.readScope(studioLearner);
      let lastFact: FactSnapshot | undefined;
      const readChecked = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
        await authorize(tx);
        const found = await open(tx);
        await check(found);
        return (lastFact = found);
      };
      try {
        const { fact, selection, watermark } = await scope.read(async (tx, check) => {
          const found = await readChecked(tx, check);
          const src = sourceEnvelope(found.value);
          return {
            fact: found,
            selection: (await selectionAt(tx, src.sourceSelectionId!, src.connectorId, registry))!,
            watermark: await deletionWatermark(tx),
          };
        });
        if (!input.refresh) return { ok: true, data: emit(fact, 'refreshed') };
        const previous = sourceEnvelope(fact.value);
        const connectorId = resolveConnectorId(previous, selection, registry);
        const connector = registry.require(connectorId);
        if (!connector.fetchSelectionResources) return { ok: false, kind: 'unconfirmed', message: '该连接器不支持来源刷新。' };
        const [fetched] = await fetchFromConnector(
          connector, selection, previous.externalId ? { resourceId: previous.externalId } : {},
          () => host.snapshot(tx => live(tx, selection.id, selection.selectionEpoch, watermark, previous.externalId)),
        );
        if (!fetched) return { ok: false, kind: 'not_found', message: '未找到获准的外部来源。' };
        const received = await prepareExternalRevision(selection, fetched, new Date().toISOString(), connectorId);
        if (!externalRefreshHasChanges(previous, received)) return { ok: false, kind: 'unchanged', snapshot: snapshotOf(fact) };
        const refresh = await prepareExternalRefreshInput(
          { id: input.sourceId, expectedRev: fact.ref.rev, accessEpoch: fact.accessEpoch, selectionId: selection.id },
          previous, received,
        );
        const ensureSame = async (tx: ReadTransaction, check: ExternalSourceCheck) => {
          const current = await readChecked(tx, check);
          if (current.ref.rev !== fact.ref.rev || current.accessEpoch !== fact.accessEpoch) throw stale();
          return current;
        };
        return {
          ok: true,
          data: await scope.read(ensureSame, async (tx, check) => {
            await ensureSame(tx, check);
            await runCmd(
              tx, refreshExternalSourceCommand, ['external-read-refresh', input.sourceId, String(step), String(fact.ref.rev)],
              refresh, watermark, { actor: 'companion' },
            );
            return emit((lastFact = await open(tx)), 'refreshed', externalRevisionDiff(previous, sourceEnvelope(lastFact.value)));
          }),
        };
      } catch (error) {
        if (error instanceof UnchangedExternalSourceError && lastFact)
          return { ok: false, kind: 'unchanged', snapshot: snapshotOf(lastFact) };
        const kind = error instanceof RequestError
          ? error.status === 403 ? 'withdrawn' : 'unconfirmed'
          : (classifyAccessError(error) ?? 'unconfirmed');
        return { ok: false, kind, ...(error instanceof Error ? { message: error.message } : {}) };
      }
    },
  };
}
