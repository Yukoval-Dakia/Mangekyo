import {
  commandId,
  FactReadDeniedError,
  isFactUnavailable,
  LifecycleError,
  listFactsStatus,
  parseManifest,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type Manifest,
  type ReadTransaction,
} from '@mangekyo/kernel';
import { NotionSourceChanged } from './notion-api.ts';
import { notionBlockRecoveryPages, planNotionBlockRecovery } from './notion-block-work.ts';
import { NotionBlockUnavailable } from './notion-blocks.ts';
import { notionSources } from './notion-host-support.ts';
import type { CheckNotionRead } from './notion-read-plan.ts';
import {
  checkNotionPresetGrant,
  grantNotionSelectionCommand,
  revokeNotionSelectionCommand,
  selectionChange,
  selectionGrant,
  type buildNotionPresets,
  type NotionSelection,
} from './notion-selection.ts';
import {
  NotionSelectionUnavailable,
  notionSourceTarget,
  prepareNotionRefreshInput,
  prepareSelectedNotionPages,
  refreshNotionSourceCommand,
  revokeNotionSourceCommand,
  setNotionPurposeCommand,
} from './notion-source.ts';
import { clientRequest, submittedWatermark } from './request.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from './source.ts';

const UNCONFIRMED_REASON = '暂时无法确认 Notion 来源。';
export class NotionReadUnconfirmed extends FactReadDeniedError {
  constructor() {
    super('recipient', UNCONFIRMED_REASON);
  }
}
export class NotionReadUnchecked extends NotionReadUnconfirmed {}
export class NotionReadTemporaryFailure extends NotionReadUnconfirmed {}

export const isNotionBlockWithdrawn = (error: unknown, is403Error: (e: unknown) => boolean) =>
  !(error instanceof NotionReadUnconfirmed) &&
  (error instanceof NotionBlockUnavailable ||
    error instanceof NotionSelectionUnavailable ||
    isFactUnavailable(error) ||
    is403Error(error));

export async function savedNotionWitnessesFromInputs(
  tx: ReadTransaction,
  facts: readonly { id: FactId; rev: number; accessEpoch: string }[],
) {
  if (!facts.length) return [];
  const { rows } = await tx.query<{ id: string; rev: number }>(
    `SELECT f.id,r.rev FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.id=ANY($3) AND r.data->>'kind'='notion'`,
    [tx.learner, captureSourceType, facts.map(i => i.id)],
  );
  const ids = new Set(rows.map(r => `${r.id}:${r.rev}`));
  return facts
    .filter(f => ids.has(`${f.id}:${f.rev}`))
    .map(f => ({ id: f.id, rev: f.rev, epoch: f.accessEpoch, type: captureSourceType }));
}

export async function checkTeachingResultAuthority<Turn, MemoryBasis extends { objects: Iterable<{ id: string; rev: number; epoch: string; type: string }> }>(
  tx: ReadTransaction,
  params: {
    readonly turnId: string;
    readonly turn: Turn;
    readonly rawManifest: unknown;
    readonly teachingPurpose: string;
    readonly turnAllowed: () => Promise<boolean>;
    readonly resolveMemoryBasis: (manifest: Manifest) => Promise<MemoryBasis | undefined>;
    readonly questionReceiptsCurrent: () => Promise<boolean>;
    readonly savedWitnesses: (inputs: Manifest['inputs']) => Promise<readonly { id: string; rev: number; epoch: string; type: string }[]>;
    readonly confirmSendBasis: (witnesses: Iterable<{ id: string; rev: number; epoch: string; type: string }>, check: CheckNotionRead) => Promise<unknown>;
    readonly check: CheckNotionRead;
  },
) {
  try {
    const manifest = parseManifest(params.rawManifest);
    if (manifest.purpose !== params.teachingPurpose || !(await params.turnAllowed())) {
      return { state: 'withdrawn' } as const;
    }
    const memoryBasis = await params.resolveMemoryBasis(manifest);
    if (!memoryBasis || !(await params.questionReceiptsCurrent())) {
      return { state: 'withdrawn' } as const;
    }
    await params.confirmSendBasis([...(await params.savedWitnesses(manifest.inputs)), ...memoryBasis.objects], params.check);
    return { state: 'authorized', memoryBasis } as const;
  } catch (error) {
    return error instanceof NotionReadUnconfirmed ? ({ state: 'unconfirmed' } as const) : ({ state: 'withdrawn' } as const);
  }
}

class FetchRequired extends Error {}

