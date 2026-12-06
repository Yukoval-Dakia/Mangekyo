import { learningToolError } from '../../../executors/teaching/tool-error.ts';
import * as k from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { assessmentRelease } from '../../../modules/activity/views/assessment-values.ts';
import type { ClassroomEvidence } from '../../../modules/activity/classroom.ts';
import * as sh from '../../../modules/activity/shadow-observation.ts';
import { studyTurn } from '../../../modules/activity/values.ts';
import { artifactMount } from '../../../modules/content/artifact.ts';
import { CalcArtifactSpoilerError, requiresSandboxCalculation } from '../../../modules/content/calc-artifact-binding.ts';
import { artifactIntentCommandId, handleArtifactIntent, projectArtifactMountState, projectArtifactSubmission } from '../../../surfaces/shared/presentation/artifact-intent.ts';
import { compileArtifact, savedArtifactCheckpoints, type ArtifactAction, type ArtifactIntentV1, type InteractiveArtifact } from '../../../surfaces/shared/presentation/index.ts';
import * as hc from '../core/index.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import { artifactAssessmentPolicy, qualifyArtifactAssessment, readArtifactAssessment, type ReadArtifactAssessmentWitness } from './artifact-assessment.ts';
import * as calc from './calc-artifacts.ts';
import { assertClassroomAction } from './classroom.ts';
import { registerFormalAssessment } from './formal-assessment.ts';
import { externalScope, openFact, parseUlid, scanTypedFacts, sendPrivateBinary } from './shared.ts';

export { mountPermissionFields } from '../../../modules/activity/artifact-action.ts';
export { CalcBindingUnavailableError, calcBindingsNeeded, calcOutputDigest, freezeCalcBindingsForMount, readCalcBindingCurrents, readExistingMountCalcBindings, verifyStoredCalcBindings } from './calc-artifacts.ts';
export class MountUnavailable extends Error {}

const conflict = (msg: string) => new hc.RequestError(409, msg);
const unavailableMount = (error: unknown) => error instanceof MountUnavailable || k.isFactUnavailable(error);
const isUnconfirmed = (error: unknown) => k.isExternalSourceUnconfirmed(error) || (error instanceof Error && error.message === '__EXTERNAL_UNCONFIRMED__');
const assessmentDerivationId = (assessment: unknown): string | null =>
  assessment && typeof assessment === 'object' && 'derivationId' in assessment ? (assessment as { derivationId: string }).derivationId : null;
const readAudioReceipt = (tx: k.ReadTransaction, sessionId: string, assetId: string) =>
  k.readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: sh.artifactAudioEffectLabel });

async function openAuthorizedMount(tx: k.ReadTransaction, mountId: string, check: k.ExternalSourceCheck, expectedSession?: string) {
  const reader = hc.teachingRead(tx);
  const source = await reader.fact(k.factId(mountId), { mode: 'following' });
  if (source.type !== sh.mountedArtifactType || source.ref.rev !== 1) throw new MountUnavailable('作品不可用。');
  const data = artifactMount(source.value);
  if (expectedSession !== undefined && data.sessionId !== expectedSession) throw new MountUnavailable('作品不属于本次对话。');
  const submission = studyTurn((await hc.readTeachingTurn(tx, data.turnId)).value);
  if (submission.sessionId !== data.sessionId) throw new MountUnavailable('作品不属于本次对话。');
  const work = await k.readSlotStatus(tx, hc.slotType, data.turnId);
  if (!work || work.lastError) throw new MountUnavailable('此回合已停止。');
  const compiled = compileArtifact(data.view);
  if (!compiled.ok) throw new MountUnavailable('无法读取这个作品版本。');
  const authority = (await teachingResultAuthority(tx, data.turnId, submission, data.manifest, hc.workspaceGrantChecker(tx), check)).state;
  if (authority === 'unconfirmed') throw new Error('__EXTERNAL_UNCONFIRMED__');
  if (authority === 'withdrawn') throw new MountUnavailable('作品的依据已变更。');
  const assets = (await Promise.all([...sh.audioAssetIds(compiled.view)].map(async assetId => {
    const row = await readAudioReceipt(tx, data.sessionId, assetId);
    return row?.state === 'done' && sh.artifactAudioResult(row.result) ? assetId : null;
  }))).filter((id): id is string => id !== null);
  return { reader, source, data, view: compiled.view, assets };
}

