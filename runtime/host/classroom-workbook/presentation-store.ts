import type { CalculationArtifact } from '@mangekyo/teaching/agent-tools';
import { classifyArtifact, type StoredCalcArtifact } from '@mangekyo/teaching/calc-artifacts';
import type { PersistedCalcArtifact } from '@mangekyo/teaching/learning-tools';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import { drawingStroke } from '@mangekyo/presentation-runtime';
import {
  gatherSnapshot, sealCandidate, submitCandidate, type CandidatePolicy,
} from '@mangekyo/kernel/host-api';
import * as k from '@mangekyo/kernel/host-api';
import { artifactActionRecord } from '@mangekyo/module-activity/views/artifact-action-values';
import type { ClassroomEvidence } from '@mangekyo/module-activity/views/classroom-values';
import * as sh from '@mangekyo/module-activity/views/shadow-observation-values';
import * as shView from '@mangekyo/module-activity/views/shadow-observation';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { failWork, readWork, type WorkRef } from '@mangekyo/kernel/host-api';
import artifactAssessmentSlotDef from '@mangekyo/module-activity/slots/artifact-formal-assessment';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import type { AssessmentPublicationTarget } from '@mangekyo/module-activity/views/assessment-publication';
import {
  assessmentRelease, assessmentResult, assessmentSubmission, formalAssessmentValue,
  type AssessmentRelease, type AssessmentRevisionRef, type AssessmentSubmission,
} from '@mangekyo/module-activity/views/assessment-values';
import { evaluateSentenceBreaks, sentenceBreakRelease } from '@mangekyo/module-content/views/sentence-break-assessment';
import {
  qualifySentenceBreakAssessment, sentenceBreakWitness, type SentenceBreakPublicationEvidence,
} from '@mangekyo/module-activity/views/sentence-break-publication';
import { artifactMount } from '@mangekyo/module-content/views/artifact';
import * as cb from '@mangekyo/module-content/views/calc-artifact-binding';
import {
  artifactIntentCommandId, handleArtifactIntent, projectArtifactMountState, projectArtifactSubmission,
} from './host-authority.ts';
import {
  artifactSchema, compileArtifact, savedArtifactCheckpoints, sentenceBreakQuestion,
  type Artifact, type ArtifactAction, type ArtifactIntentV1, type InteractiveArtifact,
} from '../../../surfaces/shared/presentation/index.ts';
import * as hc from '../core/index.ts';
import { listArtifactActionReceipts } from '@mangekyo/module-activity/views/artifact-action-receipts';
import { listTurnArtifactIds } from '@mangekyo/module-content/views/turn-artifacts';
import { readShadowMount } from '../knowledge/shadow-observations.ts';
import { assertClassroomAction } from './classroom.ts';
import {
  asRecord, externalScope, isPositiveInt, openFact, parseUlid, scanTypedFacts, sendPrivateBinary, sha256Canonical, type FactReader,
} from './shared.ts';
import {
  assessmentExecutionFailed, assessmentInputsBlocked, readFormalAssessment, type AssessmentScope,
} from '../core/workbook-assessment-read.ts';
import { registerFormalAssessment } from './workbook-assessment.ts';

export { resolveSavePageWithCalcArtifacts } from '@mangekyo/teaching/calc-artifacts';
export { mountPermissionFields } from '@mangekyo/module-activity/views/artifact-action-values';
export const calcArtifactFactType = cb.calcArtifactFactType;
export class CalcBindingUnavailableError extends Error {
  override name = 'CalcBindingUnavailableError';
}
export class MountUnavailable extends Error {}

type MountHistoryEntry = {
  stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean;
  id: string; receipt: k.CommandReceipt | null; witness: k.FactSnapshot;
};

const conflict = (msg: string) => new hc.RequestError(409, msg);
const unconfirmedSourceError = () => new hc.RequestError(503, '暂时无法核对作品来源，请重试。');
const unavailableMount = (error: unknown) => error instanceof MountUnavailable || k.isFactUnavailable(error);
const isUnconfirmed = (error: unknown) =>
  k.isExternalSourceUnconfirmed(error) || (error instanceof Error && error.message === '__EXTERNAL_UNCONFIRMED__');
const assessmentDerivationId = (assessment: unknown): string | null =>
  assessment && typeof assessment === 'object' && 'derivationId' in assessment
    ? (assessment as { derivationId: string }).derivationId
    : null;
const readAudioReceipt = (tx: k.ReadTransaction, sessionId: string, assetId: string) =>
  k.readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: sh.artifactAudioEffectLabel });
const calcExternalReader = (tx: k.ReadTransaction, check?: k.ExternalSourceCheck) =>
  hc.createExternalSourceReader(tx, { purpose: hc.purpose, ...(check ? { check } : {}), remoteOnly: true });

async function openAuthorizedMount(tx: k.ReadTransaction, mountId: string, check: k.ExternalSourceCheck, expectedSession?: string) {
  const mount = await readShadowMount(tx, mountId, check, expectedSession);
  if (mount?.state === 'unconfirmed') throw new Error('__EXTERNAL_UNCONFIRMED__');
  if (mount?.state !== 'authorized') throw new MountUnavailable('作品或其依据不可用。');
  const { reader, source, data } = mount;
  const compiled = compileArtifact(data.view);
  if (!compiled.ok) throw new MountUnavailable('无法读取这个作品版本。');
  const assets = (
    await Promise.all(
      [...shView.audioAssetIds(compiled.view)].map(async assetId => {
        const row = await readAudioReceipt(tx, data.sessionId, assetId);
        return row?.state === 'done' && shView.artifactAudioResult(row.result) ? assetId : null;
      }),
    )
  ).filter((id): id is string => id !== null);
  return { reader, source, data, view: compiled.view, assets };
}