export type NotionMutatePorts = {
  readonly stale: () => Error;
  readonly makeError: (status: number, message: string) => Error;
  readonly denialOwner: (id: string, epoch: string) => string;
  readonly availablePresets: () => Promise<ReturnType<typeof buildNotionPresets>>;
  readonly selectionAt: (tx: ReadTransaction, id: string) => Promise<NotionSelection | null>;
  readonly live: (tx: ReadTransaction, id: string, epoch: string, watermark: string, page?: string) => Promise<NotionSelection>;
  readonly checkDenial: (tx: ReadTransaction, id: string, epoch: string, page?: string) => Promise<void>;
  readonly assertWatermark: (tx: ReadTransaction, watermark: string) => Promise<void>;
  readonly readOwn: (tx: ReadTransaction, id: FactId) => Promise<FactSnapshot>;
  readonly openOwnerFollowing: (tx: ReadTransaction, id: FactId) => Promise<FactSnapshot>;
  readonly recordReceipt: (tx: DbTransaction, reqId: string, input: Json, save: () => Promise<string>, authorize: () => Promise<void>) => Promise<string>;
  readonly runCmd: (tx: DbTransaction, input: { type: string; id: CommandId; input: Json; actor?: 'companion' }, watermark: string) => Promise<CommandReceipt>;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly providerFetch: <T>(selection: NotionSelection, watermark: string, stream: Parameters<Parameters<typeof prepareSelectedNotionPages>[4]>[0], pageId?: string, supplemental?: boolean) => Promise<T>;
  readonly readRoutedRecovery: (tx: ReadTransaction) => Promise<Parameters<typeof notionBlockRecoveryPages>[1]>;
  readonly reconcileRecovery: (tx: DbTransaction, syncedIds: ReadonlySet<FactId>) => Promise<void>;
};

