import { openNotionReadTransport } from '@mangekyo/executor-document-extraction/notion';
import {
  completeNotionOAuthCallback, disconnectNotionOAuth, getNotionOAuthStatus, notionGrantId,
  NotionOAuthError, officialNotionEndpoint, resolveNotionAccessToken, startNotionOAuth, testNotionEndpoint,
} from '../../executors/document-extraction/notion-oauth.ts';
import { legacyNotionAccessToken, legacyNotionCallback, legacyNotionDisconnect, legacyNotionSaveConfig, legacyNotionStart, legacyNotionStatus } from '../../executors/document-extraction/notion-rest-oauth.ts';
import { openRestNotionReadTransport } from '../../executors/document-extraction/notion-rest-transport.ts';
import type { NotionReadHostOutcome, NotionReadInput } from '../../executors/teaching/notion-read-tool.ts';
import type { WorkFailureCause } from '../../executors/temporal/src/work-failure.ts';
import { sealCandidate, submitCandidate } from '../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import { manifestFactInputs } from '../../kernel/src/derivations/revalidate.ts';
import {
  classifyKernelError, createAuthorizedFactReader, createCommandReadContext, factId, turnOnlyPurpose, FactReadDeniedError, LifecycleError,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactReadOptions, type FactSnapshot,
  type Json, type LearnerId, type Manifest, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { blockRoutedWork, cancelWork, readReadyWork, requestCatalogedWork, type WorkRef } from '../../kernel/src/work/index.ts';
import { readRoutedWorkForRecovery, reconcileRoutedWork } from '../../kernel/src/work/route-recovery.ts';
import type { studyTurn } from '../../modules/activity/values.ts';
import { notionConfirmPageAccess, NotionSourceChanged, NotionSourceUnavailable, NotionTemporaryFailure, notionVersion } from '../../modules/capture/notion-api.ts';
import { changedNotionBlockWork, gatherNotionBlock, NotionBlockResolverUnavailable, notionBlockDeriver, notionBlockSlot, notionBlockWorkKey, parseNotionBlockWorkKey } from '../../modules/capture/notion-block-work.ts';
import { openCurrentNotionBlock } from '../../modules/capture/notion-blocks.ts';
import { checkNotionDenial, notionReadTool, notionSources, openNotionRead, openNotionSettings, retireNotionChanges, verifyMcpPage, withdrawNotionConnection } from '../../modules/capture/notion-host-support.ts';
import { notionPageKey, notionPageReadFence, type CheckNotionRead } from '../../modules/capture/notion-read-plan.ts';
import { buildNotionPresets, notionLearningReader as learningReader, readNotionSelection, type NotionReadOptions, type NotionSelection } from '../../modules/capture/notion-selection.ts';
import { NotionSelectionUnavailable, openSelectedNotionSource, refreshNotionSourceCommand } from '../../modules/capture/notion-source.ts';
import {
  checkTeachingResultAuthority, createNotionMutator, isNotionBlockWithdrawn, NotionReadTemporaryFailure,
  NotionReadUnchecked, NotionReadUnconfirmed, notionUnconfirmedReason, planNotionBlockRecovery, savedNotionWitnessesFromInputs,
} from '../../modules/capture/notion-studio-host.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import {
  modelRecipientId, notionModelRecipient, purpose as teaching, purposeReader,
  slotType as teachingSlotType, stableId, storageRead, studioHost, studioLearner,
} from './identity.ts';
import { teachingMemoryBasis } from './memory-claims.ts';
import { questionReceiptsCurrent } from './question-exposure.ts';
import { teachingTurnAllowed } from './reading.ts';
import { RequestError } from './sessions.ts';
import { notionTeachingRecipients } from './workspace-access.ts';

export { NotionReadTemporaryFailure, NotionReadUnchecked, NotionReadUnconfirmed };
export type { CheckNotionRead } from '../../modules/capture/notion-read-plan.ts';

const unavailable = (status: 502 | 503, message: string) =>
  status === 502 ? new NotionTemporaryFailure(status) : new RequestError(status, message);

