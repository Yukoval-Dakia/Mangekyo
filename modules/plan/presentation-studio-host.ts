import {
  listArtifactActionReceipts,
  listTurnArtifactIds,
  commandId,
  createCommandReadContext,
  factId,
  isFactUnavailable,
  isKernelErrorKind,
  readRevisionManifestTick,
  readSlotStatus,
  stableId,
  type CommandId,
  type CommandReceipt,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type Manifest,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';

export class MountUnavailable extends Error {}

export type PresentationStudioPorts<
  View extends { id: string; revision: string },
  ActionT extends { intent: string; answers: { estimate?: { kind: string; text: string } }; trace: { omitted: number } },
  IntentT extends { action: ActionT },
  ReleaseT extends { releaseRef: { id: FactId; rev: Revision } },
  CheckT,
  SnapshotOut extends { mountId: string; stateRev: number; view: View; predicting: boolean; prediction: { id: string } | null; assessment?: unknown },
> = {
  readonly purpose: string;
  readonly slotType: string;
  readonly ulidExact: RegExp;
  readonly canonicalJson: (v: unknown) => string;
  readonly makeError: (status: number, message: string) => Error;
  readonly toolError: (field: string, message: string) => unknown;
  readonly isSpoilerOrUnavailableError: (e: unknown) => e is Error;
  readonly isNotionUnconfirmed: (e: unknown) => boolean;
  readonly parseClientRequest: (v: unknown) => string;
  readonly validateArtifact: (raw: unknown) => { ok: false; error: string } | { ok: true; view: View };
  readonly qualifyAssessment: (ref: { id: FactId; rev: Revision }, view: View, prompt: string, sentenceBreaks: unknown) => unknown;
  readonly calcBindingsNeeded: (view: View, raw: unknown) => boolean;
  readonly readExistingCalcBindings: (tx: ReadTransaction, id: FactId, view: View, raw: unknown) => Promise<unknown>;
  readonly freezeCalcBindings: (tx: ReadTransaction, view: View, raw: unknown, check?: CheckT) => Promise<unknown>;
  readonly verifyStoredCalcBindings: (tx: ReadTransaction, check: CheckT, stored: unknown) => Promise<{ bindings: unknown; verification: unknown } | undefined>;
  readonly parseArtifactMount: (v: unknown) => {
    sessionId: string;
    turnId: string;
    view: unknown;
    predictionPrompt: string | null;
    manifest: unknown;
    assessment?: { release: unknown };
    calcBindings?: unknown;
  };
  readonly readTeachingTurn: (tx: ReadTransaction, id: string) => Promise<{ value: unknown }>;
  readonly parseTurn: (v: unknown) => { sessionId: string } & Record<string, unknown>;
  readonly checkTurnAuthority: (tx: ReadTransaction, turnId: string, submission: Record<string, unknown>, manifest: unknown, check: CheckT) => Promise<'authorized' | 'unconfirmed' | 'withdrawn'>;
  readonly parseAssessmentRelease: (raw: unknown) => ReleaseT;
  /** 宿主能为本次会话解析出字节的资产标识；没有宿主字节的资产不进入授权。 */
  readonly grantedAssets: (tx: ReadTransaction, sessionId: string, view: View) => Promise<readonly string[]>;
  readonly projectMountState: (
    view: View,
    prompt: string | null,
    history: readonly { stateRev: number; requestId: string; action: ActionT; prediction: boolean; id: string; receipt: CommandReceipt | null; witness: FactSnapshot }[],
    meta: { learnerId: string; sessionId: string; turnId: string; mountId: string },
    assets: readonly string[],
  ) => {
    mount: { turnId: string; stateRev: number };
    grant: unknown;
    projected: { ok: false; code: string } | { ok: true; snapshot: Record<string, unknown> };
    hostState: unknown;
    submitted: boolean;
    predicting: boolean;
    unavailable: boolean;
    prediction: { id: string; action: ActionT } | null;
    submissionEvent?: { id: string };
  };
  readonly readArtifactAssessment: (tx: ReadTransaction, releaseRef: ReleaseT['releaseRef'], subRef: { id: FactId; rev: Revision }) => Promise<unknown>;
  readonly savedCheckpoints: (history: readonly unknown[]) => unknown;
  readonly artifactIntentCommandId: (requestId: string) => CommandId;
  readonly projectSubmission: (mountId: string, view: View, id: string, action: ActionT, release?: ReleaseT) => unknown;
  readonly handleArtifactIntent: (
    mount: unknown,
    grant: unknown,
    raw: Record<string, unknown>,
    hooks: { readInput: () => Promise<null>; execute: { submit: (req: { input: { intent: IntentT } }) => Promise<CommandReceipt> } },
  ) => Promise<{ ok: false; code: string } | { ok: true; kind: 'handled' } | { ok: true; kind: 'verified'; request: { input: { intent: IntentT } } }>;
  readonly readScope: <T>(readOnly: boolean, fn: (tx: ReadTransaction, check: CheckT) => Promise<T>) => Promise<T>;
  readonly checkForTx: (tx: ReadTransaction) => CheckT;
  readonly executeMountCommand: (
    id: string,
    data: Record<string, unknown>,
    afterChanged: (tx: DbTransaction) => Promise<void>,
  ) => Promise<CommandReceipt>;
  readonly executeActionCommand: (
    key: CommandId,
    id: string,
    data: Record<string, unknown>,
    afterChanged: (tx: DbTransaction, tick: Tick) => Promise<void>,
  ) => Promise<CommandReceipt>;
  readonly assertClassroomAction: (tx: ReadTransaction, session: string, turnId: string) => Promise<void>;
  readonly registerFormalAssessment: (tx: DbTransaction, tick: Tick, source: FactSnapshot, submitted: FactSnapshot) => Promise<void>;
  readonly notifySession: (tx: DbTransaction, sessionId: string) => Promise<unknown>;
};

export function createPresentationStudioHost<
  View extends { id: string; revision: string },
  ActionT extends { intent: string; answers: { estimate?: { kind: string; text: string } }; trace: { omitted: number } },
  IntentT extends { action: ActionT },
  ReleaseT extends { releaseRef: { id: FactId; rev: Revision } },
  CheckT,
  SnapshotOut extends { mountId: string; stateRev: number; view: View; predicting: boolean; prediction: { id: string } | null; assessment?: unknown },
>(ports: PresentationStudioPorts<View, ActionT, IntentT, ReleaseT, CheckT, SnapshotOut>) {
  const conflict = (msg: string) => ports.makeError(409, msg);
  const unavailableMount = (error: unknown) => error instanceof MountUnavailable || isFactUnavailable(error);

  async function projectMount(tx: ReadTransaction, sessionId: string, mountId: string, check: CheckT, through?: number) {
    const reader = createCommandReadContext(tx, ports.purpose);
    const source = await reader.fact(factId(mountId), { mode: 'following' });
    if (source.type !== 'content.mountedArtifact' || source.ref.rev !== 1) throw new MountUnavailable('作品不可用。');
    const data = ports.parseArtifactMount(source.value);
    if (data.sessionId !== sessionId) throw new MountUnavailable('作品不属于本次对话。');
    const { result } = await checkMountBasis(tx, data, check);

    const events = await listArtifactActionReceipts(tx, mountId, through ?? null);
    const history: { stateRev: number; requestId: string; action: ActionT; prediction: boolean; id: string; receipt: CommandReceipt | null; witness: FactSnapshot }[] = [];
    for (const { id, receipt } of events.rows) {
      const fact = await reader.fact<{ stateRev: number; requestId: string; action: ActionT; prediction: boolean }>(factId(id), { mode: 'following' });
      if (fact.ref.rev !== 1 || (through !== undefined && fact.value.stateRev !== history.length + 1)) {
        throw new MountUnavailable('操作记录的版本已变化。');
      }
      history.push({ ...fact.value, id, receipt, witness: fact });
    }
    const { mount, grant, projected, hostState, submitted, predicting, unavailable, prediction, submissionEvent } =
      ports.projectMountState(result.view, data.predictionPrompt, history, {
        learnerId: tx.learner,
        sessionId,
        turnId: data.turnId,
        mountId,
      }, await ports.grantedAssets(tx, sessionId, result.view));
    const release = data.assessment ? ports.parseAssessmentRelease(data.assessment.release) : undefined;
    if (!projected.ok) throw new MountUnavailable(projected.code);
    const calc = data.calcBindings !== undefined ? await ports.verifyStoredCalcBindings(tx, check, data.calcBindings) : undefined;
    const latest = history.at(-1);
    const snapshot = {
      ...projected.snapshot,
      ...(calc === undefined ? {} : { calcBindings: calc.bindings, calcVerification: calc.verification }),
      hostState,
      submitted,
      predicting,
      unavailable,
      prediction: prediction ? { id: prediction.id, ...(release ? { rev: 1 } : {}), answer: prediction.action.answers.estimate } : null,
      ...(release ? { questionRef: release.releaseRef } : {}),
      ...(release && submissionEvent
        ? { assessment: await ports.readArtifactAssessment(tx, release.releaseRef, { id: factId(submissionEvent.id), rev: 1 as Revision }) }
        : {}),
      saved: ports.savedCheckpoints(history),
      commandId: latest?.receipt?.commandId ?? null,
    } as unknown as SnapshotOut;
    return { mount, grant, history, snapshot, release, source, manifest: data.manifest };
  }

  /**
   * The full mount-basis re-check of a standard artifact read — teaching turn, slot state,
   * mount manifest and current send authority — without projecting event history.
   * Audio assets and learner observations keyed to a mount must reuse exactly this gate.
   * The mount itself is the identity: the session is taken from the mount and the turn must match it.
   */
  async function checkMountBasis(tx: ReadTransaction, data: ReturnType<typeof ports.parseArtifactMount>, check: CheckT) {
    const turn = await ports.readTeachingTurn(tx, data.turnId);
    const submission = ports.parseTurn(turn.value);
    if (submission.sessionId !== data.sessionId) throw new MountUnavailable('作品不属于本次对话。');
    const work = await readSlotStatus(tx, ports.slotType, data.turnId);
    if (!work || work.lastError) throw new MountUnavailable('此回合已停止。');
    const result = ports.validateArtifact(data.view);
    if (!result.ok) throw new MountUnavailable('无法读取这个作品版本。');
    const authority = await ports.checkTurnAuthority(tx, data.turnId, submission, data.manifest, check);
    if (authority === 'unconfirmed') throw new Error('__NOTION_UNCONFIRMED__');
    if (authority === 'withdrawn') throw new MountUnavailable('作品的依据已变更。');
    return { result, submission };
  }

  async function mountBasis(tx: ReadTransaction, mountId: string, check: CheckT) {
    const reader = createCommandReadContext(tx, ports.purpose);
    const source = await reader.fact(factId(mountId), { mode: 'following' });
    if (source.type !== 'content.mountedArtifact' || source.ref.rev !== 1) throw new MountUnavailable('作品不可用。');
    const data = ports.parseArtifactMount(source.value);
    const { result } = await checkMountBasis(tx, data, check);
    return { view: result.view, turnId: data.turnId, sessionId: data.sessionId, assets: await ports.grantedAssets(tx, data.sessionId, result.view) };
  }

  const isUnconfirmed = (e: unknown) => ports.isNotionUnconfirmed(e) || (e instanceof Error && e.message === '__NOTION_UNCONFIRMED__');

  async function readMount(tx: ReadTransaction, sessionId: string, mountId: string, check: CheckT, through?: number) {
    try {
      return await projectMount(tx, sessionId, mountId, check, through);
    } catch (error) {
      if (isUnconfirmed(error)) throw ports.makeError(503, '暂时无法核对作品来源，请重试。');
      if (unavailableMount(error)) throw conflict(error instanceof MountUnavailable ? error.message : '作品或依据已不可读。');
      throw error;
    }
  }

  async function turnArtifacts(tx: ReadTransaction, session: string, turn: string, check: CheckT) {
    const { rows } = await listTurnArtifactIds(tx, session, turn);
    const snapshots: SnapshotOut[] = [];
    const unconfirmed: string[] = [];
    for (const { id } of rows) {
      try {
        snapshots.push((await projectMount(tx, session, id, check)).snapshot);
      } catch (error) {
        if (isUnconfirmed(error)) unconfirmed.push(id);
        else if (!unavailableMount(error)) throw error;
      }
    }
    return { snapshots, unconfirmed };
  }

  async function classroomMountEvidence(tx: ReadTransaction, session: string, turn: string, check: CheckT) {
    const { snapshots, unconfirmed } = await turnArtifacts(tx, session, turn, check);
    if (unconfirmed.length) throw ports.makeError(503, '暂时无法核对课堂作品依据。');
    return snapshots
      .filter(item => item.stateRev > 0)
      .map(item => ({
        mountId: item.mountId,
        stateRev: item.stateRev,
        assessmentId: item.assessment && typeof item.assessment === 'object' && 'derivationId' in item.assessment
          ? (item.assessment as { derivationId: string }).derivationId
          : null,
      }));
  }

  async function readClassroomMountEvidence(
    tx: ReadTransaction,
    session: string,
    turn: string,
    evidence: { mountId: string; stateRev: number; assessmentId?: string | null },
    check: CheckT,
  ) {
    const result = await readMount(tx, session, evidence.mountId, check, evidence.stateRev);
    if (result.mount.turnId !== turn || result.snapshot.stateRev !== evidence.stateRev) return undefined;
    const { assessment } = result.snapshot;
    if (
      evidence.assessmentId &&
      (!assessment || typeof assessment !== 'object' || !('derivationId' in assessment) || (assessment as { derivationId: string }).derivationId !== evidence.assessmentId)
    ) {
      return undefined;
    }
    return { ...result, assessment: evidence.assessmentId === null ? undefined : assessment };
  }

  async function mountArtifact(turnId: string, step: number, args: Record<string, unknown>, authorize: (tx: ReadTransaction) => Promise<Manifest>) {
    const checked = ports.validateArtifact(args.view);
    if (!checked.ok) return ports.toolError('view', checked.error);
    const prompt = args.predictionPrompt ?? null;
    if (prompt !== null && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 160)) {
      return ports.toolError('predictionPrompt', '预测提示应为 1–160 字。');
    }
    const id = stableId('artifact-mount', turnId, String(step));
    const view = { ...checked.view, id: 'work-' + id.toLowerCase() } as View;
    let assessment: unknown;
    if (args.sentenceBreaks !== undefined) {
      if (!prompt) return ports.toolError('predictionPrompt', '正式断句须先保存预测。');
      try {
        assessment = ports.qualifyAssessment({ id: factId(id), rev: 1 as Revision }, view, prompt, args.sentenceBreaks);
      } catch (error) {
        return ports.toolError('sentenceBreaks', error instanceof Error ? error.message : '正式断句无法发放。');
      }
    }
    try {
      const data = await ports.readScope(true, async (tx, check) => {
        const manifest = await authorize(tx);
        const turn = ports.parseTurn((await ports.readTeachingTurn(tx, turnId)).value);
        const existing = await readRevisionManifestTick(tx, factId(id));
        const calcBindings = existing !== undefined
          ? await ports.readExistingCalcBindings(tx, factId(id), view, args.calcBindings)
          : ports.calcBindingsNeeded(view, args.calcBindings)
            ? await ports.freezeCalcBindings(tx, view, args.calcBindings, check)
            : undefined;
        return {
          turnId,
          sessionId: turn.sessionId,
          manifest: { ...manifest, gatherTick: existing ?? manifest.gatherTick },
          view,
          predictionPrompt: prompt,
          ...(assessment ? { assessment } : {}),
          ...(calcBindings === undefined ? {} : { calcBindings }),
        };
      });
      const receipt = await ports.executeMountCommand(id, data, async tx => {
        await authorize(tx);
        if (data.calcBindings !== undefined) await ports.freezeCalcBindings(tx, view, data.calcBindings);
        await ports.notifySession(tx, data.sessionId);
      });
      return { mountId: id, revision: view.revision, commandId: receipt.commandId, state: receipt.state };
    } catch (error) {
      if (ports.isSpoilerOrUnavailableError(error)) return ports.toolError('calcBindings', error.message);
      if (isUnconfirmed(error)) return ports.toolError('calcBindings', '暂时无法核对验算工件的 Notion 来源，请稍后重试。');
      throw error;
    }
  }

  async function actOnArtifact(session: string, raw: Record<string, unknown>) {
    const requestId = ports.parseClientRequest(raw.requestId);
    if (typeof raw.mountId !== 'string' || !ports.ulidExact.test(raw.mountId)) throw ports.makeError(400, '作品标识无效。');
    const mountId = raw.mountId;
    const read = () => ports.readScope(false, (tx, check) => readMount(tx, session, mountId, check));
    const { mount, grant, history, snapshot, release } = await read();
    const key = ports.artifactIntentCommandId(requestId);
    const confirmed = (state: SnapshotOut, receipt: CommandReceipt | null | undefined) => {
      if (receipt?.state !== 'done' || receipt.commandId !== key) throw conflict('操作回执尚未确认。');
      return { receipt: { ...receipt, requestId, mountId, status: 'accepted' }, snapshot: state };
    };
    const existing = history.find(e => e.requestId === requestId);
    if (existing) {
      const expected = ports.canonicalJson({ version: 1, mountId, requestId, baseStateRev: existing.stateRev - 1, action: existing.action });
      if (ports.canonicalJson(raw) !== expected) throw conflict('同一操作身份的载荷不一致。');
      return confirmed(snapshot, existing.receipt);
    }
    const execute = async ({ input }: { input: { intent: IntentT } }) => {
      const { action } = input.intent;
      const estimate = action.answers.estimate;
      if (snapshot.predicting && (estimate?.kind !== 'text' || !estimate.text.trim())) throw conflict('请先写下预测。');
      if (action.intent === 'submit' && action.trace.omitted) throw conflict('操作轨迹不完整。');
      const stateRev = mount.stateRev + 1;
      const id = stableId('artifact-action', mountId, String(stateRev));
      const submission = action.intent === 'submit' ? ports.projectSubmission(mountId, snapshot.view, id, action, release) : undefined;
      if (action.intent === 'submit' && !submission) throw conflict('提交动作未声明。');
      const data = {
        stateRev,
        mountId,
        sessionId: session,
        turnId: mount.turnId,
        requestId,
        action: { ...action },
        prediction: snapshot.predicting,
        predictionRef: snapshot.prediction?.id ?? null,
        ...(submission ? { submission, traceSource: 'learner-reported' } : {}),
      };
      try {
        return await ports.executeActionCommand(key, id, data, async (tx, tick) => {
          await ports.assertClassroomAction(tx, session, mount.turnId);
          const current = await readMount(tx, session, mountId, ports.checkForTx(tx));
          if (current.release && action.intent === 'submit') {
            const submittedFact = await createCommandReadContext(tx, ports.purpose).fact(factId(id), { mode: 'following' });
            await ports.registerFormalAssessment(tx, tick, current.source, submittedFact);
          }
          await ports.notifySession(tx, session);
        });
      } catch (error) {
        if (isKernelErrorKind(error, 'already_exists') || isKernelErrorKind(error, 'duplicate_command')) {
          throw conflict('操作基版本或身份冲突。');
        }
        throw error;
      }
    };
    const checked = await ports.handleArtifactIntent(mount, grant, raw, { readInput: async () => null, execute: { submit: execute } });
    if (!checked.ok) throw conflict(checked.code);
    if (checked.kind === 'verified') await execute(checked.request);
    const current = await read();
    return confirmed(current.snapshot, current.history.find(e => e.requestId === requestId)?.receipt);
  }

  return { mountArtifact, mountBasis, turnArtifacts, classroomMountEvidence, readClassroomMountEvidence, actOnArtifact };
}

export type { Json };
