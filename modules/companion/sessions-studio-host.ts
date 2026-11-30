import {
  commandId,
  factId,
  isFactUnavailable,
  listCurrentSlotFacts,
  listFactsStatus,
  parseManifest,
  readAvailable,
  stableId,
  type CommandHandler,
  type CommandId,
  type Db,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type Manifest,
  type ReadTransaction,
} from '@mangekyo/kernel';
import {
  isStudyCaseId,
  matchesStudyTurnReplay,
  requestedStudyBackgroundUnderstanding,
  studyAttachmentRequest,
  studyCurrentObjectRequest,
  studyMcpGrants,
  studyTurn,
  turnResearchAccess,
  type StudyTurnReplay,
} from '@mangekyo/module-activity/facts/values';
import { describeBasisFact } from '@mangekyo/module-learner/facts/record-flow';

export type SessionTurnStatus = 'pending' | 'ready' | 'failed' | 'unknown';

export type SessionTurnView<DisplayTurnT> = {
  id: string;
  submission: ReturnType<typeof studyTurn>;
  backgroundUnderstanding?: ReturnType<typeof turnResearchAccess>;
  feedback: DisplayTurnT | null;
  derivationId: string | null;
  status: SessionTurnStatus;
  error?: string;
};

export async function fenceTeachingCutoverHost(
  lockedTx: <T>(run: (tx: ReadTransaction & { withLearnerWrite: (fn: (tick: string) => Promise<void>) => Promise<void> }) => Promise<T>) => Promise<T>,
  slotType: string,
  confirmMessage: string,
) {
  await lockedTx(async tx => {
    const gate = await tx.query(`SELECT 1 FROM pg_trigger WHERE tgrelid='fact_revs'::regclass AND tgname='studio_confirmed_teaching'`);
    if (!gate.rowCount) {
      await tx.query(`
      CREATE FUNCTION studio_confirmed_teaching() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.rev=1 AND (NEW.data->>'accountConfirmation' IS DISTINCT FROM '1' OR NEW.data->>'accountRevision' IS NULL)
          AND EXISTS (SELECT 1 FROM facts f WHERE (f.learner_id,f.id)=(NEW.learner_id,NEW.fact_id) AND f.type='activity.studyTurn')
          AND (NEW.data ?| ARRAY['attachment','jitContextVersion','accountRevision'] OR EXISTS (
            SELECT 1 FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
            WHERE (f.learner_id,f.id)=(NEW.learner_id,NEW.data->>'sessionId')
              AND r.data ?| ARRAY['attachment','jitContextVersion','accountRevision'])) THEN
          RAISE EXCEPTION 'Protected teaching turn requires learner-confirmed account' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
      END $$`);
      await tx.query(`CREATE TRIGGER studio_confirmed_teaching BEFORE INSERT ON fact_revs FOR EACH ROW EXECUTE FUNCTION studio_confirmed_teaching()`);
    }
    const { rows } = await tx.query<{ id: string }>(
      `SELECT w.slot_key AS id FROM work w
       JOIN facts f ON (f.learner_id,f.id)=(w.learner_id,w.slot_key) AND f.type='activity.studyTurn'
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN facts origin ON (origin.learner_id,origin.id)=(f.learner_id,r.data->>'sessionId')
       JOIN fact_revs root ON (root.learner_id,root.fact_id,root.rev)=(origin.learner_id,origin.id,origin.current_rev)
       WHERE w.learner_id=$1 AND w.slot_type=$2 AND w.state='ready' AND r.data->>'accountConfirmation' IS DISTINCT FROM '1'
         AND (r.data ?| ARRAY['attachment','jitContextVersion','accountRevision']
           OR root.data ?| ARRAY['attachment','jitContextVersion','accountRevision'])`,
      [tx.learner, slotType],
    );
    const ids = rows.map(row => row.id);
    if (!ids.length) return;
    await tx.withLearnerWrite(async tick => {
      await tx.query(
        `UPDATE work SET state='blocked',execution_ref=NULL WHERE learner_id=$1 AND slot_type=$2
         AND slot_key=ANY($3::text[]) AND state='ready'`,
        [tx.learner, slotType, ids],
      );
      await tx.query(
        `UPDATE slot_state SET pending='none',changed_tick=$4,last_error=$5
         WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[])`,
        [tx.learner, slotType, ids, tick, JSON.stringify({ status: 'failed', message: confirmMessage })],
      );
    });
  });
}