async function projectMount(tx: k.ReadTransaction, sessionId: string, mountId: string, check: k.ExternalSourceCheck, through?: number) {
  const { reader, source, data, view, assets } = await openAuthorizedMount(tx, mountId, check, sessionId);
  const history: { stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean; id: string; receipt: k.CommandReceipt | null; witness: k.FactSnapshot }[] = [];
  for (const { id, receipt } of (await hc.listArtifactActionReceipts(tx, mountId, through ?? null)).rows) {
    const fact = await reader.fact<{ stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean }>(k.factId(id), { mode: 'following' });
    if (fact.ref.rev !== 1 || (through !== undefined && fact.value.stateRev !== history.length + 1)) throw new MountUnavailable('操作记录的版本已变化。');
    history.push({ ...fact.value, id, receipt, witness: fact as unknown as k.FactSnapshot });
  }
  const { mount, grant, projected, hostState, submitted, predicting, unavailable, prediction, submissionEvent } =
    projectArtifactMountState(view, data.predictionPrompt, history, { learnerId: tx.learner, sessionId, turnId: data.turnId, mountId }, assets);
  if (!projected.ok) throw new MountUnavailable(projected.code);
  const release = data.assessment ? assessmentRelease(data.assessment.release) : undefined;
  const verifiedCalc = data.calcBindings !== undefined ? await calc.verifyStoredCalcBindings(hc.createExternalSourceReader(tx, { purpose: hc.purpose, check, remoteOnly: true }), data.calcBindings) : undefined;
  const snapshot = {
    ...projected.snapshot, hostState, submitted, predicting, unavailable,
    ...(verifiedCalc ? { calcBindings: verifiedCalc.bindings, calcVerification: verifiedCalc.verification } : {}),
    prediction: prediction ? { id: prediction.id, ...(release ? { rev: 1 } : {}), answer: prediction.action.answers.estimate } : null,
    ...(release ? { questionRef: release.releaseRef } : {}),
    ...(release && submissionEvent ? { assessment: await readArtifactAssessment(tx, release.releaseRef, { id: k.factId(submissionEvent.id), rev: 1 as k.Revision }) } : {}),
    saved: savedArtifactCheckpoints(history), commandId: history.at(-1)?.receipt?.commandId ?? null,
  };
  return { mount, grant, history, snapshot, release, source, manifest: data.manifest };
}

const readMount = (tx: k.ReadTransaction, sessionId: string, mountId: string, check: k.ExternalSourceCheck, through?: number) =>
  projectMount(tx, sessionId, mountId, check, through).catch(error => {
    if (isUnconfirmed(error)) throw new hc.RequestError(503, '暂时无法核对作品来源，请重试。');
    if (unavailableMount(error)) throw conflict(error instanceof MountUnavailable ? error.message : '作品或依据已不可读。');
    throw error;
  });

export async function turnArtifacts(tx: k.ReadTransaction, session: string, turn: string, check: k.ExternalSourceCheck) {
  const snapshots: Awaited<ReturnType<typeof projectMount>>['snapshot'][] = [];
  const unconfirmed: string[] = [];
  for (const { id } of (await hc.listTurnArtifactIds(tx, session, turn)).rows) {
    try { snapshots.push((await projectMount(tx, session, id, check)).snapshot); }
    catch (error) {
      if (isUnconfirmed(error)) unconfirmed.push(id);
      else if (!unavailableMount(error)) throw error;
    }
  }
  return { snapshots, unconfirmed };
}

export async function classroomMountEvidence(tx: k.ReadTransaction, session: string, turn: string, check: k.ExternalSourceCheck) {
  const { snapshots, unconfirmed } = await turnArtifacts(tx, session, turn, check);
  if (unconfirmed.length) throw new hc.RequestError(503, '暂时无法核对课堂作品依据。');
  return snapshots.filter(item => item.stateRev > 0).map(item => ({ mountId: item.mountId, stateRev: item.stateRev, assessmentId: assessmentDerivationId(item.assessment) }));
}