async function projectMount(tx: k.ReadTransaction, sessionId: string, mountId: string, check: k.ExternalSourceCheck, through?: number) {
  const { reader, source, data, view, assets } = await openAuthorizedMount(tx, mountId, check, sessionId);
  const history: MountHistoryEntry[] = [];
  for (const { id, receipt } of (await listArtifactActionReceipts(tx, mountId, through ?? null)).rows) {
    const fact = await reader.fact<{ stateRev: number; requestId: string; action: ArtifactAction; prediction: boolean }>(k.factId(id), {
      mode: 'following',
    });
    if (fact.ref.rev !== 1 || (through !== undefined && fact.value.stateRev !== history.length + 1))
      throw new MountUnavailable('操作记录的版本已变化。');
    history.push({ ...fact.value, id, receipt, witness: fact as unknown as k.FactSnapshot });
  }
  const { mount, grant, projected, hostState, submitted, predicting, unavailable, prediction, submissionEvent } = projectArtifactMountState(
    view, data.predictionPrompt, history, { learnerId: tx.learner, sessionId, turnId: data.turnId, mountId }, assets,
  );
  if (!projected.ok) throw new MountUnavailable(projected.code);
  const release = data.assessment ? assessmentRelease(data.assessment.release) : undefined;
  const calcReader = data.calcBindings !== undefined ? calcExternalReader(tx, check) : undefined;
  const verifiedCalc = calcReader ? await verifyStoredCalcBindings(calcReader, data.calcBindings) : undefined;
  const calcSnapshots = calcReader && verifiedCalc ? await hydrateCalcSnapshots(calcReader, verifiedCalc.bindings) : undefined;
  const snapshot = {
    ...projected.snapshot, hostState, submitted, predicting, unavailable,
    ...(verifiedCalc ? { calcBindings: verifiedCalc.bindings, calcVerification: verifiedCalc.verification } : {}),
    ...(calcSnapshots ? { calcSnapshots } : {}),
    prediction: prediction ? { id: prediction.id, ...(release ? { rev: 1 } : {}), answer: prediction.action.answers.estimate } : null,
    ...(release ? { questionRef: release.releaseRef } : {}),
    ...(release && submissionEvent
      ? { assessment: await readArtifactAssessment(tx, release.releaseRef, { id: k.factId(submissionEvent.id), rev: 1 as k.Revision }) }
      : {}),
    saved: savedArtifactCheckpoints(history),
    commandId: history.at(-1)?.receipt?.commandId ?? null,
  };
  return { mount, grant, history, snapshot, release, source, manifest: data.manifest };
}

const readMount = (tx: k.ReadTransaction, sessionId: string, mountId: string, check: k.ExternalSourceCheck, through?: number) =>
  projectMount(tx, sessionId, mountId, check, through).catch(error => {
    if (isUnconfirmed(error)) throw unconfirmedSourceError();
    if (unavailableMount(error)) throw conflict(error instanceof MountUnavailable ? error.message : '作品或依据已不可读。');
    throw error;
  });

export async function turnArtifacts(tx: k.ReadTransaction, session: string, turn: string, check: k.ExternalSourceCheck) {
  const snapshots: Awaited<ReturnType<typeof projectMount>>['snapshot'][] = [];
  const unconfirmed: string[] = [];
  for (const { id } of (await listTurnArtifactIds(tx, session, turn)).rows) {
    try {
      snapshots.push((await projectMount(tx, session, id, check)).snapshot);
    } catch (error) {
      if (isUnconfirmed(error)) unconfirmed.push(id);
      else if (!unavailableMount(error)) throw error;
    }
  }
  return { snapshots, unconfirmed };
}

export async function classroomMountEvidence(tx: k.ReadTransaction, session: string, turn: string, check: k.ExternalSourceCheck) {
  const { snapshots, unconfirmed } = await turnArtifacts(tx, session, turn, check);
  if (unconfirmed.length) throw new hc.RequestError(503, '暂时无法核对课堂作品依据。');
  return snapshots
    .filter(item => item.stateRev > 0)
    .map(item => ({ mountId: item.mountId, stateRev: item.stateRev, assessmentId: assessmentDerivationId(item.assessment) }));
}

export async function readClassroomMountEvidence(
  tx: k.ReadTransaction, session: string, turn: string, evidence: ClassroomEvidence, check: k.ExternalSourceCheck,
) {
  const result = await readMount(tx, session, evidence.mountId, check, evidence.stateRev);
  if (result.mount.turnId !== turn || result.snapshot.stateRev !== evidence.stateRev) return undefined;
  const { assessment } = result.snapshot;
  if (evidence.assessmentId && assessmentDerivationId(assessment) !== evidence.assessmentId) return undefined;
  return { ...result, assessment: evidence.assessmentId === null ? undefined : assessment };
}

const freezeBindings = (
  tx: k.ReadTransaction, view: InteractiveArtifact, raw: unknown, requireSandbox: boolean, check?: k.ExternalSourceCheck,
) => freezeCalcBindingsForMount(calcExternalReader(tx, check), view as unknown as k.JsonObject, raw, requireSandbox);

// A local input can solicit an answer even if there is no action button. Advertise the
// same subset that we allow on write, including through legacy manage_activity calls.
const displayNodes = new Set(['text', 'steps', 'scene', 'asset']);
// Audio assets become recording controls with or without a playback receipt.
const staticDisplay = (view: InteractiveArtifact) => view.version === 1 && !view.interaction &&
  view.sections.every(s => s.nodes.every(n => displayNodes.has(n.kind) && (n.kind !== 'asset' || n.media === 'image')));

export function displayArtifactSchema() {
  const view = structuredClone(artifactSchema);
  const properties = view.properties!;
  delete properties.interaction;
  const nodes = properties.sections!.items!.properties!.nodes!.items!;
  nodes.oneOf = nodes.oneOf!.filter(node => displayNodes.has(String(node.properties?.kind?.const)));
  for (const node of nodes.oneOf) {
    if (node.properties?.kind?.const === 'asset') node.properties.media = { enum: ['image'] };
  }
  return view;
}