export type SessionViewPorts<
  DisplayTurnT extends {
    action?: string;
    writes?: readonly WriteReceiptT[];
    workspaceBasis?: readonly ({ id: string; rev: number; epoch: string; title?: string; kind?: string } & Record<string, unknown>)[];
    studyKit?: unknown;
  },
  WriteReceiptT extends { id: string; rev: number; memory?: unknown; page?: { status: "saved"; undo_token: string } | { status: "proposed"; proposalId: string }; relation?: { status?: string } },
  WriteViewT,
  CheckT,
  MountSnapshotT,
> = {
  readonly slotType: string;
  readonly learner: LearnerId;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly readOwnStudyTurn: (tx: ReadTransaction, id: string) => Promise<FactSnapshot>;
  readonly attachmentCurrent: (tx: ReadTransaction, turn: ReturnType<typeof studyTurn>) => Promise<boolean>;
  readonly grantChecker: (tx: ReadTransaction) => (turn: ReturnType<typeof studyTurn>) => Promise<boolean>;
  readonly resolveTurnAuthority: (
    tx: ReadTransaction,
    turnId: string,
    submission: ReturnType<typeof studyTurn>,
    manifest: unknown,
    allowed: boolean,
    grantCurrent: (turn: ReturnType<typeof studyTurn>) => Promise<boolean>,
    check?: CheckT,
  ) => Promise<'authorized' | 'unconfirmed' | 'withdrawn'>;
  readonly unavailableReply: (model: string, unconfirmed?: boolean) => DisplayTurnT;
  readonly isCrisisText: (text: string) => boolean;
  readonly needsCurrentFact: (write: WriteReceiptT) => boolean;
  readonly areMemoryClaimsCurrent: (tx: ReadTransaction, ids: readonly string[], factType: string) => Promise<boolean>;
  readonly isTextbookUndone: (tx: ReadTransaction, undoToken: string) => Promise<boolean>;
  readonly projectStaleWrite: (write: WriteReceiptT, retracted: boolean, undone: boolean) => WriteViewT;
  readonly revokedReplyWrites: (writes: readonly WriteReceiptT[]) => WriteReceiptT[];
  readonly recoverMemoryReceipts: (tx: ReadTransaction, ids: readonly string[]) => Promise<Map<string, WriteReceiptT[]>>;
  readonly turnArtifacts: (tx: ReadTransaction, session: string, turnId: string, check: CheckT) => Promise<{ snapshots: readonly MountSnapshotT[]; unconfirmed: readonly string[] }>;
  readonly checkNotionFact: (fact: FactSnapshot, check: CheckT) => Promise<void>;
  readonly projectTeachingFeedback: (value: DisplayTurnT, projectedRecall?: unknown) => Omit<DisplayTurnT, "studyKit" | "classroomPlan" | "trace" | "writes">;
  readonly currentObjectAlias: (kind: NonNullable<ReturnType<typeof studyTurn>['currentObject']>['kind']) => string;
  readonly mountPermissionFields: (unconfirmed: readonly string[], knownMounts: ReadonlySet<string>) => { unconfirmedMountIds?: readonly string[]; revokedMountIds?: readonly string[] };
};

export function createSessionReadEngine<
  DisplayTurnT extends {
    action?: string;
    writes?: readonly WriteReceiptT[];
    workspaceBasis?: readonly ({ id: string; rev: number; epoch: string; title?: string; kind?: string } & Record<string, unknown>)[];
    studyKit?: unknown;
  },
  WriteReceiptT extends { id: string; rev: number; memory?: unknown; page?: { status: "saved"; undo_token: string } | { status: "proposed"; proposalId: string }; relation?: { status?: string } },
  WriteViewT,
  CheckT,
  MountSnapshotT extends { mountId: string },