export async function readClassroomMountEvidence(tx: k.ReadTransaction, session: string, turn: string, evidence: ClassroomEvidence, check: k.ExternalSourceCheck) {
  const result = await readMount(tx, session, evidence.mountId, check, evidence.stateRev);
  if (result.mount.turnId !== turn || result.snapshot.stateRev !== evidence.stateRev) return undefined;
  const { assessment } = result.snapshot;
  if (evidence.assessmentId && assessmentDerivationId(assessment) !== evidence.assessmentId) return undefined;
  return { ...result, assessment: evidence.assessmentId === null ? undefined : assessment };
}

const freezeBindings = (tx: k.ReadTransaction, view: InteractiveArtifact, raw: unknown, requireSandbox: boolean, check?: k.ExternalSourceCheck) =>
  calc.freezeCalcBindingsForMount(hc.createExternalSourceReader(tx, { purpose: hc.purpose, ...(check ? { check } : {}), remoteOnly: true }), view as unknown as k.JsonObject, raw, requireSandbox);

export async function mountArtifact(
  db: k.Db, turnId: string, step: number, args: Record<string, unknown>,
  authorize: (tx: k.ReadTransaction) => Promise<k.Manifest>, readWitness?: ReadArtifactAssessmentWitness,
) {
  const checked = compileArtifact(args.view);
  if (!checked.ok) return { ...learningToolError('invalid_args', 'view', checked.error), selfHeal: checked.selfHeal };
  const prompt = args.predictionPrompt ?? null;
  if (prompt !== null && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 160)) return learningToolError('invalid_args', 'predictionPrompt', '预测提示应为 1–160 字。');
  const id = k.stableId('artifact-mount', turnId, String(step));
  const view: InteractiveArtifact = { ...checked.view, id: 'work-' + id.toLowerCase() };
  const requireSandbox = requiresSandboxCalculation(view as unknown as k.JsonObject, prompt);
  let assessment: unknown;
  if (args.sentenceBreaks !== undefined) {
    if (!prompt) return learningToolError('invalid_args', 'predictionPrompt', '正式断句须先保存预测。');
    if (view.version !== 1) return learningToolError('invalid_args', 'sentenceBreaks', '正式断句仅适用于 v1 断句作品。');
    try { assessment = qualifyArtifactAssessment({ id: k.factId(id), rev: 1 as k.Revision }, view, prompt, args.sentenceBreaks, readWitness); }
    catch (error) { return learningToolError('invalid_args', 'sentenceBreaks', error instanceof Error ? error.message : '正式断句无法发放。'); }
  }
  try {
    const data = await externalScope(db, { readOnly: true }).read(async (tx, check) => {
      const manifest = await authorize(tx);
      const turn = studyTurn((await hc.readTeachingTurn(tx, turnId)).value);
      const existing = await k.readRevisionManifestTick(tx, k.factId(id));
      const calcBindings = existing !== undefined
        ? await calc.readExistingMountCalcBindings(tx, k.factId(id), view as unknown as k.JsonObject, args.calcBindings)
        : requireSandbox || calc.calcBindingsNeeded(view as unknown as k.JsonObject, args.calcBindings)
          ? await freezeBindings(tx, view, args.calcBindings, requireSandbox, check) : undefined;
      return { turnId, sessionId: turn.sessionId, manifest: { ...manifest, gatherTick: existing ?? manifest.gatherTick }, view, predictionPrompt: prompt, ...(assessment ? { assessment } : {}), ...(calcBindings === undefined ? {} : { calcBindings }) };
    });
    const receipt = await hc.studioHost(db).boundHandler([await hc.studioModule('content')], hc.createStudioCommandHooks({
      afterFactsChanged: async tx => {
        await authorize(tx);
        if (data.calcBindings !== undefined) await freezeBindings(tx, view, data.calcBindings, requireSandbox);
        await hc.notifyTurnStreamSession(tx, data.sessionId, hc.studioLearner);
      },
    }))({ actor: 'companion', purpose: hc.purpose, type: 'content.mountArtifact', id: k.commandId(k.stableId('mount-command', id)), input: { id, data } as unknown as k.Json });
    return { mountId: id, revision: view.revision, commandId: receipt.commandId, state: receipt.state };
  } catch (error) {
    if (error instanceof CalcArtifactSpoilerError || error instanceof calc.CalcBindingUnavailableError) return learningToolError('invalid_args', 'calcBindings', error.message);
    if (isUnconfirmed(error)) return learningToolError('invalid_args', 'calcBindings', '暂时无法核对验算工件的外部来源，请稍后重试。');
    throw error;
  }
}