export async function mountArtifact(
  db: k.Db,
  turnId: string,
  step: number,
  args: Record<string, unknown>,
  authorize: (tx: k.ReadTransaction) => Promise<k.Manifest>,
  readWitness?: ReadArtifactAssessmentWitness,
  displayOnly = false,
) {
  const checked = compileArtifact(args.view);
  if (!checked.ok) return { ...learningToolError('invalid_args', 'view', checked.error), selfHeal: checked.selfHeal };
  if (checked.view.version !== 1)
    return learningToolError('invalid_args', 'view.version', '旧版图解仅供回看，请直接写 mkx。');
  const prompt = args.predictionPrompt ?? null;
  if (displayOnly && (prompt !== null || !staticDisplay(checked.view)))
    return learningToolError('invalid_args', 'view', '本轮停问，只能展示静态内容。直接用正文解释即可，无需另做练习。');
  if (prompt !== null && (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 160))
    return learningToolError('invalid_args', 'predictionPrompt', '预测提示应为 1–160 字。');
  const id = k.stableId('artifact-mount', turnId, String(step));
  const view: InteractiveArtifact = { ...checked.view, id: 'work-' + id.toLowerCase() };
  const requireSandbox = cb.requiresSandboxCalculation(view as unknown as k.JsonObject, prompt);
  let assessment: unknown;
  if (args.sentenceBreaks !== undefined) {
    if (!prompt) return learningToolError('invalid_args', 'predictionPrompt', '正式断句须先保存预测。');
    try {
      assessment = qualifyArtifactAssessment({ id: k.factId(id), rev: 1 as k.Revision }, view, prompt, args.sentenceBreaks, readWitness);
    } catch (error) {
      return learningToolError('invalid_args', 'sentenceBreaks', error instanceof Error ? error.message : '正式断句无法发放。');
    }
  }
  try {
    const data = await externalScope(db, { readOnly: true }).read(async (tx, check) => {
      const manifest = await authorize(tx);
      const turn = studyTurn((await hc.readTeachingTurn(tx, turnId)).value);
      const existing = await k.readRevisionManifestTick(tx, k.factId(id));
      const calcBindings = existing !== undefined
        ? await readExistingMountCalcBindings(
          tx, k.factId(id), view as unknown as k.JsonObject, args.calcBindings, requireSandbox,
        )
        : requireSandbox || calcBindingsNeeded(view as unknown as k.JsonObject, args.calcBindings)
          ? await freezeBindings(tx, view, args.calcBindings, requireSandbox, check)
          : undefined;
      return {
        turnId, sessionId: turn.sessionId,
        manifest: { ...manifest, gatherTick: existing ?? manifest.gatherTick },
        view, predictionPrompt: prompt,
        ...(assessment ? { assessment } : {}),
        ...(calcBindings === undefined ? {} : { calcBindings }),
      };
    });
    const receipt = await hc.studioHost(db).boundHandler([await hc.studioModule('content')], hc.createStudioCommandHooks({
      afterFactsChanged: async tx => {
        await authorize(tx);
        if (requireSandbox || data.calcBindings !== undefined)
          await freezeBindings(tx, view, data.calcBindings, requireSandbox);
        await hc.notifyTurnStreamSession(tx, data.sessionId, hc.studioLearner);
      },
    }))({
      actor: 'companion', purpose: hc.purpose, type: 'content.mountArtifact',
      id: k.commandId(k.stableId('mount-command', id)), input: { id, data } as unknown as k.Json,
    });
    const result = { mountId: id, revision: view.revision, commandId: receipt.commandId, state: receipt.state };
    if (receipt.state !== 'done') return result;
    // Reopen the same authorized projection used by the session and SSE. A write receipt alone grants no actions.
    // A second call gets a new step ID. Never offer a repair after a committed write.
    const opened = await externalScope(db, { readOnly: true }).read((tx, check) =>
      projectMount(tx, data.sessionId, id, check)).catch(error => {
        if (unavailableMount(error) || isUnconfirmed(error) || error instanceof CalcBindingUnavailableError) return;
        throw error;
      });
    if (!opened || opened.mount.turnId !== turnId || opened.mount.status !== 'open' ||
        (displayOnly && !staticDisplay(opened.snapshot.view)))
      return learningToolError('access_revoked', 'view', '写入后无法确认作品可用，请勿重复挂载。');
    const displayed = opened.snapshot.view;
    const stroke = displayed.version === 1 ? drawingStroke(displayed) : undefined;
    const drawing = stroke && displayed.version === 1 && !opened.snapshot.predicting && !opened.snapshot.prediction &&
      !opened.snapshot.submitted ? {
        view: { drawingId: displayed.drawingId, revision: displayed.revision },
        canvas: { width: stroke.scene.width, height: stroke.scene.height },
        lastPoint: stroke.line.points.at(-1),
        next: '若还要在同一画布添笔，沿用这里的 view 字段和画布尺寸。只提交新增的一笔，保留标题。',
      } : undefined;
    return { ...result, turnId, actions: opened.grant.actions.map(a => a.intent), ...(drawing && { drawing }) };
  } catch (error) {
    if (unavailableMount(error)) return learningToolError('access_revoked', 'view', '当前无法展示该作品。');
    if (error instanceof cb.CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError)
      return learningToolError('invalid_args', 'calcBindings', error.message);
    if (isUnconfirmed(error)) return learningToolError('execution_failed', 'calcBindings', '暂时无法核对验算工件的外部来源，请稍后重试。');
    throw error;
  }
}

