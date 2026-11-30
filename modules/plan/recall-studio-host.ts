import {
  commandId,
  factId,
  isFactUnavailable,
  mapKernelError,
  parseManifest,
  readAvailable,
  readEffectiveDerivation,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type DerivationId,
  type FactId,
  type FactRef,
  type FactSnapshot,
  type Json,
  type Manifest,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';

const firstRevision = 1 as Revision;

export const recallItemId = (turnId: string, version: string, position: number): FactId =>
  factId(stableId('recall-item', turnId, version, String(position)));

export type RecallMountRef = {
  readonly turnId: FactId;
  readonly derivationId: DerivationId;
  readonly itemId: FactId;
};

export type RecallStudioPorts<
  MountT extends RecallMountRef,
  IssuanceT extends {
    readonly turn: { readonly id: FactId; readonly rev: Revision };
    readonly version: string;
    readonly materials: readonly { readonly ref: { readonly id: FactId; readonly rev: Revision }; readonly accessEpoch: Tick }[];
    readonly items: readonly ItemT[];
  },
  ItemT extends { readonly itemId: FactId },
  SubmissionT extends {
    readonly issuance: { readonly id: FactId; readonly rev: Revision };
    readonly itemId: FactId;
    readonly responseId: string;
    readonly answer: string;
    readonly observation: ObsT;
  },
  ObsT extends string,
  CheckT,
  NotionScopeT extends {
    read<R>(
      probe: (tx: ReadTransaction, check: CheckT) => Promise<unknown>,
      commit?: (tx: DbTransaction, check: CheckT) => Promise<R>,
    ): Promise<R>;
  },
  HandleT extends (req: {
    readonly purpose: string;
    readonly type: string;
    readonly id: CommandId;
    readonly input: Json;
  }) => Promise<CommandReceipt>,
> = {
  readonly purpose: string;
  readonly storagePurpose: string;
  readonly slotType: string;
  readonly recallIssuanceType: string;
  readonly recallSubmissionType: string;
  readonly issueRecallCommand: string;
  readonly submitRecallCommand: string;
  readonly helpExposureType: string;
  readonly recallResponseId: string;
  readonly makeError: (status: number, message: string) => Error;
  readonly createRead: (tx: ReadTransaction, use: string) => ReadContext;
  readonly parseRecallMount: (locator: unknown) => MountT;
  readonly recallIssuance: (value: unknown) => IssuanceT;
  readonly recallMountedItem: (issuance: { items: readonly ItemT[]; turn: { id: FactId; rev: Revision }; version: string }, mount: MountT) => ItemT | undefined;
  readonly recallItemView: (mount: MountT, ref: { id: FactId; rev: Revision }, item: ItemT) => unknown;
  readonly recallRevealInput: (body: unknown) => { mount: MountT; requestId: string };
  readonly recallRevealView: (revealId: FactId, item: ItemT) => unknown;
  readonly recallSubmitInput: (body: unknown) => { mount: MountT; requestId: string; answer: string };
  readonly recallSubmission: (value: unknown) => SubmissionT;
  readonly recallTarget: (ref: { id: FactId; rev: Revision }, itemId: FactId) => unknown;
  readonly helpExposure: (value: unknown) => unknown;
  readonly helpExposureRequest: (id: FactId, data: unknown) => { purpose: string; type: string; id: CommandId; input: Json };
  readonly recallDisplayEvent: (exposure: unknown, ref: { id: FactId; rev: Revision }, item: ItemT) => unknown;
  readonly sameHelpRef: (a: { id: FactId; rev: Revision }, b: { id: FactId; rev: Revision }) => boolean;
  readonly parseStudyKit: (raw: unknown) => { questions: readonly { prompt: string; answer: string; rubric?: string }[] } | undefined;
  readonly readTurnSource: (
    tx: ReadTransaction,
    turnSnap: FactSnapshot,
    manifest: Manifest,
    mount: MountT,
    check: CheckT,
  ) => Promise<{ authorized: boolean; attachment?: unknown; materials?: readonly { ref: { id: FactId; rev: Revision }; accessEpoch: Tick }[] | null }>;
  readonly readSubmissionResult: (
    tx: ReadTransaction,
    submission: SubmissionT,
    ref: FactRef,
    item: ItemT,
  ) => Promise<unknown>;
  readonly notionScope: () => NotionScopeT;
  readonly boundHandler: (tx: DbTransaction) => HandleT;
  readonly verifyDisplay?: (receipt: unknown) => Promise<{ mount: MountT; revealId: string } | null>;
};

export function createRecallStudioHost<
  MountT extends RecallMountRef,
  IssuanceT extends {
    readonly turn: { readonly id: FactId; readonly rev: Revision };
    readonly version: string;
    readonly materials: readonly { readonly ref: { readonly id: FactId; readonly rev: Revision }; readonly accessEpoch: Tick }[];
    readonly items: readonly ItemT[];
  },
  ItemT extends { readonly itemId: FactId },
  SubmissionT extends {
    readonly issuance: { readonly id: FactId; readonly rev: Revision };
    readonly itemId: FactId;
    readonly responseId: string;
    readonly answer: string;
    readonly observation: ObsT;
  },
  ObsT extends string,
  CheckT,
  NotionScopeT extends {
    read<R>(
      probe: (tx: ReadTransaction, check: CheckT) => Promise<unknown>,
      commit?: (tx: DbTransaction, check: CheckT) => Promise<R>,
    ): Promise<R>;
  },
  HandleT extends (req: {
    readonly purpose: string;
    readonly type: string;
    readonly id: CommandId;
    readonly input: Json;
  }) => Promise<CommandReceipt>,
>(ports: RecallStudioPorts<MountT, IssuanceT, ItemT, SubmissionT, ObsT, CheckT, NotionScopeT, HandleT>) {
  const input = <T>(parse: () => T): T => {
    try {
      return parse();
    } catch {
      throw ports.makeError(400, '回忆题请求格式无效。');
    }
  };
  const issuanceRef = (mount: MountT) => ({
    id: factId(stableId('recall-issuance', mount.turnId, mount.derivationId)),
    rev: firstRevision,
  });
  const itemFor = (issuance: { items: readonly ItemT[]; turn: { id: FactId; rev: Revision }; version: string }, mount: MountT) => {
    const item = ports.recallMountedItem(issuance, mount);
    if (!item) throw ports.makeError(404, '回忆题与此回合版本不匹配。');
    return item;
  };
  const authorized = <T>(read: () => Promise<T>): Promise<T> =>
    read().catch(error => {
      throw mapKernelError(error, {
        denied: () => ports.makeError(403, '回忆题依据已不可读。'),
        not_found: () => ports.makeError(404, '找不到回忆题记录。'),
      });
    });
  const optionalPinned = async (tx: ReadTransaction, ref: { id: FactId; rev: Revision }) =>
    (await readAvailable(() => ports.createRead(tx, ports.storagePurpose).fact(ref.id, { mode: 'pinned', rev: ref.rev }))) ?? null;

  async function readSource(tx: ReadTransaction, mount: MountT, requireCurrent: boolean, check: CheckT) {
    const row = await readEffectiveDerivation(tx, {
      slotType: ports.slotType,
      slotKey: mount.turnId,
      id: mount.derivationId,
      requireCurrent,
    });
    if (!row) throw ports.makeError(404, '此回合没有可用的回忆题版本。');
    const turn = await ports.createRead(tx, ports.purpose).fact(mount.turnId, { mode: 'following' });
    const manifest = parseManifest(row.manifest);
    const hasTurnInput = manifest.inputs.some(
      entry =>
        entry.kind === 'fact' &&
        entry.id === turn.ref.id &&
        (entry.mode === 'following' || (entry.rev === turn.ref.rev && entry.accessEpoch === turn.accessEpoch)),
    );
    const checked = await ports.readTurnSource(tx, turn, manifest, mount, check);
    if (turn.type !== 'activity.studyTurn' || manifest.purpose !== ports.purpose || !hasTurnInput || !checked.authorized) {
      throw ports.makeError(409, '回忆题的教学依据已变化。');
    }
    return { turn, feedback: row.value, attachment: checked.attachment, materials: checked.materials };
  }

  async function readIssuance(tx: ReadTransaction, mount: MountT, ref: { id: FactId; rev: Revision }, value: unknown, check: CheckT) {
    const issuance = ports.recallIssuance(value);
    const item = itemFor(issuance, mount);
    const { turn } = await readSource(tx, mount, false, check);
    if (!ports.sameHelpRef(turn.ref, issuance.turn)) throw ports.makeError(409, '回忆题的原回合已变化。');
    const read = ports.createRead(tx, ports.storagePurpose);
    for (const w of issuance.materials) {
      if ((await read.fact(w.ref.id, { mode: 'pinned', rev: w.ref.rev })).accessEpoch !== w.accessEpoch) {
        throw ports.makeError(403, '回忆题材料的授权已变化。');
      }
    }
    return { ref, item };
  }

  async function mounted(tx: ReadTransaction, mount: MountT, check: CheckT) {
    const ref = issuanceRef(mount);
    const fact = await optionalPinned(tx, ref);
    if (fact?.type !== ports.recallIssuanceType) throw ports.makeError(404, '这道回忆题尚未发放。');
    return readIssuance(tx, mount, ref, fact.value, check);
  }

  function writtenRef(receipt: CommandReceipt): FactRef {
    const ref = receipt.wrote[0];
    if (receipt.state !== 'done' || !ref) throw ports.makeError(409, '此回忆题操作已失效。');
    return ref;
  }

  function write<T>(
    mount: MountT,
    run: (tx: DbTransaction, handle: HandleT, check: CheckT) => Promise<T>,
    notion = ports.notionScope(),
  ): Promise<T> {
    return authorized(() =>
      notion.read(
        (tx, check) => readSource(tx, mount, false, check),
        (tx, check) =>
          run(tx, ports.boundHandler(tx), check).catch(error => {
            throw mapKernelError(error, {
              duplicate_command: () => ports.makeError(409, '同一请求标识已用于不同回忆题操作。'),
            });
          }),
      ),
    );
  }

  const writeMounted = <T>(
    mount: MountT,
    run: (tx: DbTransaction, handle: HandleT, check: CheckT, opened: { ref: { id: FactId; rev: Revision }; item: ItemT }) => Promise<T>,
  ) => write(mount, async (tx, handle, check) => run(tx, handle, check, await mounted(tx, mount, check)));

  return {
    async mount(locator: unknown, notion = ports.notionScope()) {
      const mount = input(() => ports.parseRecallMount(locator));
      return write(
        mount,
        async (tx, handle, check) => {
          const ref = issuanceRef(mount);
          const existing = await optionalPinned(tx, ref);
          if (existing) {
            if (existing.type !== ports.recallIssuanceType) throw new Error('Invalid Recall issuance identity');
            return ports.recallItemView(mount, ref, (await readIssuance(tx, mount, ref, existing.value, check)).item);
          }
          const { turn, feedback, attachment, materials } = await readSource(tx, mount, true, check);
          const kit = ports.parseStudyKit(feedback && typeof feedback === 'object' && 'studyKit' in feedback ? (feedback as { studyKit?: unknown }).studyKit : null);
          if (!kit) throw ports.makeError(404, '此回合没有可用的回忆题。');
          if (attachment && !materials) throw ports.makeError(409, '本轮选段已无法对应到授权原文。');
          const data = {
            turn: { id: turn.ref.id, rev: turn.ref.rev },
            version: mount.derivationId,
            materials: materials ?? [],
            items: kit.questions.map((q, index) => ({ ...q, itemId: recallItemId(mount.turnId, mount.derivationId, index) })) as unknown as readonly ItemT[],
          };
          const item = itemFor(data, mount);
          writtenRef(
            await handle({
              purpose: ports.purpose,
              type: ports.issueRecallCommand,
              id: commandId(ref.id),
              input: { id: ref.id, data } as unknown as Json,
            }),
          );
          return ports.recallItemView(mount, ref, item);
        },
        notion,
      );
    },
    async get(locator: unknown, notion = ports.notionScope()) {
      const mount = input(() => ports.parseRecallMount(locator));
      return authorized(() =>
        notion.read(async (tx, check) => {
          const { ref, item } = await mounted(tx, mount, check);
          return ports.recallItemView(mount, ref, item);
        }) as Promise<unknown>,
      );
    },
    async readState(locator: unknown) {
      const mount = input(() => ports.parseRecallMount(locator));
      return authorized(() =>
        ports.notionScope().read(async (tx, check) => {
          const { ref, item } = await mounted(tx, mount, check);
          const { rows: [latest] } = await tx.query<{ id: string }>(
            `SELECT r.fact_id AS id FROM fact_revs r JOIN facts f ON f.learner_id=r.learner_id AND f.id=r.fact_id
             JOIN commands c ON c.learner_id=r.learner_id AND c.id=r.command_id
             WHERE r.learner_id=$1 AND f.type=$2 AND r.rev=1 AND r.kind='value' AND r.author='learner'
               AND r.data->'issuance'=$3::jsonb AND r.data->>'itemId'=$4 AND r.data->>'responseId'=$5 AND c.type=$6 AND c.state='done'
             ORDER BY r.tick DESC LIMIT 1`,
            [tx.learner, ports.recallSubmissionType, JSON.stringify(ref), item.itemId, ports.recallResponseId, ports.submitRecallCommand],
          );
          if (!latest) return null;
          const fact = await ports.createRead(tx, ports.storagePurpose).fact(factId(latest.id), { mode: 'pinned', rev: firstRevision });
          const submission = ports.recallSubmission(fact.value);
          return { answer: submission.answer, receipt: await ports.readSubmissionResult(tx, submission, fact.ref, item) };
        }),
      );
    },
    async requestReveal(body: unknown) {
      const { mount, requestId } = input(() => ports.recallRevealInput(body));
      return writeMounted(mount, async (_tx, handle, _check, { ref, item }) => {
        const revealId = factId(stableId('recall-reveal', requestId));
        writtenRef(
          await handle(
            ports.helpExposureRequest(revealId, {
              kind: 'opened',
              mount: ports.recallTarget(ref, item.itemId),
              content: ref,
              step: { kind: 'solution', order: 1 },
              alsoAppliesTo: [],
            }),
          ),
        );
        return ports.recallRevealView(revealId, item);
      });
    },
    async confirmDisplay(receipt: unknown) {
      const witness = await ports.verifyDisplay?.(receipt);
      if (!witness) throw ports.makeError(403, '缺少可信的回忆题显示回执。');
      const mount = input(() => ports.parseRecallMount(witness.mount));
      const revealId = input(() => factId(witness.revealId));
      return writeMounted(mount, async (tx, handle, _check, { ref, item }) => {
        const fact = await optionalPinned(tx, { id: revealId, rev: firstRevision });
        const display = ports.recallDisplayEvent(fact?.type === ports.helpExposureType ? ports.helpExposure(fact.value) : null, ref, item);
        if (!display) throw ports.makeError(409, '显示回执与获准揭示的题项不匹配。');
        return { display: writtenRef(await handle(ports.helpExposureRequest(factId(stableId('recall-display', revealId)), display))) };
      });
    },
    async submit(body: unknown, observation: ObsT) {
      const { mount, requestId, answer } = input(() => ports.recallSubmitInput(body));
      return writeMounted(mount, async (tx, handle, _check, { ref, item }) => {
        const id = factId(stableId('recall-submission', requestId));
        const existing = await optionalPinned(tx, { id, rev: firstRevision });
        const data = {
          issuance: ref,
          itemId: item.itemId,
          responseId: ports.recallResponseId,
          answer,
          observation: existing?.type === ports.recallSubmissionType ? ports.recallSubmission(existing.value).observation : observation,
        } as SubmissionT;
        const receipt = await handle({
          purpose: ports.storagePurpose,
          type: ports.submitRecallCommand,
          id: commandId(id),
          input: { id, data } as unknown as Json,
        });
        return ports.readSubmissionResult(tx, data, writtenRef(receipt), item);
      });
    },
    isUnavailable: isFactUnavailable,
  };
}

export function createRecallHttpView<MountT extends { turnId: string }, NotionT, HeadersT, ItemT, StateT, RevealT extends { revealId: string }, DisplayT, SubmitT>(ports: {
  snapshot: <T>(run: (read: ReadContext) => Promise<T>) => Promise<T>;
  studyTurn: (value: unknown) => { sessionId: string; parentId: string | null };
  studyKit: (value: unknown) => { title: string; lesson: string; questions: readonly unknown[] } | undefined;
  makeError: (status: number, message: string) => Error;
  isNotFound: (error: unknown) => boolean;
  readMount: (value: unknown) => MountT;
  readRequestId: (value: unknown) => string;
  parseDisplayBody: (body: Record<string, unknown>, headers: HeadersT) => { mount: MountT; revealId: string; requestId: string; token: string };
  signReveal: (grant: { sessionId: string; mount: MountT; revealId: string; requestId: string }) => string;
  service: {
    get: (mount: unknown, notion: NotionT) => Promise<ItemT>;
    mount: (mount: unknown, notion: NotionT) => Promise<ItemT>;
    readState: (mount: MountT) => Promise<StateT>;
    requestReveal: (body: Record<string, unknown>) => Promise<RevealT>;
    confirmDisplay: (receipt: unknown) => Promise<DisplayT>;
    submit: (body: Record<string, unknown>) => Promise<SubmitT>;
  };
}) {
  const { service, studyTurn, studyKit, readMount, readRequestId, parseDisplayBody } = ports;
  async function requireSessionTurn(sessionId: string, turnId: string) {
    await ports.snapshot(async read => {
      const root = await read.fact(factId(sessionId), { mode: 'following' });
      const turn = sessionId === turnId ? root : await read.fact(factId(turnId), { mode: 'following' });
      if (root.type !== 'activity.studyTurn' || turn.type !== root.type ||
          studyTurn(root.value).sessionId !== sessionId || studyTurn(root.value).parentId !== null ||
          studyTurn(turn.value).sessionId !== sessionId) throw ports.makeError(404, '回忆题不属于该会话。');
    }).catch(error => {
      throw mapKernelError(error, {
        not_found: () => ports.makeError(404, '回忆题不属于该会话。'),
        denied: () => ports.makeError(403, '回忆题依据已不可读。'),
      });
    });
  }

  return {
    async project(sessionId: string, turnId: string, derivationId: string, rawKit: unknown, notion: NotionT) {
      if (rawKit === undefined) return undefined;
      const kit = studyKit(rawKit);
      if (!kit) throw ports.makeError(409, '此会话的回忆题格式无效。');
      await requireSessionTurn(sessionId, turnId);
      const items = [];
      for (const index of kit.questions.keys()) {
        const mount = { turnId, derivationId, itemId: recallItemId(turnId, derivationId, index) };
        try {
          items.push(await service.get(mount, notion));
        } catch (error) {
          if (index !== 0 || !ports.isNotFound(error)) throw error;
          // One mount seals this version's complete set of items.
          items.push(await service.mount(mount, notion));
        }
      }
      return { title: kit.title, lesson: kit.lesson, items };
    },
    async readState(sessionId: string, query: URLSearchParams) {
      if (query.size !== 3) throw ports.makeError(400, '回忆题挂载标识无效。');
      const mount = readMount(Object.fromEntries(query));
      await requireSessionTurn(sessionId, mount.turnId);
      return service.readState(mount);
    },
    async reveal(sessionId: string, body: Record<string, unknown>) {
      const mount = readMount(body.mount);
      const requestId = readRequestId(body.requestId);
      await requireSessionTurn(sessionId, mount.turnId);
      const data = await service.requestReveal(body);
      return { data, token: ports.signReveal({ sessionId, mount, revealId: data.revealId, requestId }) };
    },
    async display(sessionId: string, body: Record<string, unknown>, headers: HeadersT) {
      const { mount, revealId, requestId, token } = parseDisplayBody(body, headers);
      await requireSessionTurn(sessionId, mount.turnId);
      return service.confirmDisplay({ sessionId, mount, revealId, requestId, token });
    },
    async submit(sessionId: string, body: Record<string, unknown>) {
      const mount = readMount(body.mount);
      await requireSessionTurn(sessionId, mount.turnId);
      // This host cannot account for all pre-submission help channels.
      return service.submit(body);
    },
  };
}
