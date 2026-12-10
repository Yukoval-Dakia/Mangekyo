import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { studyKit } from '@mangekyo/teaching/study-kit';
import {
  commandId,
  factId,
  mapKernelError,
  parseManifest,
  readAvailable,
  readEffectiveDerivation,
  stableId,
  type CommandHooks,
  type CommandReceipt,
  type Db,
  type DbTransaction,
  type ExternalSourceCheck,
  type ExternalSourceReadScope,
  type FactId,
  type FactRef,
  type Json,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel/host-api';
import { helpExposure, helpExposureRequest, helpExposureType, sameHelpRef } from '@mangekyo/module-activity/views/help-exposure-values';
import { readActivityHelpEvents, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import {
  displaySigner, parseDisplayBody, readMount, readRequestId, RecallRequestError, verifyDisplayReceipt,
} from '@mangekyo/module-activity/views/recall-http-support';
import {
  issueRecallCommand, recallIssuance, recallIssuanceType, recallResponseId, recallSubmission, recallSubmissionType, submitRecallCommand,
} from '@mangekyo/module-activity/views/recall-values';
import {
  parseRecallMount, recallDisplayEvent, recallItemView, recallMountedItem, recallResultView, recallRevealInput, recallRevealView,
  recallSubmitInput, recallTarget, type RecallMount,
} from '@mangekyo/module-activity/views/recall';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { workspaceGrantChecker } from '../core/harness.ts';
import { purpose, slotType, storageRead, studioHost, studioLearner, teachingRead } from '../core/identity.ts';
import { attachmentSources, teachingOrigin } from '../core/reading.ts';
import { findLatestRecallSubmission } from '@mangekyo/module-activity/views/recall-submission';
import { teachingResultAuthority } from '../knowledge/source-read.ts';

export { RecallRequestError, recallDisplayToken } from '@mangekyo/module-activity/views/recall-http-support';

const firstRev = 1 as Revision;
export const recallItemId = (turnId: string, version: string, position: number): FactId =>
  factId(stableId('recall-item', turnId, version, String(position)));

type Issuance = ReturnType<typeof recallIssuance>;
type Item = Issuance['items'][number];
type Submission = ReturnType<typeof recallSubmission>;

async function resultFor(tx: ReadTransaction, submission: Submission, ref: FactRef, item: Item) {
  const admission = await readActivitySubmissionBirth(tx, ref, recallSubmissionType);
  if (!admission) throw new RecallRequestError(409, '回忆题交答尚未确认。');
  const review = await readActivityHelpEvents(tx, storageRead(tx), {
    activities: [submission.issuance.id],
    cutoff: admission.tick,
    mode: 'pinned',
    issuance: submission.issuance,
  });
  return recallResultView(submission, ref, item, admission.tick, review);
}

export function openRecall(
  db: Db,
  activity: LoadedModule,
  options: {
    hooks?: CommandHooks;
    verifyDisplay?: (receipt: unknown) => Promise<{ mount: RecallMount; revealId: string } | null>;
  } = {},
) {
  const host = studioHost(db);
  const hooks = options.hooks ?? createStudioCommandHooks();
  const input = <T>(parse: () => T): T => {
    try {
      return parse();
    } catch {
      throw new RecallRequestError(400, '回忆题请求格式无效。');
    }
  };
  const issuanceRef = (mount: RecallMount) => ({
    id: factId(stableId('recall-issuance', mount.turnId, mount.derivationId)),
    rev: firstRev,
  });
  const itemFor = (issuance: { items: readonly Item[]; turn: { id: FactId; rev: Revision }; version: string }, mount: RecallMount) => {
    const item = recallMountedItem(issuance, mount);
    if (!item) throw new RecallRequestError(404, '回忆题与此回合版本不匹配。');
    return item;
  };
  const authorized = <T>(read: () => Promise<T>): Promise<T> =>
    read().catch(error => {
      throw mapKernelError(error, {
        denied: () => new RecallRequestError(403, '回忆题依据已不可读。'),
        not_found: () => new RecallRequestError(404, '找不到回忆题记录。'),
      });
    });
  const optionalPinned = async (tx: ReadTransaction, ref: { id: FactId; rev: Revision }) =>
    (await readAvailable(() => storageRead(tx).fact(ref.id, { mode: 'pinned', rev: ref.rev }))) ?? null;
  const scopedRead = <T>(
    locator: unknown,
    run: (tx: ReadTransaction, mount: RecallMount, check: ExternalSourceCheck) => Promise<T>,
    scope = externalSourceReadScope(db, studioLearner),
  ) =>
    authorized(() =>
      scope.read((tx, check) =>
        run(
          tx,
          input(() => parseRecallMount(locator)),
          check,
        ),
      ),
    );

  async function readSource(tx: ReadTransaction, mount: RecallMount, requireCurrent: boolean, check: ExternalSourceCheck) {
    const row = await readEffectiveDerivation(tx, { slotType, slotKey: mount.turnId, id: mount.derivationId, requireCurrent });
    if (!row) throw new RecallRequestError(404, '此回合没有可用的回忆题版本。');
    const turn = await teachingRead(tx).fact(mount.turnId, { mode: 'following' });
    const manifest = parseManifest(row.manifest);
    const hasTurnInput = manifest.inputs.some(
      e =>
        e.kind === 'fact' &&
        e.id === turn.ref.id &&
        (e.mode === 'following' || (e.rev === turn.ref.rev && e.accessEpoch === turn.accessEpoch)),
    );
    const submission = studyTurn(turn.value);
    const origin = await teachingOrigin(tx, submission);
    const authority = await teachingResultAuthority(tx, mount.turnId, submission, manifest, workspaceGrantChecker(tx), check, origin);
    const materials = origin.attachment ? await attachmentSources(tx, origin.attachment) : undefined;
    if (turn.type !== 'activity.studyTurn' || manifest.purpose !== purpose || !hasTurnInput || authority.state !== 'authorized')
      throw new RecallRequestError(409, '回忆题的教学依据已变化。');
    return { turn, feedback: row.value, attachment: origin.attachment, materials: materials?.witnesses ?? null };
  }

  async function readIssuance(
    tx: ReadTransaction,
    mount: RecallMount,
    ref: { id: FactId; rev: Revision },
    value: unknown,
    check: ExternalSourceCheck,
  ) {
    const issuance = recallIssuance(value);
    const item = itemFor(issuance, mount);
    const { turn } = await readSource(tx, mount, false, check);
    if (!sameHelpRef(turn.ref, issuance.turn)) throw new RecallRequestError(409, '回忆题的原回合已变化。');
    const read = storageRead(tx);
    for (const w of issuance.materials) {
      if ((await read.fact(w.ref.id, { mode: 'pinned', rev: w.ref.rev })).accessEpoch !== w.accessEpoch)
        throw new RecallRequestError(403, '回忆题材料的授权已变化。');
    }
    return { ref, item };
  }

  async function mounted(tx: ReadTransaction, mount: RecallMount, check: ExternalSourceCheck) {
    const ref = issuanceRef(mount);
    const fact = await optionalPinned(tx, ref);
    if (fact?.type !== recallIssuanceType) throw new RecallRequestError(404, '这道回忆题尚未发放。');
    return readIssuance(tx, mount, ref, fact.value, check);
  }

  const writtenRef = (receipt: CommandReceipt): FactRef => {
    const ref = receipt.wrote[0];
    if (receipt.state !== 'done' || !ref) throw new RecallRequestError(409, '此回忆题操作已失效。');
    return ref;
  };
  const write = <T>(
    mount: RecallMount,
    run: (tx: DbTransaction, handle: ReturnType<typeof host.boundHandler>, check: ExternalSourceCheck) => Promise<T>,
    scope = externalSourceReadScope(db, studioLearner),
  ) =>
    authorized(() =>
      scope.read(
        (tx, check) => readSource(tx, mount, false, check),
        (tx, check) =>
          run(tx, host.boundHandler([activity], hooks, tx), check).catch(error => {
            throw mapKernelError(error, { duplicate_command: () => new RecallRequestError(409, '同一请求标识已用于不同回忆题操作。') });
          }),
      ),
    );
  const writeMounted = <T>(
    mount: RecallMount,
    run: (
      tx: DbTransaction,
      handle: ReturnType<typeof host.boundHandler>,
      check: ExternalSourceCheck,
      opened: { ref: { id: FactId; rev: Revision }; item: Item },
    ) => Promise<T>,
  ) => write(mount, async (tx, handle, check) => run(tx, handle, check, await mounted(tx, mount, check)));

  return {
    mount: (locator: unknown, scope = externalSourceReadScope(db, studioLearner)) =>
      write(
        input(() => parseRecallMount(locator)),
        async (tx, handle, check) => {
          const mount = parseRecallMount(locator);
          const ref = issuanceRef(mount);
          const existing = await optionalPinned(tx, ref);
          if (existing) {
            if (existing.type !== recallIssuanceType) throw new Error('Invalid Recall issuance identity');
            return recallItemView(mount, ref, (await readIssuance(tx, mount, ref, existing.value, check)).item);
          }
          const { turn, feedback, attachment, materials } = await readSource(tx, mount, true, check);
          const kit = studyKit(
            feedback && typeof feedback === 'object' && 'studyKit' in feedback ? (feedback as { studyKit?: unknown }).studyKit : null,
          );
          if (!kit) throw new RecallRequestError(404, '此回合没有可用的回忆题。');
          if (attachment && !materials) throw new RecallRequestError(409, '本轮选段已无法对应到授权原文。');
          const data = {
            turn: { id: turn.ref.id, rev: turn.ref.rev },
            version: mount.derivationId,
            materials: materials ?? [],
            items: kit.questions.map((q, index) => ({ ...q, itemId: recallItemId(mount.turnId, mount.derivationId, index) })),
          };
          const item = itemFor(data, mount);
          writtenRef(
            await handle({ purpose, type: issueRecallCommand, id: commandId(ref.id), input: { id: ref.id, data } as unknown as Json }),
          );
          return recallItemView(mount, ref, item);
        },
        scope,
      ),
    get: (locator: unknown, scope?: ExternalSourceReadScope) =>
      scopedRead(
        locator,
        async (tx, mount, check) => {
          const { ref, item } = await mounted(tx, mount, check);
          return recallItemView(mount, ref, item);
        },
        scope,
      ),
    readState: (locator: unknown) =>
      scopedRead(locator, async (tx, mount, check) => {
        const { ref, item } = await mounted(tx, mount, check);
        const {
          rows: [latest],
        } = await findLatestRecallSubmission(
          tx,
          recallSubmissionType,
          JSON.stringify(ref),
          item.itemId,
          recallResponseId,
          submitRecallCommand,
        );
        if (!latest) return null;
        const fact = await storageRead(tx).fact(factId(latest.id), { mode: 'pinned', rev: firstRev });
        const submission = recallSubmission(fact.value);
        return { answer: submission.answer, receipt: await resultFor(tx, submission, fact.ref, item) };
      }),
    requestReveal(body: unknown) {
      const { mount, requestId } = input(() => recallRevealInput(body));
      return writeMounted(mount, async (_tx, handle, _check, { ref, item }) => {
        const revealId = factId(stableId('recall-reveal', requestId));
        writtenRef(
          await handle(
            helpExposureRequest(revealId, {
              kind: 'opened',
              mount: recallTarget(ref, item.itemId),
              content: ref,
              step: { kind: 'solution', order: 1 },
              alsoAppliesTo: [],
            }),
          ),
        );
        return recallRevealView(revealId, item);
      });
    },
    async confirmDisplay(receipt: unknown) {
      const witness = await options.verifyDisplay?.(receipt);
      if (!witness) throw new RecallRequestError(403, '缺少可信的回忆题显示回执。');
      const mount = input(() => parseRecallMount(witness.mount));
      const revealId = input(() => factId(witness.revealId));
      return writeMounted(mount, async (tx, handle, _check, { ref, item }) => {
        const fact = await optionalPinned(tx, { id: revealId, rev: firstRev });
        const display = recallDisplayEvent(fact?.type === helpExposureType ? helpExposure(fact.value) : null, ref, item);
        if (!display) throw new RecallRequestError(409, '显示回执与获准揭示的题项不匹配。');
        return { display: writtenRef(await handle(helpExposureRequest(factId(stableId('recall-display', revealId)), display))) };
      });
    },
    submit(body: unknown, observation: Submission['observation'] = 'unknown') {
      const { mount, requestId, answer } = input(() => recallSubmitInput(body));
      return writeMounted(mount, async (tx, handle, _check, { ref, item }) => {
        const id = factId(stableId('recall-submission', requestId));
        const existing = await optionalPinned(tx, { id, rev: firstRev });
        const data: Submission = {
          issuance: ref,
          itemId: item.itemId,
          responseId: recallResponseId,
          answer,
          observation: existing?.type === recallSubmissionType ? recallSubmission(existing.value).observation : observation,
        };
        const receipt = await handle({
          purpose: storagePurpose,
          type: submitRecallCommand,
          id: commandId(id),
          input: { id, data } as unknown as Json,
        });
        return resultFor(tx, data, writtenRef(receipt), item);
      });
    },
  };
}

export function openRecallHttp(db: Db, activity: LoadedModule, hooks?: CommandHooks) {
  const sign = displaySigner(studioLearner, randomBytes(32));
  const host = studioHost(db);
  const service = openRecall(db, activity, {
    ...(hooks ? { hooks } : {}),
    verifyDisplay: async receipt => verifyDisplayReceipt(receipt, sign),
  });

  const withTurn = async <T>(sessionId: string, turnId: string, run: () => Promise<T>) => {
    await host
      .snapshot(async tx => {
        const read = host.read(tx, purpose);
        const root = await read.fact(factId(sessionId), { mode: 'following' });
        const turn = sessionId === turnId ? root : await read.fact(factId(turnId), { mode: 'following' });
        if (
          root.type !== 'activity.studyTurn' ||
          turn.type !== root.type ||
          studyTurn(root.value).sessionId !== sessionId ||
          studyTurn(root.value).parentId !== null ||
          studyTurn(turn.value).sessionId !== sessionId
        )
          throw new RecallRequestError(404, '回忆题不属于该会话。');
      })
      .catch(error => {
        throw mapKernelError(error, {
          not_found: () => new RecallRequestError(404, '回忆题不属于该会话。'),
          denied: () => new RecallRequestError(403, '回忆题依据已不可读。'),
        });
      });
    return run();
  };

  return {
    async project(sessionId: string, turnId: string, derivationId: string, rawKit: unknown, scope: ExternalSourceReadScope) {
      if (rawKit === undefined) return undefined;
      const kit = studyKit(rawKit);
      if (!kit) throw new RecallRequestError(409, '此会话的回忆题格式无效。');
      return withTurn(sessionId, turnId, async () => {
        const items = [];
        for (const index of kit.questions.keys()) {
          const mount = { turnId, derivationId, itemId: recallItemId(turnId, derivationId, index) };
          try {
            items.push(await service.get(mount, scope));
          } catch (error) {
            if (index !== 0 || !(error instanceof RecallRequestError && error.status === 404)) throw error;
            items.push(await service.mount(mount, scope));
          }
        }
        return { title: kit.title, lesson: kit.lesson, items };
      });
    },
    readState(sessionId: string, query: URLSearchParams) {
      if (query.size !== 3) throw new RecallRequestError(400, '回忆题挂载标识无效。');
      const mount = readMount(Object.fromEntries(query));
      return withTurn(sessionId, mount.turnId, () => service.readState(mount));
    },
    reveal(sessionId: string, body: Record<string, unknown>) {
      const mount = readMount(body.mount);
      const requestId = readRequestId(body.requestId);
      return withTurn(sessionId, mount.turnId, async () => {
        const data = await service.requestReveal(body);
        return { data, token: sign({ sessionId, mount, revealId: data.revealId, requestId }).toString('hex') };
      });
    },
    display(sessionId: string, body: Record<string, unknown>, headers: IncomingHttpHeaders) {
      const parsed = parseDisplayBody(body, headers);
      return withTurn(sessionId, parsed.mount.turnId, () => service.confirmDisplay({ sessionId, ...parsed }));
    },
    submit: (sessionId: string, body: Record<string, unknown>) =>
      withTurn(sessionId, readMount(body.mount).turnId, () => service.submit(body)),
  };
}

export type RecallHttp = ReturnType<typeof openRecallHttp>;