export async function actOnArtifact(db: k.Db, session: string, raw: Record<string, unknown>) {
  const host = hc.studioHost(db);
  const requestId = hc.clientRequest(raw.requestId);
  const mountId = parseUlid(raw.mountId, '作品标识无效。', 'mountId');
  const read = () => externalScope(db, { readOnly: false }).read((tx, check) => readMount(tx, session, mountId, check));
  const { mount, grant, history, snapshot, release } = await read();
  const key = artifactIntentCommandId(requestId);
  const confirmed = (state: typeof snapshot, receipt: k.CommandReceipt | null | undefined) => {
    if (receipt?.state !== 'done' || receipt.commandId !== key) throw conflict('操作回执尚未确认。');
    return { receipt: { ...receipt, requestId, mountId, status: 'accepted' }, snapshot: state };
  };
  const existing = history.find(e => e.requestId === requestId);
  if (existing) {
    if (
      k.canonicalJsonString(raw) !==
      k.canonicalJsonString({ version: 1, mountId, requestId, baseStateRev: existing.stateRev - 1, action: existing.action })
    )
      throw conflict('同一操作身份的载荷不一致。');
    return confirmed(snapshot, existing.receipt);
  }
  if (snapshot.view.version === 2) throw conflict('旧版图解仅供回看。');
  const execute = async ({ input }: { input: { intent: ArtifactIntentV1 } }) => {
    const { action } = input.intent;
    const estimate = action.answers.estimate;
    if (snapshot.predicting && (estimate?.kind !== 'text' || !estimate.text.trim())) throw conflict('请先写下预测。');
    if (action.intent === 'submit' && action.trace.omitted) throw conflict('操作轨迹不完整。');
    const stateRev = mount.stateRev + 1;
    const id = k.stableId('artifact-action', mountId, String(stateRev));
    const submission = action.intent === 'submit' ? projectArtifactSubmission(mountId, snapshot.view, id, action, assessmentSubmission, release) : undefined;
    if (action.intent === 'submit' && !submission) throw conflict('提交动作未声明。');
    const data = {
      stateRev, mountId, sessionId: session, turnId: mount.turnId, requestId, action: { ...action },
      prediction: snapshot.predicting, predictionRef: snapshot.prediction?.id ?? null,
      ...(submission ? { submission, traceSource: 'learner-reported' } : {}),
    };
    return host
      .boundHandler(
        [await hc.studioModule('activity')],
        hc.createStudioCommandHooks({
          afterFactsChanged: async (tx, tick) => {
            await assertClassroomAction(tx, session, mount.turnId);
            const current = await readMount(tx, session, mountId, externalScope(db).check(tx));
            if (current.release && action.intent === 'submit') {
              await registerFormalAssessment(
                tx, tick, artifactAssessmentPolicy, current.source,
                await hc.teachingRead(tx).fact(k.factId(id), { mode: 'following' }),
              );
            }
            await hc.notifyTurnStreamSession(tx, session, hc.studioLearner);
          },
        }),
      )({ actor: 'learner', purpose: hc.purpose, type: 'activity.recordArtifactAction', id: key, input: { id, data } as k.Json })
      .catch(error => {
        if (k.isKernelErrorKind(error, 'already_exists') || k.isKernelErrorKind(error, 'duplicate_command'))
          throw conflict('操作基版本或身份冲突。');
        throw error;
      });
  };
  const checked = await handleArtifactIntent(mount, grant, raw, { readInput: async () => null, execute: { submit: execute } });
  if (!checked.ok) throw conflict(checked.code);
  if (checked.kind === 'verified') await execute(checked.request);
  const current = await read();
  return confirmed(current.snapshot, current.history.find(e => e.requestId === requestId)?.receipt);
}