>(ports: SessionViewPorts<DisplayTurnT, WriteReceiptT, WriteViewT, CheckT, MountSnapshotT>) {
  async function requireSessionTurn(tx: ReadTransaction, id: string) {
    try {
      return await ports.readOwnStudyTurn(tx, id);
    } catch (error) {
      if (isFactUnavailable(error)) {
        throw ports.makeError(409, '本次教学引用的依据已经变更。请重新开始一轮。');
      }
      throw error;
    }
  }

  async function history(tx: ReadTransaction, session: string, check?: CheckT): Promise<SessionTurnView<DisplayTurnT>[]> {
    const rows = await listCurrentSlotFacts(tx, {
      factType: 'activity.studyTurn',
      slotType: ports.slotType,
      keyField: 'sessionId',
      keyValue: session,
      limit: 1000,
    });
    const result: SessionTurnView<DisplayTurnT>[] = [];
    const grantCurrent = ports.grantChecker(tx);
    let materialAvailable = true;
    for (const row of rows) {
      const snapshot = await requireSessionTurn(tx, row.id);
      const stored = studyTurn(snapshot.value);
      if (!stored.parentId && stored.attachment) {
        materialAvailable = (await ports.attachmentCurrent(tx, stored)) && (await grantCurrent(stored));
      }
      const { attachment: _attachment, ...withoutAttachment } = stored;
      const submission = stored.classroom ? { ...withoutAttachment, answer: null } : materialAvailable ? stored : withoutAttachment;
      const authority = row.value
        ? await ports.resolveTurnAuthority(tx, row.id, stored, row.manifest, materialAvailable, grantCurrent, check)
        : 'withdrawn';
      let feedback = authority === 'authorized' ? (row.value as DisplayTurnT | null) : null;
      if (!feedback && row.settled) feedback = ports.unavailableReply(submission.model, authority === 'unconfirmed');
      const isCrisis = Boolean(((row.value ?? feedback) as { carePause?: unknown } | null)?.carePause);
      result.push({
        id: row.id,
        submission,
        ...(submission.caseId === 'companion' && !isCrisis ? { backgroundUnderstanding: turnResearchAccess(snapshot) } : {}),
        feedback,
        derivationId: row.derivationId,
        status: row.error?.status ?? (feedback ? 'ready' : 'pending'),
        ...(row.error ? { error: row.error.message } : {}),
      });
    }
    return result;
  }

  async function recentConversations(tx: ReadTransaction) {
    const { rows } = await tx.query<{ id: string; isCrisis: boolean }>(
      `SELECT r.data->>'sessionId' AS id, COALESCE(d.value ? 'carePause', FALSE) AS "isCrisis" FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       LEFT JOIN slot_state s ON s.learner_id=f.learner_id AND s.slot_type=$2 AND s.slot_key=r.data->>'sessionId'
       LEFT JOIN derivations d ON d.learner_id=s.learner_id AND d.id=COALESCE(s.current_id, s.last_id)
       WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND f.retracted_rev IS NULL
         AND r.data->>'caseId' IN ('companion','riding') AND NOT (r.data ? 'classroom')
       GROUP BY r.data->>'sessionId', COALESCE(d.value ? 'carePause', FALSE) ORDER BY MAX(f.created_tick) DESC LIMIT 100`,
      [ports.learner, ports.slotType],
    );
    const result = [];
    for (const row of rows) {
      const fact = await readAvailable(() => ports.readOwnStudyTurn(tx, row.id));
      if (!fact) continue;
      const root = studyTurn(fact.value);
      if (row.isCrisis || ports.isCrisisText(root.answer ?? '')) {
        result.push({ id: row.id, title: '安全支持对话', caseId: root.caseId });
      } else if (root.answer) {
        result.push({ id: row.id, title: root.answer.slice(0, 100), caseId: root.caseId });
      }
    }
    return result;
  }

  async function projectWrites(tx: ReadTransaction, writes: readonly WriteReceiptT[]): Promise<WriteViewT[]> {
    const ids = writes.filter(ports.needsCurrentFact).map(write => write.id);
    if (!ids.length) return writes as unknown as WriteViewT[];
    const facts = new Map((await listFactsStatus(tx, ids)).map(row => [row.id, row]));
    return Promise.all(
      writes.map(async write => {
        const fact = facts.get(factId(write.id));
        const savedPage = write.page?.status === 'saved' ? write.page : undefined;
        const checkMemory = write.memory && !savedPage && write.relation?.status !== 'saved';
        if (
          fact &&
          fact.retractedRev === null &&
          fact.currentRev === write.rev &&
          (!checkMemory || (await ports.areMemoryClaimsCurrent(tx, [write.id], fact.type)))
        ) {
          return write as unknown as WriteViewT;
        }
        const undone = Boolean(savedPage && (await ports.isTextbookUndone(tx, savedPage.undo_token)));
        return ports.projectStaleWrite(write, Boolean(fact?.retractedRev), undone);
      }),
    );
  }

  async function recoverRevokedReceipts(tx: ReadTransaction, turnIds: string[]) {
    if (!turnIds.length) return new Map<string, WriteReceiptT[]>();
    const { rows } = await tx.query<{ id: string; writes: WriteReceiptT[] }>(
      `SELECT s.slot_key AS id, d.value->'writes' AS writes FROM slot_state s
       JOIN derivations d ON d.learner_id=s.learner_id AND d.id=s.last_id
       WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=ANY($3::text[]) AND jsonb_typeof(d.value->'writes')='array'`,
      [tx.learner, ports.slotType, turnIds],
    );
    return new Map(rows.map(({ id, writes }) => [id, ports.revokedReplyWrites(writes)]));
  }

  async function readableTurnMounts(tx: ReadTransaction, session: string, timeline: readonly SessionTurnView<DisplayTurnT>[], check: CheckT) {
    const last = timeline.at(-1);
    const visible = timeline.filter(row => row.feedback || (row === last && row.status === 'pending'));
    return new Map(await Promise.all(visible.map(async row => [row.id, await ports.turnArtifacts(tx, session, row.id, check)] as const)));
  }

  async function enrichWorkspaceBasis(tx: ReadTransaction, timeline: readonly SessionTurnView<DisplayTurnT>[], check: CheckT) {
    const wanted = new Map(
      timeline.flatMap(t => (t.feedback?.workspaceBasis ?? []).filter(w => !w.title).map(w => [`${w.id}:${w.rev}:${w.epoch}`, w])),
    );
    if (!wanted.size) return;
    const { rows } = await tx.query<{ id: string; type: string; purpose: readonly string[]; epoch: string; rev: number; data: FactSnapshot['value'] }>(
      `SELECT f.id, f.type, f.purpose, f.access_epoch::text AS epoch, r.rev, r.data
       FROM unnest($2::text[], $3::int[]) AS req(id, rev) JOIN facts f ON f.learner_id=$1 AND f.id=req.id
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev)=(f.learner_id, f.id, req.rev)
       WHERE f.retracted_rev IS NULL AND r.kind='value' AND ('teaching'=ANY(f.purpose) OR 'all'=ANY(f.purpose))`,
      [tx.learner, [...wanted.values()].map(w => w.id), [...wanted.values()].map(w => w.rev)],
    );
    const meta = new Map<string, { title?: string; kind?: string }>();
    for (const row of rows) {
      if (!wanted.has(`${row.id}:${row.rev}:${row.epoch}`)) continue;
      const fact = {
        type: row.type,
        ref: { learner: tx.learner, id: row.id as FactId, rev: row.rev as FactSnapshot['ref']['rev'] },
        accessEpoch: row.epoch as FactSnapshot['accessEpoch'],
        value: row.data,
        purpose: row.purpose,
      } as FactSnapshot;
      try {
        if (row.type === 'capture.source') await ports.checkNotionFact(fact, check);
      } catch {
        continue;
      }
      meta.set(`${row.id}:${row.rev}:${row.epoch}`, describeBasisFact(row.type, row.data));
    }
    for (const t of timeline) {
      if (t.feedback?.workspaceBasis?.length) {
        t.feedback = {
          ...t.feedback,
          workspaceBasis: t.feedback.workspaceBasis.map(w => (w.title ? w : { ...w, ...meta.get(`${w.id}:${w.rev}:${w.epoch}`) })),
        };
      }
    }
  }

  async function readSessionView(
    tx: ReadTransaction,
    session: string,
    check: CheckT,
    knownMounts: ReadonlySet<string>,
    recall?: (turn: string, derivation: string, kit: unknown) => Promise<unknown>,
  ) {
    const timeline = await history(tx, session, check);
    const last = timeline.at(-1);
    if (!last) throw ports.makeError(404, '这次学习会话不存在。');
    await enrichWorkspaceBasis(tx, timeline, check);
    const mounts = await readableTurnMounts(tx, session, timeline, check);
    const currentObject = last.submission.classroom ? undefined : last.submission.currentObject;
    const recoveryIds = timeline.filter(row => !row.feedback || row.feedback.action === 'reply_unavailable').map(row => row.id);
    const recovered = await recoverRevokedReceipts(tx, recoveryIds);
    const memory = await ports.recoverMemoryReceipts(
      tx,
      recoveryIds.filter(id => !recovered.get(id)?.some(w => w.memory)),
    );
    const turns = await Promise.all(
      timeline
        .filter(row => row.feedback || memory.has(row.id))
        .map(async row => {
          const value = row.feedback ?? ports.unavailableReply(row.submission.model);
          const rawWrites = row.feedback?.writes ?? [...(recovered.get(row.id) ?? []), ...(memory.get(row.id) ?? [])];
          const [writes, projectedRecall] = await Promise.all([
            rawWrites.length ? projectWrites(tx, rawWrites) : undefined,
            row.derivationId && value.studyKit ? recall?.(row.id, row.derivationId, value.studyKit) : undefined,
          ]);
          return {
            ...ports.projectTeachingFeedback(value, projectedRecall),
            ...(writes ? { writes } : {}),
            turnId: row.id,
            artifacts: mounts.get(row.id)?.snapshots ?? [],
            ...(row.backgroundUnderstanding ? { backgroundUnderstanding: row.backgroundUnderstanding } : {}),
            ...(row.submission.answer ? { answer: row.submission.answer } : {}),
          };
        }),
    );
    return {
      id: last.submission.sessionId,
      caseId: last.submission.caseId,
      currentTurnId: last.id,
      ...(last.backgroundUnderstanding ? { backgroundUnderstanding: last.backgroundUnderstanding } : {}),
      ...(timeline[0]?.submission.attachment ? { attachment: timeline[0].submission.attachment } : {}),
      ...(currentObject ? { currentObject: { alias: ports.currentObjectAlias(currentObject.kind), id: currentObject.id, rev: currentObject.rev } } : {}),
      status: last.status,
      ...(last.status !== 'ready' && last.submission.answer ? { pendingAnswer: last.submission.answer } : {}),
      ...(last.error ? { error: last.error } : {}),
      ...(last.status === 'pending' ? { artifacts: mounts.get(last.id)?.snapshots ?? [] } : {}),
      ...ports.mountPermissionFields([...mounts.values()].flatMap(turn => turn.unconfirmed), knownMounts),
      turns,
    };
  }

  return {
    requireSessionTurn,
    history,
    recentConversations,
    readableTurnMounts,
    readSessionView,
  };
}