function notionConnection(grant?: string) {
  if (grant) return openNotionReadTransport(testNotionEndpoint() ?? officialNotionEndpoint,
    rejected => resolveNotionAccessToken(grant, rejected), unavailable);
  const local = process.env.MANGEKYO_NOTION_TEST_ORIGIN;
  if (local && !/^http:\/\/127\.0\.0\.1:(?!(?:4317|55432)$)[1-9]\d{0,4}$/.test(local)) throw new Error('Invalid local Notion test origin');
  return openRestNotionReadTransport(local || 'https://api.notion.com', local ? 'isolated-notion-fixture' : legacyNotionAccessToken(),
    notionVersion, unavailable);
}

type Access = { purpose: string; recipientId: string; maySend: (fact: FactSnapshot) => boolean };
type Basis = { id: string; rev: number; epoch: string; type: string };
const availablePresets = async () => buildNotionPresets(await notionTeachingRecipients());
const selectionAt = (tx: ReadTransaction, id: string) => readNotionSelection(storageRead(tx), tx.learner, id);
const denialOwner = (id: string, epoch: string) => stableId('notion-access-denial', id, epoch);
const checkDenial = (tx: ReadTransaction, id: string, epoch: string, page?: string, since = epoch) =>
  checkNotionDenial(RequestError, tx, id, epoch, page, since);
const stale = () => new RequestError(409, '选源或原件版本已变更，请刷新后重试。');

const selectedAccess = (tx: ReadTransaction, access: Access, requireCurrentSelection = false) => ({
  learner: tx.learner, purpose: access.purpose, recipientId: access.recipientId, selectionRead: storageRead(tx),
  sourceRead: createAuthorizedFactReader(tx, access.purpose, access.maySend),
  async checkSelection(selection: NotionSelection, source: ReturnType<typeof sourceEnvelope>) {
    if (requireCurrentSelection && selection.selectionEpoch !== source.sourceSelectionEpoch) throw new NotionSelectionUnavailable();
    await checkDenial(tx, selection.id, selection.selectionEpoch, source.externalId, source.sourceSelectionEpoch);
  },
});

export const readStudioNotionSource = (tx: ReadTransaction, sourceId: FactId, options: NotionReadOptions, access: Access) =>
  openSelectedNotionSource(selectedAccess(tx, access), sourceId, options);
export type NotionRecipient = ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string };
export const hasRemoteNotion = () => Boolean(process.env.MANGEKYO_NOTION_TEST_ORIGIN || legacyNotionAccessToken());
export const notionRecipient = (recipientId?: string, maySend: (fact: FactSnapshot) => boolean = () => true): NotionRecipient =>
  recipientId ? Object.assign(maySend, { notionRecipientId: recipientId }) : maySend;

export async function checkStudioNotionFact(tx: ReadTransaction, fact: FactSnapshot, purpose: string, recipient: NotionRecipient | 'learner', reopen?: (fact: FactSnapshot) => Promise<FactSnapshot>) {
  if (fact.type !== captureSourceType || sourceEnvelope(fact.value).kind !== 'notion') return;
  if (reopen) return reopen(fact);
  try {
    return await readStudioNotionSource(tx, fact.ref.id, { mode: 'pinned', rev: fact.ref.rev },
      recipient === 'learner' ? { purpose, recipientId: tx.learner, maySend: () => true } : { purpose, recipientId: recipient.notionRecipientId ?? '', maySend: recipient });
  } catch {
    throw new FactReadDeniedError('recipient', 'Notion 来源或选源对当前接收人已不可用。');
  }
}

export async function verifyNotionFact(tx: ReadTransaction, fact: FactSnapshot, use: string, check?: CheckNotionRead, remoteOnly = false, recipient: NotionRecipient | 'learner' = 'learner') {
  if (fact.type !== captureSourceType || sourceEnvelope(fact.value).kind !== 'notion') return fact;
  const authorized = await checkStudioNotionFact(tx, fact, use, recipient);
  if (authorized && check && (!remoteOnly || hasRemoteNotion())) await check(authorized);
  return authorized ?? fact;
}