export function openShadowAudio(
  db: k.Db, activity: readonly LoadedModule[], activityHooks: ReturnType<typeof hc.createStudioCommandHooks>,
) {
  const host = hc.studioHost(db);
  const deniedAudio = () => new hc.RequestError(403, '这段示范音当前不允许学习使用。');
  const gate = (tx: k.ReadTransaction, mountId: string) =>
    openAuthorizedMount(tx, mountId, externalScope(db).check(tx)).catch((error: unknown) => {
      if (unavailableMount(error)) return null;
      if (isUnconfirmed(error)) throw unconfirmedSourceError();
      throw error;
    });
  const projectObservation = (fact: k.FactSnapshot, view: InteractiveArtifact): shView.ShadowObservationView => {
    const value = sh.shadowObservation(fact.value);
    const node = shView.findAudioAsset(view, value.nodeId);
    return { ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) };
  };
  const observations = async (tx: k.ReadTransaction, mountId: string): Promise<readonly shView.ShadowObservationView[]> => {
    const basis = await gate(tx, mountId);
    if (!basis) return [];
    const views: shView.ShadowObservationView[] = [];
    for await (const fact of scanTypedFacts(tx, hc.teachingRead(tx), sh.shadowObservationType))
      if (sh.shadowObservation(fact.value).mountId === mountId) views.push(projectObservation(fact, basis.view));
    return views;
  };
  const save = async (input: Record<string, unknown>) => {
    const requestId = hc.clientRequest(input.requestId);
    const parsed = hc.parseRequest(() => sh.shadowObservationInput(input), '跟读观察无效。');
    const basis = await host.snapshot(tx => gate(tx, parsed.mountId));
    if (!basis) throw deniedAudio();
    const receipt = await host
      .boundHandler(activity, {
        ...activityHooks,
        async onFactsChanged(tx, tick, changes) {
          if (!(await gate(tx, String(parsed.mountId ?? '')))) throw deniedAudio();
          await activityHooks.onFactsChanged?.(tx, tick, changes);
        },
      })({
        purpose: hc.purpose, type: sh.saveShadowObservationCommand,
        id: k.commandId(k.stableId('shadow-observation-command', requestId)),
        input: parsed as k.Json,
        ...(typeof input.deletionWatermark === 'string' ? { deletionWatermark: input.deletionWatermark } : {}),
      })
      .catch(error => {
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
  const asset = (sessionId: string, assetId: string) =>
    host.snapshot(async tx => {
      for await (const mount of scanTypedFacts(tx, hc.teachingRead(tx), sh.mountedArtifactType)) {
        const value = mount.value as { readonly sessionId?: string; readonly view?: unknown };
        if (value.sessionId !== sessionId || !shView.audioAssetIds(value.view).has(assetId)) continue;
        if (!(await gate(tx, String(mount.ref.id)))?.assets.includes(assetId)) return undefined;
        const row = await readAudioReceipt(tx, sessionId, assetId);
        return row?.state === 'done' ? shView.artifactAudioResult(row.result) : undefined;
      }
      return undefined;
    });
  return {
    observations, save, asset,
    routes(kit: hc.StudioRouteKit) {
      kit.get('/api/activities/shadow-observations', (_p, url) =>
        host.snapshot(tx => observations(tx, parseUlid(url.searchParams.get('mountId') ?? undefined, '作品挂载标识无效。', 'mountId'))),
      );
      kit.offline('/api/activities/shadow-observations', (input, watermark) => save({ ...input, deletionWatermark: watermark }), 201);
      kit.raw('GET', '/api/artifacts/assets/:seg', async (_req, res, [id], url) => {
        if (!id || !sh.assetIdPattern.test(id)) throw new hc.RequestError(400, '示范音引用无效。');
        const audio = await asset(parseUlid(url.searchParams.get('session') ?? undefined, '示范音引用无效。', 'session'), id);
        if (!audio) throw new hc.RequestError(404, '示范音暂不可读取。');
        const bytes = Buffer.from(audio.data, 'base64');
        sendPrivateBinary(res, audio.mediaType, bytes, { 'Content-Length': String(bytes.length) });
      });
    },
  };
}

export const artifactAssessmentSlot = artifactAssessmentSlotDef.type;
export const artifactAssessmentPolicy: CandidatePolicy = {
  slot: artifactAssessmentSlotDef, purpose: hc.purpose, deriver: 'activity/artifact-formal-assessment-v1',
};
const artifactPropagation = k.createPropagationHooks([]);
type FrozenArtifactInputs = { release: AssessmentRelease; submission: AssessmentSubmission };
class ArtifactAssessmentInputUnavailable extends Error {}

export type ReadArtifactAssessmentWitness = (
  target: AssessmentPublicationTarget, view: Artifact, predictionPrompt: string,
) => SentenceBreakPublicationEvidence | null | undefined;
export const artifactAssessmentDigest = (view: Artifact, predictionPrompt: string) => sha256Canonical({ view, predictionPrompt });
export const sentenceBreakGoldKey = (view: Artifact, prompt: string) =>
  artifactAssessmentDigest({ ...view, id: 'sentence-break-gold' }, prompt);
export const readArtifactAssessment = (tx: k.ReadTransaction, releaseRef: AssessmentRevisionRef, submissionRef: AssessmentRevisionRef) =>
  readFormalAssessment(tx, artifactAssessmentSlot, releaseRef, submissionRef, hc.purpose);

function sentenceBreakReleaseFor(ref: AssessmentRevisionRef, view: Artifact, prompt: string, rules: unknown) {
  const { itemId, slotId, breakpointIds } = sentenceBreakQuestion(view);
  const digest = artifactAssessmentDigest(view, prompt);
  if (Array.isArray(rules)) return sentenceBreakRelease(ref, itemId, slotId, breakpointIds, digest, rules);
  if (
    !rules || typeof rules !== 'object' || !('alternatives' in rules) ||
    Object.keys(rules).some(key => key !== 'alternatives' && key !== 'maxBreaks')
  )
    throw new Error('断句规则须包含完整断法。');
  const limit = 'maxBreaks' in rules ? rules.maxBreaks : undefined;
  if (limit !== undefined && typeof limit !== 'number') throw new Error('断点上限须为正整数。');
  return sentenceBreakRelease(
    ref, itemId, slotId, breakpointIds, digest, rules.alternatives, limit === undefined ? {} : { maxBreaks: limit },
  );
}

export const defaultReadArtifactAssessmentWitness: ReadArtifactAssessmentWitness = (target, view, predictionPrompt) => {
  try {
    const { itemId } = sentenceBreakQuestion(view);
    const registry = process.env.MANGEKYO_SENTENCE_BREAK_GOLD;
    if (itemId !== target.itemId || !registry) return null;
    const gold = (JSON.parse(registry) as Record<string, { rules: unknown; partial: { ids: string[]; earned: number } | null }>)[
      sentenceBreakGoldKey(view, predictionPrompt)
    ];
    if (!gold || gold.partial === undefined) return null;
    return sentenceBreakWitness(sentenceBreakReleaseFor(target.releaseRef, view, predictionPrompt, gold.rules), gold.partial, tag => ({
      id: k.factId(hc.stableId('builtin-sb-witness', target.releaseRef.id, String(target.releaseRef.rev), itemId, tag)),
      rev: 1 as k.Revision,
    }));
  } catch {
    return null;
  }
};

export function qualifyArtifactAssessment(
  releaseRef: AssessmentRevisionRef, view: Artifact, predictionPrompt: string, alternatives: unknown,
  readWitness?: ReadArtifactAssessmentWitness,
) {
  return qualifySentenceBreakAssessment(
    sentenceBreakReleaseFor(releaseRef, view, predictionPrompt, alternatives),
    target => readWitness?.(target, view, predictionPrompt),
    (witness, sample) => ({
      id: k.factId(
        hc.stableId(
          'sentence-break-verification', releaseRef.id, String(releaseRef.rev),
          witness.id, String(witness.rev), sample.id, String(sample.rev),
        ),
      ),
      rev: 1 as k.Revision,
    }),
  );
}

export async function executeArtifactAssessment(db: k.Db, ref: WorkRef, terminalFailure: boolean) {
  const host = hc.studioHost(db);
  const work = await readWork(db, ref);
  if (work?.slotType !== artifactAssessmentSlot || work.deriver !== artifactAssessmentPolicy.deriver) return;
  const row = await host.snapshot(tx => k.readSlotStatus<AssessmentScope>(tx, artifactAssessmentSlot, work.slotKey));
  if (!row) throw new Error('Artifact assessment is missing its frozen scope');
  const { releaseRef, submissionRef, releaseEpoch, submissionEpoch } = row.scopeKeys;
  try {
    const snapshot = await gatherSnapshot(db, { learner: host.learner, purpose: hc.purpose }, async ({ read }) => {
      const [mount, action] = await Promise.all([
        read.fact(releaseRef.id, { mode: 'pinned', rev: releaseRef.rev }),
        read.fact(submissionRef.id, { mode: 'pinned', rev: submissionRef.rev }),
      ]);
      if (
        mount.type !== 'content.mountedArtifact' || action.type !== 'activity.artifactAction' ||
        mount.accessEpoch !== releaseEpoch || action.accessEpoch !== submissionEpoch
      )
        throw new ArtifactAssessmentInputUnavailable();
      const { assessment } = artifactMount(mount.value);
      const record = artifactActionRecord(action.value);
      if (!assessment || record.mountId !== mount.ref.id) throw new ArtifactAssessmentInputUnavailable();
      const release = assessmentRelease(assessment.release);
      const submission = assessmentSubmission(record.submission, release);
      if (
        release.releaseRef.id !== releaseRef.id || release.releaseRef.rev !== releaseRef.rev ||
        submission.submissionRef.id !== submissionRef.id || submission.submissionRef.rev !== submissionRef.rev
      )
        throw new ArtifactAssessmentInputUnavailable();
      return { kind: 'input', data: { release, submission }, effects: [] };
    });
    const sealed = await sealCandidate(db, ref, artifactAssessmentPolicy, snapshot);
    if (sealed.kind !== 'sealed') return;
    const { release, submission } = sealed.plan.data as FrozenArtifactInputs;
    const outcome = terminalFailure
      ? { kind: 'failed' as const, reason: assessmentExecutionFailed }
      : {
          kind: 'value' as const,
          value: formalAssessmentValue(release, submission,
            assessmentResult(evaluateSentenceBreaks(release, submission), release, submission), []),
        };
    await submitCandidate(db, ref, artifactAssessmentPolicy, sealed.id, outcome, artifactPropagation);
  } catch (error) {
    if (!(k.isFactUnavailable(error) || error instanceof ArtifactAssessmentInputUnavailable)) throw error;
    await failWork(db, ref, tx =>
      k.markSlotFailed(tx, artifactAssessmentSlot, work.slotKey, { status: 'blocked', reason: assessmentInputsBlocked }),
    );
  }
}

const unavailableErrorNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);
const canonicalJson = (value: unknown) => k.canonicalJsonString(value, { omitUndefined: true });
const isCalcUnavailableError = (error: unknown) =>
  !k.isExternalSourceTransientError(error) &&
  (k.isFactUnavailable(error) ||
    (error instanceof Error && (unavailableErrorNames.has(error.name) || unavailableErrorNames.has(error.constructor?.name ?? ''))));
const isCalcSoftError = (error: unknown) => isCalcUnavailableError(error) || error instanceof CalcBindingUnavailableError;
const parseFrozenBindings = (raw: unknown): readonly cb.CalcArtifactBinding[] | undefined =>
  Array.isArray(raw) && raw.length ? Object.freeze(raw.map(entry => cb.parseCalcArtifactBinding(entry))) : undefined;
export const calcOutputDigest = async (data: unknown) => sha256Canonical(data, { omitUndefined: true });
export const calcBindingsNeeded = (view: k.JsonObject, rawBindings: unknown) =>
  rawBindings !== undefined || cb.extractCalcHandlesFromView(view).length > 0;

async function verifyTransitiveWitnesses(read: FactReader, data: unknown, visited = new Set<string>()): Promise<void> {
  if (Array.isArray(data)) {
    for (const item of data) await verifyTransitiveWitnesses(read, item, visited);
    return;
  }
  if (!data || typeof data !== 'object') return;
  const row = data as Record<string, unknown>;
  const epoch = typeof row.accessEpoch === 'string' || typeof row.accessEpoch === 'number' ? row.accessEpoch : row.epoch;
  if (
    typeof row.id === 'string' && hc.ulidExact.test(row.id) &&
    isPositiveInt(row.rev) && (typeof epoch === 'string' || typeof epoch === 'number')
  ) {
    const key = `${row.id}:${row.rev}:${epoch}`;
    if (!visited.has(key)) {
      visited.add(key);
      const dep = await read.fact(k.factId(row.id), { mode: 'pinned', rev: row.rev as k.Revision });
      if (dep.accessEpoch !== String(epoch)) throw new CalcBindingUnavailableError(`验算工件上游依据 ${row.id} 访问代次已变更。`);
      await verifyTransitiveWitnesses(read, dep.value, visited);
    }
  }
  for (const value of Object.values(row)) await verifyTransitiveWitnesses(read, value, visited);
}

async function openVerifiedCalcFact(read: FactReader, id: k.FactId, options: k.FactReadOptions, requireType?: string) {
  const fact = await read.fact(id, options);
  if (requireType && fact.type !== requireType) return null;
  await verifyTransitiveWitnesses(read, fact.value);
  return { fact, digest: await calcOutputDigest(fact.value) };
}

function attachBindings(view: k.JsonObject, rawBindings: unknown): readonly cb.CalcArtifactBinding[] {
  if (!Array.isArray(rawBindings) || !rawBindings.length) throw new CalcBindingUnavailableError('验算绑定列表为空或缺失。');
  try {
    return cb
      .attachCalcBindingsToInteractionView(view, rawBindings as cb.CalcArtifactBinding[])
      .calcBindings.map(cb.parseCalcArtifactBinding);
  } catch (error) {
    if (error instanceof cb.CalcArtifactSpoilerError || error instanceof CalcBindingUnavailableError) throw error;
    throw new CalcBindingUnavailableError(error instanceof Error ? error.message : '验算工件绑定校验失败。');
  }
}

export async function readExistingMountCalcBindings(
  tx: k.ReadTransaction, mountId: k.FactId, view: k.JsonObject, rawBindings: unknown,
  requireSandbox = cb.requiresSandboxCalculation(view, null),
): Promise<readonly cb.CalcArtifactBinding[] | undefined> {
  const [mount] = await k.listLiveFactRows(tx, { ids: [mountId], types: [sh.mountedArtifactType] });
  const stored = parseFrozenBindings(asRecord(mount?.data).calcBindings);
  if (!(requireSandbox || calcBindingsNeeded(view, rawBindings))) {
    if (stored !== undefined) throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
    return undefined;
  }
  if (!stored || canonicalJson(attachBindings(view, rawBindings)) !== canonicalJson(stored))
    throw new CalcBindingUnavailableError('同一作品位的验算绑定与已保存内容不一致。');
  return stored;
}

export async function freezeCalcBindingsForMount(
  read: FactReader, view: k.JsonObject, rawBindings: unknown, requireSandbox = false,
): Promise<readonly cb.CalcArtifactBinding[]> {
  const needsSandbox = requireSandbox || cb.requiresSandboxCalculation(view, null);
  if (needsSandbox && !cb.extractCalcHandlesFromView(view).length)
    throw new CalcBindingUnavailableError('请运行 Python 验算，在图解中引用计算所得的 @calc_ 句柄。');
  const out: cb.CalcArtifactBinding[] = [];
  for (const binding of attachBindings(view, rawBindings)) {
    let opened: NonNullable<Awaited<ReturnType<typeof openVerifiedCalcFact>>>;
    try {
      opened = (await openVerifiedCalcFact(read, binding.artifactId, { mode: 'pinned', rev: binding.artifactRev }))!;
    } catch (error) {
      if (isCalcUnavailableError(error)) throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 不可读或未授权。`);
      throw error;
    }
    if (opened.fact.type !== calcArtifactFactType || asRecord(opened.fact.value).handle !== binding.handle)
      throw new CalcBindingUnavailableError('该句柄与沙箱产物不符。');
    if (opened.digest !== binding.outputSha256)
      throw new CalcBindingUnavailableError(`验算工件 ${binding.artifactId} 的输出摘要与事实不符。`);
    out.push(binding);
  }
  return Object.freeze(out);
}

export async function readCalcBindingCurrents(
  read: FactReader, bindings: readonly cb.CalcArtifactBinding[],
): Promise<readonly cb.CalcArtifactCurrentSnapshot[]> {
  const out: cb.CalcArtifactCurrentSnapshot[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    if (seen.has(binding.artifactId)) continue;
    seen.add(binding.artifactId);
    try {
      const { fact, digest } = (await openVerifiedCalcFact(read, binding.artifactId, { mode: 'following' }))!;
      out.push(Object.freeze({ artifactId: k.factId(binding.artifactId), artifactRev: fact.ref.rev, outputSha256: digest }));
    } catch (error) {
      if (isCalcSoftError(error)) continue;
      throw error;
    }
  }
  return Object.freeze(out);
}

export async function verifyStoredCalcBindings(
  read: FactReader, rawBindings: unknown,
): Promise<{ bindings: readonly cb.CalcArtifactBinding[]; verification: cb.CalcBindingsFreezeVerification } | undefined> {
  const bindings = parseFrozenBindings(rawBindings);
  return bindings
    ? { bindings, verification: cb.verifyCalcBindingsFrozen(bindings, await readCalcBindingCurrents(read, bindings)) }
    : undefined;
}

const MAX_CALC_SNAPSHOT_BYTES = 65_536;

function fitPrefixBytes(len: number, build: (count: number) => unknown, maxBytes: number): unknown {
  let lo = 0, hi = len, best: unknown;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = build(mid);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      best = mid > 0 ? candidate : undefined;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

function truncateCalcPayload(payload: unknown, maxBytes: number): unknown {
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) return undefined;
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return payload;
  if (typeof payload === 'string') {
    const chars = Array.from(payload);
    return fitPrefixBytes(chars.length, n => chars.slice(0, n).join(''), maxBytes);
  }
  if (Array.isArray(payload)) return fitPrefixBytes(payload.length, n => payload.slice(0, n), maxBytes);
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.x) && Array.isArray(rec.y)) {
      const xs = rec.x, ys = rec.y;
      return fitPrefixBytes(Math.min(xs.length, ys.length), n => ({ ...rec, x: xs.slice(0, n), y: ys.slice(0, n) }), maxBytes);
    }
    for (const key of ['points', 'data'] as const) {
      const list = rec[key];
      if (Array.isArray(list)) return fitPrefixBytes(list.length, n => ({ ...rec, [key]: list.slice(0, n) }), maxBytes);
    }
  }
  return undefined;
}

export async function hydrateCalcSnapshots(
  read: FactReader, bindings: readonly cb.CalcArtifactBinding[],
): Promise<Record<string, unknown> | undefined> {
  const out: Record<string, unknown> = {};
  let remaining = MAX_CALC_SNAPSHOT_BYTES;
  for (const binding of bindings) {
    if (remaining < 16) break;
    if (binding.mediaKind !== 'table_json' && binding.mediaKind !== 'series_json') continue;
    try {
      const opened = await openVerifiedCalcFact(
        read, binding.artifactId, { mode: 'pinned', rev: binding.artifactRev }, calcArtifactFactType,
      );
      if (!opened || opened.digest !== binding.outputSha256) continue;
      const stored = asRecord(opened.fact.value) as Partial<StoredCalcArtifact>;
      let payload: unknown;
      if (typeof stored.content === 'string') {
        const trimmed = stored.content.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try { payload = JSON.parse(trimmed); } catch { /* fall back to table or raw text */ }
        }
        payload ??= binding.mediaKind === 'table_json' && Array.isArray(stored.table) ? stored.table : stored.content;
      } else if (Array.isArray(stored.table)) payload = stored.table;
      if (payload === undefined) continue;
      cb.assertNoSpoilerKeys(payload, '验算快照');
      const bounded = truncateCalcPayload(payload, remaining);
      if (bounded === undefined) continue;
      remaining -= Buffer.byteLength(JSON.stringify(bounded), 'utf8');
      out[binding.handle] = bounded;
    } catch (error) {
      if (isCalcSoftError(error) || error instanceof cb.CalcArtifactSpoilerError) continue;
      throw error;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export async function persistTurnCalcArtifacts(
  db: k.Db, turnId: string, step: number, artifacts: readonly CalculationArtifact[],
): Promise<readonly PersistedCalcArtifact[]> {
  if (!artifacts.length) return [];
  const results: PersistedCalcArtifact[] = [];
  const frozenAtIso = new Date().toISOString();
  const host = hc.studioHost(db, { actor: 'companion' });
  await host.lockedCommand([await hc.studioModule('activity')], hc.createStudioCommandHooks(), async (tx, dispatch) => {
    for (const [idx, art] of artifacts.entries()) {
      const { mediaKind, mediaType, content, table, previewSummary } = classifyArtifact(art);
      const safeTag = art.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || `art${idx + 1}`;
      const handle = `@calc_s${step}_${idx + 1}_${safeTag}`.slice(0, 64);
      const payload: StoredCalcArtifact & { readonly turnId: string } = {
        kind: 'calc_artifact', turnId, handle, name: art.name, mediaKind, mediaType, content,
        ...(table ? { table } : {}), previewSummary,
      };
      const outputSha256 = await calcOutputDigest(payload);
      const id = k.factId(hc.stableId('calc-artifact', turnId, String(step), String(idx), outputSha256));
      const prior = (await k.listFactsStatus(tx, [id], calcArtifactFactType))[0];
      if (prior) {
        const fact = await hc.teachingRead(tx).fact(id, { mode: 'following' });
        if (await calcOutputDigest(fact.value) !== outputSha256) throw new hc.RequestError(409, '验算产物内容已变化。');
      } else {
        const receipt = await host.runCommand(dispatch, {
          type: 'activity.recordCalcArtifact', purpose: hc.purpose,
          id: k.commandId(hc.stableId('calc-artifact-cmd', turnId, String(step), String(idx), outputSha256)),
          input: { id, data: payload as unknown as k.Json },
        });
        if (receipt.state !== 'done' || !receipt.wrote.some(r => r.id === id)) throw new hc.RequestError(409, '验算产物保存失败。');
      }
      results.push({
        handle, artifactId: id, artifactRev: (prior?.currentRev ?? 1) as k.Revision, outputSha256,
        producer: 'python_calculation_sandbox', mediaKind, frozenAtIso, mediaType,
        url: `/api/calc-artifacts/${id}`, previewSummary,
      });
    }
  });
  return results;
}

export async function readCalcArtifactById(db: k.Db, idRaw: string): Promise<{
  readonly id: k.FactId; readonly rev: number; readonly mediaType: string; readonly mediaKind: string;
  readonly name: string; readonly outputSha256: string; readonly buffer?: Buffer; readonly json?: k.JsonObject;
}> {
  const id = parseUlid(idRaw, '计算产物标识无效。', 'artifactId');
  const fact = await db.snapshot({ learner: hc.studioLearner }, async tx => {
    const status = (await k.listFactsStatus(tx, [id], calcArtifactFactType))[0];
    if (!status || status.retractedRev !== null) return null;
    for (const use of [hc.purpose, 'storage'] as const) {
      try {
        return await k.createCommandReadContext(tx, use).fact(id, { mode: 'following' });
      } catch (error) {
        if (k.isFactNotFound(error)) return null;
        if (!k.isFactReadDenied(error)) throw error;
      }
    }
    throw new hc.RequestError(403, '该计算产物未授权访问。');
  });
  if (!fact) throw new hc.RequestError(404, '找不到该计算产物。');
  const data = (fact.value ?? {}) as Partial<StoredCalcArtifact>;
  const base = { id, rev: fact.ref.rev, outputSha256: await calcOutputDigest(fact.value) };
  if (data.mediaType === 'image/png' && typeof data.content === 'string') {
    return {
      ...base, mediaType: 'image/png', mediaKind: data.mediaKind ?? 'png_plot',
      name: data.name ?? 'plot.png', buffer: Buffer.from(data.content, 'base64'),
    };
  }
  const mediaKind = data.mediaKind ?? 'series_json';
  return {
    ...base, mediaType: 'application/json', mediaKind, name: data.name ?? 'artifact.json',
    json: {
      ...base, handle: data.handle ?? null, name: data.name ?? 'artifact', mediaKind, content: data.content ?? '',
      ...(data.table ? { table: data.table as unknown as k.Json } : {}),
      ...(data.previewSummary ? { previewSummary: data.previewSummary } : {}),
    },
  };
}

export function enrichMountArgsWithCalcBindings(
  args: Record<string, unknown>, persistedByHandle: ReadonlyMap<string, PersistedCalcArtifact>,
): Record<string, unknown> {
  if (args.calcBindings !== undefined || !persistedByHandle.size || !args.view || typeof args.view !== 'object') return args;
  let handles: readonly string[];
  try {
    handles = cb.extractCalcHandlesFromView(args.view as k.JsonObject);
  } catch {
    return args;
  }
  const bindings = handles.flatMap(h => {
    const a = persistedByHandle.get(h);
    if (!a) return [];
    const { handle, artifactId, artifactRev, outputSha256, producer, mediaKind, frozenAtIso } = a;
    return [{ handle, artifactId, artifactRev, outputSha256, producer, mediaKind, frozenAtIso }];
  });
  return bindings.length ? { ...args, calcBindings: bindings } : args;
}
