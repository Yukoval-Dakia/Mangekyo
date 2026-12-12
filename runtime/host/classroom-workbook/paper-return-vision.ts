import { extractIntakePaperProcess } from '@mangekyo/executor-document-extraction/paper-process-vision';
import * as k from '@mangekyo/kernel/host-api';
import { paperProcessDecoders } from '@mangekyo/module-capture/views/paper-process-decode';
import type { PaperProcessPage } from '@mangekyo/module-capture/views/paper-process';
import { appendPaperRevisionCommand, captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import * as hc from '../core/index.ts';

export type PaperProcessExtractor = (
  original: Parameters<typeof extractIntakePaperProcess>[0],
  options: {
    readonly page: number;
    readonly allowedIndices?: readonly number[];
    readonly visionConfig: NonNullable<Awaited<ReturnType<typeof hc.resolveVisionIntakeConfig>>>;
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
    readonly decode: typeof paperProcessDecoders;
  },
) => Promise<PaperProcessPage | undefined>;
export const paperVisionSlot = 'capture.paperReturnProcess';
export const paperVisionDeriver = 'capture.paperReturnVision';
export type CapturePaperOptions = {
  readonly readPage?: ReturnType<typeof hc.openIntakeObjects>['readPage'];
  readonly resolveVisionConfig?: typeof hc.resolveVisionIntakeConfig;
  readonly extractPaperProcess?: PaperProcessExtractor;
  readonly syncVisionDefault?: boolean;
};

type PrintedBasis = {
  readonly allowed: readonly number[];
  readonly witness: string;
  readonly facts: readonly k.FactSnapshot[];
};

export function openPaperReturnVision(
  db: k.Db, capture: k.LoadedModule, hooks: k.CommandHooks, options: CapturePaperOptions,
  printedBasis: (tx: k.ReadTransaction, issuanceId: k.FactId, page: number) => Promise<PrintedBasis>,
) {
  const host = hc.studioHost(db);
  const stale = () => new hc.RequestError(409, '原件、发放依据或识别授权已变化。');
  const resolveVision = async (): Promise<hc.VisionTarget | null> => {
    if (!options.resolveVisionConfig) return hc.resolveVisionIntakeTarget();
    const config = await options.resolveVisionConfig();
    return config && { config, route: 'custom', grant: 'custom' };
  };
  const extractProcess = options.extractPaperProcess ?? extractIntakePaperProcess;
  const routeKey = ({ config, route, grant }: hc.VisionTarget) =>
    k.canonicalJsonString([route, grant, config.baseUrl, config.model, config.protocol ?? null]);
  const checkTarget = async (target: hc.VisionTarget) => {
    const active = await resolveVision();
    if (!active || routeKey(active) !== routeKey(target) || active.config.apiKey !== target.config.apiKey) throw stale();
  };
  const visionWork = async (tx: k.ReadTransaction, slotKey: string) =>
    (await k.listWorkRows(tx, { slotTypes: [paperVisionSlot], slotKey, deriver: paperVisionDeriver }))[0];
  const visionStatus = async (tx: k.ReadTransaction, id: k.FactId) => {
    const live = await hc.storageRead(tx).fact(id, { mode: 'following' });
    if (sourceEnvelope(live.value).paperProcess?.length) return 'ready' as const;
    const work = await visionWork(tx, id);
    if (!work) return 'skipped' as const;
    return work.state === 'ready' ? 'pending' as const : 'failed' as const;
  };

  async function extract(
    original: Parameters<PaperProcessExtractor>[0], target: hc.VisionTarget, page: number, allowedIndices: readonly number[],
    authorize: (tx: k.DbTransaction) => Promise<void>, signal?: AbortSignal, send?: typeof fetch,
  ) {
    if (hc.digest(original.bytes) !== original.sha256) throw stale();
    const stopped = new AbortController();
    const combined = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
    const fetch = hc.guardedVisionFetch(host, async tx => {
      await authorize(tx);
      await checkTarget(target);
    }, combined, stopped, send);
    return extractProcess(original, {
      page, allowedIndices, visionConfig: target.config, signal: combined, fetch, decode: paperProcessDecoders,
    });
  }

  async function pageBasis(tx: k.ReadTransaction, id: k.FactId, target: hc.VisionTarget) {
    const read = hc.storageRead(tx);
    const live = await read.fact(id, { mode: 'following' });
    if (live.type !== captureSourceType) throw new hc.RequestError(404, '找不到拍回原件。');
    const env = sourceEnvelope(live.value);
    const assignment = env.paperReturn;
    const original = assignment ? env.originals[assignment.original] : undefined;
    if (env.kind !== 'paper-return' || !assignment || !original) throw new hc.RequestError(404, '原件不是有效纸卷拍回。');
    const use = live.purpose.includes('learning') ? 'learning' : 'teaching';
    const [authorized] = await k.readFactsWithRevs(tx, { ids: [id], purpose: use });
    if (!authorized) throw new hc.RequestError(403, '原件未授权视觉识别用途。');
    if (authorized.sticky || !live.purpose.every(p => authorized.purpose.includes(p))) throw stale();
    const printed = await printedBasis(tx, assignment.issuanceId, assignment.page);
    const fingerprint = hc.digest(Buffer.from(k.canonicalJsonString([
      live.ref, live.accessEpoch, original.sha256, printed.witness, printed.allowed, routeKey(target),
    ])));
    return { live, env, original, assignment, printed, fingerprint };
  }

  async function queuePage(tx: k.DbTransaction, id: k.FactId, config: hc.VisionTarget) {
    const basis = await pageBasis(tx, id, config);
    const existing = await visionWork(tx, id);
    if (existing?.state === 'ready' && (!k.isRecord(existing.slotScopeKeys) || existing.slotScopeKeys.fingerprint !== basis.fingerprint))
      throw stale();
    if (basis.printed.allowed.length && !basis.env.paperProcess?.length && existing?.state !== 'ready') {
      if (existing && (await k.readSlotStatus(tx, paperVisionSlot, id))?.lastError?.status === 'unknown')
        throw new hc.RequestError(409, '上次卷面识别发送结果尚未确定，请先核对服务回执。');
      await tx.withLearnerWrite(tick => k.requestCatalogedWork(tx, tick, {
        slotType: paperVisionSlot, slotKey: id, deriver: paperVisionDeriver,
      }, JSON.stringify({ fingerprint: basis.fingerprint }), { reuseSlot: 'renewScope', pendingState: 'routed_pending' }));
    }
    return basis.assignment;
  }

  async function executePageVision(ref: k.WorkRef, terminal: boolean, signal?: AbortSignal, supplied?: Buffer) {
    if (ref.learner !== host.learner) return;
    const work = await k.readWork(db, ref);
    if (!work || work.slotType !== paperVisionSlot || work.deriver !== paperVisionDeriver) return;
    const id = k.factId(work.slotKey);
    const identity = { ownerKind: 'session' as const, ownerId: id, stepKey: ref.generation, label: paperVisionDeriver };
    let dispatch: 'unclaimed' | 'local' | 'sent' = 'unclaimed';
    const wasSent = () => dispatch === 'sent';
    const close = (cancel = false) => (cancel ? k.cancelWork : k.failWork)(db, ref, async (tx, tick) => {
      const receipt = await k.readEffectReceipt(tx, identity);
      if (dispatch !== 'local' && receipt && receipt.state !== 'done') {
        await k.markSlotFailed(tx, paperVisionSlot, id, {
          status: 'unknown', code: 'effect_outcome_unknown', reason: '卷面识别发送结果尚未确定。',
        }, tick);
      }
    });
    const config = await resolveVision();
    if (!config) return void await close();
    const current = async (tx: k.ReadTransaction) => {
      const row = await visionWork(tx, id);
      if (row?.id !== ref.workId || row.generation !== ref.generation || row.state !== 'ready') throw stale();
      const page = await pageBasis(tx, id, config);
      if (!k.isRecord(row.slotScopeKeys) || page.fingerprint !== row.slotScopeKeys.fingerprint || page.env.paperProcess?.length) {
        throw stale();
      }
      return page;
    };
    const authorize = async (tx: k.ReadTransaction) => {
      await current(tx);
      await checkTarget(config);
    };
    const prior = () => host.snapshot(tx => k.readEffectReceipt(tx, identity));
    try {
      if (terminal && (await prior())?.state !== 'done') return void await close();
      const basis = await host.snapshot(async tx => ({ ...await current(tx), gatherTick: await k.readLearnerClock(tx) }));
      const { original, live, assignment, printed, fingerprint } = basis;
      const manifest = k.parseManifest({
        version: 1, learner: host.learner, purpose: 'storage', gatherTick: basis.gatherTick,
        inputs: [live, ...printed.facts].map(f => ({
          kind: 'fact', id: f.ref.id, rev: f.ref.rev, accessEpoch: f.accessEpoch, mode: 'following',
        })),
      });
      const effect = await k.runEffect(db, {
        ...identity, learner: ref.learner, input: { fingerprint },
      }, async (_, checkDispatch) => {
        dispatch = 'local';
        const bytes = supplied ?? await (options.readPage ?? hc.openIntakeObjects(db).readPage)(id, 1, original);
        const result = await extract({ ...original, bytes }, config, assignment.page, printed.allowed, async tx => {
          await current(tx);
          await checkDispatch(tx);
        }, signal, (url, init) => {
          dispatch = 'sent';
          return fetch(url, init);
        });
        // The extractor can return no page even when the network reply was lost.
        if (!result && wasSent()) throw new Error('卷面识别未收到可验证的结果。');
        return (result ?? null) as k.Json;
      }, authorize, { manifest, work: { ...ref, ownerSlot: work } });
      if (effect.kind === 'unknown') {
        const attempt = await prior();
        if (attempt?.state === 'done' || attempt?.state === 'started') throw new Error('卷面识别发送结果尚未确定。');
      }
      if (effect.kind !== 'done' || !effect.result) return void await close();
      await host.lockedCommand([capture], hooks, async (tx, handle) => {
        await checkTarget(config);
        const page = await current(tx);
        const data = sourceEnvelope({ ...page.env, paperProcess: [effect.result] });
        const receipt = await host.runCommand(handle, {
          actor: 'companion', purpose: 'storage', type: appendPaperRevisionCommand,
          id: k.commandId(hc.stableId(paperVisionDeriver, ref.workId, ref.generation)),
          input: { id, expectedRev: live.ref.rev, data: data as unknown as k.Json, purpose: live.purpose, sticky: false },
        });
        if (receipt.state !== 'done' || !receipt.wrote.some(r => r.id === id) || !await k.finishWork(host.boundDb(tx), ref)) throw stale();
      });
    } catch (error) {
      if (error instanceof hc.RequestError || k.isFactUnavailable(error) || error instanceof k.LifecycleError)
        return void await close(true);
      if (terminal) return void await close();
      throw error;
    }
  }

  return {
    resolveVision, queuePage, visionStatus, executePageVision, extract,
    retryPageVision: async (sourceId: k.FactId, retryOpts: { bytes?: Buffer; syncVision?: boolean } = {}) => {
      const id = k.factId(sourceId);
      const config = await resolveVision();
      if (!config) throw new hc.RequestError(503, '尚未配置已获授权的视觉识别服务。');
      const { assignment, row } = await host.lockedTx(async tx => {
        const assignment = await queuePage(tx, id, config);
        return { assignment, row: await visionWork(tx, id) };
      });
      const retryId = assignment.retryId ?? k.factId(hc.stableId('paper-return-retry', assignment.issuanceId, String(assignment.page), id));
      if (retryOpts.syncVision && row?.state === 'ready') {
        await executePageVision({ learner: host.learner, workId: row.id, generation: row.generation }, false, undefined, retryOpts.bytes);
      }
      return { sourceId: id, page: assignment.page, retryId, visionStatus: await host.snapshot(tx => visionStatus(tx, id)) };
    },
  };
}