export async function actOnArtifact(db: k.Db, session: string, raw: Record<string, unknown>) {
  const host = hc.studioHost(db);
  const requestId = hc.clientRequest(raw.requestId);
  const mountId = parseUlid(raw.mountId, '作品标识无效。');
  const read = () => externalScope(db, { readOnly: false }).read((tx, check) => readMount(tx, session, mountId, check));
  const { mount, grant, history, snapshot, release } = await read();
  const key = artifactIntentCommandId(requestId);
  const confirmed = (state: typeof snapshot, receipt: k.CommandReceipt | null | undefined) => {
    if (receipt?.state !== 'done' || receipt.commandId !== key) throw conflict('操作回执尚未确认。');
    return { receipt: { ...receipt, requestId, mountId, status: 'accepted' }, snapshot: state };
  };
  const existing = history.find(e => e.requestId === requestId);
  if (existing) {
    if (k.canonicalJsonString(raw) !== k.canonicalJsonString({ version: 1, mountId, requestId, baseStateRev: existing.stateRev - 1, action: existing.action })) throw conflict('同一操作身份的载荷不一致。');
    return confirmed(snapshot, existing.receipt);
  }
  const execute = async ({ input }: { input: { intent: ArtifactIntentV1 } }) => {
    const { action } = input.intent;
    const estimate = action.answers.estimate;
    if (snapshot.predicting && (estimate?.kind !== 'text' || !estimate.text.trim())) throw conflict('请先写下预测。');
    if (action.intent === 'submit' && action.trace.omitted) throw conflict('操作轨迹不完整。');
    const stateRev = mount.stateRev + 1;
    const id = k.stableId('artifact-action', mountId, String(stateRev));
    const submission = action.intent === 'submit' ? projectArtifactSubmission(mountId, snapshot.view, id, action, release) : undefined;
    if (action.intent === 'submit' && !submission) throw conflict('提交动作未声明。');
    const data = { stateRev, mountId, sessionId: session, turnId: mount.turnId, requestId, action: { ...action }, prediction: snapshot.predicting, predictionRef: snapshot.prediction?.id ?? null, ...(submission ? { submission, traceSource: 'learner-reported' } : {}) };
    return host.boundHandler([await hc.studioModule('activity')], hc.createStudioCommandHooks({
      afterFactsChanged: async (tx, tick) => {
        await assertClassroomAction(tx, session, mount.turnId);
        const current = await readMount(tx, session, mountId, externalScope(db).check(tx));
        if (current.release && action.intent === 'submit') await registerFormalAssessment(tx, tick, artifactAssessmentPolicy, current.source, await hc.teachingRead(tx).fact(k.factId(id), { mode: 'following' }));
        await hc.notifyTurnStreamSession(tx, session, hc.studioLearner);
      },
    }))({ actor: 'learner', purpose: hc.purpose, type: 'activity.recordArtifactAction', id: key, input: { id, data } as k.Json }).catch(error => {
      if (k.isKernelErrorKind(error, 'already_exists') || k.isKernelErrorKind(error, 'duplicate_command')) throw conflict('操作基版本或身份冲突。');
      throw error;
    });
  };
  const checked = await handleArtifactIntent(mount, grant, raw, { readInput: async () => null, execute: { submit: execute } });
  if (!checked.ok) throw conflict(checked.code);
  if (checked.kind === 'verified') await execute(checked.request);
  const current = await read();
  return confirmed(current.snapshot, current.history.find(e => e.requestId === requestId)?.receipt);
}

