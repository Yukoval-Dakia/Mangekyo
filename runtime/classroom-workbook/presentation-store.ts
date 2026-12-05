import { listArtifactActionReceipts, listTurnArtifactIds } from '../host-core/studio-reads.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import {
  commandId, createCommandReadContext, factId, isFactNotFound, isFactReadDenied, isFactUnavailable,
  isKernelErrorKind, listFactIds, readable,
  readEffectReceipt, readRevisionManifestTick, readSlotStatus, stableId,
  type CommandId, type CommandReceipt, type Db, type FactId, type FactSnapshot, type Json,
  type JsonObject, type Manifest, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { assessmentRelease } from '../../modules/activity/assessment-values.ts';
import type { ClassroomEvidence } from '../../modules/activity/classroom.ts';
import {
  artifactAudioEffectLabel, artifactAudioResult, assetIdPattern, audioAssetIds, findAudioAsset,
  mountedArtifactType, saveShadowObservationCommand, shadowObservation, shadowObservationFactId,
  shadowObservationInput, shadowObservationType, type ShadowObservationView,
} from '../../modules/activity/shadow-observation.ts';
import { studyTurn } from '../../modules/activity/values.ts';
import { artifactMount } from '../../modules/content/artifact.ts';
import {
  attachCalcBindingsToInteractionView, CalcArtifactSpoilerError, extractCalcHandlesFromView,
  calcArtifactFactType, parseCalcArtifactBinding, requiresSandboxCalculation, verifyCalcBindingsFrozen,
  type CalcArtifactBinding, type CalcArtifactCurrentSnapshot, type CalcBindingsFreezeVerification,
} from '../../modules/content/calc-artifact-binding.ts';
import {
  artifactIntentCommandId, handleArtifactIntent, projectArtifactMountState, projectArtifactSubmission,
} from '../../surfaces/shared/presentation/artifact-intent.ts';
import {
  compileArtifact, savedArtifactCheckpoints, type ArtifactAction, type ArtifactIntentV1, type InteractiveArtifact,
} from '../../surfaces/shared/presentation/index.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { clientRequest, RequestError, type StudioRouteKit } from '../host-core/endpoint-kit.ts';
import { workspaceGrantChecker } from '../host-core/harness.ts';
import { purpose, slotType, studioHost, studioLearner, studioModule, ulidExact } from '../host-core/identity.ts';
import { readTeachingTurn } from '../host-core/reading.ts';
import { notifyTurnStreamSession } from '../host-core/stream-kit.ts';
import { isExternalSourceTransientError, isExternalSourceUnconfirmed, type ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { createExternalSourceReader, externalSourceReadScope } from '../host-core/external-source-host.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import {
  artifactAssessmentPolicy, qualifyArtifactAssessment, readArtifactAssessment,
  type ReadArtifactAssessmentWitness,
} from './artifact-assessment.ts';
import { assertClassroomAction } from './classroom.ts';
import { registerFormalAssessment } from './formal-assessment.ts';

export { mountPermissionFields } from '../../modules/activity/artifact-action.ts';

export class MountUnavailable extends Error {}

export class CalcBindingUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = 'CalcBindingUnavailableError'; }
}

const calcUlidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const unavailableErrorNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);

const isCalcUnavailableError = (error: unknown): boolean => {
  if (isExternalSourceTransientError(error)) {
    return false;
  }
  return isFactUnavailable(error) || (error instanceof Error && (unavailableErrorNames.has(error.name) || unavailableErrorNames.has(error.constructor?.name ?? '')));
};

const canonicalJson = (value: unknown): string => canonicalJsonString(value, { omitUndefined: true });

const sha256Hex = async (input: string): Promise<string> => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

export function calcOutputDigest(data: unknown): Promise<string> {
  return sha256Hex(canonicalJson(data));
}

type WitnessUse = { readonly id: string; readonly rev: number; readonly accessEpoch?: string | number };