export type TurnSubmissionPorts<CaseIdT extends string, SessionViewT, SettingsT extends { model: string; reasoningEffort?: string; activeProviderId: string; protocol: string; baseUrl: string; allowSearch: boolean }> = {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly purpose: string;
  readonly ulidExact: RegExp;
  readonly enableJit: boolean;
  readonly makeError: (status: number, message: string, code?: string) => Error;
  readonly confirmAccount: () => Error;
  readonly parseCaseId: (value: unknown) => CaseIdT;
  readonly firstTurn: (reqId: string) => FactId;
  readonly nextTurn: (session: string, parent: string) => FactId;
  readonly requestCommand: (reqId: string) => CommandId;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly readOwnStudyTurn: (tx: ReadTransaction, id: string) => Promise<FactSnapshot>;
  readonly loadHistory: (session: string) => Promise<readonly { id: string; status: string; submission: ReturnType<typeof studyTurn> }[]>;
  readonly readMaterialText: (tx: ReadTransaction, id: string) => Promise<{ title: string; text: string } | null>;
  readonly textSlice: (text: string, start: number, len: number) => { content: string };
  readonly attachmentSources: (tx: ReadTransaction, resolved: Extract<StudyTurnReplay['attachment'], { text: string }>) => Promise<{ digest: string } | undefined>;
  readonly loadSettingsForTurn: (selected: CaseIdT, prepare: boolean) => Promise<SettingsT>;
  readonly resolveMcpGrants: (grants: NonNullable<StudyTurnReplay['grants']>, settings: SettingsT) => void;
  readonly workspaceRouteRevision: (settings: SettingsT) => Promise<string | undefined>;
  readonly providerAccount: (settings: SettingsT) => { accountRevision: string } | undefined;
  readonly selectJitCounter: (settings: SettingsT) => { id: string } | undefined;
  readonly routeMatchesInput: (requestedRoute: unknown, settings: { activeProviderId: string; protocol: 'openai' | 'anthropic'; baseUrl: string; model: string; reasoningEffort: string }) => boolean;
  readonly sameRoute: (origin: ReturnType<typeof studyTurn>, settings: SettingsT) => boolean;
  readonly openCurrentObject: (tx: ReadTransaction, currentObject: NonNullable<StudyTurnReplay['currentObject']>, settings: SettingsT, workspaceRevision: string) => Promise<{ basisDigest: string } | undefined>;
  readonly mcpRevision: (grants: NonNullable<StudyTurnReplay['grants']>, settings: SettingsT) => string;
  readonly handleSubmit: (req: { purpose: string; id: CommandId; type: string; input: Json }) => Promise<unknown>;
  readonly getSession: (session: string) => Promise<SessionViewT>;
};