export function createNotionMutator(ports: NotionMutatePorts) {
  const parseSettings = <T>(read: () => T): T => {
    try {
      return read();
    } catch {
      throw ports.makeError(400, 'Notion 选源格式无效。');
    }
  };

  async function sync(requestId: string, selectionId: string, epoch: string, watermark: string) {
    type SyncReceipt = { selectionId: string; epoch: string; sources: { id: FactId; rev: number }[] };
    async function receipt(tx: DbTransaction, save: () => Promise<SyncReceipt>) {
      const encoded = await ports.recordReceipt(
        tx,
        requestId,
        { action: 'sync', selectionId, epoch, watermark },
        async () => JSON.stringify(await save()),
        async () => {
          await ports.live(tx, selectionId, epoch, watermark);
        },
      );
      const result = JSON.parse(encoded) as SyncReceipt;
      for (const ref of result.sources) await ports.readOwn(tx, ref.id);
      return result;
    }
    try {
      return await ports.lockedTx(tx =>
        receipt(tx, async () => {
          throw new FetchRequired();
        }),
      );
    } catch (error) {
      if (!(error instanceof FetchRequired)) throw error;
    }
    const { selection, before, deniedPages, recoveryPages } = await ports.snapshot(async tx => {
      const sel = await ports.live(tx, selectionId, epoch, watermark);
      if (sel.preset !== 'storage' && sel.preset !== 'learning') {
        throw ports.makeError(422, '短期材料不能同步为长期原件。');
      }
      const denied = await tx.query<{ step_key: string }>(
        `SELECT step_key FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label='notion-access-denial'`,
        [tx.learner, ports.denialOwner(selectionId, epoch)],
      );
      const existing = await notionSources(tx, sel);
      return {
        selection: sel,
        before: existing,
        deniedPages: new Set(denied.rows.map(r => r.step_key)),
        recoveryPages: sel.root.kind === 'data-source' ? notionBlockRecoveryPages(existing, await ports.readRoutedRecovery(tx)) : [],
      };
    });
    const prepared = await prepareSelectedNotionPages(
      selection,
      before[0],
      deniedPages,
      () => new Date().toISOString(),
      (stream, pageId, supplemental) => ports.providerFetch(selection, watermark, stream, pageId, supplemental),
      { pages: recoveryPages, defer: reason => console.warn('Notion 补查延后', reason) },
    ).catch(error => Promise.reject(error instanceof NotionSourceChanged ? ports.stale() : error));

    return ports.lockedTx(tx =>
      receipt(tx, async () => {
        const refs: { id: FactId; rev: number }[] = [];
        const current = await notionSources(tx, selection);
        for (const item of prepared) {
          const prior = current.find((s: { id: FactId; rev: number }) => s.id === item.id);
          if (prior?.rev !== before.find((s: { id: FactId; rev: number }) => s.id === item.id)?.rev) throw ports.stale();
          await ports.checkDenial(tx, selectionId, epoch, item.envelope.externalId);
          const fact = prior && (await ports.readOwn(tx, item.id));
          const input = fact
            ? await prepareNotionRefreshInput(
                { id: item.id, expectedRev: fact.ref.rev, accessEpoch: fact.accessEpoch, selectionId },
                sourceEnvelope(fact.value),
                item.envelope,
              )
            : { ...item, purpose: [...new Set(['storage', ...selection.recipients.map(r => r.purpose)])] };
          const saved = await ports
            .runCmd(
              tx,
              {
                actor: 'companion',
                type: fact ? refreshNotionSourceCommand : captureSourceCommand,
                id: commandId(stableId('notion-sync-row', requestId, item.id)),
                input: input as Json,
              },
              watermark,
            )
            .catch(error =>
              Promise.reject(error instanceof Error && error.message === 'Notion 页面观测已过时或同一版本不一致。' ? ports.stale() : error),
            );
          refs.push({ id: item.id, rev: saved.wrote.find(row => row.id === item.id)?.rev ?? fact!.ref.rev });
        }
        await ports.reconcileRecovery(tx, new Set(refs.map(r => r.id)));
        return { selectionId, epoch, sources: refs };
      }),
    );
  }

  return async function mutate(action: string, raw: Record<string, unknown>, sourceId?: string) {
    const requestId = clientRequest(raw.requestId);
    if (raw.deletionWatermark === undefined) throw ports.makeError(400, '需要设备原始删除水位。');
    const watermark = submittedWatermark(raw);
    const { requestId: _r, deletionWatermark: _w, ...fields } = raw;

    if ((action === 'purpose' || action === 'retract') && sourceId) {
      const { expectedRev, accessEpoch, preset, ...selectionFields } = fields;
      const isPurpose = action === 'purpose';
      const { selectionId, expectedEpoch, recipient } = parseSettings(() => selectionChange(selectionFields));
      if (recipient || (isPurpose ? preset !== 'storage' : preset !== undefined)) {
        throw ports.makeError(400, isPurpose ? '此操作只将该原件收窄为本人存储。' : '此操作仅撤回单个原件。');
      }
      const target = parseSettings(() => notionSourceTarget({ id: sourceId, selectionId, expectedRev, accessEpoch }));
      return ports.lockedTx(async tx => {
        const read = () => ports.openOwnerFollowing(tx, target.id);
        const saved = await ports.recordReceipt(
          tx,
          requestId,
          { action, target, ...(isPurpose ? { preset: 'storage' } : {}), expectedEpoch, watermark },
          async () => {
            const fact = await read();
            if (
              sourceEnvelope(fact.value).sourceSelectionId !== selectionId ||
              fact.ref.rev !== expectedRev ||
              fact.accessEpoch !== accessEpoch
            ) {
              throw ports.stale();
            }
            const receipt = await ports.runCmd(
              tx,
              {
                type: isPurpose ? setNotionPurposeCommand : revokeNotionSourceCommand,
                id: commandId(stableId(isPurpose ? 'notion-purpose' : 'notion-retract', requestId)),
                input: (isPurpose ? { ...target, preset: 'storage' } : target) as Json,
              },
              watermark,
            );
            return String(receipt.wrote[0]?.rev ?? expectedRev);
          },
          async () => {
            await ports.live(tx, selectionId, expectedEpoch, watermark);
          },
        );
        if (!isPurpose) {
          const [row] = await listFactsStatus(tx, [target.id]);
          if (!row || String(row.retractedRev) !== saved) throw ports.stale();
          return { id: sourceId, rev: row.retractedRev, accessEpoch: row.accessEpoch, retracted: true };
        }
        const fact = await read();
        if (String(fact.ref.rev) !== saved || fact.purpose.length !== 1 || fact.purpose[0] !== 'storage') throw ports.stale();
        return { id: sourceId, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, purpose: fact.purpose };
      });
    }

    const change = parseSettings(() => (action === 'grant' ? selectionGrant(fields) : selectionChange(fields)));
    const { selectionId, expectedEpoch } = change;
    if (action === 'sync') {
      if ('recipient' in change) throw ports.makeError(400, '同步仅接受选源标识与代次。');
      return sync(requestId, selectionId, expectedEpoch, watermark);
    }
    if (action !== 'revoke' && action !== 'grant') throw ports.makeError(400, '无效的选源操作。');
    const type = action === 'grant' ? grantNotionSelectionCommand : revokeNotionSelectionCommand;
    return ports.lockedTx(async tx => {
      const epoch = await ports.recordReceipt(
        tx,
        requestId,
        { action, fields: fields as Json, watermark },
        async () => {
          if ('settings' in change) {
            const bad = checkNotionPresetGrant(await ports.availablePresets(), change.settings);
            if (bad) throw ports.makeError(bad.status, bad.message);
          }
          const current = await ports.selectionAt(tx, selectionId);
          if ((current?.selectionEpoch ?? '0') !== expectedEpoch) throw ports.stale();
          if (!current && action === 'revoke') throw ports.makeError(404, '没有该选源。');
          const saved = await ports.runCmd(tx, { type, id: commandId(stableId('notion-choice', requestId)), input: fields as Json }, watermark);
          return String(saved.wrote[0]?.rev ?? expectedEpoch);
        },
        () => ports.assertWatermark(tx, watermark),
      );
      const next = await ports.selectionAt(tx, selectionId);
      if (next?.selectionEpoch !== epoch) throw ports.stale();
      return { selectionId, epoch, active: next.active };
    });
  };
}

export { planNotionBlockRecovery, LifecycleError, UNCONFIRMED_REASON as notionUnconfirmedReason };