export function openShadowAudio(db: k.Db, activity: readonly LoadedModule[], activityHooks: ReturnType<typeof hc.createStudioCommandHooks>) {
  const host = hc.studioHost(db);
  const deniedAudio = () => new hc.RequestError(403, '这段示范音当前不允许学习使用。');
  const gate = (tx: k.ReadTransaction, mountId: string) =>
    openAuthorizedMount(tx, mountId, externalScope(db).check(tx)).catch((error: unknown) => {
      if (unavailableMount(error)) return null;
      if (isUnconfirmed(error)) throw new hc.RequestError(503, '暂时无法核对作品来源，请重试。');
      throw error;
    });
  const projectObservation = (fact: k.FactSnapshot, view: InteractiveArtifact): sh.ShadowObservationView => {
    const value = sh.shadowObservation(fact.value);
    const node = sh.findAudioAsset(view, value.nodeId);
    return { ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) };
  };
  const observations = async (tx: k.ReadTransaction, mountId: string): Promise<readonly sh.ShadowObservationView[]> => {
    const basis = await gate(tx, mountId);
    if (!basis) return [];
    const views: sh.ShadowObservationView[] = [];
    for await (const fact of scanTypedFacts(tx, hc.teachingRead(tx), sh.shadowObservationType)) if (sh.shadowObservation(fact.value).mountId === mountId) views.push(projectObservation(fact, basis.view));
    return views;
  };
  const save = async (input: Record<string, unknown>) => {
    const requestId = hc.clientRequest(input.requestId);
    const parsed = hc.parseRequest(() => sh.shadowObservationInput(input), '跟读观察无效。');
    const basis = await host.snapshot(tx => gate(tx, parsed.mountId));
    if (!basis) throw deniedAudio();
    const receipt = await host.boundHandler(activity, {
      ...activityHooks,
      async onFactsChanged(tx, tick, changes) {
        if (!(await gate(tx, String(parsed.mountId ?? '')))) throw deniedAudio();
        await activityHooks.onFactsChanged?.(tx, tick, changes);
      },
    })({ purpose: hc.purpose, type: sh.saveShadowObservationCommand, id: k.commandId(k.stableId('shadow-observation-command', requestId)), input: parsed as k.Json, ...(typeof input.deletionWatermark === 'string' ? { deletionWatermark: input.deletionWatermark } : {}) }).catch(error => {
      if (k.isFactReadDenied(error)) throw deniedAudio();
      if (k.isFactNotFound(error)) throw new hc.RequestError(404, '这个作品版本已不可打开。');
      if (error instanceof Error && /revision conflict/i.test(error.message)) throw conflict('这条观察刚在别处更新，请刷新后再试。');
      if (error instanceof hc.RequestError) throw error;
      throw new hc.RequestError(400, error instanceof Error && error.message ? error.message : '跟读观察无效。');
    });
    const writtenId = (receipt.wrote[0] ?? { id: sh.shadowObservationFactId(parsed.mountId, parsed.nodeId) }).id;
    const observation = await host.snapshot(async tx => {
      const fact = await openFact(hc.teachingRead(tx), k.factId(writtenId));
      return fact?.type === sh.shadowObservationType ? projectObservation(fact, basis.view) : null;
    });
    return { observation };
  };
  const asset = (sessionId: string, assetId: string) => host.snapshot(async tx => {
    for await (const mount of scanTypedFacts(tx, hc.teachingRead(tx), sh.mountedArtifactType)) {
      const value = mount.value as { readonly sessionId?: string; readonly view?: unknown };
      if (value.sessionId !== sessionId || !sh.audioAssetIds(value.view).has(assetId)) continue;
      if (!(await gate(tx, String(mount.ref.id)))?.assets.includes(assetId)) return undefined;
      const row = await readAudioReceipt(tx, sessionId, assetId);
      return row?.state === 'done' ? sh.artifactAudioResult(row.result) : undefined;
    }
    return undefined;
  });
  return {
    observations, save, asset,
    routes(kit: hc.StudioRouteKit) {
      kit.get('/api/activities/shadow-observations', (_p, url) => host.snapshot(tx => observations(tx, parseUlid(url.searchParams.get('mountId'), '作品挂载标识无效。'))));
      kit.offline('/api/activities/shadow-observations', (input, watermark) => save({ ...input, deletionWatermark: watermark }), 201);
      kit.raw('GET', '/api/artifacts/assets/:seg', async (_req, res, [id], url) => {
        if (!id || !sh.assetIdPattern.test(id)) throw new hc.RequestError(400, '示范音引用无效。');
        const audio = await asset(parseUlid(url.searchParams.get('session'), '示范音引用无效。'), id);
        if (!audio) throw new hc.RequestError(404, '示范音暂不可读取。');
        const bytes = Buffer.from(audio.data, 'base64');
        sendPrivateBinary(res, audio.mediaType, bytes, { 'Content-Length': String(bytes.length) });
      });
    },
  };
}