export function createNotionReader<Base extends ReturnType<typeof createAuthorizedFactReader> = ReturnType<typeof createAuthorizedFactReader>>(
  tx: ReadTransaction,
  options: { purpose: string; recipient?: NotionRecipient | 'learner'; check?: CheckNotionRead; remoteOnly?: boolean; base?: Base; track?: (fact: FactSnapshot, mode?: 'pinned' | 'following') => void },
) {
  const { purpose: use, recipient = 'learner', check, remoteOnly = false, track } = options;
  const reader = options.base ?? createAuthorizedFactReader(tx, use, recipient === 'learner' ? () => true : recipient);
  const gate = async (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
    await verifyNotionFact(tx, fact, use, check, remoteOnly, recipient);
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

const notionPageAuthority = async (tx: ReadTransaction, source: ReturnType<typeof sourceEnvelope>) =>
  ({ selection: (await selectionAt(tx, source.sourceSelectionId!))!, pageId: source.externalId!, watermark: await deletionWatermark(tx) });

function notionHost(db: Db, learner: LearnerId = studioLearner) {
  const host = studioHost(db, { learner });
  async function live(tx: ReadTransaction, id: string, epoch: string, watermark: string, page?: string) {
    await assertDeletionWatermark(tx, watermark);
    const selection = await selectionAt(tx, id);
    if (!selection?.active || selection.selectionEpoch !== epoch) throw stale();
    await checkDenial(tx, id, epoch, page);
    return selection;
  }
  async function provider<T>(selection: NotionSelection, watermark: string, stream: Parameters<ReturnType<typeof notionConnection>['read']>[0],
    page?: string, signal?: AbortSignal, rememberDenial = true, preserveTemporary = false) {
    const { id, selectionEpoch: epoch } = selection;
    const grant = selection.remote === 'mcp' ? notionGrantId() : undefined;
    if (selection.remote === 'mcp' && !grant) throw new RequestError(503, 'Notion MCP 连接已失效。');
    try {
      return await notionConnection(grant).read(stream, () => host.snapshot(tx => {
        if (grant && notionGrantId() !== grant) throw new RequestError(503, 'Notion MCP 连接已变更。');
        return live(tx, id, epoch, watermark, page);
      }), signal) as T;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof NotionSourceUnavailable && error.invalidated) {
        if (!rememberDenial) throw error;
        const stepKey = error.invalidated.kind === 'selection' ? 'root' : error.invalidated.pageId;
        await host.lockedTx(async tx => {
          await live(tx, id, epoch, watermark);
          await recordLocalRead(host.boundDb(tx), { learner: tx.learner, ownerKind: 'session', ownerId: denialOwner(id, epoch), stepKey, label: 'notion-access-denial', input: {} }, async () => 'denied', async () => {});
        });
        throw new RequestError(403, 'Notion 已撤回该来源的访问。');
      }
      if ((preserveTemporary && error instanceof NotionTemporaryFailure) || error instanceof RequestError || error instanceof LifecycleError || error instanceof NotionSourceChanged) throw error;
      throw new RequestError(502, '未能完整核实 Notion 来源，请重试。');
    }
  }
  return { connection: notionConnection, host, live, provider };
}

export const savedNotionWitnesses = async (tx: ReadTransaction, inputs: Manifest['inputs']) =>
  savedNotionWitnessesFromInputs(tx, await manifestFactInputs(tx, inputs));

export async function notionSendBasis(tx: ReadTransaction, witnesses: Iterable<Basis>, recipient: NotionRecipient, check?: CheckNotionRead, readPurpose = 'teaching') {
  const pages = [];
  let unconfirmed: NotionReadUnconfirmed | undefined;
  for (const w of witnesses) {
    if (w.type !== captureSourceType) continue;
    const reader = readPurpose === 'teaching' ? purposeReader(tx, recipient) : createAuthorizedFactReader(tx, readPurpose, recipient);
    const fact = await reader.reopen({ ...w, id: factId(w.id), accessEpoch: w.epoch as FactSnapshot['accessEpoch'], mode: 'pinned' });
    if (!(await checkStudioNotionFact(tx, fact, readPurpose, recipient))) continue;
    if (!check) pages.push(await notionPageAuthority(tx, sourceEnvelope(fact.value)));
    else {
      try { await check(fact); } catch (error) { if (error instanceof NotionReadUnconfirmed) unconfirmed = error; else throw error; }
    }
  }
  if (unconfirmed) throw unconfirmed;
  return pages;
}

export const teachingResultAuthority = (
  tx: ReadTransaction, turnId: string, turn: ReturnType<typeof studyTurn>, rawManifest: unknown,
  grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>, check: CheckNotionRead,
  origin?: ReturnType<typeof studyTurn>, use: 'publish' | 'history' = 'publish',
) => {
  const recipient = notionRecipient(turn.providerId && turn.protocol && turn.workspaceRevision ? modelRecipientId(turn, turn.workspaceRevision) : undefined);
  return checkTeachingResultAuthority(tx, {
    turnId, turn, rawManifest, teachingPurpose: turn.turnOnly ? turnOnlyPurpose(turnId) : teaching,
    turnAllowed: () => teachingTurnAllowed(tx, turn, grantCurrent, origin),
    resolveMemoryBasis: manifest => teachingMemoryBasis(tx, manifest, turnId, recipient),
    questionReceiptsCurrent: async () => turn.learningToolsVersion !== 1 || (await questionReceiptsCurrent(tx, turnId, use)),
    savedWitnesses: inputs => savedNotionWitnesses(tx, inputs),
    confirmSendBasis: (w, c) => notionSendBasis(tx, w, recipient, c),
    check,
  });
};

export function notionReadScope(db: Db, learner: LearnerId, { readOnly = false, signal }: { readOnly?: boolean; signal?: AbortSignal } = {}) {
  const { host, provider } = notionHost(db, learner);
  const lockedReadOnly = readOnly ? <T>(project: (tx: ReadTransaction) => Promise<T>) => host.snapshot(project, { lockLearner: true })
    .catch(e => Promise.reject(e instanceof Error && 'code' in e && e.code === '40001' ? new RequestError(503, '课堂依据正在更新，请重试。') : e)) : undefined;
  return notionPageReadFence<ReadTransaction, DbTransaction>(notionPageAuthority,
    ({ selection, pageId, watermark }, stream, abort) => provider(selection, watermark, stream, pageId, abort, !readOnly, true),
    e => (e instanceof RequestError ? (e.status === 403 ? 'withdrawn' : 'unconfirmed') : e instanceof LifecycleError ? 'unconfirmed' : undefined),
    s => (s === undefined ? new NotionReadUnchecked() : s === 'withdrawn' ? new FactReadDeniedError('recipient', '未能确认 Notion 来源。') : s === 'temporary-failure' ? new NotionReadTemporaryFailure() : new NotionReadUnconfirmed()),
    { snapshot: host.snapshot, locked: host.lockedTx, lockedReadOnly, signal });
}
export type NotionReadScope = ReturnType<typeof notionReadScope>;

export const confirmNotionRead = <T>(db: Db, learner: LearnerId, read: (tx: ReadTransaction, check: CheckNotionRead) => Promise<T>, publish?: (tx: DbTransaction, check: CheckNotionRead) => Promise<T>) => {
  const scope = notionReadScope(db, learner);
  return publish ? scope.read(read, publish) : scope.read(read);
};

export async function confirmNotionDispatch(db: Db, pages: Awaited<ReturnType<typeof notionSendBasis>>, learner: LearnerId = studioLearner) {
  const { provider } = notionHost(db, learner);
  for (const { selection, pageId, watermark } of new Map(pages.map(p => [notionPageKey(p), p])).values()) {
    await provider(selection, watermark, notionConfirmPageAccess(selection.root, pageId), pageId);
  }
}

const blockPolicy = { slot: { type: notionBlockSlot }, deriver: notionBlockDeriver, purpose: learningReader.purpose };
export const notionBlockRoute = { deriver: notionBlockDeriver };
const blockRecovery = { slotType: notionBlockSlot, deriver: notionBlockDeriver, code: 'notion-remote-unconfirmed', migrateDefaultLane: true };
const blockAccess = (tx: ReadTransaction) => selectedAccess(tx, { purpose: learningReader.purpose, recipientId: learningReader.id, maySend: () => true }, true);
const exhaustBlock = (db: Db, ref: WorkRef, remote: boolean) =>
  blockRoutedWork(db, ref, remote ? blockRecovery.code : 'notion-execution-exhausted', remote ? notionUnconfirmedReason : 'Notion 块处理重试已耗尽。');
const blockWithdrawn = (e: unknown) => isNotionBlockWithdrawn(e, err => err instanceof RequestError && err.status === 403);
const blockScopeKeys = JSON.stringify({ purpose: blockPolicy.purpose, recipientId: learningReader.id });
const createNotionHooks = (afterFactsChanged?: CommandHooks['onFactsChanged']) => createStudioCommandHooks({
  async afterFactsChanged(tx, tick, changes) {
    await retireNotionChanges({ teachingSlotType, notionModelRecipient }, tx, tick, changes);
    for await (const basis of changedNotionBlockWork(storageRead(tx), blockPolicy.purpose, changes)) {
      await requestCatalogedWork(tx, tick, { slotType: notionBlockSlot, slotKey: notionBlockWorkKey(basis), deriver: notionBlockDeriver }, blockScopeKeys, { pendingState: 'routed_pending' });
    }
    await afterFactsChanged?.(tx, tick, changes);
  },
});
const notionHooks = createNotionHooks();

export async function executeNotionBlockWork(db: Db, ref: WorkRef, terminal: boolean, cause?: WorkFailureCause) {
  const host = studioHost(db);
  await notionReadScope(db, studioLearner).publishAfterChecks(async (tx, check) => {
    const work = await readReadyWork(tx, ref);
    if (!work || work.slotType !== notionBlockSlot || work.deriver !== notionBlockDeriver) return;
    try {
      await openCurrentNotionBlock(blockAccess(tx), parseNotionBlockWorkKey(work.slotKey), check);
      return work;
    } catch (error) {
      const bound = host.boundDb(tx);
      if (blockWithdrawn(error)) await cancelWork(bound, ref);
      else if (terminal && error instanceof NotionReadUnconfirmed) await exhaustBlock(bound, ref, cause === 'remote-unavailable' && error instanceof NotionReadTemporaryFailure);
      else throw error;
      return;
    }
  }, async (tx, work) => {
    if (!work) return;
    const bound = host.boundDb(tx);
    if (terminal) { await exhaustBlock(bound, ref, cause === 'remote-unavailable'); return; }
    const input = await gatherSnapshot(bound, { learner: tx.learner, purpose: blockPolicy.purpose }, ctx => gatherNotionBlock(ctx, work.slotKey));
    const sealed = await sealCandidate(bound, ref, blockPolicy, input);
    if (sealed.kind === 'sealed') await submitCandidate(bound, ref, blockPolicy, sealed.id, { kind: 'failed', reason: new NotionBlockResolverUnavailable().message }, notionHooks);
  });
}

export function openStudioNotion(db: Db, capture: LoadedModule, afterFactsChanged?: CommandHooks['onFactsChanged']) {
  const { connection, host, live, provider } = notionHost(db);
  const hooks = afterFactsChanged ? createNotionHooks(afterFactsChanged) : notionHooks;
  const runCmd = (tx: DbTransaction, input: { type: string; id: ReturnType<typeof studioHost> extends never ? never : Parameters<ReturnType<typeof host.boundHandler>>[0]['id'] & string; input: Json; actor?: 'companion' }, deletionWatermark: string) =>
    host.boundHandler([capture], hooks, tx)({ purpose: 'storage', deletionWatermark, ...input });
  const ownerAccess = { purpose: 'storage', recipientId: studioLearner, maySend: (s: FactSnapshot) => s.ref.learner === studioLearner };
  const readOwn = (tx: ReadTransaction, id: FactId) => readStudioNotionSource(tx, id, { mode: 'following' }, ownerAccess);
  const openFollowing = (tx: ReadTransaction, id: FactId, access: Access) =>
    readStudioNotionSource(tx, id, { mode: 'following' }, access).catch(() => { throw new RequestError(403, '这份 Notion 来源未获当前接收人授权。'); });
  const mutate = createNotionMutator({
    stale, makeError: (s, m) => new RequestError(s, m), denialOwner, availablePresets, selectionAt, live,
    mcpConnected: () => Boolean(notionGrantId()),
    checkDenial: (tx, id, epoch, page) => checkDenial(tx, id, epoch, page),
    assertWatermark: (tx, wm) => assertDeletionWatermark(tx, wm),
    readOwn, openOwnerFollowing: (tx, id) => openFollowing(tx, id, ownerAccess),
    recordReceipt: (tx, reqId, input, save, authorize) =>
      recordLocalRead(host.boundDb(tx), { learner: tx.learner, ownerKind: 'session', ownerId: stableId('notion-request', reqId), stepKey: 'result', label: 'notion-request', input }, save, authorize)
        .catch(e => Promise.reject(e instanceof Error && e.message === 'Workspace read receipt does not match the request' ? stale() : e)),
    runCmd: (tx, input, wm) => runCmd(tx, input as never, wm),
    snapshot: host.snapshot, lockedTx: host.lockedTx,
    providerFetch: (sel, wm, stream, pageId, supp) => provider(sel, wm, stream, pageId, undefined, true, supp),
    readRoutedRecovery: tx => readRoutedWorkForRecovery(tx, blockRecovery),
    reconcileRecovery: (tx, ids) => reconcileRoutedWork(tx, blockRecovery, planNotionBlockRecovery(blockAccess(tx), ids, blockWithdrawn)),
  });
  const clear = (remote: 'rest' | 'mcp') => host.lockedTx(async tx => {
    const watermark = await deletionWatermark(tx);
    await withdrawNotionConnection(tx, watermark, command => runCmd(tx, command, watermark), remote);
  });
  return {
    mutate,
    settings: async (hostHeader?: string) => ({
      ...(await openNotionSettings({ snapshot: host.snapshot, connection: connection(), availablePresets, selectionAt, sources: notionSources, deletionWatermark, readSource: readOwn })),
      oauth: getNotionOAuthStatus(),
      rest: legacyNotionStatus(hostHeader),
    }),
    startOAuth: async (hostHeader: string | undefined, binder?: string) => {
      if (!binder) {
        try { return legacyNotionStart(hostHeader); }
        catch (error) { throw new RequestError(400, error instanceof Error ? error.message : '无法启动 Notion REST 授权。'); }
      }
      try { return await startNotionOAuth(hostHeader, binder); }
      catch (error) {
        if (error instanceof NotionOAuthError) throw new RequestError(error.status, error.message, error.code);
        throw new RequestError(503, '暂时无法联系 Notion 授权服务。', 'notion_mcp_unavailable');
      }
    },
    completeOAuth: (params: URLSearchParams, binder: string, hostHeader: string | undefined) =>
      params.get('state')?.startsWith('mcp-')
        ? completeNotionOAuthCallback(params, binder, hostHeader, () => clear('mcp')) : legacyNotionCallback(params),
    saveRestConfig: (input: Record<string, unknown>, hostHeader?: string) => {
      try { return legacyNotionSaveConfig(input, hostHeader); }
      catch (error) { throw new RequestError(400, error instanceof Error ? error.message : 'Notion OAuth 配置无效。'); }
    },
    disconnectOAuth: () => disconnectNotionOAuth(() => clear('mcp')),
    disconnectRest: async () => {
      await clear('rest');
      return { ...legacyNotionDisconnect(), disconnected: true, revision: crypto.randomUUID(), remoteRevoked: false };
    },
    verifyPage: (input: Record<string, unknown>) => verifyMcpPage(input, host.snapshot, live,
      async (selection, watermark) => {
        try {
          return await provider(selection, watermark, notionConfirmPageAccess(selection.root, selection.root.id), selection.root.id, undefined, false);
        } catch (error) {
          // Page verification never records a permanent denial: Notion can
          // restore sharing and the same selection can be verified again.
          if (error instanceof NotionSourceUnavailable && error.invalidated)
            throw new RequestError(403, 'Notion 已撤回该来源的访问。');
          throw error;
        }
      },
      RequestError),
    read: (id: string, view: string | null, send: (data: unknown) => void) =>
      openNotionRead({ snapshot: host.snapshot, locked: host.lockedTx, live, provider, stale, selectionAt, deletionWatermark, ownerAccess, learningReader, openFollowing, RequestError }, id, view, send),
    readTool: (input: NotionReadInput, step: number, access: Access, authorize: (tx: ReadTransaction) => Promise<void>) =>
      notionReadTool({
        notionReadScope: () => notionReadScope(db, studioLearner), notionPageAuthority, provider, RequestError, stale,
        open: readStudioNotionSource, classifyKernelError, isLifecycleError: (e: unknown) => e instanceof LifecycleError,
        runRefresh: (tx: DbTransaction, watermark: string, id: string, refresh: Json) => runCmd(tx, { actor: 'companion', type: refreshNotionSourceCommand, id: id as never, input: refresh }, watermark),
      }, input, step, access, authorize) as Promise<NotionReadHostOutcome>,
  };
}