function collectWitnessUses(data: unknown, out: WitnessUse[] = []): WitnessUse[] {
  if (Array.isArray(data)) {
    for (const item of data) collectWitnessUses(item, out);
    return out;
  }
  if (data && typeof data === 'object') {
    const row = data as Record<string, unknown>;
    const epoch = typeof row.accessEpoch === 'string' || typeof row.accessEpoch === 'number' ? row.accessEpoch : row.epoch;
    if (typeof row.id === 'string' && calcUlidPattern.test(row.id) && typeof row.rev === 'number' && Number.isSafeInteger(row.rev) && row.rev >= 1 && (typeof epoch === 'string' || typeof epoch === 'number')) {
      out.push({ id: row.id, rev: row.rev, accessEpoch: epoch });
    }
    for (const value of Object.values(row)) collectWitnessUses(value, out);
  }
  return out;
}

async function verifyTransitiveWitnesses(read: Pick<ReadContext, 'fact'>, fact: FactSnapshot, visited = new Set<string>()): Promise<void> {
  for (const use of collectWitnessUses(fact.value)) {
    const key = `${use.id}:${use.rev}:${use.accessEpoch ?? ''}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const dep = await read.fact(factId(use.id), { mode: 'pinned', rev: use.rev as Revision });
    if (use.accessEpoch !== undefined && dep.accessEpoch !== String(use.accessEpoch)) {
      throw new CalcBindingUnavailableError(`验算工件上游依据 ${use.id} 访问代次已变更。`);
    }
    await verifyTransitiveWitnesses(read, dep, visited);
  }
}

export function calcBindingsNeeded(view: JsonObject, rawBindings: unknown): boolean {
  return rawBindings !== undefined || extractCalcHandlesFromView(view).length > 0;
}

export async function readExistingMountCalcBindings(
  tx: ReadTransaction, mountId: FactId, view: JsonObject, rawBindings: unknown,
): Promise<readonly CalcArtifactBinding[] | undefined> {
  const { rows: [row] } = await tx.query<{ data: unknown }>(
    `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.id=$2 AND f.type='content.mountedArtifact' AND f.retracted_rev IS NULL AND r.kind='value'`,
    [tx.learner, mountId],
  );
  const raw = row?.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>).calcBindings : undefined;
  const stored = Array.isArray(raw) && raw.length ? Object.freeze(raw.map(entry => parseCalcArtifactBinding(entry))) : undefined;
  if (calcBindingsNeeded(view, rawBindings)) {
    if (!Array.isArray(rawBindings) || !rawBindings.length) throw new CalcBindingUnavailableError('验算绑定列表为空或缺失。');
    let parsed: CalcArtifactBinding[];
    try {
      parsed = attachCalcBindingsToInteractionView(view, rawBindings as CalcArtifactBinding[]).calcBindings.map(entry => parseCalcArtifactBinding(entry));
    } catch (error) {
      if (error instanceof CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError) throw error;
      throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
    }
    if (!stored || canonicalJson(parsed) !== canonicalJson(stored)) {
      throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
    }
    return stored;
  }
  if (stored !== undefined) throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
  return undefined;
}

export async function freezeCalcBindingsForMount(
  read: Pick<ReadContext, 'fact'>, view: JsonObject, rawBindings: unknown,
  requireSandbox = false,
): Promise<readonly CalcArtifactBinding[]> {
  if (requireSandbox && !extractCalcHandlesFromView(view).length) {
    throw new CalcBindingUnavailableError('请运行 Python 验算，在图解中引用计算所得的 @calc_ 句柄。');
  }
  if (!Array.isArray(rawBindings) || !rawBindings.length) throw new CalcBindingUnavailableError('验算绑定列表为空或缺失。');
  const attached = attachCalcBindingsToInteractionView(view, rawBindings as CalcArtifactBinding[]);
  const out: CalcArtifactBinding[] = [];
  for (const binding of attached.calcBindings) {
    let fact: FactSnapshot;
    try {
      fact = await read.fact(binding.artifactId, { mode: 'pinned', rev: binding.artifactRev });
      await verifyTransitiveWitnesses(read, fact);
    } catch (error) {
      if (isCalcUnavailableError(error)) throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 不可读或未授权。`);
      throw error;
    }
    if (requireSandbox && (fact.type !== calcArtifactFactType || !fact.value || typeof fact.value !== 'object' ||
        !('handle' in fact.value) || fact.value.handle !== binding.handle)) {
      throw new CalcBindingUnavailableError('该句柄与沙箱产物不符。');
    }
    const digest = await calcOutputDigest(fact.value);
    if (digest !== binding.outputSha256) throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 的输出摘要与事实不符。`);
    out.push(parseCalcArtifactBinding(binding));
  }
  return Object.freeze(out);
}

export async function readCalcBindingCurrents(
  read: Pick<ReadContext, 'fact'>, bindings: readonly CalcArtifactBinding[],
): Promise<readonly CalcArtifactCurrentSnapshot[]> {
  const out: CalcArtifactCurrentSnapshot[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (seen.has(binding.artifactId)) continue;
    seen.add(binding.artifactId);
    let fact: FactSnapshot;
    try {
      fact = await read.fact(binding.artifactId, { mode: 'following' });
      await verifyTransitiveWitnesses(read, fact);
    } catch (error) {
      if (isCalcUnavailableError(error) || error instanceof CalcBindingUnavailableError) continue;
      throw error;
    }
    out.push(Object.freeze({
      artifactId: factId(binding.artifactId), artifactRev: fact.ref.rev, outputSha256: await calcOutputDigest(fact.value),
    }));
  }
  return Object.freeze(out);
}

export async function verifyStoredCalcBindings(
  read: Pick<ReadContext, 'fact'>, rawBindings: unknown,
): Promise<{ bindings: readonly CalcArtifactBinding[]; verification: CalcBindingsFreezeVerification } | undefined> {
  if (!Array.isArray(rawBindings) || !rawBindings.length) return undefined;
  const bindings = Object.freeze((rawBindings as unknown[]).map(entry => parseCalcArtifactBinding(entry)));
  const verification = verifyCalcBindingsFrozen(bindings, await readCalcBindingCurrents(read, bindings));
  return { bindings, verification };
}

const conflict = (msg: string) => new RequestError(409, msg);
const unavailableMount = (error: unknown) => error instanceof MountUnavailable || isFactUnavailable(error);
const isUnconfirmed = (error: unknown) =>
  isExternalSourceUnconfirmed(error) || (error instanceof Error && error.message === '__EXTERNAL_UNCONFIRMED__');

async function grantedAssets(tx: ReadTransaction, sessionId: string, view: InteractiveArtifact): Promise<readonly string[]> {
  const entries = await Promise.all([...audioAssetIds(view)].map(async assetId => {
    const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel });
    return row?.state === 'done' && artifactAudioResult(row.result) ? assetId : null;
  }));
  return entries.filter((id): id is string => id !== null);
}

async function checkMountBasis(tx: ReadTransaction, data: ReturnType<typeof artifactMount>, check: ExternalSourceCheck) {
  const turn = await readTeachingTurn(tx, data.turnId);
  const submission = studyTurn(turn.value);
  if (submission.sessionId !== data.sessionId) throw new MountUnavailable('作品不属于本次对话。');
  const work = await readSlotStatus(tx, slotType, data.turnId);
  if (!work || work.lastError) throw new MountUnavailable('此回合已停止。');
  const result = compileArtifact(data.view);
  if (!result.ok) throw new MountUnavailable('无法读取这个作品版本。');
  const authority = (await teachingResultAuthority(tx, data.turnId, submission, data.manifest, workspaceGrantChecker(tx), check)).state;
  if (authority === 'unconfirmed') throw new Error('__EXTERNAL_UNCONFIRMED__');
  if (authority === 'withdrawn') throw new MountUnavailable('作品的依据已变更。');
  return { result, submission };
}

async function mountBasis(tx: ReadTransaction, mountId: string, check: ExternalSourceCheck) {
  const reader = createCommandReadContext(tx, purpose);
  const source = await reader.fact(factId(mountId), { mode: 'following' });
  if (source.type !== 'content.mountedArtifact' || source.ref.rev !== 1) throw new MountUnavailable('作品不可用。');
  const data = artifactMount(source.value);
  const { result } = await checkMountBasis(tx, data, check);
  return { view: result.view, turnId: data.turnId, sessionId: data.sessionId, assets: await grantedAssets(tx, data.sessionId, result.view) };
}

async function projectMount(tx: ReadTransaction, sessionId: string, mountId: string, check: ExternalSourceCheck, through?: number) {
  const reader = createCommandReadContext(tx, purpose);
  const source = await reader.fact(factId(mountId), { mode: 'following' });
  if (source.type !== 'content.mountedArtifact' || source.ref.rev !== 1) throw new MountUnavailable('作品不可用。');
  const data = artifactMount(source.value);
  if (data.sessionId !== sessionId) throw new MountUnavailable('作品不属于本次对话。');
  const { result } = await checkMountBasis(tx, data, check);

  const events = await listArtifactActionReceipts(tx, mountId, through ?? null);
  const history: { stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean; id: string; receipt: CommandReceipt | null; witness: FactSnapshot }[] = [];
  for (const { id, receipt } of events.rows) {
    const fact = await reader.fact<{ stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean }>(factId(id), { mode: 'following' });
    if (fact.ref.rev !== 1 || (through !== undefined && fact.value.stateRev !== history.length + 1)) {
      throw new MountUnavailable('操作记录的版本已变化。');
    }
    history.push({ ...fact.value, id, receipt, witness: fact as unknown as FactSnapshot });
  }
  const { mount, grant, projected, hostState, submitted, predicting, unavailable, prediction, submissionEvent } =
    projectArtifactMountState(
      result.view,
      data.predictionPrompt,
      history,
      { learnerId: tx.learner, sessionId, turnId: data.turnId, mountId },
      await grantedAssets(tx, sessionId, result.view),
    );
  const release = data.assessment ? assessmentRelease(data.assessment.release) : undefined;
  if (!projected.ok) throw new MountUnavailable(projected.code);
  const calc = data.calcBindings !== undefined
    ? await verifyStoredCalcBindings(createExternalSourceReader(tx, { purpose, check, remoteOnly: true }), data.calcBindings)
    : undefined;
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
      ? { assessment: await readArtifactAssessment(tx, release.releaseRef, { id: factId(submissionEvent.id), rev: 1 as Revision }) }
      : {}),
    saved: savedArtifactCheckpoints(history),
    commandId: latest?.receipt?.commandId ?? null,
  };
  return { mount, grant, history, snapshot, release, source, manifest: data.manifest };
}

async function readMount(tx: ReadTransaction, sessionId: string, mountId: string, check: ExternalSourceCheck, through?: number) {
  try {
    return await projectMount(tx, sessionId, mountId, check, through);
  } catch (error) {
    if (isUnconfirmed(error)) throw new RequestError(503, '暂时无法核对作品来源，请重试。');
    if (unavailableMount(error)) throw conflict(error instanceof MountUnavailable ? error.message : '作品或依据已不可读。');
    throw error;
  }
}

export async function turnArtifacts(tx: ReadTransaction, session: string, turn: string, check: ExternalSourceCheck) {
  const { rows } = await listTurnArtifactIds(tx, session, turn);
  const snapshots: Awaited<ReturnType<typeof projectMount>>['snapshot'][] = [];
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

export async function classroomMountEvidence(tx: ReadTransaction, session: string, turn: string, check: ExternalSourceCheck) {
  const { snapshots, unconfirmed } = await turnArtifacts(tx, session, turn, check);
  if (unconfirmed.length) throw new RequestError(503, '暂时无法核对课堂作品依据。');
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

export async function readClassroomMountEvidence(
  tx: ReadTransaction, session: string, turn: string, evidence: ClassroomEvidence, check: ExternalSourceCheck,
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

async function freezeBindings(tx: ReadTransaction, view: InteractiveArtifact, raw: unknown, requireSandbox: boolean, check?: ExternalSourceCheck) {
  try {
    return await freezeCalcBindingsForMount(createExternalSourceReader(tx, { purpose, ...(check ? { check } : {}), remoteOnly: true }), view as unknown as JsonObject, raw, requireSandbox);
  } catch (error) {
    if (error instanceof CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError || isExternalSourceUnconfirmed(error)) throw error;
    throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
  }
}

export async function mountArtifact(
  db: Db, turnId: string, step: number, args: Record<string, unknown>,
  authorize: (tx: ReadTransaction) => Promise<Manifest>, readWitness?: ReadArtifactAssessmentWitness,
) {
  const host = studioHost(db);
  const checked = compileArtifact(args.view);
  if (!checked.ok) {
    return {
      ...learningToolError('invalid_args', 'view', checked.error),
      selfHeal: checked.selfHeal,
    };
  }
  const prompt = args.predictionPrompt ?? null;
  if (prompt !== null && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 160)) {
    return learningToolError('invalid_args', 'predictionPrompt', '预测提示应为 1–160 字。');
  }
  const id = stableId('artifact-mount', turnId, String(step));
  const view: InteractiveArtifact = { ...checked.view, id: 'work-' + id.toLowerCase() };
  const requireSandbox = requiresSandboxCalculation(view as unknown as JsonObject, prompt);
  let assessment: unknown;
  if (args.sentenceBreaks !== undefined) {
    if (!prompt) return learningToolError('invalid_args', 'predictionPrompt', '正式断句须先保存预测。');
    if (view.version !== 1) return learningToolError('invalid_args', 'sentenceBreaks', '正式断句仅适用于 v1 断句作品。');
    try {
      assessment = qualifyArtifactAssessment({ id: factId(id), rev: 1 as Revision }, view, prompt, args.sentenceBreaks, readWitness);
    } catch (error) {
      return learningToolError('invalid_args', 'sentenceBreaks', error instanceof Error ? error.message : '正式断句无法发放。');
    }
  }
  try {
    const data = await externalSourceReadScope(db, studioLearner, { readOnly: true }).read(async (tx, check) => {
      const manifest = await authorize(tx);
      const turn = studyTurn((await readTeachingTurn(tx, turnId)).value);
      const existing = await readRevisionManifestTick(tx, factId(id));
      const calcBindings = existing !== undefined
        ? await readExistingMountCalcBindings(tx, factId(id), view as unknown as JsonObject, args.calcBindings)
        : requireSandbox || calcBindingsNeeded(view as unknown as JsonObject, args.calcBindings)
          ? await freezeBindings(tx, view, args.calcBindings, requireSandbox, check)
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
    const receipt = await host.boundHandler(
      [await studioModule('content')],
      createStudioCommandHooks({
        afterFactsChanged: async tx => {
          await authorize(tx);
          if (data.calcBindings !== undefined) await freezeBindings(tx, view, data.calcBindings, requireSandbox);
          await notifyTurnStreamSession(tx, data.sessionId, studioLearner);
        },
      }),
    )({ actor: 'companion', purpose, type: 'content.mountArtifact', id: commandId(stableId('mount-command', id)), input: { id, data } as unknown as Json });
    return { mountId: id, revision: view.revision, commandId: receipt.commandId, state: receipt.state };
  } catch (error) {
    if (error instanceof CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError) {
      return learningToolError('invalid_args', 'calcBindings', error.message);
    }
    if (isUnconfirmed(error)) {
      return learningToolError('invalid_args', 'calcBindings', '暂时无法核对验算工件的外部来源，请稍后重试。');
    }
    throw error;
  }
}

export async function actOnArtifact(db: Db, session: string, raw: Record<string, unknown>) {
  const host = studioHost(db);
  const requestId = clientRequest(raw.requestId);
  if (typeof raw.mountId !== 'string' || !ulidExact.test(raw.mountId)) throw new RequestError(400, '作品标识无效。');
  const mountId = raw.mountId;
  const read = () => externalSourceReadScope(db, studioLearner, { readOnly: false }).read((tx, check) => readMount(tx, session, mountId, check));
  const { mount, grant, history, snapshot, release } = await read();
  const key = artifactIntentCommandId(requestId);
  const confirmed = (state: typeof snapshot, receipt: CommandReceipt | null | undefined) => {
    if (receipt?.state !== 'done' || receipt.commandId !== key) throw conflict('操作回执尚未确认。');
    return { receipt: { ...receipt, requestId, mountId, status: 'accepted' }, snapshot: state };
  };
  const existing = history.find(e => e.requestId === requestId);
  if (existing) {
    const expected = canonicalJsonString({ version: 1, mountId, requestId, baseStateRev: existing.stateRev - 1, action: existing.action });
    if (canonicalJsonString(raw) !== expected) throw conflict('同一操作身份的载荷不一致。');
    return confirmed(snapshot, existing.receipt);
  }
  const execute = async ({ input }: { input: { intent: ArtifactIntentV1 } }) => {
    const { action } = input.intent;
    const estimate = action.answers.estimate;
    if (snapshot.predicting && (estimate?.kind !== 'text' || !estimate.text.trim())) throw conflict('请先写下预测。');
    if (action.intent === 'submit' && action.trace.omitted) throw conflict('操作轨迹不完整。');
    const stateRev = mount.stateRev + 1;
    const id = stableId('artifact-action', mountId, String(stateRev));
    const submission = action.intent === 'submit' ? projectArtifactSubmission(mountId, snapshot.view, id, action, release) : undefined;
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
      return await host.boundHandler(
        [await studioModule('activity')],
        createStudioCommandHooks({
          afterFactsChanged: async (tx, tick) => {
            await assertClassroomAction(tx, session, mount.turnId);
            const current = await readMount(tx, session, mountId, externalSourceReadScope(db, studioLearner).check(tx));
            if (current.release && action.intent === 'submit') {
              const submittedFact = await createCommandReadContext(tx, purpose).fact(factId(id), { mode: 'following' });
              await registerFormalAssessment(tx, tick, artifactAssessmentPolicy, current.source, submittedFact);
            }
            await notifyTurnStreamSession(tx, session, studioLearner);
          },
        }),
      )({ actor: 'learner', purpose, type: 'activity.recordArtifactAction', id: key, input: { id, data } as Json });
    } catch (error) {
      if (isKernelErrorKind(error, 'already_exists') || isKernelErrorKind(error, 'duplicate_command')) {
        throw conflict('操作基版本或身份冲突。');
      }
      throw error;
    }
  };
  const checked = await handleArtifactIntent(mount, grant, raw, { readInput: async () => null, execute: { submit: execute } });
  if (!checked.ok) throw conflict(checked.code);
  if (checked.kind === 'verified') await execute(checked.request);
  const current = await read();
  return confirmed(current.snapshot, current.history.find(e => e.requestId === requestId)?.receipt);
}

export function openShadowAudio(db: Db, activity: readonly LoadedModule[], activityHooks: ReturnType<typeof createStudioCommandHooks>) {
  const host = studioHost(db);
  const invalid = (status: number, message: string): never => { throw new RequestError(status, message); };
  const gate = (tx: ReadTransaction, mountId: string) =>
    mountBasis(tx, mountId, externalSourceReadScope(db, studioLearner).check(tx)).then(basis => basis ?? null, (error: unknown) => {
      if (error instanceof MountUnavailable || isFactUnavailable(error)) return null;
      if (error instanceof Error && error.message === '__EXTERNAL_UNCONFIRMED__') throw new RequestError(503, '暂时无法核对作品来源，请重试。');
      throw error;
    });

  async function observations(tx: ReadTransaction, mountId: string): Promise<readonly ShadowObservationView[]> {
    const basis = await gate(tx, mountId);
    if (!basis) return [];
    const read = createCommandReadContext(tx, purpose);
    const views: ShadowObservationView[] = [];
    for (const id of await listFactIds(tx, { types: [shadowObservationType] })) {
      const fact = await readable(() => read.fact(id, { mode: 'following' }));
      if (!fact || fact.type !== shadowObservationType) continue;
      const value = shadowObservation(fact.value);
      if (value.mountId !== mountId) continue;
      const node = findAudioAsset(basis.view, value.nodeId);
      views.push({ ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) });
    }
    return views;
  }

  async function save(input: Record<string, unknown>) {
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(requestId)) return invalid(400, '请求标识无效。');
    let parsed;
    try { parsed = shadowObservationInput(input); }
    catch (error) { return invalid(400, error instanceof Error && error.message ? error.message : '跟读观察无效。'); }
    const watermark = input.deletionWatermark;
    const basis = await host.snapshot(tx => gate(tx, parsed.mountId));
    if (!basis) return invalid(403, '这段示范音当前不允许学习使用。');
    const mountId = String(parsed.mountId ?? '');
    const hooks: typeof activityHooks = {
      ...activityHooks,
      async onFactsChanged(tx, tick, changes) {
        if (!(await gate(tx, mountId))) throw new RequestError(403, '这段示范音当前不允许学习使用。');
        await activityHooks.onFactsChanged?.(tx, tick, changes);
      },
    };
    const receipt = await host.boundHandler(activity, hooks)({
      purpose,
      type: saveShadowObservationCommand,
      id: commandId(stableId('shadow-observation-command', requestId)),
      input: parsed as Json,
      ...(typeof watermark === 'string' ? { deletionWatermark: watermark } : {}),
    }).catch(error => {
      if (isFactReadDenied(error)) return invalid(403, '这段示范音当前不允许学习使用。');
      if (isFactNotFound(error)) return invalid(404, '这个作品版本已不可打开。');
      if (error instanceof Error && /revision conflict/i.test(error.message)) return invalid(409, '这条观察刚在别处更新，请刷新后再试。');
      if (error instanceof Error && 'status' in error && typeof error.status === 'number') throw error;
      return invalid(400, error instanceof Error && error.message ? error.message : '跟读观察无效。');
    });
    const written = receipt.wrote[0] ?? { id: shadowObservationFactId(parsed.mountId, parsed.nodeId) };
    const observation = await host.snapshot(async tx => {
      const fact = await readable(() => createCommandReadContext(tx, purpose).fact(factId(written.id), { mode: 'following' }));
      if (!fact || fact.type !== shadowObservationType) return null;
      const value = shadowObservation(fact.value);
      const node = findAudioAsset(basis.view, value.nodeId);
      return { ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) };
    });
    return { observation };
  }

  async function assetBytes(tx: ReadTransaction, sessionId: string, assetId: string) {
    const read = createCommandReadContext(tx, purpose);
    for (const id of await listFactIds(tx, { types: [mountedArtifactType] })) {
      const mount = await readable(() => read.fact(id, { mode: 'following' }));
      if (!mount || mount.type !== mountedArtifactType) continue;
      const value = mount.value as { readonly sessionId?: string; readonly view?: unknown };
      if (value.sessionId !== sessionId || !audioAssetIds(value.view).has(assetId)) continue;
      const basis = await gate(tx, String(id));
      if (!basis || !basis.assets.includes(assetId)) return undefined;
      const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel });
      return row?.state === 'done' ? artifactAudioResult(row.result) : undefined;
    }
    return undefined;
  }

  const asset = (sessionId: string, assetId: string) => host.snapshot(tx => assetBytes(tx, sessionId, assetId));
  const ulid = (value: string | null, message: string) => { if (value && ulidExact.test(value)) return value; throw new RequestError(400, message); };

  return {
    observations,
    save,
    asset,
    routes(kit: StudioRouteKit) {
      kit.get('/api/activities/shadow-observations', (_p, url) => host.snapshot(tx => observations(tx, ulid(url.searchParams.get('mountId'), '作品挂载标识无效。'))));
      kit.offline('/api/activities/shadow-observations', (input, watermark) => save({ ...input, deletionWatermark: watermark }), 201);
      kit.raw('GET', '/api/artifacts/assets/:seg', async (_req, res, [id], url) => {
        if (!id || !assetIdPattern.test(id)) throw new RequestError(400, '示范音引用无效。');
        const audio = await asset(ulid(url.searchParams.get('session'), '示范音引用无效。'), id);
        if (!audio) throw new RequestError(404, '示范音暂不可读取。');
        const bytes = Buffer.from(audio.data, 'base64');
        res.writeHead(200, { 'Content-Type': audio.mediaType, 'Content-Length': String(bytes.length), 'Cache-Control': 'private, no-store' });
        res.end(bytes);
      });
    },
  };
}