export function createTurnSubmissionEngine<
  CaseIdT extends string,
  SessionViewT,
  SettingsT extends { model: string; reasoningEffort?: string; activeProviderId: string; protocol: string; baseUrl: string; allowSearch: boolean },
>(ports: TurnSubmissionPorts<CaseIdT, SessionViewT, SettingsT>) {
  type TurnRequest = StudyTurnReplay & { selected?: CaseIdT; req: string; requestedRoute: unknown };
  const requestedAccount = (route: unknown) =>
    route && typeof route === 'object' && 'accountRevision' in route ? (route as { accountRevision?: unknown }).accountRevision : undefined;

  async function submit(request: TurnRequest, selected: CaseIdT) {
    const { session, parent, answer, req, grants, requestedRoute, currentObject, allowBackgroundUnderstanding } = request;
    if (allowBackgroundUnderstanding === true && selected !== 'companion') {
      throw ports.makeError(400, '本轮后台理解授权仅用于普通同伴对话。');
    }
    const id = parent ? ports.nextTurn(session, parent) : ports.firstTurn(req);
    const origin = parent ? await ports.snapshot(async tx => studyTurn((await ports.readOwnStudyTurn(tx, session)).value)) : undefined;
    const requested = request.attachment;
    const attachmentInfo = requested && (await ports.snapshot(async tx => {
      const bad = (): never => {
        throw ports.makeError(400, '选段须出自所选材料，请重新打开原文。');
      };
      const resolved = 'text' in requested
        ? requested
        : await ports.readMaterialText(tx, requested.id).then(s =>
            s ? { id: requested.id, title: s.title, text: ports.textSlice(s.text, 0, 16_000).content, mode: requested.mode } : bad(),
          );
      const basis = await ports.attachmentSources(tx, resolved);
      return basis ? { attachment: resolved, basis } : bad();
    }));
    const attachment = attachmentInfo?.attachment;
    if (requested && attachment) request.attachment = attachment;
    const settings = await ports.loadSettingsForTurn(selected, (origin?.attachment ?? attachment)?.mode === 'prepare');
    if (grants?.length) {
      if (selected !== 'companion' && selected !== 'riding') throw ports.makeError(400, '此活动未开放 MCP 工具。');
      try {
        ports.resolveMcpGrants(grants, settings);
      } catch {
        throw ports.makeError(409, 'MCP 设置已变化，请重新选择本轮工具。');
      }
    }
    const workspaceRevision = selected === 'companion' && !(origin?.attachment && !origin.workspaceRevision)
      ? await ports.workspaceRouteRevision(settings)
      : undefined;
    const account = ports.providerAccount(settings);
    const supplied = requestedAccount(requestedRoute);
    const jitCounter = ports.enableJit && account && !parent && workspaceRevision && !grants?.length && !attachment
      ? ports.selectJitCounter(settings)
      : undefined;
    const learningToolsVersion = workspaceRevision && account && supplied === account.accountRevision && !jitCounter && !grants?.length && (!origin || origin.learningToolsVersion === 1)
      ? 1
      : undefined;
    const accountRevision = attachment || jitCounter || learningToolsVersion ? account?.accountRevision : origin?.accountRevision;
    const protectedTurn = origin?.attachment || origin?.jitContextVersion || attachment || jitCounter || accountRevision;
    const routeCheckSettings = {
      activeProviderId: settings.activeProviderId,
      protocol: settings.protocol === 'anthropic' ? ('anthropic' as const) : ('openai' as const),
      baseUrl: settings.baseUrl,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort ?? 'high',
    };
    if (protectedTurn || supplied !== undefined) {
      if (
        !account ||
        supplied !== account.accountRevision ||
        (protectedTurn && origin && !origin.accountConfirmation) ||
        !ports.routeMatchesInput(requestedRoute, routeCheckSettings) ||
        (origin && !ports.sameRoute(origin, settings))
      ) {
        throw ports.confirmAccount();
      }
    } else if (!ports.routeMatchesInput(requestedRoute, routeCheckSettings)) {
      throw ports.makeError(409, '模型配置已更改，请重新确认。');
    } else if (origin && !ports.sameRoute(origin, settings)) {
      throw ports.makeError(422, '这次对话已绑定原模型配置，请切回该配置或新建对话。');
    }

    let boundObject;
    if (currentObject) {
      if (selected !== 'companion' || origin?.attachment || attachment) {
        throw ports.makeError(400, '当前学习对象只用于未附选段的自由对话。');
      }
      if (!workspaceRevision) throw ports.makeError(403, '此模型未获准访问学习工作区。');
      const opened = await ports.snapshot(tx => ports.openCurrentObject(tx, currentObject, settings, workspaceRevision));
      if (!opened) throw ports.makeError(403, '无法为本轮打开该版本及所需依据。请核对教学用途和版本。');
      boundObject = { ...currentObject, basisDigest: opened.basisDigest };
    }

    const data = {
      caseId: selected,
      sessionId: session,
      parentId: parent,
      answer,
      ...(allowBackgroundUnderstanding ? { allowBackgroundUnderstanding: true } : {}),
      ...(attachmentInfo ? { attachment: attachmentInfo.attachment, attachmentBasis: attachmentInfo.basis.digest } : {}),
      ...(boundObject ? { currentObject: boundObject } : {}),
      ...(learningToolsVersion ? { learningToolsVersion } : {}),
      ...(jitCounter ? { jitContextVersion: 1, jitCounterId: jitCounter.id } : {}),
      ...(accountRevision ? { accountRevision, accountConfirmation: 1 } : {}),
      ...(selected === 'companion' || selected === 'riding' ? { agentVersion: workspaceRevision ? 2 : 1, allowSearch: settings.allowSearch } : {}),
      ...(workspaceRevision ? { workspaceRevision, ...(!grants?.length ? { memoryVersion: 1 } : {}) } : {}),
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      providerId: settings.activeProviderId,
      protocol: settings.protocol,
      baseUrl: settings.baseUrl,
      ...(grants?.length ? { mcpGrants: grants, mcpRevision: ports.mcpRevision(grants, settings) } : {}),
    };
    await ports.handleSubmit({ purpose: ports.purpose, id: ports.requestCommand(req), type: 'activity.submitTurn', input: { id, data } as Json });
    return ports.getSession(session);
  }

  async function replay(request: TurnRequest) {
    const { req, session, requestedRoute } = request;
    const { rows: [row] } = await ports.db.query<{ id: string; data: unknown }>(
      `SELECT r.fact_id AS id, r.data FROM fact_revs r WHERE r.learner_id=$1 AND r.command_id=$2 AND r.rev=1`,
      [ports.learner, ports.requestCommand(req)],
    );
    if (!row) return null;
    const existing = studyTurn(row.data);
    if (existing.accountConfirmation && requestedAccount(requestedRoute) !== existing.accountRevision) {
      throw ports.confirmAccount();
    }
    if (
      !matchesStudyTurnReplay(existing, request) ||
      !ports.routeMatchesInput(requestedRoute, {
        activeProviderId: existing.providerId ?? 'default',
        protocol: existing.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl: existing.baseUrl,
        model: existing.model,
        reasoningEffort: existing.reasoningEffort ?? 'high',
      })
    ) {
      throw ports.makeError(409, '同一个提交标识已经用于不同内容。');
    }
    return ports.getSession(session);
  }

  async function submitOrReplay(request: TurnRequest, selected: string) {
    try {
      return await submit(request, request.selected ?? ports.parseCaseId(selected));
    } catch (error) {
      const prior = await replay(request);
      if (prior) return prior;
      if (request.parent && (await ports.loadHistory(request.session)).at(-1)?.id !== request.parent) {
        throw ports.makeError(409, '另一份回答已提交，请刷新会话。');
      }
      throw error;
    }
  }

  const buildRequest = (
    req: string,
    session: string,
    parent: string | null,
    answer: string | null,
    requestedMcp?: unknown,
    requestedRoute?: unknown,
    requestedObject?: unknown,
    requestedBackground?: unknown,
    attachment?: TurnRequest['attachment'],
  ): TurnRequest => {
    let grants;
    try {
      grants = studyMcpGrants(requestedMcp);
    } catch {
      throw ports.makeError(400, '本轮 MCP 工具选择无效。');
    }
    const currentObject = studyCurrentObjectRequest(requestedObject);
    if (currentObject === null) throw ports.makeError(400, '当前学习对象须包含类型、ID 和版本。');
    if (requestedBackground !== undefined && typeof requestedBackground !== 'boolean') {
      throw ports.makeError(400, '本轮后台理解授权无效。');
    }
    return {
      req,
      session,
      parent,
      answer,
      ...(attachment ? { attachment } : {}),
      requestedRoute,
      grants,
      currentObject,
      allowBackgroundUnderstanding: requestedStudyBackgroundUnderstanding(requestedBackground),
    };
  };

  const requireText = (value: unknown, message: string) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw ports.makeError(400, message);
    return value.trim();
  };

  return {
    start: async (selected: CaseIdT, reqId: string, question?: unknown, shared?: unknown, ...rest: unknown[]) => {
      const answer = selected === 'companion' || selected === 'riding' ? requireText(question, '请输入 1 至 4000 字的问题。') : null;
      let attachment;
      if (shared !== undefined) {
        if (selected !== 'companion') throw ports.makeError(400, '请在自由对话中使用个人材料。');
        try {
          attachment = studyAttachmentRequest(shared);
        } catch {
          throw ports.makeError(400, '请选择材料或其片段。');
        }
      }
      const req = buildRequest(reqId, ports.firstTurn(reqId), null, answer, rest[0], rest[1], rest[2], rest[3], attachment);
      return (await replay(req)) ?? submitOrReplay(req, selected);
    },
    answer: async (session: string, parent: unknown, input: unknown, reqId: string, ...rest: unknown[]) => {
      const text = requireText(input, '请输入 1 至 4000 字的回答。');
      if (typeof parent !== 'string' || !ports.ulidExact.test(parent)) throw ports.makeError(400, '提交时须指明当前问题。');
      const req = buildRequest(reqId, session, parent, text, rest[0], rest[1], rest[2], rest[3]);
      const prior = await replay(req);
      if (prior) return prior;
      const last = (await ports.loadHistory(session)).at(-1);
      if (!last) throw ports.makeError(404, '学习会话不存在。');
      if (last.submission.classroom) throw ports.makeError(409, '请在课堂步骤内完成学习活动。');
      if (last.id !== parent) throw ports.makeError(409, '此题已有回答，请刷新后查看下一步。');
      if (last.status !== 'ready') throw ports.makeError(409, '请先等同伴完成这一轮。');
      return submitOrReplay(req, last.submission.caseId);
    },
  };
}

export { commandId, isStudyCaseId, parseManifest, stableId, type CommandHandler, type Manifest };
